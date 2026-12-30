// Source gate (#584): judges a generated car GLB (Tripo H3.5 after the wheel split) before any lane spends time on it.
//
// Every Tripo source so far carried a fault the bake inherited: crumple that black gloss shows as zig-zag
// reflections, an invented second door handle, a wheel lobe dragged by a low lip, hard D-cut arches, and shading
// baked into the paint texture. Repairing a source cost hours to weeks; regenerating one costs about $0.64. So the
// gate reads the source itself and says regenerate (or, for a wheel or arch fault, re-split first) before a lane
// starts.
//
// The body is drawn (`core/src/source_gate.rs`, `wasmGateRaster`) into the bake's five orthographic views in a
// frame the gate owns: x along the car, y up, z across, scaled uniformly so the car is `GATE.long` cells long (no
// fit flags; a cell is about 2.5 cm on a 4.6 m car). Every check reads those views or the wheel components:
//   smoothness  crumple of the paint's shading normals (oracle-diff's `surfaceSmoothness`) and the waviness of the
//               panels' own shape (`reflectionStraightness` of normals taken from the depth), which normal-only
//               fairing (`source-fair.ts`) cannot reach;
//   symmetry    the left and right side depth and silhouettes, and the top view against its mirror;
//   wheels      four wheel components, round, of one radius, paired across each axle;
//   features    door-handle-sized bumps in the side normal field: per side at most one per door, the same count on
//               both sides;
//   arches      the wheel centred in its arch opening; the opening against a circle (a hard D-cut leaves straight
//               runs) warns, since angular arches can be the design;
//   paint       the paint texture's own colour: shading or tint baked into it (reported, not gated: it does not yet
//               separate the pious's baked wedge).
// Thresholds are in `GATE_LIMITS`, each with the sources it was set from.
//
// Usage: node engine/sf/source-gate.ts <split.glb> [--doors 2|4] [--json out.json] [--debug <dir>]
// Exit 0 pass, 1 fail, 2 incomplete (a check could not be measured: never read as a pass). A failed check names its
// remedy: fine crumple is fixed by `source-fair.ts`, a wheel by a re-split; the rest mean regenerate.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { blurNormals, boxSum, erode, reflectionStraightness, surfaceSmoothness } from './oracle-diff.ts'
import { otsu, parseGlb, readAccessor, texel, type SourceGltf } from './source-fair.ts'
import type { GltfNode, GltfPrimitive } from './glb-read.ts'
import type { Bytes, Floats, Indices, Mask, Picture, PosedCar, SourceView, SourceViews, SplitCar, Vec3 } from './shapes.ts'

// ── Limits: null is reported, not gated ──

export interface SmoothnessLimits { readonly maxFineCrumple: number; readonly maxShapeWobbleDeg: number | null }
export interface SymmetryLimits { readonly maxP95Cells: number; readonly maxSilhouetteMismatch: number }
export interface WheelLimits { readonly maxRadiusSpread: number; readonly maxOutOfRound: number; readonly maxAxleSkewCells: number }
export interface FeatureLimits {
  /** From and to. */
  readonly band: readonly number[]
  readonly nearCells: number
  readonly wideCells: number
  readonly detailDeg: number
  readonly joinCells: number
  readonly handle: { readonly minW: number; readonly maxW: number; readonly minH: number; readonly maxH: number; readonly minAspect: number; readonly minArea: number }
  readonly mirrorCells: number
}
export interface ArchLimits { readonly fromDeg: number; readonly toDeg: number; readonly stepDeg: number; readonly reach: number; readonly warnResidual: number; readonly maxOffsetAlong: number }
export interface PaintLimits { readonly radiusCells: number; readonly shadeLuma: number; readonly tintChroma: number; readonly maxShadedShare: number | null; readonly maxTintShare: number | null }
export interface GateLimits {
  readonly smoothness: SmoothnessLimits
  readonly symmetry: SymmetryLimits
  readonly wheels: WheelLimits
  readonly features: FeatureLimits
  readonly arches: ArchLimits
  readonly paint: PaintLimits
}

// ── What each check gives. A figure is left out when the check could not be measured ──

export interface GateCheck {
  status: 'pass' | 'fail' | 'not measured' | 'reported'
  why?: string
  faults?: string[]
  warnings?: string[]
  /** What to do about a failure (`REMEDIES`). */
  remedy?: string
}
/** `surfaceSmoothness`'s scores: shares of the paint, null where there is none. */
interface Crumple { paintPx: number; fine: number | null; mid: number | null; lines: number | null }
export interface SmoothnessCheck extends GateCheck {
  fine?: number
  shadeWobbleDeg?: number
  shapeWobbleDeg?: number
  /** By view. */
  per: Record<string, Crumple & { shadeWobbleDeg: number | null; shapeWobbleDeg: number | null }>
}
export interface SymmetryCheck extends GateCheck {
  midPlaneOffsetCells: number
  sideMedianCells: number
  sideP95Cells: number
  topMedianCells: number
  topP95Cells: number
  silhouetteMismatch: number
}
/** Posed cells. `outOfRound` is a share of the radius. */
export interface WheelReading { centre: number[]; radius: number; width: number; outOfRound: number }
export interface GateAxle { /** Tags. */ wheels: string[]; skewCells: number; heightCells: number; sameSide: boolean }
/** Left out of a car with other than four wheels: `wheels` and what follows from them. */
export interface WheelsCheck extends GateCheck { radiusSpread?: number; wheels?: (WheelReading & { tag: string })[]; axles?: GateAxle[] }
/** Cells. */
export interface HandleBand { x0: number; x1: number; y0: number; y1: number }
/** A door-handle-sized bump: its centroid and its box, cells. */
export interface HandleBump { x: number; y: number; w: number; h: number; area: number }
/** `right` and `left`. */
export type HandleSides = Record<string, HandleBump[]>
export interface FeaturesCheck extends GateCheck { band: Record<string, number>; handles: HandleSides }
export interface ArchReading {
  tag: string
  status?: undefined
  /** Rays that met the body, and those that did not. */
  rays: number
  open: number
  /** Cells. */
  archRadius: number
  wheelRadius: number
  /** Shares of the arch's radius. */
  residual: number
  worst: number
  /** A share of the wheel's radius. */
  offsetAlong: number
}
/** An arch that too few rays met to fit a circle. */
export interface UnreadArch { tag: string; status: 'not measured'; rays: number; archRadius?: undefined }
export interface ArchesCheck extends GateCheck { arches?: (ArchReading | UnreadArch)[] }
export interface PaintCheck extends GateCheck { shadedShare?: number; tintShare?: number; per?: Record<string, { paintPx: number; medianLuma: number; shadedShare: number; tintShare: number }> }

/** A type and not an interface, so that its entries keep their type. */
export type GateChecks = { smoothness: SmoothnessCheck; symmetry: SymmetryCheck; wheels: WheelsCheck; features: FeaturesCheck; arches: ArchesCheck; paint: PaintCheck }
export interface GateCard {
  verdict: 'pass' | 'fail' | 'incomplete'
  size: Vec3
  paintSplit: number | null
  triangles: number
  checks: GateChecks
  /** By step. */
  seconds: Record<string, number>
  file?: string
}

/** The views once `paintViews` has filled in their paint. */
type PaintedViews = Record<string, SourceView & { paint: Mask; rgb: Bytes | null }>

/** The gate's frame and raster. */
export const GATE = Object.freeze({
  /** The car's length, in cells (about 2.5 cm each on a 4.6 m car). */
  long: 184,
  /** Empty cells round the car in every view. */
  pad: 3,
  /** Raster pixels per cell. */
  scale: 8,
  /** Raster pixels per oracle-diff "output pixel": its smoothness tunables are in output pixels times `ss`. */
  ss: 2,
})

/**
 * Pass limits, set 2026-12-05 from the eight sources in ~/.village/engine/asset-bench (patrol, steiner and its old
 * split, pious, rove, polygon, furia, adler and its old split, the Richter K3's Tripo 3.0 source) and their faired
 * copies. `null` means reported, not gated.
 */
export const GATE_LIMITS: GateLimits = Object.freeze({
  smoothness: Object.freeze({
    /** Raw H3.5 splits score .075-.51 (polygon lowest), every faired copy .003-.036: fairing fixes it. */
    maxFineCrumple: 0.05,
    /** Panel shape wobble: 8.7-12.8 degrees on every source, the Richter's 12.4 among them; it does not separate. */
    maxShapeWobbleDeg: null,
  }),
  /** Splits are symmetrised (p95 at most .31 cells, no silhouette mismatch): rails, not calibrated on a fault. */
  symmetry: Object.freeze({ maxP95Cells: 1, maxSilhouetteMismatch: 0.02 }),
  /**
   * Radius spread: the skill's "within about 10%"; current splits 0-2.6%, steiner's old split 38%, adler's 21%.
   * Splitter wheels are true cylinders (out of round 0) and axles line up within .03 cells.
   */
  wheels: Object.freeze({ maxRadiusSpread: 0.1, maxOutOfRound: 0.08, maxAxleSkewCells: 2 }),
  features: Object.freeze({
    /**
     * Height band (share of the body's height) between the wheels where handles sit: handle centres .51-.59 and tops
     * at most .63 on every source; fender vents and mirror feet the band once took in sit at .65-.69.
     */
    band: Object.freeze([0.4, 0.65]),
    /** Shading normal mean radius near and wide, in cells; a pixel is detail past `detailDeg` between them. */
    nearCells: 0.25, wideCells: 1.5, detailDeg: 10, joinCells: 0.25,
    /** A handle's box in cells: patrol 10 x 3.5, steiner 9 x 2.5, pious 13.7 x 4, rove 11.1 x 5.4. */
    handle: Object.freeze({ minW: 4, maxW: 16, minH: 0.6, maxH: 6, minAspect: 1.8, minArea: 2 }),
    /** How far a mirrored handle may sit, in cells. */
    mirrorCells: 2.5,
  }),
  /**
   * A wheel off its arch's centre (share of its radius) is gated: steiner's old split 1.1, the rest under .05.
   * The circle-fit residual of the arch opening (share of the radius, from 20 degrees below the axle line on each
   * side) only warns past `warnResidual`: round arches read .011-.017 (patrol, steiner, pious, adler, furia rear),
   * hard walls .033-.043, but those are the rove's D-cut cladding, the furia's front and the polygon's angular arches
   * (its design), while the adler's known D-cut rear arch reads round.
   */
  arches: Object.freeze({ fromDeg: -20, toDeg: 200, stepDeg: 4, reach: 2.2, warnResidual: 0.025, maxOffsetAlong: 0.15 }),
  /** Reported, not gated: the pious's baked grey wedge scores lowest of all (shaded 3%, against 4-19%). */
  paint: Object.freeze({ radiusCells: 2, shadeLuma: 25, tintChroma: 12, maxShadedShare: null, maxTintShare: null }),
})

/** What to do about each check's failure. */
export const REMEDIES = Object.freeze({
  smoothness: 'run source-fair.ts and gate the faired GLB; if it still fails, regenerate',
  symmetry: 'regenerate',
  wheels: 're-split with the car\'s --long/--fit-tall/--fit-wide; if it still fails, regenerate',
  features: 'regenerate (an invented or missing detail is in the source)',
  arches: 're-split with the car\'s own flags; if the wheel stays off its arch, regenerate',
  paint: 'regenerate',
})

const VIEWS = ['right', 'left', 'top', 'front', 'rear']

// ── Loading and the gate's frame ──

/**
 * The body and wheel components of a split GLB: `{ body: { positions, normals, uvs, indices }, wheels: [{ tag,
 * positions }], texture }`. The body is the node named `vehicle_body`, else the primitive with the most vertices;
 * wheels are the nodes named `wheel_<tag>`. Node transforms must be identity (as the splitter writes them).
 */
export async function loadSplitGlb(bytes: Uint8Array): Promise<SplitCar> {
  const { json, bin } = parseGlb<SourceGltf>(bytes) // its texture may be missing or a link: both are looked at below
  for (const node of json.nodes ?? []) if (node.matrix || node.translation || node.rotation || node.scale) throw new Error(`source gate expects identity node transforms (node "${node.name}")`)
  const nodes = (json.nodes ?? []).filter((n) => n.mesh !== undefined) as (GltfNode & { mesh: number })[]
  const primOf = (mesh: number) => json.meshes[mesh].primitives[0]
  const count = (p: GltfPrimitive) => json.accessors[p.attributes.POSITION].count
  const bodyNode = nodes.find((n) => n.name === 'vehicle_body') ?? nodes.reduce((a, b) => (count(primOf(b.mesh)) > count(primOf(a.mesh)) ? b : a))
  const prim = primOf(bodyNode.mesh)
  if (json.meshes[bodyNode.mesh].primitives.length !== 1) throw new Error('source gate expects a one-primitive body')
  // The splitter writes floats for a vertex and an index list. Nothing here checks that, so it is taken at its word.
  const body = {
    positions: readAccessor(json, bin, prim.attributes.POSITION) as Floats,
    normals: prim.attributes.NORMAL !== undefined ? readAccessor(json, bin, prim.attributes.NORMAL) as Floats : null,
    uvs: prim.attributes.TEXCOORD_0 !== undefined ? readAccessor(json, bin, prim.attributes.TEXCOORD_0) as Floats : null,
    indices: readAccessor(json, bin, prim.indices!) as Indices,
  }
  if (!body.normals) throw new Error('the body has no NORMAL attribute')
  const wheels = nodes.filter((n) => /^wheel_/i.test(n.name ?? '')).map((n) => ({ tag: n.name!.replace(/^wheel_/i, ''), positions: readAccessor(json, bin, primOf(n.mesh).attributes.POSITION) as Floats }))
  let texture: Picture | null = null
  const info = json.materials?.[prim.material ?? 0]?.pbrMetallicRoughness?.baseColorTexture
  if (info) {
    const image = json.images[json.textures[info.index].source]
    if (image.mimeType === 'image/png' && image.bufferView !== undefined) {
      const { readPng } = await import('./detail.ts')
      const v = json.bufferViews[image.bufferView]
      texture = readPng(bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength))
    }
  }
  return { body, wheels, texture } as SplitCar // a body without normals was refused above
}

/**
 * The gate's frame: y up, x the longer horizontal axis, uniform scale to `long` cells, `pad` cells of margin.
 * Returns posed copies and the views' size in cells.
 */
export function poseSource({ body, wheels }: Pick<SplitCar, 'body' | 'wheels'>, { long = GATE.long, pad = GATE.pad }: { long?: number; pad?: number } = {}): PosedCar {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (const p of [body.positions, ...wheels.map((w) => w.positions)]) for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) {
    if (p[i + k] < min[k]) min[k] = p[i + k]
    if (p[i + k] > max[k]) max[k] = p[i + k]
  }
  const swap = max[2] - min[2] > max[0] - min[0]
  const ax = swap ? [2, 1, 0] : [0, 1, 2]
  const s = long / (max[ax[0]] - min[ax[0]])
  const size = ax.map((k) => Math.ceil((max[k] - min[k]) * s) + 2 * pad) as Vec3 // one for each axis
  // Centred across, so the mid plane is size[2] / 2.
  const off = ax.map((k, j) => (size[j] - (max[k] - min[k]) * s) / 2)
  const pose = (p: Floats) => {
    const out = new Float32Array(p.length)
    for (let i = 0; i < p.length; i += 3) for (let j = 0; j < 3; j++) out[i + j] = (p[i + ax[j]] - min[ax[j]]) * s + off[j]
    return out
  }
  const turn = (n: Floats) => {
    const out = new Float32Array(n.length)
    for (let i = 0; i < n.length; i += 3) for (let j = 0; j < 3; j++) out[i + j] = n[i + ax[j]]
    return out
  }
  return {
    size,
    cellsPerUnit: s,
    body: { ...body, positions: pose(body.positions), normals: turn(body.normals) },
    wheels: wheels.map((w) => ({ ...w, positions: pose(w.positions) })),
  }
}

/** The posed body drawn into the five views; each view is `{ name, W, H, depth, normal, uv }` (subarrays). */
export async function rasterSource(posed: PosedCar, { scale = GATE.scale }: { scale?: number } = {}): Promise<SourceViews> {
  const { wasmGateRaster, describeCoreFailure } = await import('../page/fine-core.ts')
  // The core copies the indices into its own list of 32-bit numbers, so narrower ones do as well.
  const r = wasmGateRaster(posed.body.positions, posed.body.normals, posed.body.uvs, posed.body.indices as Uint32Array, posed.size, scale)
  if (!r) throw new Error(describeCoreFailure('wasmGateRaster'))
  let at = 0
  return Object.fromEntries(r.dims.map(([W, H], k) => {
    const v = { name: VIEWS[k], W, H, depth: r.depth.subarray(at, at + W * H), normal: r.normal.subarray(at * 3, (at + W * H) * 3), uv: r.uv.subarray(at * 2, (at + W * H) * 2) }
    at += W * H
    return [VIEWS[k], v]
  }))
}

// ── Paint ──

/**
 * Per pixel paint (0/1) and colour of each view from the base-colour texture: paint is luminance at or above the
 * Otsu split of the body's vertex texels (the studio sources are painted pale), as `source-fair.ts` reads it.
 * Without a texture every drawn pixel is paint and colours are null.
 */
export function paintViews(views: SourceViews, body: PosedCar['body'], texture: Picture | null): { split: number | null } {
  if (!texture || !body.uvs) {
    for (const v of Object.values(views)) { v.paint = Uint8Array.from(v.depth, (d) => (Number.isFinite(d) ? 1 : 0)); v.rgb = null }
    return { split: null }
  }
  const hist = new Float64Array(256), n = body.positions.length / 3
  for (let i = 0; i < n; i++) {
    const o = texel(texture, body.uvs[i * 2], body.uvs[i * 2 + 1])
    hist[Math.round(0.2126 * texture.data[o] + 0.7152 * texture.data[o + 1] + 0.0722 * texture.data[o + 2])]++
  }
  const split = otsu(hist)
  for (const v of Object.values(views)) {
    const N = v.W * v.H
    v.paint = new Uint8Array(N)
    v.rgb = new Uint8Array(N * 3)
    for (let p = 0; p < N; p++) {
      if (!Number.isFinite(v.depth[p])) continue
      const o = texel(texture, v.uv[p * 2], v.uv[p * 2 + 1])
      const r = texture.data[o], g = texture.data[o + 1], b = texture.data[o + 2]
      v.rgb[p * 3] = r; v.rgb[p * 3 + 1] = g; v.rgb[p * 3 + 2] = b
      if (0.2126 * r + 0.7152 * g + 0.0722 * b >= split) v.paint[p] = 1
    }
  }
  return { split }
}

// ── Small image helpers ──

const cells = (px: number, scale: number = GATE.scale) => +(px / scale).toFixed(2)

function percentile(values: readonly number[], q: number): number | null {
  if (!values.length) return null
  const s = Float64Array.from(values).sort()
  return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))]
}

/** Box mean of a scalar plane over `mask`, radius r: sum(mask v) / sum(mask). */
function maskedMean(values: Floats, mask: Mask, W: number, H: number, r: number) {
  const a = new Float32Array(W * H), m = new Float32Array(W * H)
  for (let p = 0; p < W * H; p++) if (mask[p]) { a[p] = values[p]; m[p] = 1 }
  const sa = boxSum(a, W, H, r), sm = boxSum(m, W, H, r)
  for (let p = 0; p < W * H; p++) sa[p] = sm[p] > 0 ? sa[p] / sm[p] : 0
  return sa
}

/** Unit normals from a depth plane (pixels), after a masked box mean of radius r: the shape's own normals. */
export function depthNormals(depth: Floats, mask: Mask, W: number, H: number, r: number): Floats {
  const d = maskedMean(depth, mask, W, H, r), out = new Float32Array(W * H * 3)
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const p = y * W + x
    if (!mask[p] || !mask[p - 1] || !mask[p + 1] || !mask[p - W] || !mask[p + W]) continue
    // Depth grows away from the viewer, so the surface normal towards the viewer is (dD/dx, dD/dy, -1) negated.
    const gx = (d[p + 1] - d[p - 1]) / 2, gy = (d[p + W] - d[p - W]) / 2, l = Math.hypot(gx, gy, 1)
    out[p * 3] = gx / l; out[p * 3 + 1] = gy / l; out[p * 3 + 2] = 1 / l
  }
  return out
}

// ── Checks ──

/**
 * Smoothness of paint on the side and top views: oracle-diff's `fine`/`mid` crumple and reflection wobble of the
 * shading normals (what fairing fixes), and the reflection wobble of normals taken from the depth after a 1-cell
 * mean (the panels' own shape, which normal fairing cannot reach).
 */
export function checkSmoothness(views: PaintedViews, { scale = GATE.scale, ss = GATE.ss }: { scale?: number; ss?: number } = {}, limits: SmoothnessLimits = GATE_LIMITS.smoothness): SmoothnessCheck {
  const per: SmoothnessCheck['per'] = {}
  let wFine = 0, wShape = 0, wShade = 0, total = 0
  for (const name of ['right', 'left', 'top']) {
    const v = views[name], { W, H } = v
    const { map: _map, ...crumple } = surfaceSmoothness(v.normal, v.paint, W, H, ss) as Crumple & { map: Mask }
    const shade = reflectionStraightness(v.normal, v.paint, W, H, ss)
    const inner = erode(v.paint, W, H, scale)
    const shape = reflectionStraightness(depthNormals(v.depth, v.paint, W, H, scale), inner, W, H, ss)
    per[name] = { ...crumple, shadeWobbleDeg: shade.wobbleDeg, shapeWobbleDeg: shape.wobbleDeg }
    const w = crumple.paintPx ?? 0
    if (!w || crumple.fine === null) continue
    total += w; wFine += w * crumple.fine; wShade += w * (shade.wobbleDeg ?? 0); wShape += w * (shape.wobbleDeg ?? 0)
  }
  if (!total) return { status: 'not measured', why: 'no paint drawn', per }
  const fine = +(wFine / total).toFixed(4), shadeWobbleDeg = +(wShade / total).toFixed(2), shapeWobbleDeg = +(wShape / total).toFixed(2)
  const faults: string[] = []
  if (limits.maxShapeWobbleDeg !== null && shapeWobbleDeg > limits.maxShapeWobbleDeg) faults.push(`panel shape wobbles ${shapeWobbleDeg} deg (limit ${limits.maxShapeWobbleDeg}): waves fairing cannot reach`)
  if (fine > limits.maxFineCrumple) faults.push(`paint shading crumples over ${fine} of the paint (limit ${limits.maxFineCrumple})`)
  return { status: faults.length ? 'fail' : 'pass', faults, fine, shadeWobbleDeg, shapeWobbleDeg, per }
}

/** Left against right side depth (about the mid plane the two agree on) and silhouette, and the top view mirrored. */
export function checkSymmetry(views: SourceViews, { scale = GATE.scale }: { scale?: number } = {}, limits: SymmetryLimits = GATE_LIMITS.symmetry): SymmetryCheck {
  const R = views.right, L = views.left, T = views.top
  // Right depth = (d - z) s, left = z s: about a mid plane at m, a symmetric car has R - L = (d - 2m) s everywhere.
  const both: number[] = [], deltas: number[] = []
  let union = 0, xor = 0
  for (let p = 0; p < R.W * R.H; p++) {
    const r = Number.isFinite(R.depth[p]), l = Number.isFinite(L.depth[p])
    if (r || l) union++
    if (r !== l) xor++
    if (r && l) both.push(p)
  }
  for (const p of both) deltas.push(R.depth[p] - L.depth[p])
  const shift = percentile(deltas, 0.5) as number // null when no pixel is drawn on both sides, which counts as 0 below
  const side = both.map((p) => Math.abs(R.depth[p] - L.depth[p] - shift))
  // Top: column z against column D - 1 - z (the views are centred across), shifted by the same mid plane.
  const top: number[] = []
  const zShift = Math.round(shift / 2)
  for (let z = 0; z < T.H; z++) {
    const zm = T.H - 1 - z - zShift
    if (zm < 0 || zm >= T.H) continue
    for (let x = 0; x < T.W; x++) {
      const a = T.depth[z * T.W + x], b = T.depth[zm * T.W + x]
      if (Number.isFinite(a) && Number.isFinite(b)) top.push(Math.abs(a - b))
    }
  }
  const sideP95 = cells(percentile(side, 0.95) ?? 0, scale), topP95 = cells(percentile(top, 0.95) ?? 0, scale)
  const mismatch = +(xor / Math.max(1, union)).toFixed(4)
  const faults: string[] = []
  if (Math.max(sideP95, topP95) > limits.maxP95Cells) faults.push(`left and right differ by ${Math.max(sideP95, topP95)} cells at the 95th percentile (limit ${limits.maxP95Cells})`)
  if (mismatch > limits.maxSilhouetteMismatch) faults.push(`side silhouettes differ over ${mismatch} of their area (limit ${limits.maxSilhouetteMismatch})`)
  return {
    status: faults.length ? 'fail' : 'pass', faults,
    midPlaneOffsetCells: cells(shift / 2, scale),
    sideMedianCells: cells(percentile(side, 0.5) ?? 0, scale), sideP95Cells: sideP95,
    topMedianCells: cells(percentile(top, 0.5) ?? 0, scale), topP95Cells: topP95,
    silhouetteMismatch: mismatch,
  }
}

/** A wheel component's centre, radius, width and how far its outline is from round (posed cells). */
export function measureWheel(positions: ArrayLike<number>): WheelReading & { zMin: number; zMax: number } {
  const n = positions.length / 3, min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], positions[i * 3 + k]); max[k] = Math.max(max[k], positions[i * 3 + k]) }
  const c = [0, 1, 2].map((k) => (min[k] + max[k]) / 2)
  // The outline seen from the side: the farthest vertex from the centre in each of 12 sectors (a splitter wheel has
  // 24-32 around).
  const sectors = new Float64Array(12)
  for (let i = 0; i < n; i++) {
    const dx = positions[i * 3] - c[0], dy = positions[i * 3 + 1] - c[1], r = Math.hypot(dx, dy)
    const k = Math.min(11, Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * 12))
    if (r > sectors[k]) sectors[k] = r
  }
  const filled = [...sectors].filter((r) => r > 0)
  const mean = filled.reduce((s, r) => s + r, 0) / Math.max(1, filled.length)
  const outOfRound = filled.length < 12 ? 1 : (Math.max(...filled) - Math.min(...filled)) / mean
  return { centre: c.map((v) => +v.toFixed(2)), radius: +mean.toFixed(2), width: +(max[2] - min[2]).toFixed(2), zMin: min[2], zMax: max[2], outOfRound: +outOfRound.toFixed(3) }
}

/** Four wheels, round, of one radius, paired across each axle (a wheel centred on a dragged lobe reads small). */
export function checkWheels(posed: PosedCar, limits: WheelLimits = GATE_LIMITS.wheels): WheelsCheck {
  if (posed.wheels.length !== 4) return { status: posed.wheels.length ? 'fail' : 'not measured', faults: posed.wheels.length ? [`${posed.wheels.length} wheel components, not 4`] : [], why: posed.wheels.length ? undefined : 'no wheel_* components (split the source first)' }
  const d = posed.size[2]
  const wheels = posed.wheels.map((w) => ({ tag: w.tag, ...measureWheel(w.positions) }))
  const radii = wheels.map((w) => w.radius)
  const radiusSpread = +(Math.max(...radii) / Math.min(...radii) - 1).toFixed(3)
  // Axles: the two wheels nearest each end, paired across.
  const byX = [...wheels].sort((a, b) => a.centre[0] - b.centre[0])
  const axles = [byX.slice(0, 2), byX.slice(2)].map((pair) => ({
    wheels: pair.map((w) => w.tag),
    skewCells: +Math.abs(pair[0].centre[0] - pair[1].centre[0]).toFixed(2),
    heightCells: +Math.abs(pair[0].centre[1] - pair[1].centre[1]).toFixed(2),
    sameSide: (pair[0].centre[2] > d / 2) === (pair[1].centre[2] > d / 2),
  }))
  const faults: string[] = []
  if (radiusSpread > limits.maxRadiusSpread) faults.push(`wheel radii differ by ${(radiusSpread * 100).toFixed(0)}% (limit ${limits.maxRadiusSpread * 100}%): ${wheels.map((w) => `${w.tag} ${w.radius}`).join(', ')}`)
  for (const w of wheels) if (w.outOfRound > limits.maxOutOfRound) faults.push(`wheel ${w.tag} is ${(w.outOfRound * 100).toFixed(0)}% out of round (limit ${limits.maxOutOfRound * 100}%)`)
  for (const a of axles) {
    if (a.sameSide) faults.push(`wheels ${a.wheels.join(' and ')} pair on one side`)
    if (Math.max(a.skewCells, a.heightCells) > limits.maxAxleSkewCells) faults.push(`axle ${a.wheels.join('/')} is skewed ${Math.max(a.skewCells, a.heightCells)} cells (limit ${limits.maxAxleSkewCells})`)
  }
  return { status: faults.length ? 'fail' : 'pass', faults, radiusSpread, wheels: wheels.map(({ zMin: _a, zMax: _b, ...w }) => w), axles }
}

/** The body's own height band and the span between the wheels, in cells: where door handles sit (`lim.band`, a share of the body's height). */
export function doorBand(posed: PosedCar, lim: FeatureLimits = GATE_LIMITS.features): HandleBand {
  const p = posed.body.positions
  let y0 = Infinity, y1 = -Infinity
  for (let i = 1; i < p.length; i += 3) { if (p[i] < y0) y0 = p[i]; if (p[i] > y1) y1 = p[i] }
  const ws = posed.wheels.map((w) => measureWheel(w.positions)).sort((a, b) => a.centre[0] - b.centre[0])
  const [x0, x1] = ws.length === 4 ? [ws[1].centre[0] + ws[1].radius * 1.1, ws[2].centre[0] - ws[2].radius * 1.1] : [posed.size[0] * 0.25, posed.size[0] * 0.75]
  return { x0, x1, y0: y0 + lim.band[0] * (y1 - y0), y1: y0 + lim.band[1] * (y1 - y0) }
}

/** Per pixel angle (degrees) between the shading normal near and the mean round it: bumps, pockets and lines. */
export function detailField(v: SourceView, { scale = GATE.scale }: { scale?: number } = {}): Floats {
  const drawn = Uint8Array.from(v.depth, (d) => (Number.isFinite(d) ? 1 : 0))
  const lim = GATE_LIMITS.features
  const near = blurNormals(v.normal, drawn, v.W, v.H, Math.max(1, Math.round(lim.nearCells * scale)))
  const wide = blurNormals(v.normal, drawn, v.W, v.H, Math.round(lim.wideCells * scale))
  const out = new Float32Array(v.W * v.H)
  for (let p = 0; p < v.W * v.H; p++) {
    if (!drawn[p]) continue
    const a = near.subarray(p * 3, p * 3 + 3), b = wide.subarray(p * 3, p * 3 + 3)
    const cx = a[1] * b[2] - a[2] * b[1], cy = a[2] * b[0] - a[0] * b[2], cz = a[0] * b[1] - a[1] * b[0]
    out[p] = (Math.atan2(Math.hypot(cx, cy, cz), a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) * 180) / Math.PI
  }
  return out
}

/**
 * The door-handle-sized bumps in each side's normal field inside a band: `{ right: [{ x, y, w, h, area }], left: [...] }` in
 * cells, left to right. `band` is `{ x0, x1, y0, y1 }` in cells, or `(side) => band` for one per side. A blob cut by the
 * band's edge is a line running through it, not a handle. The baked-car gate (`gates/door-handles.ts`) calls this with
 * the doors' own boxes; `checkFeatures` with the band between the wheels.
 */
export async function findHandles(views: SourceViews, band: HandleBand | ((side: string) => HandleBand), { debug = null, scale = GATE.scale }: { debug?: string | null; scale?: number } = {}, limits: FeatureLimits = GATE_LIMITS.features): Promise<HandleSides> {
  const { extractBlobs } = await import('./oracle-diff.ts')
  const sides: HandleSides = {}
  for (const name of ['right', 'left']) {
    const b = typeof band === 'function' ? band(name) : band
    const v = views[name], detail = detailField(v, { scale })
    const masked = new Float32Array(v.W * v.H)
    for (let y = Math.max(0, Math.floor(b.y0 * scale)); y < Math.min(v.H, Math.ceil(b.y1 * scale)); y++) {
      for (let x = Math.max(0, Math.floor(b.x0 * scale)); x < Math.min(v.W, Math.ceil(b.x1 * scale)); x++) masked[y * v.W + x] = detail[y * v.W + x]
    }
    const { blobs } = extractBlobs(masked, v.W, v.H, { threshold: limits.detailDeg, join: Math.round(limits.joinCells * scale) })
    const bx0 = Math.floor(b.x0 * scale) + 1, bx1 = Math.ceil(b.x1 * scale) - 2, by0 = Math.floor(b.y0 * scale) + 1, by1 = Math.ceil(b.y1 * scale) - 2
    const inside = blobs.filter((q) => q.bbox[0] > bx0 && q.bbox[0] + q.bbox[2] - 1 < bx1 && q.bbox[1] > by0 && q.bbox[1] + q.bbox[3] - 1 < by1)
    const handles = inside.map((q) => ({ x: cells(q.centroid[0], scale), y: cells(q.centroid[1], scale), w: cells(q.bbox[2], scale), h: cells(q.bbox[3], scale), area: +(q.area / scale / scale).toFixed(1) }))
      .filter((q) => q.w >= limits.handle.minW && q.w <= limits.handle.maxW && q.h >= limits.handle.minH && q.h <= limits.handle.maxH && q.w / q.h >= limits.handle.minAspect && q.area >= limits.handle.minArea)
      .sort((a, c) => a.x - c.x)
    sides[name] = handles
    if (debug) await writeDetailPng(join(debug, `features-${name}.png`), v, detail, b, handles, scale)
  }
  return sides
}

/** Handles with no mirror image (within `limits.mirrorCells` in x and y) on the other side, as sentences. */
export function unmatchedHandles(sides: HandleSides, limits: Pick<FeatureLimits, 'mirrorCells'> = GATE_LIMITS.features): string[] {
  const unmatched: string[] = []
  for (const [a, b] of [['right', 'left'], ['left', 'right']]) for (const h of sides[a]) {
    if (!sides[b].some((o) => Math.abs(o.x - h.x) <= limits.mirrorCells && Math.abs(o.y - h.y) <= limits.mirrorCells)) unmatched.push(`${a} at x ${h.x}, y ${h.y}`)
  }
  return unmatched
}

/**
 * Door-handle-sized bumps in each side's normal field, between the wheels at handle height: per side at most one per
 * door (`doors` / 2), and each matched by one at the mirrored place on the other side. Without `doors` the count rule
 * is not measured.
 */
export async function checkFeatures(views: SourceViews, posed: PosedCar, { doors = null, debug = null, scale = GATE.scale }: { doors?: number | null; debug?: string | null; scale?: number } = {}, limits: FeatureLimits = GATE_LIMITS.features): Promise<FeaturesCheck> {
  const band = doorBand(posed, limits)
  const sides = await findHandles(views, band, { debug, scale }, limits)
  const unmatched = unmatchedHandles(sides, limits)
  const faults: string[] = []
  const perSide = doors ? doors / 2 : null
  for (const name of ['right', 'left']) if (perSide !== null && sides[name].length > perSide) faults.push(`${sides[name].length} handle-sized bumps on the ${name} side for ${doors} doors (one per door): ${sides[name].map((h) => `x ${h.x}`).join(', ')}`)
  if (unmatched.length) faults.push(`handle-sized bumps with no mirror on the other side: ${unmatched.join('; ')}`)
  const status = faults.length ? 'fail' : perSide === null ? 'not measured' : 'pass'
  return { status, faults, why: status === 'not measured' ? 'pass --doors to check one handle per door' : undefined, band: Object.fromEntries(Object.entries(band).map(([k, v]) => [k, +v.toFixed(1)])), handles: sides }
}

/** The side view's shading in grey, detail over the threshold in red, the band in blue and handles boxed green. */
async function writeDetailPng(file: string, v: SourceView, detail: Floats, band: HandleBand, handles: readonly HandleBump[], scale: number) {
  const { writePng } = await import('./detail.ts')
  const { W, H } = v, img = new Uint8Array(W * H * 4)
  const box = (x0: number, y0: number, x1: number, y1: number, c: number[]) => {
    for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) for (const y of [y0, y1]) if (y >= 0 && y < H) img.set(c, ((H - 1 - y) * W + x) * 4)
    for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y++) for (const x of [x0, x1]) if (x >= 0 && x < W) img.set(c, ((H - 1 - y) * W + x) * 4)
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x, o = ((H - 1 - y) * W + x) * 4
    if (!Number.isFinite(v.depth[p])) { img.set([30, 34, 44, 255], o); continue }
    const g = Math.round(60 + 160 * Math.max(0, v.normal[p * 3 + 2] * 0.6 + v.normal[p * 3 + 1] * 0.4))
    img.set(detail[p] > GATE_LIMITS.features.detailDeg ? [230, 60, 60, 255] : [g, g, g, 255], o)
  }
  box(Math.round(band.x0 * scale), Math.round(band.y0 * scale), Math.round(band.x1 * scale), Math.round(band.y1 * scale), [80, 140, 255, 255])
  for (const h of handles) box(Math.round((h.x - h.w / 2 - 0.5) * scale), Math.round((h.y - h.h / 2 - 0.5) * scale), Math.round((h.x + h.w / 2 + 0.5) * scale), Math.round((h.y + h.h / 2 + 0.5) * scale), [60, 230, 90, 255])
  writeFileSync(file, writePng(W, H, img))
}

/** Least-squares circle through points [[x, y], ...] (Kasa): { cx, cy, r }. */
export function fitCircle(points: readonly (readonly number[])[]): { cx: number; cy: number; r: number } {
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0
  const n = points.length
  for (const [x, y] of points) { const z = x * x + y * y; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; sxz += x * z; syz += y * z; sz += z }
  // Solve [sxx sxy sx; sxy syy sy; sx sy n] [a b c] = [sxz syz sz]; circle x^2 + y^2 = a x + b y + c.
  const m = [[sxx, sxy, sx, sxz], [sxy, syy, sy, syz], [sx, sy, n, sz]]
  for (let c = 0; c < 3; c++) {
    let piv = c
    for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r
    ;[m[c], m[piv]] = [m[piv], m[c]]
    for (let r = 0; r < 3; r++) if (r !== c) { const f = m[r][c] / m[c][c]; for (let k = c; k < 4; k++) m[r][k] -= f * m[c][k] }
  }
  const [A, B, C] = [m[0][3] / m[0][0], m[1][3] / m[1][1], m[2][3] / m[2][2]]
  return { cx: A / 2, cy: B / 2, r: Math.sqrt(C + (A * A + B * B) / 4) }
}

/**
 * The arch opening round each wheel in its side view: rays from the wheel's centre over the top (`fromDeg` to
 * `toDeg`), each stopping at the first body nearer than the wheel's mid plane, fitted with a circle. Fails when the
 * arch's centre sits off the wheel's along the car (a wheel ahead of its arch); warns when the opening is not round
 * (a hard D-cut's straight wall or flat top).
 */
export function checkArches(views: SourceViews, posed: PosedCar, { scale = GATE.scale }: { debug?: string | null; scale?: number } = {}, limits: ArchLimits = GATE_LIMITS.arches): ArchesCheck {
  if (posed.wheels.length !== 4) return { status: 'not measured', why: 'needs four wheel components' }
  const d = posed.size[2], arches: (ArchReading | UnreadArch)[] = []
  for (const w of posed.wheels) {
    const m = measureWheel(w.positions), right = m.centre[2] > d / 2, v = right ? views.right : views.left
    const midDepth = (right ? d - m.centre[2] : m.centre[2]) * scale
    const cx = m.centre[0] * scale, cy = m.centre[1] * scale, R = m.radius * scale
    const points: number[][] = [], open: number[] = []
    for (let deg = limits.fromDeg; deg <= limits.toDeg; deg += limits.stepDeg) {
      const t = (deg * Math.PI) / 180, ux = Math.cos(t), uy = Math.sin(t)
      let hit: number[] | null = null
      for (let r = R * 0.9; r <= R * limits.reach; r += 1) {
        const x = Math.round(cx + ux * r), y = Math.round(cy + uy * r)
        if (x < 0 || y < 0 || x >= v.W || y >= v.H) break
        if (v.depth[y * v.W + x] < midDepth) { hit = [cx + ux * r, cy + uy * r]; break }
      }
      if (hit) points.push(hit)
      else open.push(deg)
    }
    if (points.length < 10) { arches.push({ tag: w.tag, status: 'not measured', rays: points.length }); continue }
    const fit = fitCircle(points)
    const res = points.map(([x, y]) => Math.hypot(x - fit.cx, y - fit.cy) - fit.r)
    const rms = Math.sqrt(res.reduce((s, e) => s + e * e, 0) / res.length) / fit.r
    const worst = Math.max(...res.map(Math.abs)) / fit.r
    arches.push({ tag: w.tag, rays: points.length, open: open.length, archRadius: cells(fit.r, scale), wheelRadius: m.radius, residual: +rms.toFixed(4), worst: +worst.toFixed(4), offsetAlong: +((fit.cx - cx) / R).toFixed(3) })
  }
  const faults: string[] = [], warnings: string[] = []
  for (const a of arches) {
    if (a.status) continue
    if (a.residual > limits.warnResidual) warnings.push(`arch ${a.tag} is not round (residual ${a.residual} of its radius, warns past ${limits.warnResidual}): read it beside the reference; a hard wall the design lacks means regenerate`)
    if (Math.abs(a.offsetAlong) > limits.maxOffsetAlong) faults.push(`wheel ${a.tag} sits ${Math.abs(a.offsetAlong)} of its radius off its arch's centre along the car (limit ${limits.maxOffsetAlong})`)
  }
  const status = faults.length ? 'fail' : arches.some((a) => a.status) ? 'not measured' : 'pass'
  return { status, faults, warnings, arches }
}

/**
 * The paint texture's own colour on the side views, where a gloss panel should be one colour: the share of paint
 * whose local mean (radius `radiusCells`) is darker than the paint's median by `shadeLuma` (lighting baked into the
 * texture, such as a grey wedge along a crease) or off its hue by `tintChroma` (a tinted patch).
 */
export function checkPaint(views: PaintedViews, { scale = GATE.scale }: { scale?: number } = {}, limits: PaintLimits = GATE_LIMITS.paint): PaintCheck {
  if (!views.right.rgb) return { status: 'not measured', why: 'no base-colour texture' }
  let paintPx = 0, shaded = 0, tinted = 0
  const per: NonNullable<PaintCheck['per']> = {}
  for (const name of ['right', 'left']) {
    const v = views[name], N = v.W * v.H, r = Math.round(limits.radiusCells * scale)
    const inner = erode(v.paint, v.W, v.H, Math.round(scale / 2))
    const luma = new Float32Array(N), cr = new Float32Array(N), cb = new Float32Array(N)
    for (let p = 0; p < N; p++) {
      const R = v.rgb![p * 3], G = v.rgb![p * 3 + 1], B = v.rgb![p * 3 + 2] // every view has colours when the right one has
      luma[p] = 0.2126 * R + 0.7152 * G + 0.0722 * B; cr[p] = R - G; cb[p] = B - (R + G) / 2
    }
    const ml = maskedMean(luma, inner, v.W, v.H, r), mr = maskedMean(cr, inner, v.W, v.H, r), mb = maskedMean(cb, inner, v.W, v.H, r)
    const ls: number[] = [], rs: number[] = [], bs: number[] = []
    for (let p = 0; p < N; p++) if (inner[p]) { ls.push(luma[p]); rs.push(cr[p]); bs.push(cb[p]) }
    if (!ls.length) continue
    const L = percentile(ls, 0.5)!, CR = percentile(rs, 0.5)!, CB = percentile(bs, 0.5)!
    let n = 0, sh = 0, ti = 0
    for (let p = 0; p < N; p++) {
      if (!inner[p]) continue
      n++
      if (ml[p] < L - limits.shadeLuma) sh++
      if (Math.hypot(mr[p] - CR, mb[p] - CB) > limits.tintChroma) ti++
    }
    per[name] = { paintPx: n, medianLuma: +L.toFixed(1), shadedShare: +(sh / n).toFixed(4), tintShare: +(ti / n).toFixed(4) }
    paintPx += n; shaded += sh; tinted += ti
  }
  if (!paintPx) return { status: 'not measured', why: 'no paint drawn on the sides' }
  const shadedShare = +(shaded / paintPx).toFixed(4), tintShare = +(tinted / paintPx).toFixed(4)
  const faults: string[] = []
  if (limits.maxShadedShare !== null && shadedShare > limits.maxShadedShare) faults.push(`${(shadedShare * 100).toFixed(1)}% of the side paint is shaded in the texture (limit ${limits.maxShadedShare * 100}%)`)
  if (limits.maxTintShare !== null && tintShare > limits.maxTintShare) faults.push(`${(tintShare * 100).toFixed(1)}% of the side paint is tinted off its colour (limit ${limits.maxTintShare * 100}%)`)
  const gated = limits.maxShadedShare !== null || limits.maxTintShare !== null
  return { status: faults.length ? 'fail' : gated ? 'pass' : 'reported', faults, shadedShare, tintShare, per }
}

// ── The scorecard ──

/** Every check over a loaded source; `verdict` is fail if any check fails, else incomplete if any was not measured. */
export async function judgeSource(src: SplitCar, { doors = null, debug = null }: { doors?: number | null; debug?: string | null } = {}): Promise<GateCard> {
  const t0 = performance.now(), times: Record<string, number> = {}
  const lap = (name: string) => { times[name] = +((performance.now() - t0) / 1000).toFixed(2) }
  const posed = poseSource(src)
  lap('pose')
  const views = await rasterSource(posed) as PaintedViews // `paintViews`, two lines on, fills in the paint
  lap('raster')
  const { split } = paintViews(views, posed.body, src.texture)
  lap('paint')
  const checks = {} as GateChecks // all six are set here
  checks.smoothness = checkSmoothness(views); lap('smoothness')
  checks.symmetry = checkSymmetry(views); lap('symmetry')
  checks.wheels = checkWheels(posed); lap('wheels')
  checks.features = await checkFeatures(views, posed, { doors, debug }); lap('features')
  checks.arches = checkArches(views, posed, { debug }); lap('arches')
  checks.paint = checkPaint(views); lap('paint')
  for (const [name, c] of Object.entries(checks)) if (c.status === 'fail') c.remedy = REMEDIES[name as keyof GateChecks]
  const states = Object.values(checks).map((c) => c.status)
  const verdict = states.includes('fail') ? 'fail' : states.includes('not measured') ? 'incomplete' : 'pass'
  return { verdict, size: posed.size, paintSplit: split, triangles: posed.body.indices.length / 3, checks, seconds: times }
}

function printScorecard(file: string, card: GateCard) {
  const line = (s: string) => console.log(s)
  line(`source gate: ${file}`)
  line(`  ${card.verdict.toUpperCase()}  (${card.triangles} body triangles, frame ${card.size.join(' x ')} cells, ${card.seconds.paint ?? ''} s)`)
  for (const [name, c] of Object.entries(card.checks)) {
    line(`  ${c.status.padEnd(12)} ${name}${c.why ? `: ${c.why}` : ''}`)
    for (const f of c.faults ?? []) line(`               - ${f}`)
    for (const w of c.warnings ?? []) line(`               ! ${w}`)
    if (c.remedy) line(`               remedy: ${c.remedy}`)
  }
}

async function main(argv: string[]) {
  const flag = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : null }
  const file = argv[0] && !argv[0].startsWith('--') ? argv[0] : null
  if (!file) throw new Error('usage: source-gate.ts <split.glb> [--doors 2|4] [--json out.json] [--debug <dir>]')
  const t0 = performance.now()
  const src = await loadSplitGlb(readFileSync(file))
  const load = +((performance.now() - t0) / 1000).toFixed(2)
  const doors = flag('doors') ? Number(flag('doors')) : null
  const debug = flag('debug')
  if (debug) mkdirSync(debug, { recursive: true })
  const card = await judgeSource(src, { doors, debug })
  card.file = resolve(file)
  card.seconds = { load, ...card.seconds, total: +((performance.now() - t0) / 1000).toFixed(2) }
  printScorecard(file, card)
  if (flag('json')) writeFileSync(flag('json')!, `${JSON.stringify(card, null, 2)}\n`)
  return card.verdict === 'pass' ? 0 : card.verdict === 'fail' ? 1 : 2
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (err) => { console.error(err.stack ?? err); process.exit(3) })
}


