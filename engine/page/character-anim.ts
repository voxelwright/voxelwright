// Zero-GC skeletal animation evaluator, cross-fade blender, upper-body combat layer, and locomotion state machine.
//
// Pure TypeScript (no WebGPU imports) so `engine/test/character-skin.mjs` can exercise every pose, blend,
// weapon transition, upper-body layer, vault/get-up clamp, and `handR` weapon alignment directly in Node.
import { drivingBlend } from './car-entry.ts'
import { CHR_STATIC_FLOATS, DEFAULT_CHARACTER_HEIGHT_CELLS, detectRightHandBasis } from './character-format.ts'
import type { CanonicalClipKey, CharacterAsset, CharacterChannel, CharacterClip } from './character-format.ts'
import { applyRagdollPose, blendSimilarity, ragdollRigFor } from './character-ragdoll.ts'
import {
  forwardKinematics, limbRigFor, mulMat4Into, qaxis, qbetween, qmul, quatFromMat, rotateNodeModelAxis, solveTwoBone,
  translateNodeModel, wrapAngle,
} from './character-ik.ts'
import { NAMED } from './moves.ts'
import { chance } from './residents.ts'
import { SF_PLAYER_SKIN, SF_SPECIALIST_SKINS } from './sf-resident-roster.ts'
import { isPistolAnimTool, stabilizeWeaponHandFrame, weaponAnimFamilyOf, type Person, type PersonWeaponAnim, type WeaponTransitionKind } from './people.ts'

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
const RUN_REF_PACE = 37.0
const SPRINT_REF_PACE = 61.0

/**
 * Gait thresholds with hysteresis (#1083, #1176): a pace that hovers at a boundary (a run up a hill of steps, a sprint
 * that slows on a grade) keeps the gait it has instead of switching clips every few frames. Enter at the first value,
 * leave below the second (cells/s).
 */
const RUN_ENTER_PACE = 24
const RUN_EXIT_PACE = 20
const SPRINT_ENTER_PACE = 38
const SPRINT_EXIT_PACE = 34
/** Seconds off the ground before the jump clip takes the body: running down a stepped slope leaves the feet for a frame or two. */
export const ALOFT_GRACE_SECONDS = 0.14
/** How fast the drawn body turns to the way it faces (1/s, exponential): a quarter turn is mostly done in a tenth of a second. */
const TURN_RATE = 14
/** Faster when a weapon is out and the body follows the aim. */
const TURN_RATE_ARMED = 28
/** Backwards locomotion (armed, moving against the way the body faces): enter beyond 105 degrees, leave inside 75. */
const BACK_ENTER = (105 * Math.PI) / 180
const BACK_EXIT = (75 * Math.PI) / 180
/** The most the legs turn from the chest toward the way they walk (radians), split over the spine above them. */
export const MAX_LOCO_WARP = (80 * Math.PI) / 180
/** Lean into a slope: radians of chest pitch per unit grade, and its bounds (uphill forward, downhill back). */
const SLOPE_LEAN_PER_GRADE = 0.32
export const SLOPE_LEAN_UP_MAX = 0.2
export const SLOPE_LEAN_DOWN_MAX = 0.08
/** The most the hips shift vertically so both feet reach uneven ground or steps (cells). */
const SLOPE_HIP_DROP_MAX = 3
/** Ignore per-foot ground samples farther than this from `p.at[1]` (cells: walls, awnings, bridges). */
const FOOT_GROUND_IGNORE = 4
/** A push reels the chest this far at its hardest (radians), the head turning back by half of it, the arms out a little. */
export const REEL_CHEST_MAX = 0.16
const REEL_ARMS_OUT = 0.14
const STRUCK_SECONDS = 0.85
/** A move of the feet further than this in one frame (cells) is a jump across the map, not a step. */
const TELEPORT_CELLS = 30
/** Elbows of a standing body (idle, phone, seated) beyond this many cells out from the shoulder are drawn in (#1130). */
export const ELBOW_SOFT_OUT = 0.9
const ELBOW_OUT_KEEP = 0.2
/** On the phone, each hand within this many cells of the body's middle (the phone is held in both). */
const PHONE_HAND_HALF = 1.4
/** ... and no less than this far in front of the hips (cells): late in the lent clip a hand sank back into the belly. */
const PHONE_HAND_FRONT = 1.2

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
  /** Uniform scale around the feet, shared by the mesh, cadence and ground contacts. */
  readonly heightScale: number
  /** Where in a looping, free-running clip they start (0..1 of it), offset per clip so idle and walk do not line up. */
  readonly phase: number
  /** Idle playback rate (about 0.92 to 1.08), so people standing together do not breathe in time. */
  readonly idleRate: number
}

// Standing centimetres, including shoes and hair. The packs share a 176 cm rig
// space for retargeting. Give each silhouette its own stature in the world,
// then vary repeat wearers by a few cm. The elder's idle already stoops.
const STATURE_CM = new Map<string, number>([
  [SF_PLAYER_SKIN, 182],
  [SF_SPECIALIST_SKINS.patrol, 188], [SF_SPECIALIST_SKINS.pursuit, 185],
  [SF_SPECIALIST_SKINS.courier, 173], [SF_SPECIALIST_SKINS.barista, 165],
  [SF_SPECIALIST_SKINS.chef, 181], [SF_SPECIALIST_SKINS.clerk, 174],
  ['resident-01-tech-founder', 184], ['resident-02-ai-engineer', 172],
  ['resident-03-marina-runner', 169], ['resident-04-fidi-executive', 189],
  ['resident-05-dog-walker', 166], ['resident-06-mission-muralist', 175],
  ['resident-07-haight-musician', 183], ['resident-08-ocean-beach-surfer', 187],
  ['resident-09-bike-messenger', 171], ['resident-10-chinatown-elder', 177],
  ['resident-11-north-beach-writer', 179], ['resident-12-streetwear-sneakerhead', 190],
  ['resident-13-pier39-tourist', 176], ['resident-14-college-student', 185],
  ['resident-15-muni-commuter', 168],
])
/** Idle playback rate spread, either way. */
const IDLE_RATE_SPREAD = 0.08

/** The same person (by seed) wearing the same pack (by id) always gets the same variety. */
export function crowdVariety(seed: number, packId: string, player = false): CrowdVariety {
  const cm = STATURE_CM.get(packId)
  const scale = cm === undefined ? 1 : cm / (DEFAULT_CHARACTER_HEIGHT_CELLS * 10)
  if (player) return { heightScale: scale, phase: 0, idleRate: 1 }
  // Two draws averaged: most people near the middle, a few at either end, as heights are.
  const own = (chance(seed, 1097) + chance(seed, 1098)) - 1
  return {
    heightScale: packId === SF_PLAYER_SKIN ? scale : scale * (1 + own * (cm === undefined ? 0.06 : 0.04)),
    phase: chance(seed, 1100),
    idleRate: 1 + (chance(seed, 1101) * 2 - 1) * IDLE_RATE_SPREAD,
  }
}

const NO_VARIETY: CrowdVariety = { heightScale: 1, phase: 0, idleRate: 1 }

/** Per-character persistent animation state (one per visible player or NPC seed). */
export interface CharacterAnimInstance {
  /** The pack it plays. Swapped in place (same skeleton) when the pack is lent more clips (`character-borrow.ts`). */
  asset: CharacterAsset
  /** This person's height, start phase and idle rate (`crowdVariety`); players keep their model's height. */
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
  /** The clip blending out is held in step with the one blending in: a gait change that matched their stride. */
  prevInStep: boolean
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
  upperPrevMaxTime: number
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
  /** Clip-choice memory: gait with hysteresis, time off the ground, backwards (#1083, #1176). */
  readonly loco: LocoState
  /** Playback rate of the active clip, which the outgoing clip keeps while it blends out. */
  activeRate: number
  prevRate: number
  /** Where the feet were last frame (absolute cells), and the ground velocity eased over a few frames (cells/s). */
  readonly lastAt: [number, number, number]
  hasLastAt: boolean
  velX: number
  velZ: number
  /** Rise over run of the ground under the feet along the way they go, eased (+ uphill). */
  grade: number
  /** The way the drawn body faces (radians, `Person.yaw`'s convention), turned smoothly toward `p.yaw`. */
  facing: number
  hasFacing: boolean
  carryWeight: number
  /** How far the legs turn from the chest toward the way they go (radians), eased. */
  warp: number
  /** This loop's idle cadence (a rate factor) and how many loops of the standing clip have played (#1130). */
  cadence: number
  cycles: number
  /** Per-foot grounding state (model-space Y offsets in cells, #1078): smoothed across walking steps. */
  footOffL: number
  footOffR: number
  hipOff: number
  lastGroundY: number
  hasFootGround: boolean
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
    prevInStep: false,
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
    upperPrevMaxTime: Infinity,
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
    loco: { gait: 0, aloftFor: 0, backwards: false },
    activeRate: 1,
    prevRate: 1,
    lastAt: [0, 0, 0],
    hasLastAt: false,
    velX: 0,
    velZ: 0,
    grade: 0,
    facing: 0,
    hasFacing: false,
    carryWeight: 0,
    warp: 0,
    cadence: 1,
    cycles: 0,
    footOffL: 0,
    footOffR: 0,
    hipOff: 0,
    lastGroundY: 0,
    hasFootGround: false,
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

// Only the orientation blends. The attachment position follows the animated
// palm each frame, including through an interrupted raise or a change of heading.
const oldGrip = new Float32Array(16), newGrip = new Float32Array(16)
function gripRotation(h: Float64Array, out: Float32Array): void {
  for (let k = 0; k < 3; k++) {
    out[k] = h[k]
    out[4 + k] = h[3 + k]
    out[8 + k] = h[6 + k]
  }
}

// Keep the lowered arm from the idle take, but close the gripping fingers as in
// the recorded one-hand take. Index drives all four fingers on the player rig.
const gripChannels = new WeakMap<CharacterClip, CharacterChannel[]>()
function holdSidearm(inst: CharacterAnimInstance, weight: number): void {
  const a = inst.asset
  const clip = a.clips[pickAlias(a, 'pistolAim1h', 'pistolAim2h')]
  if (!clip) return
  let channels = gripChannels.get(clip)
  if (!channels) {
    channels = clip.channels.filter(c => c.path === 'rotation' && /RightHand(?:Index|Thumb)\d+$/i.test(a.nodes[c.node].name))
    gripChannels.set(clip, channels)
  }
  for (const ch of channels) {
    sampleChannel(ch, 0, inst.upperT, inst.upperR, inst.upperS)
    blendRotation(inst.upperR, inst.localR, ch.node * 4, 1 - weight)
  }
}

/** Resolves the weapon action clip (fire > swap/draw/holster > ADS aim > ready hold) for a `PersonWeaponAnim`. */
function chooseWeaponClip(asset: CharacterAsset, wa: PersonWeaponAnim, own: boolean): ClipChoice | null {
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
      // The long one-hand take has six frames of lead-in and lowers the hand
      // past neutral after frame 31. Play the response and recovery on the shot clock.
      const sourceDuration = asset.clips[fireIdx].duration
      const longTake = fireIdx === asset.clipAliases.pistolFire1h && Math.abs(sourceDuration - 35 / 30) < 0.001 &&
        asset.clips[fireIdx].name.startsWith('Pistol Fire Right Hand')
      const clipDur = longTake ? 0.36 : Math.max(0.18, Math.min(0.65, sourceDuration))
      if (wa.fireAge <= clipDur) {
        return {
          clip: fireIdx,
          loop: false,
          rate: 1,
          maxTime: longTake ? 31 / 30 : clipDur,
          restartToken: wa.fireSeq ?? 0,
          drivenTime: longTake ? (6 + 25 * wa.fireAge / clipDur) / 30 : wa.fireAge,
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

  // The ordinary idle leaves one hand by the thigh. Layer it over walking legs too.
  if (own && (fam === 'pistol1h' || fam === 'pistol2h')) {
    const idle = pickAlias(asset, 'idle')
    if (idle >= 0) return { clip: idle, loop: true, rate: 1 }
  }

  // 4. Armed ready hold / carry stance
  const holdIdx =
    fam === 'pistol2h' ? pickAlias(asset, 'pistolHold2h', 'pistolAim2h') :
    fam === 'pistol1h' ? pickAlias(asset, 'pistolAim1h', 'pistolHold2h') :
    fam === 'rifle' ? pickAlias(asset, 'rifleHold', 'rifleAim') : -1
  if (holdIdx >= 0) return { clip: holdIdx, loop: true, rate: 1 }
  return null
}

/**
 * What the clip choice remembers from frame to frame (#1083, #1176): the gait it shows, how long the feet have been off
 * the ground and whether the legs run backwards. Without it (`chooseClipPlanForPerson` alone) the choice is memoryless.
 */
export interface LocoState {
  /** 0 standing, 1 walk, 2 run, 3 sprint. */
  gait: number
  /** Seconds off the ground in a row. */
  aloftFor: number
  /** Moving against the way the body faces (armed): the walk or run plays backwards. */
  backwards: boolean
}

/** The gait a pace asks for, keeping the one shown (`was`) inside the hysteresis bands. */
export function gaitFor(walking: number, running: number, pace: number, was: number): number {
  if (walking <= 0.12) return 0
  if (pace >= SPRINT_ENTER_PACE || (was === 3 && pace >= SPRINT_EXIT_PACE)) return 3
  if (running > 0.35 || pace >= RUN_ENTER_PACE || (was >= 2 && (pace >= RUN_EXIT_PACE || running > 0.25))) return 2
  return 1
}

/** Picks the base locomotion/full-body clip AND optional upper-body combat/action overlay from `Person`. */
export function chooseClipPlanForPerson(
  asset: CharacterAsset,
  p: Person,
  override?: CharacterClipOverride | null,
  loco?: LocoState | null,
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

  // A driver pitches forward while the last hand is still letting go.
  if (p.struck?.pronePhase !== undefined && asset.clipAliases.getUpProne !== undefined) {
    const clip = asset.clipAliases.getUpProne
    return { base: { clip, loop: false, rate: 0, drivenTime: p.struck.pronePhase * asset.clips[clip].duration }, upper: null }
  }

  // A confined driver turns through one recorded step. Align each rig's
  // left reach at 0.09 s and play one gait cycle per second into the run.
  if (p.struck?.catchAt) {
    const clip = asset.clipAliases.briskWalk ?? asset.clipAliases.walk
    if (clip !== undefined) {
      const time = timeAtGaitPhase(asset, clip, p.struck.t - 0.09)
      return { base: { clip, loop: true, rate: 1, drivenTime: time }, upper: null }
    }
  }

  // 1b. Physical car-entry skeletal sequence (#1279: real clips car_open / car_pull / car_enter, full-body)
  if (p.carEntry) {
    const ce = p.carEntry
    const c =
      ce.phase === 'open' ? pickAlias(asset, 'carOpen', 'idle') :
      ce.phase === 'pull' ? pickAlias(asset, 'carPull', 'carOpen', 'idle') :
      pickAlias(asset, 'carEnter', 'drive', 'sit', 'idle')
    if (c >= 0) {
      const rawDur = asset.clips[c].duration
      const frac = Math.max(0, Math.min(1, ce.t / Math.max(0.05, ce.duration)))
      return { base: { clip: c, loop: false, rate: 1, maxTime: rawDur, drivenTime: frac * rawDur }, upper: null }
    }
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
  if (p.move?.move === NAMED.car_open && asset.clipAliases.carOpen !== undefined) {
    const c = asset.clipAliases.carOpen
    return { base: { clip: c, loop: false, rate: 1, maxTime: asset.clips[c].duration, drivenTime: Math.min(asset.clips[c].duration, Math.max(0, p.move.t)) }, upper: null }
  }
  if (p.move?.move === NAMED.car_pull && asset.clipAliases.carPull !== undefined) {
    const c = asset.clipAliases.carPull
    return { base: { clip: c, loop: false, rate: 1, maxTime: asset.clips[c].duration, drivenTime: Math.min(asset.clips[c].duration, Math.max(0, p.move.t)) }, upper: null }
  }
  if (p.move?.move === NAMED.car_enter && asset.clipAliases.carEnter !== undefined) {
    const c = asset.clipAliases.carEnter
    return { base: { clip: c, loop: false, rate: 1, maxTime: asset.clips[c].duration, drivenTime: Math.min(asset.clips[c].duration, Math.max(0, p.move.t)) }, upper: null }
  }
  if ((p.reading ?? 0) > 0.05 && asset.clipAliases.phoneRead !== undefined) {
    return { base: { clip: asset.clipAliases.phoneRead, loop: true, rate: 1 }, upper: null }
  }

  // Compute upper-body action (weapon fire/swap/aim/hold > named emote). A push (`struck`: bumping a counter, a
  // shoulder in a crowd, a blow) is no clip: the hit reaction threw both hands up before the face and curled the neck
  // (#1131). `stepCharacterAnim` reels the chest the way it was pushed and brings it upright again.
  let action: ClipChoice | null = null
  if (p.weaponAnim) {
    action = chooseWeaponClip(asset, p.weaponAnim, !!p.own)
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
  if (p.aloft && (!loco || loco.aloftFor >= ALOFT_GRACE_SECONDS)) {
    const c = pickAlias(asset, 'jump', 'fall', 'idle')
    return { base: { clip: c >= 0 ? c : 0, loop: false, rate: 1 }, upper: action }
  }

  // 6. Ground locomotion (crouch / walk / run / sprint / idle)
  const walking = p.walking ?? 0
  const running = p.running ?? 0
  const pace = p.pace ?? (walking > 0.1 ? (running > 0.3 ? 32 : 14.5) : 0)

  let base: ClipChoice
  const isMoving = walking > 0.12
  const gait = gaitFor(walking, running, pace, loco ? loco.gait : 0)
  if (loco) loco.gait = gait
  // Backwards (armed, moving against the facing): the same cycle played in reverse, so the feet stay planted.
  const dir = loco?.backwards && isMoving ? -1 : 1

  if (p.crouching) {
    if (isMoving) {
      const c = pickAlias(asset, 'crouchWalk', 'walk', 'crouch', 'idle')
      base = { clip: c >= 0 ? c : 0, loop: true, rate: dir * Math.max(0.55, Math.min(1.6, pace / 12)) }
    } else {
      const c = pickAlias(asset, 'crouch', 'idle')
      base = { clip: c >= 0 ? c : 0, loop: true, rate: 1 }
    }
  } else if (isMoving) {
    // The shipped Sprint clips are an armed sprint: hands held near the chest and barely swinging (#1136). Use them
    // only while a weapon is out, where the weapon layer replaces the arms anyway; unarmed, the Run cycle plays faster
    // so the arms pump. A pack with no Run keeps its Sprint.
    const armed = Boolean(p.weaponAnim?.tool)
    if (gait === 3 && asset.clipAliases.sprint !== undefined && (armed || asset.clipAliases.run === undefined)) {
      base = { clip: asset.clipAliases.sprint, loop: true, rate: dir * gaitRate(asset, asset.clipAliases.sprint, pace, SPRINT_REF_PACE) }
    } else if (gait >= 2) {
      const c = pickAlias(asset, 'run', 'sprint', 'walk', 'idle')
      const ref = c === asset.clipAliases.sprint ? SPRINT_REF_PACE : c === asset.clipAliases.walk ? WALK_REF_PACE : RUN_REF_PACE
      base = { clip: c >= 0 ? c : 0, loop: true, rate: dir * gaitRate(asset, c, pace, ref) }
    } else {
      const brisk = asset.clipAliases.briskWalk
      const c = brisk !== undefined && pace > maxWalkPace(asset) ? brisk : pickAlias(asset, 'walk', 'run', 'idle')
      base = { clip: c >= 0 ? c : 0, loop: true, rate: dir * gaitRate(asset, c, pace, WALK_REF_PACE) }
    }
  } else {
    const idle = pickAlias(asset, 'idle')
    base = { clip: idle >= 0 ? idle : 0, loop: true, rate: 1 }
  }

  // Keep the combat layer running across starts and stops. Otherwise the arms fade
  // back to the run before the standing stance has finished blending in (#1405).
  if (action) {
    if (!isMoving && !p.crouching) return { base: action, upper: p.weaponAnim ? action : null }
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

/** Measure side-on takes from the reach of the arms. Bone axes vary with the rig (#1405). */
function clipAimYawCorrection(asset: CharacterAsset, clipIdx: number, cache: Map<number, number>): number {
  const hit = cache.get(clipIdx)
  if (hit !== undefined) return hit
  let corr = 0
  const a = asset.clipAliases
  const isAimOrFire =
    clipIdx === a.pistolAim1h || clipIdx === a.pistolFire1h ||
    clipIdx === a.pistolAim2h || clipIdx === a.pistolFire67 || clipIdx === a.pistolFireDeagle ||
    clipIdx === a.rifleAim || clipIdx === a.rifleFire || clipIdx === a.awpFire || clipIdx === a.aim
  const hand = clipIdx === a.rifleAim || clipIdx === a.rifleFire || clipIdx === a.awpFire
    ? asset.bones.leftHand : asset.bones.rightHand
  if (isAimOrFire && hand >= 0 && asset.bones.head >= 0 && asset.bones.hips >= 0) {
    const clip = asset.clips[clipIdx]
    const n = asset.nodes.length
    const t = new Float32Array(n * 3), r = new Float32Array(n * 4), s = new Float32Array(n * 3), wm = new Float32Array(n * 16)
    evalClipTrs(asset, clip, Math.min(0.05, clip.duration * 0.2), t, r, s)
    forwardKinematics(asset, t, r, s, wm)
    const ho = asset.bones.head * 16, wrist = hand * 16
    const x = wm[wrist + 12] - wm[ho + 12], z = wm[wrist + 14] - wm[ho + 14]
    const yaw = Math.atan2(x, -z)
    if (Math.hypot(x, z) > 1 && Math.abs(yaw) > 0.7) corr = yaw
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

// The street cast's shared Idle take pulls both clavicles down and forward
// when retargeted. Measure the constant rotation offset once in chest space.
// A fixed offset keeps shoulder motion through the cycle. Its inverse on the
// upper arm preserves the swing and wrist orientation without stretching bones.
interface ShoulderFit { shoulder: number; arm: number; delta: Float64Array }
interface FreeArmFit { shoulders: ShoulderFit[]; hands: number[]; elbows: number[] }
const freeArmFits = new WeakMap<CharacterClip, FreeArmFit>()

function fitFreeArms(asset: CharacterAsset, clip: number, r: Float32Array): void {
  const a = asset.clipAliases
  if (clip !== a.idle && clip !== a.walk && clip !== a.briskWalk && clip !== a.run) return
  // A borrowed brisk walk has a different donor from the elder’s slow
  // shuffle. Calibrate it separately and leave the original stoop alone.
  const ref = asset.clips[clip === a.briskWalk ? clip : a.idle ?? -1]
  if (!ref) return
  let fit = freeArmFits.get(ref)
  if (!fit) {
    fit = { shoulders: [], hands: [], elbows: [] }
    freeArmFits.set(ref, fit)
    if (!asset.materials[0]?.name?.startsWith('tripo_material_')) return
    for (let i = 0; i < asset.nodes.length; i++) {
      if (/hand(?:(?:index|thumb)[1-4])?$/i.test(asset.nodes[i].name)) fit.hands.push(i)
    }
    const rig = limbRigFor(asset)
    for (const chain of [rig.armL, rig.armR]) {
      if (!chain) continue
      if (ref.name === 'Old Man Idle') fit.elbows.push(chain[1])
      if (ref.name !== 'Idle' && clip !== a.briskWalk) continue
      const arm = chain[0], shoulder = asset.nodes[arm].parent
      if (shoulder < 0 || !/shoulder$/i.test(asset.nodes[shoulder].name)) continue
      const channel = ref.channels.find(c => c.node === shoulder && c.path === 'rotation')
      if (!channel) continue
      const initial = new Float32Array(asset.nodes.length * 4)
      sampleChannel(channel, 0, initial, initial, initial)
      const o = shoulder * 4, delta = new Float64Array(8)
      // Inverse reference rotation times the model's own rest rotation.
      for (let i = o; i < o + 3; i++) initial[i] *= -1
      qmul(initial, o, asset.nodes[shoulder].rotation, 0, delta, 0)
      for (let i = 0; i < 4; i++) delta[4 + i] = i === 3 ? delta[i] : -delta[i]
      fit.shoulders.push({ shoulder: o, arm: arm * 4, delta })
    }
  }
  for (const { shoulder, arm, delta } of fit.shoulders) {
    qmul(r, shoulder, delta, 0, r, shoulder)
    qmul(delta, 4, r, arm, r, arm)
  }
  // One index chain deforms all four fingers. A transferred curl can fold
  // the tips right through the palm. Keep the sculpted, already curled rest
  // shape plus a little motion, fading out extreme rotations continuously.
  for (const i of fit.hands) relaxJoint(asset, r, i, 0.25)
  // Keep the elder's stoop and let the empty hands settle below the waist.
  if (clip === a.idle) for (const i of fit.elbows) relaxJoint(asset, r, i, 1.5)
}

// Bias toward the sculpted pose. Near rest, a gain of 0.25 retains one
// part motion to four parts rest. The dot product keeps q and -q equivalent.
function relaxJoint(asset: CharacterAsset, r: Float32Array, i: number, gain: number): void {
  const q = asset.nodes[i].rotation, o = i * 4
  const dot = q[0] * r[o] + q[1] * r[o + 1] + q[2] * r[o + 2] + q[3] * r[o + 3]
  const weight = gain * dot
  for (let j = 0; j < 4; j++) r[o + j] = q[j] + r[o + j] * weight
  const inv = 1 / Math.hypot(r[o], r[o + 1], r[o + 2], r[o + 3])
  for (let j = 0; j < 4; j++) r[o + j] *= inv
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
    blendRotation(fromR, toR, o4, weight)
  }
}

function blendRotation(fromR: Float32Array, toR: Float32Array, o4: number, weight: number): void {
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

/** Crossfade the two real takes while the vehicle frame unwinds the entrance turn.
 * The upper buffers are free here, before the action layer is sampled. */
function settleIntoSeat(inst: CharacterAnimInstance, time: number, t: Float32Array, r: Float32Array, s: Float32Array): void {
  const { asset } = inst
  const { carEnter, drive } = asset.clipAliases
  if (carEnter === undefined || drive === undefined) return
  const weight = drivingBlend(time / Math.max(0.05, asset.clips[carEnter].duration))
  if (weight <= 0) return
  evalClipTrs(asset, asset.clips[drive], 0, inst.upperT, inst.upperR, inst.upperS)
  blendTrsInPlace(asset.nodes.length, inst.upperT, inst.upperR, inst.upperS, t, r, s, 1 - weight)
}

function wrapTime(t: number, duration: number, loop: boolean, maxTime = Infinity): number {
  const cap = Math.min(duration, maxTime)
  if (cap <= 1e-6) return 0
  if (!loop) return Math.max(0, Math.min(cap, t))
  const m = t % cap
  return m < 0 ? m + cap : m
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
  facing?: number,
): void {
  const at = p.ragdollPose?.feetPos ?? p.at
  const yaw = p.ragdollPose?.yaw ?? facing ?? p.yaw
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

  // Scaled about the feet: a crowd's own heights (`crowdVariety`), except in a car (or sliding into the seat
  // during `car_enter`, #1279), where the body is fitted to the cabin.
  let scale = heightScale
  let yLift = 0
  const seatBlend = p.inCar ? 1 : (p.carEntry?.phase === 'enter' ? Math.max(0, Math.min(1, p.carEntry.seatBlend ?? 0)) : 0)
  if (seatBlend > 0) {
    const cabinH = p.cabinHeight ?? 10.2
    const cabinHalfW = p.cabinHalfW ?? 3.4
    const hScale = Math.max(0.62, Math.min(0.95, (cabinH - 0.8) / Math.max(8, bounds.heightCells * 0.68)))
    const wScale = Math.max(0.65, Math.min(1, (cabinHalfW - 0.25) / Math.max(2.2, bounds.radiusCells * 0.72)))
    const carScale = Math.min(hScale, wScale)
    const carLift = -bounds.seatHipYCells * carScale * 0.42
    scale = heightScale + (carScale - heightScale) * seatBlend
    yLift = carLift * seatBlend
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
  const v = inst.variety
  if (v === NO_VARIETY) return 1
  if (isStandingClip(asset, clip)) return v.idleRate * inst.cadence
  if (isGaitClip(asset, clip)) return 1 / v.heightScale
  return 1
}

/** A clip someone plays standing about (idle, on the phone, seated): it loops for as long as they stand. */
export function isStandingClip(asset: CharacterAsset, clip: number): boolean {
  const a = asset.clipAliases
  return clip >= 0 && (clip === a.idle || clip === a.phoneRead || clip === a.sit)
}

/** A walking, running or sprinting cycle, whose feet must stay in step across a change of gait. */
export function isGaitClip(asset: CharacterAsset, clip: number): boolean {
  const a = asset.clipAliases
  return clip >= 0 && (clip === a.walk || clip === a.briskWalk || clip === a.run || clip === a.sprint || clip === a.crouchWalk)
}

/**
 * Standing loops play a little slower or faster each time round (#1130): a shopper's glance at the phone or an idle's
 * weight shift came round on the same beat every 8 s, and in step with everyone else's. Each loop takes a new
 * factor, 0.78 to 1.06 (a mean of 0.92: loops a little longer than authored), drawn from the person and the loop count.
 */
export const CADENCE_MIN = 0.78
export const CADENCE_SPAN = 0.28
export function cadenceFor(phase: number, cycle: number): number {
  return CADENCE_MIN + CADENCE_SPAN * chance(Math.floor(phase * 4294967296) >>> 0, 1130 + cycle)
}

// Each clip belongs to one rig, even as borrowing replaces its pack object.
interface Stride { lead: number; pace: number; beats: number[] }
const strides = new WeakMap<CharacterClip, Stride>()
const GAIT_SAMPLES = 60

const MAX_GAIT_RATE = 1.75

/** A shuffle can only speed up so far. Beyond that use a full-length walking take. */
function maxWalkPace(asset: CharacterAsset): number {
  const walk = asset.clipAliases.walk
  const pace = walk === undefined ? 0 : measureStride(asset, walk).pace
  return pace > 0 ? pace * MAX_GAIT_RATE : Infinity
}

export function needsBriskWalk(asset: CharacterAsset): boolean {
  return maxWalkPace(asset) < WALK_REF_PACE
}

function gaitRate(asset: CharacterAsset, clip: number, pace: number, fallback: number): number {
  const stride = measureStride(asset, clip)
  const ref = stride.pace > 0 ? stride.pace : fallback
  return Math.max(0.35, Math.min(MAX_GAIT_RATE, pace / ref))
}

/**
 * When in a gait cycle the left foot is furthest ahead of the right (seconds): the cycle's phase 0, measured from the
 * feet in the model's frame (forward is -Z), so a walk and a run line up by where the feet are, not by clip time.
 */
export function leftFootForwardTime(asset: CharacterAsset, clip: number): number {
  return measureStride(asset, clip).lead
}

/** The ball of a planted foot travels backwards by the distance the body should cover.
 * Measure both shoes during the same pass that finds stride phase. Use the median so
 * toe-off, heel strike and a small loop seam cannot dictate cadence. Units are cells/s. */
function measureStride(asset: CharacterAsset, clip: number): Stride {
  const c = asset.clips[clip]
  if (!c) return { lead: 0, pace: 0, beats: [] }
  const cached = strides.get(c)
  if (cached) return cached
  const rig = limbRigFor(asset)
  const stride: Stride = { lead: 0, pace: 0, beats: [0, 0.25, 0.5, 0.75, 1] }
  if (c.duration > 1e-4 && rig.legL && rig.legR) {
    const n = asset.nodes.length
    const t = new Float32Array(n * 3), r = new Float32Array(n * 4), sc = new Float32Array(n * 3), wm = new Float32Array(n * 16)
    const lf = rig.legL[2], rf = rig.legR[2]
    let lead = Infinity
    const count = GAIT_SAMPLES
    const reach = new Float32Array(count)
    const y = new Float32Array(count * 2), z = new Float32Array(count * 2)
    const left = (rig.toeL >= 0 ? rig.toeL : lf) * 16
    const right = (rig.toeR >= 0 ? rig.toeR : rf) * 16
    for (let k = 0; k < count; k++) {
      const time = (k / count) * c.duration
      evalClipTrs(asset, c, time, t, r, sc)
      forwardKinematics(asset, t, r, sc, wm)
      const ahead = wm[lf * 16 + 14] - wm[rf * 16 + 14]
      reach[k] = ahead
      if (ahead < lead) { lead = ahead; stride.lead = time }
      y[k] = wm[left + 13]; z[k] = wm[left + 14]
      y[k + count] = wm[right + 13]; z[k + count] = wm[right + 14]
    }
    // The elder shuffles and a sprinter flies. They pass the supporting foot
    // at different fractions of the cycle. Match both passes and both reaches.
    const first = Math.round(stride.lead * count / c.duration)
    const at = (k: number) => reach[(first + k) % count]
    let opposite = 0
    for (let k = 1; k < count; k++) if (at(k) > at(opposite)) opposite = k
    if (lead < 0 && at(opposite) > 0) {
      let a = 1, b = opposite + 1
      while (a < opposite && at(a) < 0) a++
      while (b < count && at(b) > 0) b++
      const pass = (k: number) => (k - at(k) / (at(k) - at(k - 1))) / count
      stride.beats = [0, pass(a), opposite / count, pass(b), 1]
    }
    const speeds: number[] = []
    for (const start of [0, count]) {
      const floor = Math.min(...y.subarray(start, start + count))
      for (let k = 0; k < count; k++) {
        if (y[start + k] > floor + 0.15) continue
        const dz = z[start + (k + 1) % count] - z[start + (k + count - 1) % count]
        if (dz > 0) speeds.push(dz * count / (2 * c.duration))
      }
    }
    speeds.sort((a, b) => a - b)
    if (speeds.length >= 4) stride.pace = speeds[Math.floor(speeds.length / 2)]
  }
  strides.set(c, stride)
  return stride
}

/** Where a gait clip is in its stride at `time`, 0..1 from the left foot's furthest reach forward. */
export function gaitPhase(asset: CharacterAsset, clip: number, time: number): number {
  const c = asset.clips[clip]
  if (!c || c.duration <= 1e-4) return 0
  const { lead, beats } = measureStride(asset, clip)
  const f = (time - lead) / c.duration
  const u = f - Math.floor(f)
  let k = 0
  while (k < 3 && u >= beats[k + 1]) k++
  return (k + (u - beats[k]) / (beats[k + 1] - beats[k])) / 4
}

/** The time in a gait clip at stride phase `phase` (0..1). */
export function timeAtGaitPhase(asset: CharacterAsset, clip: number, phase: number): number {
  const c = asset.clips[clip]
  if (!c || c.duration <= 1e-4) return 0
  const { lead, beats } = measureStride(asset, clip)
  const u = (phase - Math.floor(phase)) * 4
  const k = Math.floor(u)
  const t = lead + (beats[k] + (u - k) * (beats[k + 1] - beats[k])) * c.duration
  return t % c.duration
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

const smoothstep01 = (x: number): number => { const t = Math.max(0, Math.min(1, x)); return t * t * (3 - 2 * t) }

/** How hard a push still reels the body, 0..1, `t` seconds after it: in within 0.07 s, upright again by about 0.8 s. */
export function reelEnvelope(t: number): number {
  if (!(t >= 0) || t >= STRUCK_SECONDS) return 0
  return smoothstep01(t / 0.07) * (1 - smoothstep01((t - 0.16) / 0.62))
}

const SLOPE_Q = new Float64Array(4)
const FOOT_Q = new Float64Array(4)
const END_Q = new Float64Array(4)
const FOOT_AT = new Float64Array(6)

/**
 * Samples the highest valid ground elevation (world cells) along a foot's load-bearing centerline (ankle, midfoot,
 * and ball/toe base) and returns the offset relative to `py` in model-space cells (`(ground - py) / scale`).
 *
 * Sampling the load-bearing arch instead of an inflated outer toe-box hull keeps each shoe grounded on the surface
 * carrying its weight: an outer toe tip merely grazing an adjacent +1-voxel step no longer hoists the whole foot
 * 10 cm into midair with a hiked knee (`plaza`), while a foot whose ankle, midfoot, or ball rests on a +1 step rises
 * cleanly onto it (`lamp`, camber steps) and a heel on an upper tread never sinks when the toes overhang a lower tread.
 */
function sampleFootGround(
  wm: Float32Array,
  ankle: number,
  toe: number,
  px: number, py: number, pz: number,
  cosYaw: number, sinYaw: number,
  scale: number,
  footGround: (x: number, z: number, refY?: number) => number,
): number {
  const ax = wm[ankle * 16 + 12], az = wm[ankle * 16 + 14]
  const tx = toe >= 0 ? wm[toe * 16 + 12] : ax
  const tz = toe >= 0 ? wm[toe * 16 + 14] : az - 1.4

  let best = -Infinity
  let hits = 0
  const probe = (lx: number, lz: number): void => {
    const wx = px + scale * (cosYaw * lx - sinYaw * lz)
    const wz = pz + scale * (sinYaw * lx + cosYaw * lz)
    const gy = footGround(wx, wz, py)
    if (Number.isFinite(gy) && Math.abs(gy - py) <= FOOT_GROUND_IGNORE) {
      if (gy > best) best = gy
      hits++
    }
  }
  probe(ax, az)
  probe(0.5 * (ax + tx), 0.5 * (az + tz))
  probe(tx, tz)
  if (!hits) return 0
  return Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, (best - py) / scale))
}

/**
 * Model-space corrections laid over the clips (#1083, #1130, #1131, #1176, #1078), on `inst.localR`/`localT`:
 *  - legs turned toward the way an armed body moves, the chest kept on its aim (strafing, backing off);
 *  - a lean into a slope, and each foot grounded onto the slope or discrete per-foot voxel step with hips shifted so
 *    neither shoe clips or floats;
 *  - a reel the way a push went, the head held up, the arms a little out;
 *  - elbows drawn in toward the sides in a standing loop (a phone held at the waist splayed them 17 to 28 cm).
 */
function adjustPose(
  inst: CharacterAnimInstance,
  p: Person,
  plan: LayeredClipPlan,
  override: CharacterClipOverride | null | undefined,
  speedH: number,
  dt: number,
  snapImmediate: boolean,
  teleported: boolean,
): void {
  const asset = inst.asset
  if (override?.clip || p.inCar || p.carEntry || p.ragdollPose?.limbs?.length || p.vaulting || p.gettingUp || p.struck?.pronePhase !== undefined || (p.down ?? 0) > 0.05) {
    inst.footOffL = 0; inst.footOffR = 0; inst.hipOff = 0; inst.hasFootGround = false
    return
  }
  const rig = limbRigFor(asset)
  if (rig.hips < 0 || !rig.spine.length) return
  const warp = Math.abs(inst.warp) > 1e-3 ? inst.warp : 0
  // A frame or two off the ground (the grace before the jump clip) still stands on the slope.
  const grounded = inst.loco.aloftFor < ALOFT_GRACE_SECONDS && !p.frame && !p.canopy
  const hasFootSample = grounded && Boolean(rig.legL && rig.legR && (p.footGround || p.footGroundL !== undefined || p.footGroundR !== undefined))
  // The slope, as rise per cell along the model's own X and Z (feet at the origin, facing -Z).
  let gmx = 0, gmz = 0
  if (grounded && speedH > 2 && Math.abs(inst.grade) > 0.02) {
    const c = Math.cos(inst.facing), s = Math.sin(inst.facing)
    const vx = inst.velX / speedH, vz = inst.velZ / speedH
    gmx = inst.grade * (c * vx + s * vz)
    gmz = inst.grade * (-s * vx + c * vz)
  }
  const sloped = Math.abs(gmx) + Math.abs(gmz) > 0.02
  const reel = p.struck && (p.down ?? 0) < 0.5 ? reelEnvelope(p.struck.t) : 0
  const standing = !plan.upper && !reel && isStandingClip(asset, plan.base.clip)
  if (!warp && !sloped && !reel && !standing && !hasFootSample && !inst.hasFootGround) return

  const wm = inst.worldMats
  const n = rig.spine.length
  forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)

  // 1. Legs toward the way they go: the hips turn, the spine turns back by as much, so the chest keeps its aim.
  if (warp) {
    // Positive Person yaw turns -Z toward +X, opposite a positive Y-axis rotation.
    rotateNodeModelAxis(asset, wm, inst.localR, rig.hips, 0, 1, 0, -warp)
    for (const b of rig.spine) rotateNodeModelAxis(asset, wm, inst.localR, b, 0, 1, 0, warp / n)
    forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
  }

  // 2. The chest leans: into a slope along the way up (back a little going down), and the way a push went. One axis,
  // split over the spine, so the bones turned in turn agree; the head comes back by half to keep the eyes level.
  let tx = 0, tz = 0
  if (sloped) {
    const g = Math.hypot(gmx, gmz)
    const lean = Math.max(-SLOPE_LEAN_DOWN_MAX, Math.min(SLOPE_LEAN_UP_MAX, g * SLOPE_LEAN_PER_GRADE * Math.sign(inst.grade))) * (armed(p) ? 0.5 : 1)
    // Toward the way up, which is along the gradient: (gmx, gmz) / g.
    tx += (gmx / g) * lean * Math.sign(inst.grade); tz += (gmz / g) * lean * Math.sign(inst.grade)
  }
  if (reel && p.struck) {
    const c = Math.cos(inst.facing), s = Math.sin(inst.facing)
    const wx = p.struck.way[0], wz = p.struck.way[2]
    let mx = c * wx + s * wz, mz = -s * wx + c * wz
    const ml = Math.hypot(mx, mz)
    if (ml > 1e-4) { mx /= ml; mz /= ml; tx += mx * REEL_CHEST_MAX * reel; tz += mz * REEL_CHEST_MAX * reel }
  }
  const tilt = Math.hypot(tx, tz)
  if (tilt > 1e-4) {
    // Turning +Y toward (tx, tz) is a turn about up x dir = (tz, 0, -tx).
    for (const b of rig.spine) rotateNodeModelAxis(asset, wm, inst.localR, b, tz, 0, -tx, tilt / n)
    const head = rig.neck >= 0 ? rig.neck : rig.head
    rotateNodeModelAxis(asset, wm, inst.localR, head, tz, 0, -tx, -tilt * 0.5)
    forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
  }

  // 3. Reeling, the arms go out a little for balance (never up before the face).
  if (reel) {
    const chest = rig.spine[n - 1]
    for (const arm of [rig.armL, rig.armR]) {
      if (!arm) continue
      const side = Math.sign(wm[arm[0] * 16 + 12] - wm[chest * 16 + 12]) || 1
      rotateNodeModelAxis(asset, wm, inst.localR, arm[0], 0, 0, side, REEL_ARMS_OUT * reel)
    }
  }

  // 4. Per-foot grounding & slope IK (#1176, #1078): each foot is placed on its ground (sampled per shoe footprint
  // when available, or the slope plane through the origin), with the hips shifted so neither leg stretches past reach
  // nor clips into a +1-voxel camber/terrace step. Flat terraces yield zero offset.
  if (rig.legL && rig.legR && (sloped || hasFootSample || inst.hasFootGround)) {
    const legs = [rig.legL, rig.legR] as const
    const scale = inst.variety.heightScale || 1
    let shiftL = 0, shiftR = 0, hipShift = 0

    for (let k = 0; k < 2; k++) {
      const f = legs[k][2] * 16
      FOOT_AT[k * 3] = wm[f + 12]; FOOT_AT[k * 3 + 1] = wm[f + 13]; FOOT_AT[k * 3 + 2] = wm[f + 14]
    }

    if (hasFootSample) {
      const py = p.at[1]
      const cosYaw = Math.cos(inst.facing), sinYaw = Math.sin(inst.facing)
      const dL = p.footGroundL !== undefined
        ? Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, (p.footGroundL - py) / scale))
        : p.footGround ? sampleFootGround(wm, rig.legL[2], rig.toeL, p.at[0], py, p.at[2], cosYaw, sinYaw, scale, p.footGround) : 0
      const dR = p.footGroundR !== undefined
        ? Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, (p.footGroundR - py) / scale))
        : p.footGround ? sampleFootGround(wm, rig.legR[2], rig.toeR, p.at[0], py, p.at[2], cosYaw, sinYaw, scale, p.footGround) : 0

      const ankleLiftL = FOOT_AT[1] - rig.ankleLY
      const ankleLiftR = FOOT_AT[4] - rig.ankleRY
      const toeLiftL = rig.toeL >= 0 ? wm[rig.toeL * 16 + 13] - rig.toeLY : ankleLiftL
      const toeLiftR = rig.toeR >= 0 ? wm[rig.toeR * 16 + 13] - rig.toeRY : ankleLiftR
      const liftL = Math.max(0, Math.min(ankleLiftL, toeLiftL))
      const liftR = Math.max(0, Math.min(ankleLiftR, toeLiftR))
      const wL = 1 - smoothstep01((liftL - 0.25) / 1.0)
      const wR = 1 - smoothstep01((liftR - 0.25) / 1.0)
      const rawL = dL >= 0 ? Math.max(0, dL - liftL) : dL * wL
      const rawR = dR >= 0 ? Math.max(0, dR - liftR) : dR * wR
      const isSit = p.move?.move === NAMED.sit
      const rawHip = isSit ? 0 : Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, Math.min(rawL, rawR)))

      if (!inst.hasFootGround || snapImmediate || teleported || (p.walking ?? 0) <= 0.12) {
        inst.footOffL = rawL
        inst.footOffR = rawR
        inst.hipOff = rawHip
      } else {
        const dpy = (py - inst.lastGroundY) / scale
        const kDown = 1 - Math.exp(-dt * 18)
        const kHip = 1 - Math.exp(-dt * 14)
        inst.footOffL = Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, inst.footOffL - dpy))
        inst.footOffR = Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, inst.footOffR - dpy))
        inst.hipOff = Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, inst.hipOff - dpy))
        inst.footOffL = rawL >= inst.footOffL ? rawL : inst.footOffL + (rawL - inst.footOffL) * kDown
        inst.footOffR = rawR >= inst.footOffR ? rawR : inst.footOffR + (rawR - inst.footOffR) * kDown
        inst.hipOff = inst.hipOff + (rawHip - inst.hipOff) * kHip
      }
      inst.lastGroundY = py
      inst.hasFootGround = true
      shiftL = inst.footOffL
      shiftR = inst.footOffR
      hipShift = inst.hipOff
    } else if (inst.hasFootGround) {
      if (snapImmediate || teleported) {
        inst.footOffL = 0; inst.footOffR = 0; inst.hipOff = 0; inst.hasFootGround = false
      } else {
        const kDecay = Math.exp(-dt * 14)
        inst.footOffL *= kDecay; inst.footOffR *= kDecay; inst.hipOff *= kDecay
        if (Math.abs(inst.footOffL) < 1e-3 && Math.abs(inst.footOffR) < 1e-3 && Math.abs(inst.hipOff) < 1e-3) {
          inst.footOffL = 0; inst.footOffR = 0; inst.hipOff = 0; inst.hasFootGround = false
        }
      }
      shiftL = inst.footOffL
      shiftR = inst.footOffR
      hipShift = inst.hipOff
    }

    if (sloped && !hasFootSample) {
      shiftL += gmx * FOOT_AT[0] + gmz * FOOT_AT[2]
      shiftR += gmx * FOOT_AT[3] + gmz * FOOT_AT[5]
      hipShift = Math.max(-SLOPE_HIP_DROP_MAX, Math.min(hipShift, shiftL, shiftR))
    }

    const tiltAnkle = sloped && !hasFootSample
    if (tiltAnkle || Math.abs(shiftL) > 1e-4 || Math.abs(shiftR) > 1e-4 || Math.abs(hipShift) > 1e-4) {
      if (Math.abs(hipShift) > 1e-4) {
        translateNodeModel(asset, wm, inst.localT, rig.hips, 0, hipShift, 0)
        forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
      }
      if (tiltAnkle) qbetween(0, 1, 0, -gmx, 1, -gmz, SLOPE_Q, 0)
      for (let k = 0; k < 2; k++) {
        const s = k === 0 ? shiftL : shiftR
        if (!tiltAnkle && Math.abs(s - hipShift) < 1e-4) continue
        const c = legs[k][2]
        const fx = FOOT_AT[k * 3], fy = FOOT_AT[k * 3 + 1], fz = FOOT_AT[k * 3 + 2]
        quatFromMat(wm, c * 16, FOOT_Q, 0)
        if (tiltAnkle) qmul(SLOPE_Q, 0, FOOT_Q, 0, END_Q, 0)
        else { END_Q[0] = FOOT_Q[0]; END_Q[1] = FOOT_Q[1]; END_Q[2] = FOOT_Q[2]; END_Q[3] = FOOT_Q[3] }
        fitLeg(inst, legs[k], fx, fy + s, fz, 1, END_Q)
      }
    }
  }

  // 5. Standing about, an elbow further out than ELBOW_SOFT_OUT from the shoulder swings in toward the side, the whole
  // arm turning at the shoulder about the body's forward axis: the lent phone clip held each hand about 29 cm out at the
  // hip with the elbows splayed (#1130), and with the hands left there no bend of the arm brings an elbow in. The hand
  // comes in front of the belly with it and keeps its own turn (a phone's screen still faces the eyes).
  if (standing) {
    const relaxed = plan.base.clip === asset.clipAliases.idle && freeArmFits.get(asset.clips[plan.base.clip])?.shoulders.length
    const chest = rig.spine[n - 1]
    for (const arm of [rig.armL, rig.armR]) {
      if (!arm) continue
      const [a, b, c] = arm
      const side = Math.sign(wm[a * 16 + 12] - wm[chest * 16 + 12]) || 1
      const out = (wm[b * 16 + 12] - wm[a * 16 + 12]) * side
      // Let the wrists fall under the restored shoulders in a relaxed idle.
      const limit = relaxed ? 0.46 : ELBOW_SOFT_OUT
      if (out <= limit) continue
      const down = wm[a * 16 + 13] - wm[b * 16 + 13]
      const r = Math.hypot(out, down)
      const want = limit + (out - limit) * ELBOW_OUT_KEEP
      if (!(r > want)) continue
      const swing = Math.atan2(out, down) - Math.asin(want / r)
      if (!(swing > 1e-4)) continue
      // Turning down toward the outside is +angle about (0, 0, side); in is the other way.
      rotateNodeModelAxis(asset, wm, inst.localR, a, 0, 0, side, -swing)
      if (!relaxed) rotateNodeModelAxis(asset, wm, inst.localR, c, 0, 0, side, swing)
    }
    // On the phone both hands hold it: a hand further than PHONE_HAND_HALF from the middle comes in, and one not
    // PHONE_HAND_FRONT ahead of the hips comes forward, bending the elbow.
    if (plan.base.clip === asset.clipAliases.phoneRead) {
      forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
      const mid = wm[chest * 16 + 12]
      for (const arm of [rig.armL, rig.armR]) {
        if (!arm) continue
        const [a, b, c] = arm
        const side = Math.sign(wm[a * 16 + 12] - mid) || 1
        const off = (wm[c * 16 + 12] - mid) * side
        const front = wm[rig.hips * 16 + 14] - PHONE_HAND_FRONT // forward is -Z
        if (off <= PHONE_HAND_HALF && wm[c * 16 + 14] <= front) continue
        solveTwoBone(asset, wm, inst.localR, arm, mid + side * Math.min(off, PHONE_HAND_HALF), wm[c * 16 + 13], Math.min(wm[c * 16 + 14], front),
          wm[b * 16 + 12] - wm[a * 16 + 12], wm[b * 16 + 13] - wm[a * 16 + 13], wm[b * 16 + 14] - wm[a * 16 + 14], 1)
      }
    }
  }
}

/** Carry the captured knee bend to a new ankle target. Project against
 * the original leg first. Using the new target can reverse a shallow bend,
 * and a raised shoe can point behind the runner during the swing. */
export function fitLeg(
  inst: CharacterAnimInstance, leg: readonly [number, number, number],
  x: number, y: number, z: number, weight: number, endRot?: Float64Array,
): void {
  if (!(weight > 0)) return
  const w = inst.worldMats
  const h = leg[0] * 16 + 12, k = leg[1] * 16 + 12, f = leg[2] * 16 + 12
  const ax = w[f] - w[h], ay = w[f+1] - w[h+1], az = w[f+2] - w[h+2]
  const kx = w[k] - w[h], ky = w[k+1] - w[h+1], kz = w[k+2] - w[h+2]
  const along = (kx*ax + ky*ay + kz*az) / Math.max(1e-6, ax*ax + ay*ay + az*az)
  const px = kx - along*ax, py = ky - along*ay, pz = kz - along*az
  // Keep the lateral bend. Reflect hyperextension toward model forward
  // (-Z) and round off the last 2 cm so the pole never vanishes or flips
  // as the leg straightens. A normal forward bend passes through unchanged.
  const depth = Math.abs(pz)
  const forward = depth < 0.2 ? 0.1 + depth*depth / 0.4 : depth
  // The two-bone solve normalizes the pole, so scaling it cannot fade
  // the knee correction. Fade the solved rotations as a unit instead.
  const { asset, localR, blendR } = inst
  if (weight < 1) {
    // The previous clip has already blended into localR.
    for (const node of leg) {
      const o = node * 4
      for (let i = o; i < o + 4; i++) blendR[i] = localR[i]
    }
  }
  solveTwoBone(asset, w, localR, leg, x, y, z, px, py, -forward, 1, endRot)
  if (weight < 1) for (const node of leg) blendRotation(blendR, localR, node * 4, weight)
}

/** A step around the door can move one shoe length horizontally, with
 * height set by the pavement. A diverted driver's catch also limits height. */
function fitFootContact(
  inst: CharacterAnimInstance, leg: readonly [number, number, number],
  x: number, y: number, z: number, weight: number, kind: 'step' | 'catch', swing = 0,
): void {
  const { asset, worldMats: wm, localT, localR, localS } = inst
  const catching = kind === 'catch'
  const limit = catching ? 1.5 : 2.4, reach = limit - 1e-4 // allow for Float32 rounding
  const f = leg[2] * 16 + 12
  const ax = wm[f], ay = wm[f+1], az = wm[f+2]
  const dx = x - ax, dy = y - ay, dz = z - az
  // Let a swinging foot keep the lift and most of the travel from the clip.
  const distance = Math.hypot(dx, catching ? dy : 0, dz)
  const fit = Math.min(1 - 0.65 * swing, reach / Math.max(1e-5, distance))
  const targetY = catching ? ay + dy * fit : y + Math.max(0, -dy) * swing
  fitLeg(inst, leg, ax + dx * fit, targetY, az + dz * fit, weight)
  forwardKinematics(asset, localT, localR, localS, wm, leg)

  // Blended rotations trace an arc. Project any overshoot back onto
  // the limit using the blended knee direction and shoe orientation.
  const mx = wm[f] - ax, my = wm[f+1] - ay, mz = wm[f+2] - az
  const moved = Math.hypot(mx, catching ? my : 0, mz)
  if (moved <= limit) return
  const s = reach / moved
  const h = leg[0] * 16 + 12, k = leg[1] * 16 + 12
  solveTwoBone(asset, wm, localR, leg, ax + mx*s, catching ? ay + my*s : wm[f+1], az + mz*s,
    wm[k] - wm[h], wm[k+1] - wm[h+1], wm[k+2] - wm[h+2], 1)
}

/** Keep the supporting shoe in world space as the actor turns. */
function plantFeet(inst: CharacterAnimInstance, p: Person, anchor: readonly number[]): void {
  const steps = p.carEntry?.steps ?? p.struck?.steps
  const catchAt = p.struck?.catchAt
  // Only the left shoe bears weight during the turn. Let the recorded
  // heel strike and toe-off run freely on either side of 0.21–0.43 s.
  const age = p.struck?.t ?? 0
  const weight = catchAt ? smoothstep01((age - 0.11) / 0.10) * (1 - smoothstep01((age - 0.43) / 0.10)) : steps?.weight
  if (!weight || (catchAt && !isGaitClip(inst.asset, inst.activeClip))) return
  const { asset, model: m, worldMats: wm, localT, localR, localS } = inst
  const rig = limbRigFor(asset)
  const scale = Math.hypot(m[0], m[1], m[2])
  const inv = 1 / (scale * scale)
  for (let i = 0; i < (catchAt ? 1 : 2); i++) {
    const leg = i ? rig.legR : rig.legL
    const at = i ? steps?.right : catchAt ?? steps?.left
    if (!leg || !at) continue
    // Lift the ankle above the pavement in world space before applying
    // the inverse of the tilted, uniformly scaled seat frame.
    const x = at[0] - anchor[0] - m[12], z = at[2] - anchor[2] - m[14]
    const dy = at[1] - anchor[1] - m[13] + scale * (i ? rig.ankleRY : rig.ankleLY)
    const tx = (x*m[0] + dy*m[1] + z*m[2]) * inv
    const y = (x*m[4] + dy*m[5] + z*m[6]) * inv
    const tz = (x*m[8] + dy*m[9] + z*m[10]) * inv
    if (catchAt) fitFootContact(inst, leg, tx, y, tz, weight, 'catch')
    else if (at.length === 4 && p.carEntry && p.carEntry.phase !== 'enter') {
      fitFootContact(inst, leg, tx, y, tz, weight, 'step', smoothstep01(at[3]))
    } else fitLeg(inst, leg, tx, y, tz, weight)
  }
  forwardKinematics(asset, localT, localR, localS, wm)
}

// The get-up was recorded with a gap under the hips and boots. On a
// borrowed take even the fingers can miss the ground. Keep just the outer
// samples of each joint's skin after upload, including the blending weights.
const supportSkin = new WeakMap<CharacterAsset['nodes'], Float32Array>()
export function cacheSupportSkin(asset: CharacterAsset): Float32Array {
  const known = supportSkin.get(asset.nodes)
  if (known) return known
  const { jointNodes, staticVertices: xyz, skinJoints, skinWeights } = asset
  const scores = new Float32Array(jointNodes.length * 27).fill(-Infinity)
  const indices = new Int32Array(scores.length).fill(-1)
  for (let v = 0; v < xyz.length / CHR_STATIC_FLOATS; v++) {
    const i = v * CHR_STATIC_FLOATS
    let j = 4*v
    for (let k = j + 1; k < 4*v + 4; k++) if (skinWeights[k] > skinWeights[j]) j = k
    let slot = skinJoints[j] * 27
    for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++, slot++) {
      const d = x * xyz[i] + y * xyz[i+1] + z * xyz[i+2]
      if (d > scores[slot]) { scores[slot] = d; indices[slot] = v }
    }
  }
  const samples: number[] = []
  for (const v of new Set(indices)) {
    if (v < 0) continue
    const i = v * CHR_STATIC_FLOATS
    let j = 4*v
    for (let k = j + 1; k < 4*v + 4; k++) if (skinWeights[k] > skinWeights[j]) j = k
    const name = asset.nodes[jointNodes[skinJoints[j]]].name
    const side = /left(hand|forearm)/i.test(name) ? 1 : /right(hand|forearm)/i.test(name) ? 2 : 0
    samples.push(side, xyz[i], xyz[i+1], xyz[i+2])
    // Match skinMatrix's normalization and identity fallback. A negative
    // matrix offset marks an unweighted vertex that stays at bind height.
    const k = 4*v
    const sum = skinWeights[k] + skinWeights[k+1] + skinWeights[k+2] + skinWeights[k+3]
    if (sum / 65535 < 0.0001) samples.push(-1, 0, 0, 0, 0, 0, 0, 0)
    else for (let n = k; n < k + 4; n++) samples.push(skinJoints[n]*16, skinWeights[n] / sum)
  }
  const result = Float32Array.from(samples)
  supportSkin.set(asset.nodes, result)
  return result
}

function writeJointPalette(inst: CharacterAnimInstance): void {
  const { jointNodes, inverseBindMatrices } = inst.asset
  for (let j = 0; j < jointNodes.length; j++) {
    mulMat4Into(inst.worldMats, jointNodes[j] * 16, inverseBindMatrices, j * 16, inst.currJoints, j * 16)
  }
}

const low = new Float64Array(3)
/** Phase is a normalized fraction of the recorded prone take. Heights are in model cells. */
function groundLanding(inst: CharacterAnimInstance, phase: number): void {
  const { asset, currJoints: m, worldMats: w, localT, localR, localS } = inst
  const rig = limbRigFor(asset)
  if (rig.hips < 0 || !rig.armL || !rig.armR) return
  const samples = cacheSupportSkin(asset)
  writeJointPalette(inst)
  low.fill(Infinity)
  for (let i = 0; i < samples.length; i += 12) {
    const fixed = samples[i+4] < 0
    let h = fixed ? samples[i+2] : 0
    if (!fixed) for (let k = i+4; k < i+12; k += 2) {
      const j = samples[k]
      h += samples[k+1] * (m[j+1]*samples[i+1] + m[j+5]*samples[i+2] + m[j+9]*samples[i+3] + m[j+13])
    }
    const part = samples[i]
    if (h < low[part]) low[part] = h
  }
  if (!Number.isFinite(low[0])) return
  const settle = 1 - smoothstep01((phase - 0.43) / 0.14)
  const dy = Math.max(-1.4, Math.min(1, 0.04 - low[0])) * settle
  translateNodeModel(asset, w, localT, rig.hips, 0, dy, 0)
  // The hands take the weight first and lift last. Solve against the
  // previous shoulder positions before moving the whole hierarchy.
  for (let side = 1; side <= 2; side++) {
    if (!Number.isFinite(low[side])) continue
    const arm = side === 1 ? rig.armL : rig.armR
    const a = arm[0]*16, b = arm[1]*16, h = arm[2]*16
    const weight = low[side] + dy < 0 ? settle : 1 - smoothstep01((phase - 0.30) / 0.14)
    // With a short upper arm a wrist directly under the shoulder can be
    // closer than the elbow can fold. Spread the palm along the pavement.
    const y = w[h+13] + 0.04 - low[side] - dy
    const x = w[h+12] - w[a+12], z = w[h+14] - w[a+14]
    const upper = Math.hypot(w[b+12] - w[a+12], w[b+13] - w[a+13], w[b+14] - w[a+14])
    const lower = Math.hypot(w[h+12] - w[b+12], w[h+13] - w[b+13], w[h+14] - w[b+14])
    const min = Math.sqrt(Math.max(0, (Math.abs(upper - lower) + 0.1) ** 2 - (y - w[a+13]) ** 2))
    const spread = Math.max(1, min / Math.max(1e-5, Math.hypot(x, z)))
    solveTwoBone(asset, w, localR, arm, w[a+12] + x*spread, y, w[a+14] + z*spread,
      w[b+12] - w[a+12], w[b+13] - w[a+13], w[b+14] - w[a+14], weight)
  }
  forwardKinematics(asset, localT, localR, localS, w)
}

/** Close the second hand around the driver's sleeve. Both poses have
 * the same view origin. Read the actual bent forearm after the wrist solve,
 * then restore the first hand if the shoulders had to come forward. */
export function braceDriverArm(player: CharacterAnimInstance, driver: CharacterAnimInstance, weight: number): void {
  const arm = limbRigFor(driver.asset).armL
  const rig = limbRigFor(player.asset), primary = rig.armR
  if (!arm || weight <= 0 || !rig.armL || !primary) return
  const w = driver.worldMats, m = driver.model, p = player.model
  const e = arm[1] * 16 + 12, h = arm[2] * 16 + 12
  const x = w[h] + (w[e] - w[h]) * 0.48
  const y = w[h+1] + (w[e+1] - w[h+1]) * 0.48
  const z = w[h+2] + (w[e+2] - w[h+2]) * 0.48
  const dx = m[12] - p[12] + m[0]*x + m[4]*y + m[8]*z
  const dy = m[13] - p[13] + m[1]*x + m[5]*y + m[9]*z
  const dz = m[14] - p[14] + m[2]*x + m[6]*y + m[10]*z
  // Touch the near surface of the sleeve, not its centre line.
  const k = 1 - 0.55 / Math.max(1, Math.hypot(dx, dz))
  const wm = player.worldMats
  const a = primary[0]*16, b = primary[1]*16, c = primary[2]*16
  const rx = wm[c+12], ry = wm[c+13], rz = wm[c+14]
  const px = wm[b+12] - wm[a+12], py = wm[b+13] - wm[a+13], pz = wm[b+14] - wm[a+14]
  quatFromMat(wm, c, wristBeforeBrace, 0)
  reachForGrip(player, false, dx*k, dy, dz*k, weight)
  solveTwoBone(player.asset, wm, player.localR, primary, rx, ry, rz, px, py, pz, 1, wristBeforeBrace)
  forwardKinematics(player.asset, player.localT, player.localR, player.localS, wm)
  player.outT.set(player.localT)
  player.outR.set(player.localR)
  writeJointPalette(player)
}

const wristBeforeBrace = new Float64Array(4)
const leftPalms = new WeakMap<CharacterAsset, Float32Array<ArrayBuffer>>()
const palmTurn = new Float64Array(4)
const palmRot = new Float64Array(4)

/** Keep the palm on the moving contact through the final blended pose. The
 * target is in world cells, the arm solve in unscaled model cells. */
function reachForGrip(inst: CharacterAnimInstance, right: boolean, dx: number, dy: number, dz: number, weight: number, opening = false): void {
  if (weight < 1e-4) return
  const { asset, model: m, worldMats: wm, localT, localR, localS } = inst
  const rig = limbRigFor(asset)
  const arm = right ? rig.armR : rig.armL
  if (!arm) return
  const inv = 1 / (m[0] ** 2 + m[1] ** 2 + m[2] ** 2)
  const x = (dx * m[0] + dy * m[1] + dz * m[2]) * inv
  const y = (dx * m[4] + dy * m[5] + dz * m[6]) * inv
  const z = (dx * m[8] + dy * m[9] + dz * m[10]) * inv
  const a = arm[0] * 16 + 12, b = arm[1] * 16 + 12, c = arm[2] * 16 + 12
  const palm = asset.rightHandPalmOffset
  const upper = Math.hypot(wm[b] - wm[a], wm[b+1] - wm[a+1], wm[b+2] - wm[a+2])
  const lower = Math.hypot(wm[c] - wm[b], wm[c+1] - wm[b+1], wm[c+2] - wm[b+2])
  const span = upper + lower + palm
  // Lead a low pull with the collarbone. Once the handle is below
  // the relaxed wrist, roll the shoulder toward it by up to 23 degrees
  // before asking the knees or spine to make up the remaining distance.
  const clavicle = right ? rig.shoulderR : rig.shoulderL
  const roll = Math.min(0.4, Math.max(0, (wm[a+1] - y - span + 1.7) * 0.2)) * weight
  if (opening && roll > 0 && clavicle >= 0 && asset.nodes[arm[0]].parent === clavicle) {
    const h = clavicle * 16 + 12
    const sx = wm[a] - wm[h], sy = wm[a+1] - wm[h+1], sz = wm[a+2] - wm[h+2]
    const tx = x - wm[h], ty = y - wm[h+1], tz = z - wm[h+2]
    const ax = sy * tz - sz * ty, ay = sz * tx - sx * tz, az = sx * ty - sy * tx
    const al = Math.hypot(ax, ay, az)
    if (al > 1e-4) {
      rotateNodeModelAxis(asset, wm, localR, clavicle, ax / al, ay / al, az / al, roll)
      forwardKinematics(asset, localT, localR, localS, wm)
    }
  }
  const drop = opening && rig.legL && rig.legR ? Math.min(1, Math.max(0, wm[a+1] - y - span + 0.75)) : 0
  // A low handle needs a bend at the waist. Turn the torso only as far
  // as necessary, with a small reserve to keep the elbow unlocked.
  const spine = rig.spine[0]
  if (spine !== undefined) {
    const h = spine * 16 + 12
    const sx = wm[a] - wm[h], sy = wm[a+1] - wm[h+1], sz = wm[a+2] - wm[h+2]
    const tx = x - wm[h], ty = y + drop - wm[h+1], tz = z - wm[h+2]
    const l = Math.hypot(sx, sy, sz), d = Math.hypot(tx, ty, tz)
    const ax = sy * tz - sz * ty, ay = sz * tx - sx * tz, az = sx * ty - sy * tx
    const al = Math.hypot(ax, ay, az)
    if (al > 1e-4) {
      const now = Math.atan2(al, sx * tx + sy * ty + sz * tz)
      const reach = Math.acos(Math.max(-1, Math.min(1, (l*l + d*d - (span - 0.2) ** 2) / (2*l*d))))
      if (now > reach) {
        const bend = Math.min(0.76, now - reach) * weight
        rotateNodeModelAxis(asset, wm, localR, spine, ax / al, ay / al, az / al, bend)
        // Keep the captured gaze and let the free arm hang under its
        // shoulder as the torso leans into the pull.
        if (opening) {
          if (rig.neck >= 0) rotateNodeModelAxis(asset, wm, localR, rig.neck, ax / al, ay / al, az / al, -bend)
          const free = right ? rig.armL : rig.armR
          if (free) rotateNodeModelAxis(asset, wm, localR, free[0], ax / al, ay / al, az / al, -0.7 * bend)
        }
        forwardKinematics(asset, localT, localR, localS, wm)
      }
    }
  }
  // Shorter arms and low doors need the knees to give as well. Move the
  // pelvis by the remaining reach, preserving both shoe contacts and the
  // original knee poles. Never stretch a bone to make up the difference.
  const rx = x - wm[a], ry = y + drop - wm[a+1], rz = z - wm[a+2]
  const distance = Math.hypot(rx, ry, rz)
  if ((drop > 0 || distance > span - 0.05) && rig.hips >= 0 && rig.legL && rig.legR) {
    const k = weight * Math.max(0, Math.min(2.2 - drop, distance - span + 0.05)) / Math.max(distance, 1e-5)
    const dx = rx * k, dy = ry * k - drop * weight, dz = rz * k
    translateNodeModel(asset, wm, localT, rig.hips, dx, dy, dz)
    // Before recomputing the hierarchy the legs still have the previous
    // origin. Solve for the inverse displacement in that frame.
    for (let i = 0; i < 2; i++) {
      const leg = i ? rig.legR : rig.legL
      const hip = leg[0]*16 + 12, knee = leg[1]*16 + 12, ankle = leg[2]*16 + 12
      solveTwoBone(asset, wm, localR, leg, wm[ankle] - dx, wm[ankle+1] - dy, wm[ankle+2] - dz,
        wm[knee] - wm[hip], wm[knee+1] - wm[hip+1], wm[knee+2] - wm[hip+2], 1)
    }
    forwardKinematics(asset, localT, localR, localS, wm)
  }
  let basis = asset.rightHandBasis
  if (!right) {
    let left = leftPalms.get(asset)
    if (!left) {
      left = detectRightHandBasis(asset.nodes, { ...asset.bones, rightHand: arm[2] }, asset.bounds).basis
      leftPalms.set(asset, left)
    }
    basis = left
  }
  const hx = -basis[3], hy = -basis[4], hz = -basis[5]
  const fx = wm[c-12] * hx + wm[c-8] * hy + wm[c-4] * hz
  const fy = wm[c-11] * hx + wm[c-7] * hy + wm[c-3] * hz
  const fz = wm[c-10] * hx + wm[c-6] * hy + wm[c-2] * hz
  const vx = x - wm[a], vy = y - wm[a+1], vz = z - wm[a+2]
  const d = Math.max(1e-5, Math.hypot(vx, vy, vz))
  const ux = vx / d, uy = vy / d, uz = vz / d
  let ox = ux * palm, oy = uy * palm, oz = uz * palm
  // If the hand is drawn in to the chest, aiming straight out can put
  // the wrist inside the elbow's folding limit. Let the wrist drop and
  // turn the palm back up to the contact, without changing either bone.
  const fold = Math.abs(upper - lower) + 0.15
  if (palm > 0 && d < fold + palm) {
    const along = Math.max(-palm, Math.min(palm, (d*d + palm*palm - fold*fold) / (2*d)))
    const side = right ? -0.6 : 0.6
    const dot = side*ux + uy - 0.4*uz
    const px = side - ux*dot, py = 1 - uy*dot, pz = -0.4 - uz*dot
    const across = Math.sqrt(Math.max(0, palm*palm - along*along)) / Math.max(1e-5, Math.hypot(px, py, pz))
    ox = ux*along + px*across; oy = uy*along + py*across; oz = uz*along + pz*across
  }
  qbetween(fx, fy, fz, ox, oy, oz, palmTurn)
  palmTurn[0] *= weight; palmTurn[1] *= weight; palmTurn[2] *= weight
  palmTurn[3] = 1 + (palmTurn[3] - 1) * weight
  const len = Math.hypot(palmTurn[0], palmTurn[1], palmTurn[2], palmTurn[3]) || 1
  for (let k = 0; k < 4; k++) palmTurn[k] /= len
  quatFromMat(wm, c - 12, palmRot, 0)
  qmul(palmTurn, 0, palmRot, 0, palmRot, 0)
  const blend = (1 - weight) / Math.max(1e-5, Math.hypot(wm[b] - wm[a], wm[b+1] - wm[a+1], wm[b+2] - wm[a+2]))
  solveTwoBone(asset, wm, localR, arm, x - ox, y - oy, z - oz,
    (wm[b] - wm[a]) * blend + (right ? 0.6 : -0.6) * weight, (wm[b+1] - wm[a+1]) * blend - weight,
    (wm[b+2] - wm[a+2]) * blend + (opening ? 1.4 : 0.4) * weight, weight, palmRot)
  forwardKinematics(asset, localT, localR, localS, wm)
}

function armed(p: Person): boolean {
  return Boolean(p.weaponAnim?.tool)
}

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

  // How the body moves over the ground (#1083, #1176): velocity, the slope it walks on, time off its feet.
  const feetAt = p.ragdollPose?.feetPos ?? p.at
  const targetYaw = p.ragdollPose?.yaw ?? p.yaw
  let teleported = !inst.hasLastAt
  if (inst.hasLastAt && dt > 1e-4) {
    const dx = feetAt[0] - inst.lastAt[0], dy = feetAt[1] - inst.lastAt[1], dz = feetAt[2] - inst.lastAt[2]
    const run = Math.hypot(dx, dz)
    if (run > TELEPORT_CELLS || Math.abs(dy) > TELEPORT_CELLS) teleported = true
    else {
      const k = 1 - Math.exp(-dt * 10)
      inst.velX += (dx / dt - inst.velX) * k
      inst.velZ += (dz / dt - inst.velZ) * k
      // Rise over run while on the ground and going somewhere; a step of a stepped slope is one frame's jump in
      // height, so the grade is eased over a fifth of a second. Standing, it fades (the way uphill is not known).
      // (Each frame's own rise is not clamped: a one-cell step over 0.6 cells of run is a grade of 1.7 for that frame,
      // and clamping it read a 30% stepped street as 18%. The eased grade is.)
      if (!p.aloft && !p.inCar && !p.frame && run / dt > 2) {
        const g = Math.max(-4, Math.min(4, dy / run))
        inst.grade = Math.max(-1, Math.min(1, inst.grade + (g - inst.grade) * (1 - Math.exp(-dt * 5))))
      } else if (!p.aloft || inst.loco.aloftFor >= ALOFT_GRACE_SECONDS) inst.grade *= Math.exp(-dt * 3)
    }
  }
  if (teleported) { inst.velX = 0; inst.velZ = 0; inst.grade = 0 }
  inst.lastAt[0] = feetAt[0]; inst.lastAt[1] = feetAt[1]; inst.lastAt[2] = feetAt[2]
  inst.hasLastAt = true
  inst.loco.aloftFor = p.aloft ? inst.loco.aloftFor + dt : 0

  // Armed, the body faces the aim and may move any way: the legs go the way it moves (backwards past 105 degrees).
  const armed = Boolean(p.weaponAnim?.tool)
  const speedH = Math.hypot(inst.velX, inst.velZ)
  const steering = armed && !p.inCar && !p.ragdollPose?.limbs?.length && (p.walking ?? 0) > 0.12 && speedH > 2 && !override?.clip
  // Crouched, the cycle plays in reverse like any other, but the legs are not turned to the way they go.
  const directional = steering && !p.crouching
  let relMove = 0
  if (steering) {
    const fx = Math.sin(targetYaw), fz = -Math.cos(targetYaw), rx = Math.cos(targetYaw), rz = Math.sin(targetYaw)
    relMove = Math.atan2(inst.velX * rx + inst.velZ * rz, inst.velX * fx + inst.velZ * fz)
    const a = Math.abs(relMove)
    inst.loco.backwards = inst.loco.backwards ? a > BACK_EXIT : a > BACK_ENTER
  } else inst.loco.backwards = false

  const plan = chooseClipPlanForPerson(asset, p, override, override?.clip ? null : inst.loco)
  const want = plan.base
  // A clip held by an override from the first frame starts at its beginning, not at the phase the idle was given.
  if (!inst.hasPrevPose && override?.clip) inst.activeTime = 0
  const snapImmediate = !inst.hasPrevPose || (override?.time !== undefined && Number.isFinite(override.time))
  const tokenChanged = want.restartToken !== undefined && want.restartToken !== inst.activeRestartToken

  if (want.clip !== inst.activeClip || tokenChanged) {
    // A change of gait (walk, run, sprint) keeps the feet in step: the new cycle starts where the old one's feet were.
    const stride = !override?.clip && want.drivenTime === undefined && !tokenChanged && isGaitClip(asset, inst.activeClip) && isGaitClip(asset, want.clip)
      ? gaitPhase(asset, inst.activeClip, inst.activeTime) : -1
    // Leaving the sequence on foot must keep the last drawn grip, plants
    // and seat fit. Re-sampling the unadjusted clip would drop all three.
    const leftCarMotion = !override?.clip && !p.inCar && !p.carEntry && (inst.activeClip === asset.clipAliases.carEnter
      || inst.activeClip === asset.clipAliases.carOpen || inst.activeClip === asset.clipAliases.carPull)
    if (snapImmediate) {
      inst.prevClip = -1
      inst.blendElapsed = inst.blendDuration
    } else if (leftCarMotion || (inst.prevClip >= 0 && inst.blendElapsed < inst.blendDuration)) {
      snapshotPose(inst, want.drivenTime !== undefined ? COMBAT_BLEND_SECONDS : CLIP_BLEND_SECONDS)
      inst.prevClip = -1
      inst.blendElapsed = inst.blendDuration
    } else {
      inst.prevClip = inst.activeClip
      inst.prevTime = inst.activeTime
      inst.prevLoop = inst.activeLoop
      inst.prevMaxTime = inst.activeMaxTime
      inst.prevPinHipsXZ = inst.activePinHipsXZ
      inst.prevRate = inst.activeRate
      inst.prevInStep = stride >= 0
      inst.blendElapsed = 0
      inst.blendDuration = p.struck?.pronePhase !== undefined ? 0.22 : want.drivenTime !== undefined ? COMBAT_BLEND_SECONDS : CLIP_BLEND_SECONDS
    }
    inst.activeClip = want.clip
    // A looping clip that runs free starts at this person's own phase, so a crowd that sets off together does not step
    // together (#1097); a driven or one-shot clip, or one held by an override, starts where it is told.
    inst.activeTime = want.drivenTime ?? (plan.upper === want && inst.upperClip === want.clip ? inst.upperTime
      : stride >= 0 ? timeAtGaitPhase(asset, want.clip, stride)
      : want.loop && !override?.clip ? startTime(inst.variety, asset, want.clip) : 0)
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
    const before = inst.activeTime
    inst.activeTime = wrapTime(inst.activeTime + dt * speedMul, activeClipObj.duration, inst.activeLoop, inst.activeMaxTime)
    // Round again: a standing loop takes this time round's cadence (#1130).
    if (inst.activeLoop && speedMul > 0 && inst.activeTime < before && inst.variety !== NO_VARIETY && isStandingClip(asset, inst.activeClip)) {
      inst.cycles++
      inst.cadence = cadenceFor(inst.variety.phase, inst.cycles)
    }
  }
  inst.activeRate = override?.paused ? 0 : speedMul

  let blendAlpha = 1
  if (inst.prevClip >= 0 && inst.blendElapsed < inst.blendDuration) {
    inst.blendElapsed += dt
    blendAlpha = Math.min(1, inst.blendElapsed / Math.max(1e-4, inst.blendDuration))
    const prevClipObj = asset.clips[inst.prevClip]
    if (prevClipObj && !override?.paused) {
      // Two gait cycles blending stay in step; anything else (a clip an override started from its beginning too)
      // blends out at the rate it was playing.
      inst.prevTime = inst.prevInStep
        ? timeAtGaitPhase(asset, inst.prevClip, gaitPhase(asset, inst.activeClip, inst.activeTime))
        : wrapTime(inst.prevTime + dt * inst.prevRate, prevClipObj.duration, inst.prevLoop, inst.prevMaxTime)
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
    fitFreeArms(asset, inst.activeClip, inst.localR)
    if (!override?.clip && inst.activeClip === asset.clipAliases.carEnter && p.carEntry) {
      settleIntoSeat(inst, inst.activeTime, inst.localT, inst.localR, inst.localS)
    }
    if (inst.prevClip >= 0 && blendAlpha < 1) {
      const prevClipObj = asset.clips[inst.prevClip]
      if (prevClipObj) {
        const prevYawOff = override?.clip ? 0 : clipAimYawCorrection(asset, inst.prevClip, inst.aimYawCache)
        evalClipTrs(asset, prevClipObj, inst.prevTime, inst.blendT, inst.blendR, inst.blendS, inst.prevPinHipsXZ, prevYawOff)
        fitFreeArms(asset, inst.prevClip, inst.blendR)
        if (!override?.clip && inst.prevClip === asset.clipAliases.carEnter && p.inCar) {
          settleIntoSeat(inst, inst.prevTime, inst.blendT, inst.blendR, inst.blendS)
        }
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
    inst.upperPrevMaxTime = inst.upperMaxTime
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
    if (wantUpper === want) {
      inst.upperTime = inst.activeTime
    } else if (wantUpper?.drivenTime !== undefined && !override?.paused) {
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
      if (upPrev && !override?.paused) inst.upperPrevTime = wrapTime(inst.upperPrevTime + dt, upPrev.duration, inst.upperPrevLoop, inst.upperPrevMaxTime)
    }
    if (upperAlpha >= 1) inst.upperPrevClip = -1
  } else {
    inst.upperPrevClip = -1
  }

  const mask = asset.upperBodyMask
  const hipsNode = asset.bones.hips
  const spineNode = asset.bones.spine
  // Fully settled into the same stance: the base already sampled this exact pose.
  const stance = wantUpper === want && blendAlpha === 1 && upperAlpha === 1
  if (!stance && spineNode >= 0 && (upperClipObj || (inst.upperPrevClip >= 0 && upperAlpha < 1))) {
    const smoothU = upperAlpha * upperAlpha * (3 - 2 * upperAlpha)
    if (upperClipObj) {
      const upperYawOff = clipAimYawCorrection(asset, inst.upperClip, inst.aimYawCache)
      evalClipTrs(asset, upperClipObj, inst.upperTime, inst.upperT, inst.upperR, inst.upperS, false, upperYawOff)
      fitFreeArms(asset, inst.upperClip, inst.upperR)
      compensateSpineForHips(inst.localR, inst.upperR, hipsNode, spineNode)
      if (inst.upperPrevClip >= 0 && upperAlpha < 1) {
        const upPrev = asset.clips[inst.upperPrevClip]
        if (upPrev) {
          const prevUpperYawOff = clipAimYawCorrection(asset, inst.upperPrevClip, inst.aimYawCache)
          evalClipTrs(asset, upPrev, inst.upperPrevTime, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS, false, prevUpperYawOff)
          fitFreeArms(asset, inst.upperPrevClip, inst.upperPrevR)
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
        fitFreeArms(asset, inst.upperPrevClip, inst.upperPrevR)
        compensateSpineForHips(inst.localR, inst.upperPrevR, hipsNode, spineNode)
        blendTrsInPlace(nNodes, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS, inst.localT, inst.localR, inst.localS, smoothU, mask)
      }
    }
  }

  // The drawn body turns to its facing over a few frames (#1083). The
  // driver's pivot already has a timed turn tied to the planted shoe.
  const wa = p.weaponAnim
  const sidearmCarry = p.own && wa && isPistolAnimTool(wa.tool) && !wa.ads && !wa.transition &&
    !p.move?.aim && (p.down ?? 0) < 0.2 && !p.inCar && !p.ragdollPose && (plan.upper ?? plan.base).clip === asset.clipAliases.idle
  const targetGrip = sidearmCarry ? 1 : 0
  const remaining = targetGrip - inst.carryWeight
  const gripStep = !remaining || snapImmediate || teleported || !p.own || !isPistolAnimTool(wa?.tool)
    ? 1 : Math.min(1, dt / (COMBAT_BLEND_SECONDS * Math.abs(remaining)))
  inst.carryWeight += remaining * gripStep
  if (inst.carryWeight) holdSidearm(inst, inst.carryWeight)
  const aiming = Boolean(wa && (wa.ads || (wa.fireAge >= 0 && wa.fireAge < 0.75)))
  if (!inst.hasFacing || snapImmediate || teleported || p.ragdollPose || p.inCar || p.carEntry || p.struck?.catchAt || p.vaulting || aiming) inst.facing = targetYaw
  else inst.facing = wrapAngle(inst.facing + wrapAngle(targetYaw - inst.facing) * (1 - Math.exp(-dt * (armed ? TURN_RATE_ARMED : TURN_RATE))))
  inst.hasFacing = true
  // The legs' turn toward the way they go, relative to the drawn facing.
  let warpWant = 0
  if (directional) {
    let rel = wrapAngle(targetYaw + relMove - inst.facing)
    if (inst.loco.backwards) rel = wrapAngle(rel - Math.PI)
    warpWant = Math.max(-MAX_LOCO_WARP, Math.min(MAX_LOCO_WARP, rel))
  }
  inst.warp = snapImmediate || teleported ? warpWant : inst.warp + (warpWant - inst.warp) * (1 - Math.exp(-dt * 12))
  adjustPose(inst, p, plan, override, speedH, dt, snapImmediate, teleported)

  // Placement, then the ragdoll (which is relative to it), then any snapshot blend over both.
  writeCharacterModelMatrix(inst.model, p, anchor, asset.bounds, inst.variety.heightScale, inst.facing)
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
      // Aiming, the body stands where it aims now: what the snapshot remembers of where it stood is dropped, or the
      // blend turned it back toward the old facing.
      if (aiming) { inst.snapModel.set(inst.model); inst.snapAnchor[0] = anchor[0]; inst.snapAnchor[1] = anchor[1]; inst.snapAnchor[2] = anchor[2] }
      SNAP_MODEL_SCRATCH.set(inst.snapModel)
      SNAP_MODEL_SCRATCH[12] += inst.snapAnchor[0] - anchor[0]
      SNAP_MODEL_SCRATCH[13] += inst.snapAnchor[1] - anchor[1]
      SNAP_MODEL_SCRATCH[14] += inst.snapAnchor[2] - anchor[2]
      blendSimilarity(SNAP_MODEL_SCRATCH, inst.model, w, inst.model)
    }
  }
  // Keep the pose snapshot in sync with the hands that were actually drawn.
  const wm = inst.worldMats
  forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
  if (!override?.clip && !ragOn) {
    // Take weight on the first boot as it reaches the street. Do this
    // before solving the shared grip so the wrist stays with the player.
    if (p.carEntry?.phase === 'enter' && p.carEntry.steps) {
      const hips = asset.bones.hips
      // Up to 0.95 model cells of give, eased over 0.22 seconds.
      const bend = p.carEntry.steps.weight * smoothstep01((p.carEntry.t - 0.04) / 0.22)
      translateNodeModel(asset, wm, inst.localT, hips, 0, -0.95 * bend, 0)
      forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
    }
    const phase = p.struck?.pronePhase
    if (phase !== undefined && phase < 0.57 && inst.activeClip === asset.clipAliases.getUpProne) groundLanding(inst, phase)
    const grip = p.carEntry?.grip
    if (grip) {
      const { at, weight } = grip, m = inst.model
      reachForGrip(inst, grip.hand === 'right', at[0] - anchor[0] - m[12], at[1] - anchor[1] - m[13], at[2] - anchor[2] - m[14], weight, p.carEntry?.phase === 'open')
    }
    if (p.carEntry?.steps || p.struck?.steps || p.struck?.catchAt) plantFeet(inst, p, anchor)
  }
  inst.outT.set(inst.localT); inst.outR.set(inst.localR); inst.outS.set(inst.localS)
  inst.outModel.set(inst.model)
  inst.outAnchor[0] = anchor[0]; inst.outAnchor[1] = anchor[1]; inst.outAnchor[2] = anchor[2]
  inst.hasOut = true

  if (asset.jointNodes.length > 0) {
    writeJointPalette(inst)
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
    const h = p.handR
    const blendGrip = gripStep < 1 && h[0] * h[0] + h[1] * h[1] + h[2] * h[2] > 0.25
    if (blendGrip) gripRotation(h, oldGrip)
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
    if (sidearmCarry) {
      // An open hand's thumb axis rolls the prop across the thigh. Follow the
      // drawn body through turns, retaining the wrist's swing in its forward plane.
      const inv = 1 / Math.hypot(m[0], m[1], m[2])
      const swing = (hu[0] * m[8] + hu[1] * m[9] + hu[2] * m[10]) * inv
      const forward = Math.max(0.32, Math.min(0.65, 0.44 + 0.35 * swing))
      const down = Math.sqrt(1 - forward * forward)
      for (let k = 0; k < 3; k++) {
        h[k] = m[k] * inv
        h[3 + k] = (down * m[4 + k] + forward * m[8 + k]) * inv
        h[6 + k] = (down * m[8 + k] - forward * m[4 + k]) * inv
      }
      h[9] = rx; h[10] = ry; h[11] = rz
    } else if (!usedTwoHand) {
      p.handR[0] = hr[0]; p.handR[1] = hr[1]; p.handR[2] = hr[2]
      p.handR[3] = hu[0]; p.handR[4] = hu[1]; p.handR[5] = hu[2]
      p.handR[6] = hback[0]; p.handR[7] = hback[1]; p.handR[8] = hback[2]
      p.handR[9] = rx; p.handR[10] = ry; p.handR[11] = rz
    }
    stabilizeWeaponHandFrame(p, h)
    if (blendGrip) {
      gripRotation(h, newGrip)
      blendSimilarity(oldGrip, newGrip, gripStep, newGrip)
      for (let k = 0; k < 3; k++) {
        h[k] = newGrip[k]
        h[3 + k] = newGrip[4 + k]
        h[6 + k] = newGrip[8 + k]
      }
    }
    // Seat the handle inside the curled fingers on the palm side.
    if (inst.carryWeight) {
      for (let k = 0; k < 3; k++) h[9 + k] += inst.carryWeight * (0.16 * h[6 + k] - 0.2 * h[k])
    }
  }

  return {
    activeClipName: activeClipObj?.name ?? 'bind',
    activeClipIndex: inst.activeClip,
    activeTime: inst.activeTime,
    blendAlpha,
    upperClipName: upperClipObj?.name ?? null,
    jointCount: Math.max(1, asset.jointNodes.length),
  }
}
