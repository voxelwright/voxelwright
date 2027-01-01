// Zero-GC skeletal animation evaluator, cross-fade blender, upper-body combat layer, and locomotion state machine.
//
// Pure TypeScript (no WebGPU imports) so `engine/test/character-skin.mjs` can exercise every pose, blend,
// weapon transition, upper-body layer, vault/get-up clamp, and `handR` weapon alignment directly in Node.
import { drivingBlend } from '../../engine/page/car-entry.ts'
import { CHR_STATIC_FLOATS, DEFAULT_CHARACTER_HEIGHT_CELLS, detectRightHandBasis } from '../../engine/page/character-format.ts'
import type { CanonicalClipKey, CharacterAsset, CharacterChannel, CharacterClip } from '../../engine/page/character-format.ts'
import {
  ALOFT_GRACE_SECONDS,
  CLIP_BLEND_SECONDS,
  JUMP_LAUNCH_GRACE,
  LANDING_MIN_ALOFT,
  LANDING_RUN_BEAT,
  RUN_ENTER_PACE,
  limitedByGround,
  COMBAT_BLEND_SECONDS,
  JUMP_OUT_SECONDS,
  RAGDOLL_IN_SECONDS,
  RAGDOLL_OUT_SECONDS,
  WALK_REF_PACE,
  commitPoseInertializer,
  computePoseVelocity,
  createPoseInertializer,
  evaluateAnimGraph,
  gaitFor,
  recordPoseVelocity,
  requestPoseInertialize,
  resetPoseInertializer,
  resolveTransitionDecision,
  stepDampedFootOffsets,
  stepPoseInertializer,
  type AnimGraphDeps,
  type AnimStateId,
  type CharacterClipOverride,
  type ClipChoice,
  type GraphEvaluation,
  type KnockdownPhase,
  type LayeredClipPlan,
  type LocoState,
  type PoseInertializer,
  type TransitionMode,
} from './character-graph.ts'
import { applyRagdollPose, blendSimilarity, decomposeSimilarity, ragdollRigFor, segmentsOf } from './character-ragdoll.ts'
import type { DrawnBody } from '../../engine/page/ragdoll-bridge.ts'
import type { Carried } from '../../engine/page/decks.ts'
import type { DrawnJoints } from '../../engine/page/character-renderer.ts'
import { skinShoes, surface as shoeSurface } from './shoe-contacts.ts'
import { TAKES } from './climb-clips.ts'
import { climbOver } from './character-climb.ts'
import { byStillHand, createWeaponHold, dropHold, holdWeapon, placeDrawn, placeHeld, straighten, swingArm, swingBlends, swingLeaves, type WeaponHold } from './weapon-hold.ts'
import { RISES, type RiseTake } from './character-rise.ts'
import {
  forwardKinematics, limbRigFor, mulMat4Into, qaxis, qbetween, qmul, qrot, quatFromMat, rotateNodeModelAxis, solveLeg, solveTwoBone,
  translateNodeModel, wrapAngle,
} from './character-ik.ts'
import { createMatcher, motionOf, POSE_SIZE, type Matcher } from './motion-match.ts'
import { Contact } from './motion-set.ts'
import { NAMED } from '../../engine/page/moves.ts'
import { recoilFeelOf, recoilKick } from '../../engine/page/recoil-feel.ts'
import { chance } from '../../engine/page/residents.ts'
import { SF_PLAYER_SKIN, SF_SPECIALIST_SKINS } from '../../engine/page/sf-resident-roster.ts'
import { isPistolAnimTool, stabilizeWeaponHandFrame, weaponAnimFamilyOf, type Person } from '../../engine/page/people.ts'

export {
  ALOFT_GRACE_SECONDS,
  CLIP_BLEND_SECONDS,
  COMBAT_BLEND_SECONDS,
  RAGDOLL_IN_SECONDS,
  RAGDOLL_OUT_SECONDS,
  gaitFor,
}
export type {
  AnimStateId,
  CharacterClipOverride,
  ClipChoice,
  GraphEvaluation,
  KnockdownPhase,
  LayeredClipPlan,
  LocoState,
  PoseInertializer,
  TransitionMode,
}

/** How fast the drawn body turns to the way it faces (1/s, exponential): a quarter turn is mostly done in a tenth of a second. */
const TURN_RATE = 14
/** Peak angular speed (rad/s) when turning freely, including an abrupt reversal. */
const MAX_FREE_TURN = 14
/** And for this long after getting up off the ground, half as fast: their feet have yet to come round under them. */
const RISE_TURN = 7, RISE_TURN_SECONDS = 0.45
/** Faster when a weapon is out and the body follows the aim. */
const TURN_RATE_ARMED = 28
/** How fast it comes round to an aim that is behind it (a second): most of a half turn in a tenth of one. */
const TURN_RATE_AIM = 24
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

export interface CharacterPoseResult {
  readonly activeClipName: string
  readonly activeClipIndex: number
  readonly activeTime: number
  readonly blendAlpha: number
  readonly upperClipName: string | null
  readonly jointCount: number
  readonly activeState?: AnimStateId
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
/** What `turnBack` keeps: how much the picture is still turned (radians), the way the body last faced from the eye's, whether
 * the gun was up and whether it has just come down, and where the hand is drawn. */
interface TurnBack { left: number; off: number; raised: boolean; lowered: boolean; readonly hand: Float64Array<ArrayBuffer> }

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
  upperLowCarry: boolean
  upperPrevLowCarry: boolean
  upperPrevClip: number
  upperPrevTime: number
  upperPrevLoop: boolean
  upperPrevMaxTime: number
  upperBlendElapsed: number
  upperBlendDuration: number
  upperRate: number
  lastSeconds: number
  /** Timestamp of the last full skeletal evaluation (used for pose velocity so LOD hold frames never inflate `dt`). */
  lastFullSeconds: number
  hasPrevPose: boolean
  // Pose snapshot (#1059): when a transition interrupts another (a clip change mid-blend, the ragdoll taking or letting
  // go of the body), the last shown pose and placement are frozen here and blended out of, so nothing jumps.
  /** The last frame's final local TRS, model matrix (anchor-relative) and the anchor it was relative to. */
  readonly outT: Float32Array<ArrayBuffer>
  readonly outR: Float32Array<ArrayBuffer>
  readonly outS: Float32Array<ArrayBuffer>
  readonly outModel: Float32Array<ArrayBuffer>
  readonly outAnchor: [number, number, number]
  /** How fast the drawn place went from the frame before the last to the last (world cells a second). */
  readonly outGoes: [number, number, number]
  hasOut: boolean
  readonly snapT: Float32Array<ArrayBuffer>
  readonly snapR: Float32Array<ArrayBuffer>
  readonly snapS: Float32Array<ArrayBuffer>
  readonly snapModel: Float32Array<ArrayBuffer>
  readonly snapAnchor: [number, number, number]
  /** How the remembered placement goes on while it is blended out of (world cells a second). */
  readonly snapGoes: [number, number, number]
  snapElapsed: number
  snapDuration: number
  /** Independent placement blend timer so car-exit/ragdoll model blends finish without resetting on locomotion changes (#1497). */
  modelBlendElapsed: number
  modelBlendDuration: number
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
  /** How far what it stands on had carried it as last seen (`Person.carried`), or null: not seen yet. */
  carried: Carried | null
  /** Slower velocity sample for the change in momentum through starts, corners and stops. */
  trailingX: number
  trailingZ: number
  /** Signed look into a turn (radians), eased independently of the root. */
  lookAhead: number
  /** Seconds since they got up off the ground where they lay (`gettingUp.on`). */
  sinceRise: number
  /** Smoothed pedestrian/character head glance toward nearby threats or vehicles (radians, from `p.glance`). */
  glanceYaw: number
  /** Smoothed vertical look pitch (radians, +up, from `p.lookPitch`). */
  glancePitch: number
  /** Smoothed per-foot heel-to-toe ankle slope pitch fallback (radians, +toes up). */
  footPitchL: number
  footPitchR: number
  /** Supporting toe in world cells during a free turn. -1 between contacts. */
  turnToe: number
  turnX: number
  turnZ: number
  /** Whether the last frame was posed in something else's frame, a car's say, where `facing` is not the way they face. */
  framed: boolean
  /** Which toe was last held through a turn, and how far that moved its shoe (model cells). */
  heldToe: number
  heldX: number
  heldZ: number
  /** Seconds since a sharp turn began, while its steps still show (`turnStep`), how far the hips have sunk into it, which
   * way round an about-face goes (1 clockwise from above, -1 the other way, 0 the shorter), and the left and right shoe. */
  pivotAge: number
  pivotDrop: number
  /** How long the last step of the turn was (seconds). */
  pivotStep: number
  pivotWay: number
  /** What is left of the turn to the aim that it began with (radians), or NaN when it is not aiming. */
  aimLeft: number
  /** The turn from the aim back to the stride, which only the picture has (`turnBack`). */
  back: TurnBack
  turnShoes: [TurnShoe, TurnShoe]
  /** The way the body faced when it was asked to set off, NaN while nobody asks it to go. */
  setOff: number
  /** Rise over run of the ground under the feet along the way they go, eased (+ uphill). */
  grade: number
  /** How the road climbs along the world's x and z under shoes that lie along it, eased, and how high over the body's own
   * level its plane was under each ankle (NaN where they do not). */
  tiltX: number
  tiltZ: number
  climbL: number
  climbR: number
  /** The way the drawn body faces (radians, `Person.yaw`'s convention), turned smoothly toward `p.yaw`. */
  facing: number
  hasFacing: boolean
  carryWeight: number
  /** How far the legs turn from the chest toward the way they go (radians), eased. */
  warp: number
  /** This loop's idle cadence (a rate factor) and how many loops of the standing clip have played (#1130). */
  cadence: number
  cycles: number
  /** Per-foot grounding state (model-space Y offsets in cells, #1078): continuously damped across walking and stop. */
  footOffL: number
  footOffR: number
  hipOff: number
  /** Extra hip drop (model cells) while the last planted shoe settles on a slope. */
  settleDrop: number
  lastGroundY: number
  hasFootGround: boolean
  /** Smoothly damped model-space slope gradient (X/Z) so chest lean and ankle tilt settle cleanly on stop. */
  slopeGX: number
  slopeGZ: number
  /** Quintic velocity-continuous pose inertializer (#1497). */
  readonly inertializer: PoseInertializer
  /** Last resolved animation graph state id. */
  activeState: AnimStateId
  /** Previous frame's backwards-locomotion flag so direction reversals inertialize smoothly. */
  prevBackwards: boolean
  /** Cached LOD tier with hysteresis (0 = hero/near, 1 = mid crowd, 2 = far crowd). */
  lodTier: 0 | 1 | 2
  /** Unscaled base plan playback rate (`want.rate`) so root-only standing wraps recompute `activeRate` cleanly. */
  basePlanRate: number
  /** Whether the actor was seated in a car on the previous frame (forces full LOD eval on seat entry/exit). */
  wasInCar: boolean
  /** Getting up after a fall: how far the body was last moved onto what carries it, and when (seconds into the rise). */
  letDown: { since: number; dy: number }
  /** Height of the heavy landing, whether the take is still playing, and each ankle's last uncorrected height and lift (-1 when free). */
  landed: {
    y: number; since: number; inTake: boolean; blending: boolean; ankle: Float64Array; lift: Float64Array
    /** A sole sample resting on the lip and its world coordinates. */
    contact: { at: number; x: number; z: number; off: boolean; dx: number; dz: number }[]
  }
  /** Searches the motion set its figure wears, if it does (`motion-match.ts`), and whether that is what plays. */
  matcher: Matcher | null
  matched: boolean
  /** How often a shoe has come down in what plays, and how long each has been up (seconds): what a footstep is heard by. */
  treads: number
  readonly shoeUp: [number, number]
  /** How far the drawn body stands from the page's (world cells), and the left and right shoe on the ground. */
  offX: number
  offZ: number
  readonly shoes: readonly [HeldShoe, HeldShoe]
  /** Hip, knee and ankle rotations of each leg before fitting the shoes. */
  readonly beforeShoes: Float32Array
  /** Both toes in the world as last drawn, and how they and the hips went from the frame before: x, y, z each. */
  readonly toesAt: Float64Array
  readonly toesGo: Float64Array
  /** Whether the last full frame used the relaxed sidearm-carry hand frame (reused on root-only updates). */
  lastSidearmCarry: boolean
  /** How the arms have hold of what is carried (weapon-hold.ts). */
  readonly hold: WeaponHold
  /** How far a figure has looked about with a long gun lowered (seconds into the recording of it), and whether the look is on its way back (`carried`). */
  looks: number
  looksBack: boolean
  /** Last sampled per-foot ground deltas and fitted target ankle heights (model cells) for LOD & post-inertialization floor checks. */
  lastFootSampleL: number
  lastFootSampleR: number
  targetFootAnkleL: number
  targetFootAnkleR: number
  hasLastFootSamples: boolean
}

/** A shoe that carries the body: where its toe stands in the world, and how far that is from where the recording has it now. */
interface HeldShoe {
  on: boolean; x: number; z: number; byX: number; byZ: number
  /** Put back under the body by a short step (`SHUFFLES`): how far into it (0 to 1, 0 for none), and how far off it was. */
  step: number; fromX: number; fromZ: number
  /** The step is a catch on the run (`CATCHES`): the leg could give no more. */
  quick: boolean
  /** How high the step has it (world cells). */
  up: number
  /** The ground last asked for under it and the body's own height then (world), and how far it is still behind ground that stepped up (`risesWith`). */
  floor: number; bodyAt: number; behind: number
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
    upperLowCarry: false,
    upperPrevLowCarry: false,
    upperPrevClip: -1,
    upperPrevTime: 0,
    upperPrevLoop: true,
    upperPrevMaxTime: Infinity,
    upperBlendElapsed: COMBAT_BLEND_SECONDS,
    upperBlendDuration: COMBAT_BLEND_SECONDS,
    upperRate: 1,
    lastSeconds: -1,
    lastFullSeconds: -1,
    hasPrevPose: false,
    outT: new Float32Array(nNodes * 3),
    outR: new Float32Array(nNodes * 4),
    outS: new Float32Array(nNodes * 3),
    outModel: new Float32Array(16),
    outAnchor: [0, 0, 0],
    outGoes: [0, 0, 0],
    hasOut: false,
    snapT: new Float32Array(nNodes * 3),
    snapR: new Float32Array(nNodes * 4),
    snapS: new Float32Array(nNodes * 3),
    snapModel: new Float32Array(16),
    snapAnchor: [0, 0, 0],
    snapGoes: [0, 0, 0],
    snapElapsed: 0,
    snapDuration: 0,
    modelBlendElapsed: 0,
    modelBlendDuration: 0,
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
    loco: { gait: 0, aloftFor: 0, backwards: false, prevDown: 0, downPhase: 'none', stridePhase: 0, state: 'locomotion' },
    activeRate: 1,
    prevRate: 1,
    lastAt: [0, 0, 0],
    hasLastAt: false,
    velX: 0,
    velZ: 0,
    carried: null,
    trailingX: 0,
    trailingZ: 0,
    lookAhead: 0,
    sinceRise: Infinity,
    glanceYaw: 0,
    glancePitch: 0,
    footPitchL: 0,
    footPitchR: 0,
    turnToe: -1,
    turnX: 0,
    turnZ: 0,
    framed: false,
    heldToe: -1,
    heldX: 0,
    heldZ: 0,
    pivotAge: Infinity,
    pivotDrop: 0,
    pivotStep: 0,
    pivotWay: 0,
    aimLeft: NaN,
    back: { left: 0, off: 0, raised: false, lowered: false, hand: new Float64Array(12) },
    turnShoes: [turnShoe(NaN, NaN), turnShoe(NaN, NaN)],
    setOff: NaN,
    grade: 0,
    tiltX: 0,
    tiltZ: 0,
    climbL: NaN,
    climbR: NaN,
    facing: 0,
    hasFacing: false,
    carryWeight: 0,
    warp: 0,
    cadence: 1,
    cycles: 0,
    footOffL: 0,
    footOffR: 0,
    hipOff: 0,
    settleDrop: 0,
    lastGroundY: 0,
    hasFootGround: false,
    slopeGX: 0,
    slopeGZ: 0,
    inertializer: createPoseInertializer(nNodes),
    activeState: 'locomotion',
    prevBackwards: false,
    lodTier: 0,
    basePlanRate: 1,
    wasInCar: false,
    letDown: { since: Infinity, dy: 0 },
    landed: {
      y: NaN, since: 0, inTake: false, blending: false, ankle: new Float64Array(2), lift: new Float64Array(2),
      contact: [0, 1].map(() => ({ at: -1, x: 0, z: 0, off: false, dx: 0, dz: 0 })),
    },
    matcher: null,
    matched: false,
    treads: 0, shoeUp: [0, 0],
    offX: 0,
    offZ: 0,
    shoes: [{ on: false, x: 0, z: 0, byX: 0, byZ: 0, step: 0, fromX: 0, fromZ: 0, quick: false, up: 0, floor: NaN, bodyAt: NaN, behind: 0 }, { on: false, x: 0, z: 0, byX: 0, byZ: 0, step: 0, fromX: 0, fromZ: 0, quick: false, up: 0, floor: NaN, bodyAt: NaN, behind: 0 }],
    beforeShoes: new Float32Array(24),
    toesAt: new Float64Array(6),
    toesGo: new Float64Array(6),
    lastSidearmCarry: false,
    hold: createWeaponHold(),
    looks: 0,
    looksBack: false,
    lastFootSampleL: 0,
    lastFootSampleR: 0,
    targetFootAnkleL: 0,
    targetFootAnkleR: 0,
    hasLastFootSamples: false,
  }
}

/** The clip of exactly this name or canonical key, or -1. Unlike `findClipIndex` it never settles for a name that only contains it. */
export function exactClipIndex(asset: CharacterAsset, query: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return -1
  const exact = asset.clipNameLookup?.get(q)
  if (exact !== undefined) return exact
  const alias = Object.hasOwn(asset.clipAliases, q) ? asset.clipAliases[q as CanonicalClipKey] : undefined
  if (alias !== undefined) return alias
  for (const [key, idx] of Object.entries(asset.clipAliases)) {
    if (key.toLowerCase() === q && idx !== undefined) return idx
  }
  return -1
}

/** Finds a clip index by exact name (zero-GC via precomputed `clipNameLookup`), canonical alias key, or part of a name. */
export function findClipIndex(asset: CharacterAsset, query: string): number {
  const exact = exactClipIndex(asset, query)
  if (exact >= 0) return exact
  const q = query.trim().toLowerCase()
  if (!q) return -1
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

const GRAPH_DEPS: AnimGraphDeps = {
  findClipIndex,
  exactClipIndex,
  gaitRate,
  maxWalkPace,
  timeAtGaitPhase,
}

/** Picks the base locomotion/full-body clip AND optional upper-body combat/action overlay via the declarative animation graph. */
export function chooseClipPlanForPerson(
  asset: CharacterAsset,
  p: Person,
  override?: CharacterClipOverride | null,
  loco?: LocoState | null,
): GraphEvaluation {
  return evaluateAnimGraph(asset, p, GRAPH_DEPS, override, loco)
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

/** One turn and shift of the hips' own local placement, the same at every instant of a take. */
interface Rest { readonly q: Float64Array; readonly t: Float64Array }
const rests = new WeakMap<CharacterClip, Rest>()

/** Where a take ends against idle, on the ground: its feet stand where idle's do and its hips face as they face
 * (`ClipChoice.restsAtEnd`). By the feet, for they are down and the hips may still be coming up over them. */
function restOf(asset: CharacterAsset, clip: CharacterClip, end: number): Rest {
  const kept = rests.get(clip)
  if (kept) return kept
  const { hips, spine } = asset.bones, rig = limbRigFor(asset), idle = asset.clips[asset.clipAliases.idle ?? -1]
  const none: Rest = { q: new Float64Array([0, 0, 0, 1]), t: new Float64Array(3) }
  if (hips < 0 || spine < 0 || !rig.legL || !rig.legR || !idle) return none
  const n = asset.nodes.length, t = new Float32Array(n * 3), r = new Float32Array(n * 4), s = new Float32Array(n * 3), w = new Float32Array(n * 16)
  const stands = (c: CharacterClip, time: number): [number, number, number] => {
    evalClipTrs(asset, c, time, t, r, s)
    forwardKinematics(asset, t, r, s, w)
    const a = rig.legL![0] * 16 + 12, b = rig.legR![0] * 16 + 12, l = rig.legL![2] * 16 + 12, q = rig.legR![2] * 16 + 12
    return [(w[l] + w[q]) / 2, (w[l + 2] + w[q + 2]) / 2, Math.atan2(w[b + 2] - w[a + 2], w[b] - w[a])]
  }
  const to = stands(idle, 0), from = stands(clip, end), turn = to[2] - from[2], c = Math.cos(turn), k = Math.sin(turn)
  const shift = [to[0] - (c * from[0] - k * from[1]), 0, to[1] - (k * from[0] + c * from[1])]
  // The same motion told in the frame the hips hang in: what is above them does not move.
  const above = asset.nodes[hips].parent, pq = new Float64Array(4), o = new Float64Array(3), v = new Float64Array(3)
  const m = above >= 0 ? w.slice(above * 16, above * 16 + 16) : asset.rootNorm
  const scale = decomposeSimilarity(m, 0, pq, 0), back = [-pq[0], -pq[1], -pq[2], pq[3]]
  const q = new Float64Array([0, Math.sin(-turn / 2), 0, Math.cos(turn / 2)])
  qmul(q, 0, pq, 0, q, 0)
  qmul(back, 0, q, 0, q, 0)
  o[0] = c * m[12] - k * m[14] + shift[0] - m[12]; o[1] = 0; o[2] = k * m[12] + c * m[14] + shift[2] - m[14]
  qrot(back, 0, o[0] / scale, o[1] / scale, o[2] / scale, v)
  const rest = { q, t: v }
  rests.set(clip, rest)
  return rest
}

/** Holds a posed take by its hips where a standing body has them, whatever way the take went (`ClipChoice.centred`): `along`, only over the ground. */
function centreHips(asset: CharacterAsset, t: Float32Array, r: Float32Array, s: Float32Array, wm: Float32Array, how: true | 'along'): void {
  const { hips } = asset.bones
  if (hips < 0) return
  forwardKinematics(asset, t, r, s, wm)
  const o = hips * 16 + 12
  translateNodeModel(asset, wm, t, hips, -wm[o], how === 'along' ? 0 : asset.bounds.standHipYCells - wm[o + 1], -wm[o + 2])
}

function restAtEnd(asset: CharacterAsset, clip: CharacterClip, end: number, t: Float32Array, r: Float32Array): void {
  const { q, t: by } = restOf(asset, clip, end), h = asset.bones.hips, v = new Float64Array(3)
  qrot(q, 0, t[h * 3], t[h * 3 + 1], t[h * 3 + 2], v)
  for (let k = 0; k < 3; k++) t[h * 3 + k] = v[k] + by[k]
  qmul(q, 0, r, h * 4, r, h * 4)
}

// The street cast's shared Idle take pulls both clavicles down and forward
// when retargeted. Measure the constant rotation offset once in chest space.
// A fixed offset keeps shoulder motion through the cycle. Its inverse on the
// upper arm preserves the swing and wrist orientation without stretching bones.
interface ShoulderFit { shoulder: number; arm: number; delta: Float64Array }
interface FreeArmFit { shoulders: ShoulderFit[]; hands: number[]; elbows: number[] }
const freeArmFits = new WeakMap<CharacterClip, FreeArmFit>()

function isFreeArmClip(asset: CharacterAsset, clip: number): boolean {
  const a = asset.clipAliases
  return clip === a.idle || clip === a.walk || clip === a.stroll || clip === a.briskWalk || clip === a.run
}

function fitFreeArms(asset: CharacterAsset, clip: number, r: Float32Array): void {
  const a = asset.clipAliases
  if (!isFreeArmClip(asset, clip)) return
  // The borrowed walks have a different donor from the elder's slow
  // shuffle. Calibrate them separately and leave the original stoop alone.
  const borrowedWalk = clip === a.briskWalk || clip === a.stroll
  const ref = asset.clips[borrowedWalk ? clip : a.idle ?? -1]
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
      if (ref.name !== 'Idle' && !borrowedWalk) continue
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

/**
 * The recording of a lowered long gun (`Rifle Hold`, 10.6 s) is of somebody on guard, who looks far to the right, then as far
 * to the left, the chest up to 73 degrees round. Played over a sprint it ran the bearer along sideways, and turned the stock
 * into the ribs (#2590). So every figure looks to the right and back, up to where the recording stands still (seconds), and
 * only standing: on the move the look comes back to straight ahead, so many times as fast, and stays there.
 */
const LOOKS = { till: 3.6, back: 2.5, moves: 3 } as const
function carried(inst: CharacterAnimInstance, p: Person, plan: GraphEvaluation, dt: number, shown: boolean): GraphEvaluation {
  const hold = inst.asset.clipAliases.rifleHold, is = (c: ClipChoice | null | undefined): c is ClipChoice => !!c && c.clip === hold && c.loop && c.drivenTime === undefined
  if (shown || hold === undefined || !is(plan.upper) && !is(plan.base)) { inst.looks = 0; inst.looksBack = false; return plan }
  const till = Math.min(LOOKS.till, inst.asset.clips[hold].duration)
  const moves = Math.hypot(inst.velX, inst.velZ) > LOOKS.moves || !p.footMotion && (p.walking ?? 0) > 0.12 && (p.pace ?? 0) > LOOKS.moves
  if (moves) inst.looksBack = true
  inst.looks = Math.max(0, Math.min(till, inst.looks + (inst.looksBack ? -dt * (moves ? LOOKS.back : 1) : dt)))
  if (inst.looks >= till) inst.looksBack = true
  else if (inst.looks <= 0 && !moves) inst.looksBack = false
  const at = (c: ClipChoice): ClipChoice => ({ ...c, drivenTime: inst.looks }), base = is(plan.base) ? at(plan.base) : plan.base
  return { ...plan, base, upper: plan.upper === plan.base ? base : is(plan.upper) ? at(plan.upper) : plan.upper }
}

const HANGS = { walking: 0.62, running: 0.22 } as const
// Build the layer against the current gait before crossfading it. Do this for
// the outgoing layer and the inertializer's look-ahead sample too, so a quick
// interruption never blends through a frame of standing shoulders.
// `hangs`: how much of the right arm hangs with a pistol in it instead of swinging as the gait has it, or 0 for a layer that is no such carry.
function composeUpper(
  asset: CharacterAsset, hangs: number,
  baseT: Float32Array, baseR: Float32Array, baseS: Float32Array,
  t: Float32Array, r: Float32Array, s: Float32Array,
): void {
  const arm = hangs > 0 && limbRigFor(asset).armR
  if (!arm) {
    compensateSpineForHips(baseR, r, asset.bones.hips, asset.bones.spine)
    return
  }
  t.set(baseT)
  s.set(baseS)
  for (let i = 0; i < asset.nodes.length; i++) {
    if (i === arm[0] || i === arm[1] || i === arm[2]) {
      blendRotation(baseR, r, i * 4, hangs)
    } else if (asset.upperBodyMask[i]) {
      const j = i * 4
      r[j] = baseR[j]; r[j + 1] = baseR[j + 1]; r[j + 2] = baseR[j + 2]; r[j + 3] = baseR[j + 3]
    }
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

/** The take of getting in, from either side. */
const isCarEnter = (asset: CharacterAsset, clip: number): boolean =>
  clip >= 0 && (clip === asset.clipAliases.carEnter || clip === asset.clipAliases.carEnterRight)

/** Crossfade the two real takes while the vehicle frame unwinds the entrance turn.
 * The upper buffers are free here, before the action layer is sampled. */
function settleIntoSeat(inst: CharacterAnimInstance, clip: number, time: number, passenger: boolean, t: Float32Array, r: Float32Array, s: Float32Array): void {
  const { asset } = inst
  const { drive } = asset.clipAliases
  if (drive === undefined) return
  const weight = drivingBlend(time / Math.max(0.05, asset.clips[clip].duration))
  if (weight <= 0) return
  evalClipTrs(asset, asset.clips[drive], 0, inst.upperT, inst.upperR, inst.upperS)
  if (passenger) restArms(inst, 1, inst.upperR)
  blendTrsInPlace(asset.nodes.length, inst.upperT, inst.upperR, inst.upperS, t, r, s, 1 - weight)
}

/** A take's arms at rest in a chair, laid over somebody sat as the driver sits: a passenger holds no wheel. */
function restArms(inst: CharacterAnimInstance, weight: number, r: Float32Array): void {
  const { asset } = inst, sit = asset.clipAliases.sit
  if (sit === undefined || weight <= 0) return
  let arms = armNodes.get(asset)
  if (!arms) {
    const rig = limbRigFor(asset), from = [rig.shoulderL, rig.shoulderR, rig.armL?.[0] ?? -1, rig.armR?.[0] ?? -1]
    arms = asset.nodes.flatMap((_, i) => {
      for (let n = i; n >= 0; n = asset.nodes[n].parent) if (from.includes(n)) return [i]
      return []
    })
    armNodes.set(asset, arms)
  }
  evalClipTrs(asset, asset.clips[sit], 0, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS)
  for (const i of arms) blendRotation(inst.upperPrevR, r, i * 4, 1 - weight)
}
const armNodes = new WeakMap<CharacterAsset, number[]>()

/** The seat they are in is one with no wheel in front of it: a passenger's, or the one a driver climbs over from. */
const besideWheel = (ce: NonNullable<Person['carEntry']>): boolean => (ce.seat ?? 'driver') !== 'driver' || ce.side === 'right'

function wrapTime(t: number, duration: number, loop: boolean, maxTime = Infinity): number {
  const cap = Math.min(duration, maxTime)
  if (cap <= 1e-6) return 0
  if (!loop) return Math.max(0, Math.min(cap, t))
  const m = t % cap
  return m < 0 ? m + cap : m
}

const SEAT_FIT = { blend: 0, scale: 1, yLift: 0 }

/** Computes the cabin-fit root scale and vertical drop shared by `writeCharacterModelMatrix` and `fitCabinFeet`. */
function computeCarSeatFit(p: Person, bounds: CharacterAsset['bounds'], heightScale: number): void {
  const blend = p.inCar || p.carEntry?.phase === 'climb'
    ? 1
    : (p.carEntry?.phase === 'enter' ? Math.max(0, Math.min(1, p.carEntry.seatBlend ?? 0)) : 0)
  SEAT_FIT.blend = blend
  if (blend > 0) {
    const cabinH = p.cabinHeight ?? 10.2
    const cabinHalfW = p.cabinHalfW ?? 3.4
    const hScale = Math.max(0.62, Math.min(0.95, (cabinH - 0.8) / Math.max(8, bounds.heightCells * 0.68)))
    const wScale = Math.max(0.65, Math.min(1, (cabinHalfW - 0.25) / Math.max(2.2, bounds.radiusCells * 0.72)))
    const carScale = Math.min(hScale, wScale)
    const carLift = -bounds.seatHipYCells * carScale * 0.42
    SEAT_FIT.scale = heightScale + (carScale - heightScale) * blend
    SEAT_FIT.yLift = carLift * blend
  } else {
    SEAT_FIT.scale = heightScale
    SEAT_FIT.yLift = 0
  }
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
  computeCarSeatFit(p, bounds, heightScale)
  const scale = SEAT_FIT.scale
  const yLift = SEAT_FIT.yLift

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

/** A clip someone plays standing about (idle, on the phone, seated, crouching, cowering, filming, yelling): it loops with subtle crowd cadence variation. */
export function isStandingClip(asset: CharacterAsset, clip: number): boolean {
  const a = asset.clipAliases
  return clip >= 0 && (clip === a.idle || clip === a.phoneRead || clip === a.sit || clip === a.crouch || clip === a.cower || clip === a.film || clip === a.yell)
}

/** A walking, running or sprinting cycle, whose feet must stay in step across a change of gait. */
export function isGaitClip(asset: CharacterAsset, clip: number): boolean {
  const a = asset.clipAliases
  return clip >= 0 && (clip === a.walk || clip === a.stroll || clip === a.briskWalk || clip === a.run || clip === a.sprint || clip === a.crouchWalk)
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
interface Stride { lead: number; pace: number; beats: number[]; feet?: Float32Array }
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

function gaitRate(asset: CharacterAsset, clip: number, pace: number, fallback: number, minRate = 0.35): number {
  const stride = measureStride(asset, clip)
  const ref = stride.pace > 0 ? stride.pace : fallback
  return Math.max(minRate, Math.min(MAX_GAIT_RATE, pace / ref))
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
    const feet = stride.feet = new Float32Array(count * 2 * 3)
    const left = (rig.toeL >= 0 ? rig.toeL : lf) * 16
    const right = (rig.toeR >= 0 ? rig.toeR : rf) * 16
    for (let k = 0; k < count; k++) {
      const time = (k / count) * c.duration
      evalClipTrs(asset, c, time, t, r, sc)
      forwardKinematics(asset, t, r, sc, wm)
      const ahead = wm[lf * 16 + 14] - wm[rf * 16 + 14]
      reach[k] = ahead
      if (ahead < lead) { lead = ahead; stride.lead = time }
      for (let axis = 0; axis < 3; axis++) {
        feet[k * 3 + axis] = wm[left + 12 + axis]
        feet[(k + count) * 3 + axis] = wm[right + 12 + axis]
      }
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
      let floor = Infinity
      for (let k = 0; k < count; k++) floor = Math.min(floor, feet[(start + k) * 3 + 1])
      for (let k = 0; k < count; k++) {
        if (feet[(start + k) * 3 + 1] > floor + 0.15) continue
        const dz = feet[(start + (k + 1) % count) * 3 + 2] - feet[(start + (k + count - 1) % count) * 3 + 2]
        if (dz > 0) speeds.push(dz * count / (2 * c.duration))
      }
    }
    speeds.sort((a, b) => a - b)
    if (speeds.length >= 4) stride.pace = speeds[Math.floor(speeds.length / 2)]
  }
  strides.set(c, stride)
  return stride
}

// At push-off, find a frame with a foot ready to bear weight under the
// incoming path. Reuse the stride samples across
// all wearers. Travel remains under the controller's authority.
const STEP_BLEND = 0.10
function matchStep(inst: CharacterAnimInstance, p: Person, clip: number): number {
  const { asset, worldMats: wm } = inst
  const rig = limbRigFor(asset)
  const { feet, pace } = measureStride(asset, clip)
  const motion = p.footMotion
  if (!feet || !motion || pace <= 0 || rig.toeL < 0 || rig.toeR < 0) return 0
  const scale = STEP_BLEND * (motion.timeScale ?? 1) * 0.5 / inst.variety.heightScale
  // The body can only get partway round during the blend.
  const turn = Math.max(-MAX_FREE_TURN * STEP_BLEND, Math.min(MAX_FREE_TURN * STEP_BLEND, wrapAngle(p.yaw - inst.facing)))
  const c = Math.cos(turn), s = Math.sin(turn)
  const travel = (motion.measured + motion.requested) * scale
  const duration = asset.clips[clip].duration
  const count = GAIT_SAMPLES
  const ahead = Math.max(1, Math.round(travel * count / (pace * duration)))
  let best = Infinity, frame = 0, foot = -1
  for (let k = 0; k < count; k++) {
    let pose = 0, support = Infinity, planted = -1
    for (let side = 0; side < 2; side++) {
      const toe = (side ? rig.toeR : rig.toeL) * 16 + 12
      const x = wm[toe], z = wm[toe+2]
      const floor = side ? rig.toeRY : rig.toeLY
      const at = (side * count + k) * 3
      const next = (side * count + (k + ahead) % count) * 3
      // Both feet should match the departure pose. The supporting one
      // should still be down at the same world point after the blend.
      const dx = c * feet[next] - s * feet[next+2] - x + s * travel
      const dz = s * feet[next] + c * feet[next+2] - z - c * travel
      const offset = (feet[at] - x)**2 + (feet[at+2] - z)**2
      pose += offset + (feet[at+1] - wm[toe+1])**2
      const lift = (wm[toe+1] - floor)**2 + (feet[at+1] - floor)**2 + (feet[next+1] - floor)**2
      const cost = offset + dx*dx + dz*dz + 4 * lift
      if (cost < support) {
        support = cost
        planted = side ? rig.toeR : rig.toeL
      }
    }
    const cost = pose + 12 * support
    if (cost < best) { best = cost; frame = k; foot = planted }
  }
  // Carry the chosen contact across the cut in absolute coordinates.
  const t = foot * 16 + 12, m = inst.outModel
  if (foot >= 0 && wm[t+1] - (foot === rig.toeL ? rig.toeLY : rig.toeRY) < 0.3) {
    inst.turnToe = foot
    inst.turnX = inst.outAnchor[0] + m[12] + m[0]*wm[t] + m[8]*wm[t+2]
    inst.turnZ = inst.outAnchor[2] + m[14] + m[2]*wm[t] + m[10]*wm[t+2]
  } else inst.turnToe = -1
  return frame * duration / count
}

// The mover brakes at about 48 m/s² and pulls away at 30 (cells here), and the body is nearly round in a fifth of a second.
const PIVOT_BRAKE = 480, PIVOT_PUSH = 300, PIVOT_TURN = 0.2
/** Setting off from a standstill further round than this is stepped round too (radians). */
const STAND_TURN = 0.6
/** How far from under the body a shoe can stand and still carry it (model cells). */
const PIVOT_REACH = 5
/** How high the ball of a foot is still taken to stand: it is up by 0.7 as a walk peels its toes off the road (model cells). */
const PIVOT_STANDS = 0.8
/** How near the road a heel ahead of the hips has struck it, with the toes still up (model cells). */
const PIVOT_STRIKES = 0.15
/** From the ball of the foot to past the back of the heel, which comes round low over the road (world cells). */
const SHOE_REACH = 2.5
/** How high the ground at a world spot lies over the body's own feet (model cells), as `Person.footGround` has it. */
function groundOver(inst: CharacterAnimInstance, p: Person, y: number, x: number, z: number): number {
  const g = p.footGround?.(x, z, y)
  return g !== undefined && Number.isFinite(g) && Math.abs(g - y) <= FOOT_GROUND_IGNORE ? (g - y) / inst.variety.heightScale : 0
}

/** The road under the body as a plane: its height over the feet's own level, how it climbs along the model's x and z, and
 * along the world's. Ground that is no plane (a kerb, a flight of steps) counts as level at the body's own spot. */
const road = new Float64Array(5)
/** Cells either side of the body that the climb is read across, and the steepest that is still a road. */
const ROAD_SPAN = 3, ROAD_STEEPEST = 0.5
/** How far paint, ruts, patches and iron covers stand out of the road, and how far off the plane read across them a shoe's
 * own ground can then be. A kerb is 1. (World cells.) */
const ROAD_RELIEF = 0.15, ROAD_OFF = 0.5
function roadUnder(inst: CharacterAnimInstance, p: Person): boolean {
  road.fill(0)
  const [x, y, z] = p.at, size = inst.variety.heightScale, middle = road[0] = groundOver(inst, p, y, x, z)
  if (!p.footGround) return false
  const east = groundOver(inst, p, y, x + ROAD_SPAN, z), west = groundOver(inst, p, y, x - ROAD_SPAN, z)
  const south = groundOver(inst, p, y, x, z + ROAD_SPAN), north = groundOver(inst, p, y, x, z - ROAD_SPAN)
  const dx = (east - west) * size / (2 * ROAD_SPAN), dz = (south - north) * size / (2 * ROAD_SPAN)
  // Each of the three heights in a row can be out by the relief, the middle one twice over.
  const bent = Math.max(Math.abs(east + west - 2 * middle), Math.abs(south + north - 2 * middle)) * size
  if (Math.hypot(dx, dz) > ROAD_STEEPEST || bent > 4 * ROAD_RELIEF) return false
  road[0] = (middle + east + west + south + north) / 5
  const c = Math.cos(inst.facing), s = Math.sin(inst.facing)
  road[1] = dx * c + dz * s
  road[2] = dz * c - dx * s
  road[3] = dx
  road[4] = dz
  return true
}

/** Whether a shoe has room to turn on the ball of its foot at a world spot: no kerb or step within its length. Say what the
 * road is first (`roadUnder`). */
function roomToTurn(inst: CharacterAnimInstance, p: Person, y: number, x: number, z: number): boolean {
  const at = groundOver(inst, p, y, x, z), size = inst.variety.heightScale
  for (let k = 0; k < 8; k++) {
    const dx = SHOE_REACH * Math.cos(k * Math.PI / 4), dz = SHOE_REACH * Math.sin(k * Math.PI / 4)
    if (Math.abs((groundOver(inst, p, y, x + dx, z + dz) - at) * size - road[3] * dx - road[4] * dz) > ROAD_OFF) return false
  }
  return true
}

/** Setting off from a standstill, and into a run (world cells a second, measured and asked for): the body has some 5 by the
 * first frame at 30 a second, and a walk has 14. */
const PIVOT_RESTS = 8, PIVOT_RUNS = 30

/** How far round the body can turn over a shoe, `way` about (1 clockwise from above), before that leg crosses the other
 * (radians). `x` and `z` are where the shoe stands under the body, `own` is 1 for the right shoe and -1 for the left. */
const carriesRound = (x: number, z: number, own: number, way: number): number => Math.max(0, Math.atan2(own * x, -way * own * z))

/** Where one shoe of a sharp turn stands (world cells, NaN while it is in the air), how much of its step off that spot is
 * done (0 to 1), how far the last frame skidded it along the road, and where the recording last had it, front to back, and
 * whether it was swinging it forward. */
interface TurnShoe { x: number, z: number, leaving: number, skidX: number, skidZ: number, along: number, swings: boolean }
const turnShoe = (x: number, z: number): TurnShoe => ({ x, z, leaving: 0, skidX: 0, skidZ: 0, along: -Infinity, swings: false })

/** A sharp turn: the shoe that stays in reach while the body brakes, turns and leaves takes the weight, and the stride
 * starts at the frame that has that shoe in its place once the turn is done. Going slowly that is the shoe behind, which
 * the body is about to pass over; at a run, the one in front, which it stops over and pushes off. Setting off into a run,
 * it is the one that carries furthest round, or of two that both do the one behind, and the other goes out ahead at once:
 * held too, both would be left behind. */
function matchPivot(inst: CharacterAnimInstance, p: Person, clip: number, dt: number): number {
  const { asset, worldMats: wm } = inst
  const rig = limbRigFor(asset)
  const { feet, pace } = measureStride(asset, clip)
  const motion = p.footMotion
  inst.turnToe = -1
  inst.turnShoes = [turnShoe(NaN, NaN), turnShoe(NaN, NaN)]
  if (!feet || !motion || pace <= 0 || rig.toeL < 0 || rig.toeR < 0 || !rig.legL || !rig.legR) return 0
  const size = 1 / inst.variety.heightScale
  const over = motion.measured * motion.measured / (2 * PIVOT_BRAKE)
  const after = Math.max(0, PIVOT_TURN - motion.measured / PIVOT_BRAKE)
  const rising = Math.min(after, motion.requested / PIVOT_PUSH)
  const gone = 0.5 * PIVOT_PUSH * rising * rising + motion.requested * (after - rising)
  const turn = wrapAngle(p.yaw - inst.facing), c = Math.cos(turn), s = Math.sin(turn)
  // Where the last frame drew a toe, and how far over the ground there.
  const m = inst.outModel, from = inst.outAnchor
  const spot = (t: number): [number, number] => [from[0] + m[12] + m[0]*wm[t] + m[8]*wm[t+2], from[2] + m[14] + m[2]*wm[t] + m[10]*wm[t+2]]
  const overRoad = (bone: number, rest: number): number => wm[bone * 16 + 13] - rest - groundOver(inst, p, from[1] + m[13], ...spot(bone * 16 + 12))
  const lifts = [overRoad(rig.toeL, rig.toeLY), overRoad(rig.toeR, rig.toeRY)]
  const heels = [overRoad(rig.legL[2], rig.ankleLY), overRoad(rig.legR[2], rig.ankleRY)]
  roadUnder(inst, p)
  // The way round first: the shoe that carries it one way is left behind the other way.
  chooseWay(inst, p, p.yaw)
  const left = leftToTurn(inst, p.yaw), sprints = motion.measured < PIVOT_RESTS && motion.requested > PIVOT_RUNS
  let side = -1, least = Infinity
  for (let k = 0; k < 2; k++) {
    const t = (k ? rig.toeR : rig.toeL) * 16 + 12, lift = lifts[k]
    if (!roomToTurn(inst, p, from[1] + m[13], ...spot(t))) continue
    // One still in the air is planted where it comes down (`turnStep`).
    if (lift < PIVOT_STANDS || wm[t+2] < 0 && heels[k] < PIVOT_STRIKES) inst.turnShoes[k] = turnShoe(...spot(t))
    const stretch = Math.hypot(wm[t] + s * over * size, wm[t+2] - c * over * size)
    const short = sprints ? Math.max(0, Math.abs(left) - carriesRound(wm[t], wm[t+2] + over * size, k ? 1 : -1, Math.sign(left))) : 0
    const cost = 3 * short + 3 * Math.max(0, lift - 0.4) + (stretch > PIVOT_REACH ? 20 : 0) + (sprints ? 0.5 : -0.5) * (s * wm[t] - c * wm[t+2])
    if (cost < least) { least = cost; side = k }
  }
  // With a kerb at both shoes neither can turn where it stands: step off as from any other start.
  if (side < 0) {
    inst.pivotAge = Infinity
    return matchStep(inst, p, clip)
  }
  if (sprints) {
    inst.pivotAge = dt
    // One with no room to stand there is in the air already.
    if (!Number.isNaN(inst.turnShoes[1 - side].x)) inst.turnShoes[1 - side].leaving = 1e-6
    // The start of any other run, if that pushes off the same shoe: its other leg is already on the way out.
    const start = matchStep(inst, p, clip), same = inst.turnToe === (side ? rig.toeR : rig.toeL)
    inst.turnToe = -1
    if (same) return start
  }
  const t = (side ? rig.toeR : rig.toeL) * 16 + 12, floor = side ? rig.toeRY : rig.toeLY
  const net = (gone - over) * size, count = GAIT_SAMPLES, duration = asset.clips[clip].duration
  // That shoe's place under the body after the turn, in the body's own frame by then.
  const wx = wm[t] - s * net, wz = wm[t+2] + c * net
  const x = c * wx + s * wz, z = c * wz - s * wx
  const ahead = Math.max(1, Math.round((gone + over) * size * count / (pace * duration)))
  let best = Infinity, frame = 0
  for (let k = 0; k < count; k++) {
    const at = (side * count + k) * 3, mid = (side * count + (k + (ahead >> 1)) % count) * 3, next = (side * count + (k + ahead) % count) * 3
    let pose = 0
    for (let foot = 0; foot < 2; foot++) {
      const i = (foot * count + k) * 3, j = (foot ? rig.toeR : rig.toeL) * 16 + 12
      pose += (feet[i] - wm[j])**2 + (feet[i+1] - (foot ? rig.toeRY : rig.toeLY) - lifts[foot])**2 + (feet[i+2] - wm[j+2])**2
    }
    // A walk swings its shoe two centimetres clear, so height alone does not tell the shoe that carries: that one goes back.
    const back = feet[next+2] - feet[at+2] > 0 && feet[mid+2] - feet[at+2] >= 0
    const cost = 2 * ((feet[next] - x)**2 + (feet[next+2] - z)**2) + 0.2 * pose + (back ? 0 : 50) +
      20 * ((feet[at+1] - floor)**2 + (feet[mid+1] - floor)**2 + (feet[next+1] - floor)**2)
    if (cost < best) { best = cost; frame = k }
  }
  inst.pivotAge = dt
  return frame * duration / count
}

/** Where a gait clip is in its stride at `time`, 0..1 from the left foot's furthest reach forward. */
export function gaitPhase(asset: CharacterAsset, clip: number, time: number): number {
  const c = asset.clips[clip]
  if (!c || c.duration <= 1e-4) return 0
  const { lead, beats } = measureStride(asset, clip)
  const f = (time - lead) / c.duration
  const u = Math.max(0, Math.min(1 - 1e-7, f - Math.floor(f)))
  let k = 0
  while (k < 3 && u >= beats[k + 1]) k++
  const span = Math.max(1e-6, beats[k + 1] - beats[k])
  return (k + (u - beats[k]) / span) / 4
}

/** The time in a gait clip at stride phase `phase` (0..1). */
export function timeAtGaitPhase(asset: CharacterAsset, clip: number, phase: number): number {
  const c = asset.clips[clip]
  if (!c || c.duration <= 1e-4) return 0
  const { lead, beats } = measureStride(asset, clip)
  const wrapped = phase - Math.floor(phase)
  const u = Math.max(0, Math.min(4 - 1e-7, wrapped * 4))
  const k = Math.min(3, Math.floor(u))
  const t = lead + (beats[k] + (u - k) * (beats[k + 1] - beats[k])) * c.duration
  const m = t % c.duration
  return m < 0 ? m + c.duration : m
}

/**
 * Arms a velocity-continuous inertialized transition from the last shown pose (and optionally placement, #1059, #1497):
 * the pose shown next inertializes smoothly out of it over `duration` seconds. `mask` limits it to masked nodes
 * (an upper-body change); a whole-body transition already running stays whole.
 */
export function snapshotPose(
  inst: CharacterAnimInstance,
  duration: number,
  mask: Uint8Array | null = null,
  blendModel = false,
): void {
  if (!inst.hasOut) return
  if (inst.snapElapsed < inst.snapDuration && inst.snapMask === null) {
    if (mask !== null) duration = Math.max(duration, Math.max(0, inst.snapDuration - inst.snapElapsed))
    mask = null
  }
  inst.snapT.set(inst.outT); inst.snapR.set(inst.outR); inst.snapS.set(inst.outS)
  if (blendModel) {
    inst.snapModel.set(inst.outModel)
    inst.snapAnchor[0] = inst.outAnchor[0]; inst.snapAnchor[1] = inst.outAnchor[1]; inst.snapAnchor[2] = inst.outAnchor[2]
    inst.snapGoes.fill(0)
    inst.modelBlendElapsed = 0
    inst.modelBlendDuration = duration
  }
  inst.snapElapsed = 0
  inst.snapDuration = duration
  inst.snapMask = mask
  // A whole-body blend already starts from the lowered hips in outT.
  if (mask === null) inst.settleDrop = 0
  requestPoseInertialize(inst.inertializer, inst.outT, inst.outR, inst.outS, duration, mask, blendModel)
  swingLeaves(inst)
}

const SNAP_MODEL_SCRATCH = new Float32Array(16)

/** Keeps the placement this frame is drawn with, and how it went since the last. Put down somewhere else, it went
 * nowhere. With time stopped it is as it was. */
function keepPlacement(inst: CharacterAnimInstance, anchor: ArrayLike<number>, dt: number, teleported: boolean): void {
  for (let k = 0; k < 3; k++) {
    if (teleported || !inst.hasOut) inst.outGoes[k] = 0
    else if (dt > 1e-3) inst.outGoes[k] = (inst.model[12 + k] + anchor[k] - inst.outModel[12 + k] - inst.outAnchor[k]) / dt
    inst.outAnchor[k] = anchor[k]
  }
  inst.outModel.set(inst.model)
}

/** Where the palms, the ankles, the hips and the top of the head were last drawn (world cells): what a check measures a hold and a body in a car by. */
export function drawnJointsOf(inst: CharacterAnimInstance): DrawnJoints | null {
  const { asset, worldMats: w, outModel: m, outAnchor: from } = inst, rig = limbRigFor(asset)
  if (!inst.hasOut || !rig.armL || !rig.armR || !rig.legL || !rig.legR || rig.hips < 0 || rig.head < 0) return null
  const at = (node: number, x = 0, y = 0, z = 0): [number, number, number] => {
    const a = w[node * 16 + 12] + x, b = w[node * 16 + 13] + y, c = w[node * 16 + 14] + z
    return [0, 1, 2].map(k => from[k] + m[12 + k] + m[k] * a + m[4 + k] * b + m[8 + k] * c) as [number, number, number]
  }
  const palm = (hand: number, right: boolean) => {
    const basis = right ? asset.rightHandBasis : leftPalmBasis(asset, hand), o = hand * 16
    const way = [0, 1, 2].map(k => -w[o + k] * basis[3] - w[o + 4 + k] * basis[4] - w[o + 8 + k] * basis[5])
    const by = asset.rightHandPalmOffset / (Math.hypot(...way) || 1)
    return at(hand, way[0] * by, way[1] * by, way[2] * by)
  }
  return { hips: at(rig.hips), crown: at(rig.head, 0, rig.crown), palmL: palm(rig.armL[2], false), palmR: palm(rig.armR[2], true), ankleL: at(rig.legL[2]), ankleR: at(rig.legR[2]) }
}

/** The body as it was last drawn, and as it was going: what somebody who is struck falls from. */
export function drawnBodyOf(inst: CharacterAnimInstance): DrawnBody | null {
  const rig = inst.hasOut ? ragdollRigFor(inst.asset) : null
  return rig && { ...segmentsOf(inst.asset, rig, inst.worldMats, inst.outModel, inst.outAnchor), goes: [inst.velX, 0, inst.velZ] }
}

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
const FOOT_ENDS = new Float64Array(4)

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
  shiftX = 0, shiftZ = 0,
  endsOut: Float64Array | null = null,
  endsOffset = 0,
): number {
  const ax = wm[ankle * 16 + 12] + shiftX, az = wm[ankle * 16 + 14] + shiftZ
  const tx = toe >= 0 ? wm[toe * 16 + 12] + shiftX : ax
  const tz = toe >= 0 ? wm[toe * 16 + 14] + shiftZ : az - 1.4

  let best = -Infinity
  let hits = 0
  const probe = (lx: number, lz: number, endSlot = -1): void => {
    const wx = px + scale * (cosYaw * lx - sinYaw * lz)
    const wz = pz + scale * (sinYaw * lx + cosYaw * lz)
    const gy = footGround(wx, wz, py)
    const valid = Number.isFinite(gy) && Math.abs(gy - py) <= FOOT_GROUND_IGNORE
    if (endsOut && endSlot >= 0) endsOut[endsOffset + endSlot] = valid ? gy : NaN
    if (valid) {
      if (gy > best) best = gy
      hits++
    }
  }
  probe(ax, az, 0)
  probe(0.5 * (ax + tx), 0.5 * (az + tz))
  probe(tx, tz, 1)
  if (!hits) return 0
  return Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, (best - py) / scale))
}

/** How fast a shoe that stands goes up with ground that steps up under it (world cells a second): a cell in five frames of sixty. */
const COMES_UP = 12
/** The steepest road (rise over run) that counts as level there. A steeper one has no step in it, only its own climb from one shoe to the other. */
const ROAD_LEVEL = 0.05

/** A shoe that stands goes up over a few frames, not in one, where the ground asked for under its take's shoe steps up (#2962): it did, by up to
 * 12 cm, as the take or the heel crossed the edge of a kerb beside it. `d` is that ground over the body's own (model cells). Only how far the shoe
 * is still behind it is kept, and that runs out: whatever the ground is, the shoe is on it within a twelfth of a second. */
function risesWith(inst: CharacterAnimInstance, p: Person, k: 0 | 1, d: number, scale: number, dt: number, anew: boolean): number {
  const shoe = inst.shoes[k], y = p.at[1], now = y + d * scale
  if (anew || !inst.matched || p.aloft || !shoe.on || !(inst.matcher!.now.contacts & SHOE_CONTACT[k])) shoe.behind = 0
  else {
    // (Not ground that lifts the body too, nor a body that steps down beside the shoe.)
    const up = Math.min(now - shoe.floor, now - y - (shoe.floor - shoe.bodyAt))
    shoe.behind = Math.max(0, shoe.behind - COMES_UP * dt)
    if (Math.abs(up) > ROAD_OFF) shoe.behind = Math.max(0, Math.min(1, shoe.behind + up))
  }
  shoe.floor = now; shoe.bodyAt = y
  return d - shoe.behind / scale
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
  if (override?.clip || p.inCar || p.carEntry || p.ragdollPose?.limbs?.length || p.vaulting || p.climbing || p.gettingUp || p.struck?.pronePhase !== undefined || (p.down ?? 0) > 0.05) {
    inst.footOffL = 0; inst.footOffR = 0; inst.hipOff = 0; inst.hasFootGround = false
    inst.slopeGX = 0; inst.slopeGZ = 0
    inst.footPitchL = 0; inst.footPitchR = 0
    return
  }
  const rig = limbRigFor(asset)
  if (rig.hips < 0 || !rig.spine.length) return
  const warp = Math.abs(inst.warp) > 1e-3 ? inst.warp : 0
  // A frame or two off the ground (the grace before the jump clip) still stands on the slope; confirmed jumps release promptly.
  const grounded = (inst.loco.aloftFor < ALOFT_GRACE_SECONDS && !(inst.loco.jumpedUp && inst.loco.aloftFor >= JUMP_LAUNCH_GRACE)) && !p.frame && !p.canopy
  const hasFootSample = grounded && Boolean(rig.legL && rig.legR && (p.footGround || p.footGroundL !== undefined || p.footGroundR !== undefined))
  // Smoothly damped model-space slope gradient (feet at origin, facing -Z) so chest lean & ankle pitch
  // settle cleanly on walk->stop instead of popping when speed crosses 2 cells/s (#1497).
  let targetGX = 0, targetGZ = 0
  if (grounded && speedH > 2 && Math.abs(inst.grade) > 0.02) {
    const c = Math.cos(inst.facing), s = Math.sin(inst.facing)
    const vx = inst.velX / speedH, vz = inst.velZ / speedH
    targetGX = inst.grade * (c * vx + s * vz)
    targetGZ = inst.grade * (-s * vx + c * vz)
  }
  if (snapImmediate || teleported || !grounded) {
    inst.slopeGX = targetGX
    inst.slopeGZ = targetGZ
  } else {
    const kSlope = 1 - Math.exp(-dt * 10)
    inst.slopeGX += (targetGX - inst.slopeGX) * kSlope
    inst.slopeGZ += (targetGZ - inst.slopeGZ) * kSlope
    if (Math.abs(inst.slopeGX) < 1e-4 && Math.abs(targetGX) < 1e-4) inst.slopeGX = 0
    if (Math.abs(inst.slopeGZ) < 1e-4 && Math.abs(targetGZ) < 1e-4) inst.slopeGZ = 0
  }
  const gmx = inst.slopeGX, gmz = inst.slopeGZ
  const sloped = Math.abs(gmx) + Math.abs(gmz) > 0.02
  const hitClipActive = inst.activeState === 'struck' || (plan.upper !== null && (plan.upper.clip === asset.clipAliases.hitUnarmed || plan.upper.clip === asset.clipAliases.hitArmed))
  const reel = p.struck && (p.down ?? 0) < 0.5 ? reelEnvelope(p.struck.t) : 0
  const standing = !inst.matched && (!plan.upper || plan.upper.lowCarry) && !reel && isStandingClip(asset, plan.base.clip)
  // The difference between two filtered ground velocities points into a
  // corner, forward at push-off and back when braking. Keep it in world
  // space until now so turning the camera alone cannot tip a stationary body.
  // (`matchedFree` adds a smaller bounded lean above the pelvis on unarmed matched clips.)
  const free = grounded && !inst.matched && inst.activeState === 'locomotion' && !p.crouching && !reel &&
    (!plan.upper || followsTravel(p) && !p.weaponAnim?.transition) && !isAimingFacing(p)
  const matchedFree = grounded && inst.matched && inst.activeState === 'locomotion' && !p.crouching && !reel &&
    !armed(p) && !plan.upper && !isAimingFacing(p)
  const dx = free || matchedFree ? inst.velX - inst.trailingX : 0
  const dz = free || matchedFree ? inst.velZ - inst.trailingZ : 0
  const shifting = Math.abs(dx) + Math.abs(dz) > 0.12
  const look = free && Math.abs(inst.lookAhead) > 0.001 ? inst.lookAhead : 0
  const glance = grounded && !isAimingFacing(p) && Math.abs(inst.glanceYaw) > 0.002 ? inst.glanceYaw : 0
  const headYaw = Math.max(-0.9, Math.min(0.9, look + glance))
  const headPitch = grounded && !isAimingFacing(p) && Math.abs(inst.glancePitch) > 0.002 ? inst.glancePitch : 0
  const runLandRem = grounded && inst.activeState === 'locomotion' ? (inst.loco.runLandingRem ?? 0) : 0
  const dipMag = 0.35 + 0.75 * (inst.loco.landingImpact ?? 0.5)
  const runLandingDip = runLandRem > 0 ? -dipMag * Math.sin(Math.PI * Math.max(0, Math.min(1, 1 - runLandRem / LANDING_RUN_BEAT))) : 0
  const feel = p.weaponAnim && !p.weaponAnim.transition ? recoilFeelOf(p.weaponAnim.tool) : undefined
  const thrown = feel ? recoilKick(p.weaponAnim!.fireAge, feel.peak) : 0
  if (!shifting && !headYaw && !headPitch && !warp && !sloped && !reel && !standing && !hasFootSample && !inst.hasFootGround && !runLandingDip && thrown <= 0.01) return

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
    const leanScale = hitClipActive ? 0.65 : 1
    if (ml > 1e-4) { mx /= ml; mz /= ml; tx += mx * REEL_CHEST_MAX * reel * leanScale; tz += mz * REEL_CHEST_MAX * reel * leanScale }
  }
  if (shifting) {
    const c = Math.cos(inst.facing), s = Math.sin(inst.facing)
    // A small pivot above the pelvis preserves the captured foot contacts.
    if (matchedFree) {
      tx += Math.max(-0.11, Math.min(0.11, (c * dx + s * dz) * 0.006))
      tz += Math.max(-0.08, Math.min(0.08, (c * dz - s * dx) * 0.004))
    } else {
      tx += Math.max(-0.15, Math.min(0.15, (c * dx + s * dz) * 0.009))
      tz += Math.max(-0.09, Math.min(0.09, (c * dz - s * dx) * 0.005))
    }
  }
  if (headYaw || headPitch) {
    const spineFree = !armed(p) && !plan.upper && !p.reading && !p.filming && n > 0
    const spineYaw = spineFree ? headYaw * 0.20 : 0
    const spinePitch = spineFree ? headPitch * 0.15 : 0
    const neckYaw = rig.neck >= 0 ? (rig.head >= 0 ? (spineFree ? headYaw * 0.35 : headYaw * 0.45) : headYaw - spineYaw) : 0
    const neckPitch = rig.neck >= 0 ? (rig.head >= 0 ? (spineFree ? headPitch * 0.35 : headPitch * 0.45) : headPitch - spinePitch) : 0
    const headShareYaw = rig.head >= 0 ? headYaw - spineYaw - neckYaw : 0
    const headSharePitch = rig.head >= 0 ? headPitch - spinePitch - neckPitch : 0
    if (spineYaw) rotateNodeModelAxis(asset, wm, inst.localR, rig.spine[n - 1], 0, 1, 0, -spineYaw)
    if (spinePitch) rotateNodeModelAxis(asset, wm, inst.localR, rig.spine[n - 1], Math.cos(spineYaw), 0, Math.sin(spineYaw), spinePitch)
    if (spineYaw || spinePitch) forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
    const neckCumYaw = spineYaw + neckYaw
    if (neckYaw) rotateNodeModelAxis(asset, wm, inst.localR, rig.neck, 0, 1, 0, -neckYaw)
    if (neckPitch) rotateNodeModelAxis(asset, wm, inst.localR, rig.neck, Math.cos(neckCumYaw), 0, Math.sin(neckCumYaw), neckPitch)
    if (neckYaw || neckPitch) forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
    const headCumYaw = neckCumYaw + headShareYaw
    if (headShareYaw) rotateNodeModelAxis(asset, wm, inst.localR, rig.head, 0, 1, 0, -headShareYaw)
    if (headSharePitch) rotateNodeModelAxis(asset, wm, inst.localR, rig.head, Math.cos(headCumYaw), 0, Math.sin(headCumYaw), headSharePitch)
  }
  const tilt = Math.hypot(tx, tz)
  if (tilt > 1e-4) {
    // Turning +Y toward (tx, tz) is a turn about up x dir = (tz, 0, -tx).
    for (const b of rig.spine) rotateNodeModelAxis(asset, wm, inst.localR, b, tz, 0, -tx, tilt / n)
    const head = rig.neck >= 0 ? rig.neck : rig.head
    rotateNodeModelAxis(asset, wm, inst.localR, head, tz, 0, -tx, -tilt * 0.5)
    forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
  } else if (headYaw || headPitch) {
    forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
  }

  // 3. Reeling, the arms go out a little for balance (never up before the face, and skipped when a full hit clip already owns the arms).
  if (reel && !hitClipActive) {
    const chest = rig.spine[n - 1]
    for (const arm of [rig.armL, rig.armR]) {
      if (!arm) continue
      const side = Math.sign(wm[arm[0] * 16 + 12] - wm[chest * 16 + 12]) || 1
      rotateNodeModelAxis(asset, wm, inst.localR, arm[0], 0, 0, side, REEL_ARMS_OUT * reel)
    }
  }

  // 3b. A shot throws both arms up from the shoulder and the chest back, over the clip (recoil-feel.ts, #2590).
  if (thrown > 0.01) {
    for (const b of rig.spine) rotateNodeModelAxis(asset, wm, inst.localR, b, 1, 0, 0, feel!.chest * thrown / n)
    forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
    for (const arm of [rig.armL, rig.armR]) if (arm) rotateNodeModelAxis(asset, wm, inst.localR, arm[0], 1, 0, 0, feel!.arms * thrown)
    forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
  }

  // 4. Per-foot grounding & slope IK (#1176, #1078): each foot is placed on its ground (sampled per shoe footprint
  // when available, or the slope plane through the origin), with the hips shifted so neither leg stretches past reach
  // nor clips into a +1-voxel camber/terrace step. Flat terraces yield zero offset.
  if (rig.legL && rig.legR && (sloped || hasFootSample || inst.hasFootGround || runLandingDip !== 0)) {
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
      FOOT_ENDS.fill(NaN)
      const askL = p.footGroundL !== undefined
        ? Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, (p.footGroundL - py) / scale))
        : p.footGround ? sampleFootGround(wm, rig.legL[2], rig.toeL, p.at[0], py, p.at[2], cosYaw, sinYaw, scale, p.footGround, 0, 0, FOOT_ENDS, 0) : 0
      const askR = p.footGroundR !== undefined
        ? Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, (p.footGroundR - py) / scale))
        : p.footGround ? sampleFootGround(wm, rig.legR[2], rig.toeR, p.at[0], py, p.at[2], cosYaw, sinYaw, scale, p.footGround, 0, 0, FOOT_ENDS, 2) : 0

      const ankleLiftL = FOOT_AT[1] - rig.ankleLY
      const ankleLiftR = FOOT_AT[4] - rig.ankleRY
      const toeLiftL = rig.toeL >= 0 ? wm[rig.toeL * 16 + 13] - rig.toeLY : ankleLiftL
      const toeLiftR = rig.toeR >= 0 ? wm[rig.toeR * 16 + 13] - rig.toeRY : ankleLiftR
      const liftL = Math.max(0, Math.min(ankleLiftL, toeLiftL))
      const liftR = Math.max(0, Math.min(ankleLiftR, toeLiftR))
      const wL = 1 - smoothstep01((liftL - 0.25) / 1.0)
      const wR = 1 - smoothstep01((liftR - 0.25) / 1.0)
      // A swinging shoe's own height takes it over a kerb. A road that climbs is under it all the way: there it keeps that
      // height over the road, and lies along it.
      const along = !!p.footMotion && roadUnder(inst, p)
      const anew = snapImmediate || teleported || along && Math.hypot(road[3], road[4]) > ROAD_LEVEL
      const dL = risesWith(inst, p, 0, askL, scale, dt, anew), dR = risesWith(inst, p, 1, askR, scale, dt, anew)
      const climb = (node: number): number => road[0] + road[1] * wm[node * 16 + 12] + road[2] * wm[node * 16 + 14]
      const atL = climb(rig.legL[2]), atR = climb(rig.legR[2])
      const overL = dL - Math.max(atL, rig.toeL < 0 ? atL : climb(rig.toeL)), overR = dR - Math.max(atR, rig.toeR < 0 ? atR : climb(rig.toeR))
      const lies = along && Math.abs(overL) * scale < ROAD_OFF && Math.abs(overR) * scale < ROAD_OFF
      const kTilt = snapImmediate || teleported ? 1 : 1 - Math.exp(-dt * 12)
      inst.tiltX += ((lies ? road[3] : 0) - inst.tiltX) * kTilt
      inst.tiltZ += ((lies ? road[4] : 0) - inst.tiltZ) * kTilt
      if (lies && !Number.isNaN(inst.climbL)) {
        // The road is followed as it is, also under a body that skips downhill, and only what stands out of it is eased.
        inst.footOffL += atL - inst.climbL
        inst.footOffR += atR - inst.climbR
        inst.lastGroundY = py
      }
      inst.climbL = lies ? atL : NaN
      inst.climbR = lies ? atR : NaN
      // Per-foot heel-to-toe ankle pitch fallback on non-planar slopes/steep hills when `roadUnder` is false.
      // Rejects sheer 1-cell kerb overhangs (`|gt - gh| > 0.85`) so shoes stay level over edges.
      let rawPitchL = 0, rawPitchR = 0
      if (!lies && p.footGround) {
        for (let k = 0; k < 2; k++) {
          const weight = k === 0 ? wL : wR
          if (weight <= 0.05) continue
          const ankle = legs[k][2], toe = k === 0 ? rig.toeL : rig.toeR
          const ax = wm[ankle * 16 + 12], az = wm[ankle * 16 + 14]
          const tx = toe >= 0 ? wm[toe * 16 + 12] : ax
          const tz = toe >= 0 ? wm[toe * 16 + 14] : az - 1.4
          const span = Math.hypot(tx - ax, tz - az) * scale
          if (span <= 0.4) continue
          const gh = FOOT_ENDS[k * 2], gt = FOOT_ENDS[k * 2 + 1]
          if (Number.isFinite(gh) && Number.isFinite(gt) && Math.abs(gt - gh) <= 0.85) {
            const pitch = Math.max(-0.42, Math.min(0.42, Math.atan2(gt - gh, span))) * weight
            if (k === 0) rawPitchL = pitch; else rawPitchR = pitch
          }
        }
      }
      inst.footPitchL += (rawPitchL - inst.footPitchL) * kTilt
      inst.footPitchR += (rawPitchR - inst.footPitchR) * kTilt
      if (Math.abs(inst.footPitchL) < 1e-4 && rawPitchL === 0) inst.footPitchL = 0
      if (Math.abs(inst.footPitchR) < 1e-4 && rawPitchR === 0) inst.footPitchR = 0
      const gdL = lies ? overL + atL : dL, gdR = lies ? overR + atR : dR
      const rawL = lies ? gdL : dL >= 0 ? Math.max(0, dL - liftL) : dL * wL
      const rawR = lies ? gdR : dR >= 0 ? Math.max(0, dR - liftR) : dR * wR
      const isSit = p.move?.move === NAMED.sit
      const rawHip = isSit ? 0 : Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, Math.min(rawL, rawR)))

      // Continuous damped foot locking & hip IK across locomotion AND stop (#1497):
      // never snap foot/hip offsets on `walking <= 0.12`.
      inst.lastFootSampleL = dL
      inst.lastFootSampleR = dR
      inst.hasLastFootSamples = true
      stepDampedFootOffsets(inst, rawL, rawR, rawHip, gdL, gdR, liftL, liftR, py, scale, dt, SLOPE_HIP_DROP_MAX, snapImmediate, teleported)
      shiftL = inst.footOffL
      shiftR = inst.footOffR
      hipShift = inst.hipOff
      inst.targetFootAnkleL = FOOT_AT[1] + shiftL
      inst.targetFootAnkleR = FOOT_AT[4] + shiftR
    } else {
      inst.tiltX = inst.tiltZ = 0
      inst.footPitchL = inst.footPitchR = 0
      inst.climbL = inst.climbR = NaN
    }
    if (!hasFootSample && inst.hasFootGround) {
      inst.hasLastFootSamples = false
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

    if (runLandingDip !== 0) hipShift += runLandingDip

    const tilted = hasFootSample && Math.abs(inst.tiltX) + Math.abs(inst.tiltZ) > 1e-3
    const tiltAnkle = tilted || sloped && !hasFootSample
    const hasFootPitch = hasFootSample && !tiltAnkle && (Math.abs(inst.footPitchL) > 1e-3 || Math.abs(inst.footPitchR) > 1e-3)
    if (tiltAnkle || hasFootPitch || Math.abs(shiftL) > 1e-4 || Math.abs(shiftR) > 1e-4 || Math.abs(hipShift) > 1e-4) {
      if (Math.abs(hipShift) > 1e-4) {
        translateNodeModel(asset, wm, inst.localT, rig.hips, 0, hipShift, 0)
        forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
      }
      if (tilted) {
        const c = Math.cos(inst.facing), s = Math.sin(inst.facing)
        qbetween(0, 1, 0, -(inst.tiltX * c + inst.tiltZ * s), 1, -(inst.tiltZ * c - inst.tiltX * s), SLOPE_Q, 0)
      } else if (tiltAnkle) qbetween(0, 1, 0, -gmx, 1, -gmz, SLOPE_Q, 0)
      for (let k = 0; k < 2; k++) {
        const s = k === 0 ? shiftL : shiftR
        const fp = hasFootPitch ? (k === 0 ? inst.footPitchL : inst.footPitchR) : 0
        const applyPitch = Math.abs(fp) > 1e-3
        if (!tiltAnkle && !applyPitch && Math.abs(s - hipShift) < 1e-4) continue
        const c = legs[k][2]
        const fx = FOOT_AT[k * 3], fy = FOOT_AT[k * 3 + 1], fz = FOOT_AT[k * 3 + 2]
        quatFromMat(wm, c * 16, FOOT_Q, 0)
        if (tiltAnkle) qmul(SLOPE_Q, 0, FOOT_Q, 0, END_Q, 0)
        else if (applyPitch) { qaxis(1, 0, 0, fp, SLOPE_Q, 0); qmul(SLOPE_Q, 0, FOOT_Q, 0, END_Q, 0) }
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
      if (!arm || plan.upper?.lowCarry && arm === rig.armR) continue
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

/** Blend the contact correction onto the recorded stride. */
export function fitLeg(
  inst: CharacterAnimInstance, leg: readonly [number, number, number],
  x: number, y: number, z: number, weight: number, endRot?: Float64Array,
): void {
  if (!(weight > 0)) return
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
  solveLeg(asset, inst.worldMats, localR, leg, x, y, z, endRot)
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

// At push-off the body's suspension can still be a fraction of a
// millimetre above the road. Preserve a 2 mm change of support.
const LEVEL_GROUND = 0.01

/** How soon a shoe that was held through a turn is back where the recording has it, once the toe lifts (seconds, to a third). */
const LETS_GO = 0.05

/** How much of the way from the hip to (x, z) an ankle can go at its recorded height, with a little bend kept in the knee.
 * A full 3D reach clamp would lift the sole on the outside of a bend. */
function reachOf(wm: CharacterAnimInstance['worldMats'], leg: readonly number[], x: number, z: number): number {
  const h = leg[0] * 16 + 12, k = leg[1] * 16 + 12, f = leg[2] * 16 + 12
  const upper = Math.hypot(wm[h]-wm[k], wm[h+1]-wm[k+1], wm[h+2]-wm[k+2])
  const lower = Math.hypot(wm[k]-wm[f], wm[k+1]-wm[f+1], wm[k+2]-wm[f+2])
  const ax = wm[f]-wm[h], az = wm[f+2]-wm[h+2], height = wm[f+1]-wm[h+1]
  const slack = Math.max(0, (upper + lower)**2 - height*height - ax*ax - az*az)
  return Math.min(1, Math.sqrt((ax*ax + az*az + 0.8*slack) / Math.max(1e-6, x*x + z*z)))
}

/** How long one take takes over from another, and from anything else (seconds). */
const MATCH_BLEND = 0.24, MATCH_ENTERS = 0.3
/** Turned back at a sprint, the body is the new take's by the time that puts its next shoe down: the lean and the foot out in front are what
 * stop it (#2962). In less than this (seconds) it would be seen to jump. */
const MATCH_BLEND_LEAST = 0.05
const matchBlend = (inst: CharacterAnimInstance): number => Math.max(MATCH_BLEND_LEAST, Math.min(MATCH_BLEND, inst.matcher?.now.lands ?? MATCH_BLEND))
/** How soon a body that is no longer matched is back over the page's own (a second), and how far a shoe on the ground is held
 * from where the recording has it (world cells). */
const COMES_BACK = 8, HELD_MOST = 2.2
/** Standing, a shoe further than this from where the body has it (cells: what it stood on went off under it) is picked up and put back, one after the other. */
const SHUFFLES = { off: 0.7, seconds: 0.3, lift: 0.5 } as const, CREEPS = { off: 0.3, seconds: 0.18, lift: 0.4 } as const, CATCHES = { seconds: 0.13, lift: 0.7 } as const
const POSE_NOW = new Float32Array(POSE_SIZE), TOE_AT = new Float64Array(3)
const BOUND = { x: 0, z: 0, vx: 0, vz: 0, goalX: 0, goalZ: 0, yaw: 0, quick: 150 }

/** What the motion set plays for a body on its feet with nothing else to do, or null: the graph's own clip plays. */
function matchedPlan(inst: CharacterAnimInstance, p: Person, plan: GraphEvaluation, override: CharacterClipOverride | null | undefined, lodTier: number, teleported: boolean, dt: number): ClipChoice | null {
  const { asset } = inst, worn = motionOf(asset), a = asset.clipAliases, base = plan.base.clip
  const fits = !!worn && plan.state === 'locomotion' && lodTier === 0 && !override?.clip && !p.crouching && !p.frame && !p.inCar && !p.carEntry && !p.struck && !p.carry && (p.down ?? 0) < 0.05 &&
    // Below run pace on release the graph uses Idle for both layers. A lowered sidearm only needs its arm.
    (!armed(p) || followsTravel(p)) && !isAimingFacing(p) && (plan.upper !== plan.base || plan.upper.lowCarry) &&
    (base === a.idle || base === a.walk || base === a.briskWalk || base === a.stroll || base === a.run || base === a.sprint)
  if (!fits) {
    inst.matched = false
    const kept = p.climbing || p.inCar || p.ragdollPose || teleported ? 0 : Math.exp(-dt * COMES_BACK)
    inst.offX = Math.abs(inst.offX * kept) < 0.01 ? 0 : inst.offX * kept
    inst.offZ = Math.abs(inst.offZ * kept) < 0.01 ? 0 : inst.offZ * kept
    for (const shoe of inst.shoes) shoe.on = false
    return null
  }
  if (inst.matcher?.index !== worn.index) inst.matcher = createMatcher(worn.index)
  const enters = !inst.matched || teleported, motion = p.footMotion, goal = motion?.goal
  // (Its speed is as the page moves it, eased no more than takes the steps out of it.)
  BOUND.x = p.at[0]; BOUND.z = p.at[2]; BOUND.vx = inst.velX; BOUND.vz = inst.velZ
  BOUND.goalX = goal ? goal[0] : inst.velX; BOUND.goalZ = goal ? goal[1] : inst.velZ
  // Held up by a wall it is going nowhere, whatever it is asked.
  // Slid along it, it walks the way it goes, not the way it is pushed, or its shoes would skate. Hardly moving, it stands.
  BOUND.yaw = p.yaw
  const goalSpeed = Math.hypot(BOUND.goalX, BOUND.goalZ), curSpeed = Math.hypot(inst.velX, inst.velZ)
  if (goalSpeed > 10 && curSpeed > 10 && BOUND.goalX * inst.velX + BOUND.goalZ * inst.velZ < -0.3 * curSpeed * goalSpeed) {
    BOUND.yaw = Math.atan2(BOUND.goalX, -BOUND.goalZ)
  }
  if (limitedByGround(inst.loco)) {
    const slides = heldUp(inst)
    BOUND.goalX = inst.velX; BOUND.goalZ = inst.velZ
    if (slides === 'creeps') BOUND.goalX = BOUND.goalZ = BOUND.vx = BOUND.vz = 0
    else if (slides) BOUND.yaw = Math.atan2(inst.velX, -inst.velZ)
  }
  BOUND.quick = motion?.quick ?? 150
  let from: { pose: Float32Array; yaw: number } | undefined
  if (enters) {
    const yaw = inst.hasFacing ? inst.facing : p.yaw
    // The matcher uses the same uncorrected pose as the toe velocities and blend history.
    if (inst.hasOut && Number.isFinite(inst.landed.y)) forwardKinematics(asset, inst.outT, inst.outR, inst.outS, inst.worldMats)
    readPose(inst, yaw)
    from = { pose: POSE_NOW, yaw }
  }
  const now = inst.matcher.step(dt * (motion?.timeScale ?? 1), BOUND, from), take = worn.index.set.takes[now.take]
  inst.matched = true
  inst.offX = now.offX; inst.offZ = now.offZ
  for (const k of [0, 1] as const) {
    if (!(now.contacts & (k ? 12 : 3))) inst.shoeUp[k] += dt
    else { if (inst.shoeUp[k] > SHOE_UP) inst.treads++; inst.shoeUp[k] = 0 }
  }
  return { clip: worn.first + now.take, rate: now.rate, loop: take.loop, drivenTime: now.time, restartToken: now.cuts }
}

/** What a wall leaves a body that keeps being pushed at it: to walk along it, to creep, or neither yet (it may only be setting off). */
function heldUp(inst: CharacterAnimInstance): 'walks' | 'creeps' | null {
  if ((inst.loco.limitedFor ?? 0) < HELD_UP.after) return null
  return Math.hypot(inst.velX, inst.velZ) < HELD_UP.creeps ? 'creeps' : 'walks'
}
/** Seconds of less than was asked before it is a wall's doing, and the speed (cells a second) that is no walk. */
const HELD_UP = { after: 0.4, creeps: 6 }

/** A shoe up for less than this (seconds) has not been up: a recording gone over to can have it a frame off the ground. */
const SHOE_UP = 0.09

/** The pose as it was last drawn, as the motion set knows its frames. */
function readPose(inst: CharacterAnimInstance, yaw: number): void {
  POSE_NOW.fill(0)
  const rig = limbRigFor(inst.asset), wm = inst.worldMats, c = Math.cos(yaw), s = Math.sin(yaw), { toesGo } = inst
  if (!inst.hasOut) return
  for (const [k, node] of [rig.toeL, rig.toeR].entries()) {
    for (let a = 0; a < 3; a++) POSE_NOW[k * 3 + a] = wm[node * 16 + 12 + a]
    const [x, y, z] = [toesGo[k * 3], toesGo[k * 3 + 1], toesGo[k * 3 + 2]]
    POSE_NOW[6 + k * 3] = c * x + s * z; POSE_NOW[7 + k * 3] = y; POSE_NOW[8 + k * 3] = c * z - s * x
  }
  POSE_NOW[12] = c * inst.velX + s * inst.velZ; POSE_NOW[14] = c * inst.velZ - s * inst.velX
}
/** Where a node is in the world, as drawn. */
function drawnAtNode(inst: CharacterAnimInstance, node: number, anchor: readonly number[], out: Float64Array): void {
  const m = inst.model, o = node * 16 + 12, x = inst.worldMats[o], y = inst.worldMats[o + 1], z = inst.worldMats[o + 2]
  for (let a = 0; a < 3; a++) out[a] = m[a] * x + m[4 + a] * y + m[8 + a] * z + m[12 + a] + anchor[a]
}
function keepToes(inst: CharacterAnimInstance, anchor: readonly number[], dt: number): void {
  const rig = limbRigFor(inst.asset), { toesAt, toesGo } = inst
  for (const [k, node] of [rig.toeL, rig.toeR].entries()) {
    if (node < 0) return
    drawnAtNode(inst, node, anchor, TOE_AT)
    for (let a = 0; a < 3; a++) {
      // (A frame drawn twice at one moment says nothing of how fast the toe goes.)
      if (dt > 1e-4) toesGo[k * 3 + a] = (TOE_AT[a] - toesAt[k * 3 + a]) / dt
      toesAt[k * 3 + a] = TOE_AT[a]
    }
  }
}

const SHOE_CONTACT = [Contact.leftHeel | Contact.leftBall, Contact.rightHeel | Contact.rightBall] as const

function needsShuffle(shoe: HeldShoe, other: HeldShoe, off: number): boolean {
  return shoe.on && !shoe.step && !other.step && Math.hypot(shoe.byX, shoe.byZ) > off
}

function standsStill(inst: CharacterAnimInstance, p: Person): boolean {
  return (p.footMotion?.requested ?? 0) < 1 && Math.hypot(inst.velX, inst.velZ) < 3
}

/** The last drawn leg already includes the step back under a stopped body. When the next take
 * continues that step, blend from the leg before the fit or holdShoes adds its lift and travel twice. Returns which shoe, or -1. */
function resumeShuffle(inst: CharacterAnimInstance, p: Person): number {
  if (!standsStill(inst, p)) return -1
  const rig = limbRigFor(inst.asset), contacts = inst.matcher!.now.contacts
  for (const k of [0, 1] as const) {
    const shoe = inst.shoes[k], leg = k ? rig.legR : rig.legL
    if (!leg || !shoe.on || shoe.quick || !(contacts & SHOE_CONTACT[k])) continue
    if (!shoe.step && !needsShuffle(shoe, inst.shoes[1 - k], SHUFFLES.off)) continue
    let from = k * 12
    for (const node of leg) for (let i = 0; i < 4; i++) inst.inertializer.srcR[node * 4 + i] = inst.beforeShoes[from++]
    return k // As in holdShoes, only one shoe steps at a time.
  }
  return -1
}

/** A toe slower than this is as good as down where the next take has it stand already (world cells a second). */
const TOE_LANDS = 20

/** One take has gone over to another: the blend sets out from the legs as they were drawn, held shoes and all, so what a shoe was
 * held by is not added a second time. One that stood, and that the new take has standing too, stays where it was drawn: that take has the
 * body turn and travel otherwise, and would take it along before it is held again (#2962). One it has in the air already goes with the
 * blend: held for that one frame, the knee snapped straight and back. A shoe about to be picked up because the leg could give no more, or on
 * its way, is still picked up, from where it was drawn: held again instead, it did the same. Wants the toe as it is now in TOE_AT. */
function handOver(inst: CharacterAnimInstance, k: 0 | 1, carries: boolean): void {
  const shoe = inst.shoes[k], { toesAt, toesGo } = inst, o = k * 3
  const catches = carries && shoe.quick
  const stood = carries && (catches || shoe.on && !shoe.step || Math.hypot(toesGo[o], toesGo[o + 1], toesGo[o + 2]) < TOE_LANDS)
  shoe.on = stood; shoe.step = catches ? 1e-6 : 0; shoe.quick = catches; shoe.up = 0
  shoe.x = toesAt[o]; shoe.z = toesAt[o + 2]
  shoe.byX = shoe.fromX = stood ? shoe.x - TOE_AT[0] : 0; shoe.byZ = shoe.fromZ = stood ? shoe.z - TOE_AT[2] : 0
}

/** Holds each shoe the recording says carries the body where it came down, until it lifts again: whatever the drawn body is
 * let back by, a take played a little quick or slow, or two of them blended, does not show at the ground. `changed`: this frame is the
 * first of another take (`handOver`), but for the shoe `resumed` (`resumeShuffle`). */
function holdShoes(inst: CharacterAnimInstance, p: Person, anchor: readonly number[], contacts: number, dt: number, changed: boolean, resumed: number): void {
  const rig = limbRigFor(inst.asset), wm = inst.worldMats, scale = inst.variety.heightScale, c = Math.cos(inst.facing), s = Math.sin(inst.facing)
  const creeps = heldUp(inst) === 'creeps', by = creeps ? CREEPS : SHUFFLES
  const stands = creeps || standsStill(inst, p)
  let moved = false
  for (const k of [0, 1] as const) {
    const leg = k ? rig.legR : rig.legL, toe = k ? rig.toeR : rig.toeL, shoe = inst.shoes[k]
    if (!leg || toe < 0) continue
    drawnAtNode(inst, toe, anchor, TOE_AT)
    let lift = 0
    const carries = !!(contacts & SHOE_CONTACT[k])
    if (changed && k !== resumed) handOver(inst, k, carries)
    if (carries) {
      let to = k * 12
      for (const node of leg) for (let i = 0; i < 4; i++) inst.beforeShoes[to++] = inst.localR[node * 4 + i]
    }
    if (carries && stands && needsShuffle(shoe, inst.shoes[1 - k], by.off)) { shoe.step = 1e-6; shoe.fromX = shoe.byX; shoe.fromZ = shoe.byZ }
    if (shoe.step && carries && (stands || shoe.quick)) {
      const how = shoe.quick ? CATCHES : by
      shoe.step = Math.min(1, shoe.step + dt / how.seconds)
      const left = 1 - smoothstep01(shoe.step)
      shoe.byX = shoe.fromX * left; shoe.byZ = shoe.fromZ * left
      lift = shoe.up = how.lift * Math.sin(Math.PI * shoe.step)
      shoe.x = TOE_AT[0] + shoe.byX; shoe.z = TOE_AT[2] + shoe.byZ
      if (shoe.step === 1) { shoe.step = 0; shoe.quick = false }
    } else if (carries) {
      shoe.step = 0; shoe.quick = false; shoe.up = 0
      if (!shoe.on) { shoe.on = true; shoe.x = TOE_AT[0] + shoe.byX; shoe.z = TOE_AT[2] + shoe.byZ }
      shoe.byX = shoe.x - TOE_AT[0]; shoe.byZ = shoe.z - TOE_AT[2]
      const far = Math.hypot(shoe.byX, shoe.byZ)
      // (Left further behind than a leg can give, as the body turns off it, it is picked up and put down again: held on to, it was dragged.)
      // At rest keep one foot down until the other lands. The next shuffle can take up the remaining slip.
      if (far > HELD_MOST && !(stands && inst.shoes[1 - k].step)) {
        shoe.step = 1e-6; shoe.quick = true; shoe.fromX = shoe.byX; shoe.fromZ = shoe.byZ
      }
    } else {
      // (A step the take's own lift cuts short goes back to it as the rest does, or the shoe dropped out of it at once.)
      const kept = Math.exp(-dt / LETS_GO)
      shoe.on = false; shoe.step = 0; shoe.quick = false; shoe.byX *= kept; shoe.byZ *= kept
      shoe.up = shoe.up * kept < 0.02 ? 0 : shoe.up * kept; lift = shoe.up
    }
    if (Math.hypot(shoe.byX, shoe.byZ) < 0.02 && !lift) continue
    const f = leg[2] * 16 + 12, h = leg[0] * 16 + 12, x = (c * shoe.byX + s * shoe.byZ) / scale, z = (c * shoe.byZ - s * shoe.byX) / scale
    const toX = wm[f] - wm[h] + x, toZ = wm[f+2] - wm[h+2] + z, reach = reachOf(wm, leg, toX, toZ)
    quatFromMat(wm, leg[2] * 16, FOOT_Q, 0)
    fitLeg(inst, leg, wm[h] + toX * reach, wm[f+1] + lift, wm[h+2] + toZ * reach, 1, FOOT_Q)
    moved = true
  }
  if (moved) forwardKinematics(inst.asset, inst.localT, inst.localR, inst.localS, wm)
}

/** Whether a shoe moved over by so much (model cells) stands on other ground than the body, a kerb. */
const offLevel = (inst: CharacterAnimInstance, p: Person, ankle: number, toe: number, shiftX: number, shiftZ: number): boolean =>
  !!p.footGround && Math.abs(sampleFootGround(inst.worldMats, ankle, toe, p.at[0], p.at[1], p.at[2],
    Math.cos(inst.facing), Math.sin(inst.facing), inst.variety.heightScale, p.footGround, shiftX, shiftZ)) >= LEVEL_GROUND

/** A shoe no longer held goes back to its stride by degrees: the toe lifts within a frame or two, up to 15 cm from there.
 * Before it is 9 cm up it swings as it was recorded. */
function letGo(inst: CharacterAnimInstance, p: Person, dt: number): void {
  const rig = limbRigFor(inst.asset), isLeft = inst.heldToe === rig.toeL, leg = isLeft ? rig.legL : rig.legR
  const kept = Math.exp(-dt / LETS_GO), wm = inst.worldMats
  inst.heldX *= kept; inst.heldZ *= kept
  const f = leg ? leg[2] * 16 + 12 : 0, low = leg ? 1 - smoothstep01((wm[f+1] - (isLeft ? rig.ankleLY : rig.ankleRY)) / 0.9) : 0
  if (!leg || Math.hypot(inst.heldX, inst.heldZ) * low < 0.02) { inst.heldToe = -1; return }
  const h = leg[0] * 16 + 12, toX = wm[f] - wm[h] + inst.heldX * low, toZ = wm[f+2] - wm[h+2] + inst.heldZ * low
  const reach = reachOf(wm, leg, toX, toZ), x = wm[h] + toX * reach, z = wm[h+2] + toZ * reach
  if (offLevel(inst, p, leg[2], inst.heldToe, x - wm[f], z - wm[f+2])) { inst.heldToe = -1; return }
  fitLeg(inst, leg, x, wm[f+1], z, 1)
  forwardKinematics(inst.asset, inst.localT, inst.localR, inst.localS, wm)
}

/** During a bend the outside foot covers more ground than the inside one.
 * Hold the loaded toe in world space, then roll off it as the heel rises.
 * Let the terrain solver own every step with a change of support height. */
function plantStep(inst: CharacterAnimInstance, p: Person, anchor: readonly number[], stopping: boolean, dt: number): void {
  const { asset, model: m, worldMats: wm } = inst
  // Each half-cycle starts at the corresponding foot’s forward reach.
  // On a matched push-off, keep the toe loaded a little past the
  // passing pose. A short stride can start just after the pass.
  const rig = limbRigFor(asset)
  const phase = inst.loco.stridePhase ?? 0
  let left = phase < 0.5
  if (stopping && rig.toeL >= 0 && rig.toeR >= 0) {
    // Once the body has braked, keep the loaded foot at its landing
    // point through the idle. A new step blends out of that exact pose.
    left = inst.turnToe >= 0 ? inst.turnToe === rig.toeL :
      wm[rig.toeL * 16 + 13] - rig.toeLY < wm[rig.toeR * 16 + 13] - rig.toeRY
  }
  const beat = stopping ? 0.25 : left ? phase : phase - 0.5
  const leg = left ? rig.legL : rig.legR
  const toe = left ? rig.toeL : rig.toeR
  if (!leg || toe < 0 || beat < 0.13 || beat >= 0.45) {
    inst.turnToe = -1
    return
  }
  const f = leg[2] * 16 + 12, t = toe * 16 + 12
  const lift = wm[t+1] - (left ? rig.toeLY : rig.toeRY)
  const heel = wm[f+1] - (left ? rig.ankleLY : rig.ankleRY)
  const fade = p.footMotion ? (beat - 0.30) / 0.15 : (beat - 0.26) / 0.19
  const contact = 1 - smoothstep01(Math.max((lift - 0.18) / 0.26, (heel - 0.35) / 0.65, fade))
  if (contact <= 0) {
    inst.turnToe = -1
    return
  }
  const x = anchor[0] + m[12] + m[0] * wm[t] + m[8] * wm[t+2]
  const z = anchor[2] + m[14] + m[2] * wm[t] + m[10] * wm[t+2]
  if (inst.turnToe !== toe) {
    inst.turnToe = toe
    inst.turnX = x
    inst.turnZ = z
    return
  }
  const dx = inst.turnX - x, dz = inst.turnZ - z
  const inv = 1 / (m[0] * m[0] + m[2] * m[2])
  const weight = p.footMotion ? contact : contact * smoothstep01(Math.abs(inst.lookAhead) / 0.09)
  // Cap horizontal travel at 15 cm, and at what the leg reaches.
  const h = leg[0] * 16 + 12, ax = wm[f]-wm[h], az = wm[f+2]-wm[h+2]
  const gain = Math.min(1, 1.5 / Math.max(1e-5, Math.sqrt((dx*dx + dz*dz)*inv)))
  const targetX = ax + (m[0]*dx + m[2]*dz)*inv*gain
  const targetZ = az + (m[8]*dx + m[10]*dz)*inv*gain
  const reach = reachOf(wm, leg, targetX, targetZ)
  let shiftX = (targetX*reach - ax) * weight, shiftZ = (targetZ*reach - az) * weight
  if (!p.footMotion) {
    const kept = inst.heldToe === toe ? Math.exp(-dt / LETS_GO) : 0
    if (Math.hypot(shiftX, shiftZ) < Math.hypot(inst.heldX, inst.heldZ) * kept) {
      const still = reachOf(wm, leg, ax + inst.heldX * kept, az + inst.heldZ * kept)
      shiftX = (ax + inst.heldX * kept) * still - ax; shiftZ = (az + inst.heldZ * kept) * still - az
    }
  }
  // A turn can sweep the sole sideways onto a curb missed by the unmodified step.
  if (offLevel(inst, p, leg[2], toe, shiftX, shiftZ)) {
    inst.turnToe = -1
    return
  }
  if (!p.footMotion) { inst.heldToe = toe; inst.heldX = shiftX; inst.heldZ = shiftZ }
  fitLeg(inst, leg, wm[f] + shiftX, wm[f+1], wm[f+2] + shiftZ, 1)
  forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
}

/** The longest a turn holds shoes to the road (seconds), and how high one is picked up from it, less as the
 * recording itself takes it over the road (model cells). */
const PIVOT_SECONDS = 0.45, PIVOT_LIFT = 0.7
/** The least and the most seconds a shoe takes to step round, and how fast it goes to where the recording has it, in
 * between (model cells a second). */
const PIVOT_LEAVE = 0.07, PIVOT_LEAVE_MOST = 0.2, PIVOT_STEPS = 75
/** The most the hips sink to reach a standing shoe, and how fast (model cells, and those a second). */
const PIVOT_DROP = 0.3, PIVOT_SINK = 20
/** The least a shoe keeps to its own side of the hips, how far round the other ankle one that steps goes (model cells), and
 * how far ahead the first is looked (seconds). */
const PIVOT_SIDE = 0.45, PIVOT_ROUND = 0.7, PIVOT_LEAD = 0.04
/** The nearest one ankle comes to passing the other across the hips (model cells). */
const PIVOT_APART = 0.1
/** The fastest a shoe skids to its own side (model cells a second). */
const PIVOT_SKIDS = 100
/** How near the road the recorded shoe comes down on it, and how far over it that shoe has left (model cells). */
const PIVOT_LANDS = 0.35, PIVOT_FLIES = 0.6
/** How far out of the leg's reach a run leaves the shoe that it pushes off (model cells). */
const PIVOT_PUSHES = 0.3
/** How much of its step round a shoe has made when the other need not wait for it any more (0..1). */
const PIVOT_NEARLY = 0.65
/** How far the heel comes up for the shoe to turn on its ball (radians), and how soon (seconds): one that has just struck
 * the road sweeps over it until then. */
const PIVOT_HEEL = 0.16, PIVOT_TIPS = 0.035
/** Both shoes of a sharp turn stand where they come down and turn there on the ball of the foot. The body turns about its
 * own middle, so it soon has one of them on the wrong side or out of reach: that one is picked up and stepped round while
 * the other carries. With nothing else to stand on it skids instead, so the legs never cross. Once the body is round, a
 * shoe leaves with its own recorded step. A moment drawn twice (`dt` 0) is one picture: a skid counts from the next. */
function turnStep(inst: CharacterAnimInstance, p: Person, anchor: readonly number[], dt: number): void {
  const { asset, model: m, worldMats: wm, turnShoes } = inst
  const rig = limbRigFor(asset)
  if (!rig.legL || !rig.legR) return
  if (dt > 0) inst.pivotStep = dt
  roadUnder(inst, p)
  const inv = 1 / (m[0] * m[0] + m[2] * m[2]), over = inst.pivotAge > PIVOT_SECONDS
  const left = leftToTurn(inst, p.yaw), most = MAX_FREE_TURN * PIVOT_LEAD, next = Math.max(-most, Math.min(most, left))
  const c = Math.cos(next), s = Math.sin(next), round = Math.abs(left) < 0.6
  const legs = [rig.legL, rig.legR].map((leg, k) => {
    const shoe = turnShoes[k], toe = k ? rig.toeR : rig.toeL, own = k ? 1 : -1
    const t = toe * 16 + 12, [h, knee, f] = leg.map((bone) => bone * 16 + 12)
    if (dt > 0 && (shoe.skidX || shoe.skidZ)) {
      shoe.x += shoe.skidX
      shoe.z += shoe.skidZ
      // Up to a kerb, it steps off.
      if (shoe.leaving <= 0 && !roomToTurn(inst, p, p.at[1], shoe.x, shoe.z)) shoe.leaving = 1e-6
    }
    shoe.skidX = shoe.skidZ = 0
    const place = (): [number, number] => {
      const wx = shoe.x - anchor[0] - m[12], wz = shoe.z - anchor[2] - m[14]
      return [(m[0]*wx + m[2]*wz) * inv, (m[8]*wx + m[10]*wz) * inv]
    }
    let [x, z] = place()
    if (shoe.leaving > 0) {
      // Eased in and out, it is half as fast again in the middle.
      const takes = 1.5 * Math.hypot(x - wm[t], z - wm[t+2]) / PIVOT_STEPS
      shoe.leaving += dt / Math.max(PIVOT_LEAVE, Math.min(PIVOT_LEAVE_MOST, takes))
      if (shoe.leaving >= 1) {
        shoe.x = NaN
        shoe.leaving = 0
      }
    }
    const height = wm[t+1] - (k ? rig.toeRY : rig.toeLY)
    const atX = anchor[0] + m[12] + m[0]*wm[t] + m[8]*wm[t+2], atZ = anchor[2] + m[14] + m[2]*wm[t] + m[10]*wm[t+2]
    const lift = height - groundOver(inst, p, p.at[1], atX, atZ)
    if (dt > 0) {
      shoe.swings = wm[t+2] < shoe.along - 0.01
      shoe.along = wm[t+2]
    }
    const { swings } = shoe
    const heelX = anchor[0] + m[12] + m[0]*wm[f] + m[8]*wm[f+2], heelZ = anchor[2] + m[14] + m[2]*wm[f] + m[10]*wm[f+2]
    const strikes = !round && wm[t+2] < 0 && wm[f+1] - (k ? rig.ankleRY : rig.ankleLY) - groundOver(inst, p, p.at[1], heelX, heelZ) < PIVOT_STRIKES
    if (Number.isNaN(shoe.x) && !over && !swings && (lift < PIVOT_LANDS || strikes) && roomToTurn(inst, p, p.at[1], atX, atZ)) {
      shoe.x = atX
      shoe.z = atZ;
      [x, z] = place()
    }
    const stands = !Number.isNaN(shoe.x), ankle = [wm[f], wm[f+1], wm[f+2]]
    const rise = stands ? groundOver(inst, p, p.at[1], shoe.x, shoe.z) - height : 0
    const long = 0.985 * (Math.hypot(wm[h]-wm[knee], wm[h+1]-wm[knee+1], wm[h+2]-wm[knee+2]) + Math.hypot(wm[knee]-wm[f], wm[knee+1]-wm[f+1], wm[knee+2]-wm[f+2]))
    // How far the hips must sink for the leg to reach with its ankle moved by so much.
    const sink = (dx: number, dy: number, dz: number): number => wm[h+1] - wm[f+1] - dy -
      Math.sqrt(Math.max(0, long * long - (wm[f] + dx - wm[h])**2 - (wm[f+2] + dz - wm[h+2])**2))
    const beyond = stands ? Math.max(0, sink(x - wm[t], rise, z - wm[t+2]) - PIVOT_DROP) : 0
    const unfit = stands ? Math.max(0, PIVOT_SIDE - own * (c * x + s * z)) + beyond : 0
    const done = stands && (over || round && (swings && inst.pivotAge > 0.12 || z > 0 && lift > PIVOT_FLIES))
    return { shoe, leg, toe, own, t, h, f, ankle, x, z, lift, rise, long, sink, stands, beyond, unfit, done, dx: 0, dy: 0, dz: 0, heel: 0, axisX: 1, axisZ: 0 }
  })
  // One that has done its part still waits for the other to come down from its own step round, or nearly down if it skids.
  legs.forEach(({ shoe, done, unfit }, k) => {
    const other = legs[1 - k].shoe.leaving
    if (done && shoe.leaving <= 0 && (over || other <= 0 || unfit > 0 && other > PIVOT_NEARLY)) shoe.leaving = 1e-6
  })
  // A run pushes off from as far back as the leg goes, with the other one in the air ahead of it.
  if (p.footMotion && p.footMotion.requested > PIVOT_RUNS) legs.forEach(({ shoe, z, beyond, ankle }, k) => {
    const ahead = legs[1 - k]
    if (beyond > PIVOT_PUSHES && shoe.leaving <= 0 && z > 0 && !ahead.stands && ahead.ankle[2] < ankle[2]) shoe.leaving = 1e-6
  })
  const [worse, other] = legs[0].unfit >= legs[1].unfit ? legs : [legs[1], legs[0]]
  if (worse.unfit > 0 && worse.shoe.leaving <= 0 && other.stands && other.shoe.leaving <= 0) worse.shoe.leaving = 1e-6
  let want = 0
  for (const l of legs) {
    if (!l.stands) continue
    const { shoe, t, f } = l, stays = shoe.leaving <= 0
    if (stays && l.own * l.x < PIVOT_SIDE) {
      const most = PIVOT_SKIDS * inst.pivotStep, by = Math.max(-most, Math.min(most, l.own * PIVOT_SIDE - l.x))
      l.x += by
      shoe.skidX += m[0] * by
      shoe.skidZ += m[2] * by
    }
    const weight = 1 - smoothstep01(shoe.leaving)
    // Up on the ball: flat, the heel would sweep a circle round it.
    const ax = wm[f] - wm[t], ay = wm[f+1] - wm[t+1], az = wm[f+2] - wm[t+2], flat = Math.max(1e-5, Math.hypot(ax, az))
    const high = l.own < 0 ? rig.ankleLY - rig.toeLY : rig.ankleRY - rig.toeRY, rest = Math.atan2(high, flat)
    const up = rest + PIVOT_HEEL * Math.min(1, Math.abs(left) / 0.5) - Math.atan2(ay - road[1] * ax - road[2] * az, flat)
    l.heel = Math.max(0, up) * weight * smoothstep01(inst.pivotAge / PIVOT_TIPS)
    l.axisX = -az / flat
    l.axisZ = ax / flat
    const ch = Math.cos(l.heel), sh = Math.sin(l.heel), back = (flat * ch - ay * sh) / flat - 1
    l.dx = (l.x - wm[t]) * weight + ax * back
    // In the air it goes round the leg that stands, unless the recording has it nearer.
    if (!stays) {
      const by = legs[l.own < 0 ? 1 : 0], stood = by.own * Math.max(PIVOT_SIDE, by.own * by.x) + by.ankle[0] - wm[by.t]
      const ankle = by.stands ? Math.min(l.own * wm[f], l.own * stood + PIVOT_ROUND) : -Infinity
      l.dx += l.own * Math.max(0, Math.min(PIVOT_SIDE, l.own * wm[t]) - l.own * (wm[t] + l.dx), ankle - l.own * (wm[f] + l.dx))
    }
    l.dz = (l.z - wm[t+2]) * weight + az * back
    // One that came down on its heel stands on that: the toes follow as it tips.
    const stood = Math.max(0, high + road[1] * ax + road[2] * az - ay * ch - flat * sh)
    l.dy = ay * ch + flat * sh - ay + (l.rise + stood) * weight +
      PIVOT_LIFT * Math.sin(Math.PI * shoe.leaving) * (1 - smoothstep01(l.lift * (1 - weight) / PIVOT_LIFT))
    // The hips come up as the weight comes off a leaving shoe, not at once.
    want = Math.max(want, weight * Math.min(PIVOT_DROP, l.sink(l.dx, l.dy, l.dz)))
  }
  // Neither ankle passes the other across the hips: a shoe the road does not hold, whose recording crosses, goes round.
  const [a, b] = legs, hipX = wm[b.h] - wm[a.h], hipZ = wm[b.h+2] - wm[a.h+2], hips = Math.max(1e-5, Math.hypot(hipX, hipZ))
  const short = PIVOT_APART - ((b.ankle[0] + b.dx - a.ankle[0] - a.dx) * hipX + (b.ankle[2] + b.dz - a.ankle[2] - a.dz) * hipZ) / hips
  if (short > 0) {
    const free = !a.stands || a.shoe.leaving > 0 ? a : b, by = (free === a ? -short : short) / hips
    free.dx += by * hipX
    free.dz += by * hipZ
  }
  inst.pivotDrop += Math.max(-PIVOT_SINK * 0.6 * dt, Math.min(PIVOT_SINK * dt, want - inst.pivotDrop))
  if (inst.pivotDrop > 0.001) {
    translateNodeModel(asset, wm, inst.localT, asset.bones.hips, 0, -inst.pivotDrop, 0)
    forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
  }
  for (const l of legs) {
    if (l.stands && l.shoe.leaving <= 0) {
      // Out of reach even from as low as the hips are going, it skids in under the body with its weight on the road.
      const dx = l.ankle[0] + l.dx - wm[l.h], dz = l.ankle[2] + l.dz - wm[l.h+2]
      const drop = wm[l.h+1] - Math.max(0, want - inst.pivotDrop) - l.ankle[1] - l.dy
      const span = Math.hypot(dx, dz), reach = Math.sqrt(Math.max(0, l.long * l.long - drop * drop))
      if (span > reach) {
        const inX = dx * (reach / span - 1), inZ = dz * (reach / span - 1)
        l.dx += inX
        l.dz += inZ
        l.shoe.skidX += m[0]*inX + m[8]*inZ
        l.shoe.skidZ += m[2]*inX + m[10]*inZ
      }
    }
    fitLeg(inst, l.leg, l.ankle[0] + l.dx, l.ankle[1] + l.dy, l.ankle[2] + l.dz, 1)
  }
  forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
  for (const l of legs) if (l.heel > 0.001) {
    // The shoe tips forward over its ball and the toes stay flat.
    rotateNodeModelAxis(asset, wm, inst.localR, l.leg[2], l.axisX, 0, l.axisZ, l.heel)
    forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
    rotateNodeModelAxis(asset, wm, inst.localR, l.toe, l.axisX, 0, l.axisZ, -l.heel)
    forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
  }
  if (over && legs.every((l) => Number.isNaN(l.shoe.x))) inst.pivotAge = Infinity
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
  // Pack the shoes first so a walking player need only visit those samples.
  const shoes: number[] = [], body: number[] = []
  for (const v of new Set(indices)) {
    if (v < 0) continue
    const i = v * CHR_STATIC_FLOATS
    let j = 4*v
    for (let k = j + 1; k < 4*v + 4; k++) if (skinWeights[k] > skinWeights[j]) j = k
    const name = asset.nodes[jointNodes[skinJoints[j]]].name
    const part = /left(hand|forearm)/i.test(name) ? 1 : /right(hand|forearm)/i.test(name) ? 2
      : /left(foot|toe)/i.test(name) ? 3 : /right(foot|toe)/i.test(name) ? 4 : 0
    const samples = part >= 3 ? shoes : body
    samples.push(part, xyz[i], xyz[i+1], xyz[i+2])
    // Match skinMatrix's normalization and identity fallback. A negative
    // matrix offset marks an unweighted vertex that stays at bind height.
    const k = 4*v
    const sum = skinWeights[k] + skinWeights[k+1] + skinWeights[k+2] + skinWeights[k+3]
    if (sum / 65535 < 0.0001) samples.push(-1, 0, 0, 0, 0, 0, 0, 0)
    else for (let n = k; n < k + 4; n++) samples.push(skinJoints[n]*16, skinWeights[n] / sum)
  }
  const result = Float32Array.from(shoes.concat(body))
  supportSkin.set(asset.nodes, result)
  return result
}

function writeJointPalette(inst: CharacterAnimInstance): void {
  const { jointNodes, inverseBindMatrices } = inst.asset
  for (let j = 0; j < jointNodes.length; j++) {
    mulMat4Into(inst.worldMats, jointNodes[j] * 16, inverseBindMatrices, j * 16, inst.currJoints, j * 16)
  }
}

// Lowest skinned points on the body, two hands and two shoes. This is
// the same small set of extremal vertices even after CPU mesh disposal.
const low = new Float64Array(5)
/** `gx`, `gz`: how the floor climbs along the model's own x and z, where it is not the model's own level. */
function sampleSkinFloor(inst: CharacterAnimInstance, feetOnly: boolean, gx = 0, gz = 0): void {
  const { asset, currJoints: m } = inst
  const samples = cacheSupportSkin(asset)
  writeJointPalette(inst)
  low.fill(Infinity)
  for (let i = 0; i < samples.length; i += 12) {
    const part = samples[i]
    if (feetOnly && part < 3) break
    const fixed = samples[i+4] < 0
    let h = fixed ? samples[i+2] - gx*samples[i+1] - gz*samples[i+3] : 0
    if (!fixed) for (let k = i+4; k < i+12; k += 2) {
      const j = samples[k]
      h += samples[k+1] * (m[j+1]*samples[i+1] + m[j+5]*samples[i+2] + m[j+9]*samples[i+3] + m[j+13])
      if (gx || gz) h -= samples[k+1] * (
        gx * (m[j]*samples[i+1] + m[j+4]*samples[i+2] + m[j+8]*samples[i+3] + m[j+12]) +
        gz * (m[j+2]*samples[i+1] + m[j+6]*samples[i+2] + m[j+10]*samples[i+3] + m[j+14]))
    }
    if (h < low[part]) low[part] = h
  }
}

/** Where the knees of someone lying are kept over the floor (model cells). */
const KNEE_OFF_FLOOR = 0.8

/** How fast somebody getting up is let down onto what carries them next (model cells a second). */
const LET_DOWN = 14

/** How the ground somebody gets up off climbs along their own x and z: they lie along it and stand up out of it. */
const climbs = new Float64Array(2)
function climbOf(inst: CharacterAnimInstance, lie: readonly [number, number, number, number] | undefined): void {
  climbs.fill(0)
  if (!lie) return
  const [x, y, z, w] = lie, m = inst.model
  const nx = 2 * (x * y - w * z), ny = 1 - 2 * (x * x + z * z), nz = 2 * (y * z + w * x)
  const up = nx * m[4] + ny * m[5] + nz * m[6]
  climbs[0] = -(nx * m[0] + ny * m[1] + nz * m[2]) / up
  climbs[1] = -(nx * m[8] + ny * m[9] + nz * m[10]) / up
}

/** The feet on the ground as it climbs under them: each is set as far over it as the take has it over the level and turned
 * with it, the hips lowered to the lower of the two. */
function feetOnClimb(inst: CharacterAnimInstance): void {
  const { asset, worldMats: w, localT, localR, localS } = inst, rig = limbRigFor(asset), [gx, gz] = climbs
  if (!rig.legL || !rig.legR || Math.abs(gx) + Math.abs(gz) < 1e-4) return
  const at = [rig.legL, rig.legR].map((leg) => {
    const c = leg[2] * 16
    return [w[c + 12], w[c + 13] + gx * w[c + 12] + gz * w[c + 14], w[c + 14], gx * w[c + 12] + gz * w[c + 14]]
  })
  translateNodeModel(asset, w, localT, rig.hips, 0, Math.min(0, at[0][3], at[1][3]), 0)
  forwardKinematics(asset, localT, localR, localS, w)
  for (const [k, leg] of [rig.legL, rig.legR].entries()) {
    const a = leg[0] * 16, b = leg[1] * 16
    solveTwoBone(asset, w, localR, leg, at[k][0], at[k][1], at[k][2], w[b + 12] - w[a + 12], w[b + 13] - w[a + 13], w[b + 14] - w[a + 14], 1)
  }
  forwardKinematics(asset, localT, localR, localS, w)
  const steep = Math.hypot(gx, gz)
  for (const leg of [rig.legL, rig.legR]) rotateNodeModelAxis(asset, w, localR, leg[2], -gz / steep, 0, gx / steep, Math.atan(steep))
  forwardKinematics(asset, localT, localR, localS, w)
}

/** Legs on their way out of a ragdoll's lie go over the ground: turned the short way, they swung up to half a metre under it. */
function legsOverFloor(inst: CharacterAnimInstance, weight: number): void {
  const { asset, worldMats: w, localT, localR, localS } = inst, rig = limbRigFor(asset)
  if (!rig.legL || !rig.legR || weight <= 0) return
  sampleSkinFloor(inst, false)
  for (let k = 0; k < 2; k++) {
    const leg = k === 0 ? rig.legL : rig.legR, a = leg[0] * 16, b = leg[1] * 16, c = leg[2] * 16
    const up = Math.max(0, 0.04 - low[3 + k]), knee = Math.max(0, KNEE_OFF_FLOOR - w[b + 13])
    if (up + knee < 1e-3) continue
    solveTwoBone(asset, w, localR, leg, w[c + 12], w[c + 13] + up, w[c + 14],
      w[b + 12] - w[a + 12], w[b + 13] - w[a + 13] + 2 * (up + knee), w[b + 14] - w[a + 14], weight)
  }
  forwardKinematics(asset, localT, localR, localS, w)
}

/** A roll goes over the ground, not through it: a recorded neck went 16 cm under, and more as one pose blends into another. */
function overGround(inst: CharacterAnimInstance): void {
  const { asset, worldMats: w, localT, localR, localS } = inst, { hips } = limbRigFor(asset)
  sampleSkinFloor(inst, false)
  const under = Math.min(...low)
  if (hips < 0 || !(under < 0)) return
  translateNodeModel(asset, w, localT, hips, 0, -under, 0)
  forwardKinematics(asset, localT, localR, localS, w)
}

/** Phase is a normalized fraction of the recorded take. Heights are in model cells. `since`: the seconds since a ragdoll
 * let go of the body, whose hands are then brought to the floor, not put there. `lie`: how the ground lies, where not level. */
function groundLanding(inst: CharacterAnimInstance, phase: number, take: RiseTake = RISES.prone, since = Infinity, lie?: readonly [number, number, number, number]): void {
  const { asset, worldMats: w, localT, localR, localS } = inst
  const rig = limbRigFor(asset)
  if (rig.hips < 0 || !rig.armL || !rig.armR) return
  climbOf(inst, lie)
  feetOnClimb(inst)
  // (The ragdoll lies up to 10 cm in the road, and a pack on its back 30: out of it by degrees, not at once.)
  const out = smoothstep01(since / 0.2)
  legsOverFloor(inst, smoothstep01(since / 0.05) * (1 - smoothstep01((since - RAGDOLL_OUT_SECONDS) / 0.15)))
  const brought = smoothstep01(since / RAGDOLL_OUT_SECONDS), [gx, gz] = climbs
  sampleSkinFloor(inst, false, gx, gz)
  low[0] = Math.min(low[0], low[3], low[4])
  if (!Number.isFinite(low[0])) return
  const settle = 1 - smoothstep01((phase - take.lifts) / 0.14)
  const most = since < Infinity ? 1 + 3 * brought : 1
  // (Down sooner than up: who had tumbled onto their neck hung over the road as the legs came round.)
  const want = Math.max(-1.4, Math.min(most, 0.04 - low[0])) * settle
  let dy = want * (want > 0 ? out : smoothstep01(since / 0.1))
  // A leg that is still on its way up through the road holds the body until it is out, and then nothing does: let down at
  // once, the hips fell 9 cm in two frames.
  if (since < Infinity) {
    const was = inst.letDown, past = since - was.since
    if (past >= 0 && past < 0.1) dy = Math.max(dy, was.dy - LET_DOWN * past)
    was.since = since; was.dy = dy
  }
  translateNodeModel(asset, w, localT, rig.hips, 0, dy, 0)
  // The hands take the weight first and lift last. Solve against the
  // previous shoulder positions before moving the whole hierarchy.
  for (let side = 1; side <= 2; side++) {
    if (!Number.isFinite(low[side])) continue
    const arm = side === 1 ? rig.armL : rig.armR
    const a = arm[0]*16, b = arm[1]*16, h = arm[2]*16
    const held = brought * (1 - smoothstep01((phase - take.handsLift) / 0.14))
    const weight = low[side] + dy < 0 ? Math.max(settle, gx || gz ? brought : 0) : held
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
  // Off their back the recorded legs hang 10 cm over the road for half a second as the chest comes up: a sit-up, with
  // nothing under it but the seat.
  const lies = take.feetLie === undefined || !rig.legL || !rig.legR ? 0 : brought * (1 - smoothstep01((phase - take.feetLie) / 0.14))
  if (lies > 0) for (const [k, leg] of [rig.legL!, rig.legR!].entries()) {
    const over = low[3 + k] + dy - 0.04
    if (!(over > 0) || !Number.isFinite(over)) continue
    const a = leg[0]*16, b = leg[1]*16, c = leg[2]*16
    // (The knee stays over the line from hip to ankle: a leg nearly straight may not fold the other way.)
    solveTwoBone(asset, w, localR, leg, w[c+12], w[c+13] - over, w[c+14],
      w[b+12] - w[a+12], w[b+13] - w[a+13] + over, w[b+14] - w[a+14], lies)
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
function leftPalmBasis(asset: CharacterAsset, hand: number): Float32Array<ArrayBuffer> {
  let left = leftPalms.get(asset)
  if (!left) {
    left = detectRightHandBasis(asset.nodes, { ...asset.bones, rightHand: hand }, asset.bounds).basis
    leftPalms.set(asset, left)
  }
  return left
}
const palmTurn = new Float64Array(4)
const palmRot = new Float64Array(4)

/** Keep the palm on the moving contact through the final blended pose. The
 * target is in world cells, the arm solve in unscaled model cells. */
function reachForGrip(inst: CharacterAnimInstance, right: boolean, dx: number, dy: number, dz: number, weight: number, opening = false, elbow?: readonly number[], seated = false): void {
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
  if (!seated && spine !== undefined) {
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
  if (!seated && (drop > 0 || distance > span - 0.05) && rig.hips >= 0 && rig.legL && rig.legR) {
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
  if (!right) basis = leftPalmBasis(asset, arm[2])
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
  const n = elbow ? Math.sqrt(inv) : 0
  solveTwoBone(asset, wm, localR, arm, x - ox, y - oy, z - oz,
    (wm[b] - wm[a]) * blend + (elbow ? (elbow[0] * m[0] + elbow[1] * m[1] + elbow[2] * m[2]) * n : right ? 0.6 : -0.6) * weight,
    (wm[b+1] - wm[a+1]) * blend + (elbow ? (elbow[0] * m[4] + elbow[1] * m[5] + elbow[2] * m[6]) * n : -1) * weight,
    (wm[b+2] - wm[a+2]) * blend + (elbow ? (elbow[0] * m[8] + elbow[1] * m[9] + elbow[2] * m[10]) * n : opening ? 1.4 : 0.4) * weight, weight, palmRot)
  forwardKinematics(asset, localT, localR, localS, wm)
}

/** Which way an arm goes up to a canopy's riser, in the body's own frame (outward, up, back), and how much of its reach it takes: the elbow stays a little bent. */
const RISER = { out: 0.24, up: 0.95, back: -0.2, reach: 0.95 }

/** Under a canopy (#2405) the hands go up to its risers as it fills, each arm as far as it reaches; the rest hangs as the clip has it. */
function hangByHands(inst: CharacterAnimInstance, p: Person, anchor: readonly number[]): void {
  const { asset, model: m, worldMats: wm } = inst, rig = limbRigFor(asset), palm = asset.rightHandPalmOffset
  const held = p.risers ??= new Float64Array(6)
  for (let i = 0; i < 2; i++) {
    const arm = i ? rig.armR : rig.armL
    if (!arm) continue
    const a = arm[0] * 16 + 12, b = arm[1] * 16 + 12, c = arm[2] * 16 + 12
    const span = RISER.reach * (Math.hypot(wm[b] - wm[a], wm[b + 1] - wm[a + 1], wm[b + 2] - wm[a + 2]) + Math.hypot(wm[c] - wm[b], wm[c + 1] - wm[b + 1], wm[c + 2] - wm[b + 2]) + palm)
    const x = wm[a] + (i ? RISER.out : -RISER.out) * span, y = wm[a + 1] + RISER.up * span, z = wm[a + 2] + RISER.back * span
    reachForGrip(inst, i > 0, m[0] * x + m[4] * y + m[8] * z, m[1] * x + m[5] * y + m[9] * z, m[2] * x + m[6] * y + m[10] * z, smoothstep01(p.canopy!), false, undefined, true)
    // The palm as drawn: on the riser, or on its way up there from where the wrist has got to.
    const dx = x - wm[c], dy = y - wm[c + 1], dz = z - wm[c + 2], k = Math.min(1, palm / Math.max(1e-5, Math.hypot(dx, dy, dz)))
    const hx = wm[c] + dx * k, hy = wm[c + 1] + dy * k, hz = wm[c + 2] + dz * k
    for (let e = 0; e < 3; e++) held[i * 3 + e] = m[e] * hx + m[4 + e] * hy + m[8 + e] * hz + m[12 + e] + anchor[e] - p.at[e]
  }
}


/** Where the arms are fitted to what is held. (In the air and coming down too: let go of for a jump, a rifle turned half round in a frame.) */
const HELD_IN: ReadonlySet<string> = new Set(['locomotion', 'airborne', 'landing'])

function armed(p: Person): boolean {
  return Boolean(p.weaponAnim?.tool)
}

// The third-person controller turns a lowered carry with travel. A fixed
// aim point (including the grapple) still allows independent leg steering.
function followsTravel(p: Person): boolean {
  const wa = p.weaponAnim
  return !!(p.own || p.avatar) && !!wa && !wa.ads && !p.move?.aim && weaponAnimFamilyOf(wa.tool) !== 'other'
}

function isAimingFacing(p: Person): boolean {
  const wa = p.weaponAnim
  return Boolean(wa && (wa.ads || (wa.fireAge >= 0 && wa.fireAge < 0.75)))
}

/** Further round than this either way is as short, so the feet choose it (radians). */
const ABOUT = 2.8
/** How much further round the longer way has to carry to be taken (radians). */
const LONGER = 0.2

/** Which way an about-face goes round: the way that a shoe on the ground can carry the body furthest before the legs
 * cross. Running, only one is down, and the body stops a little way past where it is now. */
function wayRound(inst: CharacterAnimInstance, p: Person, shorter: number): number {
  const rig = limbRigFor(inst.asset), wm = inst.worldMats
  if (rig.toeL < 0 || rig.toeR < 0) return shorter
  const up = [wm[rig.toeL * 16 + 13] - rig.toeLY, wm[rig.toeR * 16 + 13] - rig.toeRY], down = up[0] < up[1] ? 0 : 1
  const stops = (p.footMotion?.measured ?? 0) ** 2 / (2 * PIVOT_BRAKE) / inst.variety.heightScale
  let best = 0, way = shorter
  for (const k of up[1 - down] > PIVOT_STANDS ? [down] : [0, 1]) for (const about of [1, -1]) {
    const t = (k ? rig.toeR : rig.toeL) * 16 + 12
    const round = carriesRound(wm[t], wm[t+2] + stops, k ? 1 : -1, about) + (about === shorter ? LONGER : 0)
    if (round > best) {
      best = round
      way = about
    }
  }
  return way
}

/** Settles which way it goes round to `yaw`, once for each about-face. Only a body whose shoes are fitted to the road steps
 * round: anybody else turns the shorter way. */
function chooseWay(inst: CharacterAnimInstance, p: Person, yaw: number): void {
  const shorter = wrapAngle(yaw - inst.facing)
  if (armed(p) && !followsTravel(p) || !p.footMotion || Math.abs(shorter) <= ABOUT) inst.pivotWay = 0
  else if (!inst.pivotWay) inst.pivotWay = wayRound(inst, p, Math.sign(shorter))
}

/** How far the body has still to turn to `yaw`, the way it is going round (radians). */
function leftToTurn(inst: CharacterAnimInstance, yaw: number): number {
  const error = wrapAngle(yaw - inst.facing)
  return Math.abs(error) > ABOUT && error * inst.pivotWay < 0 ? error + inst.pivotWay * 2 * Math.PI : error
}

/** Turns a frame of `handR`'s kind, or only its place, about an upright through `at`. */
function turnFrame(h: Float64Array | Float32Array, out: Float64Array | Float32Array, c: number, s: number, at: readonly number[]): void {
  for (let o = 0; o < 12; o += 3) {
    const ox = o === 9 ? at[0] : 0, oz = o === 9 ? at[2] : 0, x = h[o] - ox, z = h[o + 2] - oz
    out[o] = ox + x * c - z * s; out[o + 1] = h[o + 1]; out[o + 2] = oz + x * s + z * c
  }
}

/**
 * The gun comes down before the shot is old enough for the legs to have the body again, and the mover turns it to where it
 * goes a frame later: a quarter turn from one picture to the next (#3183). The picture alone comes round to that over a few
 * frames, last of all (the next frame writes `model` anew). The rest stays as it is: where the body faces, its pose, and
 * `handR`, which rounds start from. A gun that comes up again is drawn at once where it is. What the eye turns in the
 * meantime is no part of it.
 */
function turnBack(inst: CharacterAnimInstance, p: Person, anchor: readonly [number, number, number], dt: number, still: boolean): void {
  const back = inst.back, raised = Boolean(p.weaponAnim?.ads), look = p.lookYaw
  if (still || raised || look === undefined || p.inCar || p.carEntry || p.ragdollPose || p.frame || p.climbing || p.gettingUp?.on) {
    back.left = 0
    back.lowered = false
  } else if (dt > 0) {
    if (back.lowered && isAimingFacing(p)) back.left = wrapAngle(back.off - wrapAngle(inst.facing - look))
    back.lowered = back.raised
    back.left *= Math.exp(-dt * TURN_RATE)
    if (Math.abs(back.left) < 0.004) back.left = 0
  }
  if (dt > 0 || still) { back.raised = raised; if (look !== undefined) back.off = wrapAngle(inst.facing - look) }
  if (!back.left) return
  const m = inst.model, c = Math.cos(back.left), s = Math.sin(back.left), at = [p.at[0], p.at[1], p.at[2]], x = at[0] - anchor[0], z = at[2] - anchor[2]
  for (let o = 0; o < 16; o += 4) {
    const ox = o === 12 ? x : 0, oz = o === 12 ? z : 0, mx = m[o] - ox, mz = m[o + 2] - oz
    m[o] = ox + mx * c - mz * s; m[o + 2] = oz + mx * s + mz * c
  }
  const hand = p.handDrawn ?? p.handR
  if (hand && hand.length >= 12) { turnFrame(hand, back.hand, c, s, at); p.handDrawn = back.hand }
  if (p.chest && p.chest.length >= 12) turnFrame(p.chest, p.chest, c, s, at)
}

// Keep the model and the held pose on the same clock. Bound the first
// frame of a reversal, then ease the last few degrees into the new heading.
function advanceFacing(inst: CharacterAnimInstance, p: Person, target: number, dt: number, snap: boolean, recorded = NaN): void {
  inst.sinceRise = p.gettingUp?.on ? 0 : inst.sinceRise + dt
  if (!p.gettingUp?.on) inst.letDown.since = Infinity
  if (!inst.hasFacing || snap || p.ragdollPose || p.inCar || p.carEntry || p.struck?.catchAt || p.vaulting || p.climbing) {
    inst.facing = target
    inst.aimLeft = isAimingFacing(p) ? 0 : NaN
    inst.hasFacing = true
    inst.lookAhead = 0
    inst.glanceYaw = 0
    inst.glancePitch = 0
    inst.pivotWay = 0
    return
  }
  if (isAimingFacing(p)) {
    // Told to aim behind itself it comes round in a few frames, not in none (#2590). Once round it is where the aim is,
    // to the frame: only the turn it began with is eased, never what the mouse does after.
    if (Number.isNaN(inst.aimLeft)) inst.aimLeft = wrapAngle(inst.facing - target)
    inst.aimLeft *= Math.exp(-dt * TURN_RATE_AIM)
    if (Math.abs(inst.aimLeft) < 0.004) inst.aimLeft = 0
    inst.facing = wrapAngle(target + inst.aimLeft)
    inst.lookAhead = inst.glanceYaw = inst.glancePitch = inst.pivotWay = 0
    return
  }
  inst.aimLeft = NaN
  const free = !armed(p) || followsTravel(p)
  const rawGlance = p.glance !== undefined && Number.isFinite(p.glance) ? Math.max(-0.85, Math.min(0.85, p.glance)) : 0
  const rawPitch = p.lookPitch !== undefined && Number.isFinite(p.lookPitch) ? Math.max(-0.45, Math.min(0.45, p.lookPitch)) : 0
  const kGlance = 1 - Math.exp(-dt * 14)
  inst.glanceYaw += (rawGlance - inst.glanceYaw) * kGlance
  inst.glancePitch += (rawPitch - inst.glancePitch) * kGlance
  if (!Number.isNaN(recorded)) {
    // The recording turns the body, and looks where it is going by itself.
    inst.facing = recorded
    inst.lookAhead *= Math.exp(-dt * 22)
    inst.pivotWay = 0
    return
  }
  chooseWay(inst, p, target)
  const error = leftToTurn(inst, target)
  const rate = free ? TURN_RATE : TURN_RATE_ARMED
  const delta = error * (1 - Math.exp(-dt * rate))
  const limit = free ? (inst.sinceRise < RISE_TURN_SECONDS ? RISE_TURN : MAX_FREE_TURN) * dt : Math.PI
  inst.facing = wrapAngle(inst.facing + Math.max(-limit, Math.min(limit, delta)))
  const look = free ? Math.max(-0.32, Math.min(0.32, error * 0.7)) : 0
  inst.lookAhead += (look - inst.lookAhead) * (1 - Math.exp(-dt * 22))
}

// Per-rig scale factor (model cells per joint-local translation unit) so inertializer translation speed caps
// apply in consistent model cells/s regardless of whether a rig is authored in metres or centimetres.
const nodeTransScales = new WeakMap<CharacterAsset['nodes'], Float32Array<ArrayBuffer>>()
function nodeTransScaleFor(asset: CharacterAsset): Float32Array<ArrayBuffer> {
  const cached = nodeTransScales.get(asset.nodes)
  if (cached) return cached
  const n = asset.nodes.length
  const t = new Float32Array(n * 3), r = new Float32Array(n * 4), s = new Float32Array(n * 3)
  const wm = new Float32Array(n * 16)
  for (let i = 0; i < n; i++) {
    const nd = asset.nodes[i]
    t[i * 3] = nd.translation[0]; t[i * 3 + 1] = nd.translation[1]; t[i * 3 + 2] = nd.translation[2]
    r[i * 4] = nd.rotation[0]; r[i * 4 + 1] = nd.rotation[1]; r[i * 4 + 2] = nd.rotation[2]; r[i * 4 + 3] = nd.rotation[3]
    s[i * 3] = nd.scale[0]; s[i * 3 + 1] = nd.scale[1]; s[i * 3 + 2] = nd.scale[2]
  }
  forwardKinematics(asset, t, r, s, wm)
  const rootM = asset.rootNorm
  const rootScale = Math.hypot(rootM[0], rootM[1], rootM[2]) || 1
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const parent = asset.nodes[i].parent
    if (parent < 0) {
      out[i] = rootScale
    } else {
      const po = parent * 16
      const ps = Math.hypot(wm[po], wm[po + 1], wm[po + 2])
      out[i] = Number.isFinite(ps) && ps > 1e-4 ? ps : rootScale
    }
  }
  nodeTransScales.set(asset.nodes, out)
  return out
}

/** What it stands on has gone on since it was last drawn (a car's roof): every place in the world that this body keeps, its
 * shoes', its last placement, goes with it, so that what is left between two frames is the body's own doing. */
function goAlong(inst: CharacterAnimInstance, p: Person): boolean {
  const to = p.carried, was = inst.carried
  if (!to || !was) { inst.carried = to ? { ...to } : null; return !!(to?.vx || to?.vz) }
  const turn = to.turn - was.turn, dy = to.y - was.y, c = Math.cos(turn), s = Math.sin(turn)
  // (Stepped onto something that goes, it goes by so much less over it. While that gathers speed it takes the body along.)
  const steps = !was.vx && !was.vz || !to.vx && !to.vz, dvx = steps ? was.vx - to.vx : 0, dvz = steps ? was.vz - to.vz : 0
  inst.velX += dvx; inst.velZ += dvz; inst.trailingX += dvx; inst.trailingZ += dvz
  const moved = !!(turn || dy || to.x !== was.x || to.z !== was.z)
  if (moved) {
    const x = (px: number, pz: number) => c * (px - was.x) - s * (pz - was.z) + to.x, z = (px: number, pz: number) => s * (px - was.x) + c * (pz - was.z) + to.z
    const placed = (m: Float32Array, from: [number, number, number]) => {
      const px = m[12] + from[0], pz = m[14] + from[2]
      m[12] = x(px, pz) - from[0]; m[13] += dy; m[14] = z(px, pz) - from[2]
      if (turn) for (let k = 0; k < 12; k += 4) { const a = m[k], b = m[k + 2]; m[k] = c * a - s * b; m[k + 2] = s * a + c * b }
    }
    placed(inst.outModel, inst.outAnchor); placed(inst.snapModel, inst.snapAnchor)
    const { lastAt, toesAt, toesGo, outGoes, snapGoes } = inst, lx = lastAt[0]
    lastAt[0] = x(lx, lastAt[2]); lastAt[1] += dy; lastAt[2] = z(lx, lastAt[2])
    const tx = inst.turnX; inst.turnX = x(tx, inst.turnZ); inst.turnZ = z(tx, inst.turnZ)
    for (const shoe of [...inst.turnShoes, ...inst.shoes]) { const sx = shoe.x; shoe.x = x(sx, shoe.z); shoe.z = z(sx, shoe.z) }
    for (const k of [0, 3]) { const sx = toesAt[k]; toesAt[k] = x(sx, toesAt[k + 2]); toesAt[k + 1] += dy; toesAt[k + 2] = z(sx, toesAt[k + 2]) }
    inst.lastGroundY += dy
    if (dy && Number.isFinite(inst.landed.y)) {
      inst.landed.y += dy
      inst.landed.ankle[0] += dy
      inst.landed.ankle[1] += dy
    }
    if (turn) {
      const round = (v: Float64Array | [number, number, number], k: number) => { const a = v[k], b = v[k + 2]; v[k] = c * a - s * b; v[k + 2] = s * a + c * b }
      round(toesGo, 0); round(toesGo, 3); round(outGoes, 0); round(snapGoes, 0)
      for (const shoe of inst.shoes) { const a = shoe.byX; shoe.byX = c * a - s * shoe.byZ; shoe.byZ = s * a + c * shoe.byZ }
      const { velX, trailingX, offX, tiltX } = inst
      inst.velX = c * velX - s * inst.velZ; inst.velZ = s * velX + c * inst.velZ
      inst.trailingX = c * trailingX - s * inst.trailingZ; inst.trailingZ = s * trailingX + c * inst.trailingZ
      inst.offX = c * offX - s * inst.offZ; inst.offZ = s * offX + c * inst.offZ
      inst.tiltX = c * tiltX - s * inst.tiltZ; inst.tiltZ = s * tiltX + c * inst.tiltZ
      inst.facing = wrapAngle(inst.facing + turn)
      inst.setOff += turn
    }
    inst.matcher?.carried(turn, { x: lastAt[0], z: lastAt[2], yaw: p.yaw })
  }
  Object.assign(was, to)
  // The mover supplies cumulative carried coordinates even when standing on pavement.
  return moved || !!(to.vx || to.vz)
}

/**
 * Shared per-frame root motion and slope-grade integration used by both `stepCharacterAnim` and `stepCharacterRootOnly`
 * so skipped LOD frames never drop voxel step rises before overwriting `inst.lastAt`.
 */
function advanceRootMotion(inst: CharacterAnimInstance, p: Person, dt: number): boolean {
  const feetAt = p.ragdollPose?.feetPos ?? p.at
  let teleported = !inst.hasLastAt || !inst.hasPrevPose
  inst.loco.heldPosition = !teleported && feetAt[0] === inst.lastAt[0] && feetAt[2] === inst.lastAt[2]
  if (!teleported && dt > 1e-4) {
    const dx = feetAt[0] - inst.lastAt[0], dy = feetAt[1] - inst.lastAt[1], dz = feetAt[2] - inst.lastAt[2]
    const run = Math.hypot(dx, dz)
    if (run > TELEPORT_CELLS || Math.abs(dy) > TELEPORT_CELLS) teleported = true
    else {
      const k = 1 - Math.exp(-dt * 10)
      inst.velX += (dx / dt - inst.velX) * k
      inst.velZ += (dz / dt - inst.velZ) * k
      const curVelY = inst.loco.velY ?? 0
      inst.loco.velY = curVelY + (dy / dt - curVelY) * (1 - Math.exp(-dt * 14))
      const follow = 1 - Math.exp(-dt * 7)
      inst.trailingX += (inst.velX - inst.trailingX) * follow
      inst.trailingZ += (inst.velZ - inst.trailingZ) * follow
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
  if (teleported || p.inCar || p.carEntry || p.ragdollPose) {
    inst.velX = inst.trailingX = 0
    inst.velZ = inst.trailingZ = 0
    inst.loco.velY = 0
    inst.loco.jumpedUp = false
    inst.loco.peakFallSpeed = 0
    inst.loco.fallMeasured = false
    inst.grade = 0
  } else if (p.climbing) {
    // (Its hips are the recording's, up and over: no slope, no jump, and no landing out of it.)
    inst.loco.velY = 0
    inst.loco.jumpedUp = false
    inst.loco.peakFallSpeed = 0
    inst.loco.fallMeasured = false
    inst.grade = 0
  } else if (!p.aloft) {
    inst.loco.velY = 0
    inst.loco.jumpedUp = false
  } else {
    const rawVy = !teleported && dt > 1e-4 ? (feetAt[1] - inst.lastAt[1]) / dt : 0
    if ((inst.loco.velY ?? 0) > 12 || (inst.loco.aloftFor > 0 && rawVy > 18)) {
      inst.loco.jumpedUp = true
    }
    const curFall = Math.max(0, -(inst.loco.velY ?? 0))
    if ((p.canopy ?? 0) > 0 || p.jet !== undefined) {
      inst.loco.peakFallSpeed = curFall
      inst.loco.fallMeasured = true
    } else {
      const prevPeak = inst.loco.peakFallSpeed ?? 0
      inst.loco.peakFallSpeed = Math.max(curFall, dt > 0 ? prevPeak * Math.exp(-dt / 0.15) : prevPeak)
      if (Math.abs(rawVy) > 0.1) inst.loco.fallMeasured = true
    }
  }
  inst.lastAt[0] = feetAt[0]; inst.lastAt[1] = feetAt[1]; inst.lastAt[2] = feetAt[2]
  inst.hasLastAt = true
  const wasAloft = teleported ? 0 : inst.loco.aloftFor
  inst.loco.aloftFor = !teleported && p.aloft ? wasAloft + dt : 0
  if (teleported || p.inCar || p.carEntry || p.ragdollPose?.limbs?.length || p.crouching || (p.down ?? 0) > 0.05) {
    inst.loco.landingRem = 0
    inst.loco.landingDur = 0
    inst.loco.runLandingRem = 0
    inst.loco.peakFallSpeed = 0
    inst.loco.fallMeasured = false
  } else if (p.aloft) {
    inst.loco.landingRem = 0
    inst.loco.runLandingRem = 0
  } else if (wasAloft >= LANDING_MIN_ALOFT) {
    const peakFall = inst.loco.peakFallSpeed ?? 0
    const fallSpeed = inst.loco.fallMeasured ? peakFall : (peakFall > 1 ? peakFall : wasAloft * 45)
    const impact = Math.max(0, Math.min(1, (fallSpeed - 18) / 55))
    inst.loco.landingImpact = impact
    inst.loco.peakFallSpeed = 0
    inst.loco.fallMeasured = false
    const landIdx = inst.asset.clipAliases.land
    if (landIdx !== undefined) {
      const reqPace = p.footMotion ? p.footMotion.requested : (p.pace ?? 0)
      const sprinting = (p.walking ?? 0) > 0.12 && reqPace >= RUN_ENTER_PACE
      if (sprinting) {
        inst.loco.landingRem = 0
        inst.loco.landingDur = 0
        inst.loco.runLandingRem = LANDING_RUN_BEAT
      } else {
        const clipDur = inst.asset.clips[landIdx].duration
        const dur = Math.min(clipDur, Math.max(0.32, Math.min(0.92, 0.32 + impact * 0.58)))
        inst.loco.landingDur = dur
        inst.loco.landingRem = dur
        inst.loco.runLandingRem = 0
      }
    }
  } else {
    inst.loco.peakFallSpeed = 0
    inst.loco.fallMeasured = false
    if ((inst.loco.landingRem ?? 0) > 0) inst.loco.landingRem = Math.max(0, (inst.loco.landingRem ?? 0) - dt)
    if ((inst.loco.runLandingRem ?? 0) > 0) inst.loco.runLandingRem = Math.max(0, (inst.loco.runLandingRem ?? 0) - dt)
  }
  // Track flinch time across LOD tiers so non-looping Startle never freezes on its last frame, and plays its recovery out
  // after the fright: whoever stands there until it ends, unless they are hit or walk on.
  const startle = inst.asset.clipAliases.startle, recovers = inst.loco.state === 'startle' && startle !== undefined &&
    (p.walking ?? 0) <= 0.12 && (inst.loco.startleElapsed ?? 0) < inst.asset.clips[startle].duration
  if (teleported || (p.flinch ?? 0) <= 0.15 && !recovers) {
    inst.loco.startleElapsed = 0
  } else if ((p.flinch ?? 0) > 0.28 || recovers) {
    inst.loco.startleElapsed = (inst.loco.startleElapsed ?? 0) + dt
  }
  // Detect repeat heavy hits even when callers do not pass `struck.seq`.
  if (teleported || !p.struck) {
    inst.loco.prevStruckT = undefined
  } else {
    if (p.struck.seq !== undefined) {
      inst.loco.struckSeq = p.struck.seq
    } else if (inst.loco.prevStruckT !== undefined && p.struck.t + 0.04 < inst.loco.prevStruckT) {
      inst.loco.struckSeq = (inst.loco.struckSeq ?? 0) + 1
    }
    inst.loco.prevStruckT = p.struck.t
  }
  return teleported
}

/** Deterministic, allocation-free idle fidget scheduler: cycles standing characters through real fidget clips after calm pauses. */
function advanceIdleFidget(
  inst: CharacterAnimInstance,
  p: Person,
  dt: number,
  teleported: boolean,
  override?: CharacterClipOverride | null,
): void {
  const loco = inst.loco
  const asset = inst.asset
  const f1 = asset.clipAliases.idleFidget1
  const f2 = asset.clipAliases.idleFidget2
  const calmIdle =
    (f1 !== undefined || f2 !== undefined) &&
    !teleported && !override?.clip && !p.aloft && !p.crouching && !p.inCar && !p.carEntry &&
    !p.ragdollPose?.limbs?.length && !p.vaulting && !p.climbing && !p.gettingUp && !p.struck && (p.down ?? 0) <= 0.05 &&
    !p.move && !p.moveName && !p.weaponAnim?.tool && (p.reading ?? 0) <= 0.05 && (p.filming ?? 0) <= 0.15 &&
    (p.flinch ?? 0) <= 0.28 && (p.walking ?? 0) <= 0.12 && !(p.footMotion && p.footMotion.measured > 1) &&
    (loco.landingRem ?? 0) <= 0
  if (!calmIdle) {
    loco.idleFor = 0
    loco.fidgetClip = -1
    loco.fidgetElapsed = 0
    return
  }
  const active = loco.fidgetClip ?? -1
  if (active >= 0 && active < asset.clips.length) {
    const nextElapsed = (loco.fidgetElapsed ?? 0) + dt
    if (nextElapsed >= asset.clips[active].duration) {
      loco.fidgetClip = -1
      loco.fidgetElapsed = 0
      loco.idleFor = 0
    } else {
      loco.fidgetElapsed = nextElapsed
    }
    return
  }
  const idleFor = (loco.idleFor ?? 0) + dt
  loco.idleFor = idleFor
  const seq = loco.fidgetSeq ?? 0
  const wait = 9.0 + 6.0 * chance(p.seed, 1812 + seq)
  if (idleFor >= wait) {
    const pick = f1 !== undefined && f2 !== undefined
      ? (((Math.abs(p.seed | 0) + seq) & 1) === 0 ? f1 : f2)
      : (f1 ?? f2 ?? -1)
    loco.fidgetClip = pick
    loco.fidgetElapsed = 0
    loco.fidgetSeq = seq + 1
  }
}

/**
 * Advances the active clip clock and shares standing-loop wrap bookkeeping (`cycles` / `cadence` / `activeRate`)
 * between full evaluation and LOD pose-hold frames.
 */
function advanceActiveClipClock(
  inst: CharacterAnimInstance,
  asset: CharacterAsset,
  clipObj: CharacterClip,
  dt: number,
  speedMul: number,
  recomputeStandingRate: boolean,
): void {
  const before = inst.activeTime
  inst.activeTime = wrapTime(inst.activeTime + dt * speedMul, clipObj.duration, inst.activeLoop, inst.activeMaxTime)
  // Round again: a standing loop takes this time round's cadence (#1130).
  if (inst.activeLoop && speedMul > 0 && inst.activeTime < before && inst.variety !== NO_VARIETY && isStandingClip(asset, inst.activeClip)) {
    inst.cycles++
    inst.cadence = cadenceFor(inst.variety.phase, inst.cycles)
    if (recomputeStandingRate) {
      inst.activeRate = inst.basePlanRate * crowdRate(inst, asset, inst.activeClip)
    }
  }
  if (isGaitClip(asset, inst.activeClip)) {
    inst.loco.stridePhase = gaitPhase(asset, inst.activeClip, inst.activeTime)
  }
}

/**
 * Where the character's upper back is and which way it faces, for what hangs from it (`Person.chest`): right, up, back.
 * The rigs all stand along their joints' own axes there (up the spine is +Y, out of the chest +Z), whatever their size.
 */
function updateChestAttachment(inst: CharacterAnimInstance, p: Person, anchor: readonly [number, number, number]): void {
  const out = p.chest, bone = inst.asset.bones.chest
  if (!out || out.length < 12 || bone < 0) return
  const wm = inst.worldMats, m = inst.model, o = bone * 16
  for (let row = 0; row < 3; row++) out[9 + row] = m[row] * wm[o + 12] + m[4 + row] * wm[o + 13] + m[8 + row] * wm[o + 14] + m[12 + row] + anchor[row]
  for (let axis = 0; axis < 3; axis++) {
    const sign = axis === 1 ? 1 : -1, x = wm[o + axis * 4], y = wm[o + axis * 4 + 1], z = wm[o + axis * 4 + 2]
    let long = 0
    for (let row = 0; row < 3; row++) { const v = m[row] * x + m[4 + row] * y + m[8 + row] * z; out[axis * 3 + row] = v; long += v * v }
    long = sign / (Math.sqrt(long) || 1)
    for (let row = 0; row < 3; row++) out[axis * 3 + row] *= long
  }
}

/**
 * Rebuilds `p.handR` world-space attachment from the already-computed `inst.worldMats` and current `inst.model`
 * (zero skeleton resampling), shared by full evaluation and LOD root-only frames so held weapons stay locked to hands.
 */
function updateRightHandAttachment(
  inst: CharacterAnimInstance,
  p: Person,
  anchor: readonly [number, number, number],
  sidearmCarry: boolean,
  gripStep: number,
): void {
  const asset = inst.asset
  if (!p.handR || asset.bones.rightHand < 0) return
  const wm = inst.worldMats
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
    // An open hand's thumb axis rolls the prop across the thigh. Standing and walking, keep it
    // hanging beside the leg; at a run, follow the swinging forearm slightly outward so the barrel
    // never cuts through the wrist, forearm, or torso.
    const inv = 1 / Math.hypot(m[0], m[1], m[2])
    const bRx = m[0] * inv, bRy = m[1] * inv, bRz = m[2] * inv
    const bUx = m[4] * inv, bUy = m[5] * inv, bUz = m[6] * inv
    const bBx = m[8] * inv, bBy = m[9] * inv, bBz = m[10] * inv
    const swing = hu[0] * bBx + hu[1] * bBy + hu[2] * bBz
    const forward = Math.max(0.32, Math.min(0.65, 0.44 + 0.35 * swing))
    const down = Math.sqrt(1 - forward * forward)
    const runW = smoothstep01((Math.hypot(inst.velX, inst.velZ) - 18) / 14)
    if (runW <= 1e-4) {
      h[0] = bRx; h[1] = bRy; h[2] = bRz
      h[3] = down * bUx + forward * bBx; h[4] = down * bUy + forward * bBy; h[5] = down * bUz + forward * bBz
      h[6] = down * bBx - forward * bUx; h[7] = down * bBy - forward * bUy; h[8] = down * bBz - forward * bUz
    } else {
      const wFx = -down * bUx - forward * bBx, wFy = -down * bUy - forward * bBy, wFz = -down * bUz - forward * bBz
      const armR = limbRigFor(asset).armR
      let faX = -bBx, faY = -0.25 * bUy, faZ = -bBz
      if (armR) {
        const eo = armR[1] * 16
        const ex = m[0] * wm[eo + 12] + m[4] * wm[eo + 13] + m[8] * wm[eo + 14] + m[12] + anchor[0]
        const ey = m[1] * wm[eo + 12] + m[5] * wm[eo + 13] + m[9] * wm[eo + 14] + m[13] + anchor[1]
        const ez = m[2] * wm[eo + 12] + m[6] * wm[eo + 13] + m[10] * wm[eo + 14] + m[14] + anchor[2]
        const dx = wx - ex, dy = wy - ey, dz = wz - ez, dl = Math.hypot(dx, dy, dz)
        if (dl > 1e-4) { faX = dx / dl; faY = dy / dl; faZ = dz / dl }
      }
      // Keep the running barrel forward, slightly outward (+right) and only gently pitched down (~15-25 deg)
      // so the grip stays aligned inside the curled palm instead of poking out the back of the hand or stabbing the thigh.
      const faOut = Math.max(0, faX * bRx + faY * bRy + faZ * bRz)
      const faPitch = Math.max(-0.34, Math.min(0.06, faX * bUx + faY * bUy + faZ * bUz))
      const pitch = -0.24 + 0.35 * faPitch
      const out = 0.2 + 0.25 * faOut
      let rFx = -0.92 * bBx + out * bRx + pitch * bUx
      let rFy = -0.92 * bBy + out * bRy + pitch * bUy
      let rFz = -0.92 * bBz + out * bRz + pitch * bUz
      const rFl = Math.hypot(rFx, rFy, rFz) || 1
      rFx /= rFl; rFy /= rFl; rFz /= rFl
      let fX = wFx + (rFx - wFx) * runW, fY = wFy + (rFy - wFy) * runW, fZ = wFz + (rFz - wFz) * runW
      const fL = Math.hypot(fX, fY, fZ) || 1
      fX /= fL; fY /= fL; fZ /= fL
      // Orthonormal right-handed weapon frame: col0=right, col1=-barrelFwd, col2=-sightsUp.
      let rX = fY * bUz - fZ * bUy, rY = fZ * bUx - fX * bUz, rZ = fX * bUy - fY * bUx
      const rL = Math.hypot(rX, rY, rZ)
      if (rL > 1e-4) { rX /= rL; rY /= rL; rZ /= rL }
      else { rX = bRx; rY = bRy; rZ = bRz }
      const uX = -fX, uY = -fY, uZ = -fZ
      h[0] = rX; h[1] = rY; h[2] = rZ
      h[3] = uX; h[4] = uY; h[5] = uZ
      h[6] = rY * uZ - rZ * uY; h[7] = rZ * uX - rX * uZ; h[8] = rX * uY - rY * uX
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
    const runW = smoothstep01((Math.hypot(inst.velX, inst.velZ) - 18) / 14)
    const fwdShift = -0.35 * runW
    const downShift = 0.16 * (1 - runW) - 0.12 * runW
    for (let k = 0; k < 3; k++) h[9 + k] += inst.carryWeight * (downShift * h[6 + k] + fwdShift * h[3 + k] - 0.2 * h[k])
  }
}

// Signed distances into the road, measured before either leg is fitted.
const footPenetration = new Float64Array(2)
const SETTLE_DROP = 0.5, SETTLE_RISE = 4, SETTLE_SINK = 8.5 // model cells, then model cells/s

/** Clear the road with the final skinned sole, including borrowed shoes.
 * On a raised step, only correct downward pull from a transition. */
function fitFootFloor(inst: CharacterAnimInstance, p: Person, maxDrop: number): boolean {
  if (p.footGroundL === undefined && p.footGroundR === undefined && !p.footGround) return false
  const rig = limbRigFor(inst.asset)
  if (!rig.legL || !rig.legR) return false
  const wm = inst.worldMats
  const legs = [rig.legL, rig.legR] as const
  const scale = inst.variety.heightScale || 1
  const py = p.at[1]
  const cosYaw = Math.cos(inst.facing), sinYaw = Math.sin(inst.facing)
  let sampled = false
  const walks = !!p.footMotion && inst.activeState === 'locomotion'
  const along = walks && roadUnder(inst, p)
  let canSettle = along && inst.matched && rig.hips >= 0
  footPenetration.fill(0)
  for (let k = 0; k < 2; k++) {
    const ankle = legs[k][2]
    const explicit = k === 0 ? p.footGroundL : p.footGroundR
    let d = NaN
    if (explicit !== undefined) {
      d = Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, (explicit - py) / scale))
    } else if (p.footGround) {
      // Sample ground directly beneath the actual post-inertialization ankle XZ.
      const ao = ankle * 16
      const ax = wm[ao + 12] * scale, az = wm[ao + 14] * scale
      const wx = p.at[0] + ax * cosYaw - az * sinYaw
      const wz = p.at[2] + ax * sinYaw + az * cosYaw
      const g = p.footGround(wx, wz, py)
      if (g !== null && Number.isFinite(g) && Math.abs(g - py) <= FOOT_GROUND_IGNORE) {
        d = Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, (g - py) / scale))
      }
    }
    // Where the ground at this foot is the road the body stands on, and no kerb or step beside it. A shoe the body turns
    // over has room round it, and stays on its own ground as the body steps up or down from there.
    const climb = road[1] * wm[ankle * 16 + 12] + road[2] * wm[ankle * 16 + 14]
    const turnedOver = inst.pivotAge < Infinity && !Number.isNaN(inst.turnShoes[k].x)
    const level = walks && (turnedOver || (along || Math.abs(road[0]) * scale < ROAD_RELIEF) && Math.abs(d - road[0] - climb) * scale < ROAD_OFF)
    if (!level) canSettle = false
    if (!level && (!inst.inertializer.active || !(d > 0.08))) continue
    const ankleBindY = k === 0 ? rig.ankleLY : rig.ankleRY
    const targetAnkleY = k === 0 ? inst.targetFootAnkleL : inst.targetFootAnkleR
    // Only undo downward pull caused by the inertializer residual below BOTH the raised-step floor
    // and the incoming target pose's own fitted ankle height.
    const floorAnkleY = Math.min(targetAnkleY, ankleBindY + d - 0.08)
    const curAnkleY = wm[ankle * 16 + 13]
    let pen = floorAnkleY - curAnkleY
    if (level) {
      // Even with the ankle and toe clear, the edge of a pitched
      // shoe can cut through the road as the knee bends under load.
      if (!sampled) { sampleSkinFloor(inst, true, road[1], road[2]); sampled = true }
      const toe = k === 0 ? rig.toeL : rig.toeR, t = toe * 16 + 12
      const toeFloor = k === 0 ? rig.toeLY : rig.toeRY
      // Over whatever stands out of the road along the shoe: paint, a rut's edge, an iron cover.
      let over = d - road[0] - climb
      if (toe >= 0) for (const part of [0.5, 1]) {
        const x = wm[ankle * 16 + 12] + part * (wm[t] - wm[ankle * 16 + 12]), z = wm[ankle * 16 + 14] + part * (wm[t+2] - wm[ankle * 16 + 14])
        const out = groundOver(inst, p, py, p.at[0] + scale * (x * cosYaw - z * sinYaw), p.at[2] + scale * (x * sinYaw + z * cosYaw)) - road[0] - road[1] * x - road[2] * z
        if (out * scale < ROAD_OFF) over = Math.max(over, out)
      }
      pen = road[0] + over - low[3+k]
      if (inst.inertializer.active) {
        pen = Math.max(pen, ankleBindY + d - curAnkleY, toe >= 0 ? toeFloor + d - climb + road[1] * wm[t] + road[2] * wm[t+2] - wm[t+1] : 0)
      }
    }
    footPenetration[k] = pen
  }
  // Braking downhill can leave even the planted leg at full reach.
  // Lower the hips only as far as both soles allow on the same road.
  const motion = p.footMotion
  if (canSettle && motion && motion.requested < 1 && motion.measured < 4 && inst.shoes.some(shoe => shoe.on && !shoe.step)) {
    const clearance = -Math.max(footPenetration[0], footPenetration[1]) - 0.025
    if (Number.isFinite(clearance) && clearance > 0) {
      const target = Math.min(SETTLE_DROP, clearance) * smoothstep01((4 - motion.measured) / 3)
      inst.settleDrop = Math.max(inst.settleDrop, Math.min(target, maxDrop))
    }
  }
  // Solve the legs relative to the lowered hips before translating them.
  // A sole that lands during release can bend its knee as the hips rise.
  let lifted = false
  for (let k = 0; k < 2; k++) {
    const pen = footPenetration[k] + inst.settleDrop
    if (pen > 1e-3) {
      const ankle = legs[k][2]
      quatFromMat(wm, ankle * 16, FOOT_Q, 0)
      fitLeg(inst, legs[k], wm[ankle * 16 + 12], wm[ankle * 16 + 13] + pen, wm[ankle * 16 + 14], 1, FOOT_Q)
      lifted = true
    }
  }
  return lifted
}

// Measure both sides of a crown separately and skip pairs across a riser. The recorded pavement
// has 4.63% crossfall. At 4.65% the 1.05-cell margin can add at most 0.49 cm to a ground sample.
const landingPatch = new Float64Array(9)
function levelLanding(ground: NonNullable<Person['footGround']>, [x, y, z]: Person['at']): boolean {
  let across = -Infinity, along = -Infinity
  for (let i = 0; i < landingPatch.length; i++) {
    const h = landingPatch[i] = shoeSurface(ground, x + i % 3 - 1, z + Math.floor(i / 3) - 1, y)
    if (!Number.isFinite(h)) return false
    const dx = i % 3 ? Math.abs(h - landingPatch[i-1]) : Infinity, dz = i >= 3 ? Math.abs(h - landingPatch[i-3]) : Infinity
    if (dx < ROAD_OFF) across = Math.max(across, dx)
    if (dz < ROAD_OFF) along = Math.max(along, dz)
  }
  return Math.hypot(across, along) <= 0.0465
}

/** A heavy landing uses the ground under the drawn shoe, from heel to tip, even across a kerb. World cells. */
function keepLandedSoles(inst: CharacterAnimInstance, p: Person, anchor: ArrayLike<number>, dt: number, ground: Person['footGround']): void {
  const { landed, worldMats: wm, model: m } = inst
  const heavy = p.climbing?.take === 'landHeavy' && p.climbing.t >= (TAKES.landHeavy?.down ?? 0)
  if (heavy && !landed.inTake) {
    landed.y = ground && levelLanding(ground, p.at) ? p.at[1] : NaN
    landed.lift.fill(0)
    landed.ankle.fill(NaN)
    for (const contact of landed.contact) contact.dx = contact.dz = 0
  }
  landed.inTake = heavy
  if (!Number.isFinite(landed.y)) return
  const rig = limbRigFor(inst.asset)
  if (!rig.legL || !rig.legR) return
  landed.since = heavy ? 0 : landed.since + dt
  landed.blending = heavy || landed.blending && inst.inertializer.active
  // A shuffle need never lift either foot clear of a kerb. Ease out when the next move starts, too.
  const moving = p.footMotion ? p.footMotion.requested > 0 :
    (p.walking ?? 0) > 0.12 || (p.pace ?? 0) > 1 || Math.hypot(inst.velX, inst.velZ) > 2
  const stands = ground && !p.aloft && !p.struck && (p.down ?? 0) <= 0.05 &&
    (heavy || !p.climbing && !p.crouching && !p.move && !p.moveName && (!moving || landed.blending))
  const scale = Math.hypot(m[4], m[5], m[6]), y = anchor[1] + m[13]
  const middle = stands ? shoeSurface(ground, p.at[0], p.at[2], landed.y) : NaN
  // The landing can roll a foot a cell sideways. Narrow that margin as the body settles over 0.4 s.
  const roll = landed.blending ? 1 : Math.max(0, 1 - landed.since / 0.4)
  const rim = 0.05 + roll
  const { points, count } = skinShoes(cacheSupportSkin(inst.asset), inst.currJoints, 0, m, anchor)
  let lifted = false
  for (let k = 0; k < 2; k++) {
    if (landed.lift[k] < 0) continue
    const leg = k ? rig.legR : rig.legL, f = leg[2] * 16
    const ax = anchor[0] + m[12] + m[0]*wm[f+12] + m[8]*wm[f+14]
    const az = anchor[2] + m[14] + m[2]*wm[f+12] + m[10]*wm[f+14]
    const contact = landed.contact[k], shoe = inst.shoes[k]
    const settled = !roll && !shoe.step
    if (!settled || !stands) { contact.at = -1; contact.off = false }
    let sole = Infinity, floor = -Infinity, at = -1, px = 0, pz = 0, lower = false
    for (let i = 0; i < count; i += 4) if (points[i] === 3+k) sole = Math.min(sole, points[i+2])
    // Keep the point of contact on the lip through idle sway. A step or a slide releases it.
    let dx = 0, dz = 0
    if (contact.at >= 0) {
      dx = contact.x - points[contact.at+1]; dz = contact.z - points[contact.at+3]
      if (Math.hypot(dx, dz) > 0.15) { contact.at = -1; dx = dz = 0 }
    }
    if (stands && !contact.off && Math.abs(middle - landed.y) <= ROAD_OFF) for (let i = 0; i < count; i += 4) {
      if (points[i] !== 3+k || points[i+2] > sole + 1) continue
      const x = points[i+1] + dx, z = points[i+3] + dz, pad = rim / Math.max(0.3, Math.hypot(x - ax, z - az))
      const sx = x + (x - ax) * pad, sz = z + (z - az) * pad
      let h = shoeSurface(ground, sx, sz, landed.y)
      // Only a real step has a destination. holdShoes winds the planted offset back to zero.
      if (shoe.step && h < middle - ROAD_OFF) h = shoeSurface(ground, sx - shoe.byX, sz - shoe.byZ, landed.y)
      if (h < middle - ROAD_OFF) lower = true
      if (Math.abs(h - middle) <= ROAD_OFF && (at < 0 || points[i+2] < points[at+2])) {
        at = i; px = sx; pz = sz; floor = h
      }
    }
    const need = floor - (contact.at >= 0 && at >= 0 ? points[at+2] : sole)
    if (settled && lower && contact.at < 0) {
      contact.off = at < 0
      contact.at = at; contact.x = px; contact.z = pz
      if (at >= 0) { dx = px - points[at+1]; dz = pz - points[at+3] }
    }
    const ankle = y + m[1]*wm[f+12] + m[5]*wm[f+13] + m[9]*wm[f+14]
    const step = Number.isFinite(landed.ankle[k]) ? ankle - landed.ankle[k] : 0, pace = dt * 8
    landed.ankle[k] = ankle
    // Cancel the ankle's own travel into or away from the ground. Ease any additional correction at 80 cm/s.
    const lift = Math.max(0, landed.lift[k] - Math.max(0, step) - pace,
      Math.min(need, landed.lift[k] + Math.max(0, -step) + pace))
    landed.lift[k] = lift
    // Apply the same speed limit sideways when a point on the lip takes hold or lets go.
    const weight = Math.min(1, lift / 0.5)
    const ux = dx * weight - contact.dx, uz = dz * weight - contact.dz
    const distance = Math.hypot(ux, uz), part = distance > pace ? pace / distance : 1
    contact.dx += ux * part; contact.dz += uz * part
    if (lift < 1e-4 && Math.hypot(contact.dx, contact.dz) < 1e-4) {
      const up = sole - (Number.isFinite(floor) ? floor : landed.y)
      if (!stands || (!landed.blending && up > 0.55)) landed.lift[k] = -1
      continue
    }
    quatFromMat(wm, f, FOOT_Q, 0)
    const x = (m[0]*contact.dx + m[2]*contact.dz) / (scale * scale)
    const z = (m[8]*contact.dx + m[10]*contact.dz) / (scale * scale)
    fitLeg(inst, leg, wm[f+12] + x, wm[f+13] + lift / scale, wm[f+14] + z, 1, FOOT_Q)
    lifted = true
  }
  if (landed.lift[0] < 0 && landed.lift[1] < 0) landed.y = NaN
  if (lifted) {
    // (Only the legs: the arms are drawn where `swingArm` laid them, which is not in `localR`.)
    forwardKinematics(inst.asset, inst.localT, inst.localR, inst.localS, wm, legNodes(inst.asset, rig.legL[0], rig.legR[0]))
    writeJointPalette(inst)
  }
}
const legs = new WeakMap<CharacterAsset, number[]>()
/** The joints of both legs with all that hangs on them, each after the one it hangs on. */
function legNodes(asset: CharacterAsset, left: number, right: number): number[] {
  let all = legs.get(asset)
  if (!all) { all = []; for (const n of asset.evalOrder) if (n === left || n === right || all.includes(asset.nodes[n].parent)) all.push(n); legs.set(asset, all) }
  return all
}

/** Clearance above `cabin.floorY` (world cells) so seated shoes rest on the footwell carpet and stay clear of the underbody tray. */
const CABIN_FLOOR_MARGIN = 0.45
/** Natural pedal/footrest dorsiflexion angle (rad, toes up above ankle). */
const CABIN_FOOT_PITCH = 0.28
/** Maximum ankle dorsiflexion correction (rad) applied to keep toes off the floorpan. */
const CABIN_FOOT_PITCH_MAX = 0.9
/** Maximum forward ankle slide ahead of the hip joint (model cells) so shoes stay behind the firewall and front seatbacks. */
const CABIN_FOOT_MAX_FWD = 6.6

/**
 * Keeps a seated occupant's shoes above the vehicle cabin floorpan so feet rest naturally in the footwell
 * instead of poking through the underbody when viewed from below or overturned.
 */
function fitCabinFeet(inst: CharacterAnimInstance, p: Person): void {
  if (p.carEntry?.steps) return
  const { asset, worldMats: wm, localT, localR, localS } = inst
  computeCarSeatFit(p, asset.bounds, inst.variety.heightScale || 1)
  if (SEAT_FIT.blend <= 0) return
  const weight = SEAT_FIT.blend >= 1 ? 1 : smoothstep01((SEAT_FIT.blend - 0.35) / 0.65)
  if (weight <= 0) return
  const rig = limbRigFor(asset)
  if (!rig.legL && !rig.legR) return
  const floorRel = (p.cabinFloorOffset ?? 0) + CABIN_FLOOR_MARGIN
  const floorModelY = (floorRel - SEAT_FIT.yLift) / Math.max(0.1, SEAT_FIT.scale)

  sampleSkinFloor(inst, true)
  const legs = [rig.legL, rig.legR] as const
  const toes = [rig.toeL, rig.toeR] as const
  if ((low[3] >= floorModelY || !legs[0]) && (low[4] >= floorModelY || !legs[1])) return

  // Dorsiflex any low foot (toes up toward the pedals/footrest), recovering ~1 cell cleanly before lifting the leg.
  let tilted = false
  for (let k = 0; k < 2; k++) {
    const leg = legs[k], toe = toes[k]
    if (!leg || toe < 0 || !(low[3 + k] < floorModelY)) continue
    const ao = leg[2] * 16, to = toe * 16
    const dy = wm[to + 13] - wm[ao + 13], dz = wm[to + 14] - wm[ao + 14]
    const pitch = Math.atan2(dy, Math.max(0.2, -dz))
    if (pitch < CABIN_FOOT_PITCH) {
      const dPitch = Math.min(CABIN_FOOT_PITCH_MAX, CABIN_FOOT_PITCH - pitch) * weight
      rotateNodeModelAxis(asset, wm, localR, leg[2], 1, 0, 0, dPitch)
      tilted = true
    }
  }
  if (tilted) {
    forwardKinematics(asset, localT, localR, localS, wm)
    sampleSkinFloor(inst, true)
  }

  // Lift any remaining floor penetration via 2-bone leg IK, sliding the ankle forward into the footwell
  // along -Z to preserve the clip's knee bend rather than hiking the knee into the steering column.
  let lifted = false
  for (let k = 0; k < 2; k++) {
    const leg = legs[k]
    if (!leg) continue
    const pen = floorModelY - low[3 + k]
    if (!(pen > 1e-3)) continue
    const ho = leg[0] * 16, ao = leg[2] * 16
    const hx = wm[ho + 12], hy = wm[ho + 13], hz = wm[ho + 14]
    const ax = wm[ao + 12], ay = wm[ao + 13], az = wm[ao + 14]
    const d0 = Math.hypot(ax - hx, ay - hy, az - hz)
    const targetY = ay + pen
    const remSq = d0 * d0 - (ax - hx) * (ax - hx) - (targetY - hy) * (targetY - hy)
    const wantZ = remSq > 0 ? hz - Math.sqrt(remSq) : az
    const targetZ = Math.min(az, Math.max(hz - CABIN_FOOT_MAX_FWD, wantZ))
    quatFromMat(wm, ao, FOOT_Q, 0)
    fitLeg(inst, leg, ax, targetY, targetZ, weight, FOOT_Q)
    lifted = true
  }
  if (lifted) forwardKinematics(asset, localT, localR, localS, wm)
}

/**
 * Returns true if the character moved past `TELEPORT_CELLS` since `inst.lastAt`, so LOD scheduling forces a full
 * pose evaluation instead of letting a hold frame swallow the teleport reset.
 */
export function hasPendingTeleport(inst: CharacterAnimInstance, p: Person): boolean {
  if (!inst.hasLastAt) return false
  const feetAt = p.ragdollPose?.feetPos ?? p.at
  const dx = feetAt[0] - inst.lastAt[0], dy = feetAt[1] - inst.lastAt[1], dz = feetAt[2] - inst.lastAt[2]
  return Math.hypot(dx, dz) > TELEPORT_CELLS || Math.abs(dy) > TELEPORT_CELLS
}

/**
 * Checks whether the ground beneath a tier-1 character's planted contacts changed enough since the last full
 * evaluation to require a full skeletal step rather than reusing a held pose.
 */
export function hasGroundChangedForLod(inst: CharacterAnimInstance, p: Person): boolean {
  if (!inst.hasLastFootSamples || p.inCar || p.aloft || p.ragdollPose?.limbs?.length) return false
  if (p.footGroundL === undefined && p.footGroundR === undefined && !p.footGround) return false
  const rig = limbRigFor(inst.asset)
  if (!rig.legL || !rig.legR) return false
  const scale = inst.variety.heightScale || 1
  const py = p.at[1]
  const cosYaw = Math.cos(inst.facing), sinYaw = Math.sin(inst.facing)
  const wm = inst.worldMats
  const dL = p.footGroundL !== undefined
    ? Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, (p.footGroundL - py) / scale))
    : p.footGround ? sampleFootGround(wm, rig.legL[2], rig.toeL, p.at[0], py, p.at[2], cosYaw, sinYaw, scale, p.footGround) : 0
  const dR = p.footGroundR !== undefined
    ? Math.max(-SLOPE_HIP_DROP_MAX, Math.min(SLOPE_HIP_DROP_MAX, (p.footGroundR - py) / scale))
    : p.footGround ? sampleFootGround(wm, rig.legR[2], rig.toeR, p.at[0], py, p.at[2], cosYaw, sinYaw, scale, p.footGround) : 0
  return Math.abs(dL - inst.lastFootSampleL) > 0.12 || Math.abs(dR - inst.lastFootSampleR) > 0.12
}

/**
 * Fast 60 Hz root-only update for distant LOD 1/2 crowd characters on pose-hold frames (#1497):
 * updates world placement (`prevModel`/`model`), slope grade, clip clocks, hand attachment, and TAA velocity
 * without re-sampling bone channels or IK.
 */
export function stepCharacterRootOnly(
  inst: CharacterAnimInstance,
  p: Person,
  anchor: readonly [number, number, number],
  seconds: number,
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

  const targetYaw = p.ragdollPose?.yaw ?? p.yaw
  goAlong(inst, p)
  const teleported = advanceRootMotion(inst, p, dt)
  if (teleported) inst.landed.y = NaN
  advanceIdleFidget(inst, p, dt, teleported, null)

  advanceFacing(inst, p, targetYaw, dt, teleported)

  // Keep clip clocks (base and upper) advancing smoothly with shared standing-loop wrap bookkeeping.
  const activeClipObj = inst.activeClip >= 0 ? asset.clips[inst.activeClip] : undefined
  if (activeClipObj && inst.activeRate !== 0) {
    advanceActiveClipClock(inst, asset, activeClipObj, dt, inst.activeRate, true)
  }
  const upperClipObj = inst.upperClip >= 0 ? asset.clips[inst.upperClip] : undefined
  if (upperClipObj && inst.upperRate !== 0) {
    inst.upperTime = wrapTime(inst.upperTime + dt * inst.upperRate, upperClipObj.duration, inst.upperLoop, inst.upperMaxTime)
  }

  writeCharacterModelMatrix(inst.model, p, anchor, asset.bounds, inst.variety.heightScale, inst.facing)
  keepPlacement(inst, anchor, dt, teleported)
  inst.prevAnchor[0] = anchor[0]; inst.prevAnchor[1] = anchor[1]; inst.prevAnchor[2] = anchor[2]
  inst.wasInCar = Boolean(p.inCar)

  // Rebuild world-space weapon hand attachment from the held worldMats + updated model matrix (zero bone resampling).
  if (!placeHeld(inst, p, anchor)) byStillHand(inst, () => updateRightHandAttachment(inst, p, anchor, inst.lastSidearmCarry, 1))
  placeDrawn(inst, p, anchor)
  updateChestAttachment(inst, p, anchor)
  turnBack(inst, p, anchor, dt, teleported)

  return {
    activeClipName: activeClipObj?.name ?? 'bind',
    activeClipIndex: inst.activeClip,
    activeTime: inst.activeTime,
    blendAlpha: 1,
    upperClipName: upperClipObj?.name ?? null,
    jointCount: Math.max(1, asset.jointNodes.length),
    activeState: inst.activeState,
  }
}

/**
 * Advances skeletal animation (declarative animation graph, quintic inertializer, foot-phase sync,
 * upper-body combat/action layer, and continuous slope/curb IK), updates `prevJoints`/`currJoints`
 * and `prevModel`/`model`, and populates `p.handR` in `weapon-pose.ts` convention.
 */
export function stepCharacterAnim(
  inst: CharacterAnimInstance,
  p: Person,
  anchor: readonly [number, number, number],
  seconds: number,
  override?: CharacterClipOverride | null,
  lodTier: 0 | 1 | 2 = 0,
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
  const targetYaw = p.ragdollPose?.yaw ?? p.yaw
  // Out of a car they turn from the way they were last drawn in it.
  if (inst.framed && !p.frame && inst.hasOut) inst.facing = Math.atan2(-inst.outModel[8], inst.outModel[10])
  inst.framed = !!p.frame
  const onMovingDeck = goAlong(inst, p)
  const teleported = advanceRootMotion(inst, p, dt)

  // Armed, the body faces the aim and may move any way: the legs go the way it moves (backwards past 105 degrees).
  const armed = Boolean(p.weaponAnim?.tool)
  const speedH = Math.hypot(inst.velX, inst.velZ)
  // On a reversal the filtered velocity briefly points behind the new
  // heading. A free turn should still play the forward stride.
  const freeCarry = followsTravel(p)
  const steering = armed && !freeCarry && !p.inCar && !p.ragdollPose?.limbs?.length && (p.walking ?? 0) > 0.12 && speedH > 2 && !override?.clip
  // Crouched, the cycle plays in reverse like any other, but the legs are not turned to the way they go.
  const directional = steering && !p.crouching
  let relMove = 0
  if (steering) {
    const fx = Math.sin(targetYaw), fz = -Math.cos(targetYaw), rx = Math.cos(targetYaw), rz = Math.sin(targetYaw)
    relMove = Math.atan2(inst.velX * rx + inst.velZ * rz, inst.velX * fx + inst.velZ * fz)
    const a = Math.abs(relMove)
    inst.loco.backwards = inst.loco.backwards ? a > BACK_EXIT : a > BACK_ENTER
  } else inst.loco.backwards = false

  // Re-select a landing just once per reversal, even on the same run.
  const error = p.footMotion && !teleported && !override?.clip ? Math.abs(wrapAngle(targetYaw - inst.facing)) : 0
  const pivot = !inst.loco.pivoting && error > BACK_ENTER && isGaitClip(asset, inst.activeClip)
  inst.loco.pivoting = error > (inst.loco.pivoting ? BACK_EXIT : BACK_ENTER)
  const motion = p.footMotion
  // The body starts to turn the moment it is asked to go, some frames before the motor moves it and the stride begins.
  if (!motion || motion.requested < 1 || teleported || override?.clip) inst.setOff = NaN
  else if (Number.isNaN(inst.setOff)) inst.setOff = inst.facing
  const setOff = Number.isNaN(inst.setOff) ? 0 : Math.abs(wrapAngle(targetYaw - inst.setOff))
  inst.loco.limitedFor = motion && !teleported && !override?.clip && !inst.loco.pivoting &&
    motion.requested >= 1 && motion.measured < motion.requested * 0.8
    ? (inst.loco.limitedFor ?? 0) + dt * (motion.timeScale ?? 1) : 0
  advanceIdleFidget(inst, p, dt, teleported, override)
  // Pass `inst.loco` even while a clip override is active so knockdown recovery clears stale history cleanly.
  const plan = carried(inst, p, chooseClipPlanForPerson(asset, p, override, inst.loco), dt, Boolean(override?.clip))
  const wasMatched = inst.matched
  let changedTake = false, resumed = -1
  const matched = matchedPlan(inst, p, plan, override, lodTier, teleported, dt)
  // What is drawn stands where the recording's own steps have it, a little off the page's body: all from here on goes by that.
  const pageAt = p.at
  if (inst.offX || inst.offZ) (p as { at: Person['at'] }).at = [pageAt[0] + inst.offX, pageAt[1], pageAt[2] + inst.offZ]
  const climbs = (plan.state === 'climb') !== (inst.activeState === 'climb')
  inst.activeState = plan.state
  straighten(inst, p, !override?.clip && HELD_IN.has(plan.state))
  const want = matched ?? plan.base
  // A clip held by an override from the first frame starts at its beginning, not at the phase the idle was given.
  if (!inst.hasPrevPose && override?.clip) inst.activeTime = 0
  const snapImmediate = !inst.hasPrevPose || (override?.time !== undefined && Number.isFinite(override.time))
  const tokenChanged = want.restartToken !== undefined && want.restartToken !== inst.activeRestartToken
  const backwardsFlipped = !snapImmediate && !teleported && inst.hasOut && inst.loco.backwards !== inst.prevBackwards && isGaitClip(asset, want.clip)
  inst.prevBackwards = inst.loco.backwards

  const freeMotion = !!motion && !snapImmediate && !teleported && !override?.clip && plan.state === 'locomotion' &&
    (!plan.upper || !!plan.upper.lowCarry)
  const freeStep = freeMotion && isGaitClip(asset, want.clip)
  inst.pivotAge = freeStep ? inst.pivotAge + dt * (motion.timeScale ?? 1) : Infinity
  if (want.clip !== inst.activeClip || tokenChanged || freeStep && pivot) {
    // Leaving the car sequence on foot must keep the last drawn grip, plants, and seat fit.
    const leftCarMotion = !override?.clip && !p.inCar && !p.carEntry && (isCarEnter(asset, inst.activeClip)
      || inst.activeClip === asset.clipAliases.carOpen || inst.activeClip === asset.clipAliases.carOpenRight || inst.activeClip === asset.clipAliases.carPull)
    // (Out of a car they stand beside it on both feet, facing it: off into a run from there is stepped round as well.)
    const fromStanding = leftCarMotion || climbs || inst.activeClip === asset.clipAliases.idle ||
      inst.activeClip === asset.clipAliases.idleFidget1 ||
      inst.activeClip === asset.clipAliases.idleFidget2
    const match = freeStep && (pivot || fromStanding)
    // Ordinary gait changes keep the feet in step via stride phase.
    const isGaitPair = !match && isGaitClip(asset, inst.activeClip) && isGaitClip(asset, want.clip)
    const stride = !override?.clip && want.drivenTime === undefined && !tokenChanged && isGaitPair
      ? gaitPhase(asset, inst.activeClip, inst.activeTime) : -1
    const lowers = !matched && !climbs && plan.state === 'locomotion' && inst.upperClip >= 0 && inst.upperClip === inst.activeClip && Boolean(plan.upper?.lowCarry)
    const midBlend = (inst.prevClip >= 0 && inst.blendElapsed < inst.blendDuration) || inst.inertializer.active || inst.inertializer.pending
    const decision = resolveTransitionDecision({
      snapImmediate,
      hasOverride: Boolean(override?.clip),
      isGaitPair,
      tokenChanged,
      drivenTarget: want.drivenTime !== undefined,
      midBlend,
      leftCarMotion,
      climbs,
      // (Standing in a weapon's own clip the chest is turned to the aim: it comes back from it as from any clip, not in the
      // two frames that end a walk. Every shot from the hip ended in a snap of 88 degrees.)
      planDuration: lowers ? CLIP_BLEND_SECONDS : matched && !climbs ? wasMatched ? matchBlend(inst) : MATCH_ENTERS : match ? STEP_BLEND : plan.blendDuration,
    })

    if (decision.mode === 'immediate') {
      inst.prevClip = -1
      inst.blendElapsed = inst.blendDuration
      resetPoseInertializer(inst.inertializer)
    } else if (decision.mode === 'inertialize') {
      const stop = freeMotion && want.clip === asset.clipAliases.idle && isGaitClip(asset, inst.activeClip)
      snapshotPose(inst, stop ? 2 * decision.duration : decision.duration, null, decision.blendModel)
      if (matched && wasMatched) { changedTake = !snapImmediate && !teleported; resumed = resumeShuffle(inst, p) }
      // (At a run on both sides of it: what they leave goes on as it went, or the body is dragged back to where it left it.)
      if (climbs && !override?.clip) for (let k = 0; k < 3; k++) inst.snapGoes[k] = inst.outGoes[k]
      if (stop) inst.inertializer.followThrough = asset.upperBodyMask
      inst.prevClip = -1
      inst.blendElapsed = inst.blendDuration
    } else {
      inst.prevClip = inst.activeClip
      inst.prevTime = inst.activeTime
      inst.prevLoop = inst.activeLoop
      inst.prevMaxTime = inst.activeMaxTime
      inst.prevPinHipsXZ = inst.activePinHipsXZ
      inst.prevRate = inst.activeRate
      inst.prevInStep = decision.mode === 'phaseSync' && stride >= 0
      inst.blendElapsed = 0
      inst.blendDuration = decision.duration
    }
    inst.activeClip = want.clip
    // A looping clip that runs free starts at this person's own phase (#1097); gait transitions keep exact foot phase.
    // A one-handed carry borrows the idle arm. Its clock must not
    // choose the whole body's resting pose when the player stops.
    inst.activeTime = want.drivenTime ?? (plan.upper === want && !want.lowCarry && inst.upperClip === want.clip ? inst.upperTime
      : match ? (Math.max(error, fromStanding ? setOff : 0) > STAND_TURN ? matchPivot(inst, p, want.clip, dt * (motion.timeScale ?? 1)) : matchStep(inst, p, want.clip))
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
    if (backwardsFlipped && !override?.clip) {
      snapshotPose(inst, CLIP_BLEND_SECONDS, null, false)
    }
    if (snapImmediate) {
      inst.prevClip = -1
      inst.blendElapsed = inst.blendDuration
      resetPoseInertializer(inst.inertializer)
    }
  }

  inst.basePlanRate = want.rate
  const speedMul = override?.paused ? 0 : (override?.speed ?? want.rate * crowdRate(inst, asset, want.clip))
  const activeClipObj = inst.activeClip >= 0 ? asset.clips[inst.activeClip] : undefined
  if (override?.time !== undefined && Number.isFinite(override.time)) {
    inst.activeTime = activeClipObj ? wrapTime(override.time, activeClipObj.duration, inst.activeLoop, inst.activeMaxTime) : 0
    if (activeClipObj && isGaitClip(asset, inst.activeClip)) inst.loco.stridePhase = gaitPhase(asset, inst.activeClip, inst.activeTime)
  } else if (want.drivenTime !== undefined && !override?.paused) {
    inst.activeTime = activeClipObj ? wrapTime(want.drivenTime, activeClipObj.duration, false, inst.activeMaxTime) : 0
  } else if (activeClipObj) {
    advanceActiveClipClock(inst, asset, activeClipObj, dt, speedMul, false)
  }
  inst.activeRate = override?.paused ? 0 : (override?.speed ?? want.rate * crowdRate(inst, asset, want.clip))

  let blendAlpha = 1
  if (inst.prevClip >= 0 && inst.blendElapsed < inst.blendDuration) {
    inst.blendElapsed += dt
    blendAlpha = Math.min(1, inst.blendElapsed / Math.max(1e-4, inst.blendDuration))
    const prevClipObj = asset.clips[inst.prevClip]
    if (prevClipObj && !override?.paused) {
      // Two gait cycles blending stay locked to the same stride phase; overrides blend out at their own rate.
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
    if (lodTier === 0) fitFreeArms(asset, inst.activeClip, inst.localR)
    if (want.centred) centreHips(asset, inst.localT, inst.localR, inst.localS, inst.worldMats, want.centred)
    if (want.restsAtEnd && !override?.clip) restAtEnd(asset, activeClipObj, inst.activeMaxTime, inst.localT, inst.localR)
    if (!override?.clip && inst.activeClip === asset.clipAliases.drive) {
      if (p.carEntry?.phase === 'climb') restArms(inst, 1 - (p.carEntry.climb?.u ?? 0), inst.localR)
      else if (p.inCar && p.passenger) restArms(inst, 1, inst.localR)
    }
    if (!override?.clip && isCarEnter(asset, inst.activeClip) && p.carEntry) {
      settleIntoSeat(inst, inst.activeClip, inst.activeTime, besideWheel(p.carEntry), inst.localT, inst.localR, inst.localS)
    }
    if (inst.prevClip >= 0 && blendAlpha < 1) {
      const prevClipObj = asset.clips[inst.prevClip]
      if (prevClipObj) {
        const prevYawOff = override?.clip ? 0 : clipAimYawCorrection(asset, inst.prevClip, inst.aimYawCache)
        evalClipTrs(asset, prevClipObj, inst.prevTime, inst.blendT, inst.blendR, inst.blendS, inst.prevPinHipsXZ, prevYawOff)
        if (lodTier === 0) fitFreeArms(asset, inst.prevClip, inst.blendR)
        if (!override?.clip && isCarEnter(asset, inst.prevClip) && (p.inCar || p.carEntry?.phase === 'climb')) {
          settleIntoSeat(inst, inst.prevClip, inst.prevTime, p.carEntry ? besideWheel(p.carEntry) : !!p.passenger, inst.blendT, inst.blendR, inst.blendS)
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
  const lowCarry = Boolean(wantUpper?.lowCarry)
  if (wantUpperIdx !== inst.upperClip || upperTokenChanged || lowCarry !== inst.upperLowCarry) {
    inst.upperPrevLowCarry = inst.upperLowCarry
    inst.upperLowCarry = lowCarry
    const fullInertPending = !snapImmediate && inst.inertializer.pending && inst.inertializer.mask === null
    const upperMidBlend = !snapImmediate && !fullInertPending && inst.upperBlendElapsed < inst.upperBlendDuration
    if (upperMidBlend) snapshotPose(inst, COMBAT_BLEND_SECONDS, asset.upperBodyMask)
    inst.upperPrevClip = upperMidBlend || fullInertPending ? -1 : inst.upperClip
    inst.upperPrevTime = inst.upperTime
    inst.upperPrevMaxTime = inst.upperMaxTime
    inst.upperPrevLoop = inst.upperLoop
    inst.upperClip = wantUpperIdx
    inst.upperTime = wantUpper?.drivenTime ?? 0
    inst.upperLoop = wantUpper?.loop ?? true
    inst.upperMaxTime = wantUpper?.maxTime ?? Infinity
    inst.upperRestartToken = wantUpper?.restartToken ?? 0
    inst.upperBlendElapsed = snapImmediate || upperMidBlend || fullInertPending ? COMBAT_BLEND_SECONDS : 0
    inst.upperBlendDuration = COMBAT_BLEND_SECONDS
  } else if (wantUpper) {
    inst.upperLoop = wantUpper.loop
    inst.upperMaxTime = wantUpper.maxTime ?? Infinity
  }

  const upperClipObj = inst.upperClip >= 0 ? asset.clips[inst.upperClip] : undefined
  if (upperClipObj) {
    if (wantUpper === want) {
      inst.upperTime = inst.activeTime
      inst.upperRate = inst.activeRate
    } else if (wantUpper?.drivenTime !== undefined && !override?.paused) {
      inst.upperTime = wrapTime(wantUpper.drivenTime, upperClipObj.duration, false, inst.upperMaxTime)
      inst.upperRate = 0
    } else if (!override?.paused) {
      const ur = wantUpper?.rate ?? 1
      inst.upperTime = wrapTime(inst.upperTime + dt * ur, upperClipObj.duration, inst.upperLoop, inst.upperMaxTime)
      inst.upperRate = ur
    } else {
      inst.upperRate = 0
    }
  } else {
    inst.upperRate = 0
  }

  // At a walk the arm with the pistol hangs; at a run it swings with the other, which hanging it looked lamed by.
  const hangs = HANGS.walking + (HANGS.running - HANGS.walking) * smoothstep01((Math.hypot(inst.velX, inst.velZ) - 18) / 14)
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
  const spineNode = asset.bones.spine
  // Fully settled into the same stance: the base already sampled this exact pose.
  const stance = wantUpper === want && blendAlpha === 1 && upperAlpha === 1
  const baseFreeArms = lodTier === 0 && isFreeArmClip(asset, inst.activeClip)
  if (!stance && spineNode >= 0 && (upperClipObj || (inst.upperPrevClip >= 0 && upperAlpha < 1))) {
    const smoothU = upperAlpha * upperAlpha * (3 - 2 * upperAlpha)
    if (upperClipObj) {
      const upperYawOff = clipAimYawCorrection(asset, inst.upperClip, inst.aimYawCache)
      evalClipTrs(asset, upperClipObj, inst.upperTime, inst.upperT, inst.upperR, inst.upperS, false, upperYawOff)
      if (!inst.upperLowCarry || baseFreeArms) fitFreeArms(asset, inst.upperClip, inst.upperR)
      composeUpper(asset, inst.upperLowCarry ? hangs : 0, inst.localT, inst.localR, inst.localS, inst.upperT, inst.upperR, inst.upperS)
      if (inst.upperPrevClip >= 0 && upperAlpha < 1) {
        const upPrev = asset.clips[inst.upperPrevClip]
        if (upPrev) {
          const prevUpperYawOff = clipAimYawCorrection(asset, inst.upperPrevClip, inst.aimYawCache)
          evalClipTrs(asset, upPrev, inst.upperPrevTime, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS, false, prevUpperYawOff)
          if (!inst.upperPrevLowCarry || baseFreeArms) fitFreeArms(asset, inst.upperPrevClip, inst.upperPrevR)
          composeUpper(asset, inst.upperPrevLowCarry ? hangs : 0, inst.localT, inst.localR, inst.localS, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS)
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
        if (!inst.upperPrevLowCarry || baseFreeArms) fitFreeArms(asset, inst.upperPrevClip, inst.upperPrevR)
        composeUpper(asset, inst.upperPrevLowCarry ? hangs : 0, inst.localT, inst.localR, inst.localS, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS)
        blendTrsInPlace(nNodes, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS, inst.localT, inst.localR, inst.localS, smoothU, mask)
      }
    }
  }

  const rag = p.ragdollPose
  const rig = rag?.limbs?.length ? ragdollRigFor(asset) : null
  const ragOn = Boolean(rag && rig)
  // Arm ragdoll entry/exit transitions before target-velocity sampling so same-clip ragdoll exits
  // still compute incoming target velocities at the clean pre-IK clip stage.
  if (ragOn !== inst.ragdollOn) {
    if (!snapImmediate) snapshotPose(inst, !ragOn ? RAGDOLL_OUT_SECONDS : inst.wasInCar ? JUMP_OUT_SECONDS : RAGDOLL_IN_SECONDS, null, true)
    // What they leave goes on as it went: the seat of a car at 100 km/h. Left where it was, it had them come out far behind the door.
    if (ragOn && !snapImmediate) { inst.snapGoes[0] = inst.outGoes[0]; inst.snapGoes[1] = inst.outGoes[1]; inst.snapGoes[2] = inst.outGoes[2] }
    inst.ragdollOn = ragOn
  }

  // Sample the incoming target pose one 60 Hz step ahead at the exact same clip-layer stage (before procedural
  // `holdSidearm`/`adjustPose` edits) so C1 inertialization subtracts real target clip velocity without mistaking
  // procedural ground/hip offsets for motion (#1497).
  let hasTargetVel = false
  if (
    !snapImmediate &&
    inst.inertializer.pending &&
    activeClipObj &&
    !ragOn &&
    !override?.paused &&
    inst.prevClip < 0 &&
    upperAlpha === 1 &&
    (want.drivenTime === undefined || want.centred || matched) &&
    inst.activeRate !== 0
  ) {
    const eps = 1 / 60
    const nextBaseT = wrapTime(inst.activeTime + eps * inst.activeRate, activeClipObj.duration, inst.activeLoop, inst.activeMaxTime)
    const activeYawOff = override?.clip ? 0 : clipAimYawCorrection(asset, inst.activeClip, inst.aimYawCache)
    evalClipTrs(asset, activeClipObj, nextBaseT, inst.blendT, inst.blendR, inst.blendS, inst.activePinHipsXZ, activeYawOff)
    if (lodTier === 0) fitFreeArms(asset, inst.activeClip, inst.blendR)
    if (want.centred) centreHips(asset, inst.blendT, inst.blendR, inst.blendS, inst.worldMats, want.centred)
    if (!stance && spineNode >= 0 && upperClipObj) {
      const nextUpperT = inst.upperRate !== 0
        ? wrapTime(inst.upperTime + eps * inst.upperRate, upperClipObj.duration, inst.upperLoop, inst.upperMaxTime)
        : inst.upperTime
      const upperYawOff = clipAimYawCorrection(asset, inst.upperClip, inst.aimYawCache)
      evalClipTrs(asset, upperClipObj, nextUpperT, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS, false, upperYawOff)
      if (!inst.upperLowCarry || baseFreeArms) fitFreeArms(asset, inst.upperClip, inst.upperPrevR)
      composeUpper(asset, inst.upperLowCarry ? hangs : 0, inst.blendT, inst.blendR, inst.blendS, inst.upperPrevT, inst.upperPrevR, inst.upperPrevS)
      for (let i = 0; i < nNodes; i++) {
        if (!mask[i]) continue
        const o3 = i * 3, o4 = i * 4
        inst.blendT[o3] = inst.upperPrevT[o3]; inst.blendT[o3 + 1] = inst.upperPrevT[o3 + 1]; inst.blendT[o3 + 2] = inst.upperPrevT[o3 + 2]
        inst.blendR[o4] = inst.upperPrevR[o4]; inst.blendR[o4 + 1] = inst.upperPrevR[o4 + 1]; inst.blendR[o4 + 2] = inst.upperPrevR[o4 + 2]; inst.blendR[o4 + 3] = inst.upperPrevR[o4 + 3]
        inst.blendS[o3] = inst.upperPrevS[o3]; inst.blendS[o3 + 1] = inst.upperPrevS[o3 + 1]; inst.blendS[o3 + 2] = inst.upperPrevS[o3 + 2]
      }
    }
    hasTargetVel = computePoseVelocity(
      nNodes,
      inst.localT,
      inst.localR,
      inst.localS,
      inst.blendT,
      inst.blendR,
      inst.blendS,
      eps,
      inst.inertializer.targetVelT,
      inst.inertializer.targetVelR,
      inst.inertializer.targetVelS,
      nodeTransScaleFor(asset),
    )
  }

  // The drawn body turns to its facing over a few frames (#1083). The
  // driver's pivot already has a timed turn tied to the planted shoe.
  const wa = p.weaponAnim
  const sidearmCarry = plan.upper?.lowCarry && !wa?.transition && !p.move?.aim
  const targetGrip = sidearmCarry ? 1 : 0
  const remaining = targetGrip - inst.carryWeight
  const gripStep = !remaining || snapImmediate || teleported || !(p.own || p.avatar) || !isPistolAnimTool(wa?.tool)
    ? 1 : Math.min(1, dt / (COMBAT_BLEND_SECONDS * Math.abs(remaining)))
  inst.carryWeight += remaining * gripStep
  if (inst.carryWeight) holdSidearm(inst, inst.carryWeight)
  const aiming = isAimingFacing(p)
  advanceFacing(inst, p, targetYaw, dt, snapImmediate || teleported, matched ? inst.matcher!.now.yaw : NaN)
  inst.lastSidearmCarry = Boolean(sidearmCarry)
  // The legs' turn toward the way they go, relative to the drawn facing.
  let warpWant = 0
  if (directional) {
    warpWant = wrapAngle(targetYaw + relMove - inst.facing)
    if (inst.loco.backwards) warpWant = wrapAngle(warpWant - Math.PI)
  } else if (freeStep && limitedByGround(inst.loco) && speedH > 0.01) {
    // Slide along a wall with the feet following the path that is open.
    // Do not twist after the old velocity when reversing away from it.
    const along = wrapAngle(Math.atan2(inst.velX, -inst.velZ) - inst.facing)
    if (Math.abs(along) < Math.PI / 2) warpWant = along
  }
  warpWant = Math.max(-MAX_LOCO_WARP, Math.min(MAX_LOCO_WARP, warpWant))
  inst.warp = snapImmediate || teleported ? warpWant : inst.warp + (warpWant - inst.warp) * (1 - Math.exp(-dt * 12))
  if (lodTier < 2) adjustPose(inst, p, plan, override, speedH, dt, snapImmediate, teleported)
  else inst.hasLastFootSamples = false

  // Placement, then the ragdoll (which is relative to it), then the quintic inertializer over both (#1497).
  writeCharacterModelMatrix(inst.model, p, anchor, asset.bounds, inst.variety.heightScale, inst.facing)
  if (rag && rig) applyRagdollPose(asset, rig, rag, inst.model, anchor, inst.localT, inst.localR, inst.localS)
  // Set down somewhere else (the hospital, Unstuck), nothing is left to blend from: out of a car's seat they came
  // gliding from where it stands.
  if (snapImmediate || teleported && !ragOn && !p.inCar && !p.frame) {
    resetPoseInertializer(inst.inertializer)
    inst.snapElapsed = inst.snapDuration
    inst.modelBlendElapsed = inst.modelBlendDuration
  } else {
    swingBlends(inst, dt, hasTargetVel && !ragOn ? inst.inertializer.targetVelR : null)
    if (inst.inertializer.pending) {
      if (ragOn) hasTargetVel = false
      commitPoseInertializer(
        inst.inertializer,
        inst.localT,
        inst.localR,
        inst.localS,
        hasTargetVel ? inst.inertializer.targetVelT : null,
        hasTargetVel ? inst.inertializer.targetVelR : null,
        hasTargetVel ? inst.inertializer.targetVelS : null,
        nodeTransScaleFor(asset),
      )
    }
    if (inst.inertializer.active) {
      const u = stepPoseInertializer(inst.inertializer, dt, inst.localT, inst.localR, inst.localS)
      inst.snapElapsed = inst.inertializer.elapsed
      inst.snapDuration = inst.inertializer.duration
      inst.snapMask = inst.inertializer.mask
      blendAlpha = Math.min(blendAlpha, u)
    } else if (inst.snapElapsed < inst.snapDuration) {
      inst.snapElapsed = inst.snapDuration
    }
    if (inst.modelBlendElapsed < inst.modelBlendDuration) {
      inst.modelBlendElapsed += dt
      const mu = Math.min(1, inst.modelBlendElapsed / Math.max(1e-4, inst.modelBlendDuration))
      if (mu < 1) {
        // Aiming, the body stands where it aims now: drop the remembered placement so the blend never turns it back.
        if (aiming) { inst.snapModel.set(inst.model); inst.snapAnchor[0] = anchor[0]; inst.snapAnchor[1] = anchor[1]; inst.snapAnchor[2] = anchor[2] }
        SNAP_MODEL_SCRATCH.set(inst.snapModel)
        for (let k = 0; k < 3; k++) SNAP_MODEL_SCRATCH[12 + k] += inst.snapAnchor[k] + inst.snapGoes[k] * inst.modelBlendElapsed - anchor[k]
        // (What it was falling at ends at the ground it has come down on.)
        if (want.centred === 'along') SNAP_MODEL_SCRATCH[13] = Math.max(SNAP_MODEL_SCRATCH[13], inst.model[13])
        const w = mu * mu * (3 - 2 * mu)
        blendSimilarity(SNAP_MODEL_SCRATCH, inst.model, w, inst.model)
      }
    }
  }
  // Keep the pose snapshot and tracked joint velocities in sync with the actual displayed pose.
  const wm = inst.worldMats
  forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
  const stopping = freeMotion && motion.measured < 4 && inst.activeClip === asset.clipAliases.idle &&
    !!inst.inertializer.followThrough
  const level = Math.abs(inst.grade) < 0.01 && Math.abs(inst.footOffL) + Math.abs(inst.footOffR) < 0.01
  if (matched) {
    inst.turnToe = -1
    inst.pivotAge = Infinity
    inst.pivotDrop = 0
    holdShoes(inst, p, anchor, inst.matcher!.now.contacts, dt, changedTake, resumed)
  } else if (freeStep && (level || p.footGround) && lodTier === 0 && !p.crouching && !p.aloft && !p.frame && !p.struck &&
      (inst.pivotAge < Infinity || inst.pivotDrop > 0.001)) {
    turnStep(inst, p, anchor, dt * (motion.timeScale ?? 1))
  } else if (lodTier === 0 && !snapImmediate && !teleported && inst.activeState === 'locomotion' &&
      (stopping || isGaitClip(asset, inst.activeClip) && (Math.abs(inst.lookAhead) > 0.005 || freeStep && inst.turnToe >= 0)) &&
      !p.crouching && !p.aloft && !p.frame && !p.struck && (!plan.upper || freeCarry && !p.weaponAnim?.transition) &&
      level) {
    inst.pivotDrop = 0
    plantStep(inst, p, anchor, stopping, dt)
  } else {
    inst.turnToe = -1
    inst.pivotAge = Infinity
    inst.pivotDrop = 0
  }
  if (inst.heldToe >= 0 && inst.turnToe !== inst.heldToe) {
    if (!p.footMotion && !snapImmediate && !teleported && lodTier === 0 && inst.activeState === 'locomotion') letGo(inst, p, dt)
    else inst.heldToe = -1
  }
  if (!matched || teleported || snapImmediate) inst.settleDrop = 0
  if (!override?.clip && !ragOn) {
    // A kerb, a missed sample or one frame off the road can interrupt support.
    // Ease out the last correction even then. Only a shared road can add to it.
    const maxDrop = inst.settleDrop + SETTLE_SINK * dt
    inst.settleDrop = Math.max(0, inst.settleDrop - SETTLE_RISE * dt)
    let lifted = false
    if ((inst.inertializer.active || freeStep || matched) && lodTier < 2 && inst.hasLastFootSamples && !p.inCar && !p.aloft && !p.carEntry && !p.struck && (p.down ?? 0) <= 0.05) {
      lifted = fitFootFloor(inst, p, maxDrop)
    }
    if (inst.settleDrop > 0) translateNodeModel(asset, wm, inst.localT, limbRigFor(asset).hips, 0, -inst.settleDrop, 0)
    if (lifted || inst.settleDrop > 0) forwardKinematics(asset, inst.localT, inst.localR, inst.localS, wm)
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
    if (p.gettingUp?.on && want.restsAtEnd) groundLanding(inst, inst.activeTime / asset.clips[inst.activeClip].duration, RISES[p.gettingUp.on], p.gettingUp.t, p.gettingUp.lie)
    const grip = p.carEntry?.grip, climb = p.carEntry?.climb
    if (want.centred === 'along') overGround(inst)
    if (p.inCar || p.carEntry?.phase === 'climb' || p.carEntry?.phase === 'enter') fitCabinFeet(inst, p)
    if (p.climbing) {
      const m = inst.model, { left, right } = p.climbing
      for (const hand of [left, right]) if (hand) reachForGrip(inst, hand === right, hand.at[0] - anchor[0] - m[12], hand.at[1] - anchor[1] - m[13], hand.at[2] - anchor[2] - m[14], hand.weight, false, undefined, true)
    } else if (climb) {
      const m = inst.model
      climbOver(inst, climb)
      for (const right of [true, false]) {
        const hand = right ? climb.right : climb.left
        if (hand) reachForGrip(inst, right, hand.at[0] - anchor[0] - m[12], hand.at[1] - anchor[1] - m[13], hand.at[2] - anchor[2] - m[14], hand.weight, false, undefined, true)
      }
    } else if (grip) {
      const { at, weight } = grip, m = inst.model
      reachForGrip(inst, grip.hand === 'right', at[0] - anchor[0] - m[12], at[1] - anchor[1] - m[13], at[2] - anchor[2] - m[14], weight, p.carEntry?.phase === 'open', grip.elbow)
    } else if (p.carry) {
      // Fit both hands to the same rigid object after blending the reach and walk clips.
      const { left, right, weight } = p.carry, m = inst.model
      const x = anchor[0] + m[12], y = anchor[1] + m[13], z = anchor[2] + m[14]
      const seatedGrip = Boolean(p.inCar)
      reachForGrip(inst, true, right[0] - x, right[1] - y, right[2] - z, weight, false, undefined, seatedGrip)
      reachForGrip(inst, false, left[0] - x, left[1] - y, left[2] - z, weight, false, undefined, seatedGrip)
    }
    if ((p.canopy ?? 0) > 0) hangByHands(inst, p, anchor)
    if (p.carEntry?.steps || p.struck?.steps || p.struck?.catchAt) plantFeet(inst, p, anchor)
  }
  // The `p.handR` frame as the clip has it, in `people.ts`/`weapon-pose.ts`'s convention, by the rig's own `asset.rightHandBasis`
  // (from the finger and thumb bones, `character-format.ts`) and, for a rifle, from one palm to the other. Then the arms are
  // fitted to the weapon.
  updateRightHandAttachment(inst, p, anchor, Boolean(sidearmCarry), gripStep)
  if (lodTier === 0 && !override?.clip && !ragOn && HELD_IN.has(inst.activeState)) holdWeapon(inst, p, anchor, dt, snapImmediate || teleported)
  else dropHold(inst.hold)
  const poseDt = inst.lastFullSeconds >= 0 ? Math.max(0, Math.min(0.4, seconds - inst.lastFullSeconds)) : dt
  swingArm(inst, dt, snapImmediate || teleported, poseDt)
  if (inst.hasOut && !snapImmediate && !teleported && poseDt > 1e-4) {
    recordPoseVelocity(inst.inertializer, inst.outT, inst.outR, inst.outS, inst.localT, inst.localR, inst.localS, poseDt, nodeTransScaleFor(asset))
  } else if (!inst.hasOut || snapImmediate || teleported) {
    inst.inertializer.hasVelocity = false
  }
  inst.lastFullSeconds = seconds
  inst.wasInCar = Boolean(p.inCar)
  inst.outT.set(inst.localT); inst.outR.set(inst.localR); inst.outS.set(inst.localS)
  keepPlacement(inst, anchor, dt, teleported)
  inst.hasOut = true
  if (motionOf(asset)) keepToes(inst, anchor, teleported ? 0 : dt)

  if (asset.jointNodes.length > 0) {
    writeJointPalette(inst)
    // Fit the visible pose last so the lift never feeds back into a clip blend or the next step.
    if (teleported || snapImmediate) {
      inst.landed.y = NaN
      inst.landed.inTake = false
    } else {
      // Stop asking for support on a deck, in a car or out of the walking pose. Fade any lift with the pose.
      const onFoot = !onMovingDeck && !p.inCar && !p.carEntry && !ragOn && !p.frame && !override?.clip && lodTier < 2
      keepLandedSoles(inst, p, anchor, poseDt, onFoot ? p.footGround : undefined)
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

  placeHeld(inst, p, anchor)
  placeDrawn(inst, p, anchor)
  updateChestAttachment(inst, p, anchor)
  ;(p as { at: Person['at'] }).at = pageAt
  turnBack(inst, p, anchor, dt, teleported || snapImmediate || ragOn)

  return {
    activeClipName: activeClipObj?.name ?? 'bind',
    activeClipIndex: inst.activeClip,
    activeTime: inst.activeTime,
    blendAlpha,
    upperClipName: upperClipObj?.name ?? null,
    jointCount: Math.max(1, asset.jointNodes.length),
    activeState: inst.activeState,
  }
}
