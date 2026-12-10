// The fitted cabin of a hero mesh car (#1214): seats, headrests, dash and cowl, a steering wheel on its column, a
// centre console, door cards, a floor and a rear bench or rear deck, as one HMS1 `cockpit` sub-mesh drawn through
// the see-through glass. Since #1188 a mesh car no longer decodes the 1.25 cm voxel cabin (`cabinOf`), so a hero
// without a modular cockpit pack (every hero but the Richter K3) drove an empty shell with its driver floating in it.
//
// The layout is `cabinOf`'s (sf/cabin.mjs), in boxes: each front seat stands where the record has it (its back 21 cm
// behind the eye at the eye's height, leaning back), the dash face where `dashStation` puts it (page/carplay.ts, the
// live screens' rule too) with its top under the driver's line of sight and a cowl up to the windscreen's foot, the
// wheel 46 cm before the eye and 27 cm under it, tilted 22 degrees. The rest is measured in the exterior mesh laid in
// fine cells (2.5 cm, `lookOfMesh`, so no voxel skin is needed): the windscreen's and side glass's feet, the cabin's
// back wall and floor. Then every vertex is pulled toward the cabin's middle until it lies `CLEAR` inside the shell's
// own air, so nothing pokes through glass or skin on any body. Colours are the hero's own cabin look (`CABINS[id]`, sf/hero-vehicles.mjs `cabin.look`).
// About 2-3K triangles, a few milliseconds a car. Lengths are metres in the body's frame (x along, front at +x;
// y up; z across); the sub-mesh is in the bake's fine cells, as every hero sub-mesh is.
import { CABINS } from './cabin.mjs'
import { GLASS, PLASTER } from './cabin-kinds.mjs'
import { rasterize } from './gates/cabin-fill.mjs'
import { packHeroMesh, validateHeroMesh } from './hero-mesh.mjs'
import { HERO_FLAG_ALBEDO_ATLAS, HERO_FLAG_DOUBLE_SIDED, HERO_PART_ID } from '../page/hero-limits.mjs'
import { dashStation } from '../page/carplay.ts'
import { palette } from '../page/palette.ts'

/** Metres every vertex keeps inside the shell's cabin air (a cell and a half of 2.5 cm). */
export const CLEAR = 0.035
/** The dash and cowl sit closer: a 3.5 cm nook under the windscreen's foot shows the bare shell (#1214, the Polygon). */
export const COWL_CLEAR = 0.012
/** The dash's top skin 6 mm nearer the shell than the dash, so where both are laid on the cowl they do not fight. */
export const COWL_TOP_CLEAR = 0.006
const TRIM_MATTE = 2
const ATLAS = 128, CELL = 16 // 8 x 8 colour cells of 16 texels
const SLOTS = ['seat', 'bolster', 'base', 'dash', 'dashTop', 'lower', 'card', 'cap', 'floor', 'rim', 'hub']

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
    const [r, g, b] = srgbOf(colour[slot], pal), cx = (s % 8) * CELL, cy = Math.floor(s / 8) * CELL
    for (let y = cy; y < cy + CELL; y++) for (let x = cx; x < cx + CELL; x++) atlas.set([r, g, b, 191], (y * ATLAS + x) * 4)
  })
  return atlas
}
const uvOf = (slot) => { const s = SLOTS.indexOf(slot); return [((s % 8) * CELL + CELL / 2) / ATLAS, (Math.floor(s / 8) * CELL + CELL / 2) / ATLAS] }

/**
 * A box (centre, size, metres) turned about z by `tilt` radians (positive leans its top back, toward -x), its faces
 * split `steps` ([along x, y, z], or one count for all three) so the clamp can bend it to the skin; `top(x)` lifts its
 * top face to a height by x; `clear` how far inside the shell the clamp leaves it.
 */
function box(c, s, slot, { tilt = 0, steps = 3, top = null, clear = CLEAR } = {}) {
  const n = Array.isArray(steps) ? steps : [steps, steps, steps]
  const V = [], T = []
  for (let ax = 0; ax < 3; ax++) for (const sgn of [-1, 1]) {
    const [a, b] = [0, 1, 2].filter((i) => i !== ax), base = V.length
    for (let i = 0; i <= n[a]; i++) for (let j = 0; j <= n[b]; j++) { const p = [0, 0, 0]; p[ax] = 0.5 * sgn; p[a] = i / n[a] - 0.5; p[b] = j / n[b] - 0.5; V.push(p) }
    for (let i = 0; i < n[a]; i++) for (let j = 0; j < n[b]; j++) {
      const q = base + i * (n[b] + 1) + j, r = q + n[b] + 1
      // Outward winding: (a, b) is right-handed for ax 0 and 2 (y,z / x,y), left-handed for ax 1 (x,z).
      const flip = (sgn > 0) !== (ax === 1)
      T.push(...(flip ? [[q, r, q + 1], [q + 1, r, r + 1]] : [[q, q + 1, r], [q + 1, r + 1, r]]))
    }
  }
  const ct = Math.cos(tilt), st = Math.sin(tilt)
  const P = V.map(([x, y, z]) => {
    const lx = x * s[0], ly = y * s[1], lz = z * s[2]
    let px = c[0] + lx * ct - ly * st, py = c[1] + lx * st + ly * ct
    // With `top`, the box runs from its foot up to the line: every row keeps its share of the height (snapping only
    // the upper rows flattens their strips into zero-area triangles), and a line under the foot leaves it 5 mm tall.
    if (top) { const foot = c[1] - s[1] / 2; py = foot + (y + 0.5) * Math.max(0.005, top(px) - foot) }
    return [px, py, c[2] + lz]
  })
  return { P, T, slot, clear }
}

/** A steering wheel's rim: `seg` short boxes round a circle across the car, its top leaning forward by `lean`. */
function ring(c, radius, tube, lean, slot, seg = 16) {
  const parts = []
  for (let k = 0; k < seg; k++) {
    const a = (2 * Math.PI * (k + 0.5)) / seg, len = ((2 * Math.PI * radius) / seg) * 1.1
    const b = box([0, 0, 0], [tube, len, tube], slot, { steps: 1 })
    const ca = Math.cos(a), sa = Math.sin(a), cl = Math.cos(lean), sl = Math.sin(lean)
    b.P = b.P.map(([x, y, z]) => {
      // Round the rim in the y-z plane, then lean the plane's top forward (+x) about z.
      const ry = y * ca - z * sa + radius * -sa, rz = y * sa + z * ca + radius * ca
      return [c[0] + x * cl + ry * sl, c[1] - x * sl + ry * cl, c[2] + rz]
    })
    parts.push(b)
  }
  return parts
}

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
  const toFoot = Math.max(0.05, foot[0] - xf)
  // Past the foot the top rises into the cowl, and the clamp lays it on the skin there: the nook under the
  // windscreen's foot is cabin air the dash must fill, or the bare shell shows over it (#1214, the Polygon and patrol).
  const dashTop = (X) => X > foot[0] + 0.02 ? foot[1] + 0.12 : top0 + (foot[1] - 0.01 - top0) * Math.max(0, Math.min(1, (X - xf) / toFoot))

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

  const parts = []
  const width = 2 * half + 0.2, front = foot[0] + 0.1
  // Floor, from the back wall to the toe board.
  parts.push(box([(xBack + front) / 2, floorY - 0.04, middle], [front - xBack + 0.2, 0.08, width], 'floor', { steps: [10, 1, 4] }))
  if (!liner) {
    const dashLen = Math.max(0.3, front - xf)
    parts.push(box([xf + dashLen / 2, (top0 + floorY + 0.08) / 2, middle], [dashLen, top0 - floorY - 0.08, width], 'dash', { steps: [4, 3, 6], top: dashTop, clear: COWL_CLEAR }))
    // The dash's top skin a shade apart, a thin slab along its top.
    parts.push(box([xf + dashLen / 2, top0 - 0.01, middle], [dashLen + 0.01, 0.02, width], 'dashTop', { steps: [4, 1, 6], top: (X) => dashTop(X) + 0.006, clear: COWL_TOP_CLEAR }))
  } else {
    // A pack's dash can stop short of the windscreen (the Richter K3's at 3.19 m, its foot at 3.4 m): a cowl from the
    // dash station on to the foot, under the pack's own dash top where they overlap.
    const cowlLen = Math.max(0.3, front - xf)
    parts.push(box([xf + cowlLen / 2, top0 - 0.01, middle], [cowlLen + 0.01, 0.02, width], 'dashTop', { steps: [4, 1, 6], top: (X) => dashTop(X) + 0.006, clear: COWL_TOP_CLEAR }))
  }
  // Door cards up behind the side glass's foot, each side from the windscreen's foot to the back wall; the clamp lays
  // their outer face on the skin, so they bend with it (fine steps along the car).
  for (const side of [-1, 1]) {
    const inner = side < 0 ? halfLow : halfHigh, top = belt + 0.02
    parts.push(box([(xBack + front) / 2, (floorY + top) / 2, middle + side * (inner + 0.1)], [front - xBack, top - floorY, 0.36], 'card', { steps: [14, 4, 1] }))
    parts.push(box([(xBack + front) / 2, top - 0.05, middle + side * (inner - 0.05)], [front - xBack, 0.03, 0.1], 'cap', { steps: [14, 1, 1] }))
  }
  if (!liner) {
    // The console between the front seats, up to the armrest, forward to the dash.
    parts.push(box([(ex - 0.35 + xf + 0.05) / 2, (floorY + sy + 0.2) / 2, middle], [xf + 0.05 - (ex - 0.35), sy + 0.2 - floorY, 0.2], 'lower', { steps: 3 }))
  }
  const lean = Math.atan(0.22), shoulder = ey - 0.17
  if (!liner) {
    // The front seats: cushion, pedestal, back and headrest, as `cabinOf` lays them (21 cm behind the eye, leaning back).
    for (const s of fronts) {
      const ax = s[0] - before, z = s[2]
      const backFront = (y) => ax - 0.21 + (ey - y) * 0.22
      const cushBack = backFront(sy + 0.05) - 0.06
      parts.push(box([(cushBack + ax + 0.36) / 2, sy - 0.015, z], [ax + 0.36 - cushBack, 0.13, 0.52], 'seat'))
      parts.push(box([ax + 0.08, (floorY + sy - 0.08) / 2, z], [0.36, Math.max(0.04, sy - 0.08 - floorY), 0.38], 'base', { steps: 1 }))
      const backH = shoulder - (sy - 0.02), backY = (shoulder + sy - 0.02) / 2
      parts.push(box([backFront(backY) - 0.06, backY, z], [0.12, backH / Math.cos(lean), 0.5], 'seat', { tilt: lean }))
      for (const b of [-1, 1]) {
        parts.push(box([backFront(backY) - 0.03, backY, z + b * 0.22], [0.13, backH / Math.cos(lean) * 0.9, 0.07], 'bolster', { tilt: lean, steps: 2 }))
      }
      const headY = shoulder + 0.13
      parts.push(box([backFront(headY) - 0.05, headY, z], [0.1, 0.2, 0.27], 'seat', { tilt: lean, steps: 2 }))
    }
  }
  // Behind the front seats: a rear bench where the record has rear seats, then a deck to the back wall under the belt.
  let deckFront = ex - 0.21 + (ey - shoulder) * 0.22 - 0.13, layout = 'two-seat'
  if (rears.length) {
    layout = 'bench'
    const rx = Math.max(...rears.map((s) => s[0])) - before, rsy = rears[0][1], rey = ey + (rsy - sy)
    const rBack = (y) => rx - 0.21 + (rey - y) * 0.3
    parts.push(box([(rBack(rsy) - 0.04 + rx + 0.3) / 2, rsy - 0.02, middle], [rx + 0.3 - rBack(rsy) + 0.04, 0.14, width], 'seat', { steps: 5 }))
    parts.push(box([(rBack(rsy) + rx + 0.3) / 2, (floorY + rsy - 0.09) / 2, middle], [rx + 0.3 - rBack(rsy), Math.max(0.04, rsy - 0.09 - floorY), width], 'base', { steps: 4 }))
    const rTop = Math.min(rey - 0.08, belt + 0.25), rh = rTop - rsy, ry = (rTop + rsy) / 2
    parts.push(box([rBack(ry) - 0.07, ry, middle], [0.14, rh / Math.cos(Math.atan(0.3)), width], 'seat', { tilt: Math.atan(0.3), steps: 5 }))
    // A headrest behind every rear seat the record has; a bench with one seat (the middle) keeps the outboard two too.
    const rests = rears.map((s) => s[2])
    if (rears.length === 1) rests.push(middle - 0.38, middle + 0.38)
    for (const z of rests.filter((z, i) => rests.findIndex((o) => Math.abs(o - z) < 0.2) === i)) {
      parts.push(box([rBack(rTop + 0.09) - 0.05, rTop + 0.09, z], [0.1, 0.17, 0.26], 'bolster', { tilt: Math.atan(0.3), steps: 2 }))
    }
    deckFront = rBack(rsy) - 0.12
  }
  if (deckFront - xBack > 0.05) {
    parts.push(box([(deckFront + xBack) / 2, (floorY + belt - 0.04) / 2, middle], [deckFront - xBack + 0.2, belt - 0.04 - floorY, width], 'card', { steps: 5 }))
  }
  if (!liner) {
    // The steering wheel before the driver: a rim on a lean of 22 degrees (top toward the windscreen), a hub, spokes and
    // its column into the dash.
    const wheelLean = (22 * Math.PI) / 180
    const wx = ex + 0.46 + station.shift, wy = ey - 0.272, R = 0.165
    parts.push(...ring([wx, wy, ez], R, 0.034, wheelLean, 'rim'))
    parts.push(box([wx + 0.01, wy, ez], [0.05, 0.1, 0.13], 'hub', { tilt: -wheelLean, steps: 1 }))
    for (const sz of [-1, 1]) parts.push(box([wx, wy - 0.01, ez + sz * 0.09], [0.02, 0.03, 0.12], 'hub', { tilt: -wheelLean, steps: 1 }))
    const colLen = Math.max(0.12, xf + 0.08 - wx)
    parts.push(box([wx + colLen / 2, wy - colLen * 0.2, ez], [colLen, 0.06, 0.06], 'hub', { tilt: -Math.atan(0.4), steps: 1 }))
  }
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
      tags.set([TRIM_MATTE, HERO_FLAG_DOUBLE_SIDED | HERO_FLAG_ALBEDO_ATLAS, 0, HERO_PART_ID.COCKPIT], (v + i) * 4)
    })
    v += F.length
  }
  if (v > 65535) throw new Error(`hero "${id}" interior exceeds 16-bit indices (${v} vertices)`)
  const bytes = packHeroMesh({ vertices, tags, ranges: Uint32Array.from([0, indices.length, TRIM_MATTE, 0]), indices, atlas: atlasOf(look) })
  validateHeroMesh(bytes)
  return {
    sub: { slot: 'cockpit', id: liner ? 'interior-liner' : 'interior', bytes, visibility: 'cabin' },
    stats: {
      triangles: tris, vertices: v, byteLength: bytes.length, pulled, layout: liner ? `liner, ${layout}` : layout,
      metres: { foot: foot.map((v) => +v.toFixed(3)), floorY: +floorY.toFixed(3), belt: +belt.toFixed(3), half: +half.toFixed(3), xBack: +xBack.toFixed(3), xf: +xf.toFixed(3), top0: +top0.toFixed(3) },
      ms: +(performance.now() - t0).toFixed(1),
    },
  }
}
