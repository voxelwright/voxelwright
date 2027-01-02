// Associates street residents with the solver's own ragdoll identifiers (#166),
// resolves per-bone capsule hits along weapon rays, computes directional bone-scaled
// impulses, and tracks downed / KO lifecycle states (#859).
import {
  BONE, BONE_COUNT, RAGDOLL_MODE, legsIn, poseToLimbTransforms, type BoneId, type LegMeasures, type LimbTransform,
  type RagdollPoseRecord, type RagdollRenderPose, type Vec3,
} from './ragdoll-bridge.ts'
import type { CombatSound } from './sound/combat.ts'
import type { Person } from './people.ts'

/** Linear impulse threshold (`kg * cells/s`) above which `ragdoll.rs::apply_hit` forces `FullRagdoll`. */
export const RAGDOLL_KNOCKDOWN_IMPULSE = 450

/** What each bone weighs (kg, in `BONE`'s order), as the core makes them (`ragdoll/build.rs` `standing_scaled`), and all of them. */
export const BONE_KG: readonly number[] = [11, 25, 6, 2.2, 1.7, 2.2, 1.7, 7.8, 3.6, 1.1, 7.8, 3.6, 1.1]
export const RAGDOLL_KG = BONE_KG.reduce((sum, kg) => sum + kg, 0)

/** The most a ragdoll goes on in one answer (`step_ragdolls` in the core), however far its world does: below 24 frames a second it falls behind. */
const RAGDOLL_MOST_SECONDS = 5 / 120

/** Direct-fire weapon categories handled by per-bone shot resolution (#859). */
export type ShotWeapon = 'rifle' | 'laser' | 'cannon'

/** High-level combat health / knockdown state tracked per ragdoll actor (#859). */
export type RagdollHealthState = 'active' | 'staggered' | 'downed' | 'ko'

/** Minimal pedestrian view needed for per-bone raycasting (`Person` satisfies this). */
export interface ShootablePerson {
  readonly seed: number
  readonly at: readonly [number, number, number]
  readonly yaw: number
  readonly down?: number
  readonly own?: boolean
  readonly inCar?: boolean
  readonly ragdollPose?: RagdollRenderPose
}

/** Closest bone capsule intersection along a weapon ray. */
export interface BoneRayHit<T extends ShootablePerson = ShootablePerson> {
  readonly person: T
  readonly bone: BoneId
  readonly dist: number
  readonly pos: Vec3
  readonly alreadyRagdoll: boolean
}

export interface ShotImpactOptions {
  /** Ballistic caliber (`0` = 9 mm, `1` = 5.56 mm rifle, `2` = .50); ignored for laser/cannon. */
  caliber?: number
  /** Beam step duration in seconds for continuous laser fire. */
  dt?: number
  /** True when the struck NPC is already down in `FullRagdoll` / KO. */
  alreadyDowned?: boolean
  /** Prior accumulated damage (`0..1+`) on this NPC before this hit. */
  prevDamage?: number
}

export interface ShotImpactSpec {
  readonly bone: BoneId
  readonly impulse: Vec3
  readonly impulseMag: number
  readonly cutEnergy: number
  readonly damage: number
  readonly fatal: boolean
  readonly knocksDown: boolean
}

export interface HitOptions {
  /** Incremental combat damage (`0..1+`); crossing `1.0` marks the actor KO'd. */
  damage?: number
  /** Explicitly marks this hit as fatal/KO (e.g. headshot, direct cannon hit). */
  ko?: boolean
  /** Override whether initial spawn enables autonomous `auto_stand_up` reflexes (forced `false` when `ko` is true). */
  enableReflexes?: boolean
  /** Skip generic `bluntHit` when ballistic impact audio already sounded at the hit point (#861). */
  suppressBlunt?: boolean
  /** The way they face as they are struck (`Person.yaw`): their ragdoll begins so. */
  yaw?: number
  /** Their body as it was last drawn (`drawnWords`): their ragdoll begins in that pose, and standing to attention without it. */
  drawn?: Float32Array
  /** Trigger NPC hit/pain vocal reaction (default `true`, cooldown-throttled per NPC, #861). */
  vocal?: boolean
}

interface BoneCapsuleSpec {
  readonly bone: BoneId
  readonly com: readonly [number, number, number]
  readonly length: number
  readonly radius: number
  readonly axis: 'right' | 'up' | 'fwd'
}

/**
 * 13-bone humanoid capsule dimensions in 10 cm cells matching `engine/core/src/ragdoll.rs::standing_scaled`
 * (`tall = 1, broad = 1`), with slight silhouette padding so shoulder/limb shots register cleanly without
 * hitting bystanders.
 */
const BONE_CAPSULES: readonly BoneCapsuleSpec[] = [
  { bone: BONE.Pelvis, com: [0, 9.45, 0], length: 3.55, radius: 1.15, axis: 'right' },
  { bone: BONE.Chest, com: [0, 12.6, 0], length: 5.0, radius: 1.55, axis: 'up' },
  { bone: BONE.Head, com: [0, 16.65, 0], length: 2.9, radius: 1.15, axis: 'up' },
  { bone: BONE.UpperArmL, com: [-2.55, 12.9, 0], length: 3.8, radius: 0.8, axis: 'up' },
  { bone: BONE.ForearmL, com: [-2.55, 9.3, 0], length: 4.1, radius: 0.7, axis: 'up' },
  { bone: BONE.UpperArmR, com: [2.55, 12.9, 0], length: 3.8, radius: 0.8, axis: 'up' },
  { bone: BONE.ForearmR, com: [2.55, 9.3, 0], length: 4.1, radius: 0.7, axis: 'up' },
  { bone: BONE.ThighL, com: [-1.02, 6.75, 0], length: 4.5, radius: 0.95, axis: 'up' },
  { bone: BONE.ShinL, com: [-1.02, 2.5, 0], length: 4.0, radius: 0.8, axis: 'up' },
  { bone: BONE.FootL, com: [-1.02, 0.5, -0.55], length: 2.8, radius: 0.6, axis: 'fwd' },
  { bone: BONE.ThighR, com: [1.02, 6.75, 0], length: 4.5, radius: 0.95, axis: 'up' },
  { bone: BONE.ShinR, com: [1.02, 2.5, 0], length: 4.0, radius: 0.8, axis: 'up' },
  { bone: BONE.FootR, com: [1.02, 0.5, -0.55], length: 2.8, radius: 0.6, axis: 'fwd' },
]

/** How long a segment of somebody's own leg is, as the core has it. None for what is no leg. */
function ownLength(bone: BoneId, legs: LegMeasures): number | undefined {
  if (bone === BONE.ThighL || bone === BONE.ThighR) return legs.thigh
  if (bone === BONE.ShinL || bone === BONE.ShinR) return legs.shin
  return bone === BONE.FootL || bone === BONE.FootR ? legs.soleBehind + legs.soleAhead + 1 : undefined
}

/** Vital or weight-bearing bone bits whose severing always incapacitates an NPC. */
const LETHAL_SEVER_MASK =
  (1 << BONE.Head)
  | (1 << BONE.Chest)
  | (1 << BONE.ThighL)
  | (1 << BONE.ThighR)
  | (1 << BONE.ShinL)
  | (1 << BONE.ShinR)

function raySphereDist(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  cx: number, cy: number, cz: number,
  r: number, maxDist: number,
): number | null {
  const rx = ox - cx, ry = oy - cy, rz = oz - cz
  const b = rx * dx + ry * dy + rz * dz
  const c = rx * rx + ry * ry + rz * rz - r * r
  if (c <= 0) return 0
  if (b > 0) return null
  const disc = b * b - c
  if (disc < 0) return null
  const t = -b - Math.sqrt(disc)
  return t >= 0 && t <= maxDist ? t : null
}

/** Exact analytical ray-vs-capsule intersection distance along unit `dir` in `[0, maxDist]`, or `null` on miss. */
export function rayCapsuleDistance(
  origin: readonly [number, number, number],
  dir: readonly [number, number, number],
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  radius: number,
  maxDist: number,
): number | null {
  if (!Number.isFinite(radius) || radius <= 0 || !Number.isFinite(maxDist) || maxDist <= 0) return null
  const ox = origin[0], oy = origin[1], oz = origin[2]
  const dx = dir[0], dy = dir[1], dz = dir[2]
  const bax = b[0] - a[0], bay = b[1] - a[1], baz = b[2] - a[2]
  const lenSq = bax * bax + bay * bay + baz * baz
  if (lenSq < 1e-8) return raySphereDist(ox, oy, oz, dx, dy, dz, a[0], a[1], a[2], radius, maxDist)

  const len = Math.sqrt(lenSq)
  const invLen = 1 / len
  const ux = bax * invLen, uy = bay * invLen, uz = baz * invLen
  const oax = ox - a[0], oay = oy - a[1], oaz = oz - a[2]
  const dDotU = dx * ux + dy * uy + dz * uz
  const oaDotU = oax * ux + oay * uy + oaz * uz
  const dpx = dx - ux * dDotU, dpy = dy - uy * dDotU, dpz = dz - uz * dDotU
  const oapx = oax - ux * oaDotU, oapy = oay - uy * oaDotU, oapz = oaz - uz * oaDotU
  const qa = dpx * dpx + dpy * dpy + dpz * dpz
  const qb = oapx * dpx + oapy * dpy + oapz * dpz
  const qc = oapx * oapx + oapy * oapy + oapz * oapz - radius * radius
  if (qc <= 0 && oaDotU >= 0 && oaDotU <= len) return 0

  let best = Infinity
  if (qa > 1e-10) {
    const disc = qb * qb - qa * qc
    if (disc >= 0) {
      const tCyl = (-qb - Math.sqrt(disc)) / qa
      if (tCyl >= 0 && tCyl <= maxDist) {
        const s = oaDotU + tCyl * dDotU
        if (s >= 0 && s <= len) best = tCyl
      }
    }
  }
  const tA = raySphereDist(ox, oy, oz, dx, dy, dz, a[0], a[1], a[2], radius, Math.min(best, maxDist))
  if (tA !== null && tA < best) best = tA
  const tB = raySphereDist(ox, oy, oz, dx, dy, dz, b[0], b[1], b[2], radius, Math.min(best, maxDist))
  if (tB !== null && tB < best) best = tB
  return best <= maxDist ? best : null
}

/**
 * Resolves the closest per-bone capsule hit across standing NPCs and active ragdolls along `from + t * dir`
 * (`0 < t < reach`). Live ragdolls are tested against their actual 13-bone world transforms (skipping severed limbs).
 */
export function raycastFolkBones<T extends ShootablePerson>(
  from: readonly [number, number, number],
  dir: readonly [number, number, number],
  reach: number,
  people: Iterable<T>,
  poseLookup?: (seed: number) => RagdollRenderPose | undefined,
): BoneRayHit<T> | null {
  if (!Number.isFinite(reach) || reach <= 0) return null
  const dLen = Math.hypot(dir[0], dir[1], dir[2])
  if (!Number.isFinite(dLen) || dLen < 1e-8) return null
  const dx = dir[0] / dLen, dy = dir[1] / dLen, dz = dir[2] / dLen
  const uDir: Vec3 = [dx, dy, dz]
  const capA: Vec3 = [0, 0, 0]
  const capB: Vec3 = [0, 0, 0]

  let bestDist = reach
  let bestHit: BoneRayHit<T> | null = null

  for (const p of people) {
    if (p.own || p.inCar) continue
    const pose = poseLookup?.(p.seed) ?? p.ragdollPose
    const isRag = Boolean(pose && pose.limbs.length === BONE_COUNT)
    const cx = isRag ? pose!.pelvisPos[0] : p.at[0]
    const cy = isRag ? pose!.pelvisPos[1] : p.at[1] + 9.5 * (1 - (p.down ?? 0) * 0.75)
    const cz = isRag ? pose!.pelvisPos[2] : p.at[2]
    const broadR = isRag ? 16 : 13
    const rx = cx - from[0], ry = cy - from[1], rz = cz - from[2]
    const along = rx * dx + ry * dy + rz * dz
    if (along + broadR < 0 || along - broadR > bestDist) continue
    const perpSq = rx * rx + ry * ry + rz * rz - along * along
    if (perpSq > broadR * broadR) continue

    if (isRag) {
      const limbs = pose!.limbs, legs = pose!.legs
      for (let i = 0; i < BONE_COUNT; i++) {
        const limb = limbs[i]
        if (!limb.visible) continue
        const spec = BONE_CAPSULES[i]
        const f = limb.frame
        let ax: number, ay: number, az: number
        if (spec.axis === 'right') {
          ax = f[0]; ay = f[1]; az = f[2]
        } else if (spec.axis === 'fwd') {
          ax = -f[6]; ay = -f[7]; az = -f[8]
        } else {
          ax = f[3]; ay = f[4]; az = f[5]
        }
        const half = Math.max(0, 0.5 * ((legs && ownLength(spec.bone, legs) || spec.length) - 2 * spec.radius))
        capA[0] = limb.com[0] - ax * half
        capA[1] = limb.com[1] - ay * half
        capA[2] = limb.com[2] - az * half
        capB[0] = limb.com[0] + ax * half
        capB[1] = limb.com[1] + ay * half
        capB[2] = limb.com[2] + az * half
        const t = rayCapsuleDistance(from, uDir, capA, capB, spec.radius, bestDist)
        if (t !== null && t < bestDist) {
          bestDist = t
          bestHit = {
            person: p,
            bone: spec.bone,
            dist: t,
            pos: [from[0] + dx * t, from[1] + dy * t, from[2] + dz * t],
            alreadyRagdoll: true,
          }
        }
      }
    } else {
      const cosY = Math.cos(p.yaw), sinY = Math.sin(p.yaw)
      const down = Math.max(0, Math.min(1, p.down ?? 0))
      const pitch = down * (Math.PI * 0.5)
      const cosP = Math.cos(pitch), sinP = Math.sin(pitch)
      const footLift = down * 1.4
      for (let i = 0; i < BONE_COUNT; i++) {
        const spec = BONE_CAPSULES[i]
        let lx = spec.com[0], ly = spec.com[1], lz = spec.com[2]
        let lax = spec.axis === 'right' ? 1 : 0
        let lay = spec.axis === 'up' ? 1 : 0
        let laz = spec.axis === 'fwd' ? -1 : 0
        if (down > 0.02) {
          // Pitch standing skeleton supine when already ducking/lying from a blast shock.
          const py = ly * cosP - lz * sinP + footLift
          const pz = ly * sinP + lz * cosP
          ly = py; lz = pz
          const pay = lay * cosP - laz * sinP
          const paz = lay * sinP + laz * cosP
          lay = pay; laz = paz
        }
        // Match `ragdoll.rs::standing_scaled`: yaw = 0 faces -Z, positive yaw turns right (-yaw around +Y).
        const wx = p.at[0] + lx * cosY - lz * sinY
        const wy = p.at[1] + ly
        const wz = p.at[2] + lx * sinY + lz * cosY
        const ax = lax * cosY - laz * sinY
        const ay = lay
        const az = lax * sinY + laz * cosY
        const half = Math.max(0, 0.5 * (spec.length - 2 * spec.radius))
        capA[0] = wx - ax * half
        capA[1] = wy - ay * half
        capA[2] = wz - az * half
        capB[0] = wx + ax * half
        capB[1] = wy + ay * half
        capB[2] = wz + az * half
        const t = rayCapsuleDistance(from, uDir, capA, capB, spec.radius, bestDist)
        if (t !== null && t < bestDist) {
          bestDist = t
          bestHit = {
            person: p,
            bone: spec.bone,
            dist: t,
            pos: [from[0] + dx * t, from[1] + dy * t, from[2] + dz * t],
            alreadyRagdoll: false,
          }
        }
      }
    }
  }

  return bestHit
}

/**
 * Computes strictly directional, weapon- and bone-scaled impulse (`kg * cells/s`), cut energy, damage,
 * and knockdown/KO outcome aligned with `ragdoll.rs::apply_hit` (`knockdown_impulse = 450`).
 *
 * - Rifle: `Head`/`Chest`/`Pelvis` knock down (`>= 450`, `Head` instant KO); limbs stagger (`HitReaction`, `< 450`).
 * - Laser: light directional recoil scaled by beam `dt` with high thermal `cutEnergy` for clean limb severing.
 * - Cannon: heavy directional knockdown + KO across every bone.
 */
export function resolveShotImpact(
  bone: BoneId,
  dir: readonly [number, number, number],
  weapon: ShotWeapon,
  opts: ShotImpactOptions = {},
): ShotImpactSpec {
  const dLen = Math.hypot(dir[0], dir[1], dir[2]) || 1
  const dx = dir[0] / dLen, dy = dir[1] / dLen, dz = dir[2] / dLen
  const prevDamage = opts.prevDamage ?? 0
  const alreadyDowned = Boolean(opts.alreadyDowned)

  let mag = 0
  let cutEnergy = 0
  let damage = 0
  let fatal = false

  if (weapon === 'rifle') {
    const cal = opts.caliber ?? 1
    // Caliber tiers: 0 = 9mm SMG, 1 = 5.56/7.62 rifle, 2 = .50 hand cannon, 5 = 5.7mm AP pistol, 6 = .338 magnum sniper.
    const calScale = cal === 0 ? 0.78 : cal === 5 ? 0.88 : cal === 6 ? 1.9 : cal >= 2 ? 1.45 : 1.0
    switch (bone) {
      case BONE.Head:
        mag = 560 * calScale; damage = 1.0; fatal = true; break
      case BONE.Chest:
        mag = 500 * calScale; damage = cal === 6 ? 1.0 : 0.65; fatal = cal === 6; break
      case BONE.Pelvis:
        mag = 470 * calScale; damage = cal === 6 ? 1.0 : 0.55; fatal = cal === 6; break
      case BONE.ThighL:
      case BONE.ThighR:
        mag = 320 * calScale; damage = cal === 6 ? 0.85 : 0.35; break
      case BONE.UpperArmL:
      case BONE.UpperArmR:
        mag = 260 * calScale; damage = cal === 6 ? 0.8 : 0.28; break
      case BONE.ShinL:
      case BONE.ShinR:
        mag = 240 * calScale; damage = cal === 6 ? 0.75 : 0.25; break
      case BONE.ForearmL:
      case BONE.ForearmR:
        mag = 200 * calScale; damage = cal === 6 ? 0.7 : 0.2; break
      default: // FootL / FootR
        mag = 180 * calScale; damage = cal === 6 ? 0.65 : 0.15; break
    }
    if ((cal === 0 || cal === 5) && bone === BONE.Head) mag = Math.max(mag, 470)
    if (alreadyDowned) mag *= 0.75
  } else if (weapon === 'laser') {
    const dt = Number.isFinite(opts.dt) && (opts.dt ?? 0) > 0 ? opts.dt! : 1 / 60
    const rate = Math.min(1, Math.max(0.15, dt * 18))
    if (bone === BONE.Head) {
      mag = 260 * rate; cutEnergy = 95; damage = 1.0; fatal = true
    } else if (bone === BONE.Chest || bone === BONE.Pelvis) {
      mag = 240 * rate; cutEnergy = 130; damage = 0.55 * rate
    } else {
      mag = 175 * rate; cutEnergy = 110; damage = 0.4 * rate
    }
    if (alreadyDowned) mag *= 0.7
  } else {
    // Cannon: 80 cm steel ball at 42 m/s delivers heavy directional knockdown + instant KO.
    const center = bone === BONE.Head || bone === BONE.Chest || bone === BONE.Pelvis
    mag = center ? 950 : 780
    damage = 1.0
    fatal = true
    if (alreadyDowned) mag *= 0.7
  }

  if (prevDamage + damage >= 1.0) fatal = true
  // A fatal killing blow on a standing NPC must cross `knockdown_impulse` so they drop cleanly into `FullRagdoll`.
  if (fatal && !alreadyDowned && mag < RAGDOLL_KNOCKDOWN_IMPULSE + 30) {
    mag = RAGDOLL_KNOCKDOWN_IMPULSE + 30
  }

  return {
    bone,
    impulse: [dx * mag, dy * mag, dz * mag],
    impulseMag: mag,
    cutEnergy,
    damage,
    fatal,
    knocksDown: mag >= RAGDOLL_KNOCKDOWN_IMPULSE,
  }
}

type Reply<T> = T | Promise<T>

/** Active PD survival reflex matching `engine/core/src/ragdoll.rs::SurvivalReflex` (#601). */
export const RAGDOLL_REFLEX = {
  None: 0,
  StumbleRecovery: 1,
  BlastCover: 2,
  GrabCling: 3,
  StandingUp: 4,
} as const

export type RagdollReflexKind = (typeof RAGDOLL_REFLEX)[keyof typeof RAGDOLL_REFLEX]

/** Hand bone eligible for grab-and-cling survival anchors. */
export type GrabHandBone = typeof BONE.ForearmL | typeof BONE.ForearmR

/** Tracked per-actor PD survival reflex state in the page controller (#601). */
export interface RagdollReflexState {
  active: RagdollReflexKind
  coverUntilMs: number
  coverFrom: Vec3 | null
  grabLeft: Vec3 | null
  grabRight: Vec3 | null
}

export interface RagdollMoverCallbacks {
  /** Where they stood, facing as they faced (`yaw`, as `Person.yaw`): in the pose they were last drawn in (`drawn`, `drawnWords`), or standing. */
  ragdollSpawn(feet: Vec3, yaw: number, drawn?: Float32Array): Reply<number>
  ragdollHit(id: number, bone: BoneId, impulse: Vec3, cutEnergy: number): Reply<boolean>
  /** Optional Wave 2 hook enabling stumbling, blast cover and grabbing in `ragdoll.rs` (#601). */
  ragdollEnableReflexes?(id: number): Reply<boolean>
  /** Optional Wave 2 hook triggering a PD blast-cover crouch & head-shield pose (#601). */
  ragdollBlastCover?(id: number, blastPos: Vec3, intensity: number): Reply<boolean>
  /** Optional Wave 2 hook latching `ForearmL` / `ForearmR` onto a world anchor (#601). */
  ragdollGrab?(id: number, hand: GrabHandBone, anchorPos: Vec3): Reply<boolean>
  /** Optional Wave 2 hook releasing a latched hand anchor (#601). */
  ragdollReleaseGrab?(id: number, hand: GrabHandBone): Reply<boolean>
  /** Optional Wave 2 hook initiating dynamic prone/supine `GetUp` transition (#601). */
  ragdollStandUp?(id: number): Reply<boolean>
  /** Takes a ragdoll out of the world: whoever it was is drawn another way from here (#1405). */
  ragdollRemove?(id: number): void
  /** Optional Wave 2 hook reading live `SurvivalReflex` state directly from `core.wasm` (#601). */
  ragdollActiveReflex?(id: number): Reply<RagdollReflexKind>
  /** Notified whenever an actor's active survival reflex state changes (#601). */
  onReflexChange?(npcId: number, state: Readonly<RagdollReflexState>): void
  /** The final feet anchor is available to the NPC owner when locomotion resumes. */
  onSettled?(npcId: number, pose: RagdollRenderPose): void
  combatAudio?: Pick<CombatSound, 'bluntHit' | 'bladeStab' | 'shockwaveBoom'> & Partial<Pick<CombatSound, 'npcVocal'>>
}

export interface RagdollLiveOptions {
  /** Enable autonomous survival reflexes upon ragdoll spawn when callback is wired (default `true`). */
  enableSurvivalReflexes?: boolean
  /** Clock provider for deterministic testing (default `() => performance.now()`). */
  nowMs?: () => number
}

export type HitOrBlast = BoneId | { bone: BoneId; cutEnergy?: number } | { radius: number }
interface Actor {
  npcId: number
  ragdollId: number
  spawn: Promise<number>
  mover: RagdollMoverCallbacks
  pendingHits: number
  pose?: RagdollRenderPose
  /** Where they were made, for as long as nothing has been told of them (`middles`). */
  from?: Readonly<Vec3>
  /** Which of the core's answers last told of them (`answers`). */
  toldIn?: number
  lastLyingPose?: RagdollRenderPose
  reflex: RagdollReflexState
  damage: number
  hits: number
  ko: boolean
  lastVocalAtMs: number
  state: RagdollHealthState
  // POSE has no detached-body translations. Keep the joint frame at first observed separation.
  detached: Map<BoneId, LimbTransform>
  /** The legs the core was told to make them on. */
  readonly legs?: LegMeasures | undefined
}

function emptyReflexState(): RagdollReflexState {
  return {
    active: RAGDOLL_REFLEX.None,
    coverUntilMs: 0,
    coverFrom: null,
    grabLeft: null,
    grabRight: null,
  }
}

/** Whether somebody braces against a blast that misses them. Not whoever is getting up, from the moment their ragdoll is
 * taken out of the world: another would be made for them, and lie there once they stood. `limp` knows them before they are
 * drawn so, as a blast may come between two pictures. */
export const canBrace = (p: Pick<Person, 'seed'> & { readonly [K in 'inCar' | 'gettingUp' | 'ragdollPose']?: unknown }, ragdolls: Pick<RagdollLiveController, 'poseFor'>, limp: { has(seed: number): boolean }): boolean =>
  !p.inCar && !p.gettingUp && (Boolean(ragdolls.poseFor(p.seed)) || !p.ragdollPose && !limp.has(p.seed))

export class RagdollLiveController {
  private byNpc = new Map<number, Actor>()
  private byRagdoll = new Map<number, Actor>()
  private readonly enableSurvivalReflexes: boolean
  private readonly nowMs: () => number
  /** Where the core has been asked to throw somebody out of a car, until it answers. */
  private leaving: Readonly<Vec3> | null = null

  constructor(options: RagdollLiveOptions = {}) {
    this.enableSurvivalReflexes = options.enableSurvivalReflexes ?? true
    this.nowMs = options.nowMs ?? (() => performance.now())
  }

  get activeCount(): number {
    return this.byNpc.size
  }

  /** Where the middle of each body in the world is, as it was last told. One that is only being made is where it begins:
   * what is round it has to be there in its first step (drawn-cars.ts). The core lets go of a body half a minute after it
   * was struck, and whoever was knocked out is drawn on where they lay: they are not in the world any more. */
  middles(): Readonly<Vec3>[] {
    const at = [...this.byNpc.values()].filter((a) => a.toldIn === undefined || a.toldIn === this.answers)
      .flatMap((a) => a.pose ? [a.pose.pelvisPos] : a.from ? [a.from] : [])
    return this.leaving ? [...at, this.leaving] : at
  }

  /** The core is asked to throw somebody out there, or (null) it will not (`adopt`). */
  expect(at: Readonly<Vec3> | null): void { this.leaving = at }

  poseFor(npcId: number): RagdollRenderPose | undefined {
    return this.byNpc.get(npcId)?.pose
  }

  detachedFor(npcId: number): ReadonlyMap<BoneId, LimbTransform> | undefined {
    return this.byNpc.get(npcId)?.detached
  }

  reflexFor(npcId: number): Readonly<RagdollReflexState> | undefined {
    return this.byNpc.get(npcId)?.reflex
  }

  isKnockedOut(npcId: number): boolean {
    return this.byNpc.get(npcId)?.ko ?? false
  }

  damageOf(npcId: number): number {
    return this.byNpc.get(npcId)?.damage ?? 0
  }

  hitCountOf(npcId: number): number {
    return this.byNpc.get(npcId)?.hits ?? 0
  }

  healthStateOf(npcId: number): RagdollHealthState | undefined {
    return this.byNpc.get(npcId)?.state
  }

  private async ensureActor(
    npcId: number,
    npcPos: Readonly<Vec3>,
    mover: RagdollMoverCallbacks,
    enableReflexes = this.enableSurvivalReflexes,
    yaw = 0,
    drawn?: Float32Array,
  ): Promise<{ actor: Actor; id: number } | null> {
    const at: Vec3 = [npcPos[0], npcPos[1], npcPos[2]]
    let actor = this.byNpc.get(npcId)
    let created = false
    if (!actor) {
      actor = {
        npcId,
        from: at,
        ragdollId: 0,
        spawn: Promise.resolve(mover.ragdollSpawn(at, yaw, drawn)),
        mover,
        pendingHits: 0,
        reflex: emptyReflexState(),
        damage: 0,
        hits: 0,
        ko: false,
        lastVocalAtMs: -Infinity,
        state: 'active',
        detached: new Map(),
        legs: legsIn(drawn),
      }
      this.byNpc.set(npcId, actor)
      created = true
    }
    let id: number
    try {
      id = await actor.spawn
    } catch (error) {
      if (this.byNpc.get(npcId) === actor) this.byNpc.delete(npcId)
      throw error
    }
    if (this.byNpc.get(npcId) !== actor) return null
    if (!id) {
      this.byNpc.delete(npcId)
      return null
    }
    actor.ragdollId = id
    this.byRagdoll.set(id, actor)
    if (created && enableReflexes && !actor.ko && mover.ragdollEnableReflexes) {
      await mover.ragdollEnableReflexes(id)
    }
    return { actor, id }
  }

  /** Takes on someone the core threw out of a vehicle (#1405): `ragdollId` is theirs, and they get up by themselves. */
  adopt(npcId: number, ragdollId: number, mover: RagdollMoverCallbacks): void {
    this.forget(npcId)
    const actor: Actor = {
      npcId, ragdollId, spawn: Promise.resolve(ragdollId), mover, pendingHits: 0, reflex: emptyReflexState(),
      damage: 0, hits: 0, ko: false, lastVocalAtMs: -Infinity, state: 'downed', detached: new Map(),
      ...this.leaving && { from: this.leaving },
    }
    this.leaving = null
    this.byNpc.set(npcId, actor)
    this.byRagdoll.set(ragdollId, actor)
  }

  private setActiveReflex(actor: Actor, next: RagdollReflexKind): void {
    if (actor.reflex.active === next) return
    actor.reflex.active = next
    actor.mover.onReflexChange?.(actor.npcId, actor.reflex)
  }

  /** Use a bone for a blunt hit, a bone and cut energy for a blade, or a radius for a blast. */
  async onHitOrBlast(
    npcId: number,
    npcPos: Readonly<Vec3>,
    impulse: Readonly<Vec3>,
    boneOrRadius: HitOrBlast,
    mover: RagdollMoverCallbacks,
    opts?: HitOptions,
  ): Promise<boolean> {
    const at: Vec3 = [...npcPos], push: Vec3 = [...impulse]
    const wantReflexes = (opts?.enableReflexes ?? this.enableSurvivalReflexes) && !opts?.ko
    const resolved = await this.ensureActor(npcId, at, mover, wantReflexes, opts?.yaw, opts?.drawn)
    if (!resolved) return false
    const { actor, id } = resolved
    const target = typeof boneOrRadius === 'number' ? { bone: boneOrRadius } : boneOrRadius
    const bone = 'bone' in target ? target.bone : BONE.Chest
    const cut = 'cutEnergy' in target ? target.cutEnergy ?? 0 : 0
    actor.pendingHits++
    try {
      if (!await mover.ragdollHit(id, bone, push, cut) || this.byNpc.get(npcId) !== actor) return false
    } finally {
      actor.pendingHits--
    }
    const wasKo = actor.ko
    actor.hits++
    actor.damage += opts?.damage ?? 0
    const impMag = Math.hypot(push[0], push[1], push[2])
    if (opts?.ko || actor.damage >= 1.0) {
      actor.ko = true
      actor.state = 'ko'
    } else if (impMag >= RAGDOLL_KNOCKDOWN_IMPULSE || actor.state === 'downed') {
      actor.state = 'downed'
    } else if (actor.state === 'active') {
      actor.state = 'staggered'
    }
    const audio = mover.combatAudio
    if ('radius' in target) audio?.shockwaveBoom({ at, radius: target.radius })
    else if (cut > 0) audio?.bladeStab({ at, material: 'flesh' })
    else if (!opts?.suppressBlunt) audio?.bluntHit({ at, material: 'flesh' })
    if (opts?.vocal !== false && !wasKo && audio?.npcVocal) {
      const nowMs = this.nowMs()
      if (nowMs - actor.lastVocalAtMs >= 550) {
        actor.lastVocalAtMs = nowMs
        const pain = actor.state === 'downed' || (actor.ko && bone !== BONE.Head) || impMag >= RAGDOLL_KNOCKDOWN_IMPULSE || actor.hits >= 2 || 'radius' in target || cut > 0
        audio.npcVocal({ at, seed: npcId, kind: pain ? 'pain' : 'hit' })
      }
    }
    return true
  }

  /** Triggers a PD blast-cover survival pose for an NPC near a detonation (#601). */
  async onNearbyBlast(
    npcId: number,
    npcPos: Readonly<Vec3>,
    blastPos: Readonly<Vec3>,
    intensity: number,
    mover: RagdollMoverCallbacks,
    yaw?: number,
  ): Promise<boolean> {
    if (!Number.isFinite(intensity) || intensity <= 0) return false
    const clamped = Math.min(1, Math.max(0.15, intensity))
    const resolved = await this.ensureActor(npcId, npcPos, mover, undefined, yaw)
    if (!resolved) return false
    const { actor, id } = resolved
    const from: Vec3 = [blastPos[0], blastPos[1], blastPos[2]]
    const durationMs = Math.round((450 + 750 * clamped))
    actor.reflex.coverFrom = from
    actor.reflex.coverUntilMs = Math.max(actor.reflex.coverUntilMs, this.nowMs() + durationMs)
    this.setActiveReflex(actor, RAGDOLL_REFLEX.BlastCover)
    if (mover.ragdollBlastCover) {
      const ok = await mover.ragdollBlastCover(id, from, clamped)
      if (!ok || this.byNpc.get(npcId) !== actor) return false
    }
    return true
  }

  /** Latches an active ragdoll's hand (`ForearmL` or `ForearmR`) to a world grab anchor (#601). */
  async requestGrab(npcId: number, hand: GrabHandBone, anchorPos: Readonly<Vec3>): Promise<boolean> {
    const actor = this.byNpc.get(npcId)
    if (!actor || !actor.ragdollId) return false
    const pos: Vec3 = [anchorPos[0], anchorPos[1], anchorPos[2]]
    if (actor.mover.ragdollGrab) {
      const ok = await actor.mover.ragdollGrab(actor.ragdollId, hand, pos)
      if (!ok || this.byNpc.get(npcId) !== actor) return false
    }
    if (hand === BONE.ForearmL) actor.reflex.grabLeft = pos
    else actor.reflex.grabRight = pos
    this.setActiveReflex(actor, RAGDOLL_REFLEX.GrabCling)
    return true
  }

  /** Releases a previously latched hand anchor on an active ragdoll (#601). */
  async releaseGrab(npcId: number, hand: GrabHandBone): Promise<boolean> {
    const actor = this.byNpc.get(npcId)
    if (!actor || !actor.ragdollId) return false
    if (actor.mover.ragdollReleaseGrab) {
      await actor.mover.ragdollReleaseGrab(actor.ragdollId, hand)
    }
    if (hand === BONE.ForearmL) actor.reflex.grabLeft = null
    else actor.reflex.grabRight = null
    if (!actor.reflex.grabLeft && !actor.reflex.grabRight && actor.reflex.active === RAGDOLL_REFLEX.GrabCling) {
      this.setActiveReflex(actor, RAGDOLL_REFLEX.None)
    }
    return true
  }

  /** Explicitly triggers a dynamic prone/supine stand-up recovery transition (#601). Refused once KO'd (#859). */
  async requestStandUp(npcId: number): Promise<boolean> {
    const actor = this.byNpc.get(npcId)
    if (!actor || !actor.ragdollId || actor.ko) return false
    this.setActiveReflex(actor, RAGDOLL_REFLEX.StandingUp)
    if (actor.mover.ragdollStandUp) {
      const ok = await actor.mover.ragdollStandUp(actor.ragdollId)
      if (!ok || this.byNpc.get(npcId) !== actor) return false
    }
    return true
  }

  /** The seconds the core has stepped, as its answers told them. */
  private stepped = 0
  /** How many answers told of the ragdolls. Each tells of every one that the core has. */
  private answers = 0

  /** `seconds`: how far the core went on in the answer that brought these. */
  ingestPoses(poses: readonly RagdollPoseRecord[], seconds = 0): void {
    const now = this.nowMs()
    this.stepped += Math.min(seconds, RAGDOLL_MOST_SECONDS)
    this.answers++
    for (const record of poses) {
      const actor = this.byRagdoll.get(record.id)
      if (!actor) continue
      actor.toldIn = this.answers
      // The upright spawn can precede the hit. A recovered intact non-KO person can resume their route.
      if (record.mode === RAGDOLL_MODE.Locomotion && !record.missingLimbs && !actor.ko && (!actor.pose || actor.pendingHits)) continue
      const pose = poseToLimbTransforms(record, { legs: actor.legs })
      if (this.stepped > 0) pose.toldAt = this.stepped
      if ((record.missingLimbs & LETHAL_SEVER_MASK) !== 0) {
        actor.ko = true
        actor.state = 'ko'
      }
      if (!actor.ko && record.mode === RAGDOLL_MODE.Locomotion && !record.missingLimbs) {
        this.setActiveReflex(actor, RAGDOLL_REFLEX.None)
        this.byNpc.delete(actor.npcId)
        this.byRagdoll.delete(record.id)
        actor.mover.onSettled?.(actor.npcId, pose)
        continue
      }
      for (const cap of pose.stumpCaps) {
        if (!actor.detached.has(cap.severedBone)) actor.detached.set(cap.severedBone, pose.limbs[cap.severedBone])
      }
      if (actor.ko) {
        if (record.mode === RAGDOLL_MODE.FullRagdoll) {
          actor.lastLyingPose = pose
          actor.pose = pose
        } else if (actor.lastLyingPose && (record.mode === RAGDOLL_MODE.GetUp || record.mode === RAGDOLL_MODE.Locomotion)) {
          // A KO'd NPC never pops back upright even if prior survival reflexes try to stand them up.
          actor.pose = actor.lastLyingPose
        } else {
          actor.pose = pose
        }
        this.setActiveReflex(actor, RAGDOLL_REFLEX.None)
        continue
      }

      if (record.mode === RAGDOLL_MODE.FullRagdoll) {
        actor.lastLyingPose = pose
        if (actor.state !== 'downed') actor.state = 'downed'
      } else if (record.mode === RAGDOLL_MODE.HitReaction && actor.state === 'active') {
        actor.state = 'staggered'
      }

      if (record.mode === RAGDOLL_MODE.GetUp) {
        this.setActiveReflex(actor, RAGDOLL_REFLEX.StandingUp)
      } else if (actor.reflex.grabLeft || actor.reflex.grabRight) {
        this.setActiveReflex(actor, RAGDOLL_REFLEX.GrabCling)
      } else if (actor.reflex.coverUntilMs > now) {
        this.setActiveReflex(actor, RAGDOLL_REFLEX.BlastCover)
      } else {
        if (actor.reflex.active === RAGDOLL_REFLEX.BlastCover) {
          actor.reflex.coverFrom = null
          this.setActiveReflex(actor, RAGDOLL_REFLEX.None)
        }
      }
      actor.pose = pose
    }
  }

  /** Queries `core.wasm` for the actor's live `SurvivalReflex` discriminant and syncs local state (#601). */
  async syncActiveReflex(npcId: number): Promise<RagdollReflexKind> {
    const actor = this.byNpc.get(npcId)
    if (!actor || !actor.ragdollId) return RAGDOLL_REFLEX.None
    if (!actor.mover.ragdollActiveReflex) return actor.reflex.active
    const live = await actor.mover.ragdollActiveReflex(actor.ragdollId)
    if (this.byNpc.get(npcId) === actor) this.setActiveReflex(actor, live)
    return live
  }

  /** Forget someone's ragdoll once they are no longer drawn as it lies: the mover lets a ragdoll go 30 s after it
   * was last struck (bodies.rs `RAGDOLL_RETIRE`), so the next blow makes them a new one where they are. */
  forget(npcId: number): void {
    const actor = this.byNpc.get(npcId)
    if (!actor) return
    this.byNpc.delete(npcId)
    for (const [id, a] of this.byRagdoll) if (a === actor) this.byRagdoll.delete(id)
  }

  /** Takes someone's ragdoll out of the world and forgets it: they are drawn another way from here (#1405). Only
   * forgotten, it lay there unseen for half a minute, for a car to hit. */
  release(npcId: number): void {
    const actor = this.byNpc.get(npcId)
    this.forget(npcId)
    if (!actor) return
    if (actor.ragdollId) actor.mover.ragdollRemove?.(actor.ragdollId)
    // Still being made, it goes as soon as it is there: nobody would know of it.
    else void actor.spawn.then((id) => { if (id) actor.mover.ragdollRemove?.(id) }, () => {})
  }

  /** Pushes someone who lies there, by the hips (kg cells a second). It hurts nobody. */
  nudge(npcId: number, push: Readonly<Vec3>): void {
    const actor = this.byNpc.get(npcId)
    if (actor?.ragdollId) void actor.mover.ragdollHit(actor.ragdollId, BONE.Pelvis, [...push], 0)
  }

  /** Takes so much of the motion (kg cells a second) from somebody's whole body, every bone alike. By the hips alone the
   * rest of them was flung on round it. */
  slow(npcId: number, push: Readonly<Vec3>): void {
    const actor = this.byNpc.get(npcId)
    if (!actor?.ragdollId) return
    for (let bone = 0; bone < BONE_COUNT; bone++) {
      const share = BONE_KG[bone] / RAGDOLL_KG
      void actor.mover.ragdollHit(actor.ragdollId, bone as BoneId, [push[0] * share, push[1] * share, push[2] * share], 0)
    }
  }

  /** Forget mappings and pending spawns when the mover forgets the world. */
  clear(): void {
    this.byNpc.clear()
    this.byRagdoll.clear()
  }
}

/** Subset of `core.wasm` exports used by `createWasmRagdollCallbacks` (#601). */
import type { CoreFullExports } from './core-abi.d.ts'

export type RagdollWasmCore =
  Pick<CoreFullExports, 'ragdoll_spawn' | 'ragdoll_hit'> &
  Partial<Pick<
    CoreFullExports,
    | 'ragdoll_enable_reflexes' | 'ragdoll_blast_cover' | 'ragdoll_try_grab'
    | 'ragdoll_release_grab' | 'ragdoll_stand_up' | 'ragdoll_active_reflex' | 'ragdoll_spawn_drawn' | 'edits_room' | 'memory'
  >>

function toReflexKind(code: number): RagdollReflexKind {
  switch (code) {
    case 1: return RAGDOLL_REFLEX.StumbleRecovery
    case 2: return RAGDOLL_REFLEX.BlastCover
    case 3: return RAGDOLL_REFLEX.GrabCling
    case 4: return RAGDOLL_REFLEX.StandingUp
    default: return RAGDOLL_REFLEX.None
  }
}

/** Creates a `RagdollMoverCallbacks` adapter directly bound to a loaded `core.wasm` instance (#601). */
export function createWasmRagdollCallbacks(
  core: RagdollWasmCore,
  opts: Pick<RagdollMoverCallbacks, 'onReflexChange' | 'onSettled' | 'combatAudio'> = {},
): RagdollMoverCallbacks {
  return {
    ...opts,
    ragdollSpawn: (feet, yaw, drawn) => {
      if (!drawn || !core.ragdoll_spawn_drawn || !core.edits_room || !core.memory) return core.ragdoll_spawn(feet[0], feet[1], feet[2], yaw)
      // The room first, then the memory: making room may grow it.
      const room = core.edits_room(drawn.length)
      new Float32Array(core.memory.buffer, room, drawn.length).set(drawn)
      return core.ragdoll_spawn_drawn(feet[0], feet[1], feet[2], yaw, drawn.length)
    },
    ragdollHit: (id, bone, impulse, cutEnergy) => core.ragdoll_hit(id, bone, impulse[0], impulse[1], impulse[2], cutEnergy) !== 0,
    ragdollEnableReflexes: (id) => (core.ragdoll_enable_reflexes ? core.ragdoll_enable_reflexes(id) !== 0 : false),
    ragdollBlastCover: (id, blastPos, intensity) =>
      core.ragdoll_blast_cover ? core.ragdoll_blast_cover(id, blastPos[0], blastPos[1], blastPos[2], intensity) !== 0 : false,
    ragdollGrab: (id, hand, anchorPos) =>
      core.ragdoll_try_grab ? core.ragdoll_try_grab(id, hand, anchorPos[0], anchorPos[1], anchorPos[2]) !== 0 : false,
    ragdollReleaseGrab: (id, hand) =>
      core.ragdoll_release_grab ? core.ragdoll_release_grab(id, hand) !== 0 : false,
    ragdollStandUp: (id) => (core.ragdoll_stand_up ? core.ragdoll_stand_up(id) !== 0 : false),
    ragdollActiveReflex: (id) => (core.ragdoll_active_reflex ? toReflexKind(core.ragdoll_active_reflex(id)) : RAGDOLL_REFLEX.None),
  }
}
