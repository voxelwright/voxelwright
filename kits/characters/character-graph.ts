// Declarative character animation state graph, locomotion blend tree, quintic pose inertializer,
// and continuous damped foot-ground IK filter (#1497, serving #1405).
//
// Pure TypeScript (no WebGPU imports) and zero steady-state GC so Node unit tests can exercise every
// state transition, foot-phase sync, inertializer curve, and slope/curb IK filter directly.
//
// Hard rule (v1-vision.md Pillar 4): real skeletal clips only — this module selects, synchronizes,
// blends, and inertializes real recorded clips without synthesizing full-body procedural poses.
import type { CanonicalClipKey, CharacterAsset } from '../../engine/page/character-format.ts'
import { NAMED } from '../../engine/page/moves.ts'
import { RISES } from './character-rise.ts'
import { isPistolAnimTool, weaponAnimFamilyOf, type Person, type PersonWeaponAnim, type WeaponTransitionKind } from '../../engine/page/people.ts'

/** Cross-fade / inertialization duration (seconds) between locomotion and stance clips. */
export const CLIP_BLEND_SECONDS = 0.16
/** How far along to its cruise (0 to 1) a jetpack draws its wearer out straight, and how long that takes them (seconds). */
export const JET_CRUISE_FROM = 0.35, JET_BLEND_SECONDS = 0.4
/** Snappier transition (seconds) for upper-body combat shots, aim, and one-shot actions. */
export const COMBAT_BLEND_SECONDS = 0.08
/** Blend (seconds) from the animated pose into the ragdoll's when a person is hit (#1059). */
export const RAGDOLL_IN_SECONDS = 0.1
/** The same out of a car's seat, a metre and a half from where the ragdoll starts beside the door: they are seen to go out by it (#1405). */
export const JUMP_OUT_SECONDS = 0.2
/** Blend (seconds) from the ragdoll's last pose back into animation once the ragdoll lets go (#1059). */
export const RAGDOLL_OUT_SECONDS = 0.35
/** Seconds off the ground before the jump clip takes the body: running down a stepped slope leaves the feet for a frame or two. */
export const ALOFT_GRACE_SECONDS = 0.14
/** Shorter launch grace (2 frames at 60 Hz) for confirmed upward jumps so 1-frame step flickers stay suppressed while jumps respond crisply. */
export const JUMP_LAUNCH_GRACE = 0.025
/** Minimum continuous airtime (seconds) required to trigger landing absorption on touchdown (covers short hops while ignoring single-frame curb/slope steps). */
export const LANDING_MIN_ALOFT = 0.22
/** Downward vertical velocity (cells/s; 10 cells/s = 1 m/s) at which a non-jump ledge drop enters `Fall Loop` immediately. */
export const FALL_DESCEND_SPEED = -18
/** Downward vertical velocity (cells/s) past a normal flat-ground jump touchdown (~-38 cells/s) where a jumped body enters `Fall Loop`. */
export const FALL_JUMP_SPEED = -48
/** Impact-absorption beat (seconds) layered onto upper body + pelvis dip when landing directly into a run/sprint without skating the legs. */
export const LANDING_RUN_BEAT = 0.22
/** Impulse magnitude (cells/s) above which a non-knockdown impact escalates from directional spine reel (#1131) to the hit-stagger clip. */
export const HEAVY_STRUCK_FORCE = 55
/** Blend duration (seconds) when recovering out of a mid-clip heavy hit stagger back into idle/locomotion. */
const STRUCK_EXIT_BLEND = 0.28
/** Blend (seconds) out of a brace that is cut short by walking on. */
const STARTLE_EXIT_BLEND = 0.35
/** Blend (seconds) out of a rise off the ground, let go with the knees still bent: any shorter and a runner springs upright. */
const RISE_EXIT_BLEND = 0.35

/** Blend (seconds) into and out of a climbing move: there before its hands are on the edge. */
const CLIMB_BLEND_SECONDS = 0.18

/** Reference ground speeds (world cells/s; 10 cells = 1 m) where walk/run/sprint clips play at 1.0x speed. */
export const WALK_REF_PACE = 14.5
export const RUN_REF_PACE = 37.0
export const SPRINT_REF_PACE = 61.0

/**
 * Gait thresholds with hysteresis (world cells/s; 10 cells = 1 m, #1083, #1176): a pace that hovers at a boundary
 * (a run up a hill of steps, a sprint that slows on a grade) keeps the gait it has instead of switching clips every few frames.
 */
export const RUN_ENTER_PACE = 24
const RUN_EXIT_PACE = 20
const SPRINT_ENTER_PACE = 46
const SPRINT_EXIT_PACE = 42

/** Gameplay end-clamp fractions for non-looping Mixamo clips that loop back to their start pose at the very end. */
const VAULT_END_FRAC = 0.68
const GETUP_END_FRAC = 0.79

/** Maximum velocity (cells/s, rad/s, scale/s) accepted by the inertializer to stay immune to dt spikes & teleports. */
const MAX_INERTIAL_TRANS_VEL = 40
const MAX_INERTIAL_ANG_VEL = 16
const MAX_INERTIAL_SCALE_VEL = 4
/** Maximum anti-penetration slack (model cells) when solid ground rises beneath a planted shoe. */
const CURB_PENETRATION_SLACK = 0.08

export type { CharacterClipOverride } from '../../engine/page/character-renderer.ts'
import { TAKES, takeClip, takeTime } from './climb-clips.ts'
import type { CharacterClipOverride } from '../../engine/page/character-renderer.ts'

export interface ClipChoice {
  readonly clip: number
  /** Blend only the carrying arm over locomotion, leaving the free arm and spine in stride. */
  readonly lowCarry?: boolean
  readonly loop: boolean
  readonly rate: number
  /** Optional clip end time clamp (seconds) to avoid Mixamo loop-back seams on one-shot actions. */
  readonly maxTime?: number
  /** Pin hips horizontal XZ translation to frame 0 so physics capsule owns horizontal movement (e.g. Vault). */
  readonly pinHipsXZ?: boolean
  /** Drawn about its hips, which are kept where a standing body's are: the page moves the body the way the clip's own hips go (#2498). `along`: only over the ground, their height is the clip's. */
  readonly centred?: boolean | 'along'
  /** The whole take turned and moved so that it ends (at `maxTime`) where idle stands: one that travels hands over in place. */
  readonly restsAtEnd?: boolean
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

/** Explicit discriminated union of all declarative animation graph states. */
export type AnimStateId =
  | 'bind'
  | 'override'
  | 'ragdoll'
  | 'inCar'
  | 'struckProne'
  | 'struckCatch'
  | 'struck'
  | 'carEntry'
  | 'climb'
  | 'vault'
  | 'getUp'
  | 'knockdownFall'
  | 'knockdownProne'
  | 'knockdownRise'
  | 'melee'
  | 'cower'
  | 'namedPose'
  | 'filming'
  | 'phone'
  | 'canopy'
  | 'jet'
  | 'airborne'
  | 'falling'
  | 'landing'
  | 'startle'
  | 'locomotion'

/** Sub-state for non-ragdoll knockdown progression so falls never scrub `getUpProne` backwards. */
export type KnockdownPhase = 'none' | 'falling' | 'prone' | 'rising'

/** How the evaluator transitions between two states/clips. */
export type TransitionMode = 'immediate' | 'crossfade' | 'phaseSync' | 'inertialize'

/**
 * Persistent state carried across frames by the animation graph (#1083, #1176, #1497):
 * gait hysteresis, aloft grace timer, backwards locomotion hysteresis, knockdown phase, and stride phase.
 */
export interface LocoState {
  /** 0 standing, 1 walk, 2 run, 3 sprint. */
  gait: number
  /** Reversing course, the feet slow before the body faces its new heading. */
  pivoting?: boolean
  /** Hysteresis for light stick pressure within the walking gait. */
  strolling?: boolean
  /** Time the player travelled well below the requested pace. */
  limitedFor?: number
  /** The current frame repeats the previous horizontal position. */
  heldPosition?: boolean
  /** Seconds off the ground in a row. */
  aloftFor: number
  /** Smoothed vertical root velocity (world cells/s; negative = falling downward). */
  velY?: number
  /** True when the current airborne spell started with an upward jump launch (vs. stepping off a ledge). */
  jumpedUp?: boolean
  /** Peak downward fall speed (positive cells/s) observed during the current airborne spell. */
  peakFallSpeed?: number
  /** True once airborne vertical velocity or canopy/jetpack descent has been observed directly. */
  fallMeasured?: boolean
  /** Normalized touchdown impact severity (0 light hop .. 1 heavy drop) computed from fall speed. */
  landingImpact?: number
  /** Remaining seconds of standing/walking touchdown landing absorption playback (`land` clip). */
  landingRem?: number
  /** Active landing clip duration clamp (seconds). */
  landingDur?: number
  /** Remaining seconds of sprinting touchdown upper-body brace + pelvis compression (keeps running legs unskated). */
  runLandingRem?: number
  /** Seconds since the flinch began, to the end of the one-shot `Startle`: its recovery plays on after the fright is over. */
  startleElapsed?: number
  /** Monotonic sequence counter for repeat heavy hits when callers do not supply `struck.seq`. */
  struckSeq?: number
  /** Previous frame's `struck.t` for detecting repeat heavy hits without an explicit `seq`. */
  prevStruckT?: number
  /** Locked clip index for the current `knockdownFall` so mid-fall weapon holstering never flashes between armed and unarmed clips. */
  downFallClip?: number
  /** Continuous calm unarmed standing time (seconds), used to trigger deterministic idle fidgets. */
  idleFor?: number
  /** Active idle fidget clip index (`-1` when in base `idle`). */
  fidgetClip?: number
  /** Elapsed time inside the active idle fidget clip (seconds). */
  fidgetElapsed?: number
  /** Monotonic sequence counter for idle fidget restarts. */
  fidgetSeq?: number
  /** Moving against the way the body faces (armed): the walk or run plays backwards. */
  backwards: boolean
  /** Previous frame's `person.down` value (0..1) used to distinguish falling from rising. */
  prevDown?: number
  /** Current knockdown sub-state (prevents reversing `getUpProne` to fake a fall). */
  downPhase?: KnockdownPhase
  /** Continuous normalized stride phase `[0, 1)` synced across walk / briskWalk / run / sprint / strafe. */
  stridePhase?: number
  /** Last resolved graph state id. */
  state?: AnimStateId
}

export interface GraphEvaluation extends LayeredClipPlan {
  readonly state: AnimStateId
  readonly blendDuration: number
  readonly transitionMode: TransitionMode
}

export interface AnimGraphDeps {
  findClipIndex(asset: CharacterAsset, query: string): number
  exactClipIndex(asset: CharacterAsset, query: string): number
  gaitRate(asset: CharacterAsset, clip: number, pace: number, fallback: number, minRate?: number): number
  maxWalkPace(asset: CharacterAsset): number
  timeAtGaitPhase(asset: CharacterAsset, clip: number, phase: number): number
}

interface AnimGraphContext {
  readonly asset: CharacterAsset
  readonly person: Person
  readonly override: CharacterClipOverride | null | undefined
  readonly loco: LocoState | null | undefined
  readonly deps: AnimGraphDeps
}

interface AnimGraphNodeSpec {
  readonly id: AnimStateId
  readonly blendDuration: number
  readonly transitionMode: TransitionMode
  readonly evaluate: (ctx: AnimGraphContext) => GraphEvaluation | null
}

/** Picks the first defined canonical clip alias index on `asset`, or `-1`. */
export function pickClipAlias(asset: CharacterAsset, ...keys: CanonicalClipKey[]): number {
  for (let i = 0; i < keys.length; i++) {
    const idx = asset.clipAliases[keys[i]]
    if (idx !== undefined) return idx
  }
  return -1
}

/** The gait a pace asks for, keeping the one shown (`was`) inside the hysteresis bands. */
export function gaitFor(walking: number, running: number, pace: number, was: number): number {
  if (walking <= 0.12) return 0
  if (pace >= SPRINT_ENTER_PACE || (was === 3 && pace >= SPRINT_EXIT_PACE)) return 3
  if (running > 0.35 || pace >= RUN_ENTER_PACE || (was >= 2 && (pace >= RUN_EXIT_PACE || running > 0.25))) return 2
  return 1
}

// ── Declarative weapon & upper-body layer tables ──

const WEAPON_TRANSITION_ALIASES: Readonly<Record<WeaponTransitionKind, readonly CanonicalClipKey[]>> = {
  pistolDraw: ['pistolDraw', 'pistolHold2h'],
  rifleDraw: ['rifleDraw', 'rifleHold'],
  pistolHolster: ['pistolHolster', 'pistolLower'],
  rifleHolster: ['rifleHolster', 'rifleHold'],
  pistolSwap: ['pistolSwap', 'pistolDraw'],
  rifleToPistol: ['rifleToPistol', 'pistolDraw'],
  pistolToRifle: ['pistolToRifle', 'rifleDraw'],
}

function resolveWeaponFireClip(asset: CharacterAsset, wa: PersonWeaponAnim): ClipChoice | null {
  const tool = wa.tool
  if (!tool || !(wa.fireAge >= 0 && wa.fireAge < 0.75)) return null
  const fam = weaponAnimFamilyOf(tool)
  let fireIdx = -1
  if (tool === 'sixSeven') fireIdx = pickClipAlias(asset, 'pistolFire67', 'pistolFireDeagle', 'pistolFire1h')
  else if (tool === 'deagle') fireIdx = pickClipAlias(asset, 'pistolFireDeagle', 'pistolFire67', 'pistolFire1h')
  else if (fam === 'pistol1h') fireIdx = pickClipAlias(asset, 'pistolFire1h', 'pistolFire67')
  else if (tool === 'awp') fireIdx = pickClipAlias(asset, 'awpFire', 'rifleFire')
  else if (fam === 'rifle') fireIdx = pickClipAlias(asset, 'rifleFire', 'awpFire')
  if (fireIdx < 0) return null

  // The long one-hand take has six frames of lead-in and lowers the hand past neutral after frame 31.
  // Play the response and recovery on the shot clock.
  const clip = asset.clips[fireIdx]
  const sourceDuration = clip.duration
  const longTake =
    fireIdx === asset.clipAliases.pistolFire1h &&
    Math.abs(sourceDuration - 35 / 30) < 0.001 &&
    clip.name.startsWith('Pistol Fire Right Hand')
  const clipDur = longTake ? 0.36 : Math.max(0.18, Math.min(0.65, sourceDuration))
  if (wa.fireAge > clipDur) return null
  return {
    clip: fireIdx,
    loop: false,
    rate: 1,
    maxTime: longTake ? 31 / 30 : clipDur,
    restartToken: wa.fireSeq ?? 0,
    drivenTime: longTake ? (6 + 25 * wa.fireAge / clipDur) / 30 : wa.fireAge,
  }
}

function resolveWeaponTransitionClip(asset: CharacterAsset, wa: PersonWeaponAnim): ClipChoice | null {
  if (!wa.transition || wa.transition.t >= wa.transition.duration) return null
  const aliases = WEAPON_TRANSITION_ALIASES[wa.transition.kind]
  const idx = pickClipAlias(asset, ...aliases)
  if (idx < 0) return null
  const rawDur = asset.clips[idx].duration
  const frac = Math.max(0, Math.min(1, wa.transition.t / Math.max(0.05, wa.transition.duration)))
  return {
    clip: idx,
    loop: false,
    rate: 1,
    drivenTime: frac * rawDur * 0.96,
  }
}

/** Resolves the weapon action clip (fire > swap/draw/holster > ADS aim > lowered carry > ready hold). */
export function resolveWeaponLayerClip(asset: CharacterAsset, wa: PersonWeaponAnim, own: boolean): ClipChoice | null {
  const fire = resolveWeaponFireClip(asset, wa)
  if (fire) return fire

  const tr = resolveWeaponTransitionClip(asset, wa)
  if (tr) return tr

  if (!wa.tool) return null
  const fam = weaponAnimFamilyOf(wa.tool)

  if (wa.ads) {
    const aimIdx =
      fam === 'pistol2h' ? pickClipAlias(asset, 'pistolAim2h', 'pistolHold2h', 'aim') :
      fam === 'pistol1h' ? pickClipAlias(asset, 'pistolAim1h', 'pistolAim2h', 'aim') :
      fam === 'rifle' ? pickClipAlias(asset, 'rifleAim', 'rifleHold', 'aim') : -1
    if (aimIdx >= 0) return { clip: aimIdx, loop: true, rate: 1 }
  }

  // Use the relaxed arm from Idle. The rest of the body keeps its recorded swing.
  if (own && (fam === 'pistol1h' || fam === 'pistol2h')) {
    const idle = pickClipAlias(asset, 'idle')
    if (idle >= 0) return { clip: idle, loop: true, rate: 1, lowCarry: true }
  }

  const holdIdx =
    fam === 'pistol2h' ? pickClipAlias(asset, 'pistolHold2h', 'pistolAim2h') :
    fam === 'pistol1h' ? pickClipAlias(asset, 'pistolAim1h', 'pistolHold2h') :
    fam === 'rifle' ? pickClipAlias(asset, 'rifleHold', 'rifleAim') : -1
  return holdIdx >= 0 ? { clip: holdIdx, loop: true, rate: 1 } : null
}

/** Resolves optional upper-body combat or emote overlay. */
function resolveUpperAction(ctx: AnimGraphContext): ClipChoice | null {
  const { asset, person: p, deps } = ctx
  let lowCarryFallback: ClipChoice | null = null
  if (p.weaponAnim) {
    const w = resolveWeaponLayerClip(asset, p.weaponAnim, !!(p.own || p.avatar))
    if (w) {
      if (!w.lowCarry) return w
      lowCarryFallback = w
    }
  }
  if (p.moveName) {
    // By its exact name or canonical key, as it is borrowed: part of a name is no name (`fire` is not "Pistol Fire Right Hand").
    const named = deps.exactClipIndex(asset, p.moveName)
    if (named >= 0) {
      const looping = p.move?.move.loop === true || p.move?.move.hold === true
      // Played once, it is over: the last frame is not held for as long as the name stays set (#1968).
      if (!looping && p.move && p.move.t >= asset.clips[named].duration) return lowCarryFallback
      // Played once, the frame shown is the one its move's age says, so one told late or started again is in step.
      return { clip: named, loop: looping, rate: 1, ...(!looping && p.move ? { drivenTime: p.move.t } : {}) }
    }
  }
  // Bystanders walking while filming an incident keep walking legs and raise the filming upper body.
  if ((p.filming ?? 0) > 0.15 && (p.walking ?? 0) > 0.12) {
    const filmIdx = pickClipAlias(asset, 'film', 'phoneRead')
    if (filmIdx >= 0) return { clip: filmIdx, loop: true, rate: 1 }
  }
  // Heavy non-knockdown impact while moving layers upper-body hit recoil over responsive feet; lighter pushes keep directional spine reel (#1131).
  if (p.struck && (p.struck.force ?? 0) >= HEAVY_STRUCK_FORCE && p.struck.pronePhase === undefined && !p.struck.catchAt && (p.down ?? 0) <= 0.05 && p.struck.t < 0.78 && (p.walking ?? 0) > 0.12) {
    const heavyArmed = Boolean(p.weaponAnim?.tool && (p.weaponAnim.ads || weaponAnimFamilyOf(p.weaponAnim.tool) === 'rifle'))
    const hitIdx = heavyArmed
      ? pickClipAlias(asset, 'hitArmed', 'hitUnarmed')
      : (asset.clipAliases.hitUnarmed ?? -1)
    if (hitIdx >= 0) {
      const dur = asset.clips[hitIdx].duration
      return {
        clip: hitIdx,
        loop: false,
        rate: 1,
        maxTime: dur,
        drivenTime: Math.min(dur, Math.max(0, p.struck.t * 1.15)),
        restartToken: p.struck.seq ?? ctx.loco?.struckSeq ?? 0,
      }
    }
  }
  // Running/sprinting landing: keep running legs unskated and layer a crisp Soft Landing torso/arm brace during the impact beat.
  if ((ctx.loco?.runLandingRem ?? 0) > 0 && (p.walking ?? 0) > 0.12 && !p.crouching && !p.aloft) {
    const landIdx = asset.clipAliases.land
    if (landIdx !== undefined) {
      const dur = asset.clips[landIdx].duration
      const elapsed = Math.max(0, LANDING_RUN_BEAT - (ctx.loco?.runLandingRem ?? 0))
      return {
        clip: landIdx,
        loop: false,
        rate: 1.45,
        maxTime: Math.min(dur, LANDING_RUN_BEAT * 1.45),
        drivenTime: Math.min(dur, elapsed * 1.45),
      }
    }
  }
  // Startled pedestrians evading a vehicle or blast raise defensive arms for the initial burst, then return cleanly to running arms (no frozen pose).
  if ((p.flinch ?? 0) > 0.35 && (p.walking ?? 0) > 0.12 && !p.crouching) {
    const startleIdx = asset.clipAliases.startle
    if (startleIdx !== undefined) {
      const burstMax = Math.min(1.1, asset.clips[startleIdx].duration * 0.65)
      if ((ctx.loco?.startleElapsed ?? 0) < burstMax) {
        return { clip: startleIdx, loop: false, rate: 1 }
      }
    }
  }
  return lowCarryFallback
}

// ── Knockdown sub-graph (never scrubs `getUpProne` backwards to fake a fall) ──

function advanceKnockdownPhase(down: number, loco: LocoState | null | undefined): KnockdownPhase {
  if (down <= 0.05) {
    if (loco) {
      loco.downPhase = 'none'
      loco.prevDown = down
    }
    return 'none'
  }
  const prevDown = loco?.prevDown ?? down
  const prevPhase = loco?.downPhase ?? 'none'
  let phase: KnockdownPhase
  if (down >= 0.85) {
    phase = 'prone'
  } else if (loco !== null && loco !== undefined && down > prevDown + 1e-4) {
    // Any meaningful increase in `down` (including a second knockdown mid-recovery) enters forward `falling`.
    phase = 'falling'
  } else if (prevPhase === 'prone' || prevPhase === 'rising' || (loco !== null && loco !== undefined && down < prevDown - 1e-4)) {
    phase = 'rising'
  } else {
    phase = 'falling'
  }
  if (loco) {
    loco.downPhase = phase
    loco.prevDown = down
  }
  return phase
}

// ── Declarative full-body named move table ──

const NAMED_CAR_MOVES: readonly (readonly [unknown, CanonicalClipKey])[] = [
  [NAMED.car_open, 'carOpen'],
  [NAMED.car_pull, 'carPull'],
  [NAMED.car_enter, 'carEnter'],
]

// ── Declarative locomotion blend tree ──

// Allow a start to build speed before treating a shortfall as a constraint.
export function limitedByGround(loco?: LocoState | null): boolean {
  return (loco?.limitedFor ?? 0) >= 0.15
}

function evaluateLocomotionBlendTree(ctx: AnimGraphContext): GraphEvaluation {
  const { asset, person: p, loco, deps } = ctx
  const action = resolveUpperAction(ctx)
  let walking = p.walking ?? 0
  let running = p.running ?? 0
  let pace = p.pace ?? (walking > 0.1 ? (running > 0.3 ? 32 : WALK_REF_PACE) : 0)
  // The controller smooths speed and then smooths walking again. At
  // cruise that masks late physics frames. At a stop the walk kept
  // cycling for another 400 ms. Use the quicker measurement at the edges.
  const motion = !action || action.lowCarry ? p.footMotion : undefined
  const released = motion && motion.requested < 1
  if (motion) {
    pace = motion.measured
    // Coast on a run for its last step. Between motor replies the last
    // speed can sustain a stride, but cannot start one from rest.
    const continuing = !!loco?.gait
    const enterPace = !continuing && limitedByGround(loco) ? 2.5 : 1
    walking = released ? +(pace > RUN_ENTER_PACE && continuing) : +(pace > enterPace && (continuing || !loco?.heldPosition))
    running = 0
  }
  const isMoving = walking > 0.12
  // Pick the gait for the next step, but time it against actual travel.
  const intent = motion && !released && !limitedByGround(loco) ? motion.requested : pace
  const gait = gaitFor(walking, running, intent, loco ? loco.gait : 0)
  const stroll = motion && gait === 1 && intent < (loco?.strolling ? 13.5 : 12)
  if (loco) {
    loco.gait = gait
    loco.strolling = !!stroll
  }
  // Gait thresholds are in simulation units. The animation clock
  // advances in play seconds even while the motor is in slow motion.
  const playback = (loco?.backwards && isMoving ? -1 : 1) * (motion?.timeScale ?? 1)

  let base: ClipChoice
  if (p.crouching) {
    if (isMoving) {
      const c = pickClipAlias(asset, 'crouchWalk', 'walk', 'crouch', 'idle')
      base = { clip: c >= 0 ? c : 0, loop: true, rate: playback * Math.max(0.55, Math.min(1.6, pace / 12)) }
    } else {
      const c = pickClipAlias(asset, 'crouch', 'idle')
      base = { clip: c >= 0 ? c : 0, loop: true, rate: 1 }
    }
  } else if (isMoving) {
    // Sprint holds both hands at chest height. Keep the same free-swinging Run
    // underneath a one-handed carry even as the other layer changes.
    const braced = p.weaponAnim?.tool && !((p.own || p.avatar) && isPistolAnimTool(p.weaponAnim.tool))
    if (gait === 3 && asset.clipAliases.sprint !== undefined && (braced || asset.clipAliases.run === undefined)) {
      const c = asset.clipAliases.sprint
      base = { clip: c, loop: true, rate: playback * deps.gaitRate(asset, c, pace, SPRINT_REF_PACE) }
    } else if (gait >= 2) {
      const c = pickClipAlias(asset, 'run', 'sprint', 'walk', 'idle')
      const ref = c === asset.clipAliases.sprint ? SPRINT_REF_PACE : c === asset.clipAliases.walk ? WALK_REF_PACE : RUN_REF_PACE
      base = { clip: c >= 0 ? c : 0, loop: true, rate: playback * deps.gaitRate(asset, c, pace, ref) }
    } else {
      const brisk = asset.clipAliases.briskWalk
      const c = stroll && asset.clipAliases.stroll !== undefined ? asset.clipAliases.stroll
        : brisk !== undefined && intent > deps.maxWalkPace(asset) ? brisk : pickClipAlias(asset, 'walk', 'run', 'idle')
      // A near head-on wall slide can be slower than the minimum
      // cadence used for a crowd walk. Let that step follow the motor.
      const rate = deps.gaitRate(asset, c, pace, WALK_REF_PACE, motion ? 0 : undefined)
      base = { clip: c >= 0 ? c : 0, loop: true, rate: playback * rate }
    }
  } else {
    const fidget = !action && loco && loco.fidgetClip !== undefined && loco.fidgetClip >= 0 && loco.fidgetClip < asset.clips.length
      ? loco.fidgetClip : -1
    if (fidget >= 0) {
      base = { clip: fidget, loop: false, rate: 1, restartToken: loco?.fidgetSeq ?? 0 }
    } else {
      const idle = pickClipAlias(asset, 'idle')
      base = { clip: idle >= 0 ? idle : 0, loop: true, rate: 1 }
    }
  }

  // Keep the combat layer running across starts and stops (#1405) so arms never fade back to locomotion mid-blend.
  // Only apply the short stop blend when already in locomotion; exiting a mid-clip heavy stagger uses a fuller recovery glide.
  const recovery = loco?.state === 'struck' ? STRUCK_EXIT_BLEND : loco?.state === 'getUp' ? RISE_EXIT_BLEND : loco?.state === 'startle' ? STARTLE_EXIT_BLEND : 0
  const stop = motion && !isMoving && loco?.state === 'locomotion'
  const blend = recovery || (stop ? Math.min(CLIP_BLEND_SECONDS, 0.035 + pace * 0.0045) : CLIP_BLEND_SECONDS)
  if (action) {
    if (!isMoving && !p.crouching) {
      const blendDuration = action.drivenTime !== undefined ? COMBAT_BLEND_SECONDS : blend
      return { state: 'locomotion', base: action, upper: p.weaponAnim ? action : null, blendDuration, transitionMode: 'inertialize' }
    }
    return { state: 'locomotion', base, upper: action, blendDuration: recovery || CLIP_BLEND_SECONDS, transitionMode: 'inertialize' }
  }
  return { state: 'locomotion', base, upper: null, blendDuration: blend, transitionMode: 'inertialize' }
}

/**
 * Ordered declarative animation state graph.
 * Each node owns its own entry predicate, clip resolution, and preferred transition rule.
 */
export const ANIM_GRAPH_NODES: readonly AnimGraphNodeSpec[] = [
  {
    id: 'override',
    blendDuration: CLIP_BLEND_SECONDS,
    transitionMode: 'crossfade',
    evaluate: ({ asset, override, deps }) => {
      if (!override?.clip) return null
      const idx = deps.findClipIndex(asset, override.clip)
      if (idx < 0) return null
      return {
        state: 'override',
        base: { clip: idx, loop: true, rate: override.speed ?? 1 },
        upper: null,
        blendDuration: CLIP_BLEND_SECONDS,
        transitionMode: 'crossfade',
      }
    },
  },
  {
    id: 'ragdoll',
    blendDuration: RAGDOLL_IN_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      if (!person.ragdollPose?.limbs?.length) return null
      const idle = pickClipAlias(asset, 'idle')
      return {
        state: 'ragdoll',
        base: { clip: idle >= 0 ? idle : 0, loop: true, rate: 1 },
        upper: null,
        blendDuration: RAGDOLL_IN_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'inCar',
    blendDuration: CLIP_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      if (!person.inCar) return null
      const c = pickClipAlias(asset, 'drive', 'sit', 'idle')
      return {
        state: 'inCar',
        base: { clip: c >= 0 ? c : 0, loop: true, rate: 1 },
        upper: null,
        blendDuration: CLIP_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'struckProne',
    blendDuration: 0.22,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      const phase = person.struck?.pronePhase
      const clip = asset.clipAliases.getUpProne
      if (phase === undefined || clip === undefined) return null
      return {
        state: 'struckProne',
        base: { clip, loop: false, rate: 0, drivenTime: phase * asset.clips[clip].duration },
        upper: null,
        blendDuration: 0.22,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'struckCatch',
    blendDuration: COMBAT_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person, deps }) => {
      if (!person.struck?.catchAt) return null
      const clip = asset.clipAliases.briskWalk ?? asset.clipAliases.walk
      if (clip === undefined) return null
      const time = deps.timeAtGaitPhase(asset, clip, person.struck.t - 0.09)
      return {
        state: 'struckCatch',
        base: { clip, loop: true, rate: 1, drivenTime: time },
        upper: null,
        blendDuration: COMBAT_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'carEntry',
    blendDuration: CLIP_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      const ce = person.carEntry
      if (!ce) return null
      const c =
        ce.phase === 'open' ? pickClipAlias(asset, ...(ce.side === 'right' ? ['carOpenRight' as const] : []), 'carOpen', 'idle') :
        ce.phase === 'pull' ? pickClipAlias(asset, 'carPull', 'carOpen', 'idle') :
        ce.phase === 'climb' ? pickClipAlias(asset, 'drive', 'sit', 'idle') :
        pickClipAlias(asset, ...(ce.side === 'right' ? ['carEnterRight' as const] : []), 'carEnter', 'drive', 'sit', 'idle')
      if (c < 0) return null
      const rawDur = asset.clips[c].duration
      const frac = Math.max(0, Math.min(1, ce.t / Math.max(0.05, ce.duration)))
      return {
        state: 'carEntry',
        base: { clip: c, loop: false, rate: 1, maxTime: rawDur, drivenTime: frac * rawDur },
        upper: null,
        blendDuration: CLIP_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'climb',
    blendDuration: CLIMB_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      const c = person.climbing, clip = c ? takeClip(asset, c.take) : -1
      if (!c || clip < 0) return null
      return {
        state: 'climb',
        base: { clip, loop: false, rate: 1, drivenTime: takeTime(asset, c.take, c.t), centred: TAKES[c.take]?.keepsLow ? 'along' : true },
        upper: null,
        blendDuration: CLIMB_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'vault',
    blendDuration: CLIP_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      const v = person.vaulting
      if (!v || v.t >= v.duration) return null
      const c = pickClipAlias(asset, 'vaultLow', 'jump', 'idle')
      if (c < 0) return null
      const rawDur = asset.clips[c].duration
      const maxT = c === asset.clipAliases.vaultLow ? rawDur * VAULT_END_FRAC : rawDur
      const frac = Math.max(0, Math.min(1, v.t / Math.max(0.05, v.duration)))
      return {
        state: 'vault',
        base: { clip: c, loop: false, rate: 1, maxTime: maxT, pinHipsXZ: true, drivenTime: frac * maxT },
        upper: null,
        blendDuration: CLIP_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'struck',
    blendDuration: COMBAT_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person, loco }) => {
      const st = person.struck
      if (!st || (st.force ?? 0) < HEAVY_STRUCK_FORCE || st.pronePhase !== undefined || st.catchAt || (person.down ?? 0) > 0.05 || st.t >= 0.78) return null
      // Only defer to locomotion+upper-body when the character is actively moving by intent (works even when crouched or strafing with footMotion=undefined).
      const wantsMove = person.moveInput !== undefined
        ? person.moveInput
        : (person.footMotion ? person.footMotion.requested > 2 : (person.walking ?? 0) > 0.12)
      if (wantsMove) return null
      const heavyArmed = Boolean(person.weaponAnim?.tool && (person.weaponAnim.ads || weaponAnimFamilyOf(person.weaponAnim.tool) === 'rifle'))
      const c = heavyArmed
        ? pickClipAlias(asset, 'hitArmed', 'hitUnarmed')
        : (asset.clipAliases.hitUnarmed ?? -1)
      if (c < 0) return null
      const dur = asset.clips[c].duration
      return {
        state: 'struck',
        base: {
          clip: c,
          loop: false,
          rate: 1,
          maxTime: dur,
          drivenTime: Math.min(dur, Math.max(0, st.t * 1.15)),
          restartToken: st.seq ?? loco?.struckSeq ?? 0,
        },
        upper: null,
        blendDuration: COMBAT_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'getUp',
    blendDuration: COMBAT_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      const g = person.gettingUp
      if (!g || g.t >= g.duration) return null
      const take = g.on ? RISES[g.on] : null, own = take ? asset.clipAliases[take.clip] : undefined
      if (take && own !== undefined) {
        const u = Math.max(0, Math.min(1, g.t / Math.max(0.05, g.duration)))
        return {
          state: 'getUp',
          base: { clip: own, loop: false, rate: 1, maxTime: take.to, drivenTime: take.from + u * (take.to - take.from), restsAtEnd: true },
          upper: null,
          blendDuration: RAGDOLL_OUT_SECONDS,
          transitionMode: 'inertialize',
        }
      }
      const c = pickClipAlias(asset, 'getUpProne', 'idle')
      if (c < 0) return null
      const rawDur = asset.clips[c].duration
      const maxT = c === asset.clipAliases.getUpProne ? rawDur * GETUP_END_FRAC : rawDur
      const frac = Math.max(0, Math.min(1, g.t / Math.max(0.05, g.duration)))
      return {
        state: 'getUp',
        base: { clip: c, loop: false, rate: 1, maxTime: maxT, drivenTime: frac * maxT },
        upper: null,
        blendDuration: COMBAT_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'knockdownFall',
    blendDuration: CLIP_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person, loco }) => {
      const down = person.down ?? 0
      const phase = advanceKnockdownPhase(down, loco)
      if (phase === 'none') return null

      const gp = asset.clipAliases.getUpProne
      if (phase === 'prone') {
        if (gp !== undefined) {
          const maxT = asset.clips[gp].duration * GETUP_END_FRAC
          return {
            state: 'knockdownProne',
            base: { clip: gp, loop: false, rate: 0, maxTime: maxT, drivenTime: 0 },
            upper: null,
            blendDuration: 0.22,
            transitionMode: 'inertialize',
          }
        }
        const c = pickClipAlias(asset, 'fall', 'hitArmed', 'hit', 'idle')
        return {
          state: 'knockdownProne',
          base: { clip: c >= 0 ? c : 0, loop: false, rate: 1 },
          upper: null,
          blendDuration: CLIP_BLEND_SECONDS,
          transitionMode: 'inertialize',
        }
      }

      if (phase === 'rising') {
        if (gp !== undefined) {
          // Rising back to standing: scrub `getUpProne` strictly FORWARD (0 -> maxT) as `down` decreases 0.85 -> 0.05.
          const maxT = asset.clips[gp].duration * GETUP_END_FRAC
          const lie = Math.max(0, Math.min(1, (down - 0.05) / 0.80))
          return {
            state: 'knockdownRise',
            base: { clip: gp, loop: false, rate: 0, maxTime: maxT, drivenTime: (1 - lie) * maxT },
            upper: null,
            blendDuration: CLIP_BLEND_SECONDS,
            transitionMode: 'inertialize',
          }
        }
        const c = pickClipAlias(asset, 'idle')
        return {
          state: 'knockdownRise',
          base: { clip: c >= 0 ? c : 0, loop: true, rate: 1 },
          upper: null,
          blendDuration: CLIP_BLEND_SECONDS,
          transitionMode: 'inertialize',
        }
      }

      // Falling (`down` increasing 0.05 -> 0.85): play a real forward hit/fall clip instead of scrubbing `getUpProne` backwards.
      // Only use `hitArmed` for actively raised rifles or ADS; lock the chosen clip for the fall so a 1-frame holster never pops it.
      let fallClip = loco?.downFallClip ?? -1
      if (fallClip < 0 || fallClip >= asset.clips.length) {
        const heavyArmed = Boolean(person.weaponAnim?.tool && (person.weaponAnim.ads || weaponAnimFamilyOf(person.weaponAnim.tool) === 'rifle'))
        fallClip = heavyArmed
          ? pickClipAlias(asset, 'hitArmed', 'fall', 'hitUnarmed', 'hit')
          : pickClipAlias(asset, 'hitUnarmed', 'fall', 'hitArmed', 'hit')
        if (loco) loco.downFallClip = fallClip
      }
      if (fallClip >= 0) {
        return {
          state: 'knockdownFall',
          base: { clip: fallClip, loop: false, rate: 1 },
          upper: null,
          blendDuration: COMBAT_BLEND_SECONDS,
          transitionMode: 'inertialize',
        }
      }
      if (gp !== undefined) {
        // Pack has no fall/hit clip at all: inertialize smoothly directly into the prone pose (frame 0), never scrubbing backwards.
        const maxT = asset.clips[gp].duration * GETUP_END_FRAC
        return {
          state: 'knockdownProne',
          base: { clip: gp, loop: false, rate: 0, maxTime: maxT, drivenTime: 0 },
          upper: null,
          blendDuration: 0.24,
          transitionMode: 'inertialize',
        }
      }
      if (down > 0.35) {
        const c = pickClipAlias(asset, 'idle')
        return {
          state: 'knockdownFall',
          base: { clip: c >= 0 ? c : 0, loop: false, rate: 1 },
          upper: null,
          blendDuration: CLIP_BLEND_SECONDS,
          transitionMode: 'inertialize',
        }
      }
      return null
    },
  },
  {
    id: 'melee',
    blendDuration: COMBAT_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      if (person.weaponAnim?.tool) return null
      const m = person.move
      const name = person.moveName?.trim().toLowerCase()
      const isStrike = m?.move === NAMED.strike || name === 'strike'
      const isKick = !isStrike && (m?.move === NAMED.kick || name === 'kick')
      if (!isStrike && !isKick) return null
      const c = isStrike ? asset.clipAliases.strike : asset.clipAliases.kick
      if (c === undefined) return null
      const dur = asset.clips[c].duration
      if (m && m.t >= dur) return null
      return {
        state: 'melee',
        base: { clip: c, loop: false, rate: 1, maxTime: dur, ...(m ? { drivenTime: Math.max(0, m.t) } : {}) },
        upper: null,
        blendDuration: COMBAT_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'namedPose',
    blendDuration: CLIP_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      const m = person.move
      if (!m) return null
      if (m.move === NAMED.sit && asset.clipAliases.sit !== undefined) {
        return {
          state: 'namedPose',
          base: { clip: asset.clipAliases.sit, loop: true, rate: 1 },
          upper: null,
          blendDuration: CLIP_BLEND_SECONDS,
          transitionMode: 'inertialize',
        }
      }
      if (m.move === NAMED.duck) {
        const c = pickClipAlias(asset, 'cower', 'crouch')
        if (c >= 0) {
          return {
            state: 'cower',
            base: { clip: c, loop: true, rate: 1 },
            upper: null,
            blendDuration: COMBAT_BLEND_SECONDS,
            transitionMode: 'inertialize',
          }
        }
      }
      if (m.move === NAMED.yell && asset.clipAliases.yell !== undefined) {
        return {
          state: 'namedPose',
          base: { clip: asset.clipAliases.yell, loop: true, rate: 1 },
          upper: null,
          blendDuration: CLIP_BLEND_SECONDS,
          transitionMode: 'inertialize',
        }
      }
      for (let i = 0; i < NAMED_CAR_MOVES.length; i++) {
        const [moveRef, aliasKey] = NAMED_CAR_MOVES[i]
        if (m.move === moveRef) {
          const c = asset.clipAliases[aliasKey]
          if (c !== undefined) {
            const dur = asset.clips[c].duration
            return {
              state: 'namedPose',
              base: { clip: c, loop: false, rate: 1, maxTime: dur, drivenTime: Math.min(dur, Math.max(0, m.t)) },
              upper: null,
              blendDuration: COMBAT_BLEND_SECONDS,
              transitionMode: 'inertialize',
            }
          }
        }
      }
      return null
    },
  },
  {
    id: 'filming',
    blendDuration: CLIP_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      if (!((person.filming ?? 0) > 0.15) || (person.walking ?? 0) > 0.12) return null
      const c = pickClipAlias(asset, 'film', 'phoneRead')
      if (c < 0) return null
      return {
        state: 'filming',
        base: { clip: c, loop: true, rate: 1 },
        upper: null,
        blendDuration: CLIP_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'phone',
    blendDuration: CLIP_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      if (!((person.reading ?? 0) > 0.05) || asset.clipAliases.phoneRead === undefined) return null
      return {
        state: 'phone',
        base: { clip: asset.clipAliases.phoneRead, loop: true, rate: 1 },
        upper: null,
        blendDuration: CLIP_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'canopy',
    blendDuration: CLIP_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person }) => {
      if (!(person.canopy && person.canopy > 0.05)) return null
      const c = pickClipAlias(asset, 'fall', 'jump', 'idle')
      return {
        state: 'canopy',
        base: { clip: c >= 0 ? c : 0, loop: true, rate: 0.7 },
        upper: null,
        blendDuration: CLIP_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    // A lit jetpack (#2451): hanging upright from it as it hovers, drawn out straight as it cruises. Who flies it is
    // turned to lie along the way they go (`Person.frame`), so both clips are of someone upright.
    id: 'jet',
    blendDuration: JET_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: (ctx) => {
      const { asset, person } = ctx
      if (person.jet === undefined) return null
      const c = person.jet > JET_CRUISE_FROM ? pickClipAlias(asset, 'jetCruise', 'jetHover', 'fall', 'idle') : pickClipAlias(asset, 'jetHover', 'fall', 'idle')
      return {
        state: 'jet',
        base: { clip: c >= 0 ? c : 0, loop: true, rate: 1 },
        upper: resolveUpperAction(ctx),
        blendDuration: JET_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'airborne',
    blendDuration: COMBAT_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: (ctx) => {
      const { asset, person, loco } = ctx
      const launchReady = Boolean(loco && (loco.jumpedUp || (loco.velY ?? 0) > 12) && loco.aloftFor >= JUMP_LAUNCH_GRACE)
      if (!person.aloft || (loco && loco.aloftFor < ALOFT_GRACE_SECONDS && !launchReady)) return null
      const jumpClip = asset.clipAliases.jump
      const fallClip = asset.clipAliases.fall
      const velY = loco?.velY ?? 0
      const jumped = Boolean(loco?.jumpedUp)
      // Flat-ground jumps (~0.78 s, touchdown vy ~-38 cells/s) stay in Jump cleanly without flashing Fall Loop right before touchdown;
      // non-jump ledge drops enter Fall Loop immediately on descent, and jumps off high ledges transition once past flat-jump speed/span.
      const jumpSpan = jumpClip !== undefined ? Math.min(0.85, asset.clips[jumpClip].duration * 0.85) : 0
      const enterFall = jumped
        ? (velY < FALL_JUMP_SPEED || (loco !== null && loco !== undefined && loco.aloftFor >= ALOFT_GRACE_SECONDS + jumpSpan))
        : (velY < FALL_DESCEND_SPEED || (loco !== null && loco !== undefined && loco.aloftFor >= ALOFT_GRACE_SECONDS + 0.16))
      if (fallClip !== undefined && loco && enterFall) {
        return {
          state: 'falling',
          base: { clip: fallClip, loop: true, rate: 1 },
          upper: resolveUpperAction(ctx),
          blendDuration: 0.14,
          transitionMode: 'inertialize',
        }
      }
      const c = pickClipAlias(asset, 'jump', 'fall', 'idle')
      return {
        state: 'airborne',
        base: { clip: c >= 0 ? c : 0, loop: false, rate: 1 },
        upper: resolveUpperAction(ctx),
        blendDuration: COMBAT_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'landing',
    blendDuration: COMBAT_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: (ctx) => {
      const { asset, person, loco } = ctx
      if (person.aloft || person.crouching || !loco || !(loco.landingRem && loco.landingRem > 0)) return null
      const landClip = asset.clipAliases.land
      if (landClip === undefined) return null
      const dur = loco.landingDur ?? asset.clips[landClip].duration
      const elapsed = Math.max(0, dur - loco.landingRem)
      const reqPace = person.footMotion ? person.footMotion.requested : (person.pace ?? 0)
      const sprinting = (person.walking ?? 0) > 0.12 && reqPace >= RUN_ENTER_PACE
      if (sprinting) {
        // Sprinting landing keeps Run/Sprint on the base legs (zero skating) and transfers any remaining beat
        // to the upper-body brace + pelvis compression dip; consuming landingRem guarantees stopping never replays landing.
        const remBeat = Math.max(0, LANDING_RUN_BEAT - elapsed)
        if (remBeat > 0) loco.runLandingRem = Math.max(loco.runLandingRem ?? 0, remBeat)
        loco.landingRem = 0
        loco.landingDur = 0
        return null
      }
      return {
        state: 'landing',
        base: { clip: landClip, loop: false, rate: 1, maxTime: dur },
        upper: resolveUpperAction(ctx),
        blendDuration: COMBAT_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'startle',
    blendDuration: COMBAT_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: ({ asset, person, loco }) => {
      // Once they are in it the recording is played out: it lowers the arms and stands up by itself.
      if (!((person.flinch ?? 0) > 0.28 || loco?.state === 'startle' && (loco.startleElapsed ?? 0) > 0)) return null
      if (person.crouching || person.weaponAnim?.tool || (person.walking ?? 0) > 0.12) return null
      const c = asset.clipAliases.startle
      if (c === undefined) return null
      if ((loco?.startleElapsed ?? 0) >= asset.clips[c].duration) return null
      return {
        state: 'startle',
        base: { clip: c, loop: false, rate: 1 },
        upper: null,
        blendDuration: COMBAT_BLEND_SECONDS,
        transitionMode: 'inertialize',
      }
    },
  },
  {
    id: 'locomotion',
    blendDuration: CLIP_BLEND_SECONDS,
    transitionMode: 'inertialize',
    evaluate: evaluateLocomotionBlendTree,
  },
]

interface MutableAnimGraphContext {
  asset: CharacterAsset
  person: Person
  override: CharacterClipOverride | null | undefined
  loco: LocoState | null | undefined
  deps: AnimGraphDeps
}

// Reusable scratch context to avoid per-frame object allocations in `evaluateAnimGraph`.
let graphCtxBusy = false
const GRAPH_CTX_SCRATCH: Partial<MutableAnimGraphContext> = {}

/** Evaluates the declarative animation state graph for `person`, returning state id, clip plan, and transition rule. */
export function evaluateAnimGraph(
  asset: CharacterAsset,
  person: Person,
  deps: AnimGraphDeps,
  override?: CharacterClipOverride | null,
  loco?: LocoState | null,
): GraphEvaluation {
  if (loco && (person.down ?? 0) <= 0.05 && (loco.downPhase !== 'none' || (loco.prevDown ?? 0) > 0.05 || (loco.downFallClip ?? -1) >= 0)) {
    // Always clear knockdown history when the character recovers, even if an override or higher-priority state wins.
    loco.downPhase = 'none'
    loco.prevDown = person.down ?? 0
    loco.downFallClip = -1
  }
  if (asset.clips.length === 0) {
    if (loco) loco.state = 'bind'
    return {
      state: 'bind',
      base: { clip: -1, loop: true, rate: 1 },
      upper: null,
      blendDuration: 0,
      transitionMode: 'immediate',
    }
  }
  const useScratch = !graphCtxBusy
  let ctx: AnimGraphContext
  if (useScratch) {
    graphCtxBusy = true
    GRAPH_CTX_SCRATCH.asset = asset
    GRAPH_CTX_SCRATCH.person = person
    GRAPH_CTX_SCRATCH.override = override
    GRAPH_CTX_SCRATCH.loco = loco
    GRAPH_CTX_SCRATCH.deps = deps
    ctx = GRAPH_CTX_SCRATCH as AnimGraphContext
  } else {
    ctx = { asset, person, override, loco, deps }
  }
  try {
    for (let i = 0; i < ANIM_GRAPH_NODES.length; i++) {
      const res = ANIM_GRAPH_NODES[i].evaluate(ctx)
      if (res) {
        if (loco) {
          // Consuming landing whenever a higher-priority state preempts it prevents re-entering a stale landing afterwards.
          if (res.state !== 'landing' && res.state !== 'airborne' && res.state !== 'falling' && (loco.landingRem ?? 0) > 0) {
            loco.landingRem = 0
            loco.landingDur = 0
          }
          loco.state = res.state
        }
        return res
      }
    }
  } finally {
    if (useScratch) {
      GRAPH_CTX_SCRATCH.asset = undefined
      GRAPH_CTX_SCRATCH.person = undefined
      GRAPH_CTX_SCRATCH.override = undefined
      GRAPH_CTX_SCRATCH.loco = undefined
      GRAPH_CTX_SCRATCH.deps = undefined
      graphCtxBusy = false
    }
  }
  // Unreachable because `locomotion` is total, kept as an explicit safe fallback.
  const idle = pickClipAlias(asset, 'idle')
  if (loco) loco.state = 'locomotion'
  return {
    state: 'locomotion',
    base: { clip: idle >= 0 ? idle : 0, loop: true, rate: 1 },
    upper: null,
    blendDuration: CLIP_BLEND_SECONDS,
    transitionMode: 'inertialize',
  }
}

export interface TransitionDecision {
  readonly mode: TransitionMode
  readonly duration: number
  /** Whether the root world placement (`inst.model`) should also blend from the previous frame's transform. */
  readonly blendModel: boolean
}

/** Declaratively picks the transition mechanism (immediate, phaseSync, crossfade, or inertialize) for a clip/state switch. */
export function resolveTransitionDecision(args: {
  readonly snapImmediate: boolean
  readonly hasOverride: boolean
  readonly isGaitPair: boolean
  readonly tokenChanged: boolean
  readonly drivenTarget: boolean
  readonly midBlend: boolean
  readonly leftCarMotion: boolean
  /** Onto a climbing move, or off one: the body is put where its hands and feet say, not where a stride has it. */
  readonly climbs?: boolean
  readonly planDuration: number
}): TransitionDecision {
  if (args.snapImmediate) {
    return { mode: 'immediate', duration: 0, blendModel: false }
  }
  if (args.leftCarMotion || (args.climbs && !args.hasOverride)) {
    return { mode: 'inertialize', duration: args.planDuration, blendModel: true }
  }
  if (args.hasOverride) {
    // Developer overrides keep outgoing clip advancing via crossfade so prevTime stays intact.
    return { mode: 'crossfade', duration: CLIP_BLEND_SECONDS, blendModel: false }
  }
  if (args.isGaitPair && !args.midBlend && !args.tokenChanged && !args.drivenTarget) {
    // Gait-to-gait switches synchronize both cycles by stride phase during a dual-clip blend.
    return { mode: 'phaseSync', duration: CLIP_BLEND_SECONDS, blendModel: false }
  }
  return {
    mode: 'inertialize',
    duration: args.planDuration,
    blendModel: false,
  }
}

// ── Zero-GC Quintic Pose Inertializer (C0 position + C1 velocity + C2 settle, hemisphere-safe so(3) rotations) ──

/** Pre-allocated per-character inertializer buffers (zero steady-state GC). */
export interface PoseInertializer {
  readonly nNodes: number
  /** Captured departure pose (local TRS) waiting to be committed once the new target pose is evaluated. */
  readonly srcT: Float32Array<ArrayBuffer>
  readonly srcR: Float32Array<ArrayBuffer>
  readonly srcS: Float32Array<ArrayBuffer>
  /** Captured departure velocities (local T cells/s, so(3) angular rad/s, S units/s). */
  readonly srcVelT: Float32Array<ArrayBuffer>
  readonly srcVelR: Float32Array<ArrayBuffer>
  readonly srcVelS: Float32Array<ArrayBuffer>
  /** Committed initial offsets (`src - target`) and clamped velocities decayed by the quintic basis. */
  readonly offT: Float32Array<ArrayBuffer>
  readonly velT: Float32Array<ArrayBuffer>
  /** Rotation offset in exponential-map `so(3)` vector form (`theta * axis`, `theta in [0, pi]`). */
  readonly offR: Float32Array<ArrayBuffer>
  readonly velR: Float32Array<ArrayBuffer>
  readonly offS: Float32Array<ArrayBuffer>
  readonly velS: Float32Array<ArrayBuffer>
  /** Frame-to-frame displayed pose velocity recorded at the end of each step. */
  readonly lastVelT: Float32Array<ArrayBuffer>
  readonly lastVelR: Float32Array<ArrayBuffer>
  readonly lastVelS: Float32Array<ArrayBuffer>
  /** Pre-allocated scratch buffers for incoming target pose velocity on commit frames (zero-GC). */
  readonly targetVelT: Float32Array<ArrayBuffer>
  readonly targetVelR: Float32Array<ArrayBuffer>
  readonly targetVelS: Float32Array<ArrayBuffer>
  hasVelocity: boolean
  pending: boolean
  active: boolean
  elapsed: number
  duration: number
  mask: Uint8Array | null
  /** On a free stop the hips and arms settle after the feet. */
  followThrough: Uint8Array | null
  blendModel: boolean
}

export function createPoseInertializer(nNodes: number): PoseInertializer {
  const n3 = nNodes * 3
  const n4 = nNodes * 4
  return {
    nNodes,
    srcT: new Float32Array(n3),
    srcR: new Float32Array(n4),
    srcS: new Float32Array(n3),
    srcVelT: new Float32Array(n3),
    srcVelR: new Float32Array(n3),
    srcVelS: new Float32Array(n3),
    offT: new Float32Array(n3),
    velT: new Float32Array(n3),
    offR: new Float32Array(n3),
    velR: new Float32Array(n3),
    offS: new Float32Array(n3),
    velS: new Float32Array(n3),
    lastVelT: new Float32Array(n3),
    lastVelR: new Float32Array(n3),
    lastVelS: new Float32Array(n3),
    targetVelT: new Float32Array(n3),
    targetVelR: new Float32Array(n3),
    targetVelS: new Float32Array(n3),
    hasVelocity: false,
    pending: false,
    active: false,
    elapsed: 0,
    duration: 0,
    mask: null,
    followThrough: null,
    blendModel: false,
  }
}

/** Clears active inertializer state and tracked velocities (e.g. on teleport, snap, or return after visibility gap). */
export function resetPoseInertializer(inert: PoseInertializer): void {
  inert.pending = false
  inert.active = false
  inert.elapsed = 0
  inert.duration = 0
  inert.mask = null
  inert.followThrough = null
  inert.blendModel = false
  inert.hasVelocity = false
  inert.lastVelT.fill(0)
  inert.lastVelR.fill(0)
  inert.lastVelS.fill(0)
}

/** Computes shortest-arc `log(from * conj(to))` as an `so(3)` rotation vector `(theta * axis)` with `theta in [0, pi]`. */
export function quatLogDelta(
  fromR: Float32Array,
  toR: Float32Array,
  o4: number,
  out: Float32Array,
  o3: number,
): void {
  const fx = fromR[o4], fy = fromR[o4 + 1], fz = fromR[o4 + 2], fw = fromR[o4 + 3]
  const tx = toR[o4], ty = toR[o4 + 1], tz = toR[o4 + 2], tw = toR[o4 + 3]
  // dq = from * conj(to)
  let qx = fw * -tx + fx * tw + fy * -tz - fz * -ty
  let qy = fw * -ty - fx * -tz + fy * tw + fz * -tx
  let qz = fw * -tz + fx * -ty - fy * -tx + fz * tw
  let qw = fw * tw - fx * -tx - fy * -ty - fz * -tz
  const qLen = Math.hypot(qx, qy, qz, qw)
  if (!(qLen > 1e-7) || !Number.isFinite(qLen)) {
    out[o3] = 0; out[o3 + 1] = 0; out[o3 + 2] = 0
    return
  }
  const sign = qw < 0 ? -1 / qLen : 1 / qLen
  qx *= sign; qy *= sign; qz *= sign; qw *= sign
  const s = Math.hypot(qx, qy, qz)
  if (s <= 1e-6) {
    out[o3] = 0; out[o3 + 1] = 0; out[o3 + 2] = 0
    return
  }
  const theta = 2 * Math.atan2(s, qw)
  const k = theta / s
  out[o3] = qx * k
  out[o3 + 1] = qy * k
  out[o3 + 2] = qz * k
}

/** Applies `exp(rotVec) * baseR` into `outR` at `o4`, guaranteed unit length and finite. */
export function quatExpPreMul(
  rx: number,
  ry: number,
  rz: number,
  baseR: Float32Array,
  o4: number,
): void {
  const rawTheta = Math.hypot(rx, ry, rz)
  if (!(rawTheta > 1e-6) || !Number.isFinite(rawTheta)) return
  const theta = Math.min(Math.PI, rawTheta)
  const half = 0.5 * theta
  const k = Math.sin(half) / rawTheta
  const dx = rx * k, dy = ry * k, dz = rz * k, dw = Math.cos(half)
  const bx = baseR[o4], by = baseR[o4 + 1], bz = baseR[o4 + 2], bw = baseR[o4 + 3]
  const ox = dw * bx + dx * bw + dy * bz - dz * by
  const oy = dw * by - dx * bz + dy * bw + dz * bx
  const oz = dw * bz + dx * by - dy * bx + dz * bw
  const ow = dw * bw - dx * bx - dy * by - dz * bz
  const len = Math.hypot(ox, oy, oz, ow)
  if (len > 1e-7 && Number.isFinite(len)) {
    const inv = 1 / len
    baseR[o4] = ox * inv
    baseR[o4 + 1] = oy * inv
    baseR[o4 + 2] = oz * inv
    baseR[o4 + 3] = ow * inv
  }
}

/** Clamps scalar offset velocity `v0` so quintic decay preserves C1 momentum without wild overshoot. */
function clampInertialScalarVel(x0: number, v0: number, duration: number, maxAbsVel: number): number {
  if (!Number.isFinite(v0) || !Number.isFinite(x0) || duration <= 1e-4) return 0
  let v = Math.max(-maxAbsVel, Math.min(maxAbsVel, v0))
  const absX = Math.abs(x0)
  if (absX < 1e-5) {
    // Near zero initial offset: keep only gentle momentum so small jitter never creates a bump.
    const cap = Math.min(maxAbsVel, 0.25 / duration)
    return Math.max(-cap, Math.min(cap, v))
  }
  const prod = x0 * v
  if (prod < 0) {
    // Moving toward target: V in [-1.0, 0] keeps peak velocity <= 1.33/T with zero overshoot across chained limb bones.
    const maxToward = (1.0 * absX) / duration
    if (Math.abs(v) > maxToward) v = Math.sign(v) * maxToward
  } else if (prod > 0) {
    // Moving away from target: allow subtle momentum roll-over without flinging limbs through torso.
    const maxAway = (0.3 * absX) / duration
    if (Math.abs(v) > maxAway) v = Math.sign(v) * maxAway
  }
  return v
}

/**
 * Computes finite, clamped pose velocities `(curr - prev) / dt` into caller-supplied output buffers.
 * When `nodeTransScale` (model cells per joint-local unit for each node) is provided, `MAX_INERTIAL_TRANS_VEL`
 * is enforced in model cells/s and converted back to joint-local units/s.
 */
export function computePoseVelocity(
  nNodes: number,
  prevT: Float32Array,
  prevR: Float32Array,
  prevS: Float32Array,
  currT: Float32Array,
  currR: Float32Array,
  currS: Float32Array,
  dt: number,
  outVelT: Float32Array,
  outVelR: Float32Array,
  outVelS: Float32Array,
  nodeTransScale?: Float32Array | null,
): boolean {
  if (!(dt > 1e-4) || !Number.isFinite(dt)) {
    outVelT.fill(0)
    outVelR.fill(0)
    outVelS.fill(0)
    return false
  }
  const invDt = 1 / dt
  for (let i = 0; i < nNodes; i++) {
    const o3 = i * 3
    const o4 = i * 4
    const localScale = nodeTransScale ? Math.max(1e-4, nodeTransScale[i]) : 1
    const maxLocalVel = MAX_INERTIAL_TRANS_VEL / localScale
    const tx = (currT[o3] - prevT[o3]) * invDt
    const ty = (currT[o3 + 1] - prevT[o3 + 1]) * invDt
    const tz = (currT[o3 + 2] - prevT[o3 + 2]) * invDt
    outVelT[o3] = Number.isFinite(tx) ? Math.max(-maxLocalVel, Math.min(maxLocalVel, tx)) : 0
    outVelT[o3 + 1] = Number.isFinite(ty) ? Math.max(-maxLocalVel, Math.min(maxLocalVel, ty)) : 0
    outVelT[o3 + 2] = Number.isFinite(tz) ? Math.max(-maxLocalVel, Math.min(maxLocalVel, tz)) : 0

    const sx = (currS[o3] - prevS[o3]) * invDt
    const sy = (currS[o3 + 1] - prevS[o3 + 1]) * invDt
    const sz = (currS[o3 + 2] - prevS[o3 + 2]) * invDt
    outVelS[o3] = Number.isFinite(sx) ? Math.max(-MAX_INERTIAL_SCALE_VEL, Math.min(MAX_INERTIAL_SCALE_VEL, sx)) : 0
    outVelS[o3 + 1] = Number.isFinite(sy) ? Math.max(-MAX_INERTIAL_SCALE_VEL, Math.min(MAX_INERTIAL_SCALE_VEL, sy)) : 0
    outVelS[o3 + 2] = Number.isFinite(sz) ? Math.max(-MAX_INERTIAL_SCALE_VEL, Math.min(MAX_INERTIAL_SCALE_VEL, sz)) : 0

    quatLogDelta(currR, prevR, o4, outVelR, o3)
    const rx = outVelR[o3] * invDt, ry = outVelR[o3 + 1] * invDt, rz = outVelR[o3 + 2] * invDt
    const mag = Math.hypot(rx, ry, rz)
    if (mag > MAX_INERTIAL_ANG_VEL) {
      const s = MAX_INERTIAL_ANG_VEL / mag
      outVelR[o3] = rx * s; outVelR[o3 + 1] = ry * s; outVelR[o3 + 2] = rz * s
    } else if (Number.isFinite(mag)) {
      outVelR[o3] = rx; outVelR[o3 + 1] = ry; outVelR[o3 + 2] = rz
    } else {
      outVelR[o3] = 0; outVelR[o3 + 1] = 0; outVelR[o3 + 2] = 0
    }
  }
  return true
}

/** Records frame-to-frame displayed local pose velocities for C1-continuous inertialization on future transitions. */
export function recordPoseVelocity(
  inert: PoseInertializer,
  prevT: Float32Array,
  prevR: Float32Array,
  prevS: Float32Array,
  currT: Float32Array,
  currR: Float32Array,
  currS: Float32Array,
  dt: number,
  nodeTransScale?: Float32Array | null,
): void {
  inert.hasVelocity = computePoseVelocity(
    inert.nNodes,
    prevT,
    prevR,
    prevS,
    currT,
    currR,
    currS,
    dt,
    inert.lastVelT,
    inert.lastVelR,
    inert.lastVelS,
    nodeTransScale,
  )
}

/**
 * Arms an inertialized transition from the last displayed pose (`outT/R/S`) and velocity (`lastVelT/R/S`).
 * The offset against the incoming target pose is committed once the target pose is sampled on the same frame.
 */
export function requestPoseInertialize(
  inert: PoseInertializer,
  outT: Float32Array,
  outR: Float32Array,
  outS: Float32Array,
  duration: number,
  mask: Uint8Array | null = null,
  blendModel = false,
): void {
  if (!(duration > 1e-4)) return
  // If a full-body transition is already active (or pending), preserve whole-body continuity and remaining duration.
  if ((inert.active || inert.pending) && inert.mask === null) {
    const remaining = inert.pending ? inert.duration : Math.max(0, inert.duration - inert.elapsed)
    if (mask !== null) duration = Math.max(duration, remaining)
    mask = null
  }
  inert.srcT.set(outT)
  inert.srcR.set(outR)
  inert.srcS.set(outS)
  if (inert.hasVelocity) {
    inert.srcVelT.set(inert.lastVelT)
    inert.srcVelR.set(inert.lastVelR)
    inert.srcVelS.set(inert.lastVelS)
  } else {
    inert.srcVelT.fill(0)
    inert.srcVelR.fill(0)
    inert.srcVelS.fill(0)
  }
  inert.duration = duration
  inert.elapsed = 0
  inert.mask = mask
  inert.followThrough = null
  inert.blendModel = blendModel
  inert.pending = true
}

/**
 * Commits a pending inertializer against the freshly evaluated target pose `targetT/R/S` and optional incoming
 * target velocities (`targetVelT/R/S`, used so `displayed'(0) = target'(0) + off'(0) = srcVel` holds for moving
 * targets too). Angular velocities are mapped via `R(exp(offR))` to match `exp(offR(t)) * targetR(t)`.
 */
export function commitPoseInertializer(
  inert: PoseInertializer,
  targetT: Float32Array,
  targetR: Float32Array,
  targetS: Float32Array,
  targetVelT: Float32Array | null = null,
  targetVelR: Float32Array | null = null,
  targetVelS: Float32Array | null = null,
  nodeTransScale: Float32Array | null = null,
): void {
  if (!inert.pending) return
  const n = inert.nNodes
  const dur = Math.max(1e-4, inert.duration)
  const mask = inert.mask
  const { srcT, srcR, srcS, srcVelT, srcVelR, srcVelS, offT, velT, offR, velR, offS, velS } = inert

  for (let i = 0; i < n; i++) {
    const o3 = i * 3
    const o4 = i * 4
    if (mask && !mask[i]) {
      offT[o3] = 0; offT[o3 + 1] = 0; offT[o3 + 2] = 0
      velT[o3] = 0; velT[o3 + 1] = 0; velT[o3 + 2] = 0
      offR[o3] = 0; offR[o3 + 1] = 0; offR[o3 + 2] = 0
      velR[o3] = 0; velR[o3 + 1] = 0; velR[o3 + 2] = 0
      offS[o3] = 0; offS[o3 + 1] = 0; offS[o3 + 2] = 0
      velS[o3] = 0; velS[o3 + 1] = 0; velS[o3 + 2] = 0
      continue
    }

    const localScale = nodeTransScale ? Math.max(1e-4, nodeTransScale[i]) : 1
    const maxLocalTransVel = MAX_INERTIAL_TRANS_VEL / localScale
    for (let k = 0; k < 3; k++) {
      const dt0 = srcT[o3 + k] - targetT[o3 + k]
      offT[o3 + k] = Number.isFinite(dt0) ? dt0 : 0
      const relVT = srcVelT[o3 + k] - (targetVelT ? targetVelT[o3 + k] : 0)
      velT[o3 + k] = clampInertialScalarVel(offT[o3 + k], relVT, dur, maxLocalTransVel)

      const ds0 = srcS[o3 + k] - targetS[o3 + k]
      offS[o3 + k] = Number.isFinite(ds0) ? ds0 : 0
      const relVS = srcVelS[o3 + k] - (targetVelS ? targetVelS[o3 + k] : 0)
      velS[o3 + k] = clampInertialScalarVel(offS[o3 + k], relVS, dur, MAX_INERTIAL_SCALE_VEL)
    }

    quatLogDelta(srcR, targetR, o4, offR, o3)
    const angMag = Math.hypot(offR[o3], offR[o3 + 1], offR[o3 + 2])
    let vrx = srcVelR[o3], vry = srcVelR[o3 + 1], vrz = srcVelR[o3 + 2]
    if (targetVelR) {
      // For `q(t) = exp(r(t)) * q_tgt(t)`, spatial angular velocity at t=0 satisfies `w_out = w_r + R(exp(r0)) * w_tgt`.
      const twx = targetVelR[o3], twy = targetVelR[o3 + 1], twz = targetVelR[o3 + 2]
      if (angMag > 1e-6) {
        const ax = offR[o3] / angMag, ay = offR[o3 + 1] / angMag, az = offR[o3 + 2] / angMag
        const cosA = Math.cos(angMag), sinA = Math.sin(angMag)
        const dotA = ax * twx + ay * twy + az * twz
        const cx = ay * twz - az * twy, cy = az * twx - ax * twz, cz = ax * twy - ay * twx
        const rwX = twx * cosA + cx * sinA + ax * dotA * (1 - cosA)
        const rwY = twy * cosA + cy * sinA + ay * dotA * (1 - cosA)
        const rwZ = twz * cosA + cz * sinA + az * dotA * (1 - cosA)
        vrx -= rwX; vry -= rwY; vrz -= rwZ
      } else {
        vrx -= twx; vry -= twy; vrz -= twz
      }
    }
    // Map spatial relative angular velocity `w_r` into exact `so(3)` coordinate rate `dr/dt = J_l^{-1}(offR) * w_r`
    // (singularity-free across all `angMag in [0, pi]`).
    if (angMag > 1e-4 && (vrx !== 0 || vry !== 0 || vrz !== 0)) {
      const rx = offR[o3], ry = offR[o3 + 1], rz = offR[o3 + 2]
      const half = 0.5 * angMag
      const cotHalf = Math.cos(half) / Math.max(1e-6, Math.sin(half))
      const c2 = (1 - half * cotHalf) / (angMag * angMag)
      const c1x = ry * vrz - rz * vry
      const c1y = rz * vrx - rx * vrz
      const c1z = rx * vry - ry * vrx
      const c2x = ry * c1z - rz * c1y
      const c2y = rz * c1x - rx * c1z
      const c2z = rx * c1y - ry * c1x
      vrx = vrx - 0.5 * c1x + c2 * c2x
      vry = vry - 0.5 * c1y + c2 * c2y
      vrz = vrz - 0.5 * c1z + c2 * c2z
    }
    const vMag = Math.hypot(vrx, vry, vrz)
    if (vMag > 1e-6 && Number.isFinite(vMag)) {
      if (angMag > 1e-5) {
        // Clamp tangential and radial components cleanly in so(3) to preserve smooth arc momentum without spin-outs.
        const ax = offR[o3] / angMag, ay = offR[o3 + 1] / angMag, az = offR[o3 + 2] / angMag
        const along = vrx * ax + vry * ay + vrz * az
        const alongClamped = clampInertialScalarVel(angMag, along, dur, MAX_INERTIAL_ANG_VEL)
        const px = vrx - along * ax, py = vry - along * ay, pz = vrz - along * az
        const pMag = Math.hypot(px, py, pz)
        const pCap = Math.min(MAX_INERTIAL_ANG_VEL, (0.5 * angMag) / dur)
        const pScale = pMag > pCap && pMag > 1e-6 ? pCap / pMag : 1
        vrx = ax * alongClamped + px * pScale
        vry = ay * alongClamped + py * pScale
        vrz = az * alongClamped + pz * pScale
      } else {
        const cap = Math.min(MAX_INERTIAL_ANG_VEL, 0.3 / dur)
        if (vMag > cap) {
          const s = cap / vMag
          vrx *= s; vry *= s; vrz *= s
        }
      }
      velR[o3] = vrx; velR[o3 + 1] = vry; velR[o3 + 2] = vrz
    } else {
      velR[o3] = 0; velR[o3 + 1] = 0; velR[o3 + 2] = 0
    }
  }

  inert.pending = false
  inert.active = true
}

/**
 * Evaluates the C1 cubic Hermite inertialization basis (`h0(0)=1, h1'(0)=1, h0(1)=h0'(1)=h1(1)=h1'(1)=0`,
 * minimum peak velocity `<= 1.5/T` with zero overshoot) and applies the decaying residual offset onto `localT/R/S`
 * in place. Returns normalized progress `u in [0, 1]`.
 */
export function stepPoseInertializer(
  inert: PoseInertializer,
  dt: number,
  localT: Float32Array,
  localR: Float32Array,
  localS: Float32Array,
): number {
  if (!inert.active) return 1
  const dur = Math.max(1e-4, inert.duration)
  inert.elapsed += dt
  const u = Math.min(1, inert.elapsed / dur)
  if (u >= 1) {
    inert.active = false
    inert.blendModel = false
    return 1
  }
  const u2 = u * u
  const u3 = u2 * u
  const body = 1 - 3 * u2 + 2 * u3
  const bodyVel = (u - 2 * u2 + u3) * dur
  const v = Math.min(1, 2 * u)
  const legs = 1 - v*v * (3 - 2*v)
  const legVel = v * (1 - v) * (1 - v) * dur * 0.5

  const n = inert.nNodes
  const mask = inert.mask
  const { offT, velT, offR, velR, offS, velS } = inert
  for (let i = 0; i < n; i++) {
    if (mask && !mask[i]) continue
    const plant = inert.followThrough && !inert.followThrough[i]
    const h0 = plant ? legs : body
    const h1T = plant ? legVel : bodyVel
    const o3 = i * 3
    const o4 = i * 4
    // The recorded hip translation carries the body's weight. Let it
    // rise out of the last step over the full blend, as the arms settle.
    localT[o3] += offT[o3] * body + velT[o3] * bodyVel
    localT[o3 + 1] += offT[o3 + 1] * body + velT[o3 + 1] * bodyVel
    localT[o3 + 2] += offT[o3 + 2] * body + velT[o3 + 2] * bodyVel

    // Preserve authored negative scales (e.g. mirrored GLB X-scale = -1) while keeping scales away from zero.
    for (let k = 0; k < 3; k++) {
      const sv = localS[o3 + k] + offS[o3 + k] * h0 + velS[o3 + k] * h1T
      localS[o3 + k] = Math.abs(sv) < 1e-4 ? (sv < 0 || (sv === 0 && localS[o3 + k] < 0) ? -1e-4 : 1e-4) : sv
    }

    const rx = offR[o3] * h0 + velR[o3] * h1T
    const ry = offR[o3 + 1] * h0 + velR[o3 + 1] * h1T
    const rz = offR[o3 + 2] * h0 + velR[o3 + 2] * h1T
    quatExpPreMul(rx, ry, rz, localR, o4)
  }
  return u
}

// ── Continuous damped foot-ground & slope IK filter (eliminates the 1-frame walk->stop knee/hip snap) ──

export interface FootGroundFilterState {
  footOffL: number
  footOffR: number
  hipOff: number
  lastGroundY: number
  hasFootGround: boolean
}

function dampSingleFootOffset(
  cur: number,
  raw: number,
  groundDelta: number,
  lift: number,
  kUp: number,
  kDown: number,
): number {
  if (raw >= cur) {
    const next = cur + (raw - cur) * kUp
    const solidFloor = Math.min(raw, groundDelta - lift)
    if (solidFloor > cur) return Math.max(next, solidFloor - CURB_PENETRATION_SLACK)
    return next
  }
  return cur + (raw - cur) * kDown
}

/**
 * Updates smoothed per-foot & hip vertical ground offsets continuously across BOTH locomotion and stop/idle.
 * Never hard-snaps when `walking` drops to 0 (only initializes immediately on first frame, teleport, or explicit snap).
 * Enforces a solid-ground non-penetration floor (`groundDelta - lift - CURB_PENETRATION_SLACK`) only when the shoe
 * would otherwise sink into solid stone, while smoothly damping all non-penetrating upward, downward, and hip motion.
 */
export function stepDampedFootOffsets(
  state: FootGroundFilterState,
  rawL: number,
  rawR: number,
  rawHip: number,
  groundDeltaL: number,
  groundDeltaR: number,
  liftL: number,
  liftR: number,
  py: number,
  scale: number,
  dt: number,
  maxDrop: number,
  snapImmediate: boolean,
  teleported: boolean,
): void {
  if (!state.hasFootGround || snapImmediate || teleported) {
    state.footOffL = rawL
    state.footOffR = rawR
    state.hipOff = rawHip
    state.lastGroundY = py
    state.hasFootGround = true
    return
  }

  const invScale = scale > 1e-4 ? 1 / scale : 1
  const dpy = (py - state.lastGroundY) * invScale
  // Exponential damping rates (s^-1), multiplying `safeDt` in seconds (not per-frame weights).
  const safeDt = dt > 0 && Number.isFinite(dt) ? dt : 0
  const kDown = 1 - Math.exp(-safeDt * 18) // 18 s^-1 downward settle rate
  const kUp = 1 - Math.exp(-safeDt * 22) // 22 s^-1 upward curb-clearance rate
  const kHip = 1 - Math.exp(-safeDt * 14) // 14 s^-1 hip vertical settle rate

  const curL = Math.max(-maxDrop, Math.min(maxDrop, state.footOffL - dpy))
  const curR = Math.max(-maxDrop, Math.min(maxDrop, state.footOffR - dpy))
  const curHip = Math.max(-maxDrop, Math.min(maxDrop, state.hipOff - dpy))

  state.footOffL = dampSingleFootOffset(curL, rawL, groundDeltaL, liftL, kUp, kDown)
  state.footOffR = dampSingleFootOffset(curR, rawR, groundDeltaR, liftR, kUp, kDown)
  state.hipOff = curHip + (rawHip - curHip) * kHip
  state.lastGroundY = py
  state.hasFootGround = true
}
