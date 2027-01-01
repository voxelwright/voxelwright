// People (#218). Everyone in the world, person, agent or resident, is one figure: boxes of cells
// half the world's size (5 cm: a face and a hand need them), jointed at hip, knee, shoulder, elbow
// and neck. A figure is never cells of the world, so the rays do not see it: all the figures in
// sight are drawn in one call over the marched picture, tested against its depth, lit as the world
// is lit (the sun through the sun's maps, the sky, the street lamps by the town's rule) and each
// with its shadow laid on the ground under it. `figure` is the one place that says what a person
// looks like and how one moves.
import type { ClimbHands } from './car-climb.ts'
import type { CarSeat, CarSide } from './car-entry.ts'
import { DEPTH, FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { BUDGET } from './bay.ts'
import { BONE, type RagdollRenderPose } from './ragdoll-bridge.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import { GLOBALS, LIGHT, SUNLIT, VELOCITY_FORMAT, type Marcher, type OverlayTemporal, type View } from './march.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import { CHANNELS, play, type Channel, type Move } from './moves.ts'
import { CARRIED, OWN, WORN, named, type Extra, type Look, type Part } from './wear.ts'
import { chance, residents, type Land, type Resident, type Shock } from './residents.ts'
import { signPainter, type SignPainter } from './sign-paint.ts'
import type { CharacterRenderer } from './character-renderer.ts'
import type { EyeView, NearEye } from './character-renderer.ts'
import type { SfSpecialistSkin } from './sf-resident-roster.ts'
import {
  WEAPON_GLB_VERTEX_FLOATS,
  WEAPON_VERTEX_FLOATS,
  parseWeaponGlb,
  syncWeaponMuzzle,
  learnWeaponBoxes,
  type WeaponMesh,
  type WeaponMount,
} from './weapon-mesh.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'
import type { Carried } from './decks.ts'
import type { Hold, TakeName } from './traverse.ts'
import { drawGhosts, farFrom, GHOST_WGSL, type GhostDraw, ghostPhase, IN_HAND } from './ghost-look.ts'

/** One person, as whoever draws them is told. Lengths are the world's finest cells (10 cm). */
/** How near the eye someone else may come and still be drawn, cells: a body's nearest part closer than this is not. */
const NEAR_EYE = 14
/** How near the eye those are whom `People.drewClose` knows of, cells: the eye's own way behind a runner, and a little beyond them. */
const CLOSE_DRAWN = 90
/** How far from where they are said to be they may be drawn and still be drawn there, cells. */
const DRAWN_THERE = 3
/** How near the eye a body's nearest part is, cells: a lying body's (`ragdollPose`) by its limbs, a standing one's by the line from its feet to its head. */
function nearEye(p: Person, eye: readonly number[]): number {
  const limbs = p.ragdollPose?.limbs
  if (limbs?.length) {
    let d = Infinity
    for (const l of limbs) if (l.visible) d = Math.min(d, Math.hypot(l.com[0] - eye[0], l.com[1] - eye[1], l.com[2] - eye[2]))
    return d
  }
  const tall = 18 * (1 - (p.down ?? 0) * 0.8), up = Math.max(0, Math.min(tall, eye[1] - p.at[1]))
  return Math.hypot(p.at[0] - eye[0], p.at[1] + up - eye[1], p.at[2] - eye[2])
}

/** Weapon equip/holster/swap transition kind driven by `combat-spells.ts` and played by `character-anim.ts`. */
export type WeaponTransitionKind =
  | 'pistolDraw'
  | 'rifleDraw'
  | 'pistolHolster'
  | 'rifleHolster'
  | 'pistolSwap'
  | 'rifleToPistol'
  | 'pistolToRifle'

/** Shared weapon animation family classification (single owner for `combat-spells.ts` and `character-anim.ts`). */
export type WeaponAnimFamily = 'pistol2h' | 'pistol1h' | 'rifle' | 'other'

export function weaponAnimFamilyOf(tool: string | null | undefined): WeaponAnimFamily {
  if (!tool) return 'other'
  if (tool === 'sixSeven' || tool === 'deagle') return 'pistol2h'
  if (tool === 'pistol' || tool === 'mac10' || tool === 'grapple') return 'pistol1h'
  if (tool === 'ak47' || tool === 'rifle' || tool === 'awp' || tool === 'rocket' || tool === 'laser') return 'rifle'
  return 'other'
}

export const isPistolAnimTool = (tool: string | null | undefined): boolean => {
  const f = weaponAnimFamilyOf(tool)
  return f === 'pistol2h' || f === 'pistol1h'
}

export const isRifleAnimTool = (tool: string | null | undefined): boolean => weaponAnimFamilyOf(tool) === 'rifle'

/** Live combat/weapon animation state for a `Person` (upper-body or full-body skinned clips + prop timing). */
export interface PersonWeaponAnim {
  readonly tool: string | null
  readonly ads: boolean
  readonly fireAge: number
  readonly fireSeq?: number
  /** How far a reload has come, 0 to 1, while there is one (weapon-hold.ts draws it). */
  readonly reload?: number
  readonly transition?: {
    readonly kind: WeaponTransitionKind
    readonly t: number
    readonly duration: number
    readonly prevTool: string | null
  } | null
}

export interface WeaponAnimTrackerStep {
  readonly anim: PersonWeaponAnim | null
  /** True when a skinned character is holstering and should keep showing the outgoing carry prop. */
  readonly holsterCarryTool: string | null
  /** Outgoing tool to display for the first 45% of a swap transition, or `null` to display the current tool. */
  readonly swapCarryTool: string | null
}

/**
 * Pure, testable state machine tracking weapon draw/holster/swap transitions and shot re-triggers (`fireSeq`).
 * Used by `combat-spells.ts` (`syncWeapon`) and exercised directly in `engine/test/character-skin.mjs`.
 */
export function createWeaponAnimTracker() {
  let prevTool: string | null = null
  let transition: { kind: WeaponTransitionKind; t: number; duration: number; prevTool: string | null } | null = null
  let fireSeq = 0
  let prevFireAge = Infinity

  const startTransition = (from: string | null, to: string | null): void => {
    let kind: WeaponTransitionKind | null = null
    let duration = 0.85
    const fromP = isPistolAnimTool(from), toP = isPistolAnimTool(to)
    const fromR = isRifleAnimTool(from), toR = isRifleAnimTool(to)
    if (!fromP && !fromR && toP) { kind = 'pistolDraw'; duration = 0.85 }
    else if (!fromP && !fromR && toR) { kind = 'rifleDraw'; duration = 0.95 }
    else if (fromP && !toP && !toR) { kind = 'pistolHolster'; duration = 0.85 }
    else if (fromR && !toP && !toR) { kind = 'rifleHolster'; duration = 0.95 }
    else if (fromP && toP) { kind = 'pistolSwap'; duration = 0.90 }
    else if (fromR && toP) { kind = 'rifleToPistol'; duration = 1.00 }
    else if (fromP && toR) { kind = 'pistolToRifle'; duration = 1.00 }
    else if (fromR && toR) { kind = 'rifleDraw'; duration = 0.95 }
    transition = kind ? { kind, t: 0, duration, prevTool: from } : null
  }

  return {
    reset(): void {
      prevTool = null
      transition = null
      prevFireAge = Infinity
    },
    step(args: {
      readonly tool: string | null
      readonly fireAge: number
      readonly ads: boolean
      readonly dt: number
      readonly hasSkinnedPlayer: boolean
      /** How far the reload has come, 0 to 1, or undefined when there is none. */
      readonly reload?: number
    }): WeaponAnimTrackerStep {
      const { tool, fireAge, ads, dt, hasSkinnedPlayer, reload } = args
      const toolChanged = tool !== prevTool
      if (toolChanged) {
        startTransition(prevTool, tool)
        prevTool = tool
        // Baseline `prevFireAge` to the incoming weapon's existing `fireAge` rather than `Infinity` so
        // re-equipping the last-fired weapon never counts as a fresh shot and never cancels its draw clip!
        prevFireAge = fireAge
      }
      if (transition) {
        transition.t += dt
        if (transition.t >= transition.duration) transition = null
      }
      if (!tool) {
        if (
          hasSkinnedPlayer &&
          transition &&
          (transition.kind === 'pistolHolster' || transition.kind === 'rifleHolster')
        ) {
          const frac = transition.t / Math.max(0.05, transition.duration)
          return {
            anim: { tool: null, ads: false, fireAge: Infinity, fireSeq, transition: { ...transition } },
            holsterCarryTool: frac < 0.62 ? transition.prevTool : null,
            swapCarryTool: null,
          }
        }
        return { anim: null, holsterCarryTool: null, swapCarryTool: null }
      }
      if (
        !toolChanged &&
        Number.isFinite(fireAge) &&
        (fireAge < prevFireAge - 0.02 || (fireAge < 0.08 && prevFireAge > 0.12))
      ) {
        fireSeq++
        // Firing immediately cancels any in-progress draw/swap transition so trigger response stays crisp.
        transition = null
      }
      prevFireAge = fireAge
      const swapCarryTool =
        transition &&
        transition.prevTool &&
        (transition.kind === 'pistolSwap' || transition.kind === 'rifleToPistol' || transition.kind === 'pistolToRifle') &&
        transition.t / Math.max(0.05, transition.duration) < 0.45
          ? transition.prevTool
          : null
      return {
        anim: {
          tool,
          ads,
          fireAge,
          fireSeq,
          ...(reload === undefined ? {} : { reload }),
          transition: transition ? { ...transition } : null,
        },
        holsterCarryTool: null,
        swapCarryTool,
      }
    },
  }
}

/** Shared town block & street-lamp evaluation helpers (single owner for `people.ts` and `characters.ts`). */
export const PEOPLE_LAMPLIGHT_WGSL = /* wgsl */ `
// xyz is the direction moment of the same lamps, for grazing highlights on cloth and hair.
fn lampField(at: vec3f, n: vec3f, feet: f32) -> vec4f {
  var moment = vec3f(0.0);
  let block = u.block + at.xz;
  var pool = 0.0;
  for (var k = 0; k < 9; k++) {
    let lamp = array<vec2f, 9>(vec2f(23.0, 9.0), vec2f(131.0, 23.0), vec2f(9.0, 117.0), vec2f(117.0, 131.0), vec2f(369.0, 35.0), vec2f(673.0, 105.0), vec2f(977.0, 35.0), vec2f(35.0, 361.0), vec2f(105.0, 581.0))[k];
    var to = lamp - block;
    to -= round(to / vec2f(1280.0, 800.0)) * vec2f(1280.0, 800.0);
    let line = vec3f(to.x, 68.0 - (at.y - feet), to.y);
    let dir = normalize(line);
    let weight = 1.0 / (1.0 + dot(to, to) / 6400.0);
    pool += (0.25 + 0.75 * max(dot(n, dir), 0.0)) * weight;
    moment += dir * weight * weight;
  }
  return vec4f(moment, pool);
}

fn lamplight(at: vec3f, n: vec3f, feet: f32) -> f32 {
  return lampField(at, n, feet).w;
}
`

/** Whether the eye is within the town's street-lamp grid (3.5 km from start, matching `march.ts` `lit`). */
export function isTownEye(eyeX: number, eyeZ: number): boolean {
  return Math.hypot((Math.floor(eyeX / 1280) + 0.5) * 1280 - 700, (Math.floor(eyeZ / 800) + 0.5) * 800 - 4070) < 35000
}

/** World-space foot contacts for a step with a planted support. */
export interface FootPlants {
  /** The last component is swing progress above the local slope, zero while planted. */
  readonly left: readonly [x: number, y: number, z: number, swing: number]
  readonly right: readonly [x: number, y: number, z: number, swing: number]
  readonly weight: number
}

/** Active physical car-entry skeletal clip phase (#1279), played directly from `car_open` / `car_pull` / `car_enter`. */
export interface PersonCarEntryAnim {
  /** Shoe contacts on the ground during the step around the door. */
  readonly steps?: FootPlants
  /** Grip on the other actor's forearm after both skeletons are evaluated. */
  readonly brace?: { readonly seed: number; readonly weight: number }
  /** Palm contact in absolute world cells, including when the view origin shifts. */
  /** `elbow`: which way the elbow keeps as the hand holds there (a direction in the world), away from what it holds. */
  readonly grip?: { hand: 'left' | 'right'; at: readonly [number, number, number]; weight: number; elbow?: readonly [number, number, number] }
  /** `climb`: over from the seat beside the driver's to the wheel (`car-climb.ts`), or back. */
  readonly phase: 'open' | 'pull' | 'enter' | 'climb'
  /** The seat they are bound for or come from, and the side of the car they use. Left out: the driver's, from the left. */
  readonly seat?: CarSeat
  readonly side?: CarSide
  /** How far over they have climbed (0..1), how far the seats are apart and how much room there is above a seat's floor (cells), and where the hands are. */
  readonly climb?: ClimbHands & { readonly u: number; readonly over: number; readonly room: number }
  readonly t: number
  readonly duration: number
  /** 0..1 smooth blend from standing root scale/height into `inCar` cabin-fitted scale/yLift during `enter`. */
  readonly seatBlend?: number
}

// A runner can lose motor contact for a few ticks descending steps. Check
// for ground within 20 cm under the body or a trailing foot (60 cm back,
// up to two steps higher). An echoed reference is no evidence of ground.
function nearRunningGround(p: Person): boolean {
  if (!p.running || !p.footGround) return false
  const [x, y, z] = p.at
  const gap = y - p.footGround(x, z, y)
  if (!(gap > 0 && gap <= 4)) return false
  if (gap <= 2) return true
  const behind = y - p.footGround(x - 6 * Math.sin(p.yaw), z + 6 * Math.cos(p.yaw), y)
  return behind > 0 && behind <= 2 && gap - behind <= 2
}

/** World cells. Only full ambient strength denotes a supporting tread. */
export interface ShoeContact { x: number; y: number; z: number; radius: number; ambient: number }
export interface ShoeContacts {
  known: boolean; left: ShoeContact; right: ShoeContact
  /** Ground under the displayed root. A finite y permits a grounded strip. */
  sun: boolean; grounded: boolean; x: number; y: number; z: number; offMap: boolean
}

export interface Person {
  /** How far they are gone into passive mode, 0 to 1 (ghost-look.ts): they and what is in their hand are drawn see-through. */
  ghost?: number
  ragdollPose?: RagdollRenderPose
  /** A player's own colour, which their name is written in (rules/player-colour.ts). */
  colour?: string
  /** Where the feet are. */
  at: readonly [number, number, number]
  /** Which way they face: 0 is north (-z), a quarter turn is east. */
  yaw: number
  /** The turn from their own upright to the world's (x, y, z, w), about the feet: someone whose down is not the world's stands on a wall by it. Left alone they stand as the world does. */
  frame?: readonly [number, number, number, number]
  /** Who they are to look at: build, clothes and colours all come of this number. */
  seed: number
  /** Which one they are, the same from picture to picture and no one else's (a player's `by`): two players of one name have one `seed`. Left out, their plate is known by seed and name. */
  who?: string
  /** A local or promoted San Francisco resident that can use the city's shared character roster. */
  sfResident?: boolean
  /** A uniform or work outfit for a San Francisco role. */
  sfSpecialist?: SfSpecialistSkin
  /** What was chosen for them in place of what the number gives (a rule's actor, #264). */
  look?: Look
  /** How far through a pair of steps they are, in turns. Left alone they stand. */
  stride?: number
  /** How much of a walk it is, 0 standing to 1 walking: the legs and arms swing by it. */
  walking?: number
  /** How much of that walk is a run, 0 to 1 (`runningAt` of its pace): a runner's stride is longer (`strideAt`). */
  running?: number
  /** How fast it is going, cells a second: the feet stay where they are put at that pace. Left out, it is taken from `running`, which cannot tell a fast run from a faster one. */
  pace?: number
  /** Speeds in cells per simulation second. The local motor can run at a different rate from the animation clock. */
  footMotion?: {
    readonly requested: number; readonly measured: number; readonly timeScale?: number
    /** Which way and how fast it is asked to go, along the world's x and z, and how quickly its speed can change (cells a second squared). */
    readonly goal?: readonly [number, number]; readonly quick?: number
  }
  /** What it is doing with its limbs (moves.ts): the move, how many seconds into it, and where it is aimed (the world's cells), if it is aimed. Laid over the walk or the standing. */
  move?: Doing
  /** The move it was in before this one, still running: this one takes over from it without a jump. */
  was?: Doing
  /** Whether an umbrella is up over them. */
  umbrella?: boolean
  /** The page's own body (person.ts), which keeps its own eye clear (its `NEAR`): it is not hidden for being near the eye. */
  own?: boolean
  /** Which way the head is turned from the body, radians to the right. */
  glance?: number
  /** Vertical camera/look pitch in radians (+up, -down) for layered spine/neck/head tracking. */
  lookPitch?: number
  /** 0 to 1: shrunk from something, arms over the head. */
  flinch?: number
  /** 0 standing to 1 lying on the ground. */
  down?: number
  /** Something struck them: how many seconds ago, and the way it pushed them (the world's axes). They reel that way and come upright again. */
  struck?: {
    t: number
    way: readonly [number, number, number]
    /** Impulse magnitude in cells/s when known (`>= 55` plays a full/upper hit stagger clip; lighter pushes reel directionally, #1131). */
    force?: number
    /** Monotonic hit counter so repeat blows inertialize smoothly instead of snapping `drivenTime` back to 0. */
    seq?: number
    steps?: FootPlants
    pronePhase?: number
    /** The planted left shoe in world cells when a driver has room only to turn. */
    catchAt?: readonly [number, number, number]
  }
  /** True when horizontal movement input is actively requested (defined even while crouched or strafing, independent of `footMotion`). */
  moveInput?: boolean
  /** What they hold up before them and look at (a phone), 0 to 1. */
  reading?: number
  /** World-space palm contacts for a two-handed prop, in cells. */
  carry?: { left: readonly [number, number, number]; right: readonly [number, number, number]; weight: number }
  /** Holding up a phone forward at eye/chest level to film something ahead, 0 to 1. */
  filming?: number
  /** The stopped taxi this pedestrian is watching or addressing. */
  robotaxiId?: number
  /** Seconds, for what a body does while it stands: it shifts and breathes. */
  time?: number
  /** How far a canopy over them is open, 0 (none) to 1 (`CHUTE`): it fills from folded to whole as it opens. */
  canopy?: number
  /** While a jetpack carries them: 0 hovering upright to 1 at cruise, lying along the way they fly (#2451). Absent while it is out. */
  jet?: number
  /** Where their character's palms, left and then right, hold a canopy's risers (cells from `at`; written by character-anim.ts): its lines end there. */
  risers?: Float64Array
  /** Their name, shown over their head, and what they are saying now, under it. Both are text someone typed: drawn as letters, nothing more. */
  name?: string
  says?: string
  /** Seated inside an enclosed vehicle cabin: uses automotive leg/torso posture, removes protruding outdoor gear, and fits within `cabinHeight`/`cabinHalfW`. */
  inCar?: boolean
  /** On their way into an enclosed car or out of it, and behind its shut door by now: for who is to be seen, not for how they move (`inCar` does that). */
  inCabin?: boolean
  /** In a car and not at its wheel (#2447): their hands are in their lap. */
  passenger?: boolean
  /** Available interior cabin height from floorpan top to roof lining (10 cm cells) when `inCar` is true. */
  cabinHeight?: number
  /** Available lateral clearance from seat center to the nearest door/glass wall (10 cm cells) when `inCar` is true. */
  cabinHalfW?: number
  /** Signed height of the cabin floorpan relative to `at` along the vehicle's local up axis (10 cm cells) when `inCar` is true. Defaults to 0 (`at` on the floorpan). */
  cabinFloorOffset?: number
  /** World-space right-hand attachment frame (12 floats: right[0..2], up[3..5], back[6..8], handR origin[9..11]), populated by `figure()`. */
  handR?: Float64Array
  /** The same where the hand is drawn somewhere else: a pistol that swings on the run (weapon-hold.ts). What is fired, and where from, goes by `handR`; flash and tracer are drawn from here. */
  handDrawn?: Float64Array
  /** World-space chest frame, filled as `handR` is: right, up, back, and where the upper spine is. What is worn on the back hangs from it (#2451). */
  chest?: Float64Array
  /** The page's own figure: whether the eye is close enough behind its head for the picture's near edge to cut it, and whether it is left out for that (near-eye.ts, #3165). */
  nearEye?: NearEye
  /** Whether a pack hangs from that chest: the arms are kept out of it then. */
  packed?: boolean
  /** Built-in combat prop attached to the same frame used for the muzzle and combat effects. */
  weaponMesh?: WeaponMesh
  /** Optional skinned character avatar id (`characters.ts`): draws the rigged mesh in place of procedural voxel boxes. */
  avatar?: string
  /** True while airborne / jumping (`person.ts` `off`), used by skinned character animation state selection. */
  aloft?: boolean
  /** True while crouching on foot (`person.ts` `crouching`), used by skinned character animation state selection. */
  crouching?: boolean
  /** Optional named move currently playing (`moves.ts` name, e.g. `'wave'`, `'drive'`, `'jump'`), for skinned clip matching. */
  moveName?: string
  /** Live weapon equip/aim/fire/swap state (`combat-spells.ts`) for skinned combat animations and held-prop visibility. */
  weaponAnim?: PersonWeaponAnim
  /** What is in their hand gives off light or has something hung from it (weapon-pose.ts `weaponWorks`), in the air too, where there is no `weaponAnim`. */
  handWorks?: boolean
  /** What the player's own body is climbing or going over (traverse.ts, #2498): the clip, how far into it, and where each hand holds (world cells). `at` is then where its feet would be if it stood. */
  climbing?: { readonly take: TakeName; readonly t: number; readonly left: Hold | null; readonly right: Hold | null }
  /** Somebody else's vault, as a shared world tells it (`figure-told.ts`). */
  vaulting?: { readonly t: number; readonly duration: number }
  /** Getting up off the ground (`person.ts`). `on`: how they lay; then the take ends standing where the body is (`character-rise.ts`). */
  gettingUp?: { readonly t: number; readonly duration: number; readonly on?: 'prone' | 'supine'; readonly lie?: readonly [number, number, number, number] }
  /** Active physical car-entry clip playback (`car-entry.ts`, #1279). */
  carEntry?: PersonCarEntryAnim
  /** How far what it stands on has carried it so far, a car's roof say (decks.ts, #2498): its own going is what is left. */
  carried?: Readonly<Carried>
  /** Scratch output borrowed only during the local character claim, when the fallback shadow is needed. */
  shoeContacts?: ShoeContacts
  /** Optional ground elevation sampler `(x, z, refY) -> feetY` (world cells) for per-foot grounding (#1078). */
  footGround?: ((x: number, z: number, refY?: number) => number) | null
  /** Optional explicit ground elevation (world cells) under the left and right feet (#1078). */
  footGroundL?: number
  footGroundR?: number
}

/** A move under way: how far in (seconds), and what it is aimed at. */
export interface Doing { move: Move; t: number; aim?: readonly [number, number, number] }

/** Floats a box: where its middle is, a number of its own; half its size, how big its cells are; two of its three axes with the height of the feet and what it is made as; its colour. */
export const EACH = 24
const MOST = 24_000
const MAX_PEOPLE_TEMPORAL = 2048
/** Floats of a box's last frame on the GPU: its middle and whether it is known, then its first two axes (#1682). */
const BOX_PREV_FLOATS = 12
/** What a box is made as: cloth is knit, skin is smooth, leather shines a little, screen glows cleanly at night. */
const CLOTH = 0, SKIN = 1, LEATHER = 2, HAIR = 3, SCREEN = 4

/** The floats of one held weapon's place in the vertex buffer: its hand frame, then how much of a ghost its holder is. */
const WEAPON_FRAME = 16
/** Where a point that stood still in the world was on the last picture, as a velocity. */
const STOOD_STILL = /* wgsl */ `
fn stoodStill(seen: vec3f, ghost: f32) -> vec2f {
  if (ghost <= 0.0 || u.hasPrevCam < 0.5) { return vec2f(2.0); }
  let now = project(seen);
  let was = u.prevViewProj * vec4f(seen + u.eye, 1.0);
  if (min(now.w, was.w) <= 1e-4) { return vec2f(2.0); }
  return (was.xy / was.w - now.xy / now.w) * vec2f(0.5, -0.5);
}
`
const CODE = /* wgsl */ `
struct U {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, lamps: f32,
  forward: vec3f, pad1: f32,
  // Where the anchor is in its block of the town (city.rs: 1280 cells by 800), for the street lamps.
  block: vec2f, ndcJitter: vec2f,
  hasPrevCam: f32, pad2: f32, pad3: f32, pad4: f32,
  prevViewProj: mat4x4f,
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> personPrev: array<vec4f>;
// Each box's own last frame (#1682): its middle (w 1 when known), and its first two axes. A limb's swing, a head's
// turn and a stride in place move boxes that the person's root does not.
@group(0) @binding(2) var<storage, read> boxPrev: array<vec4f>;
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
// Where the march looked through a pane of glass: what it lets through, and how far off it is (march.ts panes, #163).
@group(1) @binding(2) var panes: texture_2d<f32>;
@group(1) @binding(3) var<uniform> localLights: LocalLights;
${SUNLIT}
${LIGHT}
${localLightsEval()}
struct Out {
  @builtin(position) pos: vec4f,
  @location(0) q: vec3f,
  @location(1) @interpolate(flat) n: vec3f,
  @location(2) @interpolate(flat) c0: vec3f,
  @location(3) seen: vec3f,
  @location(4) @interpolate(flat) colour: vec4f,
  @location(5) @interpolate(flat) more: vec4f,
  @location(6) @interpolate(flat) c1: vec3f,
  @location(7) @interpolate(flat) half: vec3f,
  @location(8) @interpolate(flat) form: vec4f,
  @location(9) @interpolate(flat) personIdx: u32,
  @location(10) @interpolate(flat) boxIdx: u32,
}
const NEAR = 1.0;
const FAR = 100000.0;
fn project(world: vec3f) -> vec4f {
  let d = dot(world, u.forward);
  return vec4f(dot(world, u.right) / (u.tanHalf * u.aspect), dot(world, u.up) / u.tanHalf, NEAR, d);
}
@vertex fn vs(@builtin(vertex_index) v: u32, @builtin(instance_index) box: u32, @location(0) mid: vec4f, @location(1) half: vec4f, @location(2) c0: vec4f, @location(3) c1: vec4f, @location(4) colour: vec4f, @location(5) form: vec4f, @location(6) personIdx: u32) -> Out {
  let face = v / 6u;
  let corner = array<vec2f, 6>(vec2f(0, 0), vec2f(1, 0), vec2f(1, 1), vec2f(0, 0), vec2f(1, 1), vec2f(0, 1))[v % 6u] * 2.0 - 1.0;
  let axis = face >> 1u;
  let side = f32(face & 1u) * 2.0 - 1.0;
  var p = vec3f(0.0);
  var n = vec3f(0.0);
  if (axis == 0u) { p = vec3f(side, corner.x, corner.y * side); n = vec3f(side, 0.0, 0.0); }
  else if (axis == 1u) { p = vec3f(corner.x, side, -corner.y * side); n = vec3f(0.0, side, 0.0); }
  else { p = vec3f(corner.x, corner.y * side, side); n = vec3f(0.0, 0.0, side); }
  // What is drawn is the hull of the shape: a box narrowed at whichever end the shape is.
  let narrow = select(form.y, form.x, p.y > 0.0);
  // A shape's hull is half a cell bigger each way, so that no cell of it is cut by the hull.
  // How many pixels wide one of its cells is from here: under one, a shape is drawn as its hull alone.
  let sharp = half.w / (max(length(mid.xyz - u.eye), 1.0) * g.pixel);
  let carved = colour.a > 0.0 && sharp > 0.9;
  let hull = vec3f(p.x * narrow, p.y, p.z * narrow) * half.xyz + p * select(0.0, half.w * 0.5, carved);
  let c2 = cross(c0.xyz, c1.xyz);
  let world = mid.xyz + c0.xyz * hull.x + c1.xyz * hull.y + c2 * hull.z - u.eye;
  let clip = project(world);
  var out: Out;
  out.pos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  out.q = hull;
  out.n = n;
  out.seen = world;
  out.colour = vec4f(colour.rgb, select(0.0, colour.a, carved));
  // The cells' size, a number of the box's own, how high the feet are, what it is made as.
  out.more = vec4f(half.w, mid.w, c0.w, c1.w);
  out.c0 = c0.xyz;
  out.c1 = c1.xyz;
  out.half = half.xyz;
  out.form = form;
  out.personIdx = personIdx;
  out.boxIdx = box;
  return out;
}
fn hash3(c: vec3f) -> f32 {
  return fract(sin(dot(c, vec3f(12.9898, 78.233, 37.719))) * 43758.5453);
}
// By night, a figure's own light (#255): the fill from the eye's side (irradiance, as on its clothes; the brighter a
// colour the less of it, so a face, a white shirt or a red bag is not lit up), the cool light on its edges, and the
// sheen of hair (dark hair by night is its sheen, or a black hole where the head is).
const PEOPLE_NIGHT_FILL = vec3f(0.62, 0.64, 0.74);
const PEOPLE_NIGHT_EDGE = vec3f(0.040, 0.048, 0.066);
const PEOPLE_NIGHT_SHEEN = vec3f(0.012, 0.014, 0.020);
// The street lamps' light on a face: the same nine places a block as the town's rule and the marcher's (city.rs,
// march.ts lit), each lamp's head 68 cells over the ground.
${PEOPLE_LAMPLIGHT_WGSL}
// Whether a cell (its middle, from the shape's middle) is of the shape: a box whose cross-section is rounded by
// \`e\` (2 an ellipse, 4 a soft square, more a box), narrowed towards an end (top, bottom) and rounded off at
// each end over a share of its length (caps).
fn field(c: vec3f, half: vec3f, form: vec4f, e: f32) -> f32 {
  let v = clamp(c.y / half.y, -1.0, 1.0);
  var r = mix(form.y, form.x, v * 0.5 + 0.5);
  let top = form.z;
  let low = form.w;
  if (v > 1.0 - top) { let k = (v - 1.0 + top) / top; r *= sqrt(max(1.0 - k * k, 0.0)); }
  if (v < low - 1.0) { let k = (low - 1.0 - v) / low; r *= sqrt(max(1.0 - k * k, 0.0)); }
  let a = abs(c.xz) / max(half.xz * r, vec2f(0.0001));
  return pow(a.x, e) + pow(a.y, e);
}
struct Lit { @location(0) colour: vec4f, @builtin(frag_depth) depth: f32 }
struct LitVel { @location(0) colour: vec4f, @location(1) velocity: vec2f, @builtin(frag_depth) depth: f32 }
struct BodyEval { lit: Lit, seen: vec3f, local: vec3f }
fn evalBody(in: Out) -> BodyEval {
  let made = u32(in.more.w);
  let far = max(length(in.seen), 1.0);
  // Smooth screen-space IGN dissolve over the last 22 m before the 140 m street-people draw cutoff (REACH = 1400).
  if (far > 1180.0) {
    let distFade = 1.0 - smoothstep(1180.0, 1400.0, far);
    let ign = fract(52.9829189 * fract(dot(floor(in.pos.xy), vec2f(0.06711056, 0.00583715))));
    if (distFade <= 0.001 || ign > distFade) { discard; }
  }
  let rd = in.seen / far;
  let e = in.colour.a;
  let c2 = cross(in.c0, in.c1);
  var size = in.more.x;
  // How many pixels wide one of its cells is: under a few, the cells are not drawn, only their colour.
  let sharp = size / (far * g.pixel);
  var n = in.n;
  var at = in.q;
  var gone = 0.0;
  var round = vec3f(0.0);
  if (e > 0.0) {
    // A shape: the ray goes start cell to cell through the box until it meets one that is of the shape.
    let ld = vec3f(dot(rd, in.c0), dot(rd, in.c1), dot(rd, c2));
    let dir = select(ld, vec3f(0.00001), abs(ld) < vec3f(0.00001));
    let start = in.q + dir * (size * 0.002);
    // The cells are counted from the box's corner: a shape so many cells across ends on a cell's face.
    let low = start + in.half;
    var cell = floor(low / size);
    let way = sign(dir);
    let each = size / abs(dir);
    var next = ((cell + max(way, vec3f(0.0))) * size - low) / dir;
    var met = false;
    for (var k = 0; k < 72; k++) {
      let mid = (cell + 0.5) * size - in.half;
      if (any(abs(mid) > in.half + size)) { break; }
      if (field(mid, in.half, in.form, e) <= 1.0) { met = true; break; }
      if (next.x < next.y && next.x < next.z) { gone = next.x; next.x += each.x; cell.x += way.x; n = vec3f(-way.x, 0.0, 0.0); }
      else if (next.y < next.z) { gone = next.y; next.y += each.y; cell.y += way.y; n = vec3f(0.0, -way.y, 0.0); }
      else { gone = next.z; next.z += each.z; cell.z += way.z; n = vec3f(0.0, 0.0, -way.z); }
    }
    if (!met) { discard; }
    at = start + dir * gone;
    // Lit a little as the shape itself would be, not only as the cell's face is: the steps of a round limb then
    // read as one limb.
    let mid = (cell + 0.5) * size - in.half;
    let d = size * 0.5;
    let slope = vec3f(
      field(mid + vec3f(d, 0.0, 0.0), in.half, in.form, e) - field(mid - vec3f(d, 0.0, 0.0), in.half, in.form, e),
      field(mid + vec3f(0.0, d, 0.0), in.half, in.form, e) - field(mid - vec3f(0.0, d, 0.0), in.half, in.form, e),
      field(mid + vec3f(0.0, 0.0, d), in.half, in.form, e) - field(mid - vec3f(0.0, 0.0, d), in.half, in.form, e));
    let long = length(slope);
    if (long > 0.0001 && long < 1000.0) { round = slope / long; }
  }
  let seen = in.seen + rd * gone;
  let inside = at + in.half - n * (0.5 * size);
  let cell = floor(inside / size);
  let own = hash3(cell + vec3f(in.more.y * 91.0, in.more.y * 17.0, 3.0));
  var albedo = in.colour.rgb;
  // Each cell a shade of its own, and a seam between it and the next: knit. Skin is one piece.
  let wander = select(0.13, 0.04, made == ${SKIN}u);
  albedo *= 1.0 + wander * (own - 0.5) * clamp(sharp * 0.6, 0.0, 1.0);
  let f = fract((at + in.half) / size);
  let edge = min(f, 1.0 - f) + abs(n);
  let seam = 1.0 - smoothstep(0.0, 0.1, min(edge.x, min(edge.y, edge.z)));
  albedo *= 1.0 - seam * select(0.1, 0.04, made == ${SKIN}u) * clamp(sharp / 5.0 - 0.4, 0.0, 1.0);
  let soft = normalize(n + round * 1.2);
  let facing = normalize(in.c0 * soft.x + in.c1 * soft.y + c2 * soft.z);
  var direct = max(dot(facing, g.sun), 0.0);
  if (direct > 0.0) {
    let sunny = sunlit(seen + u.eye, facing, 0u);
    if (sunny >= 0.0) { direct *= sunny; }
  }
  // A body shades itself a little towards the feet and where it faces down.
  let open = clamp(0.62 + 0.03 * (seen.y + u.eye.y - in.more.z) + 0.2 * facing.y, 0.45, 1.0);
  let rough = select(0.95, 0.5, made == ${LEATHER}u);
  var col = shade(albedo, facing, rd, g.sun, direct, open, rough, select(0.0, 2.2, made == ${SCREEN}u));
  if (g.weather.z > 0.0 && u.lamps > 0.0) {
    let lampAt = seen + u.eye;
    col += albedo * vec3f(1.0, 0.78, 0.48) * min(lamplight(lampAt, facing, in.more.z), 1.3) * g.weather.z * 1.5;
    // And what comes start windows and signs all round: without it a street at night is cut-outs.
    col += albedo * vec3f(0.9, 0.8, 0.7) * 0.06 * g.weather.z;
  }
  // By night a figure is lit as a film lights its people in the dark: the world's night fill is the sky's and the
  // town's glow, too little to show a body's form and clothes against a street with its lamps' pools and their gleam
  // when wet, and the one we play read as a cut-out from behind. A soft fill from the eye's side shows the clothes in
  // their own colour; a cool light where the body turns away parts it from what is behind, and hair has its sheen. It is
  // a person's alone (a car by night is lit by the street, not by itself) and the dark's alone: none by day.
  let night = 1.0 - smoothstep(0.1, 0.5, g.day);
  if (night > 0.0) {
    let toEye = max(dot(facing, -rd), 0.0);
    let bright = max(albedo.r, max(albedo.g, albedo.b));
    col += albedo / (1.0 + 3.0 * bright) * PEOPLE_NIGHT_FILL * (0.4 + 0.6 * toEye) * open * night;
    col += (PEOPLE_NIGHT_EDGE + albedo / (1.0 + 3.0 * bright) * 0.25) * pow(1.0 - toEye, 2.0) * (0.6 + 0.4 * max(facing.y, 0.0)) * night;
    if (made == ${HAIR}u) { col += PEOPLE_NIGHT_SHEEN * (0.5 + 0.5 * max(facing.y, 0.0)) * night; }
  }
  if (localLights.info.x > 0u) {
    col += evalLocalLights(seen + u.eye, facing, rd, albedo, rough, 0.0, 0.0);
  }
  // Wet cloth is darker, and shines a little towards the light.
  col *= 1.0 - 0.18 * g.weather.y * select(1.0, 0.0, made == ${SKIN}u);
  var lit: Lit;
  // Seen through a pane of the world's glass (someone in a room, from the street), tinted in linear space.
  let pane = textureLoad(panes, vec2i(in.pos.xy), 0);
  lit.colour = vec4f(max(col, vec3f(0.0)) * select(vec3f(1.0), pane.rgb, pane.a > 0.0 && length(seen) > pane.a), 1.0);
  let deep = max(dot(seen, u.forward), NEAR);
  lit.depth = clamp(NEAR / deep, 0.0, 1.0);
  return BodyEval(lit, seen, at);
}
@fragment fn fs(in: Out) -> Lit {
  return evalBody(in).lit;
}
@fragment fn fs_vel(in: Out) -> LitVel {
  let res = evalBody(in);
  var vel = vec2f(0.0);
  if (u.hasPrevCam >= 0.5) {
    let curClip = project(res.seen);
    let maxPeople = arrayLength(&personPrev) / 2u;
    let box = in.boxIdx * 3u;
    let boxMid = select(vec4f(0.0), boxPrev[box], box + 2u < arrayLength(&boxPrev));
    if (curClip.w <= 1e-4) {
      vel = vec2f(2.0, 2.0);
    } else if (boxMid.w > 0.5) {
      // The point hit, in the box's own frame, where that box was last frame.
      let pc0 = boxPrev[box + 1u].xyz;
      let pc1 = boxPrev[box + 2u].xyz;
      let prevPos = boxMid.xyz + pc0 * res.local.x + pc1 * res.local.y + cross(pc0, pc1) * res.local.z;
      let prevClip = u.prevViewProj * vec4f(prevPos, 1.0);
      if (prevClip.w <= 1e-4) {
        vel = vec2f(2.0, 2.0);
      } else {
        let curNdc = curClip.xy / curClip.w;
        let prevNdc = prevClip.xy / prevClip.w;
        vel = vec2f(prevNdc.x - curNdc.x, curNdc.y - prevNdc.y) * 0.5;
      }
    } else if (in.personIdx >= maxPeople) {
      vel = vec2f(2.0, 2.0);
    } else {
      let curData = personPrev[in.personIdx * 2u];
      let prevData = personPrev[in.personIdx * 2u + 1u];
      if (prevData.w < -1e8) {
        vel = vec2f(2.0, 2.0);
      } else {
        let curAnchorPos = res.seen + u.eye;
        let rel = curAnchorPos - curData.xyz;
        let dy = prevData.w - curData.w;
        let c = cos(dy);
        let s = sin(dy);
        let prevAnchorPos = prevData.xyz + vec3f(rel.x * c - rel.z * s, rel.y, rel.x * s + rel.z * c);
        let prevClip = u.prevViewProj * vec4f(prevAnchorPos, 1.0);
        if (prevClip.w <= 1e-4) {
          vel = vec2f(2.0, 2.0);
        } else {
          let curNdc = curClip.xy / curClip.w;
          let prevNdc = prevClip.xy / prevClip.w;
          let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
          let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
          vel = prevUV - curUV;
        }
      }
    }
  }
  return LitVel(res.lit.colour, vel, res.lit.depth);
}

// Opaque weapon triangles in the people pass share scene depth, sun, lamps and window tint.
struct WeaponOut {
  @builtin(position) pos: vec4f,
  @location(0) seen: vec3f,
  @location(1) @interpolate(flat) normal: vec3f,
  @location(2) @interpolate(flat) finish: vec4f,
  @location(3) @interpolate(flat) ghost: f32,
}
${GHOST_WGSL}
@vertex fn weaponVs(
  @location(0) local: vec3f, @location(1) normal: vec3f, @location(2) finish: vec4f,
  @location(3) x: vec4f, @location(4) y: vec4f, @location(5) z: vec4f, @location(6) ghost: f32,
) -> WeaponOut {
  let axes = mat3x3f(x.xyz, y.xyz, z.xyz);
  let seen = axes * local + vec3f(x.w, y.w, z.w) - u.eye;
  let clip = project(seen);
  return WeaponOut(vec4f(clip.xy - u.ndcJitter * clip.w, clip.zw), seen, normalize(axes * normal), finish, ghost);
}
fn weaponLight(in: WeaponOut) -> vec4f {
  if (ghostGone(in.pos.xy, in.ghost, in.normal, in.seen, u.pad1)) { discard; }
  let at = in.seen + u.eye;
  let n = in.normal;
  let rd = normalize(in.seen);
  let albedo = in.finish.rgb;
  let rough = in.finish.a;
  var direct = max(dot(n, g.sun), 0.0);
  if (direct > 0.0) {
    let sunny = sunlit(at, n, 0u);
    if (sunny >= 0.0) { direct *= sunny; }
  }
  let open = 0.78 + 0.18 * n.y;
  var col = shade(albedo, n, rd, g.sun, direct, open, rough, 0.0);
  if (localLights.info.x > 0u) {
    col += evalLocalLights(at, n, rd, albedo, rough, 0.0, 0.0);
  }
  if (g.weather.z > 0.0 && u.lamps > 0.0) {
    col += albedo * vec3f(1.0, 0.78, 0.48) * min(lamplight(at, n, at.y - 10.0), 1.3) * g.weather.z * 1.5;
  }
  let night = 1.0 - smoothstep(0.1, 0.5, g.day);
  let toEye = max(dot(n, -rd), 0.0);
  col += albedo * PEOPLE_NIGHT_FILL * (0.13 + 0.24 * toEye) * night;
  col += PEOPLE_NIGHT_EDGE * pow(1.0 - toEye, 2.0) * night;
  let pane = textureLoad(panes, vec2i(in.pos.xy), 0);
  return vec4f(max(col, vec3f(0.0)) * select(vec3f(1.0), pane.rgb, pane.a > 0.0 && length(in.seen) > pane.a), 1.0);
}
@fragment fn weaponFs(in: WeaponOut) -> @location(0) vec4f { return weaponLight(in); }
struct WeaponVel { @location(0) colour: vec4f, @location(1) velocity: vec2f }
${STOOD_STILL}
@fragment fn weaponFsVel(in: WeaponOut) -> WeaponVel {
  // The hand moves independently of the body. Mark these pixels invalid for temporal history. (A ghost's are made even by that history: where they stand in the world is near enough.)
  return WeaponVel(weaponLight(in), select(vec2f(2.0), stoodStill(in.seen, in.ghost), in.ghost > 0.0));
}

// The shadow a figure lays on the ground: a patch from the feet away from the sun, as long as the sun is low,
// and a small dark round where the feet are that is there in any light.
struct Shade {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) at: vec3f,
  @location(2) @interpolate(flat) long: f32,
  @location(3) @interpolate(flat) ghost: f32,
  @location(4) @interpolate(flat) ambient: f32,
}
@vertex fn shadowVs(@builtin(vertex_index) v: u32, @location(0) feet: vec4f, @location(1) lie: vec4f) -> Shade {
  let corner = array<vec2f, 6>(vec2f(0, 0), vec2f(1, 0), vec2f(1, 1), vec2f(0, 0), vec2f(1, 1), vec2f(0, 1))[v % 6u];
  // Along: from a little behind the feet to the shadow's end. Across: the body's width.
  let along = lie.xy;
  let across = vec2f(-along.y, along.x);
  // Negative width is a strip alone. With no strip the reach slot can
  // carry a fading round's negative strength. Ordinary figures keep both.
  let reach = max(0.0, lie.z);
  let wide = abs(feet.w);
  let a = mix(-wide, reach + wide, corner.x);
  let b = (corner.y * 2.0 - 1.0) * wide;
  let lay = along * a + across * b;
  let world = vec3f(feet.x + lay.x, feet.y + 0.12, feet.z + lay.y) - u.eye;
  let clip = project(world);
  var out: Shade;
  out.pos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  out.uv = vec2f(a, b) / wide;
  out.at = world + u.eye;
  out.long = reach / wide;
  out.ghost = lie.w;
  out.ambient = select(select(1.0, -lie.z, lie.z < 0.0), 0.0, feet.w < 0.0);
  return out;
}
struct ShadowVelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }
fn evalShadow(in: Shade) -> vec4f {
  // The round under the feet.
  let near = in.ambient * (1.0 - smoothstep(0.3, 1.0, length(in.uv)));
  // The long one: a strip with round ends, soft at its edges and softer the further from the feet.
  let x = clamp(in.uv.x, 0.0, in.long);
  let off = length(in.uv - vec2f(x, 0.0));
  let soft = 0.25 + 0.5 * x / max(in.long, 0.001);
  let thrown = (1.0 - smoothstep(1.0 - soft, 1.0, off / 0.85)) * (1.0 - 0.35 * x / max(in.long, 0.001));
  var sunny = 0.0;
  if (g.sun.y > 0.02 && in.long > 0.0) {
    sunny = sunlit(in.at, vec3f(0.0, 1.0, 0.0), 0u);
    if (sunny < 0.0) { sunny = 1.0; }
  }
  let day = g.lightSun.a;
  let dark = max(near * 0.38, thrown * sunny * 0.5 * clamp(day * 4.0, 0.0, 1.0) * (1.0 - g.weather.x));
  let linDark = (1.0 - pow(1.0 - clamp(dark, 0.0, 0.95), 2.0)) * (1.0 - 0.6 * in.ghost);
  return vec4f(0.0, 0.0, 0.0, linDark);
}
@fragment fn shadowFs(in: Shade) -> @location(0) vec4f {
  return evalShadow(in);
}
@fragment fn shadowFs_vel(in: Shade) -> ShadowVelOut {
  return ShadowVelOut(evalShadow(in), vec2f(0.0));
}
`

/** A name and what is said, over a head: letters drawn once on a sheet, shown on a board that faces the eye. */
// Textured PBR GLB weapon shader sharing camera/lighting groups 0 & 1 and material bindings in group 2.
const WEAPON_GLB_CODE = /* wgsl */ `
struct U {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, lamps: f32,
  forward: vec3f, pad1: f32,
  block: vec2f, ndcJitter: vec2f,
  hasPrevCam: f32, pad2: f32, pad3: f32, pad4: f32,
  prevViewProj: mat4x4f,
}
@group(0) @binding(0) var<uniform> u: U;
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
@group(1) @binding(2) var panes: texture_2d<f32>;
@group(1) @binding(3) var<uniform> localLights: LocalLights;
struct WeaponMat {
  baseColor: vec4f,
  pbr: vec4f,      // x=metallic, y=roughness, z=hasMRTex, w=alphaCutoff (>0 for MASK)
  emissive: vec4f, // rgb=emissiveFactor, w=1 plated in gold
}
@group(2) @binding(0) var<uniform> wm: WeaponMat;
@group(2) @binding(1) var baseTex: texture_2d<f32>;
@group(2) @binding(2) var mrTex: texture_2d<f32>;
@group(2) @binding(3) var matSamp: sampler;
${SUNLIT}
${LIGHT}
${localLightsEval()}
const NEAR = 1.0;
const FAR = 100000.0;
fn project(world: vec3f) -> vec4f {
  let d = dot(world, u.forward);
  return vec4f(dot(world, u.right) / (u.tanHalf * u.aspect), dot(world, u.up) / u.tanHalf, NEAR, d);
}
const PEOPLE_NIGHT_FILL = vec3f(0.62, 0.64, 0.74);
const PEOPLE_NIGHT_EDGE = vec3f(0.040, 0.048, 0.066);
${PEOPLE_LAMPLIGHT_WGSL}
struct WeaponGlbOut {
  @builtin(position) pos: vec4f,
  @location(0) seen: vec3f,
  @location(1) normal: vec3f,
  @location(2) uv: vec2f,
  @location(3) @interpolate(flat) ghost: f32,
}
${GHOST_WGSL}
@vertex fn weaponGlbVs(
  @location(0) local: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f,
  @location(3) x: vec4f, @location(4) y: vec4f, @location(5) z: vec4f, @location(6) ghost: f32,
) -> WeaponGlbOut {
  let axes = mat3x3f(x.xyz, y.xyz, z.xyz);
  let seen = axes * local + vec3f(x.w, y.w, z.w) - u.eye;
  let clip = project(seen);
  return WeaponGlbOut(vec4f(clip.xy - u.ndcJitter * clip.w, clip.zw), seen, normalize(axes * normal), uv, ghost);
}
fn weaponGlbLight(in: WeaponGlbOut, ff: bool) -> vec4f {
  let at = in.seen + u.eye;
  let n0 = normalize(in.normal);
  let n = select(-n0, n0, ff);
  let rd = normalize(in.seen);
  let texCol = textureSample(baseTex, matSamp, in.uv);
  let alpha = clamp(texCol.a * wm.baseColor.a, 0.0, 1.0);
  if (wm.pbr.w > 0.0 && alpha < wm.pbr.w) { discard; }
  let mrSample = textureSample(mrTex, matSamp, in.uv);
  if (ghostGone(in.pos.xy, in.ghost, n, in.seen, u.pad1)) { discard; }
  var albedo = texCol.rgb * wm.baseColor.rgb;
  var rough = clamp(wm.pbr.y * select(1.0, mrSample.g, wm.pbr.z > 0.5), 0.08, 0.98);
  var metal = clamp(wm.pbr.x * select(1.0, mrSample.b, wm.pbr.z > 0.5), 0.0, 1.0);
  if (wm.emissive.w > 0.5) {
    // Plated: what was painted light or dark is the polish and the shade of the gold.
    let paint = smoothstep(0.01, 0.30, dot(albedo, vec3f(0.2126, 0.7152, 0.0722)));
    albedo = mix(vec3f(0.42, 0.20, 0.035), vec3f(1.0, 0.70, 0.22), paint);
    rough = mix(0.42, 0.20, paint);
    metal = 1.0;
  }
  var direct = max(dot(n, g.sun), 0.0);
  if (direct > 0.0) {
    let sunny = sunlit(at, n, 0u);
    if (sunny >= 0.0) { direct *= sunny; }
  }
  let open = 0.78 + 0.18 * n.y;
  var col = shadePbr(albedo, n, rd, g.sun, direct, open, rough, 0.0, metal) + wm.emissive.rgb;
  if (localLights.info.x > 0u) {
    col += evalLocalLights(at, n, rd, albedo, rough, metal, 0.0);
  }
  if (g.weather.z > 0.0 && u.lamps > 0.0) {
    col += albedo * vec3f(1.0, 0.78, 0.48) * min(lamplight(at, n, at.y - 10.0), 1.3) * g.weather.z * 1.5;
  }
  let night = 1.0 - smoothstep(0.1, 0.5, g.day);
  let toEye = max(dot(n, -rd), 0.0);
  col += albedo * PEOPLE_NIGHT_FILL * (0.13 + 0.24 * toEye) * night;
  col += PEOPLE_NIGHT_EDGE * pow(1.0 - toEye, 2.0) * night;
  let pane = textureLoad(panes, vec2i(in.pos.xy), 0);
  return vec4f(max(col, vec3f(0.0)) * select(vec3f(1.0), pane.rgb, pane.a > 0.0 && length(in.seen) > pane.a), alpha * select(1.0, ghostCover(-in.ghost, n, in.seen), in.ghost < 0.0));
}
@fragment fn weaponGlbFs(in: WeaponGlbOut, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
  return weaponGlbLight(in, ff);
}
struct WeaponGlbVel { @location(0) colour: vec4f, @location(1) velocity: vec2f }
${STOOD_STILL}
@fragment fn weaponGlbFsVel(in: WeaponGlbOut, @builtin(front_facing) ff: bool) -> WeaponGlbVel {
  return WeaponGlbVel(weaponGlbLight(in, ff), select(vec2f(2.0), stoodStill(in.seen, in.ghost), in.ghost > 0.0));
}
`

const SIGN = /* wgsl */ `
struct U {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, lamps: f32,
  forward: vec3f, pad1: f32,
  block: vec2f, ndcJitter: vec2f,
  hasPrevCam: f32, pad2: f32, pad3: f32, pad4: f32,
  prevViewProj: mat4x4f,
}
@group(0) @binding(0) var<uniform> u: U;
@group(1) @binding(0) var sheet: texture_2d<f32>;
@group(1) @binding(1) var smooth_: sampler;
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) @interpolate(flat) show: f32, @location(2) motion: vec2f }
const NEAR = 1.0;
const FAR = 100000.0;
@vertex fn vs(@builtin(vertex_index) v: u32, @location(0) at: vec4f, @location(1) size: vec4f, @location(2) uv: vec4f, @location(3) motion: vec4f) -> Out {
  let corner = array<vec2f, 6>(vec2f(0, 0), vec2f(1, 0), vec2f(1, 1), vec2f(0, 0), vec2f(1, 1), vec2f(0, 1))[v % 6u];
  // Its foot is over the head; it stands up from there, as wide and tall as it is told.
  let world = at.xyz - u.eye + u.right * ((corner.x - 0.5) * size.x) + u.up * (corner.y * size.y);
  let d = dot(world, u.forward);
  // Depth-bias speech/name pills forward by 2.8 m (28 cells) without altering screen position or scale so awnings & trees beside the speaker never slice text!
  let dz = max(NEAR + 0.5, d - 28.0);
  let clip = vec4f(dot(world, u.right) / (u.tanHalf * u.aspect), dot(world, u.up) / u.tanHalf, NEAR * d / dz, d);
  var out: Out;
  if (size.w > 0.5) {
    // What a plate has just left: a rectangle of the screen (its corners, and the depth in front of which it never was), and where in it the plate is now.
    out.pos = vec4f(mix(at.xy, size.xy, corner) - u.ndcJitter, at.z, 1.0);
    out.uv = mix(uv.xy, uv.zw, corner);
    out.show = -1.0;
    out.motion = vec2f(2.0);
    return out;
  }
  out.pos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  out.uv = mix(uv.xy, uv.zw, vec2f(corner.x, 1.0 - corner.y));
  out.show = at.w;
  // (The board faces the eye: across it nothing but the place on it counts, and that evenly.)
  out.motion = mix(motion.xy, motion.zw, corner);
  return out;
}
// A pixel has one motion: the plate's where the plate is half or more of what is seen, or else what lies behind keeps its own (so
// it does round the plate, and under one still fading in). The velocity's alpha says which.
struct SignVelOut { @location(0) colour: vec4f, @location(1) velocity: vec4f }
fn evalSign(in: Out) -> vec4f {
  let s = textureSampleLevel(sheet, smooth_, in.uv, 0.0);
  let a = s.a * in.show;
  if (a <= 0.001) { return vec4f(0.0); }
  let unpre = clamp(s.rgb / max(s.a, 1e-4), vec3f(0.0), vec3f(1.0));
  return vec4f(pow(unpre, vec3f(2.2)) * 1.5 * a, a);
}
@fragment fn fs(in: Out) -> @location(0) vec4f {
  return evalSign(in);
}
@fragment fn fs_vel(in: Out) -> SignVelOut {
  if (in.show < 0.0) {
    // No colour, only "no past": last picture's letters are not what was here. Not where the plate is now.
    if (all(in.uv > vec2f(0.0)) && all(in.uv < vec2f(1.0))) { discard; }
    return SignVelOut(vec4f(0.0), vec4f(in.motion, 0.0, 1.0));
  }
  let seen = evalSign(in);
  return SignVelOut(seen, vec4f(in.motion, 0.0, select(0.0, 1.0, seen.a >= 0.5)));
}
`
/** The sheet of letters: slots of 512 by 128, four across and eight down. */
const SLOT = [512, 128], SLOTS = BUDGET.peopleSignSlots
/** Floats a plate: its foot and how far it is faded in; its size; its place on the sheet; its motion since the last picture, as a velocity, at its lower left and its upper right corner. (What a plate has left is another, marked in the 8th: `leave`.) */
const BOARD = 16
/** What a plate left is taken this many pixels wider on a side it has left by more than `LEFT`: as far as the temporal pass reads round a place. */
const LEFT_REACH = 1.5, LEFT = 2
/** And how much further it goes, at most, for a wall close behind the plate: an eighth of the screen. At a run, a metre and a half from a person, it is about half of that. */
const LEFT_NEAR = 0.25

/** A plate in its slot of the sheet, and how wide and tall it is there (centred at the slot's foot). */
export interface PlateSlot { readonly slot: number; readonly wide: number; readonly tall: number }
/**
 * Which slot of the people's sheet shows whose name and words (#958). A plate is painted by the sign worker
 * (sign-paint.ts `paintPlate`): laid out on the page's thread its words held it 4.6 ms for the first Latin plate and
 * 53 ms for the first with Chinese and emoji on an AMD APU. Up to `asks` plates are asked for a frame; each is
 * uploaded (`upload`) when its picture comes, a frame or a few later. Until then the person shows the plate they were
 * last shown with, while it is still in its slot (their name, as they start to speak; their last words), or none:
 * a speech plate is up for seconds, and a few frames of the person's own last plate is truer than a blink of nothing.
 * Never a slot whose picture is not theirs: an answer for a slot given to another plate since, or for a plate nobody
 * was shown with in the last frame, is dropped, and a last plate is kept by seed and name (two people may share a
 * seed: presence.ts takes a visitor's from their name, or the resident they were). A plate the worker did not paint is not asked for again (said once
 * on the console by the painter).
 */
export function plateSheet(o: { painter: SignPainter; slots: number; size: readonly [number, number]; asks: number; upload(bitmap: ImageBitmap, slot: number): void }) {
  interface Kept { slot: number; wide: number; tall: number; used: number; state: 'asked' | 'ready' | 'failed' }
  const kept = new Map<string, Kept>(), free: number[] = [], last = new Map<string, string>()
  let made = 0, frame = 0, asked = 0
  /** A slot for a new plate: one never used, one let go, or the one longest unused (not one shown this frame). */
  const slotFor = (): number => {
    if (free.length) return free.pop()!
    if (made < o.slots) return made++
    let oldest: string | null = null, at = frame
    for (const [k, v] of kept) if (v.used < at) { oldest = k; at = v.used }
    if (oldest === null) return -1
    const slot = kept.get(oldest)!.slot
    kept.delete(oldest)
    return slot
  }
  return {
    /** A new frame: its asks begin again. */
    frame() {
      frame++; asked = 0
      if (last.size > 4 * o.slots) for (const [who, key] of last) if (!kept.has(key)) last.delete(who)
    },
    /** The plate the person `seed` shows now: their name and words if those have come, else their last if it is still in its slot. */
    want(seed: number, name: string, says: string, colour?: string): PlateSlot | null {
      const key = `${name}\n${says}\n${colour ?? ''}`
      let k = kept.get(key)
      if (!k && asked < o.asks) {
        const slot = slotFor()
        if (slot >= 0) {
          asked++
          const mine: Kept = k = { slot, wide: 0, tall: 0, used: frame, state: 'asked' }
          kept.set(key, mine)
          o.painter.plate({ w: o.size[0], h: o.size[1], plate: { name, says, colour } }).then(({ bitmap, wide, tall }) => {
            if (kept.get(key) !== mine) { bitmap.close(); return }
            if (frame - mine.used > 1) { bitmap.close(); kept.delete(key); free.push(mine.slot); return }
            o.upload(bitmap, mine.slot)
            bitmap.close()
            mine.wide = wide; mine.tall = tall; mine.state = 'ready'
          }, () => { mine.state = 'failed' })
        }
      }
      if (k) k.used = frame
      const who = `${seed}\n${name}`
      if (k?.state === 'ready') { last.set(who, key); return k }
      if (k?.state === 'failed') return null
      const was = kept.get(last.get(who) ?? '')
      if (was?.state !== 'ready') return null
      was.used = frame
      return was
    },
  }
}

type V3 = readonly [number, number, number]
/** A joint's frame: its three axes in the world (right, up, back) and where it is. */
type Frame = Float64Array

/** Colours as light, not as a screen shows them (memoized to keep per-frame `figure()` allocation-free). */
const TINT_CACHE = new Map<string, V3>()
const tint = (hex: string): V3 => {
  const hit = TINT_CACHE.get(hex)
  if (hit) return hit
  const out: V3 = [
    (parseInt(hex.slice(1, 3), 16) / 255) ** 2.2,
    (parseInt(hex.slice(3, 5), 16) / 255) ** 2.2,
    (parseInt(hex.slice(5, 7), 16) / 255) ** 2.2,
  ]
  if (TINT_CACHE.size < 256) TINT_CACHE.set(hex, out)
  return out
}
// The colours a figure's own number picks from are in wear.ts (OWN), where a rule can be told them.
const COATS = OWN.coats.map(tint), LEGS = OWN.legs.map(tint), SKINS = OWN.skins.map(tint), HAIRS = OWN.hairs.map(tint), BRIGHT = OWN.bright.map(tint)
const EYE: V3 = [0.012, 0.01, 0.01]
const SHOES = OWN.shoes.map(tint)
/** What shows under an open jacket or at a coat's neck, a belt and its buckle. */
const UNDER = ['#d8d4c8', '#b9b2a2', '#8fa3b5', '#3b3f45', '#6b2f2c', '#2f4a44', '#c2bfb4'].map(tint), BELT: V3 = tint('#241a12'), BUCKLE: V3 = tint('#b8a468')

const pick = <T>(from: readonly T[], seed: number, ask: number): T => from[Math.floor(chance(seed, ask) * from.length)]

const child = (out: Frame, of: Frame, x: number, y: number, z: number): Frame => {
  const o0 = of[0], o1 = of[1], o2 = of[2]
  const o3 = of[3], o4 = of[4], o5 = of[5]
  const o6 = of[6], o7 = of[7], o8 = of[8]
  out[0] = o0; out[1] = o1; out[2] = o2
  out[3] = o3; out[4] = o4; out[5] = o5
  out[6] = o6; out[7] = o7; out[8] = o8
  out[9] = of[9] + o0 * x + o3 * y + o6 * z
  out[10] = of[10] + o1 * x + o4 * y + o7 * z
  out[11] = of[11] + o2 * x + o5 * y + o8 * z
  return out
}
/** Turns a frame about its own right: a limb that hangs swings forward. */
const pitch = (f: Frame, by: number) => {
  if (by === 0) return
  const c = Math.cos(by), s = Math.sin(by)
  const y0 = f[3], z0 = f[6], y1 = f[4], z1 = f[7], y2 = f[5], z2 = f[8]
  f[3] = y0 * c + z0 * s; f[6] = z0 * c - y0 * s
  f[4] = y1 * c + z1 * s; f[7] = z1 * c - y1 * s
  f[5] = y2 * c + z2 * s; f[8] = z2 * c - y2 * s
}
/** About its own up: to the right. */
const turn = (f: Frame, by: number) => {
  if (by === 0) return
  const c = Math.cos(by), s = Math.sin(by)
  const x0 = f[0], z0 = f[6], x1 = f[1], z1 = f[7], x2 = f[2], z2 = f[8]
  f[0] = x0 * c + z0 * s; f[6] = z0 * c - x0 * s
  f[1] = x1 * c + z1 * s; f[7] = z1 * c - x1 * s
  f[2] = x2 * c + z2 * s; f[8] = z2 * c - x2 * s
}
/** About its own back: leaning to the right. */
const roll = (f: Frame, by: number) => {
  if (by === 0) return
  const c = Math.cos(by), s = Math.sin(by)
  const x0 = f[0], y0 = f[3], x1 = f[1], y1 = f[4], x2 = f[2], y2 = f[5]
  f[0] = x0 * c - y0 * s; f[3] = y0 * c + x0 * s
  f[1] = x1 * c - y1 * s; f[4] = y1 * c + x1 * s
  f[2] = x2 * c - y2 * s; f[5] = y2 * c + x2 * s
}

const T = new Float64Array(12), AX = new Float64Array(12), TOES = [0, 0], CAN = new Float64Array(12), GRIPS = [new Float64Array(3), new Float64Array(3)]
/** A frame whose up runs from one point (the world's cells) to another, its middle half way: for a line, a strap. */
const along = (out: Frame, a: ArrayLike<number>, b: ArrayLike<number>): number => {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], long = Math.hypot(dx, dy, dz) || 1
  const yx = dx / long, yy = dy / long, yz = dz / long
  // Its right is across the line and level (or the world's east, for a line straight up), its back the third.
  let xx = yz, xz = -yx
  const flat = Math.hypot(xx, xz)
  if (flat < 1e-4) { xx = 1; xz = 0 } else { xx /= flat; xz /= flat }
  out[0] = xx; out[1] = 0; out[2] = xz
  out[3] = yx; out[4] = yy; out[5] = yz
  out[6] = -yy * xz; out[7] = xz * yx - xx * yz; out[8] = xx * yy
  out[9] = (a[0] + b[0]) / 2; out[10] = (a[1] + b[1]) / 2; out[11] = (a[2] + b[2]) / 2
  return long
}
/** Where a point of a frame (its own cells) is in the world. */
const placed = (f: Frame, x: number, y: number, z: number, out: number[] | Float64Array = [0, 0, 0]) => {
  for (let a = 0; a < 3; a++) out[a] = f[9 + a] + f[a] * x + f[3 + a] * y + f[6 + a] * z
  return out
}
/**
 * A canopy (person.ts `CANOPY`), open over its chest (cells, from the chest's own middle): a dome `across` by `deep`
 * whose skirt is `skirt` over the chest and whose crown is `high` over that, sewn of `gores` panels; a line from the
 * foot of every seam to the hands, which hold the risers. (#255: it was a flat disc on two lines, read as a placeholder.)
 */
export const CHUTE = { across: 36, deep: 30, skirt: 30, high: 13, gores: 12 }
/** The dome's courses, from the skirt (0) to the crown (1), and which colour each is sewn of: 0 the cloth, 1 the band. */
const COURSES: readonly (readonly [number, number])[] = [[0, 0], [0.18, 0], [0.3, 1], [0.42, 0], [0.74, 1], [0.84, 0], [0.97, 1], [1, 0]]
/** How wide the dome is at a height (0 skirt, 1 crown), of its widest: an ellipsoid's, but drawn in at the hem by its lines. */
const swell = (t: number): number => t < 0.18 ? 0.86 + (Math.sqrt(1 - 0.18 * 0.18) - 0.86) * t / 0.18 : Math.sqrt(1 - t * t)
const CHUTE_CLOTH = tint('#d9482b'), CHUTE_BAND = tint('#ece6d6'), CHUTE_SEAM = tint('#8f2a17'), CHUTE_LINE = tint('#e4ddcb'), CHUTE_WEB = tint('#2a2c30')
const ROOT = new Float64Array(12), HIP = new Float64Array(12), LEG = new Float64Array(12), SHIN = new Float64Array(12), FOOT = new Float64Array(12)
const CHEST = new Float64Array(12), HEAD = new Float64Array(12), ARM = new Float64Array(12), FORE = new Float64Array(12), HELD = new Float64Array(12)
/** How long a pair of steps is, in cells: the feet then stay where they are put. */
export const STRIDE = 14.4
/** The cells a figure is made of: a quarter of the world's (2.5 cm). */
const CELL = 0.25
const THIGH = 4.5, CALF = 4, SOLE = 0.5
/** How much of its thigh's swing each panel of a long coat's skirt takes: enough that the thigh never leaves it. */
export const SKIRT_SWING = 0.92

/** Where each joint is in a pose (moves.ts CHANNELS). */
const J = Object.fromEntries(CHANNELS.map((c, i) => [c, i])) as Record<Channel, number>
const POSE = new Float64Array(CHANNELS.length), POSE_WAS = new Float64Array(CHANNELS.length)
/** How long one move takes to give way to the next (seconds): no joint jumps. */
const GIVE = 0.16
const smooth = (v: number) => { const c = Math.max(0, Math.min(1, v)); return c * c * (3 - 2 * c) }
/** What `smooth` was given, from what it gave (0 to 1). */
const unsmooth = (v: number) => 0.5 - Math.sin(Math.asin(1 - 2 * Math.max(0, Math.min(1, v))) / 3)
/** How fast legs bring a body behind the eye up to a run with `far` still to go to the speed asked for, and to a lesser one or a stand
 * with `far` over (cells a second, a second): the last of it slower than the first, as a runner's own feet do in the recordings, but
 * quicker for a body the keys move. A jog is stopped in about 0.33 s and a sprint in about 0.56 s.
 * Turned back on itself it plants a foot (`COMES_BACK`). The motion set's search foresees the body by the same. Aiming, or in the
 * head, it has all of its grip (`FOOTING`, person.ts). */
export const setsOff = (far: number): number => Math.min(138, 65 + far * 3.8)
export const pullsUp = (far: number): number => 102 + Math.min(far, 18) * 0.75 + Math.max(0, far - 18) * 0.62
export const COMES_BACK = 124
/** How hard it can turn as it runs (cells a second, a second): what makes a sprint swing wide where a jog turns on the spot. */
export const CORNERS = 215
/** Above what speed it swings round like that, and up to how much of a turn (radians): more than that it plants a foot and comes back. */
export const BENDS = { from: 18, most: 2.1 } as const
/** How long a pair of steps is at a pace (cells a second): a walker's 14.4 cells, a runner's up to seven metres. Whoever moves a figure gives distance over this as `stride`. */
export const strideAt = (pace: number) => STRIDE + Math.max(0, Math.min(56, (pace - 16) * 0.5))
/** How much of a run a pace is, 0 a walk to 1 a run. */
export const runningAt = (pace: number) => smooth((pace - 18) / 16)
const NO_EXTRAS: Extra[] = []
const SIDES_2 = [-1, 1] as const
const SHADE_TMP: [number, number, number] = [0, 0, 0]
const FACE_SHADOW: [number, number, number] = [0, 0, 0]
const FACE_BROW: [number, number, number] = [0, 0, 0]
const PHONE_SCREEN_COL: V3 = [0.72, 0.94, 1.0]
const PHONE_REC_COL: V3 = [1.0, 0.18, 0.10]
const shadeInto = (c: V3, by: number, out: [number, number, number] = SHADE_TMP): V3 => {
  out[0] = c[0] * by; out[1] = c[1] * by; out[2] = c[2] * by
  return out
}
const ROLES_SCRATCH: Record<string, V3> = { coat: EYE, legs: EYE, skin: EYE, hair: EYE, shoes: EYE }
const ANCHOR_SCRATCH: [number, number, number] = [0, 0, 0]
const EYE_VIEW: EyeView = { eye: ANCHOR_SCRATCH, right: ANCHOR_SCRATCH, up: ANCHOR_SCRATCH, forward: ANCHOR_SCRATCH, tanHalf: 1, aspect: 1 }

/**
 * Writes a person's boxes into `out` from float `at`, places taken from `anchor`. Returns the float after the last.
 * `far` leaves out what cannot be seen from where it is looked at: 1 what is lost across a room (the whites of the eyes), 2 what is lost across a street (a thumb, buttons, ears), 3 or true what is lost from far off (hands, a face, a neck).
 */
export function figure(p: Person, out: Float32Array, at: number, anchor: V3, far: boolean | number = false): number {
  const level = far === true ? 3 : far === false ? 0 : far
  const s = p.seed
  // Build: how tall, how broad.
  const inCar = p.inCar === true
  const chosen = p.look
  const sc = inCar ? Math.max(0.66, Math.min(1, ((p.cabinHeight ?? 10.2) - 0.65) / 11.45)) : 1
  const tall = inCar ? 0.88 : (0.93 + 0.12 * chance(s, 1)) * (chosen?.tall ?? 1)
  const rawBroad = (0.9 + 0.22 * chance(s, 2)) * (chosen?.broad ?? 1)
  const broad = inCar ? Math.min(rawBroad, Math.max(0.76, (((p.cabinHalfW ?? 3.4) - 0.25) / sc - 1.32) / (2.05 * 1.05))) : rawBroad
  const coat = chosen?.coat ? tint(chosen.coat) : pick(COATS, s, 3)
  const skin = chosen?.skin ? tint(chosen.skin) : pick(SKINS, s, 5)
  const hair = chosen?.hair ? tint(chosen.hair) : pick(HAIRS, s, 6)
  const shoe = chosen?.shoes ? tint(chosen.shoes) : pick(SHOES, s, 7)
  let legs = chosen?.legs ? tint(chosen.legs) : pick(LEGS, s, 4), hands = skin
  const bright = pick(BRIGHT, s, 8)
  let long = !inCar && chance(s, 9) < 0.45, hairstyle = Math.floor(chance(s, 10) * 5), scarf = chance(s, 11) < 0.3, bag = inCar ? 0 : Math.floor(chance(s, 12) * 4), plain = false, suit = false
  const beard = chance(s, 43) < 0.16 && (hairstyle === 1 || hairstyle === 2)
  // What is worn and carried by name is boxes on parts of the body, and now and then a change to the figure itself.
  let extras = NO_EXTRAS
  if (chosen) {
    const put = (thing: { thing: { boxes: Extra[] }; own: string }) => { for (const b of thing.thing.boxes) (extras === NO_EXTRAS ? (extras = []) : extras).push(b.colour === 'own' ? { ...b, colour: thing.own } : b) }
    if (chosen.wear) for (const sent of chosen.wear) {
      const w = named(WORN, sent)
      if (!w) continue
      const set = w.thing.set
      if (set?.long !== undefined) long = !inCar && set.long
      if (set?.legs === 'coat') legs = coat
      if (set?.hands === 'own') hands = tint(w.own)
      if (set?.hair) hairstyle = set.hair === 'bald' ? -1 : set.hair === 'short' ? 1 : 3
      if (set?.plain) { scarf = false; bag = 0; plain = true; if (hairstyle === 0) hairstyle = 1 }
      if (set?.lapels) suit = true
      if (!inCar) put(w)
    }
    if (!inCar) {
      if (!p.weaponMesh && typeof chosen.carry === 'string') { const c = named(CARRIED, chosen.carry); if (c) put(c) } else if (!p.weaponMesh && Array.isArray(chosen.carry)) for (const b of chosen.carry) (extras === NO_EXTRAS ? (extras = []) : extras).push(b)
      if (chosen.extra) for (const b of chosen.extra) (extras === NO_EXTRAS ? (extras = []) : extras).push(b)
    }
    if (extras !== NO_EXTRAS) {
      ROLES_SCRATCH.coat = coat; ROLES_SCRATCH.legs = legs; ROLES_SCRATCH.skin = skin; ROLES_SCRATCH.hair = hair; ROLES_SCRATCH.shoes = shoe
    }
  }
  // A hat of any kind goes over the hair, not through a knitted cap of the figure's own.
  if (hairstyle === 0 && extras !== NO_EXTRAS) {
    for (let ei = 0; ei < extras.length; ei++) { if (extras[ei].on === 'head' && extras[ei].at[1] > 2.4) { hairstyle = 1; break } }
  }
  const walking = p.walking ?? 0, running = walking * (p.running ?? 0), flinch = p.flinch ?? 0, down = p.down ?? 0, reading = p.reading ?? 0, filming = p.filming ?? 0, time = p.time ?? 0
  const stride = (p.stride ?? 0) * Math.PI * 2
  const rag = p.ragdollPose
  const feet = rag?.feetPos[1] ?? p.at[1]
  const ax = anchor[0], ay = anchor[1], az = anchor[2]
  const feetRel = feet - ay
  const seedHash = (s % 9973) / 9973
  const halfSc = sc * 0.5
  const outLen = out.length
  let n = at
  const place = (outFrame: Frame, of: Frame, x: number, y: number, z: number): Frame => child(outFrame, of, x * sc, y * sc, z * sc)
  /**
   * A shape in a part's frame: a box of cells, its cross-section rounded by `e` (2 an ellipse, 4 a soft square; 0 a
   * plain box), narrowed to `top` or `low` of its width at that end, and rounded off over `capT` and `capB` of
   * its length at each end. A limb is two of these that end round on the joint between them.
   */
  const shape = (f: Frame, x: number, y: number, z: number, w: number, h: number, d: number, colour: V3, made: number, e = 0, top = 1, low = 1, capT = 0, capB = 0) => {
    if (n + EACH > outLen || (rag && f === HEAD && !rag.visibility.segments.head)) return
    const sx = x * sc, sy = y * sc, sz = z * sc
    const f0 = f[0], f1 = f[1], f2 = f[2], f3 = f[3], f4 = f[4], f5 = f[5]
    out[n] = f[9] + f0 * sx + f3 * sy + f[6] * sz - ax
    out[n + 1] = f[10] + f1 * sx + f4 * sy + f[7] * sz - ay
    out[n + 2] = f[11] + f2 * sx + f5 * sy + f[8] * sz - az
    out[n + 3] = seedHash
    out[n + 4] = w * halfSc; out[n + 5] = h * halfSc; out[n + 6] = d * halfSc; out[n + 7] = CELL
    out[n + 8] = f0; out[n + 9] = f1; out[n + 10] = f2; out[n + 11] = feetRel
    out[n + 12] = f3; out[n + 13] = f4; out[n + 14] = f5; out[n + 15] = made
    out[n + 16] = colour[0]; out[n + 17] = colour[1]; out[n + 18] = colour[2]; out[n + 19] = e
    out[n + 20] = top; out[n + 21] = low; out[n + 22] = capT; out[n + 23] = capB
    n += EACH
  }
  const box = (f: Frame, x: number, y: number, z: number, w: number, h: number, d: number, colour: V3, made: number) => shape(f, x, y, z, w, h, d, colour, made)
  /** The boxes worn or carried on a part, drawn in that part's frame (a hand's from the hand, down the forearm). */
  const wornOn = (part: Part, f: Frame, dy = 0, wider = 1) => { for (let ei = 0; ei < extras.length; ei++) { const b = extras[ei]; if (b.on === part) { const r = b.form; shape(f, b.at[0] * wider, b.at[1] + dy, b.at[2], b.size[0] * (b.size[0] > 2 ? wider : 1), b.size[1], b.size[2], ROLES_SCRATCH[b.colour] ?? tint(b.colour), b.shiny ? LEATHER : CLOTH, r?.[0], r?.[1], r?.[2], r?.[3], r?.[4]) } } }

  // ── The pose: what each joint would be doing anyway, then whatever move is laid over it. ──
  const P = POSE
  P.fill(0)
  // Going down and getting up is by way of sitting: from lying the chest comes up first, then the feet come under
  // and the body stands. (Tipped over stiff on its heels it was a board.)
  const sat = smooth((1 - down) / 0.5) * (1 - smooth((0.5 - down) / 0.5)), fold = sat
  P[J.crouch] = flinch * 0.55 + sat * 0.75
  P[J.lie] = smooth((down - 0.3) / 0.7)
  // A walk, and a run. Each foot is put down ahead and stays where it is put while the body goes over it, then is
  // lifted and brought forward; the leg's two angles are whatever reaches it. A walker has both feet down between
  // steps, a runner neither, and the faster the run the longer it is in the air.
  const pace = p.pace ?? (p.running ? 18 + 16 * unsmooth(p.running) : 16), pair = strideAt(pace)
  const thigh = THIGH * tall, calf = CALF * tall, most = thigh + calf
  const planted = Math.min(0.62 - 0.27 * running, 1.15 * most / pair), travel = planted * pair
  // How high the hips ride: so that the leg is all but straight as the foot comes down, a little higher as the body
  // passes over it.
  const turns = (p.stride ?? 0) - 0.25, stood = thigh + calf * Math.cos(0.06)
  // Which leg someone standing has their weight off (-1 to 1): it changes every ten seconds or so, each at their own time.
  const shift = Math.max(-1, Math.min(1, 2.5 * Math.sin(time * 0.31 + s * 2.3) + 0.8 * Math.sin(time * 0.13 + s)))
  // The foot comes down a little ahead of the hips and leaves the ground further behind them: the hips need drop
  // only so far that the leg reaches the foot in front, and behind, the heel lifts for what the leg lacks.
  const front = travel * 0.38, behind = travel - front
  const lowest = Math.sqrt(Math.max(1, (most * 0.992) ** 2 - front * front))
  const heel = Math.max(0, Math.min(stood, lowest) - Math.sqrt(Math.max(0, (most * 0.992) ** 2 - behind * behind))) + 0.15
  for (const side of SIDES_2) {
    let at = turns + (side < 0 ? 0 : 0.5)
    at -= Math.floor(at)
    let ahead: number, up: number, toe: number
    if (at < planted) {
      const on = at / planted, off = smooth((on - 0.6) / 0.4)
      ahead = front - travel * on; up = heel * off
      // It lands on the heel with the toes up, lies flat, and leaves from the toes.
      toe = Math.asin(Math.min(0.9, up / 2.2)) - 0.22 * (1 - smooth(on / 0.18))
    } else {
      const back = (at - planted) / (1 - planted)
      ahead = -behind + travel * (1 - Math.cos(back * Math.PI)) / 2
      up = heel * (1 - back) ** 2 + (0.7 + 2.6 * running) * Math.sin(back * Math.PI) ** 1.5 * (1 + 0.6 * running * (1 - back))
      toe = Math.asin(Math.min(0.9, heel / 2.2)) * (1 - smooth(back / 0.5)) + (0.5 * running) * Math.sin(back * Math.PI) - 0.22 * smooth((back - 0.6) / 0.4)
    }
    TOES[side < 0 ? 0 : 1] = toe * walking
    // The hips are lowest as a foot comes down and all but as high as standing as the body passes over it: twice a
    // pair of steps, the same for both legs. (Kept low all the way, the walk was on bent knees.)
    const high = lowest + Math.max(0, stood * 0.985 - lowest) * (1 - 0.6 * running) * Math.sin(at * Math.PI * 2) ** 2
    const down = stood + walking * (Math.min(high, stood) - up - stood), reach = Math.min(Math.hypot(ahead * walking, down), most - 0.01), fore = ahead * walking
    const bend = Math.PI - Math.acos(Math.max(-1, Math.min(1, (thigh * thigh + calf * calf - reach * reach) / (2 * thigh * calf))))
    P[side < 0 ? J.swingL : J.swingR] = Math.atan2(fore, down) + Math.acos(Math.max(-1, Math.min(1, (thigh * thigh + reach * reach - calf * calf) / (2 * thigh * reach))))
    // Standing, the weight is on one leg and then the other: the knee of the leg it is off is eased, that foot a little ahead.
    const eased = (1 - walking) * Math.max(0, side * shift)
    P[side < 0 ? J.swingL : J.swingR] += eased * 0.16
    P[side < 0 ? J.kneeL : J.kneeR] = bend + eased * 0.3
    const arm = stride + (side < 0 ? Math.PI : 0)
    P[side < 0 ? J.liftL : J.liftR] = walking * (0.4 + 0.55 * running) * Math.sin(arm) + flinch * 2.5
    P[side < 0 ? J.bendL : J.bendR] = 0.12 + (1 - walking) * (0.14 + 0.1 * chance(s, side < 0 ? 46 : 47)) + walking * (0.22 + 0.2 * Math.max(0, Math.sin(arm))) + running * 1.3 + flinch * 1.9
    P[side < 0 ? J.outL : J.outR] = flinch * 0.25
  }
  // Between a runner's steps both feet are off the ground.
  const flight = planted < 0.5 ? Math.max(0, Math.sin(((((turns % 0.5) + 0.5) % 0.5) - planted) / (0.5 - planted) * Math.PI)) : 0
  P[J.rise] = walking * flight * Math.min(2.2, 0.5 + pair * 0.03)
  P[J.lean] = walking * 0.06 + running * 0.24 + flinch * 0.55 + fold * 1.25
  P[J.twist] = walking * Math.sin(stride) * -0.1 * (1 + running * 1.4)
  P[J.turn] = (p.glance ?? 0) + (1 - walking) * Math.sin(time * 0.23 + s * 1.7) * 0.25 * (1 - Math.max(reading, filming))
  P[J.nod] = reading * 0.45 - filming * 0.06 + flinch * 0.4
  // One arm holds an umbrella up, films ahead with a raised phone, or holds a phone down while reading.
  if (p.umbrella) { P[J.liftR] = 0.25 + flinch * 1.5; P[J.bendR] = 1.75 }
  // A hand that grips a thing picked up (held.ts) carries it up: the elbow bent, the forearm level, so the thing stands out of the fist where it is seen.
  else if (extras !== NO_EXTRAS && extras.some((b) => b.on === 'gripR')) { P[J.liftR] = 0.12 + P[J.liftR] * 0.25; P[J.bendR] = 1.45 + running * 0.2 + flinch * 0.4 }
  else if (filming > 0) {
    // Arm extended cleanly forward toward the street incident (not folded back into the face!), left arm relaxed.
    const sway = Math.sin(time * 1.7 + s * 3.1) * 0.04
    P[J.liftR] = P[J.liftR] * (1 - filming) + filming * (1.08 + sway)
    P[J.bendR] = P[J.bendR] * (1 - filming) + filming * 0.48
    P[J.outR] = P[J.outR] * (1 - filming) + filming * 0.06
    P[J.liftL] = P[J.liftL] * (1 - filming) + filming * 0.10
    P[J.bendL] = P[J.bendL] * (1 - filming) + filming * 0.24
    P[J.outL] = P[J.outL] * (1 - filming) + filming * 0.04
  }
  else if (reading > 0) { P[J.liftR] = P[J.liftR] * (1 - reading) + reading * 0.35; P[J.bendR] = P[J.bendR] * (1 - reading) + reading * 1.85 }
  // Struck, the body goes the way the blow pushed it: the chest over that way at once, the head a moment behind it,
  // the arms flung out, a knee giving; and upright again inside a second.
  if (p.struck && p.struck.t >= 0 && p.struck.t < 1 && down < 0.5) {
    const t = p.struck.t, hard = smooth(t / 0.07) * (1 - smooth((t - 0.22) / 0.7)), late = smooth((t - 0.05) / 0.1) * (1 - smooth((t - 0.3) / 0.6))
    // The way, as the body has it: ahead of it, and to its right.
    const ahead = p.struck.way[0] * Math.sin(p.yaw) - p.struck.way[2] * Math.cos(p.yaw), right = p.struck.way[0] * Math.cos(p.yaw) + p.struck.way[2] * Math.sin(p.yaw)
    P[J.lean] += ahead * 0.55 * hard; P[J.tilt] += right * 0.42 * hard; P[J.twist] += right * 0.25 * hard
    P[J.nod] += -ahead * 0.35 * (hard - late) + ahead * 0.3 * late
    P[J.crouch] += 0.2 * hard
    // The leg on the side it goes to takes a step that way to hold it up.
    P[ahead < 0 ? J.swingR : J.swingL] += -ahead * 0.35 * hard
    for (const side of SIDES_2) {
      P[side < 0 ? J.liftL : J.liftR] += (0.3 - ahead * 0.3) * hard
      P[side < 0 ? J.outL : J.outR] += (0.45 + side * right * 0.35) * hard
      P[side < 0 ? J.bendL : J.bendR] += 0.6 * hard
    }
  }
  let aim = p.move?.aim, going = false
  if (p.move) {
    const was = p.was, give = was ? smooth(p.move.t / GIVE) : 1
    if (was && give < 1) {
      // The move before gives way to this one: each joint goes from where that had it to where this has it.
      POSE_WAS.set(P)
      play(was.move, was.t, POSE_WAS)
      going = play(p.move.move, p.move.t, P)
      for (let c = 0; c < P.length; c++) P[c] = POSE_WAS[c] + (P[c] - POSE_WAS[c]) * give
      aim ??= was.aim
    } else going = play(p.move.move, p.move.t, P)
  }
  // A move that is aimed turns the body to what it is aimed at: the chest as far as a chest turns, the head the rest.
  // (Whoever moves the body turns its feet when it stands; walking, it faces where it goes and this is all of it.)
  if (aim && going) {
    const dx = aim[0] - p.at[0], dz = aim[2] - p.at[2]
    if (Math.hypot(dx, dz) > 3) {
      let by = Math.atan2(dx, -dz) - p.yaw
      by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
      const w = smooth(p.move!.t / 0.2), chest = Math.max(-1, Math.min(1, by))
      P[J.twist] += chest * w
      P[J.turn] = Math.max(-0.9, Math.min(0.9, by - chest)) * w
    }
  }

  // ── The body, built from the pose. ──
  // The legs first: how far each foot is under the hip says how high the hip is, so a foot is always on the
  // ground, the body rises and falls as it walks, and someone who sits is at the height of a seat.
  // Inside an enclosed car (`inCar`), legs extend forward into the footwell with low hips so feet stay above the floorpan and head stays under the roof.
  const crouch = P[J.crouch], sit = P[J.sit], lie = P[J.lie]
  let lSwing: number, lKnee: number, lDrop: number
  let rSwing: number, rKnee: number, rDrop: number
  if (inCar) {
    lSwing = rSwing = 1.74; lKnee = rKnee = 0.86
    lDrop = rDrop = thigh * Math.cos(1.74) + calf * Math.cos(1.74 - 0.86) + SOLE + 0.12
  } else {
    lSwing = P[J.swingL] + crouch * 0.9; lKnee = P[J.kneeL] + crouch * 1.7
    lSwing += (1.5 - lSwing) * sit; lKnee += (1.5 - lKnee) * sit
    lDrop = thigh * Math.cos(lSwing) + calf * Math.cos(lSwing - lKnee) + SOLE
    rSwing = P[J.swingR] + crouch * 0.9; rKnee = P[J.kneeR] + crouch * 1.7
    rSwing += (1.5 - rSwing) * sit; rKnee += (1.5 - rKnee) * sit
    rDrop = thigh * Math.cos(rSwing) + calf * Math.cos(rSwing - rKnee) + SOLE
  }
  const hipHigh = Math.max(lDrop, rDrop, inCar ? 2.15 : 1.2) + (inCar ? 0 : P[J.rise])
  const cosYaw = Math.cos(p.yaw), sinYaw = Math.sin(p.yaw)
  ROOT[0] = cosYaw; ROOT[1] = 0; ROOT[2] = sinYaw
  ROOT[3] = 0; ROOT[4] = 1; ROOT[5] = 0
  ROOT[6] = -sinYaw; ROOT[7] = 0; ROOT[8] = cosYaw
  ROOT[9] = p.at[0]; ROOT[10] = p.at[1]; ROOT[11] = p.at[2]
  // By its own up: the whole figure is turned about the feet, and all that hangs from the root turns with it.
  if (p.frame && Math.abs(p.frame[3]) < 0.99999) { const [x, y, z, w] = p.frame; for (let a = 0; a < 9; a += 3) { const vx = ROOT[a], vy = ROOT[a + 1], vz = ROOT[a + 2], tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx); ROOT[a] = vx + w * tx + (y * tz - z * ty); ROOT[a + 1] = vy + w * ty + (z * tx - x * tz); ROOT[a + 2] = vz + w * tz + (x * ty - y * tx) } }
  if (lie !== 0) {
    // Onto the back (or the front), about the heels; lying, the body is on what it stands on.
    const rise = Math.abs(lie) * 1.3
    ROOT[9] += ROOT[3] * rise; ROOT[10] += ROOT[4] * rise; ROOT[11] += ROOT[5] * rise
    pitch(ROOT, lie * Math.PI / 2)
  }
  const sway = inCar ? 0 : walking * Math.sin(stride) * 0.035 + (1 - walking) * (Math.sin(time * 0.6 + s) * 0.008 - shift * 0.035)
  place(HIP, ROOT, 0, hipHigh, 0)
  roll(HIP, sway)
  if (rag) {
    for (const cap of rag.stumpCaps) shape(cap.frame, 0, 0, 0, 2 * cap.radius, 0.5, 2 * cap.radius, skin, SKIN, 4)
    if (!rag.visibility.segments.pelvis) return n
    HIP.set(rag.limbs[BONE.Pelvis].frame)
  }
  // How much of it is drawn: all of it near, less across a street, the least from far off.
  const close = level === 0, near = level <= 1, fine = level <= 2
  const shade = shadeInto
  // What the figure's own number says of its build and how it is dressed besides: broad in the shoulder or the hip,
  // a jacket open over something, a jumper, or a shirt tucked in.
  const wide = chance(s, 41), shoulders = 1.05 - 0.1 * wide, hips = 0.95 + 0.12 * wide
  const waist = 0.8 + 0.16 * chance(s, 42) ** 2
  const top = long ? 0 : suit ? 5 : plain ? 1 : 2 + Math.floor(chance(s, 40) * 3)
  const under = pick(UNDER, s, 44)
  for (let si = 0; si < 2; si++) {
    const side = SIDES_2[si]
    const legSwing = side < 0 ? lSwing : rSwing, legKnee = side < 0 ? lKnee : rKnee
    place(LEG, HIP, side * 1.02 * broad * hips, 0, 0)
    pitch(LEG, legSwing)
    if (rag) {
      const thigh = rag.limbs[side < 0 ? BONE.ThighL : BONE.ThighR]
      if (!thigh.visible) continue
      LEG.set(thigh.frame)
    }
    // A thigh ends round at the hip and at the knee, and a shin begins round there: bent, the knee is whole.
    shape(LEG, 0, -THIGH * tall / 2 + 0.05, 0, 1.65, THIGH * tall + 1.1, 1.9, legs, CLOTH, 2.6, 1, 0.82, 0.2, 0.2)
    place(SHIN, LEG, 0, -THIGH * tall, 0)
    pitch(SHIN, -legKnee)
    if (rag) {
      const shin = rag.limbs[side < 0 ? BONE.ShinL : BONE.ShinR]
      if (!shin.visible) continue
      SHIN.set(shin.frame)
    }
    shape(SHIN, 0, -CALF * tall / 2 + 0.3, 0.08, 1.45, CALF * tall + 0.6, 1.55, legs, CLOTH, 2.6, 1, 0.8, 0.3, 0)
    place(FOOT, SHIN, 0, -CALF * tall, 0)
    // The foot lies level on the ground but as the walk has it: toes up as it lands, down as it leaves.
    pitch(FOOT, legKnee - legSwing - TOES[si])
    // A shoe is long the way the foot points: its shape is told along that (right, ahead, up).
    if (rag) {
      const foot = rag.limbs[side < 0 ? BONE.FootL : BONE.FootR]
      if (!foot.visible) continue
      FOOT.set(foot.frame)
    }
    AX[0] = FOOT[0]; AX[1] = FOOT[1]; AX[2] = FOOT[2]
    AX[3] = -FOOT[6]; AX[4] = -FOOT[7]; AX[5] = -FOOT[8]
    AX[6] = FOOT[3]; AX[7] = FOOT[4]; AX[8] = FOOT[5]
    AX[9] = FOOT[9]; AX[10] = FOOT[10]; AX[11] = FOOT[11]
    shape(AX, 0, 0.62, -0.08, 1.3, 2.8, 0.85, shoe, LEATHER, 3, 0.8, 0.95, 0.3, 0.12)
    if (fine) box(FOOT, 0, -0.5, -0.62, 1.36, 0.14, 2.84, shade(shoe, 0.5), LEATHER)
  }
  // The trunk: hips, then the chest, narrower at the waist and round over the shoulders.
  shape(HIP, 0, 0.45, 0, 3.55 * broad * hips, 2, 2, long ? coat : legs, CLOTH, 3.5, 0.94, 1, 0, 0.3)
  place(CHEST, HIP, 0, 1.2, 0)
  // (A frame turned about its right by a positive angle tips its top back: a hanging limb swings forward, a chest leans back.)
  pitch(CHEST, inCar ? 0.20 : -P[J.lean])
  roll(CHEST, -sway * 1.6 + P[J.tilt])
  turn(CHEST, inCar ? 0 : P[J.twist])
  if (rag) {
    if (!rag.visibility.segments.chest) return n
    CHEST.set(rag.limbs[BONE.Chest].frame)
  }
  const across = 3.8 * broad * shoulders
  shape(CHEST, 0, 2.4, 0, across, 5, 2.25, coat, CLOTH, 4, 1, waist, 0.16, 0)
  if (long) {
    // A long coat hangs to the knee, its collar stands, its front is buttoned. Its skirt is two panels split at the
    // front and the back, each hung from the hip joint on its side and swung most of the way with that thigh: the
    // leg stays inside its panel through a stride, and the coat opens between them as the legs part. (#255: hung
    // stiff from the hips as one box, the forward thigh came out through it mid-stride.)
    const coatWide = 4.05 * broad * hips, skirtLong = 4.3 * (1 - sit * 0.6)
    for (const side of SIDES_2) {
      const pivot = side * 1.02 * broad * hips
      child(T, HIP, pivot, 0, 0)
      pitch(T, rag ? 0 : (side < 0 ? lSwing : rSwing) * SKIRT_SWING)
      shape(T, side * coatWide / 4 - pivot, -1.9, 0.08, coatWide / 2 + 0.1, skirtLong, 2.9, coat, CLOTH, 6, 0.92, 1, 0, 0)
      if (fine) box(T, side * 0.06 - pivot, -1.7, -1.38, 0.12, skirtLong * 0.84, 0.1, shade(coat, 0.55), CLOTH)
    }
    // A gore between the panels at the back, swung half way between the thighs and standing just proud of them: the
    // skirt is one cloth from behind, with a vent up from its hem, not two tubes with a groove down between them.
    // (Its top is a hair under the panels', where the hips cover it, so that world-art tells it from them.)
    child(T, HIP, 0, 0, 0)
    pitch(T, rag ? 0 : (lSwing + rSwing) / 2 * SKIRT_SWING)
    shape(T, 0, -1.9 - skirtLong * 0.0025, 0.35, 2.4, skirtLong * 0.995, 2.4, coat, CLOTH, 6, 0.92, 1, 0, 0)
    if (fine) box(T, 0, -1.9 - skirtLong * 0.3, 1.56, 0.1, skirtLong * 0.4, 0.06, shade(coat, 0.55), CLOTH)
    if (fine) {
      for (const lapel of SIDES_2) { place(T, CHEST, lapel * 0.62, 4.0, -1.24); roll(T, lapel * 0.42); box(T, 0, 0, 0, 0.7, 1.9, 0.14, shade(coat, 0.82), CLOTH) }
      box(CHEST, 0, 4.55, -1.16, 0.75, 0.9, 0.1, under, CLOTH)
      if (near) for (let k = 0; k < 3; k++) box(CHEST, 0.45, 2.7 - k * 1.05, -1.25, 0.25, 0.25, 0.1, shade(coat, 0.45), LEATHER)
      box(HIP, 0, 1.15, 0, 3.6 * broad * waist + 0.25, 0.4, 2.5, shade(coat, 0.7), CLOTH)
    }
  } else if (top === 2) {
    // A jacket open over what is under it, its hem below the belt.
    shape(HIP, 0, 0.75, 0, 3.7 * broad * hips, 1.5, 2.25, coat, CLOTH, 4, 0.96, 1, 0, 0)
    if (fine) {
      box(CHEST, 0, 2.3, -1.16, 1.0, 4.7, 0.1, under, CLOTH)
      box(HIP, 0, 0.75, -1.16, 1.0, 1.5, 0.1, under, CLOTH)
      for (const lapel of SIDES_2) { place(T, CHEST, lapel * 0.78, 4.25, -1.24); roll(T, lapel * 0.3); box(T, 0, 0, 0, 0.6, 1.3, 0.12, shade(coat, 0.8), CLOTH) }
    }
  } else if (top === 5) {
    // A suit's jacket: its hem over the hips, lapels down to the button, the shirt between them.
    shape(HIP, 0, 0.75, 0, 3.7 * broad * hips, 1.5, 2.25, coat, CLOTH, 4, 0.96, 1, 0, 0)
    if (fine) {
      for (const lapel of SIDES_2) { place(T, CHEST, lapel * 0.66, 3.95, -1.2); roll(T, lapel * 0.36); box(T, 0, 0, 0, 0.55, 2.1, 0.14, shade(coat, 1.35), CLOTH) }
      if (near) for (let k = 0; k < 2; k++) box(CHEST, 0, 2.3 - k * 0.9, -1.2, 0.25, 0.25, 0.1, shade(coat, 0.5), LEATHER)
      box(HIP, 0, 0.5, -1.16, 0.1, 1, 0.1, shade(coat, 0.5), CLOTH)
    }
  } else if (top === 3) {
    // A jumper: a band at the hem, another at the neck.
    shape(HIP, 0, 0.95, 0, 3.65 * broad * hips, 1.1, 2.25, coat, CLOTH, 4, 1, 1, 0, 0)
    if (fine) { box(HIP, 0, 0.55, 0, 3.7 * broad * hips, 0.4, 2.36, shade(coat, 0.78), CLOTH); shape(CHEST, 0, 4.95, 0, 1.7, 0.5, 1.7, shade(coat, 0.78), CLOTH, 2.2) }
  } else if (top === 4 && fine) {
    // A shirt tucked in: a belt and its buckle, a collar, buttons.
    box(HIP, 0, 1.2, 0, 3.5 * broad * waist + 0.3, 0.4, 2.3, BELT, LEATHER)
    if (near) box(HIP, 0, 1.2, -1.18, 0.5, 0.4, 0.1, BUCKLE, LEATHER)
    for (const wing of SIDES_2) { place(T, CHEST, wing * 0.5, 4.75, -1.15); roll(T, wing * -0.5); box(T, 0, 0, 0, 0.8, 0.45, 0.14, shade(coat, 1.15), CLOTH) }
    if (near) for (let k = 0; k < 4; k++) box(CHEST, 0, 3.9 - k * 0.95, -1.22, 0.2, 0.2, 0.08, shade(coat, 0.6), LEATHER)
  }
  if (scarf) {
    shape(CHEST, 0, 5.1, -0.05, 2.55, 1.05, 2.6, bright, CLOTH, 3, 1, 1, 0.4, 0.4)
    if (fine) box(CHEST, 0.6, 3.75, -1.3, 0.75, 2.4, 0.3, bright, CLOTH)
  }
  if (bag === 1) {
    // A pack on the back, its straps over the shoulders.
    shape(CHEST, 0, 2.6, 1.85, 2.75, 3.75, 1.5, pick(LEGS, s, 13), CLOTH, 4, 0.9, 1, 0.25, 0.1)
    if (fine) {
      box(CHEST, 0, 1.9, 2.62, 1.9, 1.5, 0.2, shade(pick(LEGS, s, 13), 0.7), CLOTH)
      for (const strap of SIDES_2) { box(CHEST, strap * 1.15 * broad, 3.3, -1.24, 0.4, 3.2, 0.1, shade(pick(LEGS, s, 13), 0.7), CLOTH); box(CHEST, strap * 1.15 * broad, 4.98, 0.2, 0.4, 0.12, 2.9, shade(pick(LEGS, s, 13), 0.7), CLOTH) }
    }
  } else if (bag === 2 && fine) {
    // A bag at the hip, its strap across the chest.
    shape(HIP, 2.15 * broad * hips, 0.2, 0.1, 0.95, 2.5, 3, pick(BRIGHT, s, 14), LEATHER, 5, 1, 1, 0, 0.2)
    box(HIP, 2.68 * broad * hips, 0.9, 0.1, 0.1, 1.1, 3.05, shade(pick(BRIGHT, s, 14), 0.7), LEATHER)
    for (const face of SIDES_2) { place(T, CHEST, 0.15, 2.9, face * 1.24); roll(T, -0.62 * face); box(T, 0, 0, 0, 0.35, 5.9, 0.1, shade(pick(BRIGHT, s, 14), 0.6), LEATHER) }
  }
  // What is worn on the trunk is as broad as the trunk is (it was told for a body of the usual breadth).
  if (p.chest && p.chest.length >= 12) {
    for (let i = 0; i < 9; i++) p.chest[i] = CHEST[i]
    for (let a = 0; a < 3; a++) p.chest[9 + a] = CHEST[9 + a] + CHEST[3 + a] * 3.3
  }
  if (extras !== NO_EXTRAS) { wornOn('hip', HIP, 0, Math.max(1, broad * hips)); wornOn('chest', CHEST, 0, Math.max(1, across / 3.7)) }
  // The head: a neck, a skull narrower at the jaw, a face, ears, hair.
  place(HEAD, CHEST, 0, 4.9, 0)
  turn(HEAD, inCar ? Math.max(-0.4, Math.min(0.4, P[J.turn])) : P[J.turn])
  pitch(HEAD, inCar ? -0.16 : -P[J.nod])
  if (rag) HEAD.set(rag.limbs[BONE.Head].frame)
  if (fine) shape(HEAD, 0, 0.3, 0.05, 1.15, 1.1, 1.2, skin, SKIN, 2)
  shape(HEAD, 0, 1.75, -0.05, 1.75, 2.25, 2, skin, SKIN, 4, 1, 0.86, 0.3, 0)
  if (fine) {
    // Brows, eyes with their whites, a nose that stands out, a mouth: what makes it a face from across a street.
    FACE_SHADOW[0] = skin[0] * 0.62; FACE_SHADOW[1] = skin[1] * 0.55; FACE_SHADOW[2] = skin[2] * 0.52
    const shadow: V3 = FACE_SHADOW, brow = shade(hair, hairstyle < 0 ? 0.6 : 0.75, FACE_BROW)
    for (const eye of SIDES_2) {
      box(HEAD, eye * 0.42, 1.95, -1.08, 0.25, 0.25, 0.1, EYE, LEATHER)
      if (near) box(HEAD, eye * 0.47, 2.2, -1.08, 0.6, 0.1, 0.12, brow, HAIR)
      if (near) box(HEAD, eye * 0.93, 1.75, 0, 0.16, 0.6, 0.45, skin, SKIN)
    }
    box(HEAD, 0, 1.58, -1.17, 0.3, 0.7, 0.26, shade(skin, 0.9), SKIN)
    box(HEAD, 0, 1.08, -1.04, 0.75, 0.12, 0.1, shadow, SKIN)
    
  }
  if (beard && hairstyle !== 0 && fine) {
    shape(HEAD, 0, 0.98, -0.2, 1.85, 0.95, 1.8, hair, HAIR, 3.2, 1, 0.82, 0, 0.3)
    box(HEAD, 0, 1.25, -1.06, 0.95, 0.16, 0.1, hair, HAIR)
  }
  if (hairstyle === 0) {
    // A knitted cap pulled down: a dome, and its band turned up (kept flush to the skull inside a car roof).
    shape(HEAD, 0, inCar ? 2.62 : 2.75, 0, 2, inCar ? 0.72 : 1, 2.25, bright, CLOTH, 3, 1, 1, 0.8, 0)
    if (fine) shape(HEAD, 0, 2.45, 0, 2.2, 0.45, 2.45, shade(bright, 0.8), CLOTH, 3.2)
  } else if (hairstyle > 0) {
    // Hair: a cap of it over the crown and down the back of the head, and what each cut adds.
    shape(HEAD, 0, 2.7, 0.1, 2, 0.75, 2.25, hair, HAIR, 3, 1, 1, 0.65, 0)
    shape(HEAD, 0, 1.75, 0.75, 2, 1.75, 1, hair, HAIR, 3.4, 1, 0.9, 0.2, 0.3)
    if (fine) for (const lock of SIDES_2) box(HEAD, lock * 0.93, 2.15, 0.25, 0.2, 0.5, 1.1, hair, HAIR)
    if (hairstyle === 2 && fine) { box(HEAD, 0.35, 2.5, -1.0, 1.2, 0.3, 0.25, hair, HAIR); for (const lock of SIDES_2) box(HEAD, lock * 0.94, 1.9, 0.3, 0.25, 1, 1.25, hair, HAIR) }
    if (hairstyle === 3) {
      // Long, to the shoulders, and down beside the face.
      shape(HEAD, 0, 0.75, 0.9, 2.1, 2.7, 0.8, hair, HAIR, 3.4, 1, 0.85, 0.1, 0.35)
      if (fine) for (const lock of SIDES_2) shape(HEAD, lock * 0.95, 1.45, 0.1, 0.4, 2.3, 1.3, hair, HAIR, 3, 1, 0.7, 0.1, 0.4)
    } else if (hairstyle === 4) {
      // Tied back: a knot behind the crown, a fringe.
      shape(HEAD, 0, 2.35, 1.35, 1.05, 1.05, 1.05, hair, HAIR, 2, 1, 1, 0.5, 0.5)
      if (fine) box(HEAD, 0.3, 2.5, -1.0, 1.3, 0.3, 0.25, hair, HAIR)
    }
  }
  if (extras !== NO_EXTRAS) wornOn('head', HEAD)
  // Arms: each lifts, goes out from the body and bends as the pose says; one that aims lies straight along the
  // line from its shoulder to what is aimed at.
  for (const side of SIDES_2) {
    const holds = !inCar && side > 0 && (p.umbrella || reading > 0 || filming > 0)
    const lap = inCar && p.passenger
    let lift = lap ? 0.2 : inCar ? 0.62 : P[side < 0 ? J.liftL : J.liftR], bend = lap ? 0.95 : inCar ? 0.63 : P[side < 0 ? J.bendL : J.bendR], out = inCar ? -0.14 : P[side < 0 ? J.outL : J.outR], round = 0
    const aims = inCar ? 0 : P[side < 0 ? J.aimL : J.aimR]
    place(ARM, CHEST, side * (2.05 * broad * shoulders + 0.5), 4.4, 0)
    if (aims > 0) {
      // Which way the thing is from this shoulder, in the chest's own frame: to the right, up, ahead. With nothing to aim at, straight ahead.
      let rightward = -side * 0.12, up = 0, ahead = 1
      if (aim) { const dx = aim[0] - ARM[9], dy = aim[1] - ARM[10], dz = aim[2] - ARM[11]; rightward = dx * CHEST[0] + dy * CHEST[1] + dz * CHEST[2]; up = dx * CHEST[3] + dy * CHEST[4] + dz * CHEST[5]; ahead = -(dx * CHEST[6] + dy * CHEST[7] + dz * CHEST[8]) }
      const safeAhead = Math.max(ahead, 0.35)
      round = Math.max(-1.5, Math.min(1.5, Math.atan2(rightward, safeAhead))) * aims
      lift += (Math.PI / 2 + Math.atan2(up, Math.hypot(rightward, Math.max(0, ahead))) - lift) * aims
      bend += (0.05 - bend) * aims; out *= 1 - aims
    }
    turn(ARM, round)
    roll(ARM, side * (0.06 + out))
    pitch(ARM, lift)
    if (rag) {
      const arm = rag.limbs[side < 0 ? BONE.UpperArmL : BONE.UpperArmR]
      if (!arm.visible) continue
      ARM.set(arm.frame)
    }
    // An upper arm is round at the shoulder and the elbow, a forearm narrows to the wrist.
    shape(ARM, 0, -1.75, 0, 1.32, 3.8, 1.5, coat, CLOTH, 2.6, 1, 0.88, 0.36, 0.18)
    place(FORE, ARM, 0, -3.4, 0)
    pitch(FORE, bend)
    if (rag) {
      const forearm = rag.limbs[side < 0 ? BONE.ForearmL : BONE.ForearmR]
      if (!forearm.visible) continue
      FORE.set(forearm.frame)
    }
    shape(FORE, 0, -1.3, 0, 1.24, 3.7, 1.34, coat, CLOTH, 2.6, 1, 0.8, 0.28, 0)
    placed(FORE, 0, -3.55, -0.05, GRIPS[side < 0 ? 0 : 1])
    if (side > 0 && p.handR && p.handR.length >= 12) {
      for (let i = 0; i < 9; i++) p.handR[i] = FORE[i]
      for (let a = 0; a < 3; a++) p.handR[9 + a] = FORE[9 + a] + FORE[3 + a] * -3.5
      p.handDrawn = undefined
    }
    if (fine) {
      // A hand: a palm that narrows to the fingers, and a thumb.
      shape(FORE, 0, -3.6, -0.05, 0.55, 1.2, 0.95, hands, SKIN, 3, 1, 0.8, 0, 0.4)
      if (near) box(FORE, -side * 0.05, -3.45, -0.6, 0.3, 0.55, 0.3, hands, SKIN)
    }
    if (extras !== NO_EXTRAS) wornOn(side > 0 ? 'handR' : 'handL', FORE, -3.5)
    if (side > 0 && extras !== NO_EXTRAS) wornOn('gripR', FORE, -3.5)
    if (holds && p.umbrella) {
      // The shaft stands upright whatever the arm does, and the canopy is a shallow dome with its ribs' ends.
      place(HELD, FORE, 0, -3.5, 0)
      for (let a = 0; a < 3; a++) { HELD[a] = ROOT[a]; HELD[3 + a] = a === 1 ? 1 : 0; HELD[6 + a] = ROOT[6 + a] }
      const dark = pick(COATS, s, 15), canopy = chance(s, 16) < 0.35 ? bright : dark
      box(HELD, 0, 4.2, 0, 0.3, 10, 0.3, SHOES[0], LEATHER)
      shape(HELD, 0, 9.1, 0, 11.5, 1.6, 11.5, canopy, CLOTH, 2, 0.35, 1, 0.5, 0)
      box(HELD, 0, 10.1, 0, 0.3, 0.8, 0.3, SHOES[0], LEATHER)
    } else if (holds && filming > 0 && fine) {
      // Upright smartphone held out in front of the extended hand: dark chassis, emissive bright screen facing the filmer (+z), glowing red REC lens facing the street (-z).
      place(HELD, FORE, 0, -3.55, 0)
      for (let a = 0; a < 3; a++) { HELD[a] = ROOT[a]; HELD[3 + a] = a === 1 ? 1 : 0; HELD[6 + a] = ROOT[6 + a] }
      pitch(HELD, -0.10)
      box(HELD, 0, 0.72, -0.20, 0.96, 1.82, 0.22, SHOES[0], LEATHER)
      box(HELD, 0, 0.74, -0.06, 0.78, 1.54, 0.08, PHONE_SCREEN_COL, SCREEN)
      box(HELD, 0.22, 1.32, -0.34, 0.26, 0.26, 0.08, PHONE_REC_COL, SCREEN)
    } else if (holds && fine) {
      box(FORE, 0, -3.9, -0.5, 0.75, 1.5, 0.2, SHOES[0], LEATHER)
    }
  }
  if ((p.canopy ?? 0) > 0 && !rag) {
    // Its harness on the chest and the risers from the shoulders to the hands; over them the canopy itself.
    box(CHEST, 0, 3.1, 1.75, 3.1, 4.2, 1.5, CHUTE_WEB, CLOTH)
    box(CHEST, 0, 2.2, 0, across + 0.2, 0.4, 2.45, CHUTE_WEB, CLOTH)
    for (const side of SIDES_2) {
      const grip = GRIPS[side < 0 ? 0 : 1], shoulder = placed(CHEST, side * 1.25 * broad, 4.85, 0.35)
      box(T, 0, 0, 0, 0.4, along(T, shoulder, grip), 0.16, CHUTE_WEB, CLOTH)
    }
    CAN.set(ROOT)
    for (let a = 0; a < 3; a++) CAN[9 + a] = CHEST[9 + a] + ROOT[3 + a] * CHUTE.skirt
    n = packCanopy(p.canopy!, out, n, anchor, seedHash, feetRel, fine)
  }
  return n
}

/**
 * Writes an open canopy, its skirt's middle at `CAN` and upright by it, its lines to the two hands in `GRIPS`: a line
 * from the foot of every seam to the hand on its side, and the dome, filling as it opens.
 */
function packCanopy(opened: number, out: Float32Array, at: number, anchor: V3, seedHash: number, feetRel: number, fine: boolean): number {
  let n = at
  const part = (f: Frame, y: number, w: number, h: number, d: number, colour: V3, e = 0, top = 1, low = 1) => {
    if (n + EACH > out.length) return
    for (let a = 0; a < 3; a++) { out[n + a] = f[9 + a] + f[3 + a] * y - anchor[a]; out[n + 8 + a] = f[a]; out[n + 12 + a] = f[3 + a]; out[n + 16 + a] = colour[a] }
    out[n + 3] = seedHash
    out[n + 4] = w * 0.5; out[n + 5] = h * 0.5; out[n + 6] = d * 0.5; out[n + 7] = CELL
    out[n + 11] = feetRel; out[n + 15] = CLOTH
    out[n + 19] = e; out[n + 20] = top; out[n + 21] = low; out[n + 22] = 0; out[n + 23] = 0
    n += EACH
  }
  const open = smooth(opened), wide = 0.3 + 0.7 * open, C = CHUTE
  const rx = C.across / 2 * wide, rz = C.deep / 2 * wide, high = C.high * (0.55 + 0.45 * open)
  // Its radius at a way round (radians from its right towards its back): an ellipse `across` by `deep`.
  const reach = (way: number) => 1 / Math.hypot(Math.cos(way) / rx, Math.sin(way) / rz)
  const end = [0, 0, 0]
  for (let k = 0; k < C.gores; k++) {
    const way = (k + 0.5) * Math.PI * 2 / C.gores, r = reach(way) * swell(0)
    placed(CAN, Math.cos(way) * r, 0, Math.sin(way) * r, end)
    part(T, 0, 0.18, along(T, end, GRIPS[Math.cos(way) < 0 ? 0 : 1]), 0.18, CHUTE_LINE)
  }
  // The courses, each a ring of the dome between two heights (round as an ellipsoid is, from skirt to crown), and
  // over them the seams that join its panels, each a rib across the whole dome through its crown.
  for (let c = 0; c + 1 < COURSES.length; c++) {
    const [t0, band] = COURSES[c], t1 = COURSES[c + 1][0]
    // (A course is drawn as wide as its wider end and narrowed to the other: a shape is never wider than its box.)
    const r0 = swell(t0), r1 = swell(t1), wide = Math.max(r0, r1), y = high * (t0 + t1) / 2, h = high * (t1 - t0)
    part(CAN, y, 2 * rx * wide, h, 2 * rz * wide, band ? CHUTE_BAND : CHUTE_CLOTH, 2, r1 / wide, r0 / wide)
    if (!fine) continue
    for (let k = 0; k < C.gores / 2; k++) {
      const way = (k + 0.5) * Math.PI * 2 / C.gores, r = reach(way)
      child(T, CAN, 0, 0, 0)
      turn(T, way)
      const rim = r * wide + 0.18
      part(T, y, 2 * rim, h + 0.1, 0.3, CHUTE_SEAM, 0, (r * r1 + 0.18) / rim, (r * r0 + 0.18) / rim)
    }
  }
  return n
}

/** The canopy over someone drawn as their own character (#2405): the same one `figure()` hangs from, and nothing of a body. */
export function drawCanopy(p: Person, out: Float32Array, at: number, anchor: V3, far: number = 0): number {
  if (!((p.canopy ?? 0) > 0) || p.ragdollPose) return at
  const c = Math.cos(p.yaw), s = Math.sin(p.yaw), held = p.risers
  for (let k = 0; k < 6; k++) GRIPS[k < 3 ? 0 : 1][k % 3] = p.at[k % 3] + (held ? held[k] : k % 3 === 1 ? 17 : 0)
  CAN.fill(0)
  CAN[0] = c; CAN[2] = s; CAN[4] = 1; CAN[6] = -s; CAN[8] = c
  // (A figure's chest hangs about 10.5 cells over its feet.)
  CAN[9] = p.at[0]; CAN[10] = p.at[1] + 10.5 + CHUTE.skirt; CAN[11] = p.at[2]
  return packCanopy(p.canopy!, out, at, anchor, (p.seed % 9973) / 9973, p.at[1] - anchor[1], far < 2)
}

/**
 * Stabilizes an animated character's right-hand weapon attachment frame (`p.handR`) so firearms stay
 * aligned toward `p.move?.aim` (or `p.yaw` forward) during strafing, clip crossfades, and `±π` yaw wraps
 * without spinning or flipping backwards, while keeping valid recoil kick within a tight forward cone.
 */
export function stabilizeWeaponHandFrame(p: Person, h: Float64Array): boolean {
  if (p.inCar || p.ragdollPose || (p.down ?? 0) > 0.25) return false
  if (h.length < 12) return false
  const rLenSq = h[0] * h[0] + h[1] * h[1] + h[2] * h[2]
  if (!(rLenSq > 0.25)) return false
  const tool = p.weaponAnim?.tool ?? null
  if (weaponAnimFamilyOf(tool) === 'other') return false
  // Let a lowered sidearm follow the wrist and a carried rifle follow both palms.
  if (p.own && !p.move?.aim && !p.weaponAnim?.ads) return false
  const tr = p.weaponAnim?.transition
  if (tr && tr.t < tr.duration) {
    const frac = tr.t / Math.max(0.05, tr.duration)
    if (tr.kind === 'pistolHolster' || tr.kind === 'rifleHolster') return false
    if ((tr.kind === 'pistolDraw' || tr.kind === 'rifleDraw' || tr.kind === 'pistolToRifle' || tr.kind === 'rifleToPistol') && frac < 0.65) {
      return false
    }
  }

  const yawFx = Math.sin(p.yaw), yawFz = -Math.cos(p.yaw)
  const yawRx = Math.cos(p.yaw), yawRz = Math.sin(p.yaw)
  let wx = yawFx, wy = 0, wz = yawFz
  if (p.move?.aim) {
    const dx = p.move.aim[0] - h[9], dy = p.move.aim[1] - h[10], dz = p.move.aim[2] - h[11]
    const dLen = Math.hypot(dx, dy, dz)
    if (dLen > 3) {
      const ax = dx / dLen
      const ay = Math.max(-0.85, Math.min(0.85, dy / dLen))
      const az = dz / dLen
      let hFwd = ax * yawFx + az * yawFz
      const hRight = ax * yawRx + az * yawRz
      if (hFwd < 0.25) hFwd = 0.25
      const hHoriz = Math.hypot(hFwd, hRight) || 1
      const horizScale = Math.sqrt(Math.max(0.01, 1 - ay * ay)) / hHoriz
      wx = (yawFx * hFwd + yawRx * hRight) * horizScale
      wy = ay
      wz = (yawFz * hFwd + yawRz * hRight) * horizScale
    }
  }

  // Raw barrel axis is -Y (-col1). Preserve bounded natural recoil/fire sway only when already near forward aim.
  let fx = wx, fy = wy, fz = wz
  const rawLen = Math.hypot(h[3], h[4], h[5])
  if (rawLen > 1e-4) {
    const rfx = -h[3] / rawLen, rfy = -h[4] / rawLen, rfz = -h[5] / rawLen
    const d = rfx * wx + rfy * wy + rfz * wz
    if (d > 0.72) {
      let px = rfx - d * wx, py = rfy - d * wy, pz = rfz - d * wz
      const pLen = Math.hypot(px, py, pz)
      const maxSin = 0.14
      const swayScale = (pLen > maxSin ? maxSin / pLen : 1) * 0.45
      px *= swayScale; py *= swayScale; pz *= swayScale
      const tx = wx + px, ty = wy + py, tz = wz + pz
      const tLen = Math.hypot(tx, ty, tz) || 1
      fx = tx / tLen; fy = ty / tLen; fz = tz / tLen
    }
  }

  let rx = -fz, ry = 0, rz = fx // cross(fwd, [0, 1, 0]) = (fy*0 - fz*1, fz*0 - fx*0, fx*1 - fy*0) = (-fz, 0, fx)
  let rl = Math.hypot(rx, ry, rz)
  if (rl < 1e-4) { rx = yawRx; ry = 0; rz = yawRz; rl = Math.hypot(rx, ry, rz) || 1 }
  rx /= rl; ry /= rl; rz /= rl
  const ux = ry * fz - rz * fy
  const uy = rz * fx - rx * fz
  const uz = rx * fy - ry * fx

  h[0] = rx;  h[1] = ry;  h[2] = rz
  h[3] = -fx; h[4] = -fy; h[5] = -fz
  h[6] = -ux; h[7] = -uy; h[8] = -uz
  return true
}

/** The visible hand frame for a carried prop, including character draw and holster timing. */
function carryHand(p: Pick<Person, 'inCar' | 'handR' | 'handDrawn' | 'weaponAnim'>): Float64Array | null {
  if (p.inCar) return null
  const h = p.handR
  if (!h || h.length < 12 || !(h[0] * h[0] + h[1] * h[1] + h[2] * h[2] > 0.25)) return null
  const tr = p.weaponAnim?.transition
  if (tr && tr.t < tr.duration) {
    const frac = tr.t / Math.max(0.05, tr.duration)
    if ((tr.kind === 'pistolDraw' || tr.kind === 'rifleDraw') && frac < 0.28) return null
    if ((tr.kind === 'pistolHolster' || tr.kind === 'rifleHolster') && frac >= 0.62) return null
  }
  return p.handDrawn ?? h
}

/** Packs the hand frame gameplay uses, or the one a swinging pistol is drawn in, into the mesh shader's instance layout. */
export function packWeaponFrame(p: Pick<Person, 'weaponMesh' | 'handR' | 'handDrawn' | 'inCar' | 'weaponAnim'>, out: Float32Array, at: number, anchor: V3): boolean {
  if (!p.weaponMesh) return false
  const h = carryHand(p)
  if (!h) return false
  for (let axis = 0; axis < 3; axis++) {
    out[at + axis * 4] = h[axis * 3]
    out[at + axis * 4 + 1] = h[axis * 3 + 1]
    out[at + axis * 4 + 2] = h[axis * 3 + 2]
    out[at + axis * 4 + 3] = h[9 + axis] - anchor[axis]
  }
  return true
}

/** Draws rule-supplied and picked-up props when the person is a skinned character. */
export function drawHandCarry(p: Person, out: Float32Array, at: number, anchor: V3): number {
  const chosen = p.look
  if (!chosen?.carry || p.weaponMesh) return at
  const h = carryHand(p)
  if (!h) return at
  let carryBoxes: readonly Extra[] | null = null
  if (typeof chosen.carry === 'string') {
    const c = named(CARRIED, chosen.carry)
    if (c) carryBoxes = c.thing.boxes.map((b) => (b.colour === 'own' ? { ...b, colour: c.own } : b))
  } else {
    carryBoxes = chosen.carry
  }
  if (!carryBoxes || carryBoxes.length === 0) return at

  const ax = anchor[0], ay = anchor[1], az = anchor[2]
  const feetRel = (p.ragdollPose?.feetPos[1] ?? p.at[1]) - ay
  const seedHash = (p.seed % 9973) / 9973
  const outLen = out.length
  const h0 = h[0], h1 = h[1], h2 = h[2]
  const h3 = h[3], h4 = h[4], h5 = h[5]
  const h6 = h[6], h7 = h[7], h8 = h[8]
  const ox = h[9], oy = h[10], oz = h[11]
  let n = at
  for (let i = 0; i < carryBoxes.length; i++) {
    const b = carryBoxes[i]
    if (b.on !== 'handR' && b.on !== 'gripR') continue
    if (n + EACH > outLen) break
    const sx = b.at[0], sy = b.at[1], sz = b.at[2]
    const col = tint(b.colour)
    const r = b.form
    out[n] = ox + h0 * sx + h3 * sy + h6 * sz - ax
    out[n + 1] = oy + h1 * sx + h4 * sy + h7 * sz - ay
    out[n + 2] = oz + h2 * sx + h5 * sy + h8 * sz - az
    out[n + 3] = seedHash
    out[n + 4] = b.size[0] * 0.5; out[n + 5] = b.size[1] * 0.5; out[n + 6] = b.size[2] * 0.5; out[n + 7] = CELL
    out[n + 8] = h0; out[n + 9] = h1; out[n + 10] = h2; out[n + 11] = feetRel
    out[n + 12] = h3; out[n + 13] = h4; out[n + 14] = h5; out[n + 15] = b.shiny ? LEATHER : CLOTH
    out[n + 16] = col[0]; out[n + 17] = col[1]; out[n + 18] = col[2]; out[n + 19] = r?.[0] ?? 0
    out[n + 20] = r?.[1] ?? 1; out[n + 21] = r?.[2] ?? 1; out[n + 22] = r?.[3] ?? 0; out[n + 23] = r?.[4] ?? 0
    n += EACH
  }
  return n
}

export interface People {
  /** Who is drawn, until told otherwise. Asked afresh each frame, with the view, so that whoever gives them can leave out those out of sight. */
  from: ((view: View, seconds: number) => readonly Person[])[]
  viewWeapon?: () => WeaponMount | null
  /** What else is drawn as held things are, each on its own frame: asked once the figures are posed, so it can hang from one of them. */
  mounts?: () => readonly WeaponMount[]
  /** How much of a ghost this page's own person is, their weapon with them: `Person.ghost`. None given: they are whole. */
  ownGhost?: () => number
  /** Packs visible figures, shadows and speech boards and uploads buffers before a render pass begins; returns true when at least one person will draw. */
  prepare(to: Target, view: View, seconds: number, skipGroundDecal?: boolean, temporal?: OverlayTemporal): boolean
  /** Records the prepared shadows, bodies and speech boards into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Adds the people in passive mode and what they hold, which `record` leaves out: ghost-look.ts `drawGhosts`. */
  ghosts(out: GhostDraw[]): void
  draw(encoder: GPUCommandEncoder, to: Target, view: View, seconds: number, sharedPass?: GPURenderPassEncoder): void
  /** Queues nearby prepared people as OBB shadow casters into `DynamicShadows` (zero GC). Call after `prepare()`. */
  castShadows(shadows: DynamicShadows): number
  /** How many people and boxes the last frame drew, and what working them out cost this thread (ms, smoothed). */
  /**
   * Last frame: people drawn, their boxes, people drawn as the voxel figure (`figures`: only those with no character, or
   * under an open canopy), people with a character left undrawn (`hidden`, #1097), and the smoothed time it took.
   */
  readonly drawn: { people: number; boxes: number; figures: number; hidden: number; ms: number }
  /** Whether the last frame drew somebody at `at` (their feet) and close to the eye (`CLOSE_DRAWN`): by `who` where they have one, else by seed. */
  drewClose(seed: number, at: readonly [number, number, number], who?: string): boolean
  /** Optional skinned character renderer (`characters.ts`) attached lazily when player/NPC avatars are used. */
  characters?: CharacterRenderer | null
  /** Optional ground sampler `(x, z, refY) -> feetY` (world cells) for per-foot skinned grounding (#1078). */
  footGround?: ((x: number, z: number, refY?: number) => number) | null
  /** While the player's own character is still loading (#1059), their voxel figure is not drawn, so it never shows for a moment and swaps. */
  hideOwn?: boolean
  /** True when at least one skinned character was prepared for the current frame (for TSR aux normal/albedo pass). */
  readonly hasSkinned: boolean
  /** Records skinned character albedo-demodulation aux draws into `march.surfaceAuxView` when TSR is active. */
  recordAux(pass: GPURenderPassEncoder): void
  warm?(): Promise<void>
  /** Exercises compiled `-vel` and colour people/shadow/sign/held-weapon pipelines without allocating the 8 MB sign sheet (#1658, #1924). */
  warmDraw?(
    encoder: GPUCommandEncoder,
    ctx: {
      readonly colorView: GPUTextureView
      readonly velocityView: GPUTextureView
      readonly depthView: GPUTextureView
      readonly deferDestroy: (resource: { destroy(): void }) => void
    },
  ): boolean
  destroy?(): void
}

export async function people(device: GPUDevice, format: GPUTextureFormat, march: Marcher, options?: { defer?: boolean; painter?: SignPainter }): Promise<People> {
  const bgl0 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
    ],
  })
  const bgl1 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl0, bgl1] })
  const floats = (n: number, from: number): GPUVertexAttribute[] => Array.from({ length: n }, (_, i) => ({ shaderLocation: i, offset: from + i * 16, format: 'float32x4' as const }))
  const bodyBuffers: GPUVertexBufferLayout[] = [
    { arrayStride: EACH * 4, stepMode: 'instance', attributes: floats(6, 0) },
    { arrayStride: 4, stepMode: 'instance', attributes: [{ shaderLocation: 6, offset: 0, format: 'uint32' }] },
  ]
  const weaponBuffers: GPUVertexBufferLayout[] = [
    { arrayStride: WEAPON_VERTEX_FLOATS * 4, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x4' },
    ] },
    { arrayStride: WEAPON_FRAME * 4, stepMode: 'instance', attributes: [...floats(3, 0).map((a) => ({ ...a, shaderLocation: a.shaderLocation + 3 })), { shaderLocation: 6, offset: 48, format: 'float32' as const }] },
  ]
  const weaponGlbBuffers: GPUVertexBufferLayout[] = [
    { arrayStride: WEAPON_GLB_VERTEX_FLOATS * 4, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x2' },
    ] },
    { arrayStride: WEAPON_FRAME * 4, stepMode: 'instance', attributes: [...floats(3, 0).map((a) => ({ ...a, shaderLocation: a.shaderLocation + 3 })), { shaderLocation: 6, offset: 48, format: 'float32' as const }] },
  ]
  const bglWeaponMat = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
    ],
  })
  const weaponGlbLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl0, bgl1, bglWeaponMat] })
  // The local player plus the on-foot police response easily fit within 64 visible weapon instances.
  const weaponFrames = new Float32Array(64 * WEAPON_FRAME)
  const drawnWeapons: WeaponMesh[] = []
  const weaponsVbo = new WeakMap<WeaponMesh, GPUBuffer>()
  const ownedWeaponVbos: GPUBuffer[] = []
  let destroyed = false
  interface GpuWeaponPrim {
    readonly vbo: GPUBuffer
    readonly ibo: GPUBuffer
    readonly matBuf: GPUBuffer
    readonly indexCount: number
    readonly bindGroup: GPUBindGroup
    /** The same in gold (`WeaponMesh.finish`), and its own uniforms. */
    readonly gold: GPUBindGroup
    readonly goldBuf: GPUBuffer
    readonly blended: boolean
    readonly part: string
    /** What its material glows with by itself, and by how much it was last told to. */
    readonly emits: readonly [number, number, number]
    glow: number
  }
  type WeaponGlbCacheEntry =
    | { readonly state: 'ready'; readonly opaque: readonly GpuWeaponPrim[]; readonly blended: readonly GpuWeaponPrim[]; readonly textures: readonly GPUTexture[] }
    | { readonly state: 'loading'; readonly attempts: number }
    | { readonly state: 'retry'; readonly attempts: number; readonly retryAt: number }
    | { readonly state: 'permanent' }
  const weaponGlbCache = new Map<string, WeaponGlbCacheEntry>()
  const MAX_WEAPON_FETCH_ATTEMPTS = 4
  let weaponMatDefaults: { srgbTex: GPUTexture; linTex: GPUTexture; srgbView: GPUTextureView; linView: GPUTextureView; sampler: GPUSampler } | null = null
  const getWeaponMatDefaults = () => {
    if (weaponMatDefaults) return weaponMatDefaults
    const make1x1 = (fmt: GPUTextureFormat) => {
      const tex = device.createTexture({
        label: `weapon-fallback-${fmt}`,
        size: [1, 1, 1],
        format: fmt,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture({ texture: tex }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1, 1])
      return { tex, view: tex.createView() }
    }
    const srgb = make1x1('rgba8unorm-srgb')
    const lin = make1x1('rgba8unorm')
    weaponMatDefaults = {
      srgbTex: srgb.tex,
      linTex: lin.tex,
      srgbView: srgb.view,
      linView: lin.view,
      sampler: device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' }),
    }
    return weaponMatDefaults
  }
  const ensureWeaponGlb = (mesh: WeaponMesh) => {
    const url = mesh.glbUrl
    if (!url) return
    const cur = weaponGlbCache.get(url)
    if (cur) {
      if (cur.state === 'ready' || cur.state === 'loading' || cur.state === 'permanent') return
      if (performance.now() < cur.retryAt) return
    }
    if (typeof fetch !== 'function' || typeof createImageBitmap !== 'function' || typeof Blob !== 'function') {
      weaponGlbCache.set(url, { state: 'permanent' })
      return
    }
    const attempts = (cur && 'attempts' in cur ? cur.attempts : 0) + 1
    weaponGlbCache.set(url, { state: 'loading', attempts })
    void (async () => {
      let stage: 'fetch' | 'parse' | 'upload' = 'fetch'
      try {
        const res = await fetch(url)
        if (!res.ok) {
          const transient = res.status === 408 || res.status === 429 || res.status >= 500
          if (!transient) stage = 'parse'
          throw new Error(`HTTP ${res.status} fetching ${url}`)
        }
        const buf = await res.arrayBuffer()
        stage = 'parse'
        const asset = parseWeaponGlb(buf)
        syncWeaponMuzzle(mesh, asset.muzzle)
        learnWeaponBoxes(url, asset)
        stage = 'upload'
        const defaults = getWeaponMatDefaults()
        const maxTexDim = Math.max(256, device.limits?.maxTextureDimension2D ?? 8192)
        const texViews = new Map<string, GPUTextureView>()
        const uploadedTextures: GPUTexture[] = []
        const uploadImage = async (imgIdx: number, srgb: boolean): Promise<GPUTextureView> => {
          if (imgIdx < 0 || imgIdx >= asset.images.length) return srgb ? defaults.srgbView : defaults.linView
          const key = `${imgIdx}:${srgb ? 's' : 'l'}`
          const existing = texViews.get(key)
          if (existing) return existing
          const img = asset.images[imgIdx]
          if (!img || img.bytes.byteLength === 0) return srgb ? defaults.srgbView : defaults.linView
          const blob = new Blob([img.bytes], { type: img.mimeType })
          let bitmap = await createImageBitmap(blob)
          if (bitmap.width > maxTexDim || bitmap.height > maxTexDim) {
            const ratio = maxTexDim / Math.max(bitmap.width, bitmap.height)
            const rw = Math.max(1, Math.floor(bitmap.width * ratio))
            const rh = Math.max(1, Math.floor(bitmap.height * ratio))
            bitmap.close()
            bitmap = await createImageBitmap(blob, { resizeWidth: rw, resizeHeight: rh })
          }
          if (bitmap.width > maxTexDim || bitmap.height > maxTexDim) {
            bitmap.close()
            throw new Error(`Weapon texture exceeds device maxTextureDimension2D (${maxTexDim})`)
          }
          try {
            const tex = device.createTexture({
              label: `weapon-tex-${url}-${key}`,
              size: [bitmap.width, bitmap.height, 1],
              format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
              usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
            })
            device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: tex }, [bitmap.width, bitmap.height])
            uploadedTextures.push(tex)
            const view = tex.createView()
            texViews.set(key, view)
            return view
          } finally {
            bitmap.close()
          }
        }
        const indexUsage = (globalThis.GPUBufferUsage?.INDEX ?? 16) | GPUBufferUsage.COPY_DST
        const opaque: GpuWeaponPrim[] = []
        const blended: GpuWeaponPrim[] = []
        for (const prim of asset.primitives) {
          const vbo = device.createBuffer({ label: `weapon-vbo-${url}`, size: prim.vertices.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
          device.queue.writeBuffer(vbo, 0, prim.vertices)
          const ibo = device.createBuffer({ label: `weapon-ibo-${url}`, size: prim.indices.byteLength, usage: indexUsage })
          device.queue.writeBuffer(ibo, 0, prim.indices)
          const m = prim.material
          const hasMr = m.metallicRoughnessImage >= 0 ? 1 : 0
          const material = (gold: 0 | 1) => {
            const buffer = device.createBuffer({ label: `weapon-mat-${url}`, size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
            device.queue.writeBuffer(buffer, 0, new Float32Array([
              m.baseColorFactor[0], m.baseColorFactor[1], m.baseColorFactor[2], m.baseColorFactor[3],
              m.metallicFactor, m.roughnessFactor, hasMr, m.alphaMode === 'MASK' ? m.alphaCutoff : 0,
              m.emissiveFactor[0], m.emissiveFactor[1], m.emissiveFactor[2], gold,
            ]))
            return buffer
          }
          const matBuf = material(0), goldBuf = material(1)
          const baseView = await uploadImage(m.baseColorImage, true)
          const mrView = hasMr ? await uploadImage(m.metallicRoughnessImage, false) : defaults.linView
          const bound = (buffer: GPUBuffer) => device.createBindGroup({
            layout: bglWeaponMat,
            entries: [
              { binding: 0, resource: { buffer } },
              { binding: 1, resource: baseView },
              { binding: 2, resource: mrView },
              { binding: 3, resource: defaults.sampler },
            ],
          })
          const gpuPrim: GpuWeaponPrim = { vbo, ibo, matBuf, indexCount: prim.indices.length, bindGroup: bound(matBuf), gold: bound(goldBuf), goldBuf, blended: m.alphaMode === 'BLEND', part: prim.part, emits: m.emissiveFactor, glow: 1 }
          if (gpuPrim.blended) blended.push(gpuPrim)
          else opaque.push(gpuPrim)
        }
        if (destroyed) {
          for (const prim of [...opaque, ...blended]) { prim.vbo.destroy(); prim.ibo.destroy(); prim.matBuf.destroy(); prim.goldBuf.destroy() }
          for (const t of uploadedTextures) t.destroy()
          return
        }
        weaponGlbCache.set(url, { state: 'ready', opaque, blended, textures: uploadedTextures })
      } catch (e) {
        if (stage === 'fetch' && attempts < MAX_WEAPON_FETCH_ATTEMPTS) {
          const backoffMs = 1500 * (2 ** (attempts - 1))
          weaponGlbCache.set(url, { state: 'retry', attempts, retryAt: performance.now() + backoffMs })
        } else {
          weaponGlbCache.set(url, { state: 'permanent' })
        }
        console.warn(`weapon GLB load failed (${url}, stage=${stage}, attempt=${attempts}):`, e)
      }
    })()
  }
  const weaponInstanceBuffer = device.createBuffer({ label: 'weapon hand frames', size: weaponFrames.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const glowScratch = new Float32Array(3)
  /** Tells what glows in a mesh how brightly, where that has changed. */
  const lightUp = (mesh: WeaponMesh) => {
    const entry = mesh.glow === undefined || !mesh.glbUrl ? undefined : weaponGlbCache.get(mesh.glbUrl), glow = mesh.glow!
    if (entry?.state !== 'ready') return
    for (const list of [entry.opaque, entry.blended]) for (const prim of list) {
      if ((mesh.part !== undefined && prim.part !== mesh.part) || Math.abs(prim.glow - glow) < 0.01 || !(prim.emits[0] + prim.emits[1] + prim.emits[2] > 0)) continue
      prim.glow = glow
      for (let i = 0; i < 3; i++) glowScratch[i] = prim.emits[i] * glow
      device.queue.writeBuffer(prim.matBuf, 32, glowScratch)
    }
  }
  const prepareWeapon = (p: Person | WeaponMount, anchor: V3) => {
    const mesh = p.weaponMesh
    if (!mesh || drawnWeapons.length >= weaponFrames.length / WEAPON_FRAME || !packWeaponFrame(p, weaponFrames, drawnWeapons.length * WEAPON_FRAME, anchor)) return
    weaponFrames[drawnWeapons.length * WEAPON_FRAME + 12] = p.ghost ?? 0
    if (mesh.glbUrl) {
      ensureWeaponGlb(mesh)
      lightUp(mesh)
      // (Below 0 it is blended, after its holder: ghost-look.ts.)
      if (weaponsGlbBlend && weaponsGlbBlendVel && weaponGlbCache.get(mesh.glbUrl)?.state === 'ready') weaponFrames[drawnWeapons.length * WEAPON_FRAME + 12] *= -1
    } else if (mesh.vertices.byteLength > 0 && !weaponsVbo.has(mesh)) {
      const buffer = device.createBuffer({ label: 'weapon mesh', size: mesh.vertices.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(buffer, 0, mesh.vertices)
      weaponsVbo.set(mesh, buffer)
      ownedWeaponVbos.push(buffer)
    }
    drawnWeapons.push(mesh)
  }
  const shadowBuffers: GPUVertexBufferLayout[] = [{ arrayStride: 32, stepMode: 'instance', attributes: floats(2, 0) }]
  const shadowBlend: GPUBlendState = {
    color: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha' },
    alpha: { srcFactor: 'zero', dstFactor: 'one' },
  }
  const signBgl0 = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: {} }] })
  const signBgl1 = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} }, { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} }] })
  const signLayout = device.createPipelineLayout({ bindGroupLayouts: [signBgl0, signBgl1] })
  const signBuffers: GPUVertexBufferLayout[] = [{ arrayStride: BOARD * 4, stepMode: 'instance', attributes: floats(4, 0) }]
  const signBlend: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } }
  // Motion is taken whole or not at all, never mixed with what lies behind.
  const signMotion: GPUBlendState = { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } }
  let bodies: GPURenderPipeline | null = null
  let bodiesVel: GPURenderPipeline | null = null
  let weapons: GPURenderPipeline | null = null
  let weaponsVel: GPURenderPipeline | null = null
  let weaponsGlb: GPURenderPipeline | null = null
  let weaponsGlbVel: GPURenderPipeline | null = null
  let weaponsGlbBlend: GPURenderPipeline | null = null
  let weaponsGlbBlendVel: GPURenderPipeline | null = null
  let shadows: GPURenderPipeline | null = null
  let shadowsVel: GPURenderPipeline | null = null
  let signed: GPURenderPipeline | null = null
  let signedVel: GPURenderPipeline | null = null
  let warming: Promise<void> | null = null
  const warm = (): Promise<void> => {
    if (bodies && bodiesVel && shadows && shadowsVel && signed && signedVel) return Promise.resolve()
    // Held weapons are the one part people can do without: a device that rejects their pipelines still draws everyone.
    const weaponPipeline = (desc: GPURenderPipelineDescriptor) => createRenderPipelineAsync(device, desc, { warmPhase: 'first5m' }).catch((e) => { console.error('weapon pipeline failed; people draw without held weapons', e); return null })
    return (warming ??= Promise.all([
      shader(device, 'people', CODE).then((module) => {
        const bodyVertex: GPUVertexState = { module, entryPoint: 'vs', buffers: bodyBuffers }
        const weaponVertex: GPUVertexState = { module, entryPoint: 'weaponVs', buffers: weaponBuffers }
        const shadowVertex: GPUVertexState = { module, entryPoint: 'shadowVs', buffers: shadowBuffers }
        return Promise.all([
          createRenderPipelineAsync(device, {
            label: 'people', layout,
            vertex: bodyVertex,
            fragment: { module, entryPoint: 'fs', targets: [{ format }] },
            primitive: { topology: 'triangle-list', cullMode: 'back' },
            depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
          createRenderPipelineAsync(device, {
            label: 'people-vel', layout,
            vertex: bodyVertex,
            fragment: { module, entryPoint: 'fs_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
            primitive: { topology: 'triangle-list', cullMode: 'back' },
            depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
          weaponPipeline({
            label: 'held weapon meshes', layout,
            vertex: weaponVertex,
            fragment: { module, entryPoint: 'weaponFs', targets: [{ format }] },
            primitive: { topology: 'triangle-list', cullMode: 'back' },
            depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
          }),
          weaponPipeline({
            label: 'held weapon meshes-vel', layout,
            vertex: weaponVertex,
            fragment: { module, entryPoint: 'weaponFsVel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
            primitive: { topology: 'triangle-list', cullMode: 'back' },
            depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
          }),
          createRenderPipelineAsync(device, {
            label: 'people shadows', layout,
            vertex: shadowVertex,
            fragment: { module, entryPoint: 'shadowFs', targets: [{ format, blend: shadowBlend }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
          createRenderPipelineAsync(device, {
            label: 'people shadows-vel', layout,
            vertex: shadowVertex,
            fragment: { module, entryPoint: 'shadowFs_vel', targets: [{ format, blend: shadowBlend }, { format: VELOCITY_FORMAT, writeMask: 0 }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
        ])
      }),
      shader(device, 'people signs', SIGN).then((signs) => {
        const signVertex: GPUVertexState = { module: signs, entryPoint: 'vs', buffers: signBuffers }
        return Promise.all([
          createRenderPipelineAsync(device, {
            label: 'people signs', layout: signLayout,
            vertex: signVertex,
            fragment: { module: signs, entryPoint: 'fs', targets: [{ format, blend: signBlend }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
          createRenderPipelineAsync(device, {
            label: 'people signs-vel', layout: signLayout,
            vertex: signVertex,
            fragment: { module: signs, entryPoint: 'fs_vel', targets: [{ format, blend: signBlend }, { format: VELOCITY_FORMAT, blend: signMotion }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
        ])
      }),
      shader(device, 'held weapon glb', WEAPON_GLB_CODE).then((glbMod) => {
        const glbVertex: GPUVertexState = { module: glbMod, entryPoint: 'weaponGlbVs', buffers: weaponGlbBuffers }
        const glbBlend: GPUBlendState = {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        }
        return Promise.all([
          weaponPipeline({
            label: 'held weapon glb', layout: weaponGlbLayout,
            vertex: glbVertex,
            fragment: { module: glbMod, entryPoint: 'weaponGlbFs', targets: [{ format }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
          }),
          weaponPipeline({
            label: 'held weapon glb-vel', layout: weaponGlbLayout,
            vertex: glbVertex,
            fragment: { module: glbMod, entryPoint: 'weaponGlbFsVel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
          }),
          weaponPipeline({
            label: 'held weapon glb blend', layout: weaponGlbLayout,
            vertex: glbVertex,
            fragment: { module: glbMod, entryPoint: 'weaponGlbFs', targets: [{ format, blend: glbBlend }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
          }),
          weaponPipeline({
            label: 'held weapon glb blend-vel', layout: weaponGlbLayout,
            vertex: glbVertex,
            fragment: { module: glbMod, entryPoint: 'weaponGlbFsVel', targets: [{ format, blend: glbBlend }, { format: VELOCITY_FORMAT, writeMask: 0 }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
          }),
        ])
      }).catch((e) => { console.error('weapon glb shader failed; people draw without GLB weapons', e); return [null, null, null, null] as [null, null, null, null] }),
    ]).then(
      ([[b, bv, w, wv, sh, shv], [sg, sgv], [wg, wgv, wgb, wgbv]]) => {
        bodies = b; bodiesVel = bv; weapons = w; weaponsVel = wv; weaponsGlb = wg; weaponsGlbVel = wgv; weaponsGlbBlend = wgb; weaponsGlbBlendVel = wgbv; shadows = sh; shadowsVel = shv; signed = sg; signedVel = sgv
      },
      (e) => { warming = null; console.error('people pipeline failed', e) },
    ))
  }
  if (!options?.defer) await warm()
  const uniforms = device.createBuffer({ label: 'people-uniforms', size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const boxes = device.createBuffer({ label: 'people-boxes', size: MOST * EACH * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const boxPersonBuf = device.createBuffer({ label: 'people-box-person', size: MOST * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const personPrevBuf = device.createBuffer({ label: 'people-prev', size: MAX_PEOPLE_TEMPORAL * 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const boxPrevBuf = device.createBuffer({ label: 'people-box-prev', size: MOST * BOX_PREV_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const lain = device.createBuffer({ label: 'people-shadows', size: 1024 * 32, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const view0 = device.createBindGroup({
    layout: bgl0,
    entries: [
      { binding: 0, resource: { buffer: uniforms } },
      { binding: 1, resource: { buffer: personPrevBuf } },
      { binding: 2, resource: { buffer: boxPrevBuf } },
    ],
  })
  // Bound again whenever the picture is another size: the march's panes are of the picture's size.
  let lit: { panes: GPUTextureView; group: GPUBindGroup } | null = null
  const litFor = (panes: GPUTextureView) => {
    if (lit?.panes !== panes) lit = { panes, group: device.createBindGroup({ layout: bgl1, entries: [{ binding: 0, resource: { buffer: march.globals } }, { binding: 1, resource: march.sun.all }, { binding: 2, resource: panes }, { binding: 3, resource: { buffer: march.localLights.buffer } }] }) }
    return lit.group
  }
  const packed = new Float32Array(MOST * EACH), shade = new Float32Array(1024 * 8)
  const contacts: ShoeContacts = {
    known: false, sun: false, grounded: false, x: 0, y: NaN, z: 0, offMap: false,
    left: { x: 0, y: 0, z: 0, radius: 0, ambient: 0 }, right: { x: 0, y: 0, z: 0, radius: 0, ambient: 0 },
  }
  const bodyShade: ShoeContact = { x: 0, y: 0, z: 0, radius: 2.6, ambient: 0.5 }
  // Last grounded draw or confirmed descending step of the local player.
  const runner = { seed: NaN, tick: -1, x: 0, y: 0, z: 0, aloft: false }
  const boxPersonData = new Uint32Array(MOST)
  const personPrevData = new Float32Array(MAX_PEOPLE_TEMPORAL * 8)
  const boxPrevData = new Float32Array(MOST * BOX_PREV_FLOATS)
  const uniformData = new Float32Array(40)
  const prevCamEye: [number, number, number] = [0, 0, 0]
  const prevCamWrap = {
    eye: prevCamEye,
    forward: [0, 0, 1] as readonly [number, number, number],
    right: [1, 0, 0] as readonly [number, number, number],
    up: [0, 1, 0] as readonly [number, number, number],
    tanHalf: 1,
  }
  /** Each person's root last frame, and each of their boxes (middle and first two axes, absolute cells, 9 floats a box). */
  const prevPeople = new Map<number, { pos: [number, number, number]; yaw: number; seenTick: number; boxes: Float64Array; boxCount: number; boxSig: number }>()
  let personSeenTick = 0
  /** A plate as it was drawn: whose, its foot (absolute cells), its size, and which picture it was. */
  interface PlateDrawn { who: string | undefined; seed: number; name: string; foot: [number, number, number]; wide: number; tall: number; plate: PlateSlot | null }
  const platesDrawn = (): PlateDrawn[] => Array.from({ length: SLOTS[0] * SLOTS[1] }, () => ({ who: undefined, seed: 0, name: '', foot: [0, 0, 0], wide: 0, tall: 0, plate: null }))
  /** This picture's plates, in the order of `board`, and the last one's (`platesBefore` of them). */
  let platesNow = platesDrawn(), platesThen = platesDrawn(), platesBefore = 0
  const samePlate = (a: PlateDrawn, b: PlateDrawn) => a.who !== undefined || b.who !== undefined ? a.who === b.who : a.seed === b.seed && a.name === b.name
  /** The one of the first `n` of `list` that is `of`'s: -1 for none, -2 for more than one. */
  const plateOf = (of: PlateDrawn, list: PlateDrawn[], n: number) => {
    let at = -1
    for (let k = 0; k < n; k++) if (samePlate(of, list[k])) { if (at >= 0) return -2; at = k }
    return at
  }
  // Names and words: each is painted once into a slot of the sheet (`plateSheet`), and the slot longest unused is the
  // next to go. The sheet (8 MB on a desk) is made when the first plate comes (#708: a view with nobody in it, as
  // the landing's, never needs it); `signSheet` binds it, and a plate is drawn only once its picture is in its slot.
  let sheet: GPUTexture | null = null, signSheet: GPUBindGroup | null = null
  const sheetOf = (): GPUTexture => {
    if (sheet) return sheet
    sheet = device.createTexture({ label: 'people signs', size: [SLOT[0] * SLOTS[0], SLOT[1] * SLOTS[1]], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
    signSheet = device.createBindGroup({ layout: signBgl1, entries: [{ binding: 0, resource: sheet.createView() }, { binding: 1, resource: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }) }] })
    return sheet
  }
  const signView = device.createBindGroup({ layout: signBgl0, entries: [{ binding: 0, resource: { buffer: uniforms } }] })
  const boards = device.createBuffer({ label: 'people-boards', size: 2 * SLOTS[0] * SLOTS[1] * BOARD * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  /** The plates, and from `SLOTS` on what last picture's plates have left. */
  const board = new Float32Array(2 * SLOTS[0] * SLOTS[1] * BOARD)
  /** How many new plates are asked of the sign worker a frame. */
  const MAX_PLATE_ASKS_PER_FRAME = 4
  const plates = plateSheet({
    painter: options?.painter ?? signPainter(), slots: SLOTS[0] * SLOTS[1], size: [SLOT[0], SLOT[1]], asks: MAX_PLATE_ASKS_PER_FRAME,
    upload: (bitmap, slot) => {
      if (destroyed) return
      device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: sheetOf(), origin: [(slot % SLOTS[0]) * SLOT[0], Math.floor(slot / SLOTS[0]) * SLOT[1]], premultipliedAlpha: true }, SLOT)
    },
  })
  /**
   * How the plate at `o` has moved on the screen since the last picture (`prevUV - curUV`), the camera's motion and its
   * person's together: without it the temporal pass drags old letters along with the wall behind them (#3228). A plate
   * that was not there, shows other words or has jumped has no past: (2, 2), as for a body.
   */
  const plateMotion = (now: PlateDrawn, was: PlateDrawn | null, o: number, view: View, aspect: number, temporal: OverlayTemporal) => {
    const { foot: [x, y, z], wide, tall } = now, from = temporal.prevView
    board[o + 12] = board[o + 13] = board[o + 14] = board[o + 15] = 2
    if (!from || !was || was.plate !== now.plate || (x - was.foot[0]) ** 2 + (y - was.foot[1]) ** 2 + (z - was.foot[2]) ** 2 > 150 * 150) return
    const ax = x - view.eye[0], ay = y - view.eye[1], az = z - view.eye[2]
    const bx = was.foot[0] - from.eye[0], by = was.foot[1] - from.eye[1], bz = was.foot[2] - from.eye[2]
    const { right: r, up: u, forward: f } = view, { right: pr, up: pu, forward: pf } = from
    const ahead = ax * f[0] + ay * f[1] + az * f[2], ahead0 = bx * pf[0] + by * pf[1] + bz * pf[2]
    if (Math.min(ahead, ahead0) <= NEAR) return
    // The picture's height and width, in cells, as far off as the plate is.
    const h = 2 * ahead * view.tanHalf, h0 = 2 * ahead0 * from.tanHalf, w = h * aspect, w0 = h0 * temporal.prevAspect
    const across = (bx * pr[0] + by * pr[1] + bz * pr[2]) / w0 - (ax * r[0] + ay * r[1] + az * r[2]) / w, half = (was.wide / w0 - wide / w) / 2
    const foot = (ax * u[0] + ay * u[1] + az * u[2]) / h - (bx * pu[0] + by * pu[1] + bz * pu[2]) / h0
    board[o + 12] = across - half; board[o + 13] = foot
    board[o + 14] = across + half; board[o + 15] = foot + tall / h - was.tall / h0
  }
  /** Corners on the screen, left, foot, right and top (-1 to 1): what a plate left, that by a wall just behind it, and where it is now. */
  const leftBox = new Float64Array(4), nearBox = new Float64Array(4), nowBox = new Float64Array(4)
  /** Widens `box` to a plate's four corners as `view` sees them, its foot (x, y, z) from the eye and facing as `by` does. */
  const boxPlate = (box: Float64Array, x: number, y: number, z: number, wide: number, tall: number, by: View, view: View, aspect: number) => {
    const { right: r, up: u, forward: f } = view
    for (let k = 0; k < 4; k++) {
      const s = (k & 1 ? 0.5 : -0.5) * wide, t = k & 2 ? tall : 0
      const cx = x + by.right[0] * s + by.up[0] * t, cy = y + by.right[1] * s + by.up[1] * t, cz = z + by.right[2] * s + by.up[2] * t
      const ahead = cx * f[0] + cy * f[1] + cz * f[2]
      if (ahead <= NEAR) continue
      const h = (cx * r[0] + cy * r[1] + cz * r[2]) / (ahead * view.tanHalf * aspect), v = (cx * u[0] + cy * u[1] + cz * u[2]) / (ahead * view.tanHalf)
      box[0] = Math.min(box[0], h); box[1] = Math.min(box[1], v); box[2] = Math.max(box[2], h); box[3] = Math.max(box[3], v)
    }
  }
  /**
   * What the plate `was` has left since the last picture, written at `o`: the temporal pass has its letters there as the past of
   * the wall behind, and no depth tells them apart. A wall as near as the plate has moved on the screen as the plate would have,
   * standing still; one far off only as its direction did: the rectangle round both holds all between. False when that is no more than where the plate is `now`.
   * The near wall widens it by no more than `LEFT_NEAR` a side: an eye that shoots past a person in a picture would else have it fill the
   * screen, and everything there lose its past.
   */
  const leave = (was: PlateDrawn, now: PlateDrawn | null, o: number, view: View, aspect: number, from: View, size: readonly number[]) => {
    const [x, y, z] = was.foot, e = view.eye, e0 = from.eye
    leftBox[0] = leftBox[1] = nearBox[0] = nearBox[1] = Infinity; leftBox[2] = leftBox[3] = nearBox[2] = nearBox[3] = -Infinity
    boxPlate(leftBox, x - e0[0], y - e0[1], z - e0[2], was.wide, was.tall, from, view, aspect)
    boxPlate(nearBox, x - e[0], y - e[1], z - e[2], was.wide, was.tall, from, view, aspect)
    for (let k = 0; k < 4; k++) leftBox[k] = k < 2 ? Math.max(Math.min(leftBox[k], nearBox[k]), leftBox[k] - LEFT_NEAR) : Math.min(Math.max(leftBox[k], nearBox[k]), leftBox[k] + LEFT_NEAR)
    nowBox[0] = nowBox[1] = Infinity; nowBox[2] = nowBox[3] = -Infinity
    if (now) boxPlate(nowBox, now.foot[0] - e[0], now.foot[1] - e[1], now.foot[2] - e[2], now.wide, now.tall, view, view, aspect)
    let any = false
    for (let k = 0; k < 4; k++) {
      const px = 2 / size[k & 1], out = k < 2 ? nowBox[k] - leftBox[k] : leftBox[k] - nowBox[k]
      if (out > LEFT * px) { any = true; leftBox[k] += (k < 2 ? -1 : 1) * LEFT_REACH * px }
    }
    if (!any || leftBox[0] > 1 || leftBox[1] > 1 || leftBox[2] < -1 || leftBox[3] < -1) return false
    const ahead = (x - e[0]) * view.forward[0] + (y - e[1]) * view.forward[1] + (z - e[2]) * view.forward[2]
    const wide = leftBox[2] - leftBox[0], tall = leftBox[3] - leftBox[1], there = nowBox[2] > nowBox[0]
    board.fill(0, o, o + BOARD)
    board[o] = leftBox[0]; board[o + 1] = leftBox[1]; board[o + 4] = leftBox[2]; board[o + 5] = leftBox[3]
    // (As near as the plate counted: what hid it there has its own past.)
    board[o + 2] = NEAR / Math.max(NEAR + 0.5, ahead - 28)
    board[o + 7] = 1
    // Where the plate is now is 0 to 1 across and up.
    const w = nowBox[2] - nowBox[0], h = nowBox[3] - nowBox[1]
    board[o + 8] = there ? (leftBox[0] - nowBox[0]) / w : -1; board[o + 9] = there ? (leftBox[1] - nowBox[1]) / h : -1
    board[o + 10] = there ? board[o + 8] + wide / w : -1; board[o + 11] = there ? board[o + 9] + tall / h : -1
    return true
  }
  /** The motion of this picture's `named` plates, and what the last one's left: how many of those there are. Two that cannot be told apart have no past. */
  const platesMoved = (named: number, view: View, aspect: number, temporal: OverlayTemporal, size: readonly number[]) => {
    const from = temporal.prevView
    let left = 0
    for (let k = 0; k < named; k++) {
      const now = platesNow[k], was = plateOf(now, platesNow, named) === k ? plateOf(now, platesThen, platesBefore) : -1
      plateMotion(now, was >= 0 ? platesThen[was] : null, k * BOARD, view, aspect, temporal)
    }
    if (from) for (let k = 0; k < platesBefore; k++) {
      const was = platesThen[k], now = plateOf(was, platesThen, platesBefore) === k ? plateOf(was, platesNow, named) : -1
      if (leave(was, now >= 0 ? platesNow[now] : null, (SLOTS[0] * SLOTS[1] + left) * BOARD, view, aspect, from, size)) left++
    }
    return left
  }
  const drawn = { people: 0, boxes: 0, figures: 0, hidden: 0, ms: 0 }
  /** Who of those close to the eye the last frame drew, as `drewClose` is asked. */
  const closeDrawn: { by: number | string; at: readonly [number, number, number] }[] = []
  let preparedBoxes = 0, preparedLies = 0, preparedNamed = 0, preparedLeft = 0
  let preparedSkinned = false
  let preparedPanes: GPUTextureView | null = null
  let preparedWriteVel = false
  const MAX_SHADOW_PEOPLE = 256
  const shadowPeople = new Float32Array(MAX_SHADOW_PEOPLE * 6)
  let shadowPeopleCount = 0
  const self: People = {
    warm,
    warmDraw(encoder, ctx) {
      if (destroyed || !bodies || !bodiesVel || !shadows || !shadowsVel || !signed || !signedVel) return false
      const dummyPanes = device.createTexture({ label: 'warmup-people-panes', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
      const dummySign = device.createTexture({ label: 'warmup-people-sign', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
      const dummySampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
      ctx.deferDestroy(dummyPanes)
      ctx.deferDestroy(dummySign)
      const tmpLit = device.createBindGroup({
        layout: bgl1,
        entries: [
          { binding: 0, resource: { buffer: march.globals } },
          { binding: 1, resource: march.sun.all },
          { binding: 2, resource: dummyPanes.createView() },
          { binding: 3, resource: { buffer: march.localLights.buffer } },
        ],
      })
      const tmpSignBg = device.createBindGroup({
        layout: signBgl1,
        entries: [
          { binding: 0, resource: dummySign.createView() },
          { binding: 1, resource: dummySampler },
        ],
      })
      let tmpWeaponVbo: GPUBuffer | null = null
      let tmpGlbVbo: GPUBuffer | null = null
      let tmpGlbIbo: GPUBuffer | null = null
      let tmpGlbMatBg: GPUBindGroup | null = null
      if (weapons || weaponsVel) {
        tmpWeaponVbo = device.createBuffer({ label: 'warmup-weapon-vbo', size: 3 * WEAPON_VERTEX_FLOATS * 4, usage: GPUBufferUsage.VERTEX })
        ctx.deferDestroy(tmpWeaponVbo)
      }
      if (weaponsGlb || weaponsGlbVel || weaponsGlbBlend || weaponsGlbBlendVel) {
        tmpGlbVbo = device.createBuffer({ label: 'warmup-weapon-glb-vbo', size: 3 * WEAPON_GLB_VERTEX_FLOATS * 4, usage: GPUBufferUsage.VERTEX })
        tmpGlbIbo = device.createBuffer({ label: 'warmup-weapon-glb-ibo', size: 12, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
        const tmpMatBuf = device.createBuffer({ label: 'warmup-weapon-glb-mat', size: 48, usage: GPUBufferUsage.UNIFORM })
        device.queue.writeBuffer(tmpGlbIbo, 0, new Uint32Array([0, 1, 2]))
        ctx.deferDestroy(tmpGlbVbo)
        ctx.deferDestroy(tmpGlbIbo)
        ctx.deferDestroy(tmpMatBuf)
        tmpGlbMatBg = device.createBindGroup({
          layout: bglWeaponMat,
          entries: [
            { binding: 0, resource: { buffer: tmpMatBuf } },
            { binding: 1, resource: dummySign.createView() },
            { binding: 2, resource: dummySign.createView() },
            { binding: 3, resource: dummySampler },
          ],
        })
      }
      const runMode = (
        label: string,
        colorAttachments: GPURenderPassColorAttachment[],
        pBody: GPURenderPipeline,
        pShadow: GPURenderPipeline,
        pSign: GPURenderPipeline,
        pWeapon: GPURenderPipeline | null,
        pGlb: GPURenderPipeline | null,
        pGlbBlend: GPURenderPipeline | null,
      ) => {
        const pass = encoder.beginRenderPass({
          label,
          colorAttachments,
          depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
        })
        pass.setBindGroup(0, view0)
        pass.setBindGroup(1, tmpLit)
        pass.setPipeline(pShadow)
        pass.setVertexBuffer(0, lain)
        pass.draw(6, 1)
        pass.setPipeline(pBody)
        pass.setVertexBuffer(0, boxes)
        pass.setVertexBuffer(1, boxPersonBuf)
        pass.draw(36, 1)
        if (pWeapon && tmpWeaponVbo) {
          pass.setPipeline(pWeapon)
          pass.setVertexBuffer(0, tmpWeaponVbo)
          pass.setVertexBuffer(1, weaponInstanceBuffer)
          pass.draw(3, 1)
        }
        if (tmpGlbVbo && tmpGlbIbo && tmpGlbMatBg) {
          if (pGlb) {
            pass.setPipeline(pGlb)
            pass.setBindGroup(2, tmpGlbMatBg)
            pass.setVertexBuffer(0, tmpGlbVbo)
            pass.setVertexBuffer(1, weaponInstanceBuffer)
            pass.setIndexBuffer(tmpGlbIbo, 'uint32')
            pass.drawIndexed(3, 1)
          }
          if (pGlbBlend) {
            pass.setPipeline(pGlbBlend)
            pass.setBindGroup(2, tmpGlbMatBg)
            pass.setVertexBuffer(0, tmpGlbVbo)
            pass.setVertexBuffer(1, weaponInstanceBuffer)
            pass.setIndexBuffer(tmpGlbIbo, 'uint32')
            pass.drawIndexed(3, 1)
          }
        }
        pass.setPipeline(pSign)
        pass.setBindGroup(0, signView)
        pass.setBindGroup(1, tmpSignBg)
        pass.setVertexBuffer(0, boards)
        pass.draw(6, 1)
        pass.end()
      }
      runMode(
        'warmup-people-vel',
        [
          { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
          { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
        ],
        bodiesVel, shadowsVel, signedVel, weaponsVel, weaponsGlbVel, weaponsGlbBlendVel,
      )
      runMode(
        'warmup-people',
        [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
        bodies, shadows, signed, weapons, weaponsGlb, weaponsGlbBlend,
      )
      return true
    },
    from: [],
    drawn,
    drewClose: (seed, at, who) => closeDrawn.some((d) => d.by === (who ?? seed) && Math.hypot(d.at[0] - at[0], d.at[1] - at[1], d.at[2] - at[2]) <= DRAWN_THERE),
    characters: null,
    footGround: null,
    get hasSkinned() { return preparedSkinned },
    prepare(to, view, seconds, skipGroundDecal = false, temporal) {
      drawnWeapons.length = 0
      closeDrawn.length = 0
      if (!self.from.length || !bodies || !bodiesVel || !shadows || !shadowsVel || !signed || !signedVel) {
        shadowPeopleCount = 0
        preparedSkinned = false
        if (!self.from.length) { prevPeople.clear(); platesBefore = 0 }
        if (self.from.length) void warm()
        return false
      }
      const began = performance.now()
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      preparedSkinned = false
      shadowPeopleCount = 0
      personSeenTick++
      drawn.figures = 0; drawn.hidden = 0
      ANCHOR_SCRATCH[0] = Math.floor(view.eye[0] / 64) * 64
      ANCHOR_SCRATCH[1] = Math.floor(view.eye[1] / 64) * 64
      ANCHOR_SCRATCH[2] = Math.floor(view.eye[2] / 64) * 64
      const anchor: V3 = ANCHOR_SCRATCH
      const viewWeapon = self.viewWeapon?.()
      const ownGhost = self.ownGhost?.() ?? 0
      if (viewWeapon) { viewWeapon.ghost = ownGhost; prepareWeapon(viewWeapon, anchor) }
      const chars = self.characters ?? null
      chars?.beginFrame(anchor, seconds, view.tanHalf)
      const sun = march.sun.s
      // Which way a shadow lies on the ground, and how long a figure's is: no longer than six of its heights.
      const flat = Math.hypot(sun[0], sun[2]) || 1, reach = sun[1] > 0.02 ? Math.min(100, 17 * flat / sun[1]) : 0
      const aspect = to.size[0] / Math.max(1, to.size[1])
      const tanY = view.tanHalf, tanX = tanY * aspect
      const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2]
      const rx = view.right[0], ry = view.right[1], rz = view.right[2]
      const ux = view.up[0], uy = view.up[1], uz = view.up[2]
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      let n = 0, count = 0, lies = 0, named = 0
      plates.frame()
      for (const source of self.from) for (const p of source(view, seconds)) {
        if (p.own) p.ghost = ownGhost
        const at = p.ragdollPose?.feetPos ?? p.at
        const curYaw = p.ragdollPose?.yaw ?? p.yaw
        const dx = at[0] - ex, dy = at[1] + 9 - ey, dz = at[2] - ez
        const ahead = dx * fx + dy * fy + dz * fz
        const offSq = dx * dx + dy * dy + dz * dz
        // Out of sight behind the eye, or too far to be a pixel.
        if (ahead < -30 || offSq > 4000 * 4000) continue
        // Horizontal/vertical frustum cull so off-screen pedestrians skip full kinematic `figure()` & GPU box uploads
        // while preserving `p.own`/`p.handR` (weapon anchor), open canopies, and dynamic shadow casters.
        if (!p.own && !p.handR && !(p.canopy && p.canopy > 0) && offSq > 60 * 60) {
          const depth = ahead > 0 ? ahead : 0
          const pad = p.umbrella ? 30 : 22
          const side = dx * rx + dy * ry + dz * rz
          const vert = dx * ux + dy * uy + dz * uz
          if (Math.abs(side) > depth * tanX + pad || Math.abs(vert) > depth * tanY + pad) {
            if (shadowPeopleCount < MAX_SHADOW_PEOPLE && offSq < 1400 * 1400) {
              const so = shadowPeopleCount++ * 6
              shadowPeople[so] = at[0]; shadowPeople[so + 1] = at[1]; shadowPeople[so + 2] = at[2]
              shadowPeople[so + 3] = curYaw; shadowPeople[so + 4] = p.down ?? 0; shadowPeople[so + 5] = p.umbrella ? 1 : 0
            }
            continue
          }
        }
        const off = Math.sqrt(offSq)
        // Within arm's reach of the eye, someone else is not drawn (#255: a body lying against the eye filled a corner of
        // the picture and covered the thumb keys), as the page's own body is not: measured to the nearest part of them.
        if (!p.own && off < NEAR_EYE + 20 && nearEye(p, view.eye) < NEAR_EYE) continue
        if (p.own && self.hideOwn) continue
        // If a skinned character avatar claims this person, skip procedural voxel body boxes while keeping
        // their right-hand props, ground shadow, dynamic sun shadow caster, and nameplate.
        // Someone with a character the renderer leaves out this frame (range, crowd budget, still loading) is not drawn
        // at all, shadow, name and all: never as the voxel figure (#1097).
        const hadFootGround = p.footGround !== undefined
        if (!hadFootGround && self.footGround) (p as { footGround?: typeof self.footGround }).footGround = self.footGround
        // Ghosts do not cast into the dynamic map. Keep their existing exception.
        const decal = lies < 1024 && off < 1500 && (!skipGroundDecal || ((p.ghost ?? 0) > 0.5 && !p.aloft && !p.inCar))
        const shoes = p.own && chars && decal && !p.frame && !p.ragdollPose && !p.down && !p.inCar && !p.carEntry &&
          !p.climbing && !p.vaulting && !p.gettingUp && !p.canopy && p.jet === undefined ? contacts : null
        const nearStep = shoes && p.aloft && nearRunningGround(p)
        if (shoes) {
          shoes.known = Boolean(p.aloft)
          shoes.grounded = p.aloft === false
          shoes.sun = reach > 0 && march.day > 0 && march.direct > 0
          shoes.offMap = false
          shoes.y = NaN
          shoes.left.radius = shoes.right.radius = 0
          if (!p.aloft || nearStep) p.shoeContacts = shoes
        }
        if (p.nearEye) { EYE_VIEW.eye = view.eye; EYE_VIEW.right = view.right; EYE_VIEW.up = view.up; EYE_VIEW.forward = view.forward; EYE_VIEW.tanHalf = tanY; EYE_VIEW.aspect = aspect }
        const placed = chars ? chars.claim(p, off, p.nearEye && EYE_VIEW) : 'figure'
        // (The voxel figure has no pose to ask: it is out of the way of any eye so near.)
        if (p.nearEye && placed === 'figure') { p.nearEye.hidden = p.nearEye.close; p.nearEye.gear = !p.nearEye.close; p.nearEye.fade = p.nearEye.close ? 0 : 1; if (p.nearEye.hidden) { drawn.hidden++; continue } }
        if (shoes) p.shoeContacts = undefined
        if (!hadFootGround && self.footGround) (p as { footGround?: typeof self.footGround }).footGround = undefined
        if (placed === 'hidden') { drawn.hidden++; continue }
        if (!p.own && off < CLOSE_DRAWN) closeDrawn.push({ by: p.who ?? p.seed, at })
        const claimedBySkinned = placed === 'skinned', carries = p.nearEye?.gear ?? true
        const boxBefore = n / EACH
        const lod = off > 450 ? 3 : off > 220 ? 2 : off > 60 ? 1 : 0
        if (!claimedBySkinned) {
          n = figure(p, packed, n, anchor, lod)
          drawn.figures++
        } else if (carries) {
          n = drawHandCarry(p, packed, n, anchor)
          n = drawCanopy(p, packed, n, anchor, lod)
        }
        if (p.weaponMesh && carries) prepareWeapon(p, anchor)
        const boxAfter = n / EACH
        if (boxAfter > boxBefore) {
          const personSlot = count < MAX_PEOPLE_TEMPORAL ? count : 0xffffffff
          for (let b = boxBefore; b < boxAfter; b++) { boxPersonData[b] = personSlot; boxPrevData[b * BOX_PREV_FLOATS + 3] = 0 }
          if (count < MAX_PEOPLE_TEMPORAL) {
            const isRagdoll = Boolean(p.ragdollPose?.limbs?.length)
            const prevRec = prevPeople.get(p.seed)
            let px = at[0], py = at[1], pz = at[2], pyaw = -1e9
            const near = prevRec !== undefined && (at[0] - prevRec.pos[0]) ** 2 + (at[1] - prevRec.pos[1]) ** 2 + (at[2] - prevRec.pos[2]) ** 2 <= 150 * 150
            if (!isRagdoll && near) {
              px = prevRec.pos[0]; py = prevRec.pos[1]; pz = prevRec.pos[2]; pyaw = prevRec.yaw
            }
            // A box keeps its own history while the person is drawn with the same box topology (no change of detail,
            // attachment mount, tool or carry) and has not jumped; otherwise it falls back to the root's motion, or to none.
            const boxCount = boxAfter - boxBefore
            let boxSig = (2166136261 ^ (boxCount << 4) ^ (lod << 2) ^ (claimedBySkinned ? 2 : 0) ^ (isRagdoll ? 1 : 0)) >>> 0
            const mix = (v: number) => { boxSig = Math.imul(boxSig ^ (v | 0), 16777619) >>> 0 }
            const extraList = p.look?.extra
            if (extraList) {
              for (let ei = 0; ei < extraList.length; ei++) {
                const on = extraList[ei].on
                for (let ci = 0; ci < on.length; ci++) mix(on.charCodeAt(ci))
                mix(ei + 1)
              }
            }
            for (let b = 0; b < boxCount; b++) {
              const src = (boxBefore + b) * EACH
              mix(Math.round(packed[src + 4] * 100))
              mix(Math.round(packed[src + 5] * 100))
              mix(Math.round(packed[src + 6] * 100))
              mix(Math.round(packed[src + 15] * 100))
              mix(Math.round(packed[src + 16] * 255))
              mix(Math.round(packed[src + 17] * 255))
              mix(Math.round(packed[src + 18] * 255))
            }
            // A ragdoll's limbs have no root motion to share, but each box still knows where it was.
            const boxesKnown = near && prevRec.boxCount === boxCount && prevRec.boxSig === boxSig
            // Kept in f64: absolute cells in San Francisco are 0.06 cells apart in f32 (rendering rule 3).
            const rec = prevRec ?? { pos: [at[0], at[1], at[2]] as [number, number, number], yaw: curYaw, seenTick: personSeenTick, boxes: new Float64Array(boxCount * 9), boxCount, boxSig }
            if (rec.boxes.length < boxCount * 9) rec.boxes = new Float64Array(boxCount * 9)
            for (let b = 0; b < boxCount; b++) {
              const src = (boxBefore + b) * EACH, dst = (boxBefore + b) * BOX_PREV_FLOATS, keep = b * 9
              if (boxesKnown) {
                boxPrevData[dst] = rec.boxes[keep] - anchor[0]
                boxPrevData[dst + 1] = rec.boxes[keep + 1] - anchor[1]
                boxPrevData[dst + 2] = rec.boxes[keep + 2] - anchor[2]
                boxPrevData[dst + 3] = 1
                boxPrevData[dst + 4] = rec.boxes[keep + 3]; boxPrevData[dst + 5] = rec.boxes[keep + 4]; boxPrevData[dst + 6] = rec.boxes[keep + 5]
                boxPrevData[dst + 8] = rec.boxes[keep + 6]; boxPrevData[dst + 9] = rec.boxes[keep + 7]; boxPrevData[dst + 10] = rec.boxes[keep + 8]
              } else boxPrevData[dst + 3] = 0
              rec.boxes[keep] = packed[src] + anchor[0]
              rec.boxes[keep + 1] = packed[src + 1] + anchor[1]
              rec.boxes[keep + 2] = packed[src + 2] + anchor[2]
              rec.boxes[keep + 3] = packed[src + 8]; rec.boxes[keep + 4] = packed[src + 9]; rec.boxes[keep + 5] = packed[src + 10]
              rec.boxes[keep + 6] = packed[src + 12]; rec.boxes[keep + 7] = packed[src + 13]; rec.boxes[keep + 8] = packed[src + 14]
            }
            rec.boxCount = boxCount
            rec.boxSig = boxSig
            const po = count * 8
            personPrevData[po + 0] = at[0] - anchor[0]
            personPrevData[po + 1] = at[1] - anchor[1]
            personPrevData[po + 2] = at[2] - anchor[2]
            personPrevData[po + 3] = curYaw
            personPrevData[po + 4] = px - anchor[0]
            personPrevData[po + 5] = py - anchor[1]
            personPrevData[po + 6] = pz - anchor[2]
            personPrevData[po + 7] = pyaw
            rec.pos[0] = at[0]; rec.pos[1] = at[1]; rec.pos[2] = at[2]
            rec.yaw = curYaw; rec.seenTick = personSeenTick
            if (!prevRec) prevPeople.set(p.seed, rec)
          }
        }
        count++
        if ((p.name || p.says) && off < 900 && off > 6 && named < SLOTS[0] * SLOTS[1]) {
          // Over the head, the size letters should be on the screen: no smaller than can be read, no bigger than a hand.
          const w = plates.want(p.seed, p.name ?? '', p.says ?? '', p.colour)
          if (w) {
            const o = named++ * BOARD
            const high = to.size[1] / (2 * view.tanHalf * Math.max(ahead, 1)), tall = Math.max(to.size[1] * 0.034, Math.min(to.size[1] * 0.05, 2.4 * high)) * (w.tall / 44) / high
            const lift = (p.umbrella ? 29 : 19.5) * (1 - (p.down ?? 0) * 0.8), q = p.frame, ux = q ? 2 * (q[0] * q[1] - q[3] * q[2]) : 0, uy = q ? 1 - 2 * (q[0] * q[0] + q[2] * q[2]) : 1, uz = q ? 2 * (q[1] * q[2] + q[3] * q[0]) : 0
            board[o] = at[0] + ux * lift - anchor[0]; board[o + 1] = at[1] + uy * lift - anchor[1]; board[o + 2] = at[2] + uz * lift - anchor[2]
            board[o + 3] = Math.min(1, (900 - off) / 200)
            board[o + 4] = tall * w.wide / w.tall; board[o + 5] = tall
            const sx = (w.slot % SLOTS[0]) * SLOT[0], sy = Math.floor(w.slot / SLOTS[0]) * SLOT[1], W = SLOT[0] * SLOTS[0], H = SLOT[1] * SLOTS[1]
            board[o + 8] = (sx + (SLOT[0] - w.wide) / 2) / W; board[o + 9] = (sy + SLOT[1] - w.tall) / H; board[o + 10] = (sx + (SLOT[0] + w.wide) / 2) / W; board[o + 11] = (sy + SLOT[1]) / H
            const now = platesNow[named - 1]
            now.who = p.who; now.seed = p.seed; now.name = p.name ?? ''; now.plate = w; now.wide = board[o + 4]; now.tall = tall
            now.foot[0] = at[0] + ux * lift; now.foot[1] = at[1] + uy * lift; now.foot[2] = at[2] + uz * lift
          }
        }
        const local = claimedBySkinned && shoes?.known ? shoes : null
        const upperFloor = local?.offMap && local.grounded
        // A jump on stairs can pass the same ground probes at both ends.
        // Follow a descent from support, breaking the chain on ascent, lost
        // ground or a fall steeper than the shoe sampler's maximum grade.
        let runningStep = false
        if (local && nearStep && !local.offMap && runner.seed === p.seed && runner.tick === personSeenTick - 1) {
          const drop = runner.y - at[1]
          runningStep = (drop > 0 || (drop === 0 && runner.aloft)) &&
            drop <= 0.45 * Math.hypot(at[0] - runner.x, at[2] - runner.z)
        }
        if (local?.grounded || runningStep) {
          runner.seed = p.seed; runner.tick = personSeenTick; runner.aloft = runningStep
          runner.x = at[0]; runner.y = at[1]; runner.z = at[2]
        }
        const strip = local?.sun && (p.aloft ? runningStep : upperFloor || Number.isFinite(local.y))
        if (decal && (!local || strip)) {
          const o = lies++ * 8, lying = p.down ?? 0
          // The sun strip follows the actor. Only ambient rounds move to the shoes.
          shade[o] = at[0] - anchor[0]; shade[o+1] = at[1] - anchor[1]; shade[o+2] = at[2] - anchor[2]
          const width = (p.umbrella ? 5 : 2.6) + lying * 2
          shade[o+3] = local ? -width : width
          shade[o+4] = -sun[0] / flat; shade[o+5] = -sun[2] / flat
          shade[o+6] = reach * (1 - lying * 0.8); shade[o+7] = p.ghost ?? 0
        }
        if (local) {
          let first = local.left, second = local.right
          // On an upper floor only the motor can vouch for the ground at
          // the actor. Never turn an echoed height into a shoe contact.
          if (upperFloor) {
            first = bodyShade
            first.x = at[0]; first.y = at[1]; first.z = at[2]
          } else if (second.ambient > first.ambient || (second.ambient === first.ambient && second.radius > first.radius)) {
            // Prefer a planted tread over a fading round, then the larger round.
            first = local.right; second = local.left
          }
          // Don't double-darken close shoes or let a faint swing shadow
          // suddenly cut into a planted tread.
          if (second.radius) {
            const apart = Math.hypot(first.x - second.x, first.z - second.z)
            if (apart <= first.radius * 0.65) second.radius = 0
            else {
              first.radius -= second.ambient * Math.max(0, first.radius - apart * 0.72)
              second.radius = Math.min(second.radius, apart * 0.72)
            }
          }
          for (let i = 0; i < 2 && lies < 1024; i++) {
            const q = i ? second : first
            if (!q.radius) break
            const o = lies++ * 8
            // shadowVs lifts the quad by 0.12. Keep 0.08 cell of depth bias.
            shade[o] = q.x - anchor[0]; shade[o+1] = q.y - anchor[1] - 0.04; shade[o+2] = q.z - anchor[2]
            shade[o+3] = q.radius
            shade[o+4] = 1; shade[o+5] = 0
            shade[o+6] = q.ambient === 1 ? 0 : -q.ambient
            shade[o+7] = p.ghost ?? 0
          }
        }
        // A skinned body casts itself into the dynamic map (characters.ts, #1066); only voxel figures cast boxes.
        if (shadowPeopleCount < MAX_SHADOW_PEOPLE && off < 1400 && !(claimedBySkinned && chars?.castsOwnShadows)) {
          const so = shadowPeopleCount++ * 6
          shadowPeople[so] = at[0]
          shadowPeople[so + 1] = at[1]
          shadowPeople[so + 2] = at[2]
          shadowPeople[so + 3] = curYaw
          shadowPeople[so + 4] = p.down ?? 0
          shadowPeople[so + 5] = p.umbrella ? 1 : 0
        }
      }
      const mounts = self.mounts?.()
      if (mounts) for (const mount of mounts) prepareWeapon(mount, anchor)
      for (const [k, rec] of prevPeople) {
        if (rec.seenTick !== personSeenTick) prevPeople.delete(k)
      }
      preparedLeft = preparedWriteVel ? platesMoved(named, view, aspect, temporal!, to.size) : 0
      const drawnNow = platesNow
      platesNow = platesThen; platesThen = drawnNow; platesBefore = named
      preparedSkinned = Boolean(chars?.prepare(to as Parameters<CharacterRenderer['prepare']>[0], view, temporal))
      drawn.people = count; drawn.boxes = n / EACH
      if (!count && !preparedSkinned && !drawnWeapons.length && !preparedLeft) {
        preparedBoxes = 0; preparedLies = 0; preparedNamed = 0
        drawn.ms += (performance.now() - began - drawn.ms) * 0.05
        return false
      }
      const boxCount = n / EACH
      const uploadedPeople = Math.min(count, MAX_PEOPLE_TEMPORAL)
      if (n) device.queue.writeBuffer(boxes, 0, packed, 0, n)
      if (boxCount) device.queue.writeBuffer(boxPersonBuf, 0, boxPersonData, 0, boxCount)
      if (uploadedPeople && boxCount) device.queue.writeBuffer(personPrevBuf, 0, personPrevData, 0, uploadedPeople * 8)
      if (boxCount && preparedWriteVel) device.queue.writeBuffer(boxPrevBuf, 0, boxPrevData, 0, boxCount * BOX_PREV_FLOATS)
      if (drawnWeapons.length) device.queue.writeBuffer(weaponInstanceBuffer, 0, weaponFrames, 0, drawnWeapons.length * WEAPON_FRAME)
      if (lies) device.queue.writeBuffer(lain, 0, shade, 0, lies * 8)
      if (named) device.queue.writeBuffer(boards, 0, board, 0, named * BOARD)
      if (preparedLeft) { const at = SLOTS[0] * SLOTS[1] * BOARD; device.queue.writeBuffer(boards, at * 4, board, at, preparedLeft * BOARD) }
      const wrap = (v: number, by: number) => ((v % by) + by) % by
      // No lamp stands in open country: a block whose middle is more than 3.5 km from where the page starts (march.ts lit).
      const town = isTownEye(view.eye[0], view.eye[2])
      const jx = temporal?.ndcJitter[0] ?? 0
      const jy = temporal?.ndcJitter[1] ?? 0
      const prevView = temporal?.prevView ?? null
      const hasPrevCam = prevView !== null
      uniformData[0] = view.eye[0] - anchor[0]; uniformData[1] = view.eye[1] - anchor[1]; uniformData[2] = view.eye[2] - anchor[2]; uniformData[3] = view.tanHalf
      uniformData[4] = view.right[0]; uniformData[5] = view.right[1]; uniformData[6] = view.right[2]; uniformData[7] = to.size[0] / to.size[1]
      uniformData[8] = view.up[0]; uniformData[9] = view.up[1]; uniformData[10] = view.up[2]; uniformData[11] = town ? 1 : 0
      uniformData[12] = view.forward[0]; uniformData[13] = view.forward[1]; uniformData[14] = view.forward[2]; uniformData[15] = ghostPhase(personSeenTick, Boolean(temporal?.writeVelocity))
      uniformData[16] = wrap(anchor[0], 1280); uniformData[17] = wrap(anchor[2], 800); uniformData[18] = jx; uniformData[19] = jy
      uniformData[20] = hasPrevCam ? 1 : 0; uniformData[21] = 0; uniformData[22] = 0; uniformData[23] = 0
      if (hasPrevCam) {
        prevCamEye[0] = prevView.eye[0] - anchor[0]
        prevCamEye[1] = prevView.eye[1] - anchor[1]
        prevCamEye[2] = prevView.eye[2] - anchor[2]
        prevCamWrap.forward = prevView.forward
        prevCamWrap.right = prevView.right
        prevCamWrap.up = prevView.up
        prevCamWrap.tanHalf = prevView.tanHalf
        uniformData.set(viewProjection(prevCamWrap, temporal!.prevAspect, NEAR, FAR), 24)
      } else {
        uniformData.fill(0, 24, 40)
      }
      device.queue.writeBuffer(uniforms, 0, uniformData)
      preparedBoxes = boxCount
      preparedLies = lies
      preparedNamed = named
      preparedPanes = march.panes(to.allocSize ?? to.size)
      drawn.ms += (performance.now() - began - drawn.ms) * 0.05
      return true
    },
    record(pass) {
      if ((!preparedBoxes && !preparedSkinned && !preparedLies && !preparedNamed && !preparedLeft && !drawnWeapons.length) || !preparedPanes) return
      if (!bodies || !bodiesVel || !shadows || !shadowsVel || !signed || !signedVel) return
      if (preparedLies || preparedBoxes || drawnWeapons.length) {
        pass.setBindGroup(0, view0)
        pass.setBindGroup(1, litFor(preparedPanes))
        if (preparedLies) {
          pass.setPipeline(preparedWriteVel ? shadowsVel : shadows)
          pass.setVertexBuffer(0, lain)
          pass.draw(6, preparedLies)
        }
        if (preparedBoxes) {
          pass.setPipeline(preparedWriteVel ? bodiesVel : bodies)
          pass.setVertexBuffer(0, boxes)
          pass.setVertexBuffer(1, boxPersonBuf)
          pass.draw(36, preparedBoxes)
        }
        const weaponPass = preparedWriteVel ? weaponsVel : weapons
        const weaponGlbPass = preparedWriteVel ? weaponsGlbVel : weaponsGlb
        const weaponGlbBlendPass = preparedWriteVel ? weaponsGlbBlendVel : weaponsGlbBlend
        if (drawnWeapons.length && (weaponGlbPass || weaponPass)) {
          pass.setVertexBuffer(1, weaponInstanceBuffer)
          let activePipe: GPURenderPipeline | null = null
          let hasBlended = false
          for (let i = 0; i < drawnWeapons.length; i++) {
            const mesh = drawnWeapons[i]
            const glbEntry = mesh.glbUrl ? weaponGlbCache.get(mesh.glbUrl) : undefined
            if (glbEntry?.state === 'ready' && weaponGlbPass) {
              if (weaponFrames[i * WEAPON_FRAME + 12] < 0) continue
              if (glbEntry.blended.length > 0) hasBlended = true
              if (glbEntry.opaque.length > 0) {
                if (activePipe !== weaponGlbPass) {
                  pass.setPipeline(weaponGlbPass)
                  activePipe = weaponGlbPass
                }
                for (const prim of glbEntry.opaque) {
                  if (mesh.part !== undefined && prim.part !== mesh.part) continue
                  pass.setBindGroup(2, mesh.finish === 'gold' ? prim.gold : prim.bindGroup)
                  pass.setVertexBuffer(0, prim.vbo)
                  pass.setIndexBuffer(prim.ibo, 'uint32')
                  pass.drawIndexed(prim.indexCount, 1, 0, 0, i)
                }
              }
            } else if (mesh.vertices.byteLength > 0 && weaponPass) {
              const vbo = weaponsVbo.get(mesh)
              if (vbo) {
                if (activePipe !== weaponPass) {
                  pass.setPipeline(weaponPass)
                  activePipe = weaponPass
                }
                pass.setVertexBuffer(0, vbo)
                pass.draw(mesh.vertices.length / WEAPON_VERTEX_FLOATS, 1, 0, i)
              }
            }
          }
          if (hasBlended && weaponGlbBlendPass) {
            pass.setPipeline(weaponGlbBlendPass)
            for (let i = 0; i < drawnWeapons.length; i++) {
              const mesh = drawnWeapons[i]
              const glbEntry = mesh.glbUrl ? weaponGlbCache.get(mesh.glbUrl) : undefined
              if (glbEntry?.state !== 'ready' || glbEntry.blended.length === 0 || weaponFrames[i * WEAPON_FRAME + 12] < 0) continue
              for (const prim of glbEntry.blended) {
                if (mesh.part !== undefined && prim.part !== mesh.part) continue
                pass.setBindGroup(2, mesh.finish === 'gold' ? prim.gold : prim.bindGroup)
                pass.setVertexBuffer(0, prim.vbo)
                pass.setIndexBuffer(prim.ibo, 'uint32')
                pass.drawIndexed(prim.indexCount, 1, 0, 0, i)
              }
            }
          }
        }
      }
      if (preparedSkinned && self.characters) {
        self.characters.record(pass)
      }
      if ((preparedNamed || preparedLeft) && signSheet) {
        pass.setPipeline(preparedWriteVel ? signedVel : signed)
        pass.setBindGroup(0, signView)
        pass.setBindGroup(1, signSheet)
        pass.setVertexBuffer(0, boards)
        // (What they left first: a plate now over such a place has the last word on its motion.)
        if (preparedLeft) pass.draw(6, preparedLeft, 0, SLOTS[0] * SLOTS[1])
        if (preparedNamed) pass.draw(6, preparedNamed)
      }
    },
    ghosts(out) {
      const panes = preparedPanes, blend = preparedWriteVel ? weaponsGlbBlendVel : weaponsGlbBlend
      if (!panes) return
      if (preparedSkinned) self.characters?.ghosts?.(out)
      for (let i = 0; i < drawnWeapons.length; i++) {
        const at = i * WEAPON_FRAME, mesh = drawnWeapons[i], entry = mesh.glbUrl ? weaponGlbCache.get(mesh.glbUrl) : undefined
        if (entry?.state !== 'ready' || !blend || !(weaponFrames[at + 12] < 0)) continue
        out.push({ far: farFrom(uniformData, weaponFrames[at + 3], weaponFrames[at + 7], weaponFrames[at + 11]) - IN_HAND, draw(pass) {
          pass.setBindGroup(0, view0)
          pass.setBindGroup(1, litFor(panes))
          pass.setPipeline(blend)
          pass.setVertexBuffer(1, weaponInstanceBuffer)
          for (const prim of [...entry.opaque, ...entry.blended]) {
            if (mesh.part !== undefined && prim.part !== mesh.part) continue
            pass.setBindGroup(2, mesh.finish === 'gold' ? prim.gold : prim.bindGroup)
            pass.setVertexBuffer(0, prim.vbo)
            pass.setIndexBuffer(prim.ibo, 'uint32')
            pass.drawIndexed(prim.indexCount, 1, 0, 0, i)
          }
        } })
      }
    },
    recordAux(pass) {
      if (preparedSkinned && self.characters) self.characters.recordAux(pass)
    },
    draw(encoder, to, view, seconds, sharedPass) {
      if (!self.prepare(to, view, seconds)) return
      const all = (into: GPURenderPassEncoder) => { const ghosts: GhostDraw[] = []; self.record(into); self.ghosts(ghosts); drawGhosts(into, ghosts) }
      if (sharedPass) { all(sharedPass); return }
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      all(pass)
      pass.end()
    },
    castShadows(shadows) {
      let added = 0
      for (let i = 0; i < shadowPeopleCount; i++) {
        const o = i * 6
        const px = shadowPeople[o], py = shadowPeople[o + 1], pz = shadowPeople[o + 2]
        const yaw = shadowPeople[o + 3], down = shadowPeople[o + 4], umbrella = shadowPeople[o + 5]
        const qy = Math.sin(-yaw * 0.5), qw = Math.cos(-yaw * 0.5)
        if (down > 0.5) {
          if (shadows.addBoxCasterRaw(px, py + 1.4, pz, 1.8, 1.4, 7.5, 0, qy, 0, qw)) added++
        } else {
          if (shadows.addBoxCasterRaw(px, py + 8.4, pz, 1.65, 8.4, 1.35, 0, qy, 0, qw)) added++
          if (umbrella > 0.5 && shadows.addBoxCasterRaw(px, py + 19.2, pz, 5.2, 0.8, 5.2, 0, 0, 0, 1)) added++
        }
      }
      return added
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      self.characters?.destroy?.()
      self.characters = null
      uniforms.destroy()
      boxes.destroy()
      boxPersonBuf.destroy()
      personPrevBuf.destroy()
      boxPrevBuf.destroy()
      lain.destroy()
      boards.destroy()
      weaponInstanceBuffer.destroy()
      sheet?.destroy(); sheet = null; signSheet = null
      lit = null
      for (const b of ownedWeaponVbos) b.destroy()
      ownedWeaponVbos.length = 0
      for (const entry of weaponGlbCache.values()) {
        if (entry.state !== 'ready') continue
        for (const p of [...entry.opaque, ...entry.blended]) { p.vbo.destroy(); p.ibo.destroy(); p.matBuf.destroy(); p.goldBuf.destroy() }
        for (const t of entry.textures) t.destroy()
      }
      weaponGlbCache.clear()
      if (weaponMatDefaults) {
        weaponMatDefaults.srgbTex.destroy()
        weaponMatDefaults.linTex.destroy()
        weaponMatDefaults = null
      }
    },
  }
  return self
}

/** How far off residents are worked out and drawn, in cells. */
export const REACH = 1400

/**
 * The town's residents as people to draw: the rule's (residents.ts), with what is this page's own: whether it
 * rains here, so umbrellas are up. `clock` is seconds on the clock every page of a world shares;
 * `shocks` is what has gone off lately, for whoever makes a blast to add to; `taken` is who a rule of the world
 * has taken off their round (presence.ts keeps it).
 */
export function townsfolk(land: Land, hour: () => number, rain: () => number, clock: () => number, shocks: Shock[], taken?: ReadonlySet<number>, bodies?: () => readonly (readonly [number, number, number])[]): (view: View, seconds: number) => readonly Person[] {
  const found: Resident[] = [], shown: Person[] = []
  // How far aside each is shown, going round somebody: brought in at no more than a brisk step, so that nobody is
  // seen to jump when the rule's answer changes in a moment (somebody crosses in front of them).
  const aside = new Map<number, { x: number; z: number; yaw: number; at: number }>()
  let last = 0
  return (view, seconds) => {
    const now = clock(), dt = Math.max(0, Math.min(0.1, seconds - last))
    last = seconds
    // A bang is forgotten once everyone it moved is back where they would have been.
    while (shocks.length && now - shocks[0].t > 60) shocks.shift()
    const n = residents(land, [view.eye[0], view.eye[2]], REACH, now, hour(), found, shocks, taken, bodies?.()), wet = rain() > 0.3
    shown.length = n
    const near = 1 - Math.exp(-dt * 9), most = 11 * dt
    for (let i = 0; i < n; i++) {
      const r = found[i], p = (shown[i] ??= { at: r.at, yaw: 0, seed: 0 }) as { -readonly [K in keyof Person]: Person[K] }
      let yaw = r.yaw
      const was = aside.get(r.seed)
      if (was || r.aside[0] || r.aside[1] || r.aside[2]) {
        const a = was ?? { x: 0, z: 0, yaw: 0, at: 0 }
        if (!was) aside.set(r.seed, a)
        // After a gap (out of reach and back) they are where the rule has them.
        if (seconds - a.at > 1) { a.x = r.aside[0]; a.z = r.aside[1]; a.yaw = r.aside[2] }
        const dx = (r.aside[0] - a.x) * near, dz = (r.aside[1] - a.z) * near, far = Math.hypot(dx, dz), slow = far > most ? most / far : 1
        a.x += dx * slow; a.z += dz * slow; a.yaw += (r.aside[2] - a.yaw) * Math.min(1, dt * 5); a.at = seconds
        r.at[0] += a.x - r.aside[0]; r.at[2] += a.z - r.aside[1]; yaw += a.yaw - r.aside[2]
        if (!r.aside[0] && !r.aside[1] && Math.abs(a.x) + Math.abs(a.z) + Math.abs(a.yaw) < 0.01) aside.delete(r.seed)
      }
      p.at = r.at; p.yaw = yaw; p.seed = r.seed; p.stride = r.stride; p.walking = r.walking; p.reading = r.reading
      p.umbrella = r.carries && wet; p.time = seconds; p.flinch = r.flinch; p.down = r.down; p.glance = r.glance
    }
    if (aside.size > 400) for (const [seed, a] of aside) if (seconds - a.at > 5) aside.delete(seed)
    return shown
  }
}
