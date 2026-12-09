// A piece's solid faces grouped by which way they look and where they are, so a frame hands the GPU only the groups
// that can face the eye (#957). The pieces' pass culls back faces in hardware, but only after each one's four corners
// have been shaded and its two triangles set up: on Apple's GPU that work was 2.4 ms of a 25 ms chase frame for a car's
// faces, about half of them turned away. A group here is left out only when every triangle in it faces away from the
// eye at every point, by the same test the hardware makes (a triangle is seen from the side its front normal points
// to), so what is drawn is exactly what was drawn before.
//
// The geometry is the vertex shader's own (pieces.ts `vs`): a face of six words, a row of `long` cells looking along
// one axis, its corners in the strip's order, each corner moved along its smooth normal when smooth faces are shaped
// (`smoothOn` 2). The groups are of the shaped quads: a look with smooth corners may be left out by them only when it is
// drawn shaped (pieces.ts asks `smoothOn` > 1.5 and cells finer than the world's), else it is drawn whole. A face's square
// and shaped quads can look 45 degrees apart, and counting both made every group's cone too wide to leave much out.
// Dents move corners further (deform.ts): a dented piece is drawn whole (`facingRuns` is not asked for it).

/** The groups of one look's solid faces, in the order the faces now lie (`coneFaces` reorders them). */
export interface FaceCones {
  /** Per group, `STRIDE` floats: first face, face count, axis x y z, sine of its half-angle (2: never left out), box low x y z, high x y z. */
  readonly groups: Float32Array<ArrayBuffer>
  /** Per direction bucket, `STRIDE` floats as a group's, its first face and count standing for its first group and group count. */
  readonly buckets: Float32Array<ArrayBuffer>
  /** Solid faces covered: the first `faces` of the look. */
  readonly faces: number
  /** No face has a smooth corner, so its square quad is its shaped one and the groups hold however it is drawn. */
  readonly square: boolean
}

export const STRIDE = 12
/** Looks with fewer solid faces than this are drawn whole: the test would cost more than it saves. */
export const MIN_FACES = 1024
/** Added to every half-angle (radians, about 2 degrees) and every distance (cells), for the GPU's float32 corners. */
const ANGLE_MARGIN = 0.035
const DIST_MARGIN = 0.02
const SIDE = 4 // a bucket's grid across a cube face
const DIRS = 6 * SIDE * SIDE
const ALWAYS = DIRS // the bucket of faces with a triangle too thin to say which way it looks
const CELLS = 3 // the spatial grid inside a bucket, per axis

/** A smooth word's normal (pieces.ts `unfold`). */
function unfold(word: number, out: Float64Array, o: number): void {
  const fx = (word & 1023) / 1022 * 2 - 1, fy = ((word >>> 10) & 1023) / 1022 * 2 - 1
  let x = fx, y = fy
  const z = 1 - Math.abs(fx) - Math.abs(fy)
  const t = Math.max(-z, 0)
  x += x >= 0 ? -t : t
  y += y >= 0 ? -t : t
  const l = Math.sqrt(x * x + y * y + z * z) || 1
  out[o] = x / l; out[o + 1] = y / l; out[o + 2] = z / l
}

const lit = new Float64Array(3)
/**
 * A face's eight corners (square quad, then shaped quad; each in the strip's vertex order) into `corners` (24 numbers),
 * and its four triangles' front normals, unit length or 0 when too thin, into `normals` (12 numbers).
 */
export function faceGeometry(words: Uint32Array, f: number, corners: Float64Array, normals: Float64Array): void {
  const a = words[f * 6], b = words[f * 6 + 1]
  const sx = a & 1023, sy = (a >>> 10) & 1023, sz = (a >>> 20) & 1023
  const long = b & 255, axis = (b >>> 8) & 3, side = (b >>> 10) & 1
  const flip = axis === 2 ? side === 0 : side === 1
  for (let v = 0; v < 4; v++) {
    const vi = flip ? v ^ 1 : v
    const cu = vi & 1, cv = vi >>> 1
    let x = sx, y = sy, z = sz
    if (axis === 1) { x += cu * long; y += side; z += cv }
    else if (axis === 2) { x += cu * long; y += cv; z += side }
    else { x += side; y += cv; z += cu * long }
    const o = v * 3
    corners[o] = x; corners[o + 1] = y; corners[o + 2] = z
    const word = words[f * 6 + 2 + (vi & 3)]
    if (word >>> 31) {
      unfold(word, lit, 0)
      const by = (((word >>> 20) & 63) - 32) * 0.046875
      corners[12 + o] = x + lit[0] * by; corners[12 + o + 1] = y + lit[1] * by; corners[12 + o + 2] = z + lit[2] * by
    } else {
      corners[12 + o] = x; corners[12 + o + 1] = y; corners[12 + o + 2] = z
    }
  }
  // A strip's triangles: (0 1 2) and (2 1 3), both wound as the face's front (pieces.ts `vs` turns every face so).
  for (let q = 0; q < 2; q++) {
    const c = q * 12
    for (let t = 0; t < 2; t++) {
      const i0 = t === 0 ? 0 : 2, i1 = 1, i2 = t === 0 ? 2 : 3
      const ax = corners[c + i1 * 3] - corners[c + i0 * 3], ay = corners[c + i1 * 3 + 1] - corners[c + i0 * 3 + 1], az = corners[c + i1 * 3 + 2] - corners[c + i0 * 3 + 2]
      const bx = corners[c + i2 * 3] - corners[c + i0 * 3], by = corners[c + i2 * 3 + 1] - corners[c + i0 * 3 + 1], bz = corners[c + i2 * 3 + 2] - corners[c + i0 * 3 + 2]
      const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz), o = (q * 2 + t) * 3
      if (l < 1e-6) { normals[o] = 0; normals[o + 1] = 0; normals[o + 2] = 0 }
      else { normals[o] = nx / l; normals[o + 1] = ny / l; normals[o + 2] = nz / l }
    }
  }
}

const corners = new Float64Array(24), normals = new Float64Array(12)

/** Which bucket a face's normals put it in (`ALWAYS` when a triangle is too thin to say). */
function bucketOf(): number {
  let mx = 0, my = 0, mz = 0
  for (let k = 2; k < 4; k++) {
    const x = normals[k * 3], y = normals[k * 3 + 1], z = normals[k * 3 + 2]
    if (x === 0 && y === 0 && z === 0) return ALWAYS
    mx += x; my += y; mz += z
  }
  const ax = Math.abs(mx), ay = Math.abs(my), az = Math.abs(mz)
  let major: number, s: number, u: number, v: number
  if (ax >= ay && ax >= az) { major = 0; s = mx; u = my / ax; v = mz / ax }
  else if (ay >= az) { major = 1; s = my; u = mx / ay; v = mz / ay }
  else { major = 2; s = mz; u = mx / az; v = my / az }
  if (!(Math.abs(s) > 0)) return ALWAYS
  const iu = Math.min(SIDE - 1, Math.max(0, Math.floor((u + 1) * 0.5 * SIDE)))
  const iv = Math.min(SIDE - 1, Math.max(0, Math.floor((v + 1) * 0.5 * SIDE)))
  return ((major * 2 + (s > 0 ? 1 : 0)) * SIDE + iu) * SIDE + iv
}

/**
 * Groups the first `solid` faces of `sorted` (six words a face, as sort-faces.ts lays them) in place, and says each
 * group's way and box. Undefined, with the faces untouched, for a look too small to be worth it.
 */
export function coneFaces(sorted: Uint32Array, solid: number): FaceCones | undefined {
  if (solid < MIN_FACES) return undefined
  let lx = Infinity, ly = Infinity, lz = Infinity, hx = -Infinity, hy = -Infinity, hz = -Infinity
  for (let f = 0; f < solid; f++) {
    const a = sorted[f * 6], x = a & 1023, y = (a >>> 10) & 1023, z = (a >>> 20) & 1023
    if (x < lx) lx = x; if (x > hx) hx = x; if (y < ly) ly = y; if (y > hy) hy = y; if (z < lz) lz = z; if (z > hz) hz = z
  }
  const kx = CELLS / (hx - lx + 1), ky = CELLS / (hy - ly + 1), kz = CELLS / (hz - lz + 1)
  const KEYS = (DIRS + 1) * CELLS * CELLS * CELLS
  // One pass over the faces' geometry: each face's key, and per key its summed way and its box; the faces' normals kept.
  const keys = new Uint16Array(solid), counts = new Uint32Array(KEYS + 1)
  let square = true
  const kept = new Float32Array(solid * 6), sum = new Float64Array(KEYS * 3), box = new Float64Array(KEYS * 6).fill(Infinity)
  for (let k = 0; k < KEYS; k++) { box[k * 6 + 3] = -Infinity; box[k * 6 + 4] = -Infinity; box[k * 6 + 5] = -Infinity }
  for (let f = 0; f < solid; f++) {
    faceGeometry(sorted, f, corners, normals)
    const a = sorted[f * 6]
    const cx = Math.min(CELLS - 1, Math.floor(((a & 1023) - lx) * kx))
    const cy = Math.min(CELLS - 1, Math.floor((((a >>> 10) & 1023) - ly) * ky))
    const cz = Math.min(CELLS - 1, Math.floor((((a >>> 20) & 1023) - lz) * kz))
    const key = (bucketOf() * CELLS + cy) * CELLS * CELLS + cz * CELLS + cx
    keys[f] = key
    counts[key + 1]++
    if ((sorted[f * 6 + 2] | sorted[f * 6 + 3] | sorted[f * 6 + 4] | sorted[f * 6 + 5]) >>> 31) square = false
    for (let i = 0; i < 6; i++) kept[f * 6 + i] = normals[6 + i]
    sum[key * 3] += normals[6] + normals[9]
    sum[key * 3 + 1] += normals[7] + normals[10]
    sum[key * 3 + 2] += normals[8] + normals[11]
    const o = key * 6
    for (let i = 12; i < 24; i += 3) {
      const x = corners[i], y = corners[i + 1], z = corners[i + 2]
      if (x < box[o]) box[o] = x; if (y < box[o + 1]) box[o + 1] = y; if (z < box[o + 2]) box[o + 2] = z
      if (x > box[o + 3]) box[o + 3] = x; if (y > box[o + 4]) box[o + 4] = y; if (z > box[o + 5]) box[o + 5] = z
    }
  }
  // Each key's way, then the widest of its triangles from it (cosine), from the kept normals.
  const minCos = new Float64Array(KEYS).fill(1)
  for (let k = 0; k < KEYS; k++) {
    const x = sum[k * 3], y = sum[k * 3 + 1], z = sum[k * 3 + 2], l = Math.sqrt(x * x + y * y + z * z)
    if (l > 0) { sum[k * 3] = x / l; sum[k * 3 + 1] = y / l; sum[k * 3 + 2] = z / l } else minCos[k] = -1
  }
  for (let f = 0; f < solid; f++) {
    const k = keys[f], ax = sum[k * 3], ay = sum[k * 3 + 1], az = sum[k * 3 + 2], o = f * 6
    let m = minCos[k]
    for (let i = 0; i < 6; i += 3) { const c = ax * kept[o + i] + ay * kept[o + i + 1] + az * kept[o + i + 2]; if (c < m) m = c }
    minCos[k] = m
  }
  for (let k = 0; k < KEYS; k++) counts[k + 1] += counts[k]
  const copy = sorted.slice(0, solid * 6)
  const at = counts.slice(0, KEYS)
  for (let f = 0; f < solid; f++) {
    const to = at[keys[f]]++ * 6, from = f * 6
    sorted[to] = copy[from]; sorted[to + 1] = copy[from + 1]; sorted[to + 2] = copy[from + 2]
    sorted[to + 3] = copy[from + 3]; sorted[to + 4] = copy[from + 4]; sorted[to + 5] = copy[from + 5]
  }
  // Each non-empty key is a group, in key order (the order the faces now lie in); a bucket's groups lie together.
  const groupList: number[] = [], bucketList: number[] = []
  const cellsPerBucket = CELLS * CELLS * CELLS
  for (let bucket = 0; bucket <= DIRS; bucket++) {
    const firstGroup = groupList.length / STRIDE
    let bAx = 0, bAy = 0, bAz = 0
    let bx0 = Infinity, by0 = Infinity, bz0 = Infinity, bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity
    for (let cell = 0; cell < cellsPerBucket; cell++) {
      const key = bucket * cellsPerBucket + cell, from = counts[key], to = counts[key + 1]
      if (to === from) continue
      const ax = sum[key * 3], ay = sum[key * 3 + 1], az = sum[key * 3 + 2], o = key * 6
      let sinT = 2
      if (bucket !== ALWAYS && minCos[key] > 0) {
        const half = Math.acos(Math.min(1, minCos[key])) + ANGLE_MARGIN
        if (half < Math.PI / 2) sinT = Math.sin(half)
      }
      groupList.push(from, to - from, ax, ay, az, sinT, box[o], box[o + 1], box[o + 2], box[o + 3], box[o + 4], box[o + 5])
      bAx += ax * (to - from); bAy += ay * (to - from); bAz += az * (to - from)
      if (box[o] < bx0) bx0 = box[o]; if (box[o + 1] < by0) by0 = box[o + 1]; if (box[o + 2] < bz0) bz0 = box[o + 2]
      if (box[o + 3] > bx1) bx1 = box[o + 3]; if (box[o + 4] > by1) by1 = box[o + 4]; if (box[o + 5] > bz1) bz1 = box[o + 5]
    }
    const n = groupList.length / STRIDE - firstGroup
    if (!n) continue
    // The bucket's own cone holds every group's: its way, and the widest group's angle from it plus that group's own.
    const bl = Math.sqrt(bAx * bAx + bAy * bAy + bAz * bAz)
    let sinB = 2
    if (bucket !== ALWAYS && bl > 0) {
      bAx /= bl; bAy /= bl; bAz /= bl
      let widest = 0
      for (let g = firstGroup; g < firstGroup + n; g++) {
        const o = g * STRIDE, s = groupList[o + 5]
        if (s > 1) { widest = Math.PI; break }
        const off = Math.acos(Math.max(-1, Math.min(1, bAx * groupList[o + 2] + bAy * groupList[o + 3] + bAz * groupList[o + 4])))
        widest = Math.max(widest, off + Math.asin(s))
      }
      if (widest < Math.PI / 2) sinB = Math.sin(widest)
    }
    bucketList.push(firstGroup, n, bAx, bAy, bAz, sinB, bx0, by0, bz0, bx1, by1, bz1)
  }
  return { groups: new Float32Array(groupList), buckets: new Float32Array(bucketList), faces: solid, square }
}

/** Every point of the box is behind every triangle whose front normal lies within the cone, as seen from the eye. */
function turnedAway(c: Float32Array, o: number, ex: number, ey: number, ez: number): boolean {
  const s = c[o + 5]
  if (s > 1) return false
  const ax = c[o + 2], ay = c[o + 3], az = c[o + 4], s2 = s * s
  for (let k = 0; k < 8; k++) {
    const vx = (k & 1 ? c[o + 9] : c[o + 6]) - ex, vy = (k & 2 ? c[o + 10] : c[o + 7]) - ey, vz = (k & 4 ? c[o + 11] : c[o + 8]) - ez
    const d = ax * vx + ay * vy + az * vz - DIST_MARGIN
    if (d <= 0 || d * d < s2 * (vx * vx + vy * vy + vz * vz)) return false
  }
  return true
}

/**
 * The runs of faces to draw for an eye at (ex, ey, ez) in the look's own cells (where its corners are, before its
 * middle of mass is taken off): pairs of first face and count written into `out` from `at`, adjacent groups joined.
 * Returns the index after the last pair. `out` needs room for two numbers per group.
 */
export function facingRuns(cones: FaceCones, ex: number, ey: number, ez: number, out: Uint32Array, at = 0): number {
  const { groups, buckets } = cones
  let runStart = -1, runEnd = -1
  const push = (from: number, count: number) => {
    if (from === runEnd) { runEnd += count; return }
    if (runStart >= 0) { out[at++] = runStart; out[at++] = runEnd - runStart }
    runStart = from; runEnd = from + count
  }
  for (let b = 0; b < buckets.length; b += STRIDE) {
    if (turnedAway(buckets, b, ex, ey, ez)) continue
    const first = buckets[b], n = buckets[b + 1]
    for (let g = first; g < first + n; g++) {
      const o = g * STRIDE
      if (!turnedAway(groups, o, ex, ey, ez)) push(groups[o], groups[o + 1])
    }
  }
  if (runStart >= 0) { out[at++] = runStart; out[at++] = runEnd - runStart }
  return at
}
