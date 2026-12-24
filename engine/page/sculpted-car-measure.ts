import {
  SCULPTED_BONE,
  SCULPTED_PANE_ID,
  SCULPTED_PART_ID,
  SCULPTED_VERTEX_STRIDE,
  type SculptedCarDecoded,
  type SculptedDecodedBatch,
  type SculptedPartRange,
  type SculptedVlodDecoded,
} from './sculpted-car-decode.ts'
import type { Vec3 } from './sculpted-car-manifest.ts'
import { SCULPTED_GLASS_ZONE, type SculptedGlassZone, type VehicleGlassType } from './vehicle-damage-map.ts'
import { VEHICLE_GLASS_CRACK_SPEC } from './vehicle-damage-wgsl.ts'

/**
 * What the page needs to know of a decoded car besides its bytes for the GPU: its glass panes, the steel in front of them
 * and how long its rear doors are. Each walks every triangle or vertex of the car, so the decode worker does it
 * (`sculpted-car-worker.ts`): on the page's own thread it held a frame up for 8 to 27 ms as each car drove into view (#2590).
 */

const VERTEX_FLOATS = SCULPTED_VERTEX_STRIDE >> 2

export type GlassTypeSource = 'package' | 'pane-role' | 'geometry'

export interface SculptedPaneBoundsMeters {
  readonly paneId: number
  /** Automotive glazing type (`'laminated'` windscreen vs `'tempered'` side/rear). */
  readonly glassType: VehicleGlassType
  /** Provenance of `glassType`: explicit package role, semantic `paneId` role, or forward-axis geometry fallback. */
  readonly glassTypeSource: GlassTypeSource
  readonly minMeters: readonly [number, number, number]
  readonly maxMeters: readonly [number, number, number]
  readonly centerMeters: readonly [number, number, number]
  /** Approximate outward unit normal in authored GLB coordinates (`+x` forward, `+y` up, `+z` right). */
  readonly normalMeters: readonly [number, number, number]
  readonly radiusMeters: number
  readonly triangles: number
  /** The pane's triangles in authored meters, 9 floats each (`a.xyz b.xyz c.xyz`): the bullet hit point is taken on these. */
  readonly trianglesMeters?: Float32Array
}

/** Exact vehicle-agnostic glass pane geometry extracted from a decoded sculpted GLB (`extractSculptedPaneGeometry`). */
export interface SculptedPaneGeometry {
  readonly byPaneId: Readonly<Record<number, SculptedPaneBoundsMeters>>
  /** Measured 4-corner windshield aperture loop `[BL, BR, TR, TL]` in authored GLB meters, or `null` if no windshield pane exists. */
  readonly windshieldCornersMeters: readonly [Vec3, Vec3, Vec3, Vec3] | null
  /** Opaque exterior bodywork triangles in authored meters, 9 floats each: steel a round meets before a pane stops it. */
  readonly bodyTrianglesMeters?: Float32Array
  /** `SCULPTED_PART_ID` per body triangle, so a hidden part (a detached door) no longer shields the glass behind it. */
  readonly bodyTrianglePartIds?: Uint8Array
}

/** Canonical automotive glass type for a semantic `SCULPTED_PANE_ID` (windscreen laminated; side and rear tempered). */
export function glassTypeForPaneId(paneId: number): VehicleGlassType {
  return paneId === SCULPTED_PANE_ID.WINDSHIELD ? 'laminated' : 'tempered'
}

/**
 * Derives pane role, durable zone, and automotive glazing type (`'laminated'` windscreen vs `'tempered'`
 * side/rear) from a local position and outward normal relative to the vehicle's forward axis when a
 * sculpted package carries no authored pane role (#2266).
 */
export function deriveGlassTypeFromGeometry(
  localPosMeters: Vec3,
  localNormal: Vec3,
  forwardAxis: Vec3 = [1, 0, 0],
): { readonly glassType: VehicleGlassType; readonly paneId: number; readonly zone: SculptedGlassZone } {
  const fLen = Math.hypot(forwardAxis[0], forwardAxis[1], forwardAxis[2])
  const fx = fLen > 1e-6 ? forwardAxis[0] / fLen : 1
  const fy = fLen > 1e-6 ? forwardAxis[1] / fLen : 0
  const fz = fLen > 1e-6 ? forwardAxis[2] / fLen : 0
  // Right-handed lateral axis (`right = forward x up`, where up = [0, 1, 0] -> `[-fz, 0, fx]` in +X forward, +Z right).
  const rx = -fz
  const rz = fx
  const rLen = Math.hypot(rx, rz)
  const rightX = rLen > 1e-6 ? rx / rLen : 0
  const rightZ = rLen > 1e-6 ? rz / rLen : 1

  const nLen = Math.hypot(localNormal[0], localNormal[1], localNormal[2])
  const nx = nLen > 1e-6 ? localNormal[0] / nLen : 0
  const ny = nLen > 1e-6 ? localNormal[1] / nLen : 1
  const nz = nLen > 1e-6 ? localNormal[2] / nLen : 0

  const nFwd = nx * fx + ny * fy + nz * fz
  const nLat = nx * rightX + nz * rightZ
  const posFwd = localPosMeters[0] * fx + localPosMeters[1] * fy + localPosMeters[2] * fz
  const posLat = localPosMeters[0] * rightX + localPosMeters[2] * rightZ

  const absNFwd = Math.abs(nFwd)
  const absNLat = Math.abs(nLat)
  if (absNLat > VEHICLE_GLASS_CRACK_SPEC.sideNormalMinZ && absNLat > absNFwd * VEHICLE_GLASS_CRACK_SPEC.sideNormalRatioX) {
    const isLeft = Math.abs(posLat) > 1e-4 ? posLat < 0 : nLat < 0
    const isRearSide = posFwd < -0.45
    const paneId = isLeft
      ? (isRearSide ? SCULPTED_PANE_ID.QUARTER_L : SCULPTED_PANE_ID.DOOR_FL)
      : (isRearSide ? SCULPTED_PANE_ID.QUARTER_R : SCULPTED_PANE_ID.DOOR_FR)
    return {
      glassType: 'tempered',
      paneId,
      zone: isLeft ? SCULPTED_GLASS_ZONE.LEFT : SCULPTED_GLASS_ZONE.RIGHT,
    }
  }
  if (Math.abs(ny) > VEHICLE_GLASS_CRACK_SPEC.sunroofMinAbsNy && posFwd > -0.6 && posFwd < 0.35) {
    return {
      glassType: 'tempered',
      paneId: SCULPTED_PANE_ID.SUNROOF,
      zone: SCULPTED_GLASS_ZONE.FRONT,
    }
  }
  const isWindshield = nFwd > 0.15 || (absNFwd <= 0.15 && posFwd >= -0.1)
  if (isWindshield) {
    return {
      glassType: 'laminated',
      paneId: SCULPTED_PANE_ID.WINDSHIELD,
      zone: SCULPTED_GLASS_ZONE.FRONT,
    }
  }
  return {
    glassType: 'tempered',
    paneId: SCULPTED_PANE_ID.BACKLIGHT,
    zone: SCULPTED_GLASS_ZONE.REAR,
  }
}

// ── Inferred Pane Tagging For Packages Without Authored Pane Roles (#2266) ───

/** Parts whose unlabelled transmissive triangles may be window glass (lamp lenses, mirrors and cabin glass are not). */
const TAGGABLE_GLASS_PART_IDS: ReadonlySet<number> = new Set([
  SCULPTED_PART_ID.BODY,
  SCULPTED_PART_ID.TAILGATE,
  SCULPTED_PART_ID.DOOR_FL,
  SCULPTED_PART_ID.DOOR_FR,
  SCULPTED_PART_ID.DOOR_RL,
  SCULPTED_PART_ID.DOOR_RR,
  SCULPTED_PART_ID.GLASS_FIXED,
])

/** A decoded package after `tagInferredGlassPanes`: bit `paneId` set for panes classified from geometry. */
export type SculptedDecodedWithInferredPanes = Pick<SculptedCarDecoded, 'geo' | 'indices' | 'batches'> & {
  inferredPaneMask?: number
}

/**
 * Splits every unlabelled (`paneId === 0`) window-glass draw range into contiguous runs tagged with the pane
 * each triangle belongs to (position and outward normal against the car's `+X` forward axis), reordering
 * indices only inside that range. Labelled ranges are left as they are, so mixed packages keep their
 * authored panes and still get the rest tagged. Must run before the index buffer is uploaded; idempotent.
 * Returns the bitmask of inferred pane IDs, also stored as `decoded.inferredPaneMask`.
 */
export function tagInferredGlassPanes(decoded: SculptedDecodedWithInferredPanes): number {
  let inferred = decoded.inferredPaneMask ?? 0
  const f32 = new Float32Array(decoded.geo)
  const i16 = new Int16Array(decoded.geo)
  const indices = decoded.indices
  const halfStride = SCULPTED_VERTEX_STRIDE >> 1
  for (let bi = 0; bi < decoded.batches.length; bi++) {
    const batch = decoded.batches[bi]
    if (!batch.glass || batch.cabin) continue
    let changed = false
    const out: SculptedPartRange[] = []
    for (let ri = 0; ri < batch.partRanges.length; ri++) {
      const r = batch.partRanges[ri]
      const end = Math.min(indices.length, r.first + r.count)
      if (r.paneId > 0 || end - r.first < 3 || !TAGGABLE_GLASS_PART_IDS.has(r.partId)) {
        out.push(r)
        continue
      }
      const buckets = new Map<number, number[]>()
      const triEnd = r.first + Math.floor((end - r.first) / 3) * 3
      for (let ii = r.first; ii < triEnd; ii += 3) {
        const i0 = indices[ii], i1 = indices[ii + 1], i2 = indices[ii + 2]
        const b0 = i0 * VERTEX_FLOATS, b1 = i1 * VERTEX_FLOATS, b2 = i2 * VERTEX_FLOATS
        const cx = (f32[b0] + f32[b1] + f32[b2]) / 3
        const cy = (f32[b0 + 1] + f32[b1 + 1] + f32[b2 + 1]) / 3
        const cz = (f32[b0 + 2] + f32[b1 + 2] + f32[b2 + 2]) / 3
        let paneId = SCULPTED_PANE_ID.NONE as number
        if (Number.isFinite(cx + cy + cz)) {
          const n0 = i0 * halfStride + 6, n1 = i1 * halfStride + 6, n2 = i2 * halfStride + 6
          let nx = (i16[n0] + i16[n1] + i16[n2]) / (3 * 32767)
          let ny = (i16[n0 + 1] + i16[n1 + 1] + i16[n2 + 1]) / (3 * 32767)
          let nz = (i16[n0 + 2] + i16[n1 + 2] + i16[n2 + 2]) / (3 * 32767)
          // Orient double-sided inner-shell normals outward relative to cabin interior center [0, 0.9, 0].
          if (nx * cx + ny * (cy - 0.9) + nz * cz < 0) {
            nx = -nx; ny = -ny; nz = -nz
          }
          paneId = deriveGlassTypeFromGeometry([cx, cy, cz], [nx, ny, nz]).paneId
        }
        let list = buckets.get(paneId)
        if (!list) buckets.set(paneId, (list = []))
        list.push(ii)
      }
      const tmp = indices.slice(r.first, triEnd)
      let w = r.first
      for (const [paneId, tris] of buckets) {
        const start = w
        for (let t = 0; t < tris.length; t++) {
          const src = tris[t] - r.first
          indices[w++] = tmp[src]
          indices[w++] = tmp[src + 1]
          indices[w++] = tmp[src + 2]
        }
        out.push({ partId: r.partId, paneId, first: start, count: w - start })
        if (paneId > 0) inferred |= 1 << paneId
      }
      if (triEnd < end) out.push({ partId: r.partId, paneId: SCULPTED_PANE_ID.NONE, first: triEnd, count: end - triEnd })
      changed = true
    }
    if (changed) (batch as { partRanges: readonly SculptedPartRange[] }).partRanges = out
  }
  decoded.inferredPaneMask = inferred >>> 0
  return decoded.inferredPaneMask
}

// ── Decoded GLB Glass Pane Geometry Extraction (Vehicle-Agnostic) ────────────

/**
 * Extracts exact vehicle-agnostic glass pane bounds, centroids, and the 4-corner windshield aperture
 * loop (`[BL, BR, TR, TL]` in authored GLB meters) directly from decoded `paneId` vertices.
 * Prefers transmissive glass batches (`batch.glass === true`) and falls back to opaque batches carrying
 * `paneId > 0` for coarse LOD tiers. Zero hardcoded vehicle dimensions.
 */
export function extractSculptedPaneGeometry(
  decoded: SculptedDecodedWithInferredPanes,
): SculptedPaneGeometry {
  const inferredPaneMask = tagInferredGlassPanes(decoded)
  const f32 = new Float32Array(decoded.geo)
  const i16 = new Int16Array(decoded.geo)
  const indices = decoded.indices
  const hasGlassBatches = decoded.batches.some(
    (b) => b.glass && b.partRanges.some((r) => r.paneId > 0 && r.count > 0),
  )
  const hasAnyGlassBatch = decoded.batches.some((b) => b.glass && b.count > 0)

  interface PaneAcc {
    minX: number; minY: number; minZ: number
    maxX: number; maxY: number; maxZ: number
    normX: number; normY: number; normZ: number
    triangles: number
    tris: number[]
    glassType: VehicleGlassType
    glassTypeSource: GlassTypeSource
  }
  const accs = new Map<number, PaneAcc>()
  // A car's shell is 70,000 to 160,000 triangles, and this runs in one task on the page: counted first and written in
  // place. Pushed number by number into a list it held frames up for 40 to 80 ms as each new model drove into view (#2451).
  const isBody = (batch: SculptedDecodedBatch, r: SculptedPartRange) => !batch.glass && !batch.cabin && r.count > 0 && r.paneId <= 0
  const wholeTris = (r: SculptedPartRange) => Math.max(0, Math.floor((Math.min(indices.length, r.first + r.count) - r.first) / 3))
  let bodyCount = 0
  for (const batch of decoded.batches) for (const r of batch.partRanges) if (isBody(batch, r)) bodyCount += wholeTris(r)
  const bodyTris = new Float32Array(bodyCount * 9), bodyParts = new Uint8Array(bodyCount)
  let bodyAt = 0
  const wsRanges: { first: number; count: number }[] = []
  const getOrCreateAcc = (paneId: number, glassType: VehicleGlassType, glassTypeSource: GlassTypeSource): PaneAcc => {
    let acc = accs.get(paneId)
    if (!acc) {
      acc = {
        minX: Infinity, minY: Infinity, minZ: Infinity,
        maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity,
        normX: 0, normY: 0, normZ: 0,
        triangles: 0,
        tris: [],
        glassType,
        glassTypeSource,
      }
      accs.set(paneId, acc)
    }
    return acc
  }
  const addVert = (acc: PaneAcc, vi: number) => {
    const base = vi * VERTEX_FLOATS
    const x = f32[base], y = f32[base + 1], z = f32[base + 2]
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return
    if (x < acc.minX) acc.minX = x
    if (x > acc.maxX) acc.maxX = x
    if (y < acc.minY) acc.minY = y
    if (y > acc.maxY) acc.maxY = y
    if (z < acc.minZ) acc.minZ = z
    if (z > acc.maxZ) acc.maxZ = z
    const nBase = vi * (SCULPTED_VERTEX_STRIDE >> 1) + 6
    const nx = i16[nBase] / 32767
    const ny = i16[nBase + 1] / 32767
    const nz = i16[nBase + 2] / 32767
    if (Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz)) {
      acc.normX += nx
      acc.normY += ny
      acc.normZ += nz
    }
  }

  for (let bi = 0; bi < decoded.batches.length; bi++) {
    const batch = decoded.batches[bi]
    // Exterior steel, lamps and trim: a round hitting these first never reaches the glass behind them.
    // Ceramic frit (`paneId > 0` in an opaque batch) lies on the glass itself and is left out.
    for (let ri = 0; ri < batch.partRanges.length; ri++) {
      const r = batch.partRanges[ri]
      if (!isBody(batch, r)) continue
      const tris = wholeTris(r)
      bodyParts.fill(r.partId, bodyAt, bodyAt + tris)
      for (let ii = r.first, to = bodyAt * 9, last = ii + tris * 3; ii < last; ii++, to += 3) {
        const base = indices[ii] * VERTEX_FLOATS
        bodyTris[to] = f32[base]
        bodyTris[to + 1] = f32[base + 1]
        bodyTris[to + 2] = f32[base + 2]
      }
      bodyAt += tris
    }
    if (hasGlassBatches && !batch.glass) continue
    if (!hasGlassBatches && hasAnyGlassBatch && !batch.glass) continue
    for (let ri = 0; ri < batch.partRanges.length; ri++) {
      const r = batch.partRanges[ri]
      if (r.count <= 0) continue
      const end = Math.min(indices.length, r.first + r.count)
      if (r.paneId > 0) {
        const inferredPane = ((inferredPaneMask >>> r.paneId) & 1) !== 0
        const acc = getOrCreateAcc(r.paneId, glassTypeForPaneId(r.paneId), inferredPane ? 'geometry' : 'pane-role')
        acc.triangles += Math.floor(r.count / 3)
        if (r.paneId === SCULPTED_PANE_ID.WINDSHIELD) {
          wsRanges.push({ first: r.first, count: r.count })
        }
        for (let ii = r.first; ii < end; ii++) addVert(acc, indices[ii])
        for (let ii = r.first; ii + 2 < end; ii += 3) {
          const b0 = indices[ii] * VERTEX_FLOATS, b1 = indices[ii + 1] * VERTEX_FLOATS, b2 = indices[ii + 2] * VERTEX_FLOATS
          acc.tris.push(f32[b0], f32[b0 + 1], f32[b0 + 2], f32[b1], f32[b1 + 1], f32[b1 + 2], f32[b2], f32[b2 + 1], f32[b2 + 2])
        }
      }
    }
  }

  const byPaneId: Record<number, SculptedPaneBoundsMeters> = {}
  for (const [paneId, acc] of accs) {
    if (!Number.isFinite(acc.minX)) continue
    const dx = acc.maxX - acc.minX
    const dy = acc.maxY - acc.minY
    const dz = acc.maxZ - acc.minZ
    const cx = (acc.minX + acc.maxX) * 0.5
    const cy = (acc.minY + acc.maxY) * 0.5
    const cz = (acc.minZ + acc.maxZ) * 0.5
    const nLen = Math.hypot(acc.normX, acc.normY, acc.normZ)
    let nx = nLen > 1e-4 ? acc.normX / nLen : (paneId === SCULPTED_PANE_ID.WINDSHIELD ? 0.5 : paneId === SCULPTED_PANE_ID.BACKLIGHT ? -0.5 : 0)
    let ny = nLen > 1e-4 ? acc.normY / nLen : (paneId === SCULPTED_PANE_ID.WINDSHIELD || paneId === SCULPTED_PANE_ID.BACKLIGHT ? 0.866 : 0.25)
    let nz = nLen > 1e-4 ? acc.normZ / nLen : (paneId === SCULPTED_PANE_ID.DOOR_FL || paneId === SCULPTED_PANE_ID.QUARTER_L ? -0.968 : paneId === SCULPTED_PANE_ID.DOOR_FR || paneId === SCULPTED_PANE_ID.QUARTER_R ? 0.968 : 0)
    if (nx * cx + ny * Math.max(0, cy - 0.85) + nz * cz < 0) {
      nx = -nx; ny = -ny; nz = -nz
    }
    byPaneId[paneId] = Object.freeze({
      paneId,
      glassType: acc.glassType,
      glassTypeSource: acc.glassTypeSource,
      minMeters: Object.freeze([acc.minX, acc.minY, acc.minZ] as const),
      maxMeters: Object.freeze([acc.maxX, acc.maxY, acc.maxZ] as const),
      centerMeters: Object.freeze([cx, cy, cz] as const),
      normalMeters: Object.freeze([nx, ny, nz] as const),
      radiusMeters: Math.max(0.12, Math.hypot(dx, dy, dz) * 0.42),
      triangles: acc.triangles,
      trianglesMeters: new Float32Array(acc.tris),
    })
  }

  let windshieldCornersMeters: readonly [Vec3, Vec3, Vec3, Vec3] | null = null
  const ws = byPaneId[SCULPTED_PANE_ID.WINDSHIELD]
  if (ws && wsRanges.length > 0) {
    const minY = ws.minMeters[1]
    const maxY = ws.maxMeters[1]
    const spanY = Math.max(1e-4, maxY - minY)
    const botCut = minY + spanY * 0.14
    const topCut = maxY - spanY * 0.14
    let botXSum = 0, botCount = 0, botMinZ = Infinity, botMaxZ = -Infinity
    let topXSum = 0, topCount = 0, topMinZ = Infinity, topMaxZ = -Infinity
    const visitWsVert = (vi: number) => {
      const base = vi * VERTEX_FLOATS
      const x = f32[base], y = f32[base + 1], z = f32[base + 2]
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return
      if (y <= botCut) {
        botXSum += x
        botCount++
        if (z < botMinZ) botMinZ = z
        if (z > botMaxZ) botMaxZ = z
      }
      if (y >= topCut) {
        topXSum += x
        topCount++
        if (z < topMinZ) topMinZ = z
        if (z > topMaxZ) topMaxZ = z
      }
    }
    for (let ri = 0; ri < wsRanges.length; ri++) {
      const { first, count } = wsRanges[ri]
      const end = Math.min(indices.length, first + count)
      for (let ii = first; ii < end; ii++) visitWsVert(indices[ii])
    }
    const xBot = botCount > 0 ? botXSum / botCount : ws.maxMeters[0]
    const xTop = topCount > 0 ? topXSum / topCount : ws.minMeters[0]
    const zBotMin = Number.isFinite(botMinZ) ? botMinZ : ws.minMeters[2]
    const zBotMax = Number.isFinite(botMaxZ) ? botMaxZ : ws.maxMeters[2]
    const zTopMin = Number.isFinite(topMinZ) ? topMinZ : ws.minMeters[2]
    const zTopMax = Number.isFinite(topMaxZ) ? topMaxZ : ws.maxMeters[2]
    if (zBotMax > zBotMin && zTopMax > zTopMin && maxY > minY) {
      windshieldCornersMeters = Object.freeze([
        Object.freeze([xBot, minY, zBotMin] as const),
        Object.freeze([xBot, minY, zBotMax] as const),
        Object.freeze([xTop, maxY, zTopMax] as const),
        Object.freeze([xTop, maxY, zTopMin] as const),
      ] as const)
    }
  }

  return Object.freeze({
    byPaneId: Object.freeze(byPaneId),
    windshieldCornersMeters,
    bodyTrianglesMeters: bodyTris,
    bodyTrianglePartIds: bodyParts,
  })
}

// ── Everything measured of a file, in one go ────────────────────────────────

/** Where the panel of each rear door ends towards the back of the car, in authored metres along x (Infinity: it has no such panel). */
export interface SculptedRearEdges { readonly left: number; readonly right: number }

export function rearDoorEdges(geo: ArrayBuffer): SculptedRearEdges {
  const at = new Float32Array(geo), bones = new Uint8Array(geo)
  let left = Infinity, right = Infinity
  for (let v = 0; v * SCULPTED_VERTEX_STRIDE < geo.byteLength; v++) {
    const bone = bones[v * SCULPTED_VERTEX_STRIDE + 40]
    if (bone === SCULPTED_BONE.DOOR_RL) left = Math.min(left, at[v * VERTEX_FLOATS])
    else if (bone === SCULPTED_BONE.DOOR_RR) right = Math.min(right, at[v * VERTEX_FLOATS])
  }
  return { left, right }
}

export interface SculptedMeasures {
  /** Of the nearest level a file holds. Null where the file is no level that bullets are judged on. */
  readonly panes: SculptedPaneGeometry | null
  readonly rearEdges: SculptedRearEdges
}
export type Measured<Decoded> = Decoded & { readonly measured: SculptedMeasures }

/** Tags the unlabelled window glass of every level (its indices change order, so this comes before any upload) and measures the nearest. */
export function measureSculpted<Decoded extends SculptedCarDecoded | SculptedVlodDecoded>(decoded: Decoded): Measured<Decoded> {
  const file: SculptedCarDecoded | SculptedVlodDecoded = decoded
  const levels = 'tiers' in file ? file.tiers : [file]
  for (const level of levels) tagInferredGlassPanes(level)
  const first = 'tiers' in file ? file.tiers.find((t) => t.level === 1) : file.info.tierKind === 'hero' ? file : undefined
  // (The rear doors are measured off the nearest level there is: the far ones may have lost the panel's edge.)
  const nearest = first ?? levels[0]
  return Object.assign(decoded, {
    measured: {
      panes: first ? extractSculptedPaneGeometry(first) : null,
      rearEdges: nearest ? rearDoorEdges(nearest.geo) : { left: Infinity, right: Infinity },
    },
  })
}

/** The memory behind the measures, to hand over with them. */
export const measuredBuffers = ({ panes }: SculptedMeasures): ArrayBufferLike[] => panes
  ? [panes.bodyTrianglesMeters, panes.bodyTrianglePartIds, ...Object.values(panes.byPaneId).map((p) => p.trianglesMeters)].flatMap((a) => a ? [a.buffer] : [])
  : []
