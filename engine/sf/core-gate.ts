// Coarse-core output gate (#1213, Option A-Lean #1141).
//
// Reads the built output itself (hero `<id>.json` + `.hms` sidecar, or HSK1 `car-core.json` +
// `car.glb` / `car.bin`) and verifies all Option A-Lean invariants:
//   1. `no_fine_skin`     — zero 2.5 cm fine voxel looks (`per >= 2`), zero fine `detail` atlas, zero 2.5 cm `mechanical` bitset.
//                           Guaranteed to FAIL on every pre-#1141 car record and PASS on rebuilt coarse-only cars.
//   2. `single_component` — decoded 10 cm `Body.cells` (`body.runs`) is non-empty and forms exactly ONE 6-connected component.
//   3. `wheels_in_arches` — all 4 wheels have valid radii/ground plane, sit centered under their mesh arch lips with no
//                           deep mesh protrusion into the tyre, and do not embed inside solid 10 cm coarse core cells.
//   4. `mesh_agreement`   — bidirectional surface & AABB agreement between the visible exterior mesh (HMS1 or HSK1/GLB)
//                           and the 10 cm coarse core `Body.cells` within stated tolerances (in 10 cm coarse cells).
//
// CLI:
//   node engine/sf/core-gate.ts --bake <dir> --id <id> [--json]
//   node engine/sf/core-gate.ts --record <car-core.json> (--glb <car.glb> --manifest <car.json> | --pack <car.bin>) [--out <coregate.json>] [--json]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HERO_FLAG_DOUBLE_SIDED, HERO_LAYER_BYTE, HERO_PART_ID, MODULAR_PART_START } from '../page/hero-limits.mjs'
import { decodeCoarseRuns } from './coarse-core.ts'
import { decodeHms } from './gates/hms-read.ts'
import { decodeHuskPack, huskFrame, huskWheels, readGlbParts } from './husk-read.ts'
import { PACK_VERTEX_FLOATS } from './oracle-diff.ts'
import type { HuskHeader } from '../page/husk-view.ts'
import type { Motor } from '../page/living.ts'
import type { Bytes, CarManifest, CoarseRuns, Floats, HeroWheelProfile, HmsMesh, Kinds } from './shapes.ts'

/** How a fine look lies in the coarse cells: `per` fine cells to one, from `low`. */
interface RestBox { size?: number[]; per: number; low: number[] }
interface GateLook extends RestBox { size: number[] }
/** The gate needs the lowest point of each wheel. The four are front left and right, then rear left and right. */
type RecordWheel = Required<HeroWheelProfile>
/** What the gate reads of a car's record. Only `size` and `body` are needed, and `evaluateCoarseCoreGate` fails a record without them. */
export interface GateRecord {
  name?: string
  size: number[]
  body: CoarseRuns
  looks?: (GateLook | null)[]
  fine?: (Pick<GateLook, 'per'> | null)[]
  detail?: { png?: string } | null
  mechanical?: unknown
  variants?: ({ looks?: unknown } | null)[]
  motor?: Pick<Motor, 'feet'>
  heroWheels?: HeroWheelProfile[]
  /** Four of the same, or in another car's record something else. */
  wheelProfile?: unknown
  heroMesh?: { url?: string }
  heroRestBox?: RestBox
}
/** A wheel in coarse cells of the body. */
export interface CoarseWheel { name: string; x: number; y: number; z: number; radius: number; width: number; minY: number }
export type CoreGateLimits = Readonly<Record<keyof typeof CORE_GATE_LIMITS, number>>

export interface GateRow { pass: boolean; why: string; /** False for a row that is only reported. */ blocking?: boolean }
export interface SkinRow extends GateRow { fineLookCount: number; lookCount: number; hasDetailAtlas: boolean; hasMechanicalBitset: boolean }
export interface ComponentRow extends GateRow {
  solidCells?: number
  components?: number
  largestComponent?: number
  extraComponents?: number[]
  /** `gateHeroCar` reads and writes this where a car has no mesh. `countSixConnected` never sets it: it says `solidCells`. */
  filled?: number
}
export interface WheelReading { name: string; centre: number[]; radius: number; coreIntrusionShare: number; meshIntrudeShare: number; archClearance: number | null }
export interface WheelsRow extends GateRow { groundSpread?: number; wheels?: WheelReading[] }
export interface AgreementRow extends GateRow {
  meshSamples?: number
  coreSurfaceCells?: number
  maxBoundsDiff?: number
  meshToCoreP95?: number
  meshToCoreMax?: number
  coreToMeshP95?: number
  coreToMeshMax?: number
  /** Lowest and highest corner. */
  meshBounds?: number[][]
  coreBounds?: number[][]
}
export interface CoreGateResult {
  pass: boolean
  limits: CoreGateLimits
  rows: { no_fine_skin: SkinRow; single_component: ComponentRow; wheels_in_arches: WheelsRow; mesh_agreement: AgreementRow }
  why: string
}
/** A baked car: in memory, or on disk by `bakeDir` and `id`. */
export interface HeroGateOptions { bakeDir?: string | null; id?: string; record?: GateRecord | null; hmsBytes?: Bytes | ArrayBuffer | null; limits?: CoreGateLimits }
/** An assembled car, each part in memory or by its path: the record, and a pack or a GLB with its manifest. */
export interface AssembledGateOptions {
  recordPath?: string | null
  record?: GateRecord | null
  glbPath?: string | null
  glbBytes?: Uint8Array | null
  manifestPath?: string | null
  manifest?: CarManifest | null
  packPath?: string | null
  packBytes?: Bytes | null
  limits?: CoreGateLimits
}

/**
 * Stated tolerances for the 10 cm coarse-core gate (units: 10 cm coarse cells unless noted).
 * - `meshToCoreP95` / `coreToMeshP95`: 1.0 coarse cell (10 cm) — a 10 cm voxel grid's half-diagonal is 0.866 cells.
 * - `meshToCoreMax` / `coreToMeshMax`: 2.2 coarse cells (22 cm) — allows thin wing mirrors / narrow spoilers while catching any misaligned core or offset drift.
 * - `boundsMaxDiff`: 1.5 coarse cells (15 cm) per AABB face between exterior mesh and coarse core.
 * - `groundSpreadMax`: 0.15 coarse cells (1.5 cm) across all 4 tyre bottoms.
 * - `axleRadiusSpreadMax`: 0.15 coarse cells (1.5 cm) between left and right tyres on the same axle.
 * - `maxCoreTyreIntrusionShare`: 0.20 — at most 20% of a wheel's inner tyre cylinder sample points may touch solid core cells
 *   (allows slight inner wheelhouse rounding at 10 cm grid scale while failing solid baked-in tyres).
 * - `maxMeshTyreIntrusionShare`: 0.08 — at most 8% of exterior arch vertices in the outboard wheel slab may intrude inside `0.85 * R`.
 */
export const CORE_GATE_LIMITS = Object.freeze({
  meshToCoreP95: 1.0,
  meshToCoreMax: 2.2,
  coreToMeshP95: 1.0,
  coreToMeshMax: 2.2,
  boundsMaxDiff: 1.5,
  groundSpreadMax: 0.15,
  axleRadiusSpreadMax: 0.15,
  maxCoreTyreIntrusionShare: 0.20,
  maxMeshTyreIntrusionShare: 0.08,
  minArchClearance: -0.25,
  maxArchClearance: 1.5,
})

/** Checks that a mesh car record ships ZERO 2.5 cm fine voxel skin, fine detail atlas, or 2.5 cm mechanical bitset. */
export function checkNoFineSkin(record: Partial<GateRecord>): SkinRow {
  const faults: string[] = []
  const fineLooks = (record.looks ?? []).filter((l) => l && Number(l.per) > 1)
  if (fineLooks.length > 0) {
    faults.push(`record carries ${fineLooks.length} fine look(s) (per=${fineLooks.map((l) => l!.per).join(',')})`)
  }
  const anyLooks = (record.looks ?? []).length
  if (anyLooks > 0) {
    faults.push(`record carries ${anyLooks} redundant look(s); mesh cars must emit looks: []`)
  }
  const fineArr = (record.fine ?? []).filter((l) => l && Number(l.per) > 1)
  if (fineArr.length > 0) {
    faults.push(`record carries ${fineArr.length} fine[] entry(ies) (per=${fineArr.map((l) => l!.per).join(',')})`)
  }
  if (record.detail?.png) {
    faults.push(`record ships legacy voxel detail atlas (${record.detail.png.length} b64 chars)`)
  }
  if (record.mechanical) {
    faults.push('record ships legacy 2.5 cm mechanical bitset')
  }
  if ((record.variants ?? []).some((v) => Array.isArray(v?.looks) && v.looks.length > 0)) {
    faults.push('record variants carry fine look palettes')
  }
  return {
    pass: faults.length === 0,
    fineLookCount: fineLooks.length,
    lookCount: anyLooks,
    hasDetailAtlas: Boolean(record.detail?.png),
    hasMechanicalBitset: Boolean(record.mechanical),
    why: faults.length ? faults.join('; ') : 'no 2.5 cm fine voxel skin, detail atlas, or fine mechanical bitset present',
  }
}

/** Counts 6-connected solid components of a 10 cm coarse voxel grid `[cw, ch, cd]`. */
export function countSixConnected(kinds: Kinds, [cw, ch, cd]: number[]): ComponentRow {
  const n = cw * ch * cd
  const seen = new Uint8Array(n)
  const queue = new Int32Array(n)
  const strideY = cw * cd
  let solid = 0
  const sizes: number[] = []
  for (let i = 0; i < n; i++) {
    if (!kinds[i]) continue
    solid++
    if (seen[i]) continue
    let head = 0, tail = 0
    seen[i] = 1
    queue[tail++] = i
    while (head < tail) {
      const cur = queue[head++]
      const cy = Math.floor(cur / strideY)
      const rem = cur - cy * strideY
      const cz = Math.floor(rem / cw)
      const cx = rem - cz * cw
      if (cx > 0 && kinds[cur - 1] && !seen[cur - 1]) { seen[cur - 1] = 1; queue[tail++] = cur - 1 }
      if (cx + 1 < cw && kinds[cur + 1] && !seen[cur + 1]) { seen[cur + 1] = 1; queue[tail++] = cur + 1 }
      if (cz > 0 && kinds[cur - cw] && !seen[cur - cw]) { seen[cur - cw] = 1; queue[tail++] = cur - cw }
      if (cz + 1 < cd && kinds[cur + cw] && !seen[cur + cw]) { seen[cur + cw] = 1; queue[tail++] = cur + cw }
      if (cy > 0 && kinds[cur - strideY] && !seen[cur - strideY]) { seen[cur - strideY] = 1; queue[tail++] = cur - strideY }
      if (cy + 1 < ch && kinds[cur + strideY] && !seen[cur + strideY]) { seen[cur + strideY] = 1; queue[tail++] = cur + strideY }
    }
    sizes.push(tail)
  }
  sizes.sort((a, b) => b - a)
  return {
    pass: solid > 0 && sizes.length === 1,
    solidCells: solid,
    components: sizes.length,
    largestComponent: sizes[0] ?? 0,
    extraComponents: sizes.slice(1),
    why: solid === 0
      ? 'coarse core has zero solid cells'
      : sizes.length === 1
        ? `coarse core is one 6-connected component (${solid} cells)`
        : `coarse core splits into ${sizes.length} 6-connected components (largest ${sizes[0]}, extras: ${sizes.slice(1, 6).join(', ')})`,
  }
}

/**
 * Extracts coarse-frame exterior surface positions (`Float32Array` of `[x, y, z]` in 10 cm coarse cells)
 * and triangle indices from an HMS1 exterior mesh (skipping double-sided liners/rims and interior bay/cockpit parts).
 */
export function exteriorPointsFromHms(hms: HmsMesh, restBox?: RestBox | null) {
  const per = restBox?.per ?? 4
  const low = restBox?.low ?? [0, 0, 0]
  const inv = 1 / per
  const pts: number[] = []
  const tris = hms.indices.length / 3
  for (let t = 0; t < tris; t++) {
    const part = hms.triPart[t]
    const layer = hms.triLayer[t]
    if (layer === HERO_LAYER_BYTE.CABIN_SHELL) continue
    if (part === HERO_PART_ID.ENGINE_BAY || part === HERO_PART_ID.COCKPIT || part >= MODULAR_PART_START) continue
    const i0 = hms.indices[t * 3], i1 = hms.indices[t * 3 + 1], i2 = hms.indices[t * 3 + 2]
    if ((hms.flags[i0] & HERO_FLAG_DOUBLE_SIDED) !== 0) continue
    const x = ((hms.positions[i0 * 3] + hms.positions[i1 * 3] + hms.positions[i2 * 3]) / 3) * inv + low[0]
    const y = ((hms.positions[i0 * 3 + 1] + hms.positions[i1 * 3 + 1] + hms.positions[i2 * 3 + 1]) / 3) * inv + low[1]
    const z = ((hms.positions[i0 * 3 + 2] + hms.positions[i1 * 3 + 2] + hms.positions[i2 * 3 + 2]) / 3) * inv + low[2]
    pts.push(x, y, z)
  }
  return Float32Array.from(pts)
}

// A phone level can represent an entire flat panel with two faces. Their
// centroids alone leave the core with no nearby surface at the panel edges.
// Sample the same triangle in 25 mm pack coordinates until each piece fits
// within one 100 mm cell. Bisect the longest edge to handle thin slivers.
function samplePanel(pts: number[], a: ArrayLike<number>, b: ArrayLike<number>, c: ArrayLike<number>, cw: number, cd: number) {
  if (pts.length >= 3 * 1_000_000) throw new Error('exterior surface exceeds the core gate sample budget')
  const ab = edgeLength2(a, b), bc = edgeLength2(b, c), ca = edgeLength2(c, a)
  const longest = Math.max(ab, bc, ca)
  if (longest > 4 * 4) {
    if (!Number.isFinite(longest)) throw new Error('invalid exterior triangle in core gate')
    if (bc === longest) [a, b, c] = [b, c, a]
    else if (ca === longest) [a, b, c] = [c, a, b]
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]
    samplePanel(pts, a, mid, c, cw, cd)
    samplePanel(pts, mid, b, c, cw, cd)
    return
  }
  pts.push((a[0] + b[0] + c[0]) / 12 + cw / 2, (a[1] + b[1] + c[1]) / 12, (a[2] + b[2] + c[2]) / 12 + cd / 2)
}

function edgeLength2(a: ArrayLike<number>, b: ArrayLike<number>) {
  return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2
}

/**
 * Extracts coarse-frame exterior surface samples from an assembled `car.glb` + `car.json`
 * (`outside` + optional `pane_*` nodes, mapped via `huskModelMatrix`: `packPos / 4 + [cw/2, 0, cd/2]`).
 */
export function exteriorPointsFromAssembled(glbBytes: Uint8Array, manifest: CarManifest, coarseSize: number[]) {
  const parts = readGlbParts(glbBytes)
  const outside = parts.find((p) => p.name === 'outside')
  if (!outside) throw new Error('assembled GLB has no outside node')
  const frame = huskFrame(outside, manifest)
  const [cw, , cd] = coarseSize
  const pts: number[] = []
  for (const p of parts) {
    if (p.name !== 'outside' && !/^pane_[a-z0-9_]+$/.test(p.name)) continue
    const tris = p.indices.length / 3
    for (let t = 0; t < tris; t++) {
      const i0 = p.indices[t * 3], i1 = p.indices[t * 3 + 1], i2 = p.indices[t * 3 + 2]
      const a = frame.point(p.positions[i0 * 3], p.positions[i0 * 3 + 1], p.positions[i0 * 3 + 2])
      const b = frame.point(p.positions[i1 * 3], p.positions[i1 * 3 + 1], p.positions[i1 * 3 + 2])
      const c = frame.point(p.positions[i2 * 3], p.positions[i2 * 3 + 1], p.positions[i2 * 3 + 2])
      samplePanel(pts, a, b, c, cw, cd)
    }
  }
  return Float32Array.from(pts)
}

/** Extracts coarse-frame exterior surface samples from an HSK1 pack's top level (`outside` + `pane_*`). */
export function exteriorPointsFromHuskPack(packBytes: Bytes, coarseSize: number[]) {
  const { levels } = decodeHuskPack(packBytes)
  const top = levels[0]
  if (!top) throw new Error('HSK1 pack has no LOD levels')
  const [cw, , cd] = coarseSize
  const pts: number[] = []
  for (const p of top.parts) {
    if (p.name !== 'outside' && !/^pane_[a-z0-9_]+$/.test(p.name)) continue
    const v = p.vertex, idx = p.index, tris = idx.length / 3
    for (let t = 0; t < tris; t++) {
      const a = idx[t * 3] * PACK_VERTEX_FLOATS
      const b = idx[t * 3 + 1] * PACK_VERTEX_FLOATS
      const c = idx[t * 3 + 2] * PACK_VERTEX_FLOATS
      samplePanel(pts, v.subarray(a, a + 3), v.subarray(b, b + 3), v.subarray(c, c + 3), cw, cd)
    }
  }
  return Float32Array.from(pts)
}

/**
 * Extracts normalized 4-wheel definitions in 10 cm coarse body coordinates:
 * `[{ name, x, y, z, radius, width, minY }]` (front L/R, rear L/R).
 */
export function wheelsInCoarseCoords(record: GateRecord, { manifest = null, huskHeader = null }: { manifest?: CarManifest | null; huskHeader?: Pick<HuskHeader, 'wheels'> | null } = {}): CoarseWheel[] | null {
  const feet = record.motor?.feet
  // Four of anything are taken for wheels: only the bake writes a list there.
  const profile = (record.heroWheels ?? record.wheelProfile) as RecordWheel[] | undefined
  if (Array.isArray(profile) && profile.length === 4 && Array.isArray(feet) && feet.length === 4) {
    const names = ['front_left', 'front_right', 'rear_left', 'rear_right']
    return profile.map((w, i) => ({
      name: names[i],
      x: feet[i].at[0],
      y: w.restHubY,
      z: w.centerLat,
      radius: w.radius,
      width: w.width,
      minY: w.minY,
    }))
  }
  if (huskHeader?.wheels?.length === 4) {
    const [cw, , cd] = record.size
    return huskHeader.wheels.map((w) => ({
      name: w.name,
      x: w.centre[0] / 4 + cw / 2,
      y: w.centre[1] / 4,
      z: w.centre[2] / 4 + cd / 2,
      radius: w.radius / 4,
      width: w.width / 4,
      minY: (w.centre[1] - w.radius) / 4,
    }))
  }
  if (manifest && record.size) {
    // Fallback using manifest arch centres if no motor/profile wheels exist.
    const [cw, , cd] = record.size
    const entries = Object.entries(manifest.wheels?.wheels ?? {})
    if (entries.length === 4) {
      // @ts-expect-error `huskFrame` takes the car's outside first and the manifest second, so this throws whenever it is
      // reached. Kept as it was: the types change nothing that runs (#2877).
      const { sx } = huskFrame(manifest)
      const groundMm = Math.min(...entries.map(([, w]) => w.default_centre_y_mm - w.radius_mm.default))
      return entries.map(([name, w]) => {
        const side = name.endsWith('right') ? 1 : -1
        const lat = w.default_outer_face_outboard_mm - w.width_mm.default / 2
        return {
          name,
          x: sx * w.arch_centre_mm[0] / 100 + cw / 2,
          y: (w.default_centre_y_mm - groundMm) / 100,
          z: side * lat / 100 + cd / 2,
          radius: w.radius_mm.default / 100,
          width: w.width_mm.default / 100,
          minY: (w.default_centre_y_mm - w.radius_mm.default - groundMm) / 100,
        }
      })
    }
  }
  return null
}

/** Checks wheel placement against ground plane, coarse core clearance, and exterior mesh arch lips. */
export function checkWheelsInArches(wheels: CoarseWheel[] | null | undefined, kinds: Kinds, [cw, ch, cd]: number[], meshPts: Floats, limits: CoreGateLimits = CORE_GATE_LIMITS): WheelsRow {
  if (!Array.isArray(wheels) || wheels.length !== 4) {
    return { pass: false, wheels: [], why: `expected 4 wheels, got ${wheels?.length ?? 0}` }
  }
  const faults: string[] = []
  const mins = wheels.map((w) => w.minY)
  const groundSpread = Math.max(...mins) - Math.min(...mins)
  if (groundSpread > limits.groundSpreadMax) {
    faults.push(`tyre bottoms spread ${groundSpread.toFixed(3)} coarse cells (limit ${limits.groundSpreadMax})`)
  }
  const front = wheels.filter((w) => w.name.startsWith('front'))
  const rear = wheels.filter((w) => w.name.startsWith('rear'))
  if (front.length !== 2 || rear.length !== 2) {
    faults.push('missing front or rear axle pair')
  } else {
    const fx = (front[0].x + front[1].x) / 2
    const rx = (rear[0].x + rear[1].x) / 2
    if (!(fx > rx)) faults.push(`front axle x=${fx.toFixed(2)} is not ahead of rear x=${rx.toFixed(2)}`)
    const fSpread = Math.abs(front[0].radius - front[1].radius)
    const rSpread = Math.abs(rear[0].radius - rear[1].radius)
    if (fSpread > limits.axleRadiusSpreadMax) faults.push(`front L/R radius spread ${fSpread.toFixed(3)} > ${limits.axleRadiusSpreadMax}`)
    if (rSpread > limits.axleRadiusSpreadMax) faults.push(`rear L/R radius spread ${rSpread.toFixed(3)} > ${limits.axleRadiusSpreadMax}`)
  }

  const perWheel: WheelReading[] = []
  const midZ = cd * 0.5
  const nMesh = meshPts.length / 3

  for (const w of wheels) {
    const side = w.z >= midZ ? 1 : -1
    // 1. Coarse-core clearance inside the wheel's inner tyre cylinder (`0.72 * R`, outer 75% of tyre width).
    // A baked-in solid wheel fills ~100% of this cylinder; an empty wheel arch keeps it clear.
    let coreSamples = 0, coreHits = 0
    const zOuter = w.z + side * w.width * 0.45
    const zInner = w.z - side * w.width * 0.25
    const zLo = Math.min(zInner, zOuter), zHi = Math.max(zInner, zOuter)
    const rProbe = w.radius * 0.72
    for (let ix = -2; ix <= 2; ix++) {
      for (let iy = -2; iy <= 2; iy++) {
        const dx = (ix / 2) * rProbe, dy = (iy / 2) * rProbe
        if (dx * dx + dy * dy > rProbe * rProbe) continue
        const cx = Math.floor(w.x + dx), cy = Math.floor(w.y + dy)
        if (cx < 0 || cx >= cw || cy < 0 || cy >= ch) continue
        for (let iz = 0; iz <= 2; iz++) {
          const pz = zLo + (iz / 2) * (zHi - zLo)
          const cz = Math.floor(pz)
          if (cz < 0 || cz >= cd) continue
          coreSamples++
          if (kinds[(cy * cd + cz) * cw + cx]) coreHits++
        }
      }
    }
    const coreIntrusion = coreSamples > 0 ? coreHits / coreSamples : 0

    // 2. Mesh arch check in the outboard lip slab around the wheel (`|z - outerFace| <= lipSlab`).
    const outerFaceZ = w.z + side * (w.width * 0.5)
    const lipSlab = Math.min(1.0, Math.max(0.55, w.width * 0.35))
    let slabPts = 0, meshIntrude = 0, minRadialClear = Infinity
    for (let i = 0; i < nMesh; i++) {
      const px = meshPts[i * 3], py = meshPts[i * 3 + 1], pz = meshPts[i * 3 + 2]
      if (Math.abs(pz - outerFaceZ) > lipSlab) continue
      const dx = px - w.x, dy = py - w.y
      const r = Math.hypot(dx, dy)
      if (r <= w.radius * 1.45 && py >= w.y - w.radius * 0.5) {
        slabPts++
        if (r < w.radius * 0.85 && Math.abs(pz - w.z) < w.width * 0.48) meshIntrude++
      }
      // Upper arch lip arc directly over the hub (`|dx| <= 0.45 * R`, `dy > 0.5 * R`):
      // measure radial clearance `r - R` so circular arch sag at `|dx| = 0.45 R` is not misread as tyre intrusion.
      if (Math.abs(dx) <= w.radius * 0.45 && dy > w.radius * 0.5 && dy < w.radius * 2.5) {
        const clr = r - w.radius
        if (clr < minRadialClear) minRadialClear = clr
      }
    }
    const meshIntrudeShare = slabPts > 0 ? meshIntrude / slabPts : 0
    const archClearance = Number.isFinite(minRadialClear) ? minRadialClear : null

    if (coreIntrusion > limits.maxCoreTyreIntrusionShare) {
      faults.push(`${w.name}: coarse core fills ${(coreIntrusion * 100).toFixed(1)}% of tyre cylinder (limit ${(limits.maxCoreTyreIntrusionShare * 100).toFixed(0)}%)`)
    }
    if (meshIntrudeShare > limits.maxMeshTyreIntrusionShare) {
      faults.push(`${w.name}: ${(meshIntrudeShare * 100).toFixed(1)}% of arch mesh intrudes inside tyre (limit ${(limits.maxMeshTyreIntrusionShare * 100).toFixed(0)}%)`)
    }
    if (archClearance === null) {
      faults.push(`${w.name}: no mesh arch lip found above wheel`)
    } else if (archClearance < limits.minArchClearance || archClearance > limits.maxArchClearance) {
      faults.push(`${w.name}: arch lip clearance ${archClearance.toFixed(2)} cells outside [${limits.minArchClearance}, ${limits.maxArchClearance}]`)
    }
    perWheel.push({
      name: w.name,
      centre: [+w.x.toFixed(2), +w.y.toFixed(2), +w.z.toFixed(2)],
      radius: +w.radius.toFixed(2),
      coreIntrusionShare: +coreIntrusion.toFixed(3),
      meshIntrudeShare: +meshIntrudeShare.toFixed(3),
      archClearance: archClearance !== null ? +archClearance.toFixed(3) : null,
    })
  }

  return {
    pass: faults.length === 0,
    groundSpread: +groundSpread.toFixed(3),
    wheels: perWheel,
    why: faults.length ? faults.join('; ') : 'all 4 wheels sit in their arches on one ground plane with clear coarse arches',
  }
}

/** Percentile of a sorted non-empty numeric array. */
const pct = (sorted: Float32Array<ArrayBuffer>, p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] : Infinity

/**
 * Bidirectional agreement between the exterior mesh (`meshPts` in 10 cm coarse coordinates) and the
 * 10 cm coarse core `kinds` (`[cw, ch, cd]`). Uses exact local-ring search over coarse cells and a
 * spatial hash over mesh points (runs in < 10 ms per car in JS).
 */
export function checkMeshAgreement(meshPts: Floats, kinds: Kinds, [cw, ch, cd]: number[], limits: CoreGateLimits = CORE_GATE_LIMITS): AgreementRow {
  const nMesh = meshPts.length / 3
  if (nMesh === 0) return { pass: false, why: 'mesh has zero exterior triangles' }

  // 1. Flood outside air on a 1-cell-padded grid so hollow interior cabin cavities are NOT miscounted as
  // exterior surface cells, then collect coarse bounds & exterior surface cells.
  const strideY = cw * cd
  const pw = cw + 2, ph = ch + 2, pd = cd + 2
  const pStrideY = pw * pd
  const outAir = new Uint8Array(pw * ph * pd)
  const q = new Int32Array(pw * ph * pd)
  let qHead = 0, qTail = 0
  outAir[0] = 1
  q[qTail++] = 0
  while (qHead < qTail) {
    const cur = q[qHead++]
    const py = Math.floor(cur / pStrideY)
    const rem = cur - py * pStrideY
    const pz = Math.floor(rem / pw)
    const px = rem - pz * pw
    const tryNb = (nx: number, ny: number, nz: number) => {
      if (nx < 0 || nx >= pw || ny < 0 || ny >= ph || nz < 0 || nz >= pd) return
      const nIdx = ny * pStrideY + nz * pw + nx
      if (outAir[nIdx]) return
      const gx = nx - 1, gy = ny - 1, gz = nz - 1
      if (gx >= 0 && gx < cw && gy >= 0 && gy < ch && gz >= 0 && gz < cd && kinds[gy * strideY + gz * cw + gx]) return
      outAir[nIdx] = 1
      q[qTail++] = nIdx
    }
    tryNb(px - 1, py, pz); tryNb(px + 1, py, pz)
    tryNb(px, py - 1, pz); tryNb(px, py + 1, pz)
    tryNb(px, py, pz - 1); tryNb(px, py, pz + 1)
  }
  const isOutAir = (x: number, y: number, z: number) => outAir[(y + 1) * pStrideY + (z + 1) * pw + (x + 1)] === 1

  const coreLo = [Infinity, Infinity, Infinity], coreHi = [-Infinity, -Infinity, -Infinity]
  const surfaceCells: number[] = []
  for (let y = 0; y < ch; y++) {
    for (let z = 0; z < cd; z++) {
      for (let x = 0; x < cw; x++) {
        if (!kinds[(y * cd + z) * cw + x]) continue
        if (x < coreLo[0]) coreLo[0] = x
        if (x + 1 > coreHi[0]) coreHi[0] = x + 1
        if (y < coreLo[1]) coreLo[1] = y
        if (y + 1 > coreHi[1]) coreHi[1] = y + 1
        if (z < coreLo[2]) coreLo[2] = z
        if (z + 1 > coreHi[2]) coreHi[2] = z + 1
        const exposed = isOutAir(x - 1, y, z) || isOutAir(x + 1, y, z)
          || isOutAir(x, y - 1, z) || isOutAir(x, y + 1, z)
          || isOutAir(x, y, z - 1) || isOutAir(x, y, z + 1)
        if (exposed) surfaceCells.push(x, y, z)
      }
    }
  }
  if (!surfaceCells.length) return { pass: false, why: 'coarse core has zero solid cells' }

  // 2. Mesh bounds & spatial hash (1 coarse cell buckets) for Core -> Mesh queries.
  const meshLo = [Infinity, Infinity, Infinity], meshHi = [-Infinity, -Infinity, -Infinity]
  const buckets = new Map<string, number[]>()
  const bKey = (x: number, y: number, z: number) => `${x},${y},${z}`
  for (let i = 0; i < nMesh; i++) {
    const px = meshPts[i * 3], py = meshPts[i * 3 + 1], pz = meshPts[i * 3 + 2]
    if (px < meshLo[0]) meshLo[0] = px
    if (px > meshHi[0]) meshHi[0] = px
    if (py < meshLo[1]) meshLo[1] = py
    if (py > meshHi[1]) meshHi[1] = py
    if (pz < meshLo[2]) meshLo[2] = pz
    if (pz > meshHi[2]) meshHi[2] = pz
    const k = bKey(Math.floor(px), Math.floor(py), Math.floor(pz))
    let arr = buckets.get(k)
    if (!arr) { arr = []; buckets.set(k, arr) }
    arr.push(i)
  }

  const boundsDiffs = [
    Math.abs(meshLo[0] - coreLo[0]), Math.abs(meshHi[0] - coreHi[0]),
    Math.abs(meshLo[1] - coreLo[1]), Math.abs(meshHi[1] - coreHi[1]),
    Math.abs(meshLo[2] - coreLo[2]), Math.abs(meshHi[2] - coreHi[2]),
  ]
  const maxBoundsDiff = Math.max(...boundsDiffs)

  // 3. Mesh -> Core distance (Euclidean distance in coarse cells from each exterior mesh centroid to nearest solid cell AABB).
  const m2c = new Float32Array(nMesh)
  for (let i = 0; i < nMesh; i++) {
    const px = meshPts[i * 3], py = meshPts[i * 3 + 1], pz = meshPts[i * 3 + 2]
    const inBounds = px >= 0 && px < cw && py >= 0 && py < ch && pz >= 0 && pz < cd
    const cx = Math.max(0, Math.min(cw - 1, Math.floor(px)))
    const cy = Math.max(0, Math.min(ch - 1, Math.floor(py)))
    const cz = Math.max(0, Math.min(cd - 1, Math.floor(pz)))
    // Solid shell cell OR shut interior cavity enclosed by the coarse hull (`!isOutAir`) is covered by the core;
    // any hole in the shell floods `outAir` inside and is caught here.
    if (inBounds && !isOutAir(cx, cy, cz)) {
      m2c[i] = 0
      continue
    }
    let bestD2 = Infinity
    for (let r = 0; r <= 6; r++) {
      const x0 = Math.max(0, cx - r), x1 = Math.min(cw - 1, cx + r)
      const y0 = Math.max(0, cy - r), y1 = Math.min(ch - 1, cy + r)
      const z0 = Math.max(0, cz - r), z1 = Math.min(cd - 1, cz + r)
      for (let y = y0; y <= y1; y++) {
        for (let z = z0; z <= z1; z++) {
          const row = y * strideY + z * cw
          for (let x = x0; x <= x1; x++) {
            if (r > 0 && Math.max(Math.abs(x - cx), Math.abs(y - cy), Math.abs(z - cz)) !== r) continue
            if (!kinds[row + x]) continue
            // Distance from point `p` to the solid voxel AABB `[x..x+1, y..y+1, z..z+1]`.
            const dx = px < x ? x - px : px > x + 1 ? px - (x + 1) : 0
            const dy = py < y ? y - py : py > y + 1 ? py - (y + 1) : 0
            const dz = pz < z ? z - pz : pz > z + 1 ? pz - (z + 1) : 0
            const d2 = dx * dx + dy * dy + dz * dz
            if (d2 < bestD2) bestD2 = d2
          }
        }
      }
      if (inBounds && bestD2 <= (r - 1) * (r - 1)) break
      if (!inBounds && bestD2 < Infinity && r >= 1) break
    }
    m2c[i] = Math.sqrt(bestD2)
  }
  m2c.sort()

  // 4. Core -> Mesh distance (from each exposed coarse surface cell center to nearest exterior mesh sample).
  const nSurf = surfaceCells.length / 3
  const c2m = new Float32Array(nSurf)
  for (let i = 0; i < nSurf; i++) {
    const cx = surfaceCells[i * 3], cy = surfaceCells[i * 3 + 1], cz = surfaceCells[i * 3 + 2]
    const px = cx + 0.5, py = cy + 0.5, pz = cz + 0.5
    let bestD2 = Infinity
    for (let r = 0; r <= 6; r++) {
      for (let y = cy - r; y <= cy + r; y++) {
        for (let z = cz - r; z <= cz + r; z++) {
          for (let x = cx - r; x <= cx + r; x++) {
            if (r > 0 && Math.max(Math.abs(x - cx), Math.abs(y - cy), Math.abs(z - cz)) !== r) continue
            const list = buckets.get(bKey(x, y, z))
            if (!list) continue
            for (let k = 0; k < list.length; k++) {
              const mi = list[k] * 3
              const dx = meshPts[mi] - px, dy = meshPts[mi + 1] - py, dz = meshPts[mi + 2] - pz
              const d2 = dx * dx + dy * dy + dz * dz
              if (d2 < bestD2) bestD2 = d2
            }
          }
        }
      }
      // Once ring r exceeds best distance + 1 cell, no outer bucket can beat bestD2.
      if (bestD2 < Infinity && Math.sqrt(bestD2) <= Math.max(0, r - 0.5)) break
    }
    c2m[i] = Math.sqrt(bestD2)
  }
  c2m.sort()

  const meshToCoreP95 = +pct(m2c, 0.95).toFixed(3)
  const meshToCoreMax = +pct(m2c, 1.0).toFixed(3)
  const coreToMeshP95 = +pct(c2m, 0.95).toFixed(3)
  const coreToMeshMax = +pct(c2m, 1.0).toFixed(3)

  const faults: string[] = []
  if (maxBoundsDiff > limits.boundsMaxDiff) faults.push(`bounds differ by ${maxBoundsDiff.toFixed(2)} cells (limit ${limits.boundsMaxDiff})`)
  if (meshToCoreP95 > limits.meshToCoreP95) faults.push(`mesh->core p95 ${meshToCoreP95} > ${limits.meshToCoreP95} cells`)
  if (meshToCoreMax > limits.meshToCoreMax) faults.push(`mesh->core max ${meshToCoreMax} > ${limits.meshToCoreMax} cells`)
  if (coreToMeshP95 > limits.coreToMeshP95) faults.push(`core->mesh p95 ${coreToMeshP95} > ${limits.coreToMeshP95} cells`)
  if (coreToMeshMax > limits.coreToMeshMax) faults.push(`core->mesh max ${coreToMeshMax} > ${limits.coreToMeshMax} cells`)

  return {
    pass: faults.length === 0,
    meshSamples: nMesh,
    coreSurfaceCells: nSurf,
    maxBoundsDiff: +maxBoundsDiff.toFixed(3),
    meshToCoreP95,
    meshToCoreMax,
    coreToMeshP95,
    coreToMeshMax,
    meshBounds: [meshLo.map((v) => +v.toFixed(2)), meshHi.map((v) => +v.toFixed(2))],
    coreBounds: [coreLo, coreHi],
    why: faults.length
      ? faults.join('; ')
      : `core agrees with mesh (p95 m->c ${meshToCoreP95}, c->m ${coreToMeshP95}, bounds ${maxBoundsDiff.toFixed(2)} <= ${limits.boundsMaxDiff} cells)`,
  }
}

/** Runs all four coarse-core gate checks on a decoded car record + exterior mesh points + wheel definitions. */
export function evaluateCoarseCoreGate({ record, meshPts, wheels, limits = CORE_GATE_LIMITS }: { record: GateRecord; meshPts: Floats; wheels: CoarseWheel[] | null; limits?: CoreGateLimits }): CoreGateResult {
  const no_fine_skin = checkNoFineSkin(record)
  if (!Array.isArray(record?.size) || record.size.length !== 3 || !record?.body?.runs) {
    return {
      pass: false,
      limits,
      rows: {
        no_fine_skin,
        single_component: { pass: false, why: 'record missing size or body.runs' },
        wheels_in_arches: { pass: false, why: 'record missing size or body.runs' },
        mesh_agreement: { pass: false, why: 'record missing size or body.runs' },
      },
      why: 'record missing size or body.runs',
    }
  }
  const [cw, ch, cd] = record.size
  const kinds = decodeCoarseRuns(record.body, cw * ch * cd)
  const single_component = countSixConnected(kinds, record.size)
  const wheels_in_arches = checkWheelsInArches(wheels, kinds, record.size, meshPts, limits)
  const mesh_agreement = checkMeshAgreement(meshPts, kinds, record.size, limits)
  const rows = { no_fine_skin, single_component, wheels_in_arches, mesh_agreement }
  // A report-only row (`blocking: false`) prints its verdict but never fails the car.
  const failing = Object.entries<GateRow>(rows).filter(([, r]) => !r.pass && r.blocking !== false).map(([k, r]) => `${k}: ${r.why}`)
  const warnings = Object.entries<GateRow>(rows).filter(([, r]) => !r.pass && r.blocking === false).map(([k, r]) => `${k} (report-only): ${r.why}`)
  const why = failing.length ? failing.join(' | ') : warnings.length ? 'all blocking coarse-core gate rows pass' : 'all coarse-core gate rows pass'
  return {
    pass: failing.length === 0,
    limits,
    rows,
    why: [why, ...warnings].join(' | '),
  }
}

/** Gates a baked hero car (`{ bakeDir, id }` on disk, or `{ record, hmsBytes }` in memory). Never throws on missing/corrupt heroMesh sidecars — returns structured FAIL so gate runners block instead of reporting `unmeasured`. */
export function gateHeroCar(bakeDirOrOpts: string | HeroGateOptions, idArg?: string, limitsArg: CoreGateLimits = CORE_GATE_LIMITS): CoreGateResult {
  const isObj = bakeDirOrOpts && typeof bakeDirOrOpts === 'object'
  const limits = isObj ? (bakeDirOrOpts.limits ?? CORE_GATE_LIMITS) : limitsArg
  let record = isObj ? (bakeDirOrOpts.record ?? null) : null
  let hmsBytes = isObj ? (bakeDirOrOpts.hmsBytes ?? null) : null
  let bakeDir = isObj ? (bakeDirOrOpts.bakeDir ?? null) : bakeDirOrOpts
  const id = isObj ? bakeDirOrOpts.id : idArg

  if (!record) {
    // Without a record in memory there is a folder.
    const recPath = join(bakeDir!, `${id}.json`)
    if (!existsSync(recPath)) throw new Error(`missing car record ${recPath}`)
    record = JSON.parse(readFileSync(recPath, 'utf8')) as GateRecord
  }

  let hms: HmsMesh | null = null
  let sidecarWhy: string | null = null
  if (hmsBytes) {
    try {
      hms = decodeHms(hmsBytes instanceof Uint8Array ? hmsBytes : new Uint8Array(hmsBytes))
    } catch (e) {
      sidecarWhy = `HMS1 decode failed: ${(e as Error)?.message ?? e}`
    }
  } else if (!record.heroMesh?.url) {
    sidecarWhy = `record ${id ?? record.name ?? ''} has no heroMesh sidecar`
  } else {
    const hmsPath = join(bakeDir!, record.heroMesh.url)
    if (!existsSync(hmsPath)) {
      sidecarWhy = `missing HMS1 sidecar ${hmsPath}`
    } else {
      try {
        hmsBytes = new Uint8Array(readFileSync(hmsPath))
        hms = decodeHms(hmsBytes)
      } catch (e) {
        sidecarWhy = `HMS1 decode failed (${hmsPath}): ${(e as Error)?.message ?? e}`
      }
    }
  }

  if (!hms) {
    const noFine = checkNoFineSkin(record)
    let single: ComponentRow = { pass: false, components: 0, filled: 0, why: 'missing or unreadable body' }
    if (record.body && Array.isArray(record.size) && record.size.length === 3) {
      try {
        const expectedLen = record.size[0] * record.size[1] * record.size[2]
        const kinds = decodeCoarseRuns(record.body, expectedLen)
        const cc = countSixConnected(kinds, record.size)
        single = {
          pass: cc.filled! > 0 && cc.components === 1,
          components: cc.components,
          filled: cc.filled,
          why: cc.filled === 0 ? 'coarse core has 0 filled cells' : cc.components === 1 ? `1 6-connected component (${cc.filled} cells)` : `${cc.components} 6-connected components (expected 1)`,
        }
      } catch (e) {
        single = { pass: false, components: 0, filled: 0, why: `body decode failed: ${(e as Error)?.message ?? e}` }
      }
    }
    // Every way here without a mesh has said why.
    const rows = {
      no_fine_skin: noFine,
      single_component: single,
      wheels_in_arches: { pass: false, wheels: [], why: sidecarWhy! },
      mesh_agreement: { pass: false, why: sidecarWhy! },
    }
    const failing = Object.entries<GateRow>(rows).filter(([, r]) => !r.pass).map(([k, r]) => `${k}: ${r.why}`)
    return { pass: false, limits, rows, why: failing.join(' | ') }
  }

  const restBox = record.heroRestBox
    ?? (record.looks?.[0] ? { size: record.looks[0].size, per: record.looks[0].per, low: record.looks[0].low } : null)
    ?? { size: [record.size[0] * 4, record.size[1] * 4, record.size[2] * 4], per: 4, low: [0, 0, 0] }
  const meshPts = exteriorPointsFromHms(hms, restBox)
  const wheels = wheelsInCoarseCoords(record)
  return evaluateCoarseCoreGate({ record, meshPts, wheels, limits })
}

/** Gates an HSK1 car (`car-core.json` + either `car.glb` & `car.json` or `car.bin`). */
export function gateAssembledCar({
  recordPath = null,
  record: recordIn = null,
  glbPath = null,
  glbBytes: glbBytesIn = null,
  manifestPath = null,
  manifest: manifestIn = null,
  packPath = null,
  packBytes: packBytesIn = null,
  limits = CORE_GATE_LIMITS,
}: AssembledGateOptions): CoreGateResult {
  // Whatever is not in memory comes with its path. Factory assembly wrote the files.
  const record: GateRecord = recordIn ?? JSON.parse(readFileSync(recordPath!, 'utf8'))
  let meshPts: Floats | null = null
  let manifest = manifestIn ?? null
  let huskHeader: Pick<HuskHeader, 'wheels'> | null = null
  if (packBytesIn || packPath) {
    const packBytes = packBytesIn ?? new Uint8Array(readFileSync(packPath!))
    huskHeader = decodeHuskPack(packBytes).header
    meshPts = exteriorPointsFromHuskPack(packBytes, record.size)
  } else if ((glbBytesIn || glbPath) && (manifest || manifestPath)) {
    const glbBytes = glbBytesIn ?? readFileSync(glbPath!)
    manifest = manifest ?? JSON.parse(readFileSync(manifestPath!, 'utf8')) as CarManifest
    meshPts = exteriorPointsFromAssembled(glbBytes, manifest, record.size)
  } else {
    throw new Error('gateAssembledCar requires --pack <car.bin> or (--glb <car.glb> and --manifest <car.json>)')
  }
  const wheels = wheelsInCoarseCoords(record, { manifest, huskHeader })
  return evaluateCoarseCoreGate({ record, meshPts, wheels, limits })
}

async function main(argv: string[]) {
  const args = argv.slice(2)
  const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null }
  if (args.includes('--help') || args.length === 0) {
    console.error('usage: node engine/sf/core-gate.ts --bake <dir> --id <id> [--out <file.json>] [--json]')
    console.error('   or: node engine/sf/core-gate.ts --record <car-core.json> (--glb <car.glb> --manifest <car.json> | --pack <car.bin>) [--out <file.json>] [--json]')
    return 64
  }
  const bakeDir = flag('bake'), id = flag('id')
  const recordPath = flag('record'), glbPath = flag('glb'), manifestPath = flag('manifest'), packPath = flag('pack')
  const outPath = flag('out')
  const result = bakeDir && id
    ? gateHeroCar(resolve(bakeDir), id)
    : gateAssembledCar({
        recordPath: resolve(recordPath!), // the usage asks for it, and `resolve` throws without
        glbPath: glbPath ? resolve(glbPath) : null,
        manifestPath: manifestPath ? resolve(manifestPath) : null,
        packPath: packPath ? resolve(packPath) : null,
      })
  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true })
    writeFileSync(resolve(outPath), JSON.stringify(result, null, 1) + '\n')
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    const tag = result.pass ? 'PASS' : 'FAIL'
    console.log(`${tag} coarse-core gate: ${result.why}`)
    for (const [k, r] of Object.entries<GateRow>(result.rows)) {
      console.log(`  ${r.pass ? 'ok  ' : r.blocking === false ? 'warn' : 'FAIL'} ${k}: ${r.why}`)
    }
  }
  return result.pass ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv)
}
