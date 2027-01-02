// People struck by a shot, a blast or a passing car: they go limp as ragdolls (at most `LIMP_MOST`, the longest
// knocked out making room), take the damage of where they were struck, and the police hear of it.
import type { Person } from '../../../../../engine/page/people.ts'
import { isPoliceSeed } from '../../../src/police.ts'
import type {
  BoneRayHit,
  HitOptions,
  HitOrBlast,
  ShotWeapon,
} from '../../../../../engine/page/ragdoll-live.ts'
import { M } from '../../../../../engine/page/main/types.ts'
import { createRagdollSweep } from '../../../../../engine/page/ragdoll-pedestrian.ts'
import { drawnWords } from '../../../../../engine/page/ragdoll-bridge.ts'

import { RAGDOLL_KNOCKDOWN_IMPULSE, type RagdollMoverCallbacks } from '../../../../../engine/page/ragdoll-live.ts'
import type { CombatSpellsDeps, LimpEntry } from './combat-spells.ts'
import { unitV, type V3 } from './combat-vec.ts'
import type { FolkRise } from './folk-rise.ts'

/** The most people down at once. */
export const LIMP_MOST = 12
/** How long a non-KO ragdoll may lie before it is retired if unable to get up (s, sim clock), and how far away a KO'd ragdoll must be before retiring (cells). */
export const LIMP_LONGEST = 25
export const KO_RETIRE_DIST = 600

export interface FolkKnockbackContext {
  readonly deps: CombatSpellsDeps
  /** Who is limp now, by seed: the controller's, which also ages and draws them. */
  readonly limp: Map<number, LimpEntry>
  /** Whoever of them is getting up again, and can be struck again (folk-rise.ts). */
  readonly folkRise: Pick<FolkRise, 'rises' | 'stop'>
  /** The ragdoll controller as it is now (a lost device brings a new one). */
  readonly ragdolls: () => CombatSpellsDeps['ragdolls']
  /** How a struck body asks the mover for its ragdoll. */
  readonly limbs: RagdollMoverCallbacks
  readonly markShot: (weapon: ShotWeapon, headshot: boolean) => void
  readonly emitGunshotShock: (at: readonly number[], radius: number) => void
}

export function createFolkKnockback({ deps, limp, folkRise, ragdolls: getRagdolls, limbs, markShot, emitGunshotShock }: FolkKnockbackContext) {
  const {
    far,
    query,
    view,
    folkSeen,
    shotFolkSeeds,
    blockIfShielded,
    getPoliceFeat,
    getGroundTrails,
    groundUnder,
    raycastFolkBones,
    resolveShotImpact,
    drawnBody,
    BONE,
    RAGDOLL_MODE,
  } = deps
  let limpToken = 0

  const localRagdolls = !far && query.get('ragdolls') !== '0'
  /** Ensures a slot is free for `seed`, evicting the oldest/farthest KO'd ragdoll if at cap (`LIMP_MOST`). */
  const ensureLimpSlot = (seed: number): boolean => {
    if (limp.has(seed) || limp.size < LIMP_MOST) return true
    const eye = view().eye
    let evictSeed: number | null = null
    let evictScore = -Infinity
    for (const [s, e] of limp) {
      if (!e.ko && e.age <= LIMP_LONGEST) continue
      const d = Math.hypot(e.at[0] - eye[0], e.at[2] - eye[2])
      const score = (d > 200 ? 10_000 : 0) + e.age * 10 + d
      if (score > evictScore) { evictScore = score; evictSeed = s }
    }
    if (evictSeed === null) return false
    limp.delete(evictSeed)
    getRagdolls().release(evictSeed)
    return true
  }

  const knockPerson = (p: Person, impulse: V3, hit: HitOrBlast, opts?: HitOptions) => {
    const seed = p.seed, existing = limp.get(seed), poseNow = getRagdolls().poseFor(seed)
    const out = existing?.ko || getRagdolls().isKnockedOut(seed)
    // If a KO'd ragdoll lay there for some 30 s, when the core lets it go (`RAGDOLL_RETIRE`), a follow-up shot makes a new one where it lies.
    // (Taken out, and not only forgotten: what else struck it since had the core keep it, and the new one was made into it.)
    if (existing && existing.age >= 29) {
      // A new one is made on its feet. One too weak to fell it would leave them standing.
      if (out && poseNow && Math.hypot(...impulse) < RAGDOLL_KNOCKDOWN_IMPULSE) return
      getRagdolls().release(seed)
    }
    const token = ++limpToken
    folkRise.stop(seed)
    const spawnAt: V3 = poseNow ? [poseNow.feetPos[0], poseNow.feetPos[1], poseNow.feetPos[2]] : [p.at[0], p.at[1], p.at[2]]
    const entry: LimpEntry = {
      age: 0,
      ko: Boolean(opts?.ko || out),
      token,
      at: poseNow ? [poseNow.pelvisPos[0], poseNow.pelvisPos[1], poseNow.pelvisPos[2]] : [p.at[0], p.at[1] + 9, p.at[2]],
    }
    limp.set(seed, entry)
    // The pose they fall from: the one they were last drawn in, going as they went.
    const body = drawnBody?.(seed), drawn = body ? drawnWords(body, spawnAt) : undefined
    const failed = () => { if (limp.get(seed)?.token === token && !getRagdolls().poseFor(seed)) limp.delete(seed) }
    void getRagdolls().onHitOrBlast(seed, spawnAt, impulse, hit, limbs, { ...opts, ...out && { ko: true, vocal: false }, yaw: poseNow?.yaw ?? p.yaw, drawn }).then((done) => {
      if (!done) { failed(); return }
      const cur = limp.get(seed)
      if (cur && getRagdolls().isKnockedOut(seed)) cur.ko = true
    }, failed)
  }

  /** What somebody lay or stood on as they got up is gone (folk-rise.ts): they fall from how they are drawn. Nobody struck
   * them. The push is down, the way they go anyway, and just enough for the core to have them limp at once: any less and it
   * would hold them up as somebody who staggers. */
  const fall = (seed: number) => {
    const p = folkSeen.get(seed)
    if (p) knockPerson(p, [0, -RAGDOLL_KNOCKDOWN_IMPULSE, 0], BONE.Pelvis, { enableReflexes: false, suppressBlunt: true, vocal: false })
    else limp.delete(seed)
  }

  /** The police hear that one of theirs was struck, now limp. An officer who is down for good does not get up again. */
  const strikeOfficer = (seed: number, damage: number, fatal: boolean) => {
    const policeFeat = getPoliceFeat()
    policeFeat?.onOfficerHit(seed, damage, fatal)
    const entry = limp.get(seed)
    if (entry && policeFeat?.officerDown(seed)) entry.ko = true
  }

  const knockByVehicle = (p: Person, impulse: V3) => {
    if ((!limp.has(p.seed) || folkRise.rises(p.seed)) && !blockIfShielded() && ensureLimpSlot(p.seed)) {
      knockPerson(p, impulse, BONE.Pelvis)
      if (isPoliceSeed(p.seed)) strikeOfficer(p.seed, 90, true)
      else getPoliceFeat()?.reportCrime('assault_civilian', [p.at[0], p.at[1], p.at[2]])
    }
  }

  /** Somebody slid into them slowly: they stumble, and it is no crime. */
  const stumbleBy = (p: Person, impulse: V3) => {
    if (!limp.has(p.seed) && !blockIfShielded() && ensureLimpSlot(p.seed)) knockPerson(p, impulse, BONE.ThighL)
  }

  /** People within `radius` of a place go limp, thrown out from it (`power`: their speed, cells a second); with `cut`, a blade's. */
  const knock = (at: readonly number[], radius: number, power: number, cutEnergy = 0) => {
    if (!localRagdolls || blockIfShielded()) return
    for (const p of folkSeen.values()) {
      if (p.inCar) continue
      const poseNow = getRagdolls().poseFor(p.seed)
      const cx = poseNow ? poseNow.pelvisPos[0] : p.at[0]
      const cy = poseNow ? poseNow.pelvisPos[1] : p.at[1] + 9
      const cz = poseNow ? poseNow.pelvisPos[2] : p.at[2]
      const o = [cx - at[0], cy - at[1], cz - at[2]], d = Math.hypot(o[0], o[1], o[2])
      if (d > radius) continue
      if (!ensureLimpSlot(p.seed)) return
      const k = power * 70 * (1 - d / radius) ** 0.5, w = unitV([o[0], Math.abs(o[1]) + d * 0.6 + 1, o[2]])
      knockPerson(p, [w[0] * k, w[1] * k, w[2] * k], cutEnergy > 0 ? { bone: BONE.Chest, cutEnergy } : { radius: radius / M })
      if (isPoliceSeed(p.seed)) strikeOfficer(p.seed, cutEnergy > 0 ? 120 : Math.round(power * 2), cutEnergy > 0 || power >= 35)
    }
  }

  const applyFolkShot = (
    hit: BoneRayHit<Person>,
    dir: readonly [number, number, number],
    weapon: ShotWeapon,
    opts?: { caliber?: number; dt?: number },
  ): BoneRayHit<Person> | null => {
    if (!localRagdolls || blockIfShielded() || !ensureLimpSlot(hit.person.seed)) return null
    shotFolkSeeds.add(hit.person.seed)
    const poseNow = getRagdolls().poseFor(hit.person.seed)
    const alreadyDowned = hit.alreadyRagdoll && (poseNow?.mode === RAGDOLL_MODE.FullRagdoll || getRagdolls().isKnockedOut(hit.person.seed))
    const impact = resolveShotImpact(hit.bone, dir, weapon, {
      caliber: opts?.caliber,
      dt: opts?.dt,
      alreadyDowned,
      prevDamage: getRagdolls().damageOf(hit.person.seed),
    })
    const target: HitOrBlast = impact.cutEnergy > 0 ? { bone: impact.bone, cutEnergy: impact.cutEnergy } : impact.bone
    knockPerson(hit.person, impact.impulse, target, { damage: impact.damage, ko: impact.fatal, enableReflexes: false, suppressBlunt: weapon === 'rifle' })
    const gt = getGroundTrails?.()
    if (gt) {
      const gx = hit.pos[0], gz = hit.pos[2]
      const gy = groundUnder(gx, hit.pos[1] + 6, gz)
      gt.stampCombatStain([gx, gy, gz], impact.fatal || impact.cutEnergy > 0 ? 4.8 : 3.2, impact.fatal ? 0.95 : 0.78)
    }
    if (isPoliceSeed(hit.person.seed)) {
      strikeOfficer(hit.person.seed, Math.max(25, Math.round(impact.damage * 100)), impact.fatal || hit.bone === BONE.Head)
    } else {
      getPoliceFeat()?.reportCrime('assault_civilian', hit.pos)
    }
    markShot(weapon, hit.bone === BONE.Head)
    if (hit.dist > 80) emitGunshotShock(hit.pos, weapon === 'cannon' ? 28 : weapon === 'laser' ? 14 : 20)
    return hit
  }

  /** Laser and cannon still sample the per-bone shapes along each segment they travel. */
  const shootFolk = (
    from: readonly [number, number, number],
    dir: readonly [number, number, number],
    reach: number,
    weapon: ShotWeapon,
    opts?: { caliber?: number; dt?: number },
  ): BoneRayHit<Person> | null => {
    if (!localRagdolls) return null
    const hit = raycastFolkBones(from, dir, reach, folkSeen.values(), (seed) => getRagdolls().poseFor(seed))
    return hit ? applyFolkShot(hit, dir, weapon, opts) : null
  }

  const sweep = createRagdollSweep(getRagdolls, folkSeen, limp, knockByVehicle, stumbleBy)
  const sweepRagdolls = (player: number) => { if (localRagdolls) sweep(player) }

  return { sweepRagdolls, localRagdolls, knockByVehicle, knock, fall, applyFolkShot, shootFolk }
}
