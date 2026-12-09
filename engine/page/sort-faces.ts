// A look's faces sorted the way the GPU takes them (pieces.ts draws them): its own module so the worker that makes
// a car's smooth faces (streetfaces.ts) can sort them too, off the page's thread (#958), without pieces.ts's GPU code.
import type { CrashOpening } from './crash-opening.ts'
import type { DeformState } from './deform.ts'
import type { HeroFaceCoverer } from './hero-vehicle.ts'
import type { Born } from './told.ts'
import { releaseBuffer } from './wasm.ts'

/**
 * A look's faces sorted for the GPU: `count` faces of six words, the last `glass` of them glass; `hasLamp` when one is
 * a lamp. `groups`, on a large undamaged look, splits its solid faces into runs by which way they face (`GROUP_WORDS`
 * floats a run, `faceGroups`), so the draw can leave out a run whose every face is turned away from the eye (#957).
 */
export interface SortedFaces {
  sorted: Uint32Array<ArrayBuffer>
  count: number
  glass: number
  hasLamp: boolean
  groups?: Float32Array<ArrayBuffer>
}

/**
 * A look's faces as the GPU takes them, six words a face: the solid ones first, then the glass, each with its corners'
 * smooth words (#38), 0 where it has none. When `deform` is supplied, only merged rows whose bounding box overlaps an
 * active dent sphere (with conservative displacement margin) or a torn opening are split into 1-cell unit faces (#37);
 * undamaged regions stay merged, cutting dented-vehicle vertex load several-fold with identical geometry.
 */
/** Optional bounded scratch buffers for `sortFaces` so repeated uploads reuse backing stores without V8 external-memory churn (#544). */
export interface SortFacesScratch {
  words(need: number): Uint32Array<ArrayBuffer>
  mask(need: number): Uint8Array<ArrayBuffer>
}

export function sortFaces(born: Pick<Born, 'faces' | 'smooth'>, deform: DeformState | undefined, openings: readonly CrashOpening[], scratch?: SortFacesScratch, coverer?: HeroFaceCoverer): SortedFaces {
  const all = born.faces, smooth = born.smooth, total = all.length / 2
  const spheres: number[] = []
  if (deform?.dentCount) {
    const n = Math.min(deform.dentCount, deform.dents.length)
    for (let i = 0; i < n; i++) {
      const d = deform.dents[i]
      if (d.radius <= 0.0001) continue
      const r = d.radius + 1.2 * d.depth + 2.0
      spheres.push(d.center[0], d.center[1], d.center[2], r * r)
    }
  }
  const boxes: number[] = []
  for (const op of openings) {
    if (!op.removed.size) continue
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
    for (const where of op.removed) {
      const x = where & 1023, y = (where >>> 10) & 1023, z = (where >>> 20) & 1023
      if (x < x0) x0 = x; if (x > x1) x1 = x
      if (y < y0) y0 = y; if (y > y1) y1 = y
      if (z < z0) z0 = z; if (z > z1) z1 = z
    }
    boxes.push(x0, y0, z0, x1, y1, z1)
  }
  if (coverer?.allCovered && openings.length === 0) {
    return { sorted: new Uint32Array(0), count: 0, glass: 0, hasLamp: false }
  }
  const hasSplit = coverer !== undefined || spheres.length > 0 || boxes.length > 0
  const needsSplit = (a: number, b: number): boolean => {
    const long = (b & 255) || 1
    if (coverer !== undefined) return true
    if (long <= 1 && !boxes.length) return false
    const sx = a & 1023, sy = (a >>> 10) & 1023, sz = (a >>> 20) & 1023
    const axis = (b >>> 8) & 3
    // Cell-coordinate bounding box of the row's cells [x0..x1] x [y0..y1] x [z0..z1] (inclusive cell indices).
    const x1 = axis === 0 ? sx : sx + long - 1
    const z1 = axis === 0 ? sz + long - 1 : sz
    for (let i = 0; i < boxes.length; i += 6) {
      if (x1 >= boxes[i] && sx <= boxes[i + 3] && sy >= boxes[i + 1] && sy <= boxes[i + 4] && z1 >= boxes[i + 2] && sz <= boxes[i + 5]) return true
    }
    if (long <= 1) return false
    // Vertex-coordinate AABB of the quad row for dent sphere overlap test.
    const vx1 = x1 + 1, vy1 = sy + 1, vz1 = z1 + 1
    for (let i = 0; i < spheres.length; i += 4) {
      const cx = spheres[i], cy = spheres[i + 1], cz = spheres[i + 2], r2 = spheres[i + 3]
      const dx = cx < sx ? sx - cx : cx > vx1 ? cx - vx1 : 0
      const dy = cy < sy ? sy - cy : cy > vy1 ? cy - vy1 : 0
      const dz = cz < sz ? sz - cz : cz > vz1 ? cz - vz1 : 0
      if (dx * dx + dy * dy + dz * dz <= r2) return true
    }
    return false
  }
  let splitMask: Uint8Array | null = null
  let ownSplitMask = false
  let size = total
  if (hasSplit) {
    if (scratch) {
      splitMask = scratch.mask(total)
      splitMask.fill(0, 0, total)
    } else {
      splitMask = new Uint8Array(total)
      ownSplitMask = true
    }
    size = 0
    for (let f = 0; f < total; f++) {
      const a = all[f * 2], b = all[f * 2 + 1]
      if (needsSplit(a, b)) {
        splitMask[f] = 1
        size += (b & 255) || 1
      } else {
        size++
      }
    }
  }
  const neededWords = (size + openings.reduce((sum, opening) => sum + opening.walls.length / 2, 0)) * 6
  const sorted = scratch ? scratch.words(neededWords) : new Uint32Array(neededWords)
  let at = 0, glass = 0, hasLamp = false
  try {
  for (const glassy of [false, true]) {
    // Interior walls are solid and draw before the glass. Their square normals
    // catch light on the recessed edge of the broken lamp surround.
    if (glassy) for (const opening of openings) for (let w = 0; w < opening.walls.length; w += 2) {
      const wb = opening.walls[w + 1]
      if (((wb >>> 16) & 15) === 15) hasLamp = true
      sorted[at * 6] = opening.walls[w]
      sorted[at * 6 + 1] = wb
      sorted[at * 6 + 2] = 0; sorted[at * 6 + 3] = 0; sorted[at * 6 + 4] = 0; sorted[at * 6 + 5] = 0
      at++
    }
    for (let f = 0; f < total; f++) {
      const a = all[f * 2], b = all[f * 2 + 1]
      const mat = (b >>> 16) & 15
      if ((mat === 11) !== glassy) continue
      if (mat === 15) hasLamp = true
      const split = splitMask !== null && splitMask[f] === 1
      if (!split) {
        sorted[at * 6] = a; sorted[at * 6 + 1] = b
        if (smooth) {
          sorted[at * 6 + 2] = smooth[f * 4]; sorted[at * 6 + 3] = smooth[f * 4 + 1]
          sorted[at * 6 + 4] = smooth[f * 4 + 2]; sorted[at * 6 + 5] = smooth[f * 4 + 3]
        } else {
          sorted[at * 6 + 2] = 0; sorted[at * 6 + 3] = 0; sorted[at * 6 + 4] = 0; sorted[at * 6 + 5] = 0
        }
        at++
        if (glassy) glass++
        continue
      }
      const long = (b & 255) || 1, axis = (b >>> 8) & 3
      for (let k = 0; k < long; k++) {
        // Along x for faces that look along y or z, along z for those that look along x (pieces.ts `vs`).
        const start = axis === 0 ? a + (k << 20) : a + k
        if (coverer !== undefined && (coverer.allCovered || coverer.covered(start & 1023, (start >>> 10) & 1023, (start >>> 20) & 1023, axis, (b >>> 10) & 1, mat))) continue
        if (openings[0]?.removed.has(start) || openings[1]?.removed.has(start)) continue
        sorted[at * 6] = start >>> 0; sorted[at * 6 + 1] = ((b & ~255) | 1) >>> 0
        if (smooth) {
          sorted[at * 6 + 2] = smooth[f * 4]; sorted[at * 6 + 4] = smooth[f * 4 + 2]
          const last = k === long - 1
          sorted[at * 6 + 3] = smooth[f * 4 + (last ? 1 : 0)]; sorted[at * 6 + 5] = smooth[f * 4 + (last ? 3 : 2)]
        } else {
          sorted[at * 6 + 2] = 0; sorted[at * 6 + 3] = 0; sorted[at * 6 + 4] = 0; sorted[at * 6 + 5] = 0
        }
        at++
        if (glassy) glass++
      }
    }
  }
  const out = at * 6 < sorted.length ? sorted.subarray(0, at * 6) : sorted
  // Only a look drawn as made: a dented one's corners move (deform.ts), and a torn one's walls sit among its solid faces.
  // A hero's cover (hero-vehicle.ts) splits every face to one cell on the page's thread: not sorted again there.
  const groups = spheres.length === 0 && boxes.length === 0 && openings.length === 0 && coverer === undefined ? faceGroups(out, at - glass) : undefined
  return { sorted: out, count: at, glass, hasLamp, ...(groups ? { groups } : {}) }
  } finally {
    if (ownSplitMask && splitMask) releaseBuffer(splitMask.buffer)
  }
}

/**
 * Faces turned away from the eye (#957). The solid pipeline culls back faces (pieces.ts `drawn`), but each such face
 * still runs the vertex shader on its four corners first: half a closed car's faces, from outside. A large look's solid
 * faces are put in runs, each with what bounds which way its faces can face and where they lie, and the draw leaves out
 * a run when every face of it is turned away (`groupTurnedAway`), so the GPU drops the same faces it dropped before.
 *
 * A face with no smooth words lies flat in its square plane: those are put in runs by the way they look, and the test
 * of such a run is exact (it is left out when no face of it faces the eye). A smooth face's corners are moved along
 * their smooth normals (pieces.ts `vs`, by up to a cell and a half), so its two triangles lean off the square: a riser
 * on a hood leans up as far as the hood does. Those are put in runs by the way their drawn triangles look (the axis
 * their two normals' sum is nearest), each run with its largest lean, and are left out only when the eye is behind
 * every face that leans that much (conservative). A face leaning more than 50 degrees, or with a triangle of no area,
 * goes in a last run that is always drawn. A smooth face's runs hold only while its corners are moved (`smoothOn` 2 on
 * a thing of fine cells); when they are not, its triangles lie in their square planes and those runs are drawn whole.
 */
/** Floats a run: first face, faces, axis x y z, sine of its largest lean, its corners' box (min x y z, max x y z), kind. */
export const GROUP_WORDS = 13
/** A run's kind: its faces lie in their square planes; their corners are moved (smooth); or it is always drawn. */
export const GROUP_FLAT = 0, GROUP_SMOOTH = 1, GROUP_ALWAYS = 2
/** Smallest look whose solid faces are put in runs: a run more is a draw more (see `RUN_GAP`). */
export const GROUP_MIN_FACES = 4096
/** A run turned away is left out only when it holds this many faces: a draw more costs about as much as their vertices. */
export const RUN_GAP = 512
/** A smooth face whose triangle leans more than this from its cell's middle is always drawn. */
const LEAN_MOST = Math.cos((50 * Math.PI) / 180)
/** A smooth word's normal (pieces.ts `unfold`), into `out` at `o`. */
const unfoldInto = (word: number, out: Float64Array, o: number): void => {
  const fx = ((word & 1023) / 1022) * 2 - 1, fy = (((word >>> 10) & 1023) / 1022) * 2 - 1
  let x = fx, y = fy
  const z = 1 - Math.abs(fx) - Math.abs(fy)
  const t = Math.max(-z, 0)
  x += x >= 0 ? -t : t
  y += y >= 0 ? -t : t
  const l = Math.sqrt(x * x + y * y + z * z)
  out[o] = x / l; out[o + 1] = y / l; out[o + 2] = z / l
}

/**
 * The four corners of a face as pieces.ts `vs` draws them, in strip order (the vertex index 0..3), into `out` (12
 * floats): moved along their smooth normals when `moved`. The same arithmetic as the shader's, in doubles.
 */
export const faceCorners = (words: Uint32Array, f: number, moved: boolean, out: Float64Array): void => {
  const a = words[f * 6], b = words[f * 6 + 1]
  const sx = a & 1023, sy = (a >>> 10) & 1023, sz = (a >>> 20) & 1023
  const long = b & 255, axis = (b >>> 8) & 3, side = (b >>> 10) & 1
  const flip = axis === 2 ? side < 1 : side > 0
  for (let v = 0; v < 4; v++) {
    const vi = flip ? v ^ 1 : v, cu = vi & 1, cv = vi >> 1, o = v * 3
    if (axis === 1) { out[o] = sx + cu * long; out[o + 1] = sy + side; out[o + 2] = sz + cv }
    else if (axis === 2) { out[o] = sx + cu * long; out[o + 1] = sy + cv; out[o + 2] = sz + side }
    else { out[o] = sx + side; out[o + 1] = sy + cv; out[o + 2] = sz + cu * long }
    const word = words[f * 6 + 2 + (vi & 3)]
    if (moved && word >>> 31) {
      unfoldInto(word, scratchN, 0)
      const m = (((word >>> 20) & 63) - 32) * 0.046875
      out[o] += scratchN[0] * m; out[o + 1] += scratchN[1] * m; out[o + 2] += scratchN[2] * m
    }
  }
}
const scratchN = new Float64Array(3)
const corners = new Float64Array(12), flat = new Float64Array(12), tri = new Float64Array(6)

/**
 * The normals of a face's two triangles as the GPU winds them, turned to its front (the side the back-face cull keeps),
 * into `tri` (two unit vectors); false when either has no area to speak of. The front is fixed by the same triangles
 * unmoved, which pieces.ts `vs` winds to look out of the face's square side.
 */
const frontNormals = (words: Uint32Array, f: number): boolean => {
  faceCorners(words, f, true, corners)
  faceCorners(words, f, false, flat)
  const b = words[f * 6 + 1], axis = (b >>> 8) & 3, out = ((b >>> 10) & 1) ? 1 : -1
  // Triangle 0 is corners 0 1 2, triangle 1 is 2 1 3 (a strip's second triangle, wound the same way).
  for (let t = 0; t < 2; t++) {
    const i = t === 0 ? 0 : 6, j = 3, k = t === 0 ? 6 : 9
    const fux = flat[j] - flat[i], fuy = flat[j + 1] - flat[i + 1], fuz = flat[j + 2] - flat[i + 2]
    const fvx = flat[k] - flat[i], fvy = flat[k + 1] - flat[i + 1], fvz = flat[k + 2] - flat[i + 2]
    const flatN = axis === 0 ? fuy * fvz - fuz * fvy : axis === 1 ? fuz * fvx - fux * fvz : fux * fvy - fuy * fvx
    const sign = flatN * out > 0 ? 1 : -1
    const ux = corners[j] - corners[i], uy = corners[j + 1] - corners[i + 1], uz = corners[j + 2] - corners[i + 2]
    const vx = corners[k] - corners[i], vy = corners[k + 1] - corners[i + 1], vz = corners[k + 2] - corners[i + 2]
    const nx = (uy * vz - uz * vy) * sign, ny = (uz * vx - ux * vz) * sign, nz = (ux * vy - uy * vx) * sign
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz)
    // Twice the area in square cells: a sliver of a hundredth of a cell is not trusted to face either way.
    if (!(l > 0.01)) return false
    tri[t * 3] = nx / l; tri[t * 3 + 1] = ny / l; tri[t * 3 + 2] = nz / l
  }
  return true
}

/**
 * A face's key: which way it looks, and how. A flat face's key is its square side (six). A smooth face's is the cell
 * its triangles' summed normal falls in on a cube of `BINS` x `BINS` cells a side (one: the side), and its run's axis
 * that cell's middle. (Finer cells, two or three a side, were tried on the default fine car: they left out no more
 * faces, 13 to 19 per cent at 6.5 m, for two to four times the draws, as a cell's faces lie all over the car.) Keys come in pairs that look opposite ways (a square side and the one facing it, a cell and its antipode),
 * and within a pair the faces are sorted along the second's axis and cut into slices (`SLICES`), each a run with its
 * own box: the first's faces are turned away from an eye below them and the second's from one above, so what is kept
 * of a pair is the top of the one and the bottom of the other, one range, drawn as one (`runsToDraw`). Last come
 * those always drawn.
 */
const BINS = 1
const SLOTS = 6 + 6 * BINS * BINS + 1, ALWAYS_SLOT = SLOTS - 1
/** Each slot's axis, the axis its pair is sorted along, and kind. */
const SLOT_AXIS = new Float64Array(SLOTS * 3), SLOT_ALONG = new Float64Array(SLOTS * 3), SLOT_KIND = new Uint8Array(SLOTS)
/** A smooth face's slot by its side (axis * 2 + up) and cell. */
const SMOOTH_SLOT = new Uint8Array(6 * BINS * BINS)
{
  let slot = 0
  const put = (axis: number[], along: number[], kind: number) => {
    const l = Math.hypot(axis[0], axis[1], axis[2])
    for (let e = 0; e < 3; e++) { SLOT_AXIS[slot * 3 + e] = axis[e] / l; SLOT_ALONG[slot * 3 + e] = along[e] }
    SLOT_KIND[slot] = kind
    return slot++
  }
  const unit = (a: number, v: number) => { const u = [0, 0, 0]; u[a] = v; return u }
  // The middle of cell i j on side `a` (up or down): the side's axis, and across it, u then v.
  const middle = (a: number, up: boolean, i: number, j: number) => { const d = [0, 0, 0]; d[a] = up ? 1 : -1; d[(a + 1) % 3] = -1 + (2 * i + 1) / BINS; d[(a + 2) % 3] = -1 + (2 * j + 1) / BINS; return d }
  for (let a = 0; a < 3; a++) { put(unit(a, -1), unit(a, 1), GROUP_FLAT); put(unit(a, 1), unit(a, 1), GROUP_FLAT) }
  for (let a = 0; a < 3; a++) for (let i = 0; i < BINS; i++) for (let j = 0; j < BINS; j++) {
    const top = middle(a, true, i, j), l = Math.hypot(top[0], top[1], top[2]), along = top.map((v) => v / l)
    SMOOTH_SLOT[(a * 2) * BINS * BINS + (BINS - 1 - i) * BINS + (BINS - 1 - j)] = put(middle(a, false, BINS - 1 - i, BINS - 1 - j), along, GROUP_SMOOTH)
    SMOOTH_SLOT[(a * 2 + 1) * BINS * BINS + i * BINS + j] = put(top, along, GROUP_SMOOTH)
  }
  put([0, 0, 0], [0, 0, 0], GROUP_ALWAYS)
}
/** Slices a pair is cut into along its axis, and the fewest faces a slice holds. */
const SLICES = 8, SLICE_MIN = 512
/** The most runs a look has, and so the most ranges `runsToDraw` writes (two words each). */
export const MAX_RUNS = (SLOTS - 1) * SLICES + 1
let faceLean = 1, faceAlong = 0
/** The slot of face `f` (`SLOT_AXIS`); sets `faceLean` (the cosine of its farther triangle from the slot's axis),
 *  `faceAlong` (its middle along its pair's axis, in cells), and leaves its corners in `corners` (and, smooth, unmoved
 *  in `flat`). */
const classify = (sorted: Uint32Array, f: number): number => {
  const w = f * 6, b = sorted[w + 1]
  const smooth = ((sorted[w + 2] | sorted[w + 3] | sorted[w + 4] | sorted[w + 5]) >>> 31) !== 0
  if (!smooth) {
    const axis = (b >>> 8) & 3
    faceCorners(sorted, f, false, corners)
    faceLean = 1; faceAlong = corners[axis]
    return axis * 2 + ((b >>> 10) & 1)
  }
  if (!frontNormals(sorted, f)) { faceLean = 1; faceAlong = 0; return ALWAYS_SLOT }
  // The cube's side and cell the two normals' sum points at, and how far the farther of them leans from its middle.
  const sx = tri[0] + tri[3], sy = tri[1] + tri[4], sz = tri[2] + tri[5]
  const ax = Math.abs(sx), ay = Math.abs(sy), az = Math.abs(sz)
  const a = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2
  const m = a === 0 ? sx : a === 1 ? sy : sz, am = Math.abs(m)
  const u = (a === 0 ? sy : a === 1 ? sz : sx) / am, v = (a === 0 ? sz : a === 1 ? sx : sy) / am
  const i = Math.min(BINS - 1, Math.max(0, Math.floor(((u + 1) / 2) * BINS))), j = Math.min(BINS - 1, Math.max(0, Math.floor(((v + 1) / 2) * BINS)))
  const slot = SMOOTH_SLOT[(a * 2 + (m > 0 ? 1 : 0)) * BINS * BINS + i * BINS + j]
  const s3 = slot * 3, cx = SLOT_AXIS[s3], cy = SLOT_AXIS[s3 + 1], cz = SLOT_AXIS[s3 + 2]
  const c = Math.min(tri[0] * cx + tri[1] * cy + tri[2] * cz, tri[3] * cx + tri[4] * cy + tri[5] * cz)
  if (c < LEAN_MOST) { faceLean = 1; faceAlong = 0; return ALWAYS_SLOT }
  faceLean = c
  faceAlong = ((corners[0] + corners[3] + corners[6] + corners[9]) * SLOT_ALONG[s3] + (corners[1] + corners[4] + corners[7] + corners[10]) * SLOT_ALONG[s3 + 1] + (corners[2] + corners[5] + corners[8] + corners[11]) * SLOT_ALONG[s3 + 2]) * 0.25
  return slot
}

/**
 * Puts the first `solid` faces of `sorted` in runs (in place) and returns the runs, or undefined for a look too small
 * to be worth more than one draw.
 */
export function faceGroups(sorted: Uint32Array<ArrayBuffer>, solid: number): Float32Array<ArrayBuffer> | undefined {
  if (solid < GROUP_MIN_FACES) return undefined
  const keys = new Uint8Array(solid), along = new Uint16Array(solid), order = new Uint32Array(solid), byAlong = new Uint32Array(solid), leans = new Float32Array(solid)
  const counts = new Uint32Array(SLOTS)
  const ALONG = 2 * 3600
  const alongCounts = new Uint32Array(ALONG + 1)
  try {
    for (let f = 0; f < solid; f++) {
      const key = classify(sorted, f)
      keys[f] = key; counts[key]++; leans[f] = faceLean
      const a = Math.max(0, Math.min(ALONG, Math.round((faceAlong + 1800) * 2)))
      along[f] = a; alongCounts[a]++
    }
    // Sorted along the axis, then (stably) by key.
    for (let a = 0, at = 0; a <= ALONG; a++) { const n = alongCounts[a]; alongCounts[a] = at; at += n }
    for (let f = 0; f < solid; f++) byAlong[alongCounts[along[f]]++] = f
    const start = new Uint32Array(SLOTS)
    for (let k = 0, at = 0; k < SLOTS; k++) { start[k] = at; at += counts[k] }
    for (let i = 0; i < solid; i++) { const f = byAlong[i]; order[start[keys[f]]++] = f }
    const copy = sorted.slice(0, solid * 6)
    try {
      for (let i = 0; i < solid; i++) {
        const from = order[i] * 6, to = i * 6
        for (let e = 0; e < 6; e++) sorted[to + e] = copy[from + e]
      }
    } finally { releaseBuffer(copy.buffer) }
    let runs = 0
    for (let k = 0; k < SLOTS; k++) if (counts[k]) runs += k === ALWAYS_SLOT ? 1 : Math.max(1, Math.min(SLICES, Math.floor(counts[k] / SLICE_MIN)))
    const groups = new Float32Array(runs * GROUP_WORDS)
    let at = 0, r = 0
    for (let k = 0; k < SLOTS; k++) {
      const n = counts[k]
      if (!n) continue
      const slices = k === ALWAYS_SLOT ? 1 : Math.max(1, Math.min(SLICES, Math.floor(n / SLICE_MIN)))
      const kind = SLOT_KIND[k]
      for (let s = 0; s < slices; s++) {
        const first = at + Math.floor((n * s) / slices), end = at + Math.floor((n * (s + 1)) / slices)
        let lean = 1, x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
        for (let f = first; f < end; f++) {
          // (Its lean as classified, rounded down to a float: a lean taken a little larger only narrows the cone.)
          const fl = Math.fround(leans[order[f]]) - 1e-6
          if (fl < lean) lean = fl
          faceCorners(sorted, f, true, corners)
          if (kind !== GROUP_FLAT) faceCorners(sorted, f, false, flat)
          // A smooth run's box holds its corners moved and unmoved; a flat run's, its faces' square corners.
          for (let pass = 0; pass < (kind === GROUP_FLAT ? 1 : 2); pass++) {
            const pts = pass === 0 ? corners : flat
            for (let v = 0; v < 12; v += 3) {
              const x = pts[v], y = pts[v + 1], z = pts[v + 2]
              if (x < x0) x0 = x; if (y < y0) y0 = y; if (z < z0) z0 = z
              if (x > x1) x1 = x; if (y > y1) y1 = y; if (z > z1) z1 = z
            }
          }
        }
        const g = r * GROUP_WORDS
        groups[g] = first; groups[g + 1] = end - first
        groups[g + 2] = SLOT_AXIS[k * 3]; groups[g + 3] = SLOT_AXIS[k * 3 + 1]; groups[g + 4] = SLOT_AXIS[k * 3 + 2]
        // The sine of the largest lean, rounded up a little: a run's normals are taken from doubles, the GPU's from floats.
        groups[g + 5] = kind === GROUP_SMOOTH ? Math.min(1, Math.sqrt(Math.max(0, 1 - lean * lean)) + 0.01) : 0
        groups[g + 6] = x0; groups[g + 7] = y0; groups[g + 8] = z0; groups[g + 9] = x1; groups[g + 10] = y1; groups[g + 11] = z1
        groups[g + 12] = kind
        r++
      }
      at += n
    }
    return groups
  } finally {
    releaseBuffer(keys.buffer); releaseBuffer(along.buffer); releaseBuffer(order.buffer); releaseBuffer(byAlong.buffer); releaseBuffer(alongCounts.buffer); releaseBuffer(leans.buffer)
  }
}

/**
 * Whether every face of run `g` of `groups` is turned away from an eye at `ex ey ez` in the look's own cells, by at
 * least `margin` cells: each corner of the run's box lies inside the cone, apex the eye, around the run's axis, that is
 * narrowed by the run's largest lean. The cone is convex, so its corners inside put every face inside, and a face
 * there, leaning no more than that from the axis, has the eye behind its plane. `moved` is whether smooth faces' corners
 * are moved as drawn; when they are not, a smooth run is never turned away (its faces lie in their square planes).
 */
export function groupTurnedAway(groups: Float32Array, g: number, ex: number, ey: number, ez: number, moved: boolean, margin = 0.05): boolean {
  const o = g * GROUP_WORDS, kind = groups[o + 12]
  if (kind === GROUP_ALWAYS || (kind === GROUP_SMOOTH && !moved)) return false
  const ax = groups[o + 2], ay = groups[o + 3], az = groups[o + 4], lean = groups[o + 5]
  for (let c = 0; c < 8; c++) {
    const dx = groups[o + 6 + (c & 1 ? 3 : 0)] - ex
    const dy = groups[o + 7 + (c & 2 ? 3 : 0)] - ey
    const dz = groups[o + 8 + (c & 4 ? 3 : 0)] - ez
    const along = dx * ax + dy * ay + dz * az
    if (along - (lean > 0 ? lean * Math.hypot(dx, dy, dz) : 0) < margin) return false
  }
  return true
}

/**
 * The ranges of a look's solid faces to draw for an eye at `ex ey ez` in its own cells, into `out` as first and count
 * pairs, and how many pairs: its runs in order, those next to each other drawn as one, a run turned away left out when
 * it holds at least `gap` faces (one draw more for fewer costs more than their vertices). pieces.ts draws these.
 */
export function runsToDraw(groups: Float32Array, ex: number, ey: number, ez: number, moved: boolean, gap: number, out: Uint32Array): number {
  // (`out` holds `MAX_RUNS` ranges; a look with more runs, from an older sort, is drawn whole.)
  if (groups.length / GROUP_WORDS > out.length / 2) { out[0] = 0; out[1] = groups.length ? groups[groups.length - GROUP_WORDS] + groups[groups.length - GROUP_WORDS + 1] : 0; return 1 }
  let n = 0, from = 0, to = 0
  for (let g = 0, runs = groups.length / GROUP_WORDS; g < runs; g++) {
    const first = groups[g * GROUP_WORDS], count = groups[g * GROUP_WORDS + 1]
    if (count >= gap && groupTurnedAway(groups, g, ex, ey, ez, moved)) continue
    if (first !== to) {
      if (to > from) { out[n * 2] = from; out[n * 2 + 1] = to - from; n++ }
      from = first
    }
    to = first + count
  }
  if (to > from) { out[n * 2] = from; out[n * 2 + 1] = to - from; n++ }
  return n
}

/**
 * The eye at `eye` (world cells) in the own cells of a piece at `pos` turned by `rot` (a quaternion) with cells of
 * `cell` and its middle at `com`: the inverse of pieces.ts `vs`, world = pos + turn * ((p - com) * cell). Into `out`;
 * false when the turn has no inverse.
 */
export function eyeInCells(rot: readonly number[], pos: readonly number[], cell: number, com: readonly number[], eye: readonly number[], out: number[], at = 0): boolean {
  const [x, y, z, w] = rot
  const m00 = 1 - 2 * (y * y + z * z), m10 = 2 * (x * y + z * w), m20 = 2 * (x * z - y * w)
  const m01 = 2 * (x * y - z * w), m11 = 1 - 2 * (x * x + z * z), m21 = 2 * (y * z + x * w)
  const m02 = 2 * (x * z + y * w), m12 = 2 * (y * z - x * w), m22 = 1 - 2 * (x * x + y * y)
  const det = m00 * (m11 * m22 - m12 * m21) - m01 * (m10 * m22 - m12 * m20) + m02 * (m10 * m21 - m11 * m20)
  if (!(Math.abs(det) > 1e-9) || !(cell > 0)) return false
  const k = 1 / (det * cell)
  const dx = eye[0] - pos[0], dy = eye[1] - pos[1], dz = eye[2] - pos[2]
  out[at] = com[0] + k * ((m11 * m22 - m12 * m21) * dx + (m02 * m21 - m01 * m22) * dy + (m01 * m12 - m02 * m11) * dz)
  out[at + 1] = com[1] + k * ((m12 * m20 - m10 * m22) * dx + (m00 * m22 - m02 * m20) * dy + (m02 * m10 - m00 * m12) * dz)
  out[at + 2] = com[2] + k * ((m10 * m21 - m11 * m20) * dx + (m01 * m20 - m00 * m21) * dy + (m00 * m11 - m01 * m10) * dz)
  return true
}
