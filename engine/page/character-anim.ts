// Zero-GC skeletal animation evaluator, cross-fade blender, upper-body combat layer, and locomotion state machine.
//
// Pure TypeScript (no WebGPU imports) so `engine/test/character-skin.mjs` can exercise every pose, blend,
// weapon transition, upper-body layer, vault/get-up clamp, and `handR` weapon alignment directly in Node.
import type { CanonicalClipKey, CharacterAsset, CharacterChannel, CharacterClip } from './character-format.ts'
import { applyRagdollPose, blendSimilarity, ragdollRigFor } from './character-ragdoll.ts'
import { NAMED } from './moves.ts'
import { chance } from './residents.ts'
import { weaponAnimFamilyOf, type Person, type PersonWeaponAnim, type WeaponTransitionKind } from './people.ts'

/** Cross-fade duration (seconds) between locomotion / stance clips. */
export const CLIP_BLEND_SECONDS = 0.16
/** Snappier cross-fade (seconds) for upper-body combat shots & aim transitions. */
export const COMBAT_BLEND_SECONDS = 0.08
/** Blend (seconds) from the animated pose into the ragdoll's when a person is hit (#1059). Short: the blow is sudden. */
export const RAGDOLL_IN_SECONDS = 0.1
/** Blend (seconds) from the ragdoll's last pose back into animation once the ragdoll lets go (#1059). */
export const RAGDOLL_OUT_SECONDS = 0.35

/** Reference ground speeds (world cells/s; 10 cells = 1 m) where walk/run/sprint clips play at 1.0x speed. */
const WALK_REF_PACE = 14.5
const RUN_REF_PACE = 32.0
const SPRINT_REF_PACE = 45.0

/** Gameplay end-clamp fractions for non-looping Mixamo clips that loop back to their start pose at the very end. */
const VAULT_END_FRAC = 0.68
const GETUP_END_FRAC = 0.79

export interface CharacterClipOverride {
  /** Exact clip name or canonical key (`'idle'`, `'walk'`, `'run'`, `'sprint'`, `'jump'`, `'wave'`, `'drive'`, `'rifleAim'`, ...). */
  clip: string | null
  /** Playback speed multiplier (default `1`). */
  speed?: number
  /** Pause playback at current or fixed `time`. */
  paused?: boolean
  /** Fixed seek time in seconds (when defined, overrides clock advance). */
  time?: number
}

export interface CharacterPoseResult {
  readonly activeClipName: string
  readonly activeClipIndex: number
  readonly activeTime: number
  readonly blendAlpha: number
  readonly upperClipName: string | null
  readonly jointCount: number
}

export interface ClipChoice {
  readonly clip: number
  readonly loop: boolean
  readonly rate: number
  /** Optional clip end time clamp (seconds) to avoid Mixamo loop-back seams on one-shot actions. */
  readonly maxTime?: number
  /** Pin hips horizontal XZ translation to frame 0 so physics capsule owns horizontal movement (e.g. Vault). */
  readonly pinHipsXZ?: boolean
  /** Incrementing token (e.g. `fireSeq` or transition start) forcing an immediate restart when the same clip re-fires. */
  readonly restartToken?: number
  /** Optional explicit normalized/elapsed time (seconds) to scrub to (e.g. tied to transition `t` or `fireAge`). */
  readonly drivenTime?: number
}

export interface LayeredClipPlan {
  readonly base: ClipChoice
  /** Optional upper-body overlay (Spine + head + arms) blended over moving locomotion legs. */
  readonly upper: ClipChoice | null
}

/**
 * How one person in a crowd differs from the next wearing the same pack (#1097): every pack is normalized to 1.76 m and
 * plays the same clips, so without this a street of them stands the same height and sways and steps in unison.
 */
export interface CrowdVariety {
  /** Standing height over the pack's (about 0.91 to 1.09): the person's own ±6% times the pack's own ±2%. */
  readonly heightScale: number
  /** Where in a looping, free-running clip they start (0..1 of it), offset per clip so idle and walk do not line up. */
  readonly phase: number
  /** Idle playback rate (about 0.92 to 1.08), so people standing together do not breathe in time. */
  readonly idleRate: number
}

/** Each person's own height spread, either way (±6%), and each pack's (±2%). */
export const CROWD_HEIGHT_SPREAD = 0.06
export const PACK_HEIGHT_SPREAD = 0.02
/** Idle playback rate spread, either way. */
const IDLE_RATE_SPREAD = 0.08

/** The same person (by seed) wearing the same pack (by id) always gets the same variety. */
export function crowdVariety(seed: number, packId: string): CrowdVariety {
  let h = 0x811c9dc5
  for (let i = 0; i < packId.length; i++) h = Math.imul(h ^ packId.charCodeAt(i), 0x01000193)
  // Two draws averaged: most people near the middle, a few at either end, as heights are.
  const own = (chance(seed, 1097) + chance(seed, 1098)) - 1
  const pack = chance(h >>> 0, 1099) * 2 - 1
  return {
    heightScale: (1 + own * CROWD_HEIGHT_SPREAD) * (1 + pack * PACK_HEIGHT_SPREAD),
    phase: chance(seed, 1100),
    idleRate: 1 + (chance(seed, 1101) * 2 - 1) * IDLE_RATE_SPREAD,
  }
}

const NO_VARIETY: CrowdVariety = { heightScale: 1, phase: 0, idleRate: 1 }

/** Per-character persistent animation state (one per visible player or NPC seed). */
export interface CharacterAnimInstance {
  /** The pack it plays. Swapped in place (same skeleton) when the pack is lent more clips (`character-borrow.ts`). */
  asset: CharacterAsset
  /** This person's height, start phase and idle rate (`crowdVariety`); the player's is none. */
  readonly variety: CrowdVariety
  activeClip: number
  activeTime: number
  activeLoop: boolean
  activeMaxTime: number
  activePinHipsXZ: boolean
  activeRestartToken: number
  prevClip: number
  prevTime: number
  prevLoop: boolean
  prevMaxTime: number
  prevPinHipsXZ: boolean
  blendElapsed: number
  blendDuration: number
  // Upper-body layer state (combat weapons, swaps, hit reactions, emotes while walking/running)
  upperClip: number
  upperTime: number
  upperLoop: boolean
  upperMaxTime: number
  upperRestartToken: number
  upperPrevClip: number
  upperPrevTime: number
  upperPrevLoop: boolean
  upperBlendElapsed: number
  upperBlendDuration: number
  lastSeconds: number
  hasPrevPose: boolean
  // Pose snapshot (#1059): when a transition interrupts another (a clip change mid-blend, the ragdoll taking or letting
  // go of the body), the last shown pose and placement are frozen here and blended out of, so nothing jumps.
  /** The last frame's final local TRS, model matrix (anchor-relative) and the anchor it was relative to. */
  readonly outT: Float32Array<ArrayBuffer>
  readonly outR: Float32Array<ArrayBuffer>
  readonly outS: Float32Array<ArrayBuffer>
  readonly outModel: Float32Array<ArrayBuffer>
  readonly outAnchor: [number, number, number]
  hasOut: boolean
  readonly snapT: Float32Array<ArrayBuffer>
  readonly snapR: Float32Array<ArrayBuffer>
  readonly snapS: Float32Array<ArrayBuffer>
  readonly snapModel: Float32Array<ArrayBuffer>
  readonly snapAnchor: [number, number, number]
  snapElapsed: number
  snapDuration: number
  /** `null`: the whole body (and its placement) blends from the snapshot; else only the masked nodes. */
  snapMask: Uint8Array | null
  /** Whether the ragdoll drove this body last frame. */
  ragdollOn: boolean
  /** Column-major world model matrix (anchor-relative, world cells) for this frame and last frame. */
  readonly model: Float32Array<ArrayBuffer>
  readonly prevModel: Float32Array<ArrayBuffer>
  /** Anchor used for `prevModel` so TAA velocity stays exact when the 64-cell march anchor shifts. */
  readonly prevAnchor: [number, number, number]
  /** Flat skinning joint matrices (`jointCount * 16` floats) in character-local cells: current & previous frame. */
  readonly currJoints: Float32Array<ArrayBuffer>
  readonly prevJoints: Float32Array<ArrayBuffer>
  // Pre-allocated scratch buffers for zero steady-state GC:
  readonly localT: Float32Array<ArrayBuffer>
  readonly localR: Float32Array<ArrayBuffer>
  readonly localS: Float32Array<ArrayBuffer>
  readonly blendT: Float32Array<ArrayBuffer>
  readonly blendR: Float32Array<ArrayBuffer>
  readonly blendS: Float32Array<ArrayBuffer>
  readonly upperT: Float32Array<ArrayBuffer>
  readonly upperR: Float32Array<ArrayBuffer>
  readonly upperS: Float32Array<ArrayBuffer>
  readonly upperPrevT: Float32Array<ArrayBuffer>
  readonly upperPrevR: Float32Array<ArrayBuffer>
  readonly upperPrevS: Float32Array<ArrayBuffer>
  readonly worldMats: Float32Array<ArrayBuffer>
  readonly aimYawCache: Map<number, number>
  seenFrame: number
}

/**
 * Where a looping, free-running clip starts for this person (seconds): the player's from 0, everyone else's at their own
 * phase, turned by the golden ratio per clip so one person's idle and walk start at unrelated points.
 */
function startTime(variety: CrowdVariety, asset: CharacterAsset, clip: number): number {
  const c = clip >= 0 ? asset.clips[clip] : undefined
  if (!c || variety.phase === 0) return 0
  return ((variety.phase + clip * 0.618034) % 1) * c.duration
}

export function createAnimInstance(asset: CharacterAsset, variety: CrowdVariety | null = null): CharacterAnimInstance {
  const nNodes = asset.nodes.length
  const nJoints = Math.max(1, asset.jointNodes.length)
  const currJoints = new Float32Array(nJoints * 16)
  const prevJoints = new Float32Array(nJoints * 16)
  for (let j = 0; j < nJoints; j++) {
    currJoints[j * 16] = 1; currJoints[j * 16 + 5] = 1; currJoints[j * 16 + 10] = 1; currJoints[j * 16 + 15] = 1
    prevJoints[j * 16] = 1; prevJoints[j * 16 + 5] = 1; prevJoints[j * 16 + 10] = 1; prevJoints[j * 16 + 15] = 1
  }
  const idleIdx = asset.clipAliases.idle ?? (asset.clips.length > 0 ? 0 : -1)
  const v = variety ?? NO_VARIETY
  return {
    asset,
    variety: v,
    activeClip: idleIdx,
    activeTime: startTime(v, asset, idleIdx),
    activeLoop: true,
    activeMaxTime: Infinity,
    activePinHipsXZ: false,
    activeRestartToken: 0,
    prevClip: -1,
    prevTime: 0,
    prevLoop: true,
    prevMaxTime: Infinity,
    prevPinHipsXZ: false,
    blendElapsed: CLIP_BLEND_SECONDS,
    blendDuration: CLIP_BLEND_SECONDS,
    upperClip: -1,
    upperTime: 0,
    upperLoop: true,
    upperMaxTime: Infinity,
    upperRestartToken: 0,
    upperPrevClip: -1,
    upperPrevTime: 0,
    upperPrevLoop: true,
    upperBlendElapsed: COMBAT_BLEND_SECONDS,
    upperBlendDuration: COMBAT_BLEND_SECONDS,
    lastSeconds: -1,
    hasPrevPose: false,
    outT: new Float32Array(nNodes * 3),
    outR: new Float32Array(nNodes * 4),
    outS: new Float32Array(nNodes * 3),
    outModel: new Float32Array(16),
    outAnchor: [0, 0, 0],
    hasOut: false,
    snapT: new Float32Array(nNodes * 3),
    snapR: new Float32Array(nNodes * 4),
    snapS: new Float32Array(nNodes * 3),
    snapModel: new Float32Array(16),
    snapAnchor: [0, 0, 0],
    snapElapsed: 0,
    snapDuration: 0,
    snapMask: null,
    ragdollOn: false,
    model: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    prevModel: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    prevAnchor: [0, 0, 0],
    currJoints,
    prevJoints,
    localT: new Float32Array(nNodes * 3),
    localR: new Float32Array(nNodes * 4),
    localS: new Float32Array(nNodes * 3),
    blendT: new Float32Array(nNodes * 3),
    blendR: new Float32Array(nNodes * 4),
    blendS: new Float32Array(nNodes * 3),
    upperT: new Float32Array(nNodes * 3),
    upperR: new Float32Array(nNodes * 4),
    upperS: new Float32Array(nNodes * 3),
    upperPrevT: new Float32Array(nNodes * 3),
    upperPrevR: new Float32Array(nNodes * 4),
    upperPrevS: new Float32Array(nNodes * 3),
    worldMats: new Float32Array(nNodes * 16),
    aimYawCache: new Map(),
    seenFrame: 0,
  }
}

/** Finds a clip index by exact name (zero-GC via precomputed `clipNameLookup`) or canonical alias key. */
export function findClipIndex(asset: CharacterAsset, query: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return -1
  const exact = asset.clipNameLookup?.get(q)
  if (exact !== undefined) return exact
  const alias = asset.clipAliases[q as CanonicalClipKey]
  if (alias !== undefined) return alias
  for (const [key, idx] of Object.entries(asset.clipAliases)) {
    if (key.toLowerCase() === q && idx !== undefined) return idx
  }
  for (let i = 0; i < asset.clips.length; i++) {
    if (asset.clips[i].name.trim().toLowerCase().includes(q)) return i
  }
  return -1
}

function pickAlias(asset: CharacterAsset, ...keys: CanonicalClipKey[]): number {
  for (const k of keys) {
    const idx = asset.clipAliases[k]
    if (idx !== undefined) return idx
  }
  return -1
}

/** Resolves the weapon action clip (fire > swap/draw/holster > ADS aim > ready hold) for a `PersonWeaponAnim`. */
function chooseWeaponClip(asset: CharacterAsset, wa: PersonWeaponAnim): ClipChoice | null {
  const tool = wa.tool

  // 1. Active weapon fire recoil (highest priority — interrupts draw/swap/aim immediately for snappy shooting!)
  const fam = weaponAnimFamilyOf(tool)
  if (tool && wa.fireAge >= 0 && wa.fireAge < 0.75) {
    let fireIdx = -1
    if (tool === 'sixSeven') fireIdx = pickAlias(asset, 'pistolFire67', 'pistolFireDeagle', 'pistolFire1h')
    else if (tool === 'deagle') fireIdx = pickAlias(asset, 'pistolFireDeagle', 'pistolFire67', 'pistolFire1h')
    else if (fam === 'pistol1h') fireIdx = pickAlias(asset, 'pistolFire1h', 'pistolFire67')
    else if (tool === 'awp') fireIdx = pickAlias(asset, 'awpFire', 'rifleFire')
    else if (fam === 'rifle') fireIdx = pickAlias(asset, 'rifleFire', 'awpFire')

    if (fireIdx >= 0) {
      const clipDur = Math.max(0.18, Math.min(0.65, asset.clips[fireIdx].duration))
      if (wa.fireAge <= clipDur) {
        return {
          clip: fireIdx,
          loop: false,
          rate: 1,
          maxTime: clipDur,
          restartToken: wa.fireSeq ?? 0,
          drivenTime: wa.fireAge,
        }
      }
    }
  }

  // 2. Active weapon draw / holster / swap transition
  if (wa.transition && wa.transition.t < wa.transition.duration) {
    const k: WeaponTransitionKind = wa.transition.kind
    const idx =
      k === 'pistolDraw' ? pickAlias(asset, 'pistolDraw', 'pistolHold2h') :
      k === 'rifleDraw' ? pickAlias(asset, 'rifleDraw', 'rifleHold') :
      k === 'pistolHolster' ? pickAlias(asset, 'pistolHolster', 'pistolLower') :
      k === 'rifleHolster' ? pickAlias(asset, 'rifleHolster', 'rifleHold') :
      k === 'pistolSwap' ? pickAlias(asset, 'pistolSwap', 'pistolDraw') :
      k === 'rifleToPistol' ? pickAlias(asset, 'rifleToPistol', 'pistolDraw') :
      k === 'pistolToRifle' ? pickAlias(asset, 'pistolToRifle', 'rifleDraw') : -1
    if (idx >= 0) {
      const rawDur = asset.clips[idx].duration
      const frac = Math.max(0, Math.min(1, wa.transition.t / Math.max(0.05, wa.transition.duration)))
      return {
        clip: idx,
        loop: false,
        rate: 1,
        drivenTime: frac * rawDur * 0.96,
      }
    }
  }

  if (!tool) return null

  // 3. Aiming down sights (right-click ADS or sniper scope zoom)
  if (wa.ads) {
    const aimIdx =
      fam === 'pistol2h' ? pickAlias(asset, 'pistolAim2h', 'pistolHold2h', 'aim') :
      fam === 'pistol1h' ? pickAlias(asset, 'pistolAim1h', 'pistolAim2h', 'aim') :
      fam === 'rifle' ? pickAlias(asset, 'rifleAim', 'rifleHold', 'aim') : -1
    if (aimIdx >= 0) return { clip: aimIdx, loop: true, rate: 1 }
  }

  // 4. Armed ready hold / carry stance
  const holdIdx =
    fam === 'pistol2h' ? pickAlias(asset, 'pistolHold2h', 'pistolAim2h') :
    fam === 'pistol1h' ? pickAlias(asset, 'pistolAim1h', 'pistolHold2h') :
    fam === 'rifle' ? pickAlias(asset, 'rifleHold', 'rifleAim') : -1
  if (holdIdx >= 0) return { clip: holdIdx, loop: true, rate: 1 }
  return null
}

/** Picks the base locomotion/full-body clip AND optional upper-body combat/action overlay from `Person`. */
export function chooseClipPlanForPerson(
  asset: CharacterAsset,
  p: Person,
  override?: CharacterClipOverride | null,
): LayeredClipPlan {
  if (asset.clips.length === 0) return { base: { clip: -1, loop: true, rate: 1 }, upper: null }

  if (override?.clip) {
    const idx = findClipIndex(asset, override.clip)
    if (idx >= 0) return { base: { clip: idx, loop: true, rate: override.speed ?? 1 }, upper: null }
  }

  // 0. The ragdoll has the body (#1059): it turns every limb, so the clip only gives the hands, shoulders and toes.
  if (p.ragdollPose?.limbs?.length) {
    const idle = pickAlias(asset, 'idle')
    return { base: { clip: idle >= 0 ? idle : 0, loop: true, rate: 1 }, upper: null }
  }

  // 1. Seated / driving inside a vehicle (always full-body)
  if (p.inCar) {
    const c = pickAlias(asset, 'drive', 'sit', 'idle')
    return { base: { clip: c >= 0 ? c : 0, loop: true, rate: 1 }, upper: null }
  }

  // 2. Low cover vault (full-body one-shot, XZ hips pinned so physics capsule controls displacement)
  if (p.vaulting && p.vaulting.t < p.vaulting.duration) {
    const c = pickAlias(asset, 'vaultLow', 'jump', 'idle')
    if (c >= 0) {
      const rawDur = asset.clips[c].duration
      const maxT = c === asset.clipAliases.vaultLow ? rawDur * VAULT_END_FRAC : rawDur
      const frac = Math.max(0, Math.min(1, p.vaulting.t / Math.max(0.05, p.vaulting.duration)))
      return { base: { clip: c, loop: false, rate: 1, maxTime: maxT, pinHipsXZ: true, drivenTime: frac * maxT }, upper: null }
    }
  }

  // 3. Prone get-up recovery after knockdown (full-body one-shot, clamped before loop-back seam)
  if (p.gettingUp && p.gettingUp.t < p.gettingUp.duration) {
    const c = pickAlias(asset, 'getUpProne', 'idle')
    if (c >= 0) {
      const rawDur = asset.clips[c].duration
      const maxT = c === asset.clipAliases.getUpProne ? rawDur * GETUP_END_FRAC : rawDur
      const frac = Math.max(0, Math.min(1, p.gettingUp.t / Math.max(0.05, p.gettingUp.duration)))
      return { base: { clip: c, loop: false, rate: 1, maxTime: maxT, drivenTime: frac * maxT }, upper: null }
    }
  }

  // 4. Knocked down / prone. `down` eases 0 -> 1 as a body goes down and back as it rises (residents thrown by a blast,
  // downed police), so Get Up Prone is scrubbed by it: backwards going down, forwards getting up, frame 0 lying flat.
  const gp = asset.clipAliases.getUpProne
  if (gp !== undefined && (p.down ?? 0) > 0.05) {
    const maxT = asset.clips[gp].duration * GETUP_END_FRAC
    const lie = Math.min(1, ((p.down ?? 0) - 0.05) / 0.85)
    return { base: { clip: gp, loop: false, rate: 0, maxTime: maxT, drivenTime: (1 - lie) * maxT }, upper: null }
  }
  if ((p.down ?? 0) > 0.35) {
    const c = pickAlias(asset, 'fall', 'hitArmed', 'hit', 'idle')
    return { base: { clip: c >= 0 ? c : 0, loop: false, rate: 1 }, upper: null }
  }

  if (p.move?.move === NAMED.sit && asset.clipAliases.sit !== undefined) {
    return { base: { clip: asset.clipAliases.sit, loop: true, rate: 1 }, upper: null }
  }
  if ((p.reading ?? 0) > 0.05 && asset.clipAliases.phoneRead !== undefined) {
    return { base: { clip: asset.clipAliases.phoneRead, loop: true, rate: 1 }, upper: null }
  }

  // Compute upper-body action (hit reaction > weapon fire/swap/aim/hold > named emote)
  let action: ClipChoice | null = null
  if (p.struck && p.struck.t >= 0 && p.struck.t < 0.85) {
    const hitIdx = pickAlias(asset, 'hitArmed', 'hit')
    if (hitIdx >= 0) {
      action = { clip: hitIdx, loop: false, rate: 1.4, drivenTime: Math.min(asset.clips[hitIdx].duration * 0.85, p.struck.t * 1.4) }
    }
  }
  if (!action && p.weaponAnim) {
    action = chooseWeaponClip(asset, p.weaponAnim)
  }
  if (!action && p.moveName) {
    const named = findClipIndex(asset, p.moveName)
    if (named >= 0) {
      const looping = p.move?.move.loop === true || p.move?.move.hold === true
      action = { clip: named, loop: looping, rate: 1 }
    }
  }

  // 5. Airborne / canopy / jumping
  if (p.canopy && p.canopy > 0.05) {
    const c = pickAlias(asset, 'fall', 'jump', 'idle')
    return { base: { clip: c >= 0 ? c : 0, loop: true, rate: 0.7 }, upper: null }
  }
  if (p.aloft) {
    const c = pickAlias(asset, 'jump', 'fall', 'idle')
    return { base: { clip: c >= 0 ? c : 0, loop: false, rate: 1 }, upper: action }
  }

  // 6. Ground locomotion (crouch / walk / run / sprint / idle)
  const walking = p.walking ?? 0
  const running = p.running ?? 0
  const pace = p.pace ?? (walking > 0.1 ? (running > 0.3 ? 32 : 14.5) : 0)

  let base: ClipChoice
  const isMoving = walking > 0.12

  if (p.crouching) {
    if (isMoving) {
      const c = pickAlias(asset, 'crouchWalk', 'walk', 'crouch', 'idle')
      base = { clip: c >= 0 ? c : 0, loop: true, rate: Math.max(0.55, Math.min(1.6, pace / 12)) }
    } else {
      const c = pickAlias(asset, 'crouch', 'idle')
      base = { clip: c >= 0 ? c : 0, loop: true, rate: 1 }
    }
  } else if (isMoving) {
    // The shipped Sprint clips are an armed sprint: hands held near the chest and barely swinging (#1136). Use them
    // only while a weapon is out, where the weapon layer replaces the arms anyway; unarmed, the Run cycle plays faster
    // so the arms pump. A pack with no Run keeps its Sprint.
    const armed = Boolean(p.weaponAnim?.tool)
    if (pace >= 38 && asset.clipAliases.sprint !== undefined && (armed || asset.clipAliases.run === undefined)) {
      base = { clip: asset.clipAliases.sprint, loop: true, rate: Math.max(0.75, Math.min(1.5, pace / SPRINT_REF_PACE)) }
    } else if (running > 0.35 || pace >= 24) {
      const c = pickAlias(asset, 'run', 'sprint', 'walk', 'idle')
      const ref = c === asset.clipAliases.sprint ? SPRINT_REF_PACE : c === asset.clipAliases.walk ? WALK_REF_PACE : RUN_REF_PACE
      base = { clip: c >= 0 ? c : 0, loop: true, rate: Math.max(0.65, Math.min(1.75, pace / ref)) }
    } else {
      const c = pickAlias(asset, 'walk', 'run', 'idle')
      base = { clip: c >= 0 ? c : 0, loop: true, rate: Math.max(0.5, Math.min(1.65, pace / WALK_REF_PACE)) }
    }
  } else {
    const idle = pickAlias(asset, 'idle')
    base = { clip: idle >= 0 ? idle : 0, loop: true, rate: 1 }
  }

  // When standing still with an active weapon/combat/emote clip, play it full-body for authentic tactical stance legs;
  // when moving (walk/run/sprint), layer it onto the upper body (Spine + head + arms) so legs stride naturally!
  if (action) {
    if (!isMoving && !p.crouching) return { base: action, upper: null }
    return { base, upper: action }
  }
  return { base, upper: null }
}

/** Backwards-compatible helper returning the primary clip choice for `Person`. */
export function chooseClipForPerson(
  asset: CharacterAsset,
  p: Person,
  override?: CharacterClipOverride | null,
): { clip: number; loop: boolean; rate: number } {
  const plan = chooseClipPlanForPerson(asset, p, override)
  return { clip: plan.base.clip, loop: plan.base.loop, rate: plan.base.rate }
}

// ── Keyframe sampling (zero allocations) ──

function sampleChannel(ch: CharacterChannel, time: number, outT: Float32Array, outR: Float32Array, outS: Float32Array): void {
  const times = ch.times
  const count = times.length
  if (count === 0) return

  let i0 = 0
  let i1 = 0
  let alpha = 0

  if (count === 1 || time <= times[0]) {
    i0 = 0; i1 = 0; alpha = 0
  } else if (time >= times[count - 1]) {
    i0 = count - 1; i1 = count - 1; alpha = 0
  } else {
    let lo = 0, hi = count - 1
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1
      if (times[mid] <= time) lo = mid
      else hi = mid
    }
    i0 = lo
    i1 = lo + 1
    const span = times[i1] - times[i0]
    alpha = span > 1e-7 ? (time - times[i0]) / span : 0
  }

  const v = ch.values
  const node = ch.node

  if (ch.path === 'rotation') {
    const dst = node * 4
    if (ch.interpolation === 'STEP' || i0 === i1) {
      const src = (ch.interpolation === 'CUBICSPLINE' ? i0 * 3 + 1 : i0) * 4
      outR[dst] = v[src]; outR[dst + 1] = v[src + 1]; outR[dst + 2] = v[src + 2]; outR[dst + 3] = v[src + 3]
      return
    }
    if (ch.interpolation === 'CUBICSPLINE') {
      const dt = times[i1] - times[i0]
      const t2 = alpha * alpha, t3 = t2 * alpha
      const h00 = 2 * t3 - 3 * t2 + 1
      const h10 = t3 - 2 * t2 + alpha
      const h01 = -2 * t3 + 3 * t2
      const h11 = t3 - t2
      const s0 = (i0 * 3 + 1) * 4, b0 = (i0 * 3 + 2) * 4
      const a1 = (i1 * 3 + 0) * 4, s1 = (i1 * 3 + 1) * 4
      const x = h00 * v[s0] + h10 * dt * v[b0] + h01 * v[s1] + h11 * dt * v[a1]
      const y = h00 * v[s0 + 1] + h10 * dt * v[b0 + 1] + h01 * v[s1 + 1] + h11 * dt * v[a1 + 1]
      const z = h00 * v[s0 + 2] + h10 * dt * v[b0 + 2] + h01 * v[s1 + 2] + h11 * dt * v[a1 + 2]
      const w = h00 * v[s0 + 3] + h10 * dt * v[b0 + 3] + h01 * v[s1 + 3] + h11 * dt * v[a1 + 3]
      const l = Math.hypot(x, y, z, w) || 1
      outR[dst] = x / l; outR[dst + 1] = y / l; outR[dst + 2] = z / l; outR[dst + 3] = w / l
      return
    }
    const s0 = i0 * 4, s1 = i1 * 4
    const ax = v[s0], ay = v[s0 + 1], az = v[s0 + 2], aw = v[s0 + 3]
    let bx = v[s1], by = v[s1 + 1], bz = v[s1 + 2], bw = v[s1 + 3]
    if (ax * bx + ay * by + az * bz + aw * bw < 0) { bx = -bx; by = -by; bz = -bz; bw = -bw }
    const x = ax + (bx - ax) * alpha
    const y = ay + (by - ay) * alpha
    const z = az + (bz - az) * alpha
    const w = aw + (bw - aw) * alpha
    const l = Math.hypot(x, y, z, w) || 1
    outR[dst] = x / l; outR[dst + 1] = y / l; outR[dst + 2] = z / l; outR[dst + 3] = w / l
    return
  }

  const out = ch.path === 'translation' ? outT : outS
  const dst = node * 3
  if (ch.interpolation === 'STEP' || i0 === i1) {
    const src = (ch.interpolation === 'CUBICSPLINE' ? i0 * 3 + 1 : i0) * 3
    out[dst] = v[src]; out[dst + 1] = v[src + 1]; out[dst + 2] = v[src + 2]
    return
  }
  if (ch.interpolation === 'CUBICSPLINE') {
    const dt = times[i1] - times[i0]
    const t2 = alpha * alpha, t3 = t2 * alpha
    const h00 = 2 * t3 - 3 * t2 + 1
    const h10 = t3 - 2 * t2 + alpha
    const h01 = -2 * t3 + 3 * t2
    const h11 = t3 - t2
    const s0 = (i0 * 3 + 1) * 3, b0 = (i0 * 3 + 2) * 3
    const a1 = (i1 * 3 + 0) * 3, s1 = (i1 * 3 + 1) * 3
    out[dst + 0] = h00 * v[s0 + 0] + h10 * dt * v[b0 + 0] + h01 * v[s1 + 0] + h11 * dt * v[a1 + 0]
    out[dst + 1] = h00 * v[s0 + 1] + h10 * dt * v[b0 + 1] + h01 * v[s1 + 1] + h11 * dt * v[a1 + 1]
    out[dst + 2] = h00 * v[s0 + 2] + h10 * dt * v[b0 + 2] + h01 * v[s1 + 2] + h11 * dt * v[a1 + 2]
    return
  }
  const s0 = i0 * 3, s1 = i1 * 3
  out[dst + 0] = v[s0 + 0] + (v[s1 + 0] - v[s0 + 0]) * alpha
  out[dst + 1] = v[s0 + 1] + (v[s1 + 1] - v[s0 + 1]) * alpha
  out[dst + 2] = v[s0 + 2] + (v[s1 + 2] - v[s0 + 2]) * alpha
}

function resetBindTrs(asset: CharacterAsset, outT: Float32Array, outR: Float32Array, outS: Float32Array): void {
  const nodes = asset.nodes
  for (let i = 0; i < nodes.length; i++) {
    const nd = nodes[i]
    const o3 = i * 3, o4 = i * 4
    outT[o3] = nd.translation[0]; outT[o3 + 1] = nd.translation[1]; outT[o3 + 2] = nd.translation[2]
    outR[o4] = nd.rotation[0]; outR[o4 + 1] = nd.rotation[1]; outR[o4 + 2] = nd.rotation[2]; outR[o4 + 3] = nd.rotation[3]
    outS[o3] = nd.scale[0]; outS[o3 + 1] = nd.scale[1]; outS[o3 + 2] = nd.scale[2]
  }
}

/** Multiplies unit quaternions `out = a * b` (x, y, z, w). Safe when `out` aliases `a` or `b`. */
function mulQuat(
  ax: number, ay: number, az: number, aw: number,
  bx: number, by: number, bz: number, bw: number,
  out: Float32Array, o4: number,
): void {
  const rx = aw * bx + ax * bw + ay * bz - az * by
  const ry = aw * by - ax * bz + ay * bw + az * bx
  const rz = aw * bz + ax * by - ay * bx + az * bw
  const rw = aw * bw - ax * bx - ay * by - az * bz
  const l = Math.hypot(rx, ry, rz, rw) || 1
  out[o4] = rx / l
  out[o4 + 1] = ry / l
  out[o4 + 2] = rz / l
  out[o4 + 3] = rw / l
}

/**
 * Compensates the upper-body root (`spineNode`) local rotation for the orientation difference between
 * the base locomotion clip's hips (`baseR[hips]`) and the upper-body clip's hips (`upperR[hips]`):
 *   `Q_spine_comp = inv(Q_hips_base) * Q_hips_upper * Q_spine_upper`
 * so bladed combat clips (e.g. `Rifle Aim`, `Pistol Aim Two Hand` whose hips yaw ~40-53 deg vs `Walk`)
 * keep their exact forward aiming orientation when layered onto walking/running legs.
 */
function compensateSpineForHips(
  baseR: Float32Array,
  upperR: Float32Array,
  hipsNode: number,
  spineNode: number,
): void {
  if (hipsNode < 0 || spineNode < 0) return
  const h4 = hipsNode * 4
  const s4 = spineNode * 4
  const ibx = -baseR[h4], iby = -baseR[h4 + 1], ibz = -baseR[h4 + 2], ibw = baseR[h4 + 3]
  const ux = upperR[h4], uy = upperR[h4 + 1], uz = upperR[h4 + 2], uw = upperR[h4 + 3]
  const dx = ibw * ux + ibx * uw + iby * uz - ibz * uy
  const dy = ibw * uy - ibx * uz + iby * uw + ibz * ux
  const dz = ibw * uz + ibx * uy - iby * ux + ibz * uw
  const dw = ibw * uw - ibx * ux - iby * uy - ibz * uz
  mulQuat(dx, dy, dz, dw, upperR[s4], upperR[s4 + 1], upperR[s4 + 2], upperR[s4 + 3], upperR, s4)
}

/** Lazily computes a forward-facing Y yaw correction (radians) for any aiming/firing clip whose head+Z diverges >40 deg from -Z. */
function clipAimYawCorrection(asset: CharacterAsset, clipIdx: number, cache: Map<number, number>): number {
  const hit = cache.get(clipIdx)
  if (hit !== undefined) return hit
  let corr = 0
  const a = asset.clipAliases
  const isAimOrFire =
    clipIdx === a.pistolAim1h || clipIdx === a.pistolFire1h ||
    clipIdx === a.pistolAim2h || clipIdx === a.pistolFire67 || clipIdx === a.pistolFireDeagle ||
    clipIdx === a.rifleAim || clipIdx === a.rifleFire || clipIdx === a.awpFire || clipIdx === a.aim
  if (isAimOrFire && asset.bones.head >= 0 && asset.bones.hips >= 0) {
    const clip = asset.clips[clipIdx]
    const nNodes = asset.nodes.length
    const t = new Float32Array(nNodes * 3)
    const r = new Float32Array(nNodes * 4)
    const s = new Float32Array(nNodes * 3)
    const wm = new Float32Array(nNodes * 16)
    const lm = new Float32Array(16)
    evalClipTrs(asset, clip, Math.min(0.05, clip.duration * 0.2), t, r, s)
    for (let k = 0; k < asset.evalOrder.length; k++) {
      const i = asset.evalOrder[k]
      const parent = asset.nodes[i].parent
      writeTrsMat(t, i * 3, r, i * 4, s, i * 3, lm, 0)
      if (parent >= 0) mulMat4Into(wm, parent * 16, lm, 0, wm, i * 16)
      else mulMat4Into(asset.rootNorm, 0, lm, 0, wm, i * 16)
    }
    const ho = asset.bones.head * 16
    const hzx = wm[ho + 8], hzz = wm[ho + 10]
    const hzl = Math.hypot(hzx, hzz)
    if (hzl > 1e-4) {
      const yawFromFwd = Math.atan2(hzx / hzl, -(hzz / hzl))
      if (Math.abs(yawFromFwd) > 0.7) corr = yawFromFwd
    }
  }
  cache.set(clipIdx, corr)
  return corr
}

/** Pre-multiplies `hips` local rotation by a vertical Y-axis rotation `yawRad` (zero-GC). */
function applyHipsYawOffset(outR: Float32Array, hipsNode: number, yawRad: number): void {
  if (hipsNode < 0 || Math.abs(yawRad) < 1e-5) return
  const h4 = hipsNode * 4
  const half = yawRad * 0.5
  mulQuat(0, Math.sin(half), 0, Math.cos(half), outR[h4], outR[h4 + 1], outR[h4 + 2], outR[h4 + 3], outR, h4)
}

/** Samples a clip's local pose at `time` into TRS buffers (bind pose for nodes the clip leaves alone). */
export function sampleClipPose(asset: CharacterAsset, clip: CharacterClip, time: number, outT: Float32Array, outR: Float32Array, outS: Float32Array): void {
  evalClipTrs(asset, clip, time, outT, outR, outS)
}

function evalClipTrs(
  asset: CharacterAsset,
  clip: CharacterClip,
  time: number,
  outT: Float32Array,
  outR: Float32Array,
  outS: Float32Array,
  pinHipsXZ = false,
  hipsYawOffset = 0,
): void {
  resetBindTrs(asset, outT, outR, outS)
  const hipsNode = pinHipsXZ ? asset.bones.hips : -1
  for (let i = 0; i < clip.channels.length; i++) {
    const ch = clip.channels[i]
    sampleChannel(ch, time, outT, outR, outS)
    if (hipsNode >= 0 && ch.node === hipsNode && ch.path === 'translation' && ch.values.length >= 3) {
      const off = ch.interpolation === 'CUBICSPLINE' ? 3 : 0
      outT[hipsNode * 3] = ch.values[off]
      outT[hipsNode * 3 + 2] = ch.values[off + 2]
    }
  }
  if (hipsYawOffset !== 0 && asset.bones.hips >= 0) {
    applyHipsYawOffset(outR, asset.bones.hips, hipsYawOffset)
  }
}

function blendTrsInPlace(
  nNodes: number,
  fromT: Float32Array, fromR: Float32Array, fromS: Float32Array,
  toT: Float32Array, toR: Float32Array, toS: Float32Array,
  weight: number,
  mask?: Uint8Array | null,
): void {
  for (let i = 0; i < nNodes; i++) {
    if (mask && !mask[i]) continue
    const o3 = i * 3, o4 = i * 4
    toT[o3 + 0] = fromT[o3 + 0] + (toT[o3 + 0] - fromT[o3 + 0]) * weight
    toT[o3 + 1] = fromT[o3 + 1] + (toT[o3 + 1] - fromT[o3 + 1]) * weight
    toT[o3 + 2] = fromT[o3 + 2] + (toT[o3 + 2] - fromT[o3 + 2]) * weight
    toS[o3 + 0] = fromS[o3 + 0] + (toS[o3 + 0] - fromS[o3 + 0]) * weight
    toS[o3 + 1] = fromS[o3 + 1] + (toS[o3 + 1] - fromS[o3 + 1]) * weight
    toS[o3 + 2] = fromS[o3 + 2] + (toS[o3 + 2] - fromS[o3 + 2]) * weight
    const ax = fromR[o4], ay = fromR[o4 + 1], az = fromR[o4 + 2], aw = fromR[o4 + 3]
    let bx = toR[o4], by = toR[o4 + 1], bz = toR[o4 + 2], bw = toR[o4 + 3]
    if (ax * bx + ay * by + az * bz + aw * bw < 0) { bx = -bx; by = -by; bz = -bz; bw = -bw }
    const rx = ax + (bx - ax) * weight
    const ry = ay + (by - ay) * weight
    const rz = az + (bz - az) * weight
    const rw = aw + (bw - aw) * weight
    const rl = Math.hypot(rx, ry, rz, rw) || 1
    toR[o4] = rx / rl; toR[o4 + 1] = ry / rl; toR[o4 + 2] = rz / rl; toR[o4 + 3] = rw / rl
  }
}

function wrapTime(t: number, duration: number, loop: boolean, maxTime = Infinity): number {
  const cap = Math.min(duration, maxTime)
  if (cap <= 1e-6) return 0
  if (!loop) return Math.max(0, Math.min(cap, t))
  const m = t % cap
  return m < 0 ? m + cap : m
}

function mulMat4Into(a: Float32Array, aOff: number, b: Float32Array, bOff: number, dst: Float32Array, dstOff: number): void {
  const a00 = a[aOff + 0], a10 = a[aOff + 1], a20 = a[aOff + 2], a30 = a[aOff + 3]
  const a01 = a[aOff + 4], a11 = a[aOff + 5], a21 = a[aOff + 6], a31 = a[aOff + 7]
  const a02 = a[aOff + 8], a12 = a[aOff + 9], a22 = a[aOff + 10], a32 = a[aOff + 11]
  const a03 = a[aOff + 12], a13 = a[aOff + 13], a23 = a[aOff + 14], a33 = a[aOff + 15]
  for (let c = 0; c < 4; c++) {
    const bo = bOff + c * 4, o = dstOff + c * 4
    const b0 = b[bo], b1 = b[bo + 1], b2 = b[bo + 2], b3 = b[bo + 3]
    dst[o + 0] = a00 * b0 + a01 * b1 + a02 * b2 + a03 * b3
    dst[o + 1] = a10 * b0 + a11 * b1 + a12 * b2 + a13 * b3
    dst[o + 2] = a20 * b0 + a21 * b1 + a22 * b2 + a23 * b3
    dst[o + 3] = a30 * b0 + a31 * b1 + a32 * b2 + a33 * b3
  }
}

const LOCAL_MAT_SCRATCH = new Float32Array(16)

function writeTrsMat(t: Float32Array, tOff: number, r: Float32Array, rOff: number, s: Float32Array, sOff: number, out: Float32Array, outOff: number): void {
  const x = r[rOff], y = r[rOff + 1], z = r[rOff + 2], w = r[rOff + 3]
  const sx = s[sOff], sy = s[sOff + 1], sz = s[sOff + 2]
  const x2 = x + x, y2 = y + y, z2 = z + z
  const xx = x * x2, xy = x * y2, xz = x * z2
  const yy = y * y2, yz = y * z2, zz = z * z2
  const wx = w * x2, wy = w * y2, wz = w * z2
  out[outOff + 0] = (1 - (yy + zz)) * sx
  out[outOff + 1] = (xy + wz) * sx
  out[outOff + 2] = (xz - wy) * sx
  out[outOff + 3] = 0
  out[outOff + 4] = (xy - wz) * sy
  out[outOff + 5] = (1 - (xx + zz)) * sy
  out[outOff + 6] = (yz + wx) * sy
  out[outOff + 7] = 0
  out[outOff + 8] = (xz + wy) * sz
  out[outOff + 9] = (yz - wx) * sz
  out[outOff + 10] = (1 - (xx + yy)) * sz
  out[outOff + 11] = 0
  out[outOff + 12] = t[tOff]
  out[outOff + 13] = t[tOff + 1]
  out[outOff + 14] = t[tOff + 2]
  out[outOff + 15] = 1
}

/**
 * Builds the column-major 4x4 model matrix placing a canonical character (feet at 0, facing -Z, world cells)
 * at `Person`'s exact pose relative to `anchor`, matching `people.ts`'s `ROOT` frame.
 */
export function writeCharacterModelMatrix(
  out: Float32Array,
  p: Person,
  anchor: readonly [number, number, number],
  bounds: CharacterAsset['bounds'],
  heightScale = 1,
): void {
  const at = p.ragdollPose?.feetPos ?? p.at
  const yaw = p.ragdollPose?.yaw ?? p.yaw
  const cosYaw = Math.cos(yaw)
  const sinYaw = Math.sin(yaw)

  let r00 = cosYaw, r10 = 0, r20 = sinYaw
  let r01 = 0, r11 = 1, r21 = 0
  let r02 = -sinYaw, r12 = 0, r22 = cosYaw

  if (p.frame && Math.abs(p.frame[3]) < 0.99999) {
    const [qx, qy, qz, qw] = p.frame
    const rot = (vx: number, vy: number, vz: number): [number, number, number] => {
      const tx = 2 * (qy * vz - qz * vy)
      const ty = 2 * (qz * vx - qx * vz)
      const tz = 2 * (qx * vy - qy * vx)
      return [
        vx + qw * tx + (qy * tz - qz * ty),
        vy + qw * ty + (qz * tx - qx * tz),
        vz + qw * tz + (qx * ty - qy * tx),
      ]
    }
    const c0 = rot(r00, r10, r20)
    const c1 = rot(r01, r11, r21)
    const c2 = rot(r02, r12, r22)
    r00 = c0[0]; r10 = c0[1]; r20 = c0[2]
    r01 = c1[0]; r11 = c1[1]; r21 = c1[2]
    r02 = c2[0]; r12 = c2[1]; r22 = c2[2]
  }

  // Scaled about the feet: a crowd's own heights (`crowdVariety`), except in a car, where the body is fitted to the cabin.
  let scale = heightScale
  let yLift = 0
  if (p.inCar) {
    const cabinH = p.cabinHeight ?? 10.2
    const cabinHalfW = p.cabinHalfW ?? 3.4
    const hScale = Math.max(0.62, Math.min(0.95, (cabinH - 0.8) / Math.max(8, bounds.heightCells * 0.68)))
    const wScale = Math.max(0.65, Math.min(1, (cabinHalfW - 0.25) / Math.max(2.2, bounds.radiusCells * 0.72)))
    scale = Math.min(hScale, wScale)
    yLift = -bounds.seatHipYCells * scale * 0.42
  }

  out[0] = r00 * scale; out[1] = r10 * scale; out[2] = r20 * scale; out[3] = 0
  out[4] = r01 * scale; out[5] = r11 * scale; out[6] = r21 * scale; out[7] = 0
  out[8] = r02 * scale; out[9] = r12 * scale; out[10] = r22 * scale; out[11] = 0
  out[12] = at[0] - anchor[0] + r01 * yLift
  out[13] = at[1] - anchor[1] + r11 * yLift
  out[14] = at[2] - anchor[2] + r21 * yLift
  out[15] = 1
}

/**
 * How this person's variety changes a clip's rate: idle by their own idle rate; walk, run and sprint by their height,
 * since a taller body covers the same ground in fewer, longer strides (the feet would slide otherwise).
 */
function crowdRate(inst: CharacterAnimInstance, asset: CharacterAsset, clip: number): number {
  const v = inst.variety, a = asset.clipAliases
  if (v === NO_VARIETY) return 1
  if (clip === a.idle) return v.idleRate
  if (clip === a.walk || clip === a.run || clip === a.sprint || clip === a.crouchWalk) return 1 / v.heightScale
  return 1
}

/**
 * Freezes the last shown pose (and placement) as the source of a blend (#1059): the pose shown next blends out of it
 * over `duration` seconds. `mask` limits it to some nodes (an upper-body change); a whole-body snapshot already
 * running stays whole.
 */
export function snapshotPose(inst: CharacterAnimInstance, duration: number, mask: Uint8Array | null = null): void {
  if (!inst.hasOut) return
  if (inst.snapElapsed < inst.snapDuration && inst.snapMask === null) mask = null
  inst.snapT.set(inst.outT); inst.snapR.set(inst.outR); inst.snapS.set(inst.outS)
  inst.snapModel.set(inst.outModel)
  inst.snapAnchor[0] = inst.outAnchor[0]; inst.snapAnchor[1] = inst.outAnchor[1]; inst.snapAnchor[2] = inst.outAnchor[2]
  inst.snapElapsed = 0
  inst.snapDuration = duration
  inst.snapMask = mask
}

const SNAP_MODEL_SCRATCH = new Float32Array(16)

/**
 * Advances skeletal animation (base locomotion + optional upper-body combat/action layer), updates
 * `prevJoints`/`currJoints` and `prevModel`/`model`, and populates `p.handR` in `weapon-pose.ts` convention.
 */
export function stepCharacterAnim(
  inst: CharacterAnimInstance,
  p: Person,
  anchor: readonly [number, number, number],
  seconds: number,
  override?: CharacterClipOverride | null,
): CharacterPoseResult {
  const asset = inst.asset
  const dt = inst.lastSeconds >= 0 ? Math.max(0, Math.min(0.1, seconds - inst.lastSeconds)) : 0
  inst.lastSeconds = seconds

  if (inst.hasPrevPose) {
    inst.prevJoints.set(inst.currJoints)
    inst.prevModel.set(inst.model)
    inst.prevModel[12] += inst.prevAnchor[0] - anchor[0]
    inst.prevModel[13] += inst.prevAnchor[1] - anchor[1]
    inst.prevModel[14] += inst.prevAnchor[2] - anchor[2]
  }

  const plan = chooseClipPlanForPerson(asset, p, override)
  const want = plan.base
  // A clip held by an override from the first frame starts at its beginning, not at the phase the idle was given.
  if (!inst.hasPrevPose && override?.clip) inst.activeTime = 0
  const snapImmediate = !inst.hasPrevPose || (override?.time !== undefined && Number.isFinite(override.time))
  const tokenChanged = want.restartToken !== undefined && want.restartToken !== inst.activeRestartToken

  if (want.clip !== inst.activeClip || tokenChanged) {
    if (snapImmediate) {
      inst.prevClip = -1
      inst.blendElapsed = inst.blendDuration
    } else if (inst.prevClip >= 0 && inst.blendElapsed < inst.blendDuration) {
      // A change while the last one is still blending: blend out of what is shown now, not out of the clip that
      // was blending in (dropping the half-finished blend would jump).
      snapshotPose(inst, want.drivenTime !== undefined ? COMBAT_BLEND_SECONDS : CLIP_BLEND_SECONDS)
      inst.prevClip = -1
      inst.blendElapsed = inst.blendDuration
    } else {
      inst.prevClip = inst.activeClip
      inst.prevTime = inst.activeTime
      inst.prevLoop = inst.activeLoop
      inst.prevMaxTime = inst.activeMaxTime
      inst.prevPinHipsXZ = inst.activePinHipsXZ
      inst.blendElapsed = 0
      inst.blendDuration = want.drivenTime !== undefined ? COMBAT_BLEND_SECONDS : CLIP_BLEND_SECONDS
    }
    inst.activeClip = want.clip
    // A looping clip that runs free starts at this person's own phase, so a crowd that sets off together does not step
    // together (#1097); a driven or one-shot clip, or one held by an override, starts where it is told.
    inst.activeTime = want.drivenTime ?? (want.loop && !override?.clip ? startTime(inst.variety, asset, want.clip) : 0)
    inst.activeLoop = want.loop
    inst.activeMaxTime = want.maxTime ?? Infinity
    inst.activePinHipsXZ = Boolean(want.pinHipsXZ)
    inst.activeRestartToken = want.restartToken ?? 0
  } else {
    inst.activeLoop = want.loop
    inst.activeMaxTime = want.maxTime ?? Infinity
    inst.activePinHipsXZ = Boolean(want.pinHipsXZ)
    if (snapImmediate) {
      inst.prevClip = -1
      inst.blendElapsed = inst.blendDuration
    }
  }

  const speedMul = override?.paused ? 0 : (override?.speed ?? want.rate * crowdRate(inst, asset, want.clip))
  const activeClipObj = inst.activeClip >= 0 ? asset.clips[inst.activeClip] : undefined
  if (override?.time !== undefined && Number.isFinite(override.time)) {
    inst.activeTime = activeClipObj ? wrapTime(override.time, activeClipObj.duration, inst.activeLoop, inst.activeMaxTime) : 0
  } else if (want.drivenTime !== undefined && !override?.paused) {
    inst.activeTime = activeClipObj ? wrapTime(want.drivenTime, activeClipObj.duration, false, inst.activeMaxTime) : 0
  } else if (activeClipObj) {
    inst.activeTime = wrapTime(inst.activeTime + dt * speedMul, activeClipObj.duration, inst.activeLoop, inst.activeMaxTime)
  }

  let blendAlpha = 1
  if (inst.prevClip >= 0 && inst.blendElapsed < inst.blendDuration) {
    inst.blendElapsed += dt
    blendAlpha = Math.min(1, inst.blendElapsed / Math.max(1e-4, inst.blendDuration))
    const prevClipObj = asset.clips[inst.prevClip]
    if (prevClipObj && !override?.paused) {
      inst.prevTime = wrapTime(inst.prevTime + dt, prevClipObj.duration, inst.prevLoop, inst.prevMaxTime)
    }
    if (blendAlpha >= 1) inst.prevClip = -1
  } else {
    inst.prevClip = -1
  }

  // Evaluate base layer TRS
  const nNodes = asset.nodes.length
  if (activeClipObj) {
    const activeYawOff = override?.clip ? 0 : clipAimYawCorrection(asset, inst.activeClip, inst.aimYawCache)
    evalClipTrs(asset, activeClipObj, inst.activeTime, inst.localT, inst.localR, inst.localS, inst.activePinHipsXZ, activeYawOff)
    if (inst.prevClip >= 0 && blendAlpha < 1) {
      const prevClipObj = asset.clips[inst.prevClip]
      if (prevClipObj) {
        const prevYawOff = override?.clip ? 0 : clipAimYawCorrection(asset, inst.prevClip, inst.aimYawCache)
        evalClipTrs(asset, prevClipObj, inst.prevTime, inst.blendT, inst.blendR, inst.blendS, inst.prevPinHipsXZ, prevYawOff)
        const w = blendAlpha * blendAlpha * (3 - 2 * blendAlpha)
        blendTrsInPlace(nNodes, inst.blendT, inst.blendR, inst.blendS, inst.localT, inst.localR, inst.localS, w)
      }
    }
  } else {
    resetBindTrs(asset, inst.localT, inst.localR, inst.localS)
  }

  // Evaluate optional upper-body combat/action overlay (Spine and above) when moving with a weapon or emote
  const wantUpper = plan.upper
  const upperTokenChanged = wantUpper !== null && wantUpper.restartToken !== undefined && wantUpper.restartToken !== inst.upperRestartToken
  const wantUpperIdx = wantUpper ? wantUpper.clip : -1
  if (wantUpperIdx !== inst.upperClip || upperTokenChanged) {
    const upperMidBlend = !snapImmediate && inst.upperBlendElapsed < inst.upperBlendDuration
    if (upperMidBlend) snapshotPose(inst, COMBAT_BLEND_SECONDS, asset.upperBodyMask)
    inst.upperPrevClip = upperMidBlend ? -1 : inst.upperClip
    inst.upperPrevTime = inst.upperTime
    inst.upperPrevLoop = inst.upperLoop
    inst.upperClip = wantUpperIdx
    inst.upperTime = wantUpper?.drivenTime ?? 0
    inst.upperLoop = wantUpper?.loop ?? true
    inst.upperMaxTime = wantUpper?.maxTime ?? Infinity
    inst.upperRestartToken = wantUpper?.restartToken ?? 0
    inst.upperBlendElapsed = snapImmediate || upperMidBlend ? COMBAT_BLEND_SECONDS : 0
    inst.upperBlendDuration = COMBAT_BLEND_SECONDS
  } else if (wantUpper) {
    inst.upperLoop = wantUpper.loop
    inst.upperMaxTime = wantUpper.maxTime ?? Infinity
  }

  const upperClipObj = inst.upperClip >= 0 ? asset.clips[inst.upperClip] : undefined
  if (upperClipObj) {
    if (wantUpper?.drivenTime !== undefined && !override?.paused) {
      inst.upperTime = wrapTime(wantUpper.drivenTime, upperClipObj.duration, false, inst.upperMaxTime)
    } else if (!override?.paused) {
      inst.upperTime = wrapTime(inst.upperTime + dt * (wantUpper?.rate ?? 1), upperClipObj.duration, inst.upperLoop, inst.upperMaxTime)
    }
  }

  let upperAlpha = 1
  if (inst.upperBlendElapsed < inst.upperBlendDuration) {
    inst.upperBlendElapsed += dt
    upperAlpha = Math.min(1, inst.upperBlendElapsed / Math.max(1e-4, inst.upperBlendDuration))
    if (inst.upperPrevClip >= 0) {
      const upPrev = asset.clips[inst.upperPrevClip]
      if (upPrev && !override?.paused) inst.upperPrevTime = wrapTime(inst.upperPrevTime + dt, upPrev.duration, inst.upperPrevLoop)
    }
    if (upperAlpha >= 1) inst.upperPrevClip = -1
  } else {
    inst.upperPrevClip = -1
  }

  const mask = asset.upperBodyMask
  const hipsNode = asset.bones.hips
  const spineNode = asset.bones.spine
  if (spineNode >= 0 && (upperClipObj || (inst.upperPrevClip >= 0 && upperAlpha < 1))) {
    const smoothU = upperAlpha * upperAlpha * (3 - 2 * upperAlpha)
    if (upperClipObj) {
      const upperYawOff = clipAimYawCorrection(asset, inst.upperClip, inst.aimYawCache)
      evalClipTrs(asset, upperClipObj, inst.upperTime, inst.upperT, inst.upperR, inst.upperS, false, upperYawOff)
      compensateSpineForHips(inst.localR, inst.upperR, hipsNode, spineNode)
      if (inst.upperPrevClip >= 0 && upperAlpha < 1) {
        const upPrev = asset.clips[inst.upperPrevClip]
        if (upPrev) {
          const prevUpperYawOff = clipAimYawCorrection(asset, inst.upperPrevClip, inst.aimYawCache)
          evalClipTrs(asset, upPrev, inst.upperPrevTime, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS, false, prevUpperYawOff)
          compensateSpineForHips(inst.localR, inst.upperPrevR, hipsNode, spineNode)
          blendTrsInPlace(nNodes, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS, inst.upperT, inst.upperR, inst.upperS, smoothU, mask)
        }
      } else if (upperAlpha < 1) {
        // Blending in from base locomotion into upper clip
        blendTrsInPlace(nNodes, inst.localT, inst.localR, inst.localS, inst.upperT, inst.upperR, inst.upperS, smoothU, mask)
      }
      // Copy blended upper-body TRS back into localT/localR/localS
      for (let i = 0; i < nNodes; i++) {
        if (!mask[i]) continue
        const o3 = i * 3, o4 = i * 4
        inst.localT[o3] = inst.upperT[o3]; inst.localT[o3 + 1] = inst.upperT[o3 + 1]; inst.localT[o3 + 2] = inst.upperT[o3 + 2]
        inst.localR[o4] = inst.upperR[o4]; inst.localR[o4 + 1] = inst.upperR[o4 + 1]; inst.localR[o4 + 2] = inst.upperR[o4 + 2]; inst.localR[o4 + 3] = inst.upperR[o4 + 3]
        inst.localS[o3] = inst.upperS[o3]; inst.localS[o3 + 1] = inst.upperS[o3 + 1]; inst.localS[o3 + 2] = inst.upperS[o3 + 2]
      }
    } else if (inst.upperPrevClip >= 0 && upperAlpha < 1) {
      // Blending out from previous upper clip back into base locomotion
      const upPrev = asset.clips[inst.upperPrevClip]
      if (upPrev) {
        const prevUpperYawOff = clipAimYawCorrection(asset, inst.upperPrevClip, inst.aimYawCache)
        evalClipTrs(asset, upPrev, inst.upperPrevTime, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS, false, prevUpperYawOff)
        compensateSpineForHips(inst.localR, inst.upperPrevR, hipsNode, spineNode)
        blendTrsInPlace(nNodes, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS, inst.localT, inst.localR, inst.localS, smoothU, mask)
      }
    }
  }

  // Placement, then the ragdoll (which is relative to it), then any snapshot blend over both.
  writeCharacterModelMatrix(inst.model, p, anchor, asset.bounds, inst.variety.heightScale)
  const rag = p.ragdollPose
  const rig = rag?.limbs?.length ? ragdollRigFor(asset) : null
  const ragOn = Boolean(rag && rig)
  if (ragOn !== inst.ragdollOn) {
    if (!snapImmediate) snapshotPose(inst, ragOn ? RAGDOLL_IN_SECONDS : RAGDOLL_OUT_SECONDS)
    inst.ragdollOn = ragOn
  }
  if (rag && rig) applyRagdollPose(asset, rig, rag, inst.model, anchor, inst.localT, inst.localR, inst.localS)
  if (snapImmediate) inst.snapElapsed = inst.snapDuration
  if (inst.snapElapsed < inst.snapDuration) {
    inst.snapElapsed += dt
    const a = Math.min(1, inst.snapElapsed / Math.max(1e-4, inst.snapDuration))
    const w = a * a * (3 - 2 * a)
    blendTrsInPlace(nNodes, inst.snapT, inst.snapR, inst.snapS, inst.localT, inst.localR, inst.localS, w, inst.snapMask)
    if (inst.snapMask === null) {
      SNAP_MODEL_SCRATCH.set(inst.snapModel)
      SNAP_MODEL_SCRATCH[12] += inst.snapAnchor[0] - anchor[0]
      SNAP_MODEL_SCRATCH[13] += inst.snapAnchor[1] - anchor[1]
      SNAP_MODEL_SCRATCH[14] += inst.snapAnchor[2] - anchor[2]
      blendSimilarity(SNAP_MODEL_SCRATCH, inst.model, w, inst.model)
    }
  }
  inst.outT.set(inst.localT); inst.outR.set(inst.localR); inst.outS.set(inst.localS)
  inst.outModel.set(inst.model)
  inst.outAnchor[0] = anchor[0]; inst.outAnchor[1] = anchor[1]; inst.outAnchor[2] = anchor[2]
  inst.hasOut = true

  // Forward kinematics in topological order, pre-multiplying `rootNorm` at roots
  const nodes = asset.nodes
  const evalOrder = asset.evalOrder
  const wm = inst.worldMats
  for (let k = 0; k < evalOrder.length; k++) {
    const i = evalOrder[k]
    const parent = nodes[i].parent
    writeTrsMat(inst.localT, i * 3, inst.localR, i * 4, inst.localS, i * 3, LOCAL_MAT_SCRATCH, 0)
    if (parent >= 0) {
      mulMat4Into(wm, parent * 16, LOCAL_MAT_SCRATCH, 0, wm, i * 16)
    } else {
      mulMat4Into(asset.rootNorm, 0, LOCAL_MAT_SCRATCH, 0, wm, i * 16)
    }
  }

  const jNodes = asset.jointNodes
  const ibms = asset.inverseBindMatrices
  if (jNodes.length > 0) {
    for (let j = 0; j < jNodes.length; j++) {
      mulMat4Into(wm, jNodes[j] * 16, ibms, j * 16, inst.currJoints, j * 16)
    }
  } else {
    mulMat4Into(asset.rootNorm, 0, asset.bindMeshMatrix, 0, inst.currJoints, 0)
  }

  if (!inst.hasPrevPose) {
    inst.prevJoints.set(inst.currJoints)
    inst.prevModel.set(inst.model)
    inst.hasPrevPose = true
  }
  inst.prevAnchor[0] = anchor[0]
  inst.prevAnchor[1] = anchor[1]
  inst.prevAnchor[2] = anchor[2]

  // Update world-space `p.handR` frame matching `people.ts`/`weapon-pose.ts` convention using the
  // rig-agnostic `asset.rightHandBasis` (derived from finger/thumb bones in `character-format.ts`)
  // and two-hand `handR -> handL` barrel alignment for rifles.
  if (p.handR && asset.bones.rightHand >= 0) {
    const ho = asset.bones.rightHand * 16
    const m = inst.model
    const colWorld = (c: number): [number, number, number] => {
      const bx = wm[ho + c * 4], by = wm[ho + c * 4 + 1], bz = wm[ho + c * 4 + 2]
      const rx = m[0] * bx + m[4] * by + m[8] * bz
      const ry = m[1] * bx + m[5] * by + m[9] * bz
      const rz = m[2] * bx + m[6] * by + m[10] * bz
      const l = Math.hypot(rx, ry, rz) || 1
      return [rx / l, ry / l, rz / l]
    }
    const mx = colWorld(0), my = colWorld(1), mz = colWorld(2)
    const hb = asset.rightHandBasis
    const mapAxis = (o: number): [number, number, number] => {
      const a0 = hb[o], a1 = hb[o + 1], a2 = hb[o + 2]
      const vx = mx[0] * a0 + my[0] * a1 + mz[0] * a2
      const vy = mx[1] * a0 + my[1] * a1 + mz[1] * a2
      const vz = mx[2] * a0 + my[2] * a1 + mz[2] * a2
      const vl = Math.hypot(vx, vy, vz) || 1
      return [vx / vl, vy / vl, vz / vl]
    }
    const hr = mapAxis(0), hu = mapAxis(3), hback = mapAxis(6)
    const wx = m[0] * wm[ho + 12] + m[4] * wm[ho + 13] + m[8] * wm[ho + 14] + m[12] + anchor[0]
    const wy = m[1] * wm[ho + 12] + m[5] * wm[ho + 13] + m[9] * wm[ho + 14] + m[13] + anchor[1]
    const wz = m[2] * wm[ho + 12] + m[6] * wm[ho + 13] + m[10] * wm[ho + 14] + m[14] + anchor[2]
    // `-hu` is the finger/forward axis in world space
    const palmOffset = asset.rightHandPalmOffset
    const rx = wx - hu[0] * palmOffset
    const ry = wy - hu[1] * palmOffset
    const rz = wz - hu[2] * palmOffset

    // Two-handed rifle alignment: when holding/aiming/firing a long gun (and not mid-draw/swap),
    // align the barrel axis (`-u`) from the right trigger palm directly through the left support palm
    // (`R -> L`) with upright sights (`-b` near world +Y) so the rifle forend stays locked in both hands.
    const isTwoHandRifle =
      weaponAnimFamilyOf(p.weaponAnim?.tool) === 'rifle' &&
      !p.weaponAnim?.transition &&
      asset.bones.leftHand >= 0
    let usedTwoHand = false
    if (isTwoHandRifle) {
      const lho = asset.bones.leftHand * 16
      const lwx = m[0] * wm[lho + 12] + m[4] * wm[lho + 13] + m[8] * wm[lho + 14] + m[12] + anchor[0]
      const lwy = m[1] * wm[lho + 12] + m[5] * wm[lho + 13] + m[9] * wm[lho + 14] + m[13] + anchor[1]
      const lwz = m[2] * wm[lho + 12] + m[6] * wm[lho + 13] + m[10] * wm[lho + 14] + m[14] + anchor[2]
      const dx = lwx - rx, dy = lwy - ry, dz = lwz - rz
      const dist = Math.hypot(dx, dy, dz)
      if (dist > 1.2 && dist < 8.5) {
        const fx = dx / dist, fy = dy / dist, fz = dz / dist
        const rvx = -fz, rvy = 0, rvz = fx
        const rl = Math.hypot(rvx, rvy, rvz)
        if (rl > 1e-4) {
          const ux = -fx, uy = -fy, uz = -fz
          const nrx = rvx / rl, nry = 0, nrz = rvz / rl
          const bx = nry * uz - nrz * uy
          const by = nrz * ux - nrx * uz
          const bz = nrx * uy - nry * ux
          p.handR[0] = nrx; p.handR[1] = nry; p.handR[2] = nrz
          p.handR[3] = ux; p.handR[4] = uy; p.handR[5] = uz
          p.handR[6] = bx; p.handR[7] = by; p.handR[8] = bz
          p.handR[9] = rx; p.handR[10] = ry; p.handR[11] = rz
          usedTwoHand = true
        }
      }
    }
    if (!usedTwoHand) {
      p.handR[0] = hr[0]; p.handR[1] = hr[1]; p.handR[2] = hr[2]
      p.handR[3] = hu[0]; p.handR[4] = hu[1]; p.handR[5] = hu[2]
      p.handR[6] = hback[0]; p.handR[7] = hback[1]; p.handR[8] = hback[2]
      p.handR[9] = rx; p.handR[10] = ry; p.handR[11] = rz
    }
  }

  return {
    activeClipName: activeClipObj?.name ?? 'bind',
    activeClipIndex: inst.activeClip,
    activeTime: inst.activeTime,
    blendAlpha,
    upperClipName: upperClipObj?.name ?? null,
    jointCount: Math.max(1, jNodes.length),
  }
}
