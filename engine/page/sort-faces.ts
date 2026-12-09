// A look's faces sorted the way the GPU takes them (pieces.ts draws them): its own module so the worker that makes
// a car's smooth faces (streetfaces.ts) can sort them too, off the page's thread (#958), without pieces.ts's GPU code.
import type { CrashOpening } from './crash-opening.ts'
import type { DeformState } from './deform.ts'
import type { HeroFaceCoverer } from './hero-vehicle.ts'
import type { Born } from './told.ts'
import { releaseBuffer } from './wasm.ts'

/** A look's faces sorted for the GPU: `count` faces of six words, the last `glass` of them glass; `hasLamp` when one is a lamp. */
export interface SortedFaces {
  sorted: Uint32Array<ArrayBuffer>
  count: number
  glass: number
  hasLamp: boolean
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

/** Rows `sortFaces` has walked (for checks: how much of a sort one frame did, #958). */
let rowsWalked = 0
export const sortFacesRows = (): number => rowsWalked
/** A look's faces as `sortFacesJob` counts its work: a unit a row and one for each of its cells. */
export function faceUnits(faces: Uint32Array): number {
  let n = 0
  for (let i = 1; i < faces.length; i += 2) n += 1 + ((faces[i] & 255) || 1)
  return n
}
/** The dents `sortFaces` reads, as they are now: a job sorting over frames splits by the blows it began with (#958). */
export function dentsNow(deform: DeformState): Pick<DeformState, 'dentCount' | 'dents'> {
  const n = Math.min(deform.dentCount, deform.dents.length)
  return { dentCount: n, dents: deform.dents.slice(0, n).map((d) => ({ center: d.center.slice(), radius: d.radius, dir: d.dir.slice(), depth: d.depth })) }
}

export function sortFaces(born: Pick<Born, 'faces' | 'smooth'>, deform: Pick<DeformState, 'dentCount' | 'dents'> | undefined, openings: readonly CrashOpening[], scratch?: SortFacesScratch, coverer?: HeroFaceCoverer): SortedFaces {
  const all = born.faces, smooth = born.smooth, total = all.length / 2
  rowsWalked += total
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
  return { sorted: at * 6 < sorted.length ? sorted.subarray(0, at * 6) : sorted, count: at, glass, hasLamp }
  } finally {
    if (ownSplitMask && splitMask) releaseBuffer(splitMask.buffer)
  }
}

/** `sortFaces` a slice at a time (`sortFacesJob`). */
export interface SortFacesJob {
  /** Sorts about `units` more units (a row, plus a cell for each cell of the row): the faces once all are done, else null. */
  step(units: number): SortedFaces | null
}

/**
 * `sortFaces` over a few rows a `step` (#958): each step sorts the next rows with `sortFaces` itself, and the last puts
 * every step's solid faces, then the openings' walls once, then every step's glass together, which is the order one
 * whole sort makes (it lays each class in row order). A hero piece's faces, each row split to cells and every cell
 * asked of the hero's coverer, took 5 to 12 ms in one frame on an Ally. Its buffers are its own, grown as they fill.
 */
export function sortFacesJob(born: Pick<Born, 'faces' | 'smooth'>, deform: Pick<DeformState, 'dentCount' | 'dents'> | undefined, openings: readonly CrashOpening[], coverer?: HeroFaceCoverer): SortFacesJob {
  const all = born.faces, smooth = born.smooth, total = all.length / 2
  const wallFaces = openings.reduce((sum, opening) => sum + opening.walls.length / 2, 0)
  let words = new Uint32Array(0), mask = new Uint8Array(0)
  const scratch: SortFacesScratch = {
    words(need) { if (need > words.length) words = new Uint32Array(Math.max(need, words.length * 2)); return words },
    mask(need) { if (need > mask.length) mask = new Uint8Array(Math.max(need, mask.length * 2)); return mask },
  }
  let solid = new Uint32Array(0), solidLen = 0, glass = new Uint32Array(0), glassLen = 0, walls: Uint32Array | null = null
  let row = 0, hasLamp = false, result: SortedFaces | null = null
  const append = (into: Uint32Array<ArrayBuffer>, len: number, from: Uint32Array) => {
    if (len + from.length > into.length) { const grown = new Uint32Array(Math.max(len + from.length, into.length * 2)); grown.set(into.subarray(0, len)); into = grown }
    into.set(from, len)
    return into
  }
  return {
    step(units) {
      if (result) return result
      let end = row, used = 0
      while (end < total && (end === row || used < units)) { used += 1 + ((all[end * 2 + 1] & 255) || 1); end++ }
      const part = sortFaces({ faces: all.subarray(row * 2, end * 2), smooth: smooth?.subarray(row * 4, end * 4) }, deform, openings, scratch, coverer)
      const solidFaces = part.count - part.glass - (part.count ? wallFaces : 0)
      solid = append(solid, solidLen, part.sorted.subarray(0, solidFaces * 6)); solidLen += solidFaces * 6
      walls ??= part.sorted.slice(solidFaces * 6, (part.count - part.glass) * 6)
      glass = append(glass, glassLen, part.sorted.subarray((part.count - part.glass) * 6, part.count * 6)); glassLen += part.glass * 6
      hasLamp ||= part.hasLamp
      row = end
      if (row < total) return null
      const sorted = new Uint32Array(solidLen + walls.length + glassLen)
      sorted.set(solid.subarray(0, solidLen)); sorted.set(walls, solidLen); sorted.set(glass.subarray(0, glassLen), solidLen + walls.length)
      return (result = { sorted, count: sorted.length / 6, glass: glassLen / 6, hasLamp })
    },
  }
}
