// Direct 10 cm coarse voxel core (`Body.cells`) builder from the car mesh (#1213, Option A-Lean #1141).
//
// One owner for deriving the 10 cm structural core directly from the mesh the player sees (never from a 2.5 cm
// fine voxel skin):
//   - Hero cars (sf/bake-mesh.mjs + sf/hero-bake.mjs): rasterizes the reduced HMS1 exterior mesh directly onto
//     `[ceil(w/4), ceil(h/4), ceil(d/4)]` with HERO_LAYER material tags (paint, glass, trim, lamp).
//   - HSK1 mesh cars (retired packer, #2239): rasterizes the `car.glb` `outside` node in the exact
//     `huskModelMatrix` frame (`p / 4 + [size.x/2, 0, size.z/2]`), with mask-map glass/lamp tags and
//     arch-fitted wheels from `car.json`, emitting a complete fine-skin-free game car record
//     (`looks: []`, no `detail` atlas).
import { readFileSync } from 'node:fs'
import { wasmBakeCoarseCore, describeCoreFailure, type CoarseCoreResult } from '../page/fine-core.ts'
import { HERO_LAYER_BYTE } from '../page/hero-limits.mjs'
import { eyeToWindscreenFoot } from '../page/carplay.ts'
import { SUSPENSION_SAG } from '../page/wheel-spec.ts'
import { readPng } from './detail.ts'
import { HANDLING } from './fleet.ts'
import { huskFrame, huskWheels, readGlbParts } from './husk-read.ts'
import { FINE_PER_CELL, maskGlass, recordBodySize } from './husk-bindings.ts'
import type { Foot, Motor } from '../page/living/types.ts'
import type { CarManifest, CoarseCarRecord, CoarseRuns, GlbPart, IsPaint, Kinds, Vec3 } from './shapes.ts'
import { paintBase, paintColour } from './paints.ts'

export const MAT_PLASTER = 9
export const MAT_GLASS = 11
export const MAT_STEEL = 12
export const MAT_ROOFING = 14
export const MAT_LAMP = 15
export const POLISHED_BIT = 128

export const DEFAULT_PAINT_KIND = MAT_STEEL | (9 << 8) | POLISHED_BIT
export const DEFAULT_INTERIOR_KIND = MAT_STEEL | (7 << 8)
export const DEFAULT_GLASS_KIND = MAT_GLASS | (13 << 8)
export const DEFAULT_TRIM_KIND = MAT_ROOFING | (14 << 8)
export const DEFAULT_LAMP_KIND = MAT_LAMP | (1 << 8)
export const DEFAULT_CHROME_KIND = MAT_STEEL | (3 << 8)

const EYE_FOOT_MIN = 0.70
const EYE_FOOT_TARGET = 0.80
const ROOF_HEADROOM = 0.20
const ROOF_REAR_MARGIN = 0.15

const leb = (bytes: number[], v: number) => { do { let b = v & 127; v = Math.floor(v / 128); if (v) b |= 128; bytes.push(b) } while (v) }

/** Encodes a dense voxel array into `{ palette, runs }` (base64 unsigned-LEB128 runs). */
export function encodeCoarseRuns(cells: ArrayLike<number>): CoarseRuns {
  const kinds = [0], index = new Map([[0, 0]]), bytes: number[] = []
  for (let i = 0; i < cells.length;) {
    const k = cells[i]
    let j = i + 1
    while (j < cells.length && cells[j] === k) j++
    if (!index.has(k)) { index.set(k, kinds.length); kinds.push(k) }
    leb(bytes, j - i); leb(bytes, index.get(k)!)
    i = j
  }
  if (kinds.length > 256) throw new Error(`${kinds.length} kinds: a palette holds 255`)
  return { palette: kinds, runs: Buffer.from(bytes).toString('base64') }
}

/** What of a car's record says how it stands on the road. `clearRoad` writes `body.runs`. */
export interface StandingCar { size: Readonly<Vec3>; body: CoarseRuns; motor: { feet: readonly Pick<Foot, 'at' | 'reach'>[] } }

/**
 * Empties the lowest row of a body whose box stands on the road, and says how many cells that was. Wheels carry such a
 * body, so a lip or sill in that row has no clearance: it scrapes when the body rolls and throws the car into a spin
 * (#1861). Grids run x, then z, then y, so the row is the first `w * d` cells.
 */
export function clearRoad(record: StandingCar): number {
  const [w, h, d] = record.size
  const clearance = Math.min(...record.motor.feet.map((f) => f.reach * (1 - SUSPENSION_SAG) - f.at[1]))
  if (clearance >= 0.25) return 0
  const cells = decodeCoarseRuns({ runs: record.body.runs, palette: record.body.palette.map((_, i) => i) }, w * h * d)
  let gone = 0
  for (let i = 0; i < w * d; i++) if (cells[i]) { cells[i] = 0; gone++ }
  if (!gone) return 0
  const bytes: number[] = []
  for (let i = 0; i < cells.length;) {
    let j = i + 1
    while (j < cells.length && cells[j] === cells[i]) j++
    leb(bytes, j - i); leb(bytes, cells[i])
    i = j
  }
  record.body.runs = Buffer.from(bytes).toString('base64')
  return gone
}

/** Decodes `{ palette, runs }` back into a `Uint16Array` of length `expectedLen`. */
export function decodeCoarseRuns(r: CoarseRuns | null | undefined, expectedLen: number): Kinds {
  if (!r || typeof r.runs !== 'string' || !Array.isArray(r.palette)) {
    throw new Error('decodeCoarseRuns requires { palette, runs }')
  }
  const bytes = Buffer.from(r.runs, 'base64')
  const out = new Uint16Array(expectedLen)
  let at = 0, i = 0
  const readLeb = () => {
    let v = 0, shift = 1, b = 0
    do {
      b = bytes[i++]
      v += (b & 127) * shift
      shift *= 128
    } while ((b & 128) !== 0 && i < bytes.length)
    return v
  }
  while (i < bytes.length) {
    const count = readLeb()
    const kind = r.palette[readLeb()]
    if (at + count > expectedLen || kind === undefined) {
      throw new Error(`decodeCoarseRuns bounds exceeded at ${at}+${count} (expected ${expectedLen})`)
    }
    out.fill(kind, at, at + count)
    at += count
  }
  if (at !== expectedLen) {
    throw new Error(`decodeCoarseRuns decoded ${at} cells, expected ${expectedLen}`)
  }
  return out
}

const matOf = (k: number) => k & 15
const colOf = (k: number) => (k >> 8) & 255
const lightOf = (k: number) => { const c = colOf(k); return c >= 1 && c <= 15 ? c - 1 : 7 }
const darkRubber = (k: number) => matOf(k) === MAT_ROOFING && colOf(k) >= 13 && colOf(k) <= 15

export const coarseRolesOf = (palette: readonly number[], isPaint: IsPaint): string[] => palette.map((k) => (
  !k ? '' : matOf(k) === MAT_GLASS ? 'glass' : matOf(k) === MAT_LAMP ? 'lamp' : isPaint(k) ? 'paint' : darkRubber(k) ? 'tyre' : 'trim'
))

export const repaintCoarse = (palette: readonly number[], isPaint: IsPaint, name: string, shift = 0): number[] => palette.map((k) => (
  k && isPaint(k)
    ? (matOf(k) | (k & POLISHED_BIT) | (paintColour(name, Math.max(0, Math.min(14, lightOf(k) + (paintBase(name) === 'black' ? 0 : shift)))) << 8))
    : k
))

/** The kind each of a hero's layers becomes. */
export interface LayerKinds { paintKind?: number; glassKind?: number; trimKind?: number; chromeKind?: number; lampKind?: number }

/** Maps per-triangle `HERO_LAYER_BYTE` values onto 10 cm coarse voxel material kinds. */
export function triKindsFromHeroLabels(labels: ArrayLike<number>, {
  paintKind = DEFAULT_PAINT_KIND,
  glassKind = DEFAULT_GLASS_KIND,
  trimKind = DEFAULT_TRIM_KIND,
  chromeKind = DEFAULT_CHROME_KIND,
  lampKind = DEFAULT_LAMP_KIND,
}: LayerKinds = {}): Kinds {
  const out = new Uint16Array(labels.length)
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i]
    if (l === HERO_LAYER_BYTE.GLASS) out[i] = glassKind
    else if (l === HERO_LAYER_BYTE.LAMP) out[i] = lampKind
    else if (l === HERO_LAYER_BYTE.TRIM_MATTE) out[i] = trimKind
    else if (l === HERO_LAYER_BYTE.CHROME_METAL) out[i] = chromeKind
    else out[i] = paintKind
  }
  return out
}

/** A mesh and how it lies in the coarse grid: a point `p` is at cell `p * scale + offset`. */
export interface CoarseCoreSource {
  positions: ArrayLike<number>
  indices: ArrayLike<number>
  /** A kind for each triangle. All paint without them. */
  triKinds?: Uint16Array | null
  coarseSize: Readonly<Vec3>
  scale?: number
  offset?: Readonly<Vec3>
  /** The plane of symmetry across the car, in coarse cells. 0: its middle. */
  mirrorZ?: number
  symmetrize?: boolean
  singleComponent?: boolean
  hollowCabin?: boolean
  paintKind?: number
  interiorKind?: number
}

/**
 * Directly voxelizes a triangle mesh onto the 10 cm coarse core grid (`Body.cells`) via Rust/Wasm.
 * Zero 2.5 cm fine voxel grid is allocated or computed.
 */
export function buildCoarseCoreFromMesh({
  positions,
  indices,
  triKinds = null,
  coarseSize,
  scale = 0.25,
  offset = [0, 0, 0],
  mirrorZ = 0,
  symmetrize = true,
  singleComponent = true,
  hollowCabin = true,
  paintKind = DEFAULT_PAINT_KIND,
  interiorKind = DEFAULT_INTERIOR_KIND,
}: CoarseCoreSource): CoarseCoreResult {
  const posF32 = positions instanceof Float32Array ? positions : Float32Array.from(positions)
  const idxU32 = indices instanceof Uint32Array ? indices : Uint32Array.from(indices)
  if (triKinds && triKinds.length !== idxU32.length / 3) {
    throw new Error(`triKinds length ${triKinds.length} does not match triangle count ${idxU32.length / 3}`)
  }
  const res = wasmBakeCoarseCore(posF32, idxU32, {
    size: coarseSize,
    scale,
    offset,
    mirrorZ,
    triKinds,
    symmetrize,
    singleComponent,
    hollowCabin,
    paintKind,
    interiorKind,
  })
  if (!res) throw new Error(describeCoreFailure('wasmBakeCoarseCore'))
  return res
}

/** What `computeSeatsAndEyeFromCoarse` may know beside the cells. */
export interface SeatHints {
  /** The body's own box, `per` of its cells to a coarse one. Without it the whole grid is the body. */
  restBox?: { size: Readonly<Vec3>; per: number } | null
  /** The outside mesh, and how it lies in the coarse grid. */
  meshPositions?: ArrayLike<number> | null
  scale?: number
  offset?: Readonly<Vec3>
}
/** How far the eye is behind the windscreen's foot, in metres (null: no foot found), and how far it was moved for that, in cells. */
export interface WindscreenClearance { before: number | null; distance: number | null; moved: number; limitedBy: 'roof' | 'foot' | null }
/** Where the driver and the passenger sit and where the driver's eye is, in coarse cells. */
export interface SeatsAndEye { seats: Vec3[]; eye: Vec3; windscreen: WindscreenClearance }

/**
 * Computes driver & passenger seats and driver eye directly from the 10 cm coarse core (`per = 1`),
 * honoring the windscreen-foot clearance rule (`eyeToWindscreenFoot`, `EYE_FOOT_MIN`).
 */
/**
 * Places driver/passenger seats and driver eye in 10 cm body cells from the coarse grid (and optional `restBox` +
 * exterior mesh positions for sub-cell roof/centerline precision), enforcing the same windscreen-foot clearance
 * (`EYE_FOOT_MIN`, `EYE_FOOT_TARGET`, `ROOF_HEADROOM`, `ROOF_REAR_MARGIN`) as `computeCabinSeatsAndEye`.
 */
export function computeSeatsAndEyeFromCoarse(kinds: Uint16Array, [cw, ch, cd]: Readonly<Vec3>, { restBox = null, meshPositions = null, scale = 0.25, offset = [0, 0, 0] }: SeatHints = {}): SeatsAndEye {
  const bodyW = restBox ? restBox.size[0] / restBox.per : cw
  const midBodyZ = restBox ? (restBox.size[2] / restBox.per) * 0.5 : cd * 0.5
  const midZ = Math.min(cd - 1, Math.floor(midBodyZ))
  let roofY = 0
  if (meshPositions?.length) {
    // Sub-cell roof height along the cabin centerline from the same exterior mesh (matching `roofY / 4` of a 2.5 cm
    // grid to within 2.5 cm without voxelizing at 2.5 cm).
    const xLo = bodyW * 0.30, xHi = bodyW * 0.65
    let maxY = -Infinity
    for (let i = 0; i < meshPositions.length; i += 3) {
      const mx = meshPositions[i] * scale + offset[0]
      if (mx < xLo || mx >= xHi) continue
      const mz = meshPositions[i + 2] * scale + offset[2]
      if (Math.abs(mz - midBodyZ) > 0.45) continue
      const my = meshPositions[i + 1] * scale + offset[1]
      if (my > maxY) maxY = my
    }
    if (Number.isFinite(maxY) && maxY > 0) roofY = Math.floor(maxY * 4) / 4
  }
  if (roofY <= 0) {
    for (let x = Math.floor(cw * 0.30); x < Math.floor(cw * 0.65); x++) {
      for (let y = ch - 1; y >= 0; y--) {
        if (kinds[(y * cd + midZ) * cw + x]) {
          if (y > roofY) roofY = y
          break
        }
      }
    }
  }
  if (roofY <= 0) roofY = ch - 1
  const xProbe = Math.min(cw - 1, Math.floor(bodyW * 0.45))
  const yProbe = Math.min(ch - 1, Math.floor(roofY * 0.72))
  let cabZ0 = cd, cabZ1 = 0
  for (let z = 0; z < cd; z++) {
    if (kinds[(yProbe * cd + z) * cw + xProbe]) {
      if (z < cabZ0) cabZ0 = z
      if (z > cabZ1) cabZ1 = z
    }
  }
  const cabHalfSpan = cabZ1 > cabZ0 ? (cabZ1 - cabZ0 + 1) * 0.5 : (midBodyZ * 2) * 0.36
  const latOff = Math.max(2.75, Math.min(3.02, cabHalfSpan * 0.40))
  const seatX = +(bodyW * 0.54).toFixed(2)
  const eyeY = +(roofY - 2.95).toFixed(3)
  const seatY = +(Math.max(2.6, eyeY - 7.3)).toFixed(2)
  const leftZ = +(midBodyZ - latOff).toFixed(2)
  const rightZ = +(midBodyZ + latOff).toFixed(2)
  const eye54 = +(seatX - 0.40).toFixed(3)
  const eyeZ = +(leftZ + 0.10).toFixed(3)
  const outside: Parameters<typeof eyeToWindscreenFoot>[1] = { low: [0, 0, 0], size: [cw, ch, cd], per: 1, cells: kinds }
  const before = eyeToWindscreenFoot([eye54, eyeY, eyeZ], outside)
  let eyeX = eye54, limitedBy: 'roof' | 'foot' | null = null
  if (before !== null && before < EYE_FOOT_MIN) {
    const footX = eye54 + before * 10
    const want = footX - EYE_FOOT_TARGET * 10
    const roofTop = (x: number) => { for (let y = ch - 1; y >= 0; y--) if (kinds[(y * cd + midZ) * cw + x]) return y + 1; return -1 }
    const needY = eyeY + ROOF_HEADROOM * 10
    const ok = (x: number) => x >= 0 && x < cw && roofTop(x) >= needY
    let at = Math.max(0, Math.min(cw - 1, Math.round(want)))
    for (let step = 1; !ok(at) && step <= 5; step++) {
      if (ok(at - step)) at -= step
      else if (ok(at + step)) at += step
    }
    let placed = want
    if (ok(at)) {
      let lo = at, hi = at
      while (ok(lo - 1)) lo--
      while (ok(hi + 1)) hi++
      placed = Math.min(Math.max(want, lo + ROOF_REAR_MARGIN * 10), hi + 1)
    }
    eyeX = +Math.min(eye54, placed).toFixed(3)
    limitedBy = Math.abs(placed - want) > 1e-6 ? 'roof' : 'foot'
  }
  const seatXPlaced = +(eyeX + 0.40).toFixed(2)
  const eye: Vec3 = [eyeX, eyeY, eyeZ]
  return {
    seats: [[seatXPlaced, seatY, leftZ], [seatXPlaced, seatY, rightZ]],
    eye,
    windscreen: { before, distance: eyeToWindscreenFoot(eye, outside), moved: +(eye54 - eyeX).toFixed(3), limitedBy },
  }
}

/** A name, a way of driving (`HANDLING`) and the paints of a car that is built. */
export interface CarNaming { name?: string; handling?: string; colours?: readonly string[] }
export interface AssembledCar extends CarNaming {
  glbBytes: Parameters<typeof readGlbParts>[0]
  manifest: CarManifest
  paintKind?: number
}
type Wheels = ReturnType<typeof huskWheels>
export interface BuiltCoarseCar {
  record: CoarseCarRecord
  core: CoarseCoreResult
  wheels: Wheels
  /** Null where the cabin says itself where its seats and the eye are. */
  windscreen: WindscreenClearance | null
  stats: { /** How long it took. */ ms: number; size: Vec3 } & Omit<CoarseCoreResult, 'size' | 'kinds'>
}

/**
 * Builds a complete, fine-skin-free 10 cm coarse car record directly from a car `car.glb` + `car.json`
 * manifest. The coarse core aligns with `huskModelMatrix`
 * (`p_pack / 4 + [size[0]/2, 0, size[2]/2]`), carries zero 2.5 cm fine voxel looks, and can be loaded and driven
 * directly in the game alongside its HSK1 pack.
 */
export function buildCoarseCoreRecordFromAssembled({
  glbBytes,
  manifest,
  name = 'Car',
  handling = 'saloon',
  colours = ['white', 'black', 'silver', 'red', 'blue', 'green'],
  paintKind = DEFAULT_PAINT_KIND,
}: AssembledCar): BuiltCoarseCar {
  const t0 = performance.now()
  const parts: GlbPart[] = readGlbParts(glbBytes)
  const outside = parts.find((p) => p.name === 'outside')
  if (!outside) throw new Error('assembled GLB has no outside node')
  const frame = huskFrame(outside, manifest)
  const wheels = huskWheels(manifest, frame)

  // Transform `outside` vertices into pack fine-cell frame (x forward, y up from lowest tyre bottom, z right).
  const nVerts = outside.positions.length / 3
  const packPos = new Float32Array(nVerts * 3)
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < nVerts; i++) {
    const P = frame.point(outside.positions[i * 3], outside.positions[i * 3 + 1], outside.positions[i * 3 + 2])
    packPos[i * 3] = P[0]; packPos[i * 3 + 1] = P[1]; packPos[i * 3 + 2] = P[2]
    for (let k = 0; k < 3; k++) {
      if (P[k] < lo[k]) lo[k] = P[k]
      if (P[k] > hi[k]) hi[k] = P[k]
    }
  }

  // Coarse 10 cm body size matching `husk-bindings.ts` `recordBodySize` (exact HSK1 frame agreement).
  const coarseSize = recordBodySize(lo, hi, frame.lengthMm)

  // Tag glass & lamp triangles from the mask map (uncut route) or pane_* nodes (twomesh route) so
  // `Body.cells` carries MAT_GLASS on windows and MAT_LAMP on lights.
  const nTris = outside.indices.length / 3
  const triKinds = new Uint16Array(nTris).fill(paintKind)
  if (outside.maskPng && outside.uvs) {
    const mask = readPng(outside.maskPng)
    // Build minimal 9-float packed vertices for `maskGlass` compatibility.
    const packedVerts = new Float32Array(nVerts * 9)
    for (let i = 0; i < nVerts; i++) {
      packedVerts[i * 9] = packPos[i * 3]
      packedVerts[i * 9 + 1] = packPos[i * 3 + 1]
      packedVerts[i * 9 + 2] = packPos[i * 3 + 2]
      packedVerts[i * 9 + 6] = outside.uvs[i * 2]
      packedVerts[i * 9 + 7] = outside.uvs[i * 2 + 1]
    }
    const { glass } = maskGlass(packedVerts, outside.indices, mask)
    const { width, height, data } = mask
    for (let t = 0; t < nTris; t++) {
      if (glass[t]) { triKinds[t] = DEFAULT_GLASS_KIND; continue }
      const a = outside.indices[t * 3], b = outside.indices[t * 3 + 1], c = outside.indices[t * 3 + 2]
      const u = (outside.uvs[a * 2] + outside.uvs[b * 2] + outside.uvs[c * 2]) / 3
      const v = (outside.uvs[a * 2 + 1] + outside.uvs[b * 2 + 1] + outside.uvs[c * 2 + 1]) / 3
      const px = Math.min(width - 1, Math.max(0, Math.floor((u - Math.floor(u)) * width)))
      const py = Math.min(height - 1, Math.max(0, Math.floor((v - Math.floor(v)) * height)))
      const o = (py * width + px) * 4
      if (data[o + 1] > 127 || data[o + 2] > 127) triKinds[t] = DEFAULT_LAMP_KIND
    }
  }

  // Merge any separate `pane_*` nodes (twomesh route) so window glass is sealed in the 10 cm coarse core too, and a patrol
  // car's light bar: a damaged car is drawn only where its cells are, so a bar without cells was cut off at the roof (#1972).
  const paneParts = parts.filter((p) => /^pane_[a-z0-9_]+$/.test(p.name) || p.name === 'lamp_bar')
  let allPos = packPos
  let allIdx = outside.indices
  let allKinds = triKinds
  if (paneParts.length > 0) {
    const totalV = nVerts + paneParts.reduce((a, p) => a + p.positions.length / 3, 0)
    const totalI = outside.indices.length + paneParts.reduce((a, p) => a + p.indices.length, 0)
    allPos = new Float32Array(totalV * 3)
    allIdx = new Uint32Array(totalI)
    allKinds = new Uint16Array(totalI / 3)
    allPos.set(packPos, 0)
    allIdx.set(outside.indices, 0)
    allKinds.set(triKinds, 0)
    let vOff = nVerts, iOff = outside.indices.length
    for (const p of paneParts) {
      const nv = p.positions.length / 3
      for (let i = 0; i < nv; i++) {
        const P = frame.point(p.positions[i * 3], p.positions[i * 3 + 1], p.positions[i * 3 + 2])
        allPos[(vOff + i) * 3] = P[0]
        allPos[(vOff + i) * 3 + 1] = P[1]
        allPos[(vOff + i) * 3 + 2] = P[2]
      }
      for (let i = 0; i < p.indices.length; i++) allIdx[iOff + i] = p.indices[i] + vOff
      allKinds.fill(p.name === 'lamp_bar' ? DEFAULT_LAMP_KIND : DEFAULT_GLASS_KIND, iOff / 3, (iOff + p.indices.length) / 3)
      vOff += nv
      iOff += p.indices.length
    }
  }

  // Rasterize directly onto `[cw, ch, cd]` in `huskModelMatrix` coordinates:
  // `coarsePt = packPos / 4 + [cw / 2, 0, cd / 2]`.
  const core = buildCoarseCoreFromMesh({
    positions: allPos,
    indices: allIdx,
    triKinds: allKinds,
    coarseSize,
    scale: 1 / FINE_PER_CELL,
    offset: [coarseSize[0] / 2, 0, coarseSize[2] / 2],
    symmetrize: true,
    singleComponent: true,
    paintKind,
    interiorKind: DEFAULT_INTERIOR_KIND,
  })

  // The fitted cabin owns the visible seat and driver eye. Old packs predate those anchors.
  // (The modeller wrote them on the cabin's node. The code below checks the two seats and, in `local`, every anchor.)
  const fitted = parts.find((p) => p.name === 'cabin')?.extras?.occupants as { seats: unknown[]; eye: unknown } | null | undefined
  const local = (p: unknown): Vec3 => {
    if (!Array.isArray(p) || p.length !== 3 || !p.every(Number.isFinite)) throw new Error('invalid cabin anchor')
    const v: Vec3 = [coarseSize[0] / 2 + p[0] / 100, (p[1] - frame.groundMm) / 100, coarseSize[2] / 2 + p[2] / 100]
    if (v.some((x, i) => x < 0 || x >= coarseSize[i])) throw new Error('cabin anchor outside body')
    return v
  }
  if (fitted && (!Array.isArray(fitted.seats) || fitted.seats.length !== 2)) throw new Error('expected two front seat anchors')
  const { seats, eye, windscreen } = fitted
    ? { seats: fitted.seats.map(local), eye: local(fitted.eye), windscreen: null }
    : computeSeatsAndEyeFromCoarse(core.kinds, coarseSize, {
    meshPositions: allPos,
    scale: 1 / FINE_PER_CELL,
    offset: [coarseSize[0] / 2, 0, coarseSize[2] / 2],
  })

  // Motor feet & wheelProfile in body cells (10 cm): front left/right, then rear left/right.
  const ordered = [
    wheels.find((w) => w.name === 'front_left'),
    wheels.find((w) => w.name === 'front_right'),
    wheels.find((w) => w.name === 'rear_left'),
    wheels.find((w) => w.name === 'rear_right'),
  ] as Wheels   // (the next line refuses a car that lacks one)
  if (ordered.some((w) => !w)) throw new Error('manifest missing one of front_left, front_right, rear_left, rear_right')
  const avgR = ordered.reduce((a, w) => a + w.radius, 0) / 4
  const footReach = +Math.max(5.5, (avgR + 6.5) / FINE_PER_CELL).toFixed(2)
  const feet = ordered.map((w, idx): Foot => {
    const x = +(w.centre[0] / FINE_PER_CELL + coarseSize[0] / 2).toFixed(2)
    const hubY = w.centre[1] / FINE_PER_CELL
    const r = w.radius / FINE_PER_CELL
    const startY = +(hubY + footReach * (1 - SUSPENSION_SAG) - r).toFixed(3)
    const z = +(w.centre[2] / FINE_PER_CELL + coarseSize[2] / 2).toFixed(2)
    return { at: [x, startY, z], reach: footReach, steers: idx < 2, drives: idx >= 2 }
  })
  const wheelProfile = ordered.map((w) => ({
    centerLat: +(w.centre[2] / FINE_PER_CELL + coarseSize[2] / 2).toFixed(3),
    restHubY: +(w.centre[1] / FINE_PER_CELL).toFixed(3),
    minY: +((w.centre[1] - w.radius) / FINE_PER_CELL).toFixed(3),
    radius: +(w.radius / FINE_PER_CELL).toFixed(3),
    width: +(w.width / FINE_PER_CELL).toFixed(3),
    maxBump: 0.85,
  }))
  const arch = HANDLING[handling] ?? HANDLING.saloon
  const wheelId = typeof manifest?.wheel_id === 'string' && manifest.wheel_id.trim() ? manifest.wheel_id.trim() : undefined
  const motor: Motor = {
    front: 0,
    grip: arch.grip,
    power: arch.power,
    top: arch.top,
    steer: arch.steer,
    hover: 0,
    lift: 0,
    upright: 0,
    turns: 0,
    jump: 0,
    tough: arch.tough,
    feet,
    ...(wheelId ? { wheels: { wheelId } } : {}),
  }

  const isPaint = (k: number) => k === paintKind
  const body = encodeCoarseRuns(core.kinds)
  body.roles = coarseRolesOf(body.palette, isPaint)
  const variants = colours.map((c) => ({
    name: c,
    body: repaintCoarse(body.palette, isPaint, c, 0),
    looks: [],
  }))

  const record: CoarseCarRecord = {
    name,
    kind: 'car',
    size: coarseSize,
    body,
    motor,
    controls: 'drive',
    seats,
    eye,
    wheelProfile,
    looks: [],
    variants,
    coreFrom: 'mesh',
  }
  clearRoad(record)

  return {
    record,
    core,
    wheels,
    windscreen,
    stats: {
      ms: +(performance.now() - t0).toFixed(0),
      size: coarseSize,
      filled: core.filled,
      leaky: core.leaky,
      componentsBefore: core.componentsBefore,
      componentsAfter: core.componentsAfter,
      droppedCells: core.droppedCells,
    },
  }
}

export interface CarFiles extends CarNaming { glbPath: string; manifestPath: string }

/** CLI helper for building a coarse car record from `car.glb` + `car.json` on disk. */
export function buildCoarseCoreRecordFromFiles({ glbPath, manifestPath, name, handling, colours }: CarFiles): BuiltCoarseCar {
  const glbBytes = readFileSync(glbPath)
  // (assemble/ writes it beside the GLB. `huskFrame` checks its length and its wheels.)
  const manifest: CarManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  return buildCoarseCoreRecordFromAssembled({ glbBytes, manifest, name, handling, colours })
}
