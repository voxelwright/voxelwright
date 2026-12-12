// Compatibility adapter for existing HMS1 assets. Read their seat records and cut door seams,
// then clamp and encode the same furniture as a new factory car.
import { furnish, leather } from './interior-kit.mjs'
import { CABINS } from './cabin.mjs'
import { GLASS, PLASTER } from './cabin-kinds.mjs'
import { rasterize } from './gates/cabin-fill.mjs'
import { packHeroMesh, validateHeroMesh } from './hero-mesh.mjs'
import { HERO_FLAG_ALBEDO_ATLAS, HERO_FLAG_DOUBLE_SIDED, HERO_PART_ID } from '../page/hero-limits.mjs'
import { dashStation } from '../page/carplay.ts'
import { palette } from '../page/palette.ts'

const TRIM_MATTE = 2
const ATLAS = 128, CELL = 16 // 8 x 8 colour cells of 16 texels
const SLOTS = Object.keys(leather)
/** sRGB bytes of a cabin kind (`material | colour << 8`, sf/cabin-kinds.mjs) by the page's palette. */
function srgbOf(kind, pal) {
  const c = (kind >> 8) & 255
  return [0, 1, 2].map((k) => Math.round(255 * Math.max(0, pal[c * 4 + k]) ** (1 / 2.2)))
}

/** The atlas: one flat colour cell a slot, roughness in alpha (leather and plastic, 0.75). */
function atlasOf(look) {
  const pal = palette(), atlas = new Uint8Array(ATLAS * ATLAS * 4)
  const colour = {
    seat: look.seat, bolster: look.bolster ?? look.seat, base: look.base ?? look.lower, dash: look.dashFace,
    dashTop: look.dashTop ?? look.dashFace, lower: look.lower ?? look.dashFace, card: look.card ?? look.lower,
    cap: look.cap ?? look.card, floor: look.floor ?? look.lower, rim: look.rim ?? look.lower, hub: look.hub ?? look.spoke ?? look.rim,
  }
  SLOTS.forEach((slot, s) => {
    const [r, g, b] = colour[slot] === undefined ? leather[slot] : srgbOf(colour[slot], pal).map((v, i) => Math.round(v * 0.36 + leather[slot][i] * 0.64)), cx = (s % 8) * CELL, cy = Math.floor(s / 8) * CELL
    for (let y = cy; y < cy + CELL; y++) for (let x = cx; x < cx + CELL; x++) atlas.set([r, g, b, 191], (y * ATLAS + x) * 4)
  })
  return atlas
}
const uvOf = (slot) => { const s = SLOTS.indexOf(slot); return [((s % 8) * CELL + CELL / 2) / ATLAS, (Math.floor(s / 8) * CELL + CELL / 2) / ATLAS] }

/** A look's cabin air: empty cells not reached from the look's edge by faces. */
function cabinAir(kinds, [W, H, D]) {
  const air = new Uint8Array(W * H * D), queue = new Int32Array(W * H * D)
  let tail = 0
  const push = (i) => { if (!air[i] && !kinds[i]) { air[i] = 1; queue[tail++] = i } }
  for (let y = 0; y < H; y++) for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
    if (x === 0 || y === 0 || z === 0 || x === W - 1 || y === H - 1 || z === D - 1) push(x + W * (z + D * y))
  }
  for (let head = 0; head < tail; head++) {
    const i = queue[head], x = i % W, z = Math.floor(i / W) % D, y = Math.floor(i / (W * D))
    if (x > 0) push(i - 1); if (x < W - 1) push(i + 1)
    if (z > 0) push(i - W); if (z < D - 1) push(i + W)
    if (y > 0) push(i - W * D); if (y < H - 1) push(i + W * D)
  }
  return air
}

/**
 * The car's exterior mesh as a look of fine cells ({ kinds, size, per: 4, low }): every cell a triangle crosses is
 * skin (`PLASTER`), or `GLASS` where the triangle is glass (layer 1). `mesh` is { positions, indices, labels } in the
 * bake's fine cells, `labels` each triangle's layer; `size` the bake's fine box.
 */
export function lookOfMesh(mesh, size) {
  // One empty fine cell round every side, so the outside air reaches all of the skin and the box stays centred.
  const [W, H, D] = size.map((v) => Math.ceil(v) + 2)
  const grid = { W, H, D, lo: [-1, -1, -1], cells: new Uint8Array(W * H * D) }
  rasterize(grid, { positions: mesh.positions, indices: mesh.indices, triangles: mesh.labels.length }, (t) => (mesh.labels[t] === 1 ? 2 : 1))
  const kinds = new Uint16Array(W * H * D)
  for (let i = 0; i < kinds.length; i++) if (grid.cells[i]) kinds[i] = grid.cells[i] === 2 ? GLASS : PLASTER | (14 << 8)
  return { kinds, size: [W, H, D], per: 4, low: [-0.25, -0.25, -0.25] }
}

/**
 * The fitted cabin of hero `id` as an HMS1 `cockpit` sub-mesh: `mesh` its exterior ({ positions, indices, labels },
 * fine cells, a layer a triangle) in a fine box of `size`, `eye` and `seats` the record's (body cells). Returns
 * `{ sub, stats }`, or null when the car has no cabin look, no eye or no seats. Throws when the eye is not inside
 * the shell (the mesh leaks, or the eye is outside it). With `liner`, for a car whose cockpit pack brings its own dash,
 * wheel, console and front seats (sf/hero-modules.mjs), only the rest: floor, a cowl to the windscreen, door cards, a
 * rear bench or deck.
 */
export function buildHeroInterior(id, { mesh, size, eye, seats, liner = false, look = CABINS[id] ?? CABINS.saloon }) {
  if (!look || !eye || !seats?.length) return null
  const t0 = performance.now()
  const outside = lookOfMesh(mesh, size)
  const OK = outside.kinds, [W, H, D] = outside.size, P = outside.per, LO = outside.low
  const outsideAir = cabinAir(OK, outside.size)
  const cell = (X, Y, Z) => {
    const x = Math.floor((X * 10 - LO[0]) * P), y = Math.floor((Y * 10 - LO[1]) * P), z = Math.floor((Z * 10 - LO[2]) * P)
    return x < 0 || y < 0 || z < 0 || x >= W || y >= H || z >= D ? -1 : x + W * (z + D * y)
  }
  /** Whether a point (metres) is the cabin's own air: an empty cell not reached from outside. */
  const within = (X, Y, Z) => { const i = cell(X, Y, Z); return i >= 0 && !OK[i] && !outsideAir[i] }
  /** A quarter of a fine cell, in metres: the step every probe takes. */
  const STEP_M = 0.25 / P / 10
  /** Metres from `from` along unit `dir` to the first point that is not cabin air (at most `max`). */
  const reach = (from, dir, max) => {
    const step = STEP_M
    for (let t = 0; t < max; t += step) if (!within(from[0] + dir[0] * t, from[1] + dir[1] * t, from[2] + dir[2] * t)) return t
    return max
  }

  const [ex, ey, ez] = eye.map((v) => v / 10)
  if (!within(ex, ey, ez)) throw new Error(`hero "${id}" eye is not inside its shell (the exterior mesh leaks, or the eye is outside it)`)
  const middle = (LO[2] + D / P / 2) / 10
  const driver = seats.reduce((a, b) => (Math.hypot(b[0] / 10 - ex, b[2] / 10 - ez) < Math.hypot(a[0] / 10 - ex, a[2] / 10 - ez) ? b : a)).map((v) => v / 10)
  const before = driver[0] - ex, sy = driver[1]
  const fronts = seats.map((s) => s.map((v) => v / 10)).filter((s) => Math.abs(s[0] - driver[0]) < 0.3)
  const rears = seats.map((s) => s.map((v) => v / 10)).filter((s) => s[0] < driver[0] - 0.4)
  if (fronts.length < 2) fronts.push([driver[0], driver[1], 2 * middle - driver[2]])

  // The glass, measured in the look. The windscreen's foot: the lowest point of glass the driver sees straight ahead,
  // looking down from the eye in steps until the first thing met is no longer glass (the cowl). The belt: the side
  // glass's foot, a low percentile of its cells beside the seats, so a stray cell does not move it.
  let foot = null
  for (let a = 0; a <= 50; a += 0.5) {
    const dir = [Math.cos((a * Math.PI) / 180), -Math.sin((a * Math.PI) / 180), 0]
    const t = reach([ex, ey, ez], dir, 2.5), X = ex + dir[0] * (t + 0.01), Y = ey + dir[1] * (t + 0.01)
    const i = cell(X, Y, ez)
    if (t >= 2.5 || i < 0 || (OK[i] & 15) !== GLASS) { if (foot) break; continue }
    foot = [X, Y]
  }
  const sideY = []
  for (let i = 0; i < OK.length; i++) {
    if ((OK[i] & 15) !== GLASS) continue
    const x = i % W, z = Math.floor(i / W) % D, y = Math.floor(i / (W * D))
    const X = (LO[0] + (x + 0.5) / P) / 10, Y = (LO[1] + (y + 0.5) / P) / 10, Z = (LO[2] + (z + 0.5) / P) / 10
    if (Y > sy && Y < ey + 0.5 && Math.abs(Z - middle) > 0.45 && X > ex - 1.2 && X < ex + 0.8) sideY.push(Y)
  }
  sideY.sort((a, b) => a - b)
  const belt = Math.min(sideY.length ? sideY[Math.floor(0.05 * (sideY.length - 1))] : ey - 0.2, ey - 0.05)

  // The dash: its face where the live screens put it, its top under the line of sight over the windscreen's foot,
  // then a cowl straight on to the foot itself, so nothing hollow shows under the windscreen.
  const station = dashStation(eye, { ...outside, cells: OK })
  const xf = station.x
  if (!foot || foot[0] <= xf) foot = station.foot && station.foot[1] < ey && station.foot[0] > xf ? [...station.foot] : [xf + 0.35, ey - 0.15]
  const sight = (X) => ey + (X - ex) * ((foot[1] - ey) / (foot[0] - ex))
  const top0 = Math.min(ey - 0.215, sight(xf) - 0.03)
  // The floor under the driver's seat, the walls at the belt, the back wall.
  const floorIn = within(ex - 0.25, sy, ez) ? sy - reach([ex - 0.25, sy, ez], [0, -1, 0], 0.6) : sy - 0.25
  const floorY = Math.max(floorIn + 0.01, sy - 0.24)
  const wallY = Math.min(belt - 0.08, sy + 0.25)
  const halfLow = reach([ex - 0.2, wallY, middle], [0, 0, -1], 1.2), halfHigh = reach([ex - 0.2, wallY, middle], [0, 0, 1], 1.2)
  const half = Math.max(halfLow, halfHigh) + 0.1
  // The back wall: the farthest back the cabin's air runs between the seat and the belt (a low bulkhead with the
  // engine bay open over it runs on to the tail), at most 2.4 m behind the eye.
  let reachBack = 0
  for (let Y = sy + 0.05; Y <= belt - 0.05; Y += 0.05) reachBack = Math.max(reachBack, reach([ex - 0.2, Y, middle], [-1, 0, 0], 3.5))
  const xBack = Math.max(ex - 2.4, ex - 0.2 - reachBack)

  // Use the actual cut at the belt and sill, excluding the mirror and glass.
  let rear = Infinity, hinge = -Infinity, sill = Infinity
  for (let i = 0; i < (mesh.parts?.length ?? 0); i++) {
    if (mesh.parts[i] !== HERO_PART_ID.DOOR_FL || mesh.labels[i] === 1) continue
    for (let j = 0; j < 3; j++) {
      const v = mesh.indices[i * 3 + j] * 3
      const x = mesh.positions[v] / 40, y = mesh.positions[v + 1] / 40
      if (y > belt) continue
      rear = Math.min(rear, x); hinge = Math.max(hinge, x); sill = Math.min(sill, y)
    }
  }
  const opening = hinge - rear > 0.55 && sill < belt - 0.25
    ? { rear, front: hinge, bottom: Math.max(sill, floorY + 0.04) } : null
  const shoulder = (side, distance) => {
    if (!opening) return distance
    let limit = distance
    for (const t of [0.1, 0.35, 0.65, 0.9]) {
      const x = rear + (hinge - rear) * t
      const d = reach([x, belt - 0.04, middle], [0, 0, side], distance)
      if (d > distance * 0.7) limit = Math.min(limit, d)
    }
    return limit
  }
  const window = sideY.length ? { top: sideY[Math.floor(0.96 * (sideY.length - 1))],
    front: foot[0] - (ey - belt), inset: Math.max(0, halfLow - reach([ex, ey, middle], [0, 0, -1], halfLow)) } : null
  const { parts, layout, entry } = furnish({ eye: [ex, ey, ez], sy, before, fronts, rears, floorY, belt, middle,
    sides: [shoulder(-1, halfLow), shoulder(1, halfHigh)], xBack, foot, xf, top0, liner, opening, window })

  // Pull every vertex toward the cabin's middle until it lies its part's `clear` (CLEAR unless the part says) inside
  // the cabin air.
  const centre = [(ex - 0.2), (sy + Math.min(belt, ey - 0.1)) / 2, middle]
  if (!within(...centre)) throw new Error(`hero "${id}" cabin middle is not inside its shell`)
  let pulled = 0
  for (const part of parts) {
    const from = centre
    part.P = part.P.map((p) => {
      const d = [p[0] - from[0], p[1] - from[1], p[2] - from[2]], dist = Math.hypot(...d)
      if (dist < 1e-6) return p
      const dir = d.map((v) => v / dist), hit = reach(from, dir, dist + part.clear)
      // Back along the ray to `clear` short of the skin, then on back until the skin is `clear` away along every
      // axis too: a ray that runs along a wall would leave the vertex on it.
      let s = hit >= dist + part.clear ? dist : Math.max(0, hit - part.clear)
      const at = (t) => from.map((c, k) => c + dir[k] * t)
      const clearAround = (q) => [0, 1, 2].every((k) => [-1, 1].every((sign) => { const r = [...q]; r[k] += sign * part.clear; return within(...r) }))
      while (s > 0 && !clearAround(at(s))) s = Math.max(0, s - STEP_M)
      if (s >= dist) return p
      pulled++
      return at(s)
    })
  }

  // Each face patch's vertices shared, with normals averaged over the patch (patches share no vertices, so edges stay
  // sharp), in the bake's fine cells.
  // In the mesh's own fine cells (its origin at 0), not the padded look's.
  const fine = (p) => p.map((x) => x * 10 * P)
  const verts = parts.reduce((n, part) => n + part.P.length, 0), tris = parts.reduce((n, part) => n + part.T.length, 0)
  const vertices = new Float32Array(verts * 8), tags = new Uint8Array(verts * 4), indices = new Uint16Array(tris * 3)
  let v = 0, at = 0
  for (const part of parts) {
    const [u, w] = uvOf(part.slot), F = part.P.map(fine), N = F.map(() => [0, 0, 0])
    for (const [a, b, c] of part.T) {
      const e1 = F[b].map((x, k) => x - F[a][k]), e2 = F[c].map((x, k) => x - F[a][k])
      const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]
      for (const i of [a, b, c]) for (let k = 0; k < 3; k++) N[i][k] += n[k]
      indices.set([v + a, v + b, v + c], at)
      at += 3
    }
    F.forEach((p, i) => {
      const l = Math.hypot(...N[i]), n = l > 1e-9 ? N[i].map((x) => x / l) : [0, 1, 0]
      vertices.set([...p, ...n, u, w], (v + i) * 8)
      tags.set([TRIM_MATTE, HERO_FLAG_DOUBLE_SIDED | HERO_FLAG_ALBEDO_ATLAS, 0, part.door < 0 ? HERO_PART_ID.DOOR_FL : part.door > 0 ? HERO_PART_ID.DOOR_FR : HERO_PART_ID.COCKPIT], (v + i) * 4)
    })
    v += F.length
  }
  if (v > 65535) throw new Error(`hero "${id}" interior exceeds 16-bit indices (${v} vertices)`)
  const bytes = packHeroMesh({ vertices, tags, ranges: Uint32Array.from([0, indices.length, TRIM_MATTE, 0]), indices, atlas: atlasOf(look) })
  validateHeroMesh(bytes)
  return {
    entry,
    sub: { slot: 'cockpit', id: liner ? 'interior-liner' : 'interior', bytes, visibility: 'cabin' },
    stats: {
      triangles: tris, vertices: v, byteLength: bytes.length, pulled, layout: liner ? `liner, ${layout}` : layout,
      metres: { foot: foot.map((v) => +v.toFixed(3)), floorY: +floorY.toFixed(3), belt: +belt.toFixed(3), half: +half.toFixed(3), xBack: +xBack.toFixed(3), xf: +xf.toFixed(3), top0: +top0.toFixed(3) },
      ms: +(performance.now() - t0).toFixed(1),
    },
  }
}
