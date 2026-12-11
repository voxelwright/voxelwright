// Entity-aware raycast geometry and material classification in 10 cm world cells (#858).
// Shared by `engine/page/main.ts` (`rayHit`), `engine/page/street.ts` (`raycast`), and headless checks.

import type { RayHit } from './combat-tools.ts'
import { BONE, type RagdollRenderPose } from './ragdoll-bridge.ts'
import { raycastFolkBones, type ShootablePerson } from './ragdoll-live.ts'

export type Vec3 = readonly [number, number, number]
export type V3 = [number, number, number]

/** Material IDs matching `engine/core/src/kinds.rs`. */
export const MAT = {
  EARTH: 1,
  ROCK: 2,
  GRASS: 3,
  SAND: 4,
  WATER: 5,
  ASPHALT: 6,
  CONCRETE: 7,
  BRICK: 8,
  PLASTER: 9,
  WOOD: 10,
  GLASS: 11,
  STEEL: 12,
  LEAVES: 13,
  ROOFING: 14,
  LAMP: 15,
} as const

/** Bit 7 of a cell kind (`engine/core/src/kinds.rs::POLISHED`). */
export const POLISHED_BIT = 128

/** Returns the low-4-bit material ID matching `kinds::material`. */
export function materialOfKind(kind: number): number {
  return kind & 15
}

/** True for hard surfaces (`STEEL`, `ROCK`, `CONCRETE`, `ASPHALT`; never `GLASS` or `WATER`). */
export function isHardMaterial(kind: number): boolean {
  const m = kind & 15
  return m === MAT.STEEL || m === MAT.ROCK || m === MAT.CONCRETE || m === MAT.ASPHALT
}

/** True for `GLASS` or any `POLISHED` surface that reflects laser beams. */
export function isMirrorKind(kind: number): boolean {
  return (kind & 15) === MAT.GLASS || (kind & POLISHED_BIT) !== 0
}

export interface ObbBox {
  center: V3
  axes: readonly [V3, V3, V3]
  half: V3
}

export interface GeomHit {
  pos: V3
  normal: V3
  dist: number
}

export interface StreetCarHit {
  id: number
  kind: 'parked' | 'traffic' | 'cable' | 'tram'
  living: boolean
  emergency?: 'police' | 'ambulance'
  pos: V3
  normal: V3
  dist: number
  /** Material ID when known (e.g. `MAT.GLASS` for car glass roof/windows, else `MAT.STEEL`). */
  material?: number
}

/**
 * Finds the nearest police unit (`emergency === 'police'`) near a gunfire origin so only
 * actual police units (never civilian pedestrians) report "Shots fired!" on police radio.
 */
export function resolvePoliceRadioTarget(
  at: readonly number[],
  cars: Iterable<{ emergency?: string; x: number; y: number; z: number }>,
  maxRange = 1200,
): V3 | null {
  let copAt: V3 | null = null
  let best = maxRange
  for (const c of cars) {
    if (c.emergency !== 'police') continue
    const d = Math.hypot(c.x - at[0], c.y - at[1], c.z - at[2])
    if (d < best) {
      best = d
      copAt = [c.x, c.y + 12, c.z]
    }
  }
  return copAt
}

export interface PersonRayTarget {
  seed: number
  at: readonly [number, number, number]
  down?: number
  own?: boolean
  inCar?: boolean
  frame?: readonly [number, number, number, number]
  ragdollPose?: {
    limbs?: readonly { visible: boolean; com: readonly [number, number, number] }[]
  }
}

export interface PieceRayTarget {
  pos: readonly [number, number, number]
  rot: readonly [number, number, number, number]
  cell: number
  born: {
    size: readonly [number, number, number]
    com: readonly [number, number, number]
    faces?: ArrayLike<number>
  }
  lamps?: unknown
}

export interface RayWorldInput {
  worldKind(x: number, y: number, z: number): number
  moving?: Iterable<readonly [number, PieceRayTarget]>
  people?: Iterable<PersonRayTarget>
  streetRaycast?(from: readonly number[], dir: readonly number[], maxDist: number): StreetCarHit | null
  /** Optional predicate identifying living vehicle `bodyId`s whose hulls are hard steel. */
  isVehicleBody?(bodyId: number): boolean
  /** Optional lookup mapping a living `bodyId` in `moving` to its street vehicle record. */
  streetCarOfBody?(bodyId: number): { id: number; kind: 'parked' | 'traffic' | 'cable' | 'tram'; emergency?: 'police' | 'ambulance' } | null
  ignoreBodyId?: number
}

const unitV = (a: readonly number[]): V3 => {
  const l = Math.hypot(a[0], a[1], a[2])
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, -1]
}

const turnV = (q: readonly number[], v: readonly number[]): V3 => {
  const [x, y, z, w] = q
  const tx = 2 * (y * v[2] - z * v[1])
  const ty = 2 * (z * v[0] - x * v[2])
  const tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)]
}

/** Builds an OBB from a vehicle's bottom-center world position, orientation quaternion, and cell dimensions. */
export function obbFromBottomCenter(bottomCenter: readonly number[], rot: readonly number[], size: readonly number[]): ObbBox {
  const ax = turnV(rot, [1, 0, 0])
  const ay = turnV(rot, [0, 1, 0])
  const az = turnV(rot, [0, 0, 1])
  const hy = size[1] * 0.5
  return {
    center: [bottomCenter[0] + ay[0] * hy, bottomCenter[1] + ay[1] * hy, bottomCenter[2] + ay[2] * hy],
    axes: [ax, ay, az],
    half: [size[0] * 0.5, hy, size[2] * 0.5],
  }
}

/** Builds an OBB from a `Piece` whose `pos` is its `com` in world cells rotated by `rot`. */
export function obbFromPiece(
  pos: readonly number[],
  rot: readonly number[],
  size: readonly number[],
  com: readonly number[],
  cellScale: number,
): ObbBox {
  const ax = turnV(rot, [1, 0, 0])
  const ay = turnV(rot, [0, 1, 0])
  const az = turnV(rot, [0, 0, 1])
  const lx = (size[0] * 0.5 - com[0]) * cellScale
  const ly = (size[1] * 0.5 - com[1]) * cellScale
  const lz = (size[2] * 0.5 - com[2]) * cellScale
  return {
    center: [
      pos[0] + ax[0] * lx + ay[0] * ly + az[0] * lz,
      pos[1] + ax[1] * lx + ay[1] * ly + az[1] * lz,
      pos[2] + ax[2] * lx + ay[2] * ly + az[2] * lz,
    ],
    axes: [ax, ay, az],
    half: [size[0] * 0.5 * cellScale, size[1] * 0.5 * cellScale, size[2] * 0.5 * cellScale],
  }
}

/**
 * Exact ray–OBB slab intersection (`unitDir` must be normalized).
 * Handles parallel rays (`|d_i| < 1e-12`, avoiding `0 * Infinity = NaN`), rays starting on an entry face
 * (`t = 0`), and rays starting strictly inside or on a face pointing outward (`null`).
 */
export function intersectRayObb(
  origin: readonly number[],
  unitDir: readonly number[],
  maxDist: number,
  box: ObbBox,
): GeomHit | null {
  const px = origin[0] - box.center[0]
  const py = origin[1] - box.center[1]
  const pz = origin[2] - box.center[2]
  let tMin = -Infinity
  let tMax = maxDist
  let hitAxis = -1
  let hitSign = 0

  for (let i = 0; i < 3; i++) {
    const u = box.axes[i]
    const h = box.half[i]
    const o = px * u[0] + py * u[1] + pz * u[2]
    const d = unitDir[0] * u[0] + unitDir[1] * u[1] + unitDir[2] * u[2]
    if (Math.abs(d) < 1e-12) {
      if (o < -h || o > h) return null
      continue
    }
    const inv = 1 / d
    const t1 = (-h - o) * inv
    const t2 = (h - o) * inv
    const tNear = t1 < t2 ? t1 : t2
    const tFar = t1 < t2 ? t2 : t1
    if (tNear > tMin) {
      tMin = tNear
      hitAxis = i
      hitSign = d > 0 ? -1 : 1
    }
    if (tFar < tMax) tMax = tFar
    if (tMin > tMax) return null
  }

  // Reject rays starting strictly inside (`tMin < -1e-6`), leaving at `tMax <= 1e-6`, or beyond `maxDist`.
  if (hitAxis < 0 || tMin < -1e-6 || tMax <= 1e-6 || tMin > maxDist) return null
  const dist = tMin > 0 ? tMin : 0
  const u = box.axes[hitAxis]
  return {
    pos: [origin[0] + unitDir[0] * dist, origin[1] + unitDir[1] * dist, origin[2] + unitDir[2] * dist],
    normal: [u[0] * hitSign, u[1] * hitSign, u[2] * hitSign],
    dist,
  }
}

/** Exact ray–sphere intersection (`unitDir` normalized). Returns null when starting inside. */
export function intersectRaySphere(
  origin: readonly number[],
  unitDir: readonly number[],
  maxDist: number,
  center: readonly number[],
  radius: number,
): GeomHit | null {
  const mx = origin[0] - center[0]
  const my = origin[1] - center[1]
  const mz = origin[2] - center[2]
  const c = mx * mx + my * my + mz * mz - radius * radius
  if (c < -1e-4) return null
  const b = mx * unitDir[0] + my * unitDir[1] + mz * unitDir[2]
  if (b > 0) return null
  const disc = b * b - c
  if (disc < -1e-6) return null
  const rawT = -b - Math.sqrt(Math.max(0, disc))
  if (rawT < -1e-5 || rawT > maxDist) return null
  const t = rawT > 0 ? rawT : 0
  const pos: V3 = [origin[0] + unitDir[0] * t, origin[1] + unitDir[1] * t, origin[2] + unitDir[2] * t]
  return { pos, normal: unitV([pos[0] - center[0], pos[1] - center[1], pos[2] - center[2]]), dist: t }
}

/** Exact ray–capsule intersection (`unitDir` normalized) against segment `a -> b` with radius `radius`. */
export function intersectRayCapsule(
  origin: readonly number[],
  unitDir: readonly number[],
  maxDist: number,
  a: readonly number[],
  b: readonly number[],
  radius: number,
): GeomHit | null {
  const vx = b[0] - a[0]
  const vy = b[1] - a[1]
  const vz = b[2] - a[2]
  const len = Math.hypot(vx, vy, vz)
  if (len < 1e-6) return intersectRaySphere(origin, unitDir, maxDist, a, radius)

  const ux = vx / len
  const uy = vy / len
  const uz = vz / len
  const mx = origin[0] - a[0]
  const my = origin[1] - a[1]
  const mz = origin[2] - a[2]
  const md = mx * ux + my * uy + mz * uz
  const dd = unitDir[0] * ux + unitDir[1] * uy + unitDir[2] * uz
  const mpx = mx - md * ux
  const mpy = my - md * uy
  const mpz = mz - md * uz
  const dpx = unitDir[0] - dd * ux
  const dpy = unitDir[1] - dd * uy
  const dpz = unitDir[2] - dd * uz

  // Reject rays starting strictly inside the capsule cylinder or either hemispherical endcap.
  const clamped = Math.max(0, Math.min(len, md))
  const cx = mx - clamped * ux
  const cy = my - clamped * uy
  const cz = mz - clamped * uz
  if (cx * cx + cy * cy + cz * cz < radius * radius - 1e-4) return null

  let best: GeomHit | null = null
  let bestDist = maxDist

  const qa = dpx * dpx + dpy * dpy + dpz * dpz
  if (qa > 1e-12) {
    const qb = mpx * dpx + mpy * dpy + mpz * dpz
    const qc = mpx * mpx + mpy * mpy + mpz * mpz - radius * radius
    const disc = qb * qb - qa * qc
    if (disc >= -1e-8) {
      const rawT = (-qb - Math.sqrt(Math.max(0, disc))) / qa
      const t = rawT > 0 ? rawT : 0
      if (rawT >= -1e-5 && t <= bestDist) {
        const h = md + t * dd
        if (h >= 0 && h <= len) {
          bestDist = t
          const pos: V3 = [origin[0] + unitDir[0] * t, origin[1] + unitDir[1] * t, origin[2] + unitDir[2] * t]
          best = {
            pos,
            normal: unitV([mx + unitDir[0] * t - h * ux, my + unitDir[1] * t - h * uy, mz + unitDir[2] * t - h * uz]),
            dist: t,
          }
        }
      }
    }
  }

  for (const cap of [a, b]) {
    const hit = intersectRaySphere(origin, unitDir, bestDist, cap, radius)
    if (hit && hit.dist < bestDist) {
      bestDist = hit.dist
      best = hit
    }
  }
  return best
}

const PERSON_RADIUS = 3.0
const PERSON_HEIGHT = 18.0
const RAGDOLL_LIMB_RADIUS = 2.6

/** Intersects a pedestrian (`Person`) using its visible ragdoll limb spheres or upright capsule. */
export function intersectRayPerson(
  origin: readonly number[],
  unitDir: readonly number[],
  maxDist: number,
  person: PersonRayTarget,
): GeomHit | null {
  if (person.own || person.inCar) return null
  const limbs = person.ragdollPose?.limbs
  if (limbs && limbs.length > 0) {
    let best: GeomHit | null = null
    let bestDist = maxDist
    for (let i = 0; i < limbs.length; i++) {
      const l = limbs[i]
      if (!l.visible) continue
      const hit = intersectRaySphere(origin, unitDir, bestDist, l.com, RAGDOLL_LIMB_RADIUS)
      if (hit && hit.dist < bestDist) {
        bestDist = hit.dist
        best = hit
      }
    }
    return best
  }

  // Fast bounding-sphere reject before capsule intersection.
  const cx = person.at[0] - origin[0]
  const cy = person.at[1] + PERSON_HEIGHT * 0.5 - origin[1]
  const cz = person.at[2] - origin[2]
  const along = cx * unitDir[0] + cy * unitDir[1] + cz * unitDir[2]
  const boundR = 12
  if (along < -boundR || along > maxDist + boundR) return null
  if (cx * cx + cy * cy + cz * cz - along * along > boundR * boundR) return null

  const up = person.frame ? turnV(person.frame, [0, 1, 0]) : [0, 1, 0]
  const tall = PERSON_HEIGHT * (1 - (person.down ?? 0) * 0.8)
  const topH = Math.max(PERSON_RADIUS, tall - PERSON_RADIUS)
  const a: V3 = [person.at[0] + up[0] * PERSON_RADIUS, person.at[1] + up[1] * PERSON_RADIUS, person.at[2] + up[2] * PERSON_RADIUS]
  const b: V3 = [person.at[0] + up[0] * topH, person.at[1] + up[1] * topH, person.at[2] + up[2] * topH]
  return intersectRayCapsule(origin, unitDir, maxDist, a, b, PERSON_RADIUS)
}

/**
 * Traces a ray across static world voxels (`worldKind`), `moving` body OBBs, NPC pedestrians (`people`),
 * and street vehicles (`streetRaycast`), returning the nearest hit within `reach` cells.
 */
export function traceWorldRay(
  from: readonly number[],
  dir: readonly number[],
  reach: number,
  input: RayWorldInput,
): RayHit | null {
  if (!Number.isFinite(reach) || reach <= 0) return null
  const lenD = Math.hypot(dir[0], dir[1], dir[2])
  if (!Number.isFinite(lenD) || lenD < 1e-12) return null
  const d: V3 = [dir[0] / lenD, dir[1] / lenD, dir[2] / lenD]

  const cell: V3 = [Math.floor(from[0]), Math.floor(from[1]), Math.floor(from[2])]
  const step: V3 = [d[0] > 0 ? 1 : -1, d[1] > 0 ? 1 : -1, d[2] > 0 ? 1 : -1]
  const next: V3 = [
    d[0] === 0 ? Infinity : (d[0] > 0 ? cell[0] + 1 - from[0] : from[0] - cell[0]) / Math.abs(d[0]),
    d[1] === 0 ? Infinity : (d[1] > 0 ? cell[1] + 1 - from[1] : from[1] - cell[1]) / Math.abs(d[1]),
    d[2] === 0 ? Infinity : (d[2] > 0 ? cell[2] + 1 - from[2] : from[2] - cell[2]) / Math.abs(d[2]),
  ]
  const each: V3 = [
    d[0] === 0 ? Infinity : 1 / Math.abs(d[0]),
    d[1] === 0 ? Infinity : 1 / Math.abs(d[1]),
    d[2] === 0 ? Infinity : 1 / Math.abs(d[2]),
  ]

  let t = 0
  let axis = -1
  let bestHit: RayHit | null = null
  let best = reach

  while (t <= reach) {
    const kind = input.worldKind(cell[0], cell[1], cell[2])
    if (kind && axis >= 0) {
      const normal: V3 = [0, 0, 0]
      normal[axis] = -step[axis]
      best = t
      bestHit = {
        pos: [from[0] + d[0] * t, from[1] + d[1] * t, from[2] + d[2] * t],
        normal,
        dist: t,
        bodyId: 0,
        mirror: isMirrorKind(kind),
        hard: isHardMaterial(kind),
        material: materialOfKind(kind),
      }
      break
    }
    axis = next[0] < next[1] ? (next[0] < next[2] ? 0 : 2) : next[1] < next[2] ? 1 : 2
    t = next[axis]
    next[axis] += each[axis]
    cell[axis] += step[axis]
  }

  if (input.moving) {
    for (const [id, p] of input.moving) {
      if (id === input.ignoreBodyId) continue
      const c = p.cell || 1
      const sx = p.born.size[0] * c
      const sy = p.born.size[1] * c
      const sz = p.born.size[2] * c
      const boundR = 0.5 * Math.hypot(sx, sy, sz) + 1
      const ox = p.pos[0] - from[0]
      const oy = p.pos[1] - from[1]
      const oz = p.pos[2] - from[2]
      const along = ox * d[0] + oy * d[1] + oz * d[2]
      if (along < -boundR || along > best + boundR) continue
      if (ox * ox + oy * oy + oz * oz - along * along > boundR * boundR) continue
      const obb = obbFromPiece(p.pos, p.rot, p.born.size, p.born.com, c)
      const hit = intersectRayObb(from, d, best, obb)
      if (hit && hit.dist < best) {
        best = hit.dist
        const streetCar = input.streetCarOfBody?.(id) ?? null
        const isVeh = !!streetCar || (input.isVehicleBody?.(id) ?? false) || p.lamps !== undefined
        const firstKind = p.born.faces && p.born.faces.length >= 2 ? p.born.faces[1] >>> 16 : 0
        const vehGlass = isVeh && sy > 0 && (hit.pos[1] - (p.pos[1] - sy * 0.5)) > sy * 0.52
        const mat = vehGlass ? MAT.GLASS : firstKind ? materialOfKind(firstKind) : (isVeh ? MAT.STEEL : undefined)
        bestHit = {
          pos: hit.pos,
          normal: hit.normal,
          dist: hit.dist,
          bodyId: id,
          mirror: vehGlass || (firstKind ? isMirrorKind(firstKind) : false),
          hard: (isVeh && !vehGlass) || (firstKind ? isHardMaterial(firstKind) : false),
          material: mat,
          ...(streetCar ? { car: { id: streetCar.id, kind: streetCar.kind, living: true, ...(streetCar.emergency ? { emergency: streetCar.emergency } : {}) } } : {}),
        }
      }
    }
  }

  if (input.people) {
    for (const p of input.people) {
      const hit = intersectRayPerson(from, d, best, p)
      if (hit && hit.dist < best) {
        best = hit.dist
        bestHit = {
          pos: hit.pos,
          normal: hit.normal,
          dist: hit.dist,
          bodyId: 0,
          mirror: false,
          hard: false,
          material: 'flesh',
          npcSeed: p.seed,
        }
      }
    }
  }

  if (input.streetRaycast) {
    const carHit = input.streetRaycast(from, d, best)
    if (carHit && carHit.dist < best) {
      best = carHit.dist
      const mat = carHit.material ?? MAT.STEEL
      bestHit = {
        pos: carHit.pos,
        normal: carHit.normal,
        dist: carHit.dist,
        bodyId: 0,
        mirror: mat === MAT.GLASS,
        hard: mat !== MAT.GLASS,
        material: mat,
        car: { id: carHit.id, kind: carHit.kind, living: carHit.living, ...(carHit.emergency ? { emergency: carHit.emergency } : {}) },
      }
    }
  }

  return bestHit
}

/** Exact bone hits compete with the first piece, vehicle or voxel. Cover wins ties. */
export function traceFirearmImpact(
  from: Vec3,
  dir: Vec3,
  reach: number,
  input: RayWorldInput,
  people: Iterable<ShootablePerson>,
  poseFor?: (seed: number) => RagdollRenderPose | undefined,
): RayHit | null {
  const solid = traceWorldRay(from, dir, reach, { ...input, people: undefined })
  const npc = raycastFolkBones(from, dir, solid?.dist ?? reach, people, poseFor)
  if (!npc) return solid
  return {
    pos: npc.pos,
    normal: unitV([-dir[0], -dir[1], -dir[2]]),
    dist: npc.dist,
    material: npc.bone === BONE.Head ? 'headshot' : 'flesh',
    npcSeed: npc.person.seed,
    npcBone: npc.bone,
    npcAlreadyRagdoll: npc.alreadyRagdoll,
  }
}
