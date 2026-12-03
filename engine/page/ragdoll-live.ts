// Associates street residents with the solver's own ragdoll identifiers (#166).
import {
  BONE, RAGDOLL_MODE, poseToLimbTransforms, type BoneId, type LimbTransform,
  type RagdollPoseRecord, type RagdollRenderPose, type Vec3,
} from './ragdoll-bridge.ts'
import type { CombatSound } from './sound/combat.ts'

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
  settledSinceMs: number | null
  standUpRequested: boolean
}

export interface RagdollMoverCallbacks {
  ragdollSpawn(feet: Vec3): Reply<number>
  ragdollHit(id: number, bone: BoneId, impulse: Vec3, cutEnergy: number): Reply<boolean>
  /** Optional Wave 2 hook enabling autonomous PD survival reflexes in `ragdoll.rs` (#601). */
  ragdollEnableReflexes?(id: number): Reply<boolean>
  /** Optional Wave 2 hook triggering a PD blast-cover crouch & head-shield pose (#601). */
  ragdollBlastCover?(id: number, blastPos: Vec3, intensity: number): Reply<boolean>
  /** Optional Wave 2 hook latching `ForearmL` / `ForearmR` onto a world anchor (#601). */
  ragdollGrab?(id: number, hand: GrabHandBone, anchorPos: Vec3): Reply<boolean>
  /** Optional Wave 2 hook releasing a latched hand anchor (#601). */
  ragdollReleaseGrab?(id: number, hand: GrabHandBone): Reply<boolean>
  /** Optional Wave 2 hook initiating dynamic prone/supine `GetUp` transition (#601). */
  ragdollStandUp?(id: number): Reply<boolean>
  /** Optional Wave 2 hook reading live `SurvivalReflex` state directly from `core.wasm` (#601). */
  ragdollActiveReflex?(id: number): Reply<RagdollReflexKind>
  /** Notified whenever an actor's active survival reflex state changes (#601). */
  onReflexChange?(npcId: number, state: Readonly<RagdollReflexState>): void
  /** The final feet anchor is available to the NPC owner when locomotion resumes. */
  onSettled?(npcId: number, pose: RagdollRenderPose): void
  combatAudio?: Pick<CombatSound, 'bluntHit' | 'bladeStab' | 'shockwaveBoom'>
}

export interface RagdollLiveOptions {
  /** Enable autonomous survival reflexes upon ragdoll spawn when callback is wired (default `true`). */
  enableSurvivalReflexes?: boolean
  /** When set (`> 0`), requests `ragdollStandUp` once an intact `FullRagdoll` stays calm for this long (ms). */
  autoStandUpDelayMs?: number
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
  lastPelvis?: Vec3
  reflex: RagdollReflexState
  // POSE has no detached-body translations. Keep the joint frame at first observed separation.
  detached: Map<BoneId, LimbTransform>
}

function emptyReflexState(): RagdollReflexState {
  return {
    active: RAGDOLL_REFLEX.None,
    coverUntilMs: 0,
    coverFrom: null,
    grabLeft: null,
    grabRight: null,
    settledSinceMs: null,
    standUpRequested: false,
  }
}

export class RagdollLiveController {
  private byNpc = new Map<number, Actor>()
  private byRagdoll = new Map<number, Actor>()
  private readonly enableSurvivalReflexes: boolean
  private readonly autoStandUpDelayMs: number
  private readonly nowMs: () => number

  constructor(options: RagdollLiveOptions = {}) {
    this.enableSurvivalReflexes = options.enableSurvivalReflexes ?? true
    this.autoStandUpDelayMs = options.autoStandUpDelayMs ?? 0
    this.nowMs = options.nowMs ?? (() => performance.now())
  }

  poseFor(npcId: number): RagdollRenderPose | undefined {
    return this.byNpc.get(npcId)?.pose
  }

  detachedFor(npcId: number): ReadonlyMap<BoneId, LimbTransform> | undefined {
    return this.byNpc.get(npcId)?.detached
  }

  reflexFor(npcId: number): Readonly<RagdollReflexState> | undefined {
    return this.byNpc.get(npcId)?.reflex
  }

  private async ensureActor(npcId: number, npcPos: Readonly<Vec3>, mover: RagdollMoverCallbacks): Promise<{ actor: Actor; id: number } | null> {
    const at: Vec3 = [npcPos[0], npcPos[1], npcPos[2]]
    let actor = this.byNpc.get(npcId)
    let created = false
    if (!actor) {
      actor = {
        npcId,
        ragdollId: 0,
        spawn: Promise.resolve(mover.ragdollSpawn(at)),
        mover,
        pendingHits: 0,
        reflex: emptyReflexState(),
        detached: new Map(),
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
    if (created && this.enableSurvivalReflexes && mover.ragdollEnableReflexes) {
      await mover.ragdollEnableReflexes(id)
    }
    return { actor, id }
  }

  private setActiveReflex(actor: Actor, next: RagdollReflexKind): void {
    if (actor.reflex.active === next) return
    actor.reflex.active = next
    actor.mover.onReflexChange?.(actor.npcId, actor.reflex)
  }

  /** Use a bone for a blunt hit, a bone and cut energy for a blade, or a radius for a blast. */
  async onHitOrBlast(npcId: number, npcPos: Readonly<Vec3>, impulse: Readonly<Vec3>, boneOrRadius: HitOrBlast, mover: RagdollMoverCallbacks): Promise<boolean> {
    const at: Vec3 = [...npcPos], push: Vec3 = [...impulse]
    const resolved = await this.ensureActor(npcId, at, mover)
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
    actor.reflex.settledSinceMs = null
    actor.reflex.standUpRequested = false
    const audio = mover.combatAudio
    if ('radius' in target) audio?.shockwaveBoom({ at, radius: target.radius })
    else if (cut > 0) audio?.bladeStab({ at, material: 'flesh' })
    else audio?.bluntHit({ at, material: 'flesh' })
    return true
  }

  /** Triggers a PD blast-cover survival pose for an NPC near a detonation (#601). */
  async onNearbyBlast(
    npcId: number,
    npcPos: Readonly<Vec3>,
    blastPos: Readonly<Vec3>,
    intensity: number,
    mover: RagdollMoverCallbacks,
  ): Promise<boolean> {
    if (!Number.isFinite(intensity) || intensity <= 0) return false
    const clamped = Math.min(1, Math.max(0.15, intensity))
    const resolved = await this.ensureActor(npcId, npcPos, mover)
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
    actor.reflex.settledSinceMs = null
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

  /** Explicitly triggers a dynamic prone/supine stand-up recovery transition (#601). */
  async requestStandUp(npcId: number): Promise<boolean> {
    const actor = this.byNpc.get(npcId)
    if (!actor || !actor.ragdollId) return false
    actor.reflex.standUpRequested = true
    this.setActiveReflex(actor, RAGDOLL_REFLEX.StandingUp)
    if (actor.mover.ragdollStandUp) {
      const ok = await actor.mover.ragdollStandUp(actor.ragdollId)
      if (!ok || this.byNpc.get(npcId) !== actor) return false
    }
    return true
  }

  ingestPoses(poses: readonly RagdollPoseRecord[]): void {
    const now = this.nowMs()
    for (const record of poses) {
      const actor = this.byRagdoll.get(record.id)
      if (!actor) continue
      // The upright spawn can precede the hit. A recovered intact person can resume their route.
      if (record.mode === RAGDOLL_MODE.Locomotion && !record.missingLimbs && (!actor.pose || actor.pendingHits)) continue
      const pose = poseToLimbTransforms(record)
      if (record.mode === RAGDOLL_MODE.Locomotion && !record.missingLimbs) {
        this.setActiveReflex(actor, RAGDOLL_REFLEX.None)
        this.byNpc.delete(actor.npcId)
        this.byRagdoll.delete(record.id)
        actor.mover.onSettled?.(actor.npcId, pose)
        continue
      }
      for (const cap of pose.stumpCaps) {
        if (!actor.detached.has(cap.severedBone)) actor.detached.set(cap.severedBone, pose.limbs[cap.severedBone])
      }
      const prev = actor.lastPelvis
      const pel = record.pelvisPos
      const moved = prev
        ? Math.hypot(pel[0] - prev[0], pel[1] - prev[1], pel[2] - prev[2])
        : Number.POSITIVE_INFINITY
      actor.lastPelvis = [pel[0], pel[1], pel[2]]

      if (record.mode === RAGDOLL_MODE.GetUp) {
        actor.reflex.settledSinceMs = null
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
        if (
          this.autoStandUpDelayMs > 0
          && record.mode === RAGDOLL_MODE.FullRagdoll
          && !record.missingLimbs
          && !actor.reflex.standUpRequested
          && actor.mover.ragdollStandUp
        ) {
          if (moved < 0.15) {
            if (actor.reflex.settledSinceMs === null) {
              actor.reflex.settledSinceMs = now
            } else if (now - actor.reflex.settledSinceMs >= this.autoStandUpDelayMs) {
              actor.reflex.standUpRequested = true
              this.setActiveReflex(actor, RAGDOLL_REFLEX.StandingUp)
              void Promise.resolve(actor.mover.ragdollStandUp(record.id))
            }
          } else {
            actor.reflex.settledSinceMs = null
          }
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

  /** Forget mappings and pending spawns when the mover forgets the world. */
  clear(): void {
    this.byNpc.clear()
    this.byRagdoll.clear()
  }
}

/** Subset of `core.wasm` exports used by `createWasmRagdollCallbacks` (#601). */
export interface RagdollWasmCore {
  ragdoll_spawn(x: number, y: number, z: number): number
  ragdoll_hit(id: number, bone: number, ix: number, iy: number, iz: number, cutEnergy: number): number
  ragdoll_enable_reflexes?(id: number): number
  ragdoll_blast_cover?(id: number, bx: number, by: number, bz: number, intensity: number): number
  ragdoll_try_grab?(id: number, handBone: number, ax: number, ay: number, az: number): number
  ragdoll_release_grab?(id: number, handBone: number): number
  ragdoll_stand_up?(id: number): number
  ragdoll_active_reflex?(id: number): number
}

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
    ragdollSpawn: (feet) => core.ragdoll_spawn(feet[0], feet[1], feet[2]),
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
