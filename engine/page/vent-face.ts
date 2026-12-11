// The face a wrecked car's engine smokes from (#958) and vehicle-attached engine vent resolution (#1296).
//
// `ventFace` lists a look's nose faces once and looks over those at each dent (avoiding a 2.6–7.6 ms full-look scan).
// `resolveEngineVent` and `resolveEngineOut` keep engine fire, smoke, and thermal scorch locked to the damaged car's
// live engine bay across driving, turns, spins, mesh-only hero/HSK1 skins, crash-grid updates, cell/size/COM changes,
// and repairs — never detaching onto the asphalt.
import { crashOpening, type CrashOpening } from './crash-opening.ts'
import {
  CRASH_IMPACT_FLOATS,
  CRASH_IMPACT_LANES,
  crashGridShown,
  crashPointCpu,
  impactSeverity,
  type CrashGridShown,
  type DeformState,
} from './crash-field.ts'

type Point = [number, number, number]

/** Minimal piece fields read when attaching an engine vent to a living vehicle or wreck. */
export interface EngineVentPiece {
  readonly pos: readonly [number, number, number]
  readonly rot: readonly [number, number, number, number]
  readonly cell: number
  readonly born: {
    readonly faces: Uint32Array
    readonly size: readonly [number, number, number]
    readonly com: readonly [number, number, number]
  }
  readonly deform?: DeformState
  readonly skin?: Uint16Array
  readonly meshDrawn?: boolean
  readonly charred?: number
  readonly texOffset?: readonly [number, number, number]
  opening?: CrashOpening
}

/** Resolved world-space vent position and original rest-space point for thermal scorching. */
export interface ResolvedEngineVent {
  readonly world: readonly [number, number, number]
  readonly rest: readonly [number, number, number]
}

const finite3 = (v: readonly number[]): boolean => Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2])
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))

function rotateUnit(
  point: readonly [number, number, number],
  rotation: readonly [number, number, number, number],
  inverse = false,
): Point | null {
  const [rx, ry, rz, rw] = rotation
  if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz) || !Number.isFinite(rw)) return null
  const qlen = Math.hypot(rx, ry, rz, rw)
  if (!(qlen > 1e-8)) return null
  const inv = 1 / qlen
  const x = rx * inv, y = ry * inv, z = rz * inv, w = (inverse ? -rw : rw) * inv
  const [px, py, pz] = point
  const tx = 2 * (y * pz - z * py), ty = 2 * (z * px - x * pz), tz = 2 * (x * py - y * px)
  return [px + w * tx + y * tz - z * ty, py + w * ty + z * tx - x * tz, pz + w * tz + x * ty - y * tx]
}

/** A look's nose faces, five numbers each: along the nose (cells), across, up, the run's extra length, whether painted. */
const noses = new WeakMap<Uint32Array, Map<number, { readonly sizeFront: number; readonly list: Float64Array }>>()

/** The faces of `faces` facing out of the nose (`front` axis 0 or 2, `sign` ±1) within a quarter of the length of it. */
function noseFaces(faces: Uint32Array, size: readonly number[], front: number, sign: number, count?: { looked: number }): Float64Array {
  let byNose = noses.get(faces)
  if (!byNose) noses.set(faces, byNose = new Map())
  const key = front * 2 + (sign > 0 ? 1 : 0), had = byNose.get(key)
  if (had && had.sizeFront === size[front]) return had.list
  const nose = sign > 0 ? size[front] : 0, band = size[front] * 0.24
  const out: number[] = []
  for (let i = 0; i < faces.length; i += 2) {
    const start = faces[i], packed = faces[i + 1]
    const axis = (packed >>> 8) & 3, side = (packed >>> 10) & 1, kind = packed >>> 16
    if (axis !== front || side * 2 - 1 !== sign || (kind & 15) === 11) continue
    const x = (start & 1023) + 0.5, y = ((start >>> 10) & 1023) + 0.5, z = ((start >>> 20) & 1023) + 0.5
    const along = (front === 0 ? x : z) + (side - 0.5)
    if (Math.abs(along - nose) > band) continue
    out.push(along, front === 0 ? z : x, y, (packed & 255) - 1, kind & 128 ? 1 : 0)
  }
  if (count) count.looked += faces.length / 2
  const list = Float64Array.from(out)
  byNose.set(key, { sizeFront: size[front], list })
  return list
}

/**
 * The nose face nearest `beside` (across the car) and `hoodY` (up), painted faces counting `7 / cell` farther; `face`
 * when there is none. The same face, to the last bit, as the look over every face gave.
 */
export function ventFace(faces: Uint32Array, size: readonly number[], front: number, sign: number, beside: number, hoodY: number, cell: number,
  face: Point, count?: { looked: number }): Point {
  const list = noseFaces(faces, size, front, sign, count)
  const nose = sign > 0 ? size[front] : 0, across = 2 - front, paint = 7 / cell
  let best = Infinity, at = -1, bestAcross = 0
  for (let i = 0; i < list.length; i += 5) {
    const along = list[i], y = list[i + 2]
    let a = list[i + 1]
    a += Math.max(0, Math.min(list[i + 3], beside - a))
    const paintPenalty = list[i + 4] ? paint : 0
    const distance = (a - beside) ** 2 + 0.3 * (y - hoodY) ** 2 + (along - nose) ** 2 + paintPenalty ** 2
    if (distance < best) { best = distance; at = i; bestAcross = a }
  }
  if (count) count.looked += list.length / 5
  if (at < 0) return face
  const out: Point = [0, list[at + 2], 0]
  out[front] = list[at]
  out[across] = bestAcross
  return out
}

interface CachedEngineVent {
  readonly state: DeformState
  readonly revision: number
  readonly grid: CrashGridShown | undefined
  readonly faces: Uint32Array
  readonly cell: number
  readonly size0: number
  readonly size1: number
  readonly size2: number
  readonly com0: number
  readonly com1: number
  readonly com2: number
  readonly meshMode: boolean
  readonly large: boolean
  readonly hq0: number
  readonly hq1: number
  readonly hq2: number
  readonly opening: CrashOpening | undefined
  readonly offset: Point
  readonly rest: Point
}

const resolvedVents = new WeakMap<EngineVentPiece, CachedEngineVent>()

/**
 * Resolves the world-space engine vent and original rest-space thermal deposition point for a damaged vehicle (#1296).
 *
 * Unlike `puffs.ts`'s `engineVent`:
 * - Keys its cache on `cell`, `born.size`, `born.com`, `meshMode`, bonnet stage height, and `opening` in addition to
 *   `(state, revision, grid, faces)` so a scale/refit/crop change never leaves a stale multi-metre offset.
 * - Normalizes `piece.rot` before rotating so quaternion drift never scales the offset off the vehicle.
 * - Keeps mesh-only hero/HSK1 cars (`meshDrawn || faces.length === 0`) anchored inside the engine bay at `hoodY`
 *   instead of falling back to roof-top `size[1]` at the outer nose tip.
 * - Validates `piece.pos` against the live physics-derived `bonnet` (`at`) and bounds the resolved point to the
 *   vehicle's front envelope so stale/unplaced pieces fall back cleanly to `bonnet` rather than burning on the street.
 */
export function resolveEngineVent(
  piece: EngineVentPiece,
  bonnet: readonly [number, number, number],
  origin: readonly [number, number, number] = [0, 0, 0],
  scale = 1,
): ResolvedEngineVent | null {
  if (!finite3(bonnet)) return null
  const safeOrigin: readonly [number, number, number] = finite3(origin) ? origin : [0, 0, 0]
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1
  const fallbackWorld: Point = [bonnet[0], bonnet[1], bonnet[2]]
  const fallbackOriginRest: Point = [safeOrigin[0], safeOrigin[1], safeOrigin[2]]

  const { faces, size, com } = piece.born
  const validGeom = finite3(piece.pos) && finite3(size) && finite3(com)
    && size[0] > 0 && size[1] > 0 && size[2] > 0
    && Number.isFinite(piece.cell) && piece.cell > 0
  if (!validGeom) return { world: fallbackWorld, rest: fallbackOriginRest }

  const localDelta = rotateUnit(
    [bonnet[0] - piece.pos[0], bonnet[1] - piece.pos[1], bonnet[2] - piece.pos[2]],
    piece.rot,
    true,
  )
  if (!localDelta) return { world: fallbackWorld, rest: fallbackOriginRest }

  const hood: Point = [
    com[0] + localDelta[0] / piece.cell,
    com[1] + localDelta[1] / piece.cell,
    com[2] + localDelta[2] / piece.cell,
  ]
  const margin = Math.max(4, Math.max(size[0], size[1], size[2]) * 0.35)
  const poseConsistent = finite3(hood)
    && hood[0] >= -margin && hood[0] <= size[0] + margin
    && hood[1] >= -margin && hood[1] <= size[1] + margin
    && hood[2] >= -margin && hood[2] <= size[2] + margin
  if (!poseConsistent) {
    // `piece.pos`/`piece.cell` does not agree with the live vehicle bonnet (unplaced, stale, or reframed piece).
    return { world: fallbackWorld, rest: fallbackOriginRest }
  }

  const clampedHood: Point = [
    clamp(hood[0], 0, size[0]),
    clamp(hood[1], 0, size[1]),
    clamp(hood[2], 0, size[2]),
  ]
  const restFromBonnet: Point = [
    safeOrigin[0] + clampedHood[0] * safeScale,
    safeOrigin[1] + clampedHood[1] * safeScale,
    safeOrigin[2] + clampedHood[2] * safeScale,
  ]

  const state = piece.deform
  if (!state?.impactCount) {
    if (state && piece.opening) piece.opening = undefined
    return { world: fallbackWorld, rest: restFromBonnet }
  }
  if ((piece.charred ?? 0) >= 0.9) {
    return { world: fallbackWorld, rest: restFromBonnet }
  }

  const meshMode = Boolean(piece.meshDrawn || faces.length === 0)
  const large = state.hoodDamage >= 0.7
  const hq0 = meshMode ? Math.round(clampedHood[0] * 4) : 0
  const hq1 = Math.round(clampedHood[1] * 4)
  const hq2 = meshMode ? Math.round(clampedHood[2] * 4) : 0
  const grid = crashGridShown(state)
  let vent = resolvedVents.get(piece)
  const cacheHit = Boolean(
    vent
    && vent.state === state
    && vent.revision === state.revision
    && vent.grid === grid
    && vent.faces === faces
    && vent.cell === piece.cell
    && vent.size0 === size[0] && vent.size1 === size[1] && vent.size2 === size[2]
    && vent.com0 === com[0] && vent.com1 === com[1] && vent.com2 === com[2]
    && vent.meshMode === meshMode
    && vent.large === large
    && vent.hq0 === hq0 && vent.hq1 === hq1 && vent.hq2 === hq2
    && vent.opening === piece.opening,
  )

  if (!cacheHit || !vent) {
    const front = state.front < 2 ? 0 : 2, across = 2 - front
    const sign = state.front % 2 === 0 ? 1 : -1, nose = sign > 0 ? size[front] : 0
    let beside = clampedHood[across], deepest = -1
    const impacts = state.impacts, count = state.impactCount
    if (impacts) {
      for (let i = 0; i < count; i++) {
        const o = i * CRASH_IMPACT_FLOATS
        if (sign * (impacts[o + front] - size[front] / 2) > 0) {
          const sev = impactSeverity(impacts[o + CRASH_IMPACT_LANES.closingSpeed], impacts[o + CRASH_IMPACT_LANES.impulse])
          if (sev > deepest) {
            beside = impacts[o + across]
            deepest = sev
          }
        }
      }
    }

    const normal: Point = [0, 0, 0]
    normal[front] = sign
    const offset: Point = [0, 0, 0]
    let restPoint: Point

    if (meshMode) {
      // Hero / HSK1 mesh cars have no voxel faces: anchor right in the crushed front engine bay at bonnet height
      // rather than roof-top `size[1]` at the outer nose edge.
      const bayPoint: Point = [clampedHood[0], clamp(clampedHood[1], size[1] * 0.15, size[1] * 0.72), clampedHood[2]]
      bayPoint[front] = sign > 0
        ? clamp(clampedHood[front], size[front] * 0.55, size[front])
        : clamp(clampedHood[front], 0, size[front] * 0.45)
      bayPoint[across] = clamp(beside, size[across] * 0.12, size[across] * 0.88)
      const bent = crashPointCpu(state, bayPoint, normal)
      const pad = 1.5 / piece.cell
      for (let i = 0; i < 3; i++) {
        const p = Number.isFinite(bent.pos[i]) ? clamp(bent.pos[i], -pad, size[i] + pad) : bayPoint[i]
        offset[i] = (p - com[i]) * piece.cell
      }
      restPoint = bayPoint
    } else {
      const edge: Point = [size[0] / 2, size[1], size[2] / 2]
      edge[front] = nose
      edge[across] = clamp(beside, 0, size[across])
      const face = ventFace(faces, size, front, sign, beside, hood[1], piece.cell, edge)
      const prior = piece.opening
      const sameMouth = prior && prior.axis === front && prior.sign === sign && prior.large === large
        && prior.face.every((v, i) => v === face[i]) && prior.cabin.every((v, i) => v === state.cabin[i])
      if (piece.skin && !sameMouth) {
        piece.opening = crashOpening(piece.skin, size, piece.cell, face, front, sign, large, state.cabin)
      }
      const root = piece.opening?.root
      const src = root ?? face
      const bent = crashPointCpu(state, src, normal)
      for (let i = 0; i < 3; i++) {
        offset[i] = (bent.pos[i] - com[i]) * piece.cell + (root ? 0 : bent.norm[i] * 0.16)
      }
      restPoint = [src[0], src[1], src[2]]
    }

    vent = {
      state,
      revision: state.revision,
      grid,
      faces,
      cell: piece.cell,
      size0: size[0], size1: size[1], size2: size[2],
      com0: com[0], com1: com[1], com2: com[2],
      meshMode,
      large,
      hq0, hq1, hq2,
      opening: piece.opening,
      offset,
      rest: restPoint,
    }
    resolvedVents.set(piece, vent)
  }

  const worldOff = rotateUnit(vent.offset, piece.rot, false)
  if (!worldOff) return { world: fallbackWorld, rest: restFromBonnet }
  const world: Point = [piece.pos[0] + worldOff[0], piece.pos[1] + worldOff[1], piece.pos[2] + worldOff[2]]
  const maxReach = Math.max(12, Math.hypot(size[0], size[1], size[2]) * piece.cell * 0.55)
  const distFromBonnet = Math.hypot(world[0] - bonnet[0], world[1] - bonnet[1], world[2] - bonnet[2])
  if (!finite3(world) || !(distFromBonnet <= maxReach)) {
    return { world: fallbackWorld, rest: restFromBonnet }
  }
  return {
    world,
    rest: [
      safeOrigin[0] + vent.rest[0] * safeScale,
      safeOrigin[1] + vent.rest[1] * safeScale,
      safeOrigin[2] + vent.rest[2] * safeScale,
    ],
  }
}

/** World horizontal outward direction of a damaged vehicle's nose, normalized against quaternion drift (#1296). */
export function resolveEngineOut(piece: Pick<EngineVentPiece, 'rot' | 'deform'>): readonly [number, number, number] | undefined {
  const state = piece.deform
  if (!state) return undefined
  const local: Point = state.front === 0 ? [1, 0, 0] : state.front === 1 ? [-1, 0, 0] : state.front === 2 ? [0, 0, 1] : [0, 0, -1]
  const w = rotateUnit(local, piece.rot, false)
  if (!w) return undefined
  const len = Math.hypot(w[0], w[2])
  return len > 1e-4 ? [w[0] / len, 0, w[2] / len] : undefined
}
