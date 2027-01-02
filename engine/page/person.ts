import type { FootSound } from './sound/environment.ts'
import { carryOn, createDecks, speedOf, topOf, uncarried, type Deck, type DecksNear } from './decks.ts'
import { createMoveSounds } from './move-sounds.ts'
// A person's own body (#264, the bodies lane): someone at a page walks the world on their feet.
//
// The body is a living thing of the core's (bodies/living.rs `figure`): a box on a leg that is a spring, taken to
// the speed it is told, stopped by walls, standing on what is built and on rubble, thrown by what hits it. What it
// can do is the motor's numbers, so a rule changes them and never the engine.
//
// Who moves it: this page, in a core of its own. Tried first the other way (November 13): told through the world's
// own process a living thing is seen to move 30 ms later on this machine, and the owner's phone was 127 to 429 ms
// away by the tailnet's relay at that hour, so every step would come a quarter of a second late. So the page moves
// its own body against the world as it knows it (a core fed every edit the world tells of) and says where its feet
// are, as it always said where its eye was; the world's process is the judge of what that body is struck by.
import { actions } from './actions.ts'
import type { Extra } from './wear.ts'
import type { WeaponMesh } from './weapon-mesh.ts'
import type { NearEye } from './character-renderer.ts'
import type { Hud } from './hud.ts'
import type { Input } from './input.ts'
import { clearWay, eyeClear, footEye, standsBy } from './eye.ts'
import { rainCover } from './rain-cover.ts'
import { numbers, type Motor } from './living.ts'
import { getActiveSimClock } from '../runtime/sim-clock.ts'
import { playClock } from './play-clock.ts'
import type { Answer, Ask } from './mover.ts'
import { BENDS, COMES_BACK, CORNERS, pullsUp, runningAt, setsOff, strideAt, type Doing, type People, type Person, type PersonWeaponAnim } from './people.ts'
import { behindDoors, type CarEntryPose } from './car-entry.ts'
import type { RagdollRenderPose } from './ragdoll-bridge.ts'
import { clipLengthOf, lengthOf, moveOf, type Move } from './moves.ts'
import type { Limbs } from './link.ts'
import { CANOPY_SECONDS, FALLING, HUNG, RISE_SECONDS, type Doings } from './figure-told.ts'
import { createJetpack, JET, lies as jetLies, type JetEvent, type Jetpack } from './jetpack.ts'
import { stepSpring } from './spring.ts'
import { createSwim, SEA, type Swim } from './swim.ts'
import { AHEAD_MOST, createToldScratch, readInto, type Told } from './told.ts'
import { heldPushes } from '../rules/shoves.ts'
import { createStepRound } from './step-round.ts'
import { createTraverse, UNASKED_FROM, isEnd, type Asks, type Columns, type Posed, type TakeName, type Takes } from './traverse.ts'

function groundSpeed(previous: number, measured: number, dt: number): number {
  const next = previous + (measured - previous) * (1 - Math.exp(-dt * 45))
  return measured < 0.5 && next < 1.5 ? 0 : next
}

/**
 * The most a body's speed along an axis changes between two steps and is believed (cells a second). Past it, it was put somewhere or
 * struck, or it landed, and it is drawn where it is that way until the new speed has held for two steps more: what is put somewhere
 * in one step of the solver's is seen in two drawn ones, which fall between its own. Feet setting off in a long step change by more
 * than this (20 in one of 0.1 s): there the core's own word of their speed bears it out.
 */
const LURCH = 18
/** How fast what the picture was out by, when an answer came, fades (of it a second), and the most that is faded and not put right at once (cells). */
const SETTLE = 10, SETTLE_MOST = 8
/** The least time a speed is told by (seconds): a step of the solver's, so that no more than two of them see one move. */
const SPEED_OVER = 1 / 120 - 1e-6
/** How fast feet change the body's speed along the ground (cells a second, a second): the motor's grip on dry ground. */
const FOOTING = 1.5 * 98
/** A leg takes a step of so many cells (`LEG`), up or down. What they go round at a run stands higher: a cell at one of these heights over the ground there. */
const STRIDE = 3, ROUND_HIGH = [3.5, 7, 12] as const
/** A push of this much or more (cells a second) makes the core's walker reel (`Bodies::kick`): speed handed back is told in lesser ones. */
const REELS = 15, REELING = 0.35
/** A powered run keeps to its own line from the speed it starts at (RUN in kits/combat/powered-strike.ts) until something has all but stopped them (cells
 *  a second): until they are slower than whoever steps up onto things unasked (traverse.ts), or what stops them would be vaulted as it does. From then
 *  on they are helped round and over things as ever, till they run again. */
const OWN_LINE = { from: 55, until: UNASKED_FROM } as const
/** How far down a fall looks for ground (cells): over the tallest tower there is. Nothing at all that far down is land not yet known. */
const DEEPEST = 6000
/** How far a kerb's rise is drawn on (cells): the leg is a spring, and is soon done with it. */
const RISE_ON = 0.5
/** How far the road under a body may lie off one plane to be one road: a kerb or a stair is further (cells). */
const ONE_ROAD = 0.25
/** How much faster or slower than its road a body may rise or sink and still be one that runs on it (cells/s). */
const WITH_ROAD = 5
/** What rises or sinks no faster than this runs on the level (cells/s). */
const LEVEL = 0.5

/** How big someone's body is in cells (wide, tall, deep): a box 1.4 m tall on a leg that reaches 0.6 m down, 1.76 m in all. */
export const BODY: [number, number, number] = [4, 14, 3]
/** How a person moves until a rule says otherwise: sprints at 7 m/s (jogs at 3.8, walks at 1.5: `PACES`), jumps 0.75 m. */
export const ON_FOOT: Motor = { front: 0, grip: 1.5, power: 300, top: 70, steer: 0, hover: 0, lift: 0, upright: 30, turns: 8, jump: 38, tough: 2000, feet: [{ at: [2, 0.5, 1.5], reach: 6 }] }
/**
 * What a body can do, as a rule sets it (`world.person`, rules/bodies.ts): how fast it runs (cells a second), how
 * high it jumps (cells), how high a wall it climbs (cells), how fast it flies, how much of the world's pull it feels.
 */
export interface Can { pace: number; jump: number; climb: number; fly: number; fall: number; /** Which way is down for it, a way in the world's axes; null for the world's own. */ down: [number, number, number] | null; /** Whether it clings: its down turns to whatever face it walks onto. */ cling: boolean }
export const AS_IT_IS: Can = { pace: 70, jump: 7.4, climb: 0, fly: 0, fall: 1, down: null, cling: false }
/** The launch speed, in cells/s, for the body's current jump height and gravity. */
export const jumpSpeedOf = ({ jump = AS_IT_IS.jump, fall = AS_IT_IS.fall }: Partial<Can>) =>
  Math.sqrt(2 * 98 * Math.max(fall, 0.05) * jump)
/** What the core's motor may change the body's speed by under a jetpack (cells a second, a second): over the quickest turn there is, a boost's (1.8 x 780) or a cruise's (2.4 x 570), and the thrust with it. */
const JET_POWER = 3000
/** A jetpack turns at cruise by up to 25 cells a second between two answers a sixtieth apart, and more in a long frame: its speed is believed up to this. */
const JET_LURCH = 120
/** The furthest a body is carried in a frame before it is taken for put elsewhere (cells): a step on foot, and a boost's in a tenth of a second. */
const STEP_MOST = 20, JET_STEP_MOST = 100
/** How far down a jetpack looks for what it skims (cells), and how far ahead (seconds). */
const JET_LOOKS = 32, JET_AHEAD = 0.22
/** How much further back and higher the eye rides at cruise and on the boost (cells). */
const JET_BACK = 16, JET_BOOST_BACK = 12, JET_OVER = 5
type Q = [number, number, number, number]
/** A vector turned by a quaternion (x, y, z, w). */
const turned = (q: readonly number[], v: readonly number[]): [number, number, number] => {
  const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)]
}
/**
 * The motor that does it: the jump's speed is what takes it that high under the pull it feels. Flying, it goes at
 * its fly pace, which is also how fast it rises and sinks; on its feet at its run pace (#366: in the air it went at
 * its run pace, and at a walk without Shift).
 */
const motorOf = (can: Can, flying: boolean, canopy = false, jet = false): Motor => {
  // (A jetpack's own model says how fast it changes its mind, jetpack.ts: the motor only has to keep up with it.)
  if (jet) return { ...ON_FOOT, top: JET.boost, power: JET_POWER, jump: jumpSpeedOf(can), lift: JET.boost }
  const top = canopy ? CANOPY.glide : flying ? can.fly : can.pace
  return { ...ON_FOOT, top, power: 300 * Math.max(1, top / 70), jump: jumpSpeedOf(can), lift: canopy ? CANOPY.sink : can.fly }
}
/**
 * A canopy (#450): opened in the air (Space, off one's feet with room under them), it carries the body as the air
 * carries one who flies, but only down: it sinks at `sink` and is steered at `glide` (cells a second), and is gone
 * when the feet are on something. A fall of 20 m is at 20 m/s in two seconds; under it the same roof is five seconds away.
 * It opens on a drop of a `storey` or more (cells from where the feet left to what is under them: a hop, a kerb or a
 * garden wall is none, #2405), while there is `room` for it left under the feet.
 */
export const CANOPY = { glide: 75, sink: 40, storey: 30, room: 10 }
/** How far under the body's low corner the feet are when it stands: the leg's reach less how far it is pressed in, less where the leg starts. */
const LEG = 6 * 0.6 - 0.5
/** From the body's middle to its side, whichever way it faces (cells). */
const SIDE = 2
/** Where the eye behind stands from the head, cells: back, up and to the right. By touch it stands further back and higher,
 *  over the body's middle: from close behind the shoulder, held upright, the body was where the left thumb rests (x 64 to
 *  171, y 450 to 748 of 390 x 844); from here it is between the thumbs and above them (test/sf-hud.mjs measures it).
 *  On a desk it stands far enough back for the whole figure and the ground under it (#255: from 3.2 m back and 0.6 m
 *  over the head the picture cut the figure at the knees, its feet at 815 of 720). */
const BEHIND = {
  desk: { back: 46, over: 2, aside: 6 },
  touch: { back: 48, over: 10, aside: -1 },
  touchWide: { back: 58, over: 4.5, aside: -1 },
}
/** The page's pointer, asked once; `.matches` follows it when a page changes from one to the other. */
let coarse: MediaQueryList | undefined
/** The eye's place behind for this page's pointer. */
const behind = () => {
  if (!(coarse ??= matchMedia('(pointer: coarse)')).matches) return BEHIND.desk
  return innerWidth > innerHeight * 1.65 ? BEHIND.touchWide : BEHIND.touch
}
/** How much further back, higher and to the right the eye behind is when it stands off (`standOff`), cells. */
const STAND_OFF = { back: 170, over: 70, aside: 0 }
/** The same behind one who sits (`Me.sit`): their own head is lower, and in the picture are the whole seat and what it looks at. */
const SEATED = { back: 26, over: -5 }
/** Where the eye behind a body stands on level ground with all the room it wants, cells: its feet at `feet`, looking `yaw` and `pitch` (radians), stood off by `standOff` (`Me.standOff`). */
export function behindAt(feet: readonly number[], yaw: number, pitch: number, standOff = 0): [number, number, number] {
  const cp = Math.cos(pitch), look = [Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp], right = [Math.cos(yaw), 0, Math.sin(yaw)], near = behind()
  const back = near.back + STAND_OFF.back * standOff, over = near.over + STAND_OFF.over * standOff, aside = near.aside + STAND_OFF.aside * standOff
  return [feet[0] - look[0] * back + right[0] * aside, feet[1] + EYES + over - look[1] * back, feet[2] - look[2] * back + right[2] * aside]
}
/** How near its own head the eye behind comes before the near edge of the picture may cut its figure open (cells): nearer, near-eye.ts asks that of the pose
 *  it is drawn with, and leaves it out while it would (#3165). (`GONE` in eye.ts is the same 9. It is how the eye reads walls.) */
const NEAR = 9

/** A figure with no recordings to climb by. */
const NO_TAKES: Takes = {}
/** No move at all: what a body comes to rest in. */
const REST: Move = { keys: [{ t: 0 }], hold: true }

/** How high the eyes are over the feet, and crouch eye drop (cells). */
const EYES = 16.5, CROUCH_DROP = 5.2
/** What share of its sprint each pace is (#2498): a jog of 3.8 m/s unless told otherwise, a walk of 1.5, a crouch of 1.4. */
export const PACES = { jog: 37 / 70, walk: 15 / 70, crouch: 13.5 / 70 } as const
/** What share of a sprint a stick pushed `by` (0 to 1) asks for: half way a walk, nine tenths a jog. */
export const paceOf = (by: number): number => by < 0.5 ? PACES.walk * by / 0.5 : PACES.walk + (PACES.jog - PACES.walk) * Math.min(1, (by - 0.5) / 0.4)
/** The run every weapon's own speed was set against (combat-tools.ts `maxMoveSpeed`), cells a second: a weapon of this one costs nothing. */
const UNARMED = 45
/** How long it takes to wind up from a jog to a sprint, and to let it go again (seconds). */
const WINDS_UP = 0.65, WINDS_DOWN = 0.35
/** Peak turn rate while pivoting through a sharp reversal while jogging or sprinting (rad/s). */
const PIVOT_TURN_RATE = 7.5
/** With a gun in hand the eye on a desk stands further to the right, so that the gun is beside the body and not behind it;
 *  aiming, it comes in over that shoulder (cells, on top of `BEHIND.desk`, #2590). */
const AIMS = { carries: 3, aside: 4.5, back: -20, over: -0.5 } as const
/** What a sprint does to the eye behind it: how much wider it opens (degrees), how far it falls back (cells), and how far it leans into a bend (radians). */
const RUSH = { wide: 8, back: 7, roll: 0.022 } as const
/** On a wall or over a drop the eye stands off, so that what is above and below the body is in the picture (cells). */
const CLIMBS = { back: 24, over: -9 } as const
/** How near a car's side is to a body for it to be climbed, landed on or run up to in a moment (cells): as far as traverse.ts looks. */
const DECKS = 74
/** Moves that are over before the eye has got anywhere, or keep to the ground: it stays where it was. In a slide it goes down with the body. */
const PASSING: ReadonlySet<string> = new Set(['vaultSpeed', 'vaultKong', 'vaultStep', 'mantleRun', 'dropRoll', 'landHeavy', 'slide', 'hoodSlide']), SLIDES = { back: -3, over: -6 } as const
/** Moves that never leave the ground: there is no coming down out of them. */
const GROUNDED: ReadonlySet<string | undefined> = new Set(['dropRoll', 'landHeavy', 'slide'])
/** How fast the eye catches up with a body that a move throws about, and comes back from a landing (a second). */
const FOLLOWS = 11, SETTLES = 13
/** How long after a floor's edge a jump is still from it, and how early before a landing one is kept for it (seconds). */
const COYOTE = 0.12, JUMP_KEPT = 0.14
/** The longest a requested jump is given to leave the floor (seconds the body has moved): a low one run up stairs never does. */
const TAKEOFF_MOST = 0.25

/** Somebody getting up off the ground where the ragdoll left them (cells, seconds): `frame` is the lie of the ground. */
export interface GetsUp { readonly at: readonly [number, number, number]; readonly yaw: number; readonly frame: readonly [number, number, number, number]; readonly lie?: readonly [number, number, number, number]; readonly t: number; readonly duration: number; readonly on: 'prone' | 'supine' }
export type Tumble = (RagdollRenderPose & { readonly frame?: readonly [number, number, number, number] }) | GetsUp

export interface Me {
  /** Whether the person is on their feet (and not flying as an eye). */
  readonly on: boolean
  /** The body's id in the core while on foot, or 0 otherwise. */
  readonly id: number
  /** Gets down onto the feet where the eye is, or back up to fly. */
  /** `from`: the eye that was drawn last (metres), out of a car. Within 8 m it glides in from there; with none it is cut to. */
  walk(on: boolean, streamingGround?: boolean, from?: { readonly x: number; readonly y: number; readonly z: number }, /** The keys held now go on being held: someone running as they get out of a car. */ keepHeld?: boolean): void
  /** Where the eye rides: behind the body, or in its head. */
  view: 'behind' | 'head'
  /** Temporary first-person camera/mesh hide lock while ADS/scoped (#1270). */
  scoped: boolean
  /** A frame: what the keys ask of the body, and where the eye is. True while on foot (the eye is then not the page's to move). */
  frame(dt: number): boolean
  /**
   * One jump from the ground this many cells high, in the next frame or not at all (null takes it back). It is for a button
   * other than Space, so what Space or a move has begun comes first. `onLaunch` is called in that frame if the body jumps.
   */
  requestGroundJump(height: number | null, onLaunch?: () => void): void
  /** What the core that moves the body said. */
  heard(answer: Answer, told: Told): void
  /** A step was asked of the core that moves the body and is not its own, for all the time up to the last frame but `owed` seconds. */
  asked(owed: number): void
  /** Where that step left the body for the picture (`Answer.drawMoves`), the seconds it covered, and the most it may be drawn on by (`Answer.poseHorizon`). Told after `heard`. */
  drawn(pos: readonly [number, number, number], took: number, most: number): void
  /** An edit of the world, for a core of the body's own (a shared world): it walks on what is there now. */
  edit(words: Int32Array): void
  /** Where the feet are (cells) and which way the body faces (0 north, a quarter turn east), or null in the air as an eye. */
  readonly feet: { at: [number, number, number]; yaw: number; speed: number; /** The turn from its own upright to the world's, when its down is not the world's. */ frame?: [number, number, number, number] } | null
  /** Responsive horizontal speed on foot (cells/s) for shooter spread and counter-strafe accuracy feedback (#863). */
  readonly moveSpeed: number
  /** Whether crouch (`KeyC` / `ControlLeft`) is currently held on foot (#863). */
  readonly crouching: boolean
  /** Optional weapon mobility cap on foot (cells/s; null uses full `can.pace`). */
  weaponSpeed: number | null
  /** What the body can do; set (any of the numbers) to change it. */
  can: Partial<Can>
  /** What a rule gave the figure: a look, and a move (`world.person`). In the console: `engine.me.limbs = {move: {n: 1, name: 'strike'}}`. */
  limbs: Limbs
  /** Whether the body has no foot on anything: in the air, falling or under a canopy. */
  readonly aloft: boolean
  /** How often it has jumped or been hit so far: what tells a lost footing that was done to it from a step down (#2969). */
  readonly thrown: number
  /** The jetpack it flies by (jetpack.ts, #2451). Lit with `ignite`, put out with `cut`. */
  readonly jet: Omit<Jetpack, 'ignite' | 'cut' | 'step' | 'felt'>
  /** Lights the jetpack: from the ground or in the air, out of a canopy too. False where the body cannot (down, tumbling, on a wall, still stalled). */
  ignite(): boolean
  /** Puts the jetpack out: the body falls from where it is, as fast as it goes. */
  cut(): void
  /**
   * What the fly key lifts the player by: 'free' lets the eye leave the body and go through anything (as every world did
   * before the jetpack), 'jet' is the jetpack, null is nothing yet (San Francisco until it is found, #2451).
   */
  lift: 'free' | 'jet' | null
  /** The fly key, however it is pressed: up by `lift`, or down again. False where nothing came of it. */
  fly(): boolean
  /** Told of what becomes of the flight, at the frame it does. `speed`: how fast it went, cells a second. */
  onJet: ((event: JetEvent, speed: number) => void) | null
  /**
   * The emote the player chose (#1968, emotes.ts), or null. `emote(name)` starts one, where the body stands free to do
   * it, and says whether it did; `emote(null)` ends it. It ends by itself when played through, and at once when the
   * player walks, jumps, crouches, takes something up, gets into a car, falls, or a rule moves the body.
   */
  readonly emoting: { readonly n: number; readonly name: string; /** The number of the rule's one-shot this page has played through, if it was given one. */ readonly over?: number } | null
  emote(name: string | null): boolean
  /**
   * Sits the body down on something built for it (#2378), and says whether it did: the figure goes to `place` (cells: on
   * the floor under the seat) and faces `yaw`, while the body itself stays where it stands. It ends as an emote does.
   */
  sit(place: readonly [number, number, number], yaw: number): boolean
  /** Whether `emote` would start one now. The wheel opens by this, so it never offers what the body would refuse. */
  readonly canEmote: boolean
  /** What it does in the sea, and how much breath it has (swim.ts, #2372). Its hands are not free there: `weapon` is null and `scoped` false. */
  readonly swim: Swim
  /** Told while it is under water with no breath left, twice a second: for how many seconds since it was told last, and where. */
  onDrown: ((seconds: number, at: readonly [number, number, number]) => void) | null
  /** Whether a canopy is open over it (CANOPY). Set true to open one, as Space does: only where `canOpenCanopy`. */
  canopy: boolean
  /** What everyone else in a shared world is told of the body (figure-told.ts), whether or not it is drawn here. */
  readonly doings: Doings
  /** Whether Space would open a canopy now: on a drop of a storey or more, with room left under the feet (CANOPY). What offers one goes by this. */
  readonly canOpenCanopy: boolean
  /** What its right hand carries (#246, held.ts): boxes on the hand, over whatever a rule's look carries. Undefined for an empty hand. */
  carry: Extra[] | undefined
  /** Equipped combat weapon visual state (weapon-pose.ts): mesh on handR, optional upper-body move, aim-facing strafe, and skinned weapon animation state. */
  weapon: { model?: WeaponMesh; move?: Doing; strafe?: boolean; shoulder?: boolean; /** Aiming down it, held: the eye comes in over the shoulder. */ ads?: boolean; anim?: PersonWeaponAnim; /** It gives off light, or something hangs from it (weapon-pose.ts `weaponWorks`). */ works?: boolean } | null
  /** Whether the player's own character figure was drawn in third-person on the last prepare. */
  readonly visible: boolean
  /** The figure's chest as it was last drawn (right, up, back, the upper spine: world cells), or null when it is not. */
  readonly chest: Float64Array | null
  /** Whether something as big as the jetpack is worn on the back: whoever hangs it there says so, and the arms swing clear of it. */
  packed: boolean
  /** World-space right-hand attachment frame (12 floats: right, up, back, handR origin) from the last figure build, or null when nothing in it is drawn. */
  readonly handR: Float64Array | null
  /** The figure as it is drawn (people.ts), whether or not it is in view. */
  readonly figure: Person
  /** How far behind the head the eye is now (cells): all the way, or as far as there is room. */
  readonly back: number
  /** How far the eye behind stands off, 0 (its own place) to 1 (17 m further back and 7 m higher, so that the body is seen whole and what it stands beside with it),: set where it arrives (explore.ts). It comes back to 0 once the body walks. */
  standOff: number
  /** A blow: so much speed given to the body at once (cells a second). Nothing if it is not on its feet. */
  push(speed: readonly [number, number, number]): void
  /** Puts the body on the ground for so many seconds: it does not walk meanwhile. None gets it up. */
  down(seconds: number): void
  /** Down for good, till something puts them on their feet (`down(0)`): said to everyone else in a shared world (#2447). */
  out: boolean
  /** Struck, the way it pushed them: they reel, and are not moved. */
  flinch(way: readonly [number, number, number]): void
  /** True while the player is knocked down or lying on the ground (`down()`). */
  readonly isDown: boolean
  /** Active physical car-entry visual pose override (`car-entry.ts`, #1279). Null when walking normally. */
  carEntryPose: CarEntryPose | null
  /** What has the body after a jump out of a moving car, or null: the ragdoll as it lies, then their getting up. The body on
   * foot waits under it, and falls and lands for nobody. */
  tumble: Tumble | null
  /** Puts the body on its feet at a place (cells) while something else draws it, so that it is there when that lets go. */
  standAt(feet: readonly [number, number, number]): void
  /** Turns the way the keys ask for (a unit direction on the ground) round something in front, such as an open car door. */
  wayRound: ((at: readonly number[], dir: readonly [number, number]) => readonly [number, number]) | null
  /** Whether the player holds a powered run now (local-strike.ts). At a run their line is then their own: they are led round nothing, and no move
   *  starts that was not asked for. The core decides what gives way and what stops them. Null is as if they never did. */
  powered: (() => boolean) | null
  /** What is told of a powered run (`Person.barge`). Looked for once a frame. Undefined from the moment the run ends. */
  readonly barge: Person['barge']
  /** Who knows of that (local-strike.ts, only with `?rupture=1`): whether the run goes on, and what is ahead of `feet` at `speed` (cells a second
   *  of the world), `dt` seconds of the world after the last look. Null, and nobody is told of any. */
  barging: { on(): boolean; look(dt: number, feet: readonly number[], speed: readonly number[], yaw: number): Person['barge'] } | null
  /** The recordings the figure it has can climb by (#2498, traverse.ts): none, and Space only jumps. */
  takes: () => Takes
  /** How often a shoe of the drawn figure has come down: a footstep is heard as one does. NaN where nothing says, and steps are by the way gone. */
  treads: () => number
  /** Whose voice the figure it has goes with, or null where that is not known: then an effort is not heard. */
  voice: 'man' | null
  /** What it is climbing or going over, by the name of the recording, or null. */
  readonly climbing: TakeName | null
  /** How fast time goes for this body: 1, or the world's clock when a rule has slowed it and has not spared this person. */
  clock: number
  /** True while holding and looking at the in-game smartphone on foot (people.ts `reading`). */
  phoneReading: boolean
  /** Optional zero-alloc horizontal pushout query (e.g. unwoken street vehicles) returning outward [sx, sy, sz]. */
  footPushOut?: ((x: number, y: number, z: number, radius: number, out: [number, number, number]) => [number, number, number] | null) | null
  /** The cars near a place (decks.ts, #2498): to climb, stand on and ride. Null where there are none. */
  decks: DecksNear | null
}

export function person(o: {
  /** Asks the core that moves the body. */
  send(ask: Ask): void
  /** Says that something is to move (a core shared with the page's other bodies is then asked for steps). */
  wake(): void
  /** Whether the core is the body's own, so that this asks it for steps itself. */
  own: boolean
  /** What a cell of the world is made of (0: nothing), as this page has it: for keeping the eye out of what stands. */
  kind?: (x: number, y: number, z: number) => number
  /** Single-call Wasm camera clearance ray (`core.world_clear_way`), returning `< 0` when unavailable to fall back to `kind`. */
  clearWay?: (hx: number, hy: number, hz: number, ox: number, oy: number, oz: number) => number
  /** How high the surveyed road lies in a column whose top cell ends at `top` (`core.world_road_top`), or `top` where the cells are bare. */
  roadTop?: (x: number, z: number, top: number) => number
  /** What stands ahead of the feet, asked of the core in one go (`core.world_columns`): without it nothing is climbed. */
  columns?: Columns
  input: Input
  hud: Hud
  /** The eye: metres, and which way it looks. */
  pose: { x: number; y: number; z: number; yaw: number; pitch: number; /** A turn of the eye's whole frame (x, y, z, w): for someone whose down is not the world's, so that what they stand on is the floor they see. */ tilt?: [number, number, number, number]; /** On foot: how much wider the lens opens (degrees), and how far it rolls (radians, clockwise). */ lens?: { wide: number; roll: number } }
  folk: People
  /** Who they are to look at, and what they are called. */
  seed: number
  /** Whether the player has died and is not yet back: a dead body does no emote. */
  dead?(): boolean
  name?: string
  onFoot?: (event: FootSound) => void
}): Me {
  const M = 10
  let on = false, id = 0, asked = false, askedAt = 0, askRetries = 0, view: Me['view'] = 'behind', scoped = false, can: Can = AS_IT_IS, clock = 1
  // Whether the core last said the body is in the air, and whether its motor is the flying one: told again only when that changes.
  // (`aloft` is the core's word for one the air carries: one who flies, or hangs from a canopy. `off` is any body with no foot on anything.)
  let aloft = false, off = false, flyingMotor = '', canopy = false, opened = 0
  const jet = createJetpack(), swim = createSwim()
  let onDrown: Me['onDrown'] = null
  let onJet: Me['onJet'] = null, lift: Me['lift'] = 'free'
  const flying = () => (can.fly > 0 || canopy || jet.on) && aloft
  /** Which motor the body has: told again only when it is another. */
  const motorNow = () => `${flying()}${canopy}${jet.on}${able().jump}`
  // A jump asked for by `requestGroundJump`, and the one the body is making: how high, and how long it has moved since (seconds,
  // 0 until a step or the page has made it). It lasts until the body stands or something stops it, whatever befalls the body
  // meanwhile. The suspension still reaches the floor for a few steps: while it does nothing else takes the body (a vault would
  // pull it back down) and Space is spent (the core would add its jump to this one).
  let request: { height: number; onLaunch?: () => void } | null = null, launch: { height: number; moved: number } | null = null
  /** What the body can do, with the height of the jump it is making till it is off the floor. */
  const able = (): Can => launch && !(off && launch.moved) ? { ...can, jump: launch.height } : can
  // (Told the same motor again the core's suspension settles anew, and a tap would be a lower jump than Space.)
  const tellNew = () => { if (motorNow() !== flyingMotor) tellCan() }
  /** Something has happened to the body. A jump it has not made yet is one of ordinary height; one it has made goes on. */
  const interrupt = () => {
    request = null
    if (!launch || launch.moved) return
    if (flung?.ago === 0) flung.vel[1] -= jumpSpeedOf(able()) - jumpSpeedOf(can)
    launch.height = can.jump
    tellNew()
  }
  /** The body stands, or is another's or elsewhere: nothing that was sent, seen or reckoned of the jump is left. */
  const endLaunch = () => {
    if (!launch) return
    launch = null
    sent.jump = inStep.jump = sure[1] = false
    going[1] = 0
    if (flung) flung.vel[1] = 98 * can.fall * flung.ago
    tellNew()
  }
  const tellCan = () => { if (id) { flyingMotor = motorNow(); o.send({ motor: { id, numbers: numbers(motorOf(able(), flying(), canopy, jet.on)) }, ways: { id, fall: can.fall, climb: can.climb }, down: { id, way: can.down ?? [0, 0, 0], cling: can.cling } }) } }
  /** How high the feet were when they last stood on something, and the highest they have been since (cells). */
  let leftY = 0, peakY = 0
  /** Whether a canopy would open: off its feet, one who does not fly, on a drop of CANOPY.storey with CANOPY.room left. */
  const canOpen = () => {
    const f = feet()
    if (!on || !f || !off || canopy || tumble || can.fly > 0 || jet.on) return false
    // A drop is from where it stood: a jump's own height is none of it. Thrown higher than it can jump, it is from up there.
    const from = Math.max(leftY, peakY - AS_IT_IS.jump), y = f.at[1]
    if (y < SEA) return false
    const clear = Math.ceil(Math.max(CANOPY.room, y - from + CANOPY.storey))
    for (let d = 1; d <= clear; d++) if (o.kind?.(Math.floor(f.at[0]), Math.floor(y - d), Math.floor(f.at[2]))) return false
    return true
  }
  const open = () => {
    if (!canOpen()) return false
    canopy = true; since = 0; opened = playClock.now(); airborne = opened / 1000
    fallSpeed = 0; airSeconds = 0
    return true
  }
  /** How fast it is going down (cells a second, eased), and when it last left its feet or opened its canopy: for what its limbs do in the air. */
  let footfall = 0, fallSpeed = 0, airSeconds = 0, feetKnown = false
  let sinking = 0, airborne = 0, hung = 0, jetOut = 0, seated = 0, stoodOff = 0, standOff = 0, shoulder = 0, aimsIn = 0
  // Which way is up for the body as the core last said (the turn from its own upright to the world's), and the eye's, which follows it over a fifth of a second.
  let frame: Q = [0, 0, 0, 1], tilt: Q = [0, 0, 0, 1]
  const tilted = () => Math.abs(frame[3]) < 0.9999
  // Where the body is as the core last said (its middle of mass), and where the eye's height has got to.
  let at: [number, number, number] | null = null, com = [2, 7, 1.5], eyeY = 0
  // The body moves in steps of the solver's and is drawn in frames of their own lengths. Drawn where the last answer left it, it went
  // a short frame's way in a long one and a long one's in a short: the eye jerked 0.07 m at every change of pace (#1924). So, as
  // the things around it are (`drawAhead`), it is drawn on from there the way it went, to the time of the frame.
  // All by the time the body's frames have had, so that a pause is no time at all.
  let drew: [number, number, number] | null = null, most = 0, ownTime = 0, askedTime = 0, drewTime = 0
  // Its speed (`going`) is that from `since1` to `drew`, `took1` seconds; `raw` what the last steps said of it, believed or not.
  let took1 = 0, shownFeet: [number, number, number] | null = null
  const since1: [number, number, number] = [0, 0, 0], raw: [number, number, number] = [0, 0, 0], rawWas: [number, number, number] = [0, 0, 0]
  const going: [number, number, number] = [0, 0, 0], onBy: [number, number, number] = [0, 0, 0]
  // The heights of the road in the columns under it, and how high it lay where the core last had the body (of which answer).
  const tops = new Float64Array(16)
  let roadOf: [number, number, number] | null = null, roadWas = NaN
  const pushed: [number, number, number] = [0, 0, 0]
  // The core's own word of how fast it goes along its front at the end of that step (`Told.live`; null when not told), and that front.
  let saidSpeed: number | null = null, saidFront: [number, number, number] = [1, 0, 0]
  // The same as a speed along each axis (NaN when not told), and at the step before.
  const saidGoing: [number, number, number] = [NaN, 0, NaN], saidWas: [number, number, number] = [NaN, 0, NaN]
  // How fast it was last asked to go along each axis (NaN when not known): turned right round, its speed goes over to that, and for a while is across its front.
  const asksFor: [number, number, number] = [NaN, 0, NaN]
  // Where the last frame drew it, and how far that was from where the answer since would have had it, which fades: an answer turns the
  // way it goes on and never moves it in a frame. Only while its speed along the ground is believed (`sure`), and never up or down.
  let drawnAt: [number, number, number] | null = null
  const settling: [number, number, number] = [0, 0, 0], sure = [false, false, false]
  let drawTold: ReturnType<typeof createToldScratch> | undefined
  // In a world of one's own the core that moves the body moves everything, and a cut or a big fall can hold it for seconds: the
  // body stood where it was last said to be, under the keys of someone running (3.9 s, #1924). Once an answer is later than the
  // body is drawn on by, the page walks it itself against the world as it knows it (`walkOn`), and when the core answers it is put
  // where it has got to (`place`). It is the core's again at the first step asked after that which is answered in time.
  let stepOut = false, outSince = 0, outFrames = 0, put: [number, number, number] | null = null
  /** It was put elsewhere (`standAt`) out of a launch and no step has been asked since: what is still told of it is of where it was. */
  let placed = false
  let carried: { vel: [number, number, number]; grounded: boolean; reel: number } | null = null
  // What the core has been told of and no step has answered for: pushes and a jump sent since the last step was asked, and those
  // the step that is out has in it. They go with the body when the page takes it over, for `place` wipes them from the core's.
  const unsaid = () => ({ vel: [0, 0, 0] as [number, number, number], jump: false, reel: 0 })
  let sent = unsaid(), inStep = unsaid()
  // What a push or a jump that has been answered for set it going at, and how long ago: `going` believes such a speed at the third
  // answer, and a body taken over before that stopped on its way up.
  let flung: { vel: [number, number, number]; reel: number; ago: number } | null = null
  // The eye behind is kept out of what stands by `footEye`; how far back it is now (cells).
  let backNow = 0
  const stands = standsBy(o.kind, o.clearWay), behindHead = footEye(stands)
  // Which way it faces (the core's heading: its front at cos, 0, sin), a jump still to ask, and its walk for the drawing.
  let heading = 0, sentHeading: number | null = null, sentGo = 0, sentSide = 0, jump = false, stride = 0, speed = 0, moveSpeed = 0, walking = 0
  let crouching = false, crouchBlend = 0, weaponSpeed: number | null = null
  let downUntil = 0, lying = 0, wasDown = false, out = false
  let gettingUpAt = -1, struckAt = -1, struckForce = 0, struckSeq = 0, jumped = 0, hasMoveInput = false
  const struckWay: [number, number, number] = [0, 0, -1]
  // Climbing and going over things (#2498): while `held` the way it goes is traverse.ts's, and the core's body is put after it.
  let treads = () => NaN, trod = NaN, voice: 'man' | null = null
  let takes: () => Takes = () => NO_TAKES, posed: Posed | null = null
  const moveSounds = o.onFoot ? createMoveSounds((event) => o.onFoot!(event), () => takes()) : null
  // The cars round it, and how fast the one it stands on goes there (#2498): all its legs do is over that, and not over the road.
  const decks = createDecks(), rode: [number, number, number] = [0, 0, 0], carriedBy = uncarried()
  /** The top of a car under a shoe, for one who stands on it (`Person.footGround`). */
  const topUnder = (x: number, z: number, y = 0): number => { const on = decks.under(x, y, z, 4, 4); return on ? on.at[1] + topOf(on, x, z) : y }
  let decksNear: Me['decks'] = null
  const columns = o.columns, climbs = columns ? createTraverse({ columns, takes: () => takes(), jump: () => jumpSpeedOf(can), pull: () => 98 * Math.max(can.fall, 0.05), decks, push: (at) => footPushOut?.(at[0], at[1], at[2], 3.5, footPushScratch) }) : null
  // Space as it was pressed, kept until it is known what it is for; how wound up to a sprint the legs are; which way they go.
  let pressed = -Infinity, wind = 0, course = NaN, latched = false, lean = 0, pivotSign = 0, pivotTarget = NaN, spotCooldown = 0, camOrbitAge = Infinity, lastPoseYaw = NaN
  const endPivot = (settle = false) => {
    if (settle && !Number.isNaN(pivotTarget)) { heading = course = pivotTarget }
    pivotSign = 0
    pivotTarget = NaN
  }
  /** What the legs are told to go at, along the world's x and z: it comes to what is asked for as legs do (`setsOff`). */
  const legs: [number, number] = [0, 0]
  // The eye while a move has the body, and till it has caught up with it again: where it is and how fast it goes, for the body
  // stops at a wall and is thrown over it in a tenth of a second. How far it stands off for that, and how deep a landing has it.
  const eyeAt: [number, number, number] = [NaN, 0, 0], eyeGoes: [number, number, number] = [0, 0, 0], bodyWas: [number, number, number] = [0, 0, 0]
  /** The spring being stepped: offset, speed (spring.ts). */
  const sprung: [number, number] = [0, 0]
  let overCars = 0, climbOut = 0, slideOut = 0, rushes = 0, rushGoes = 0, dip = 0, dips = 0
  const lens = { wide: 0, roll: 0 }
  const GETUP_DURATION = RISE_SECONDS
  const STRUCK_DURATION = 0.85
  let waiting = false, owed = 0, since = 0, awake = true, leave: (() => void) | null = null
  let spawnRetryMs = 2500
  let footPushOut: Me['footPushOut'] = null
  let wayRound: Me['wayRound'] = null, powered: Me['powered'] = null, ownLine = false
  let barging: Me['barging'] = null, barge: Person['barge']
  const bargeNow = () => barging?.on() ? barge : barge = undefined
  const footPushScratch: [number, number, number] = [0, 0, 0]
  let lastFootPushKickAt = 0, hasPrevFoot = false, prevFootX = 0, prevFootZ = 0, estFootVx = 0, estFootVz = 0
  // Nobody's own name is written over their own back: it stood in the middle of the picture the whole time (#367). Others see it over them (presence.ts).
  // `sheltered` is the flag street pedestrians carry (`ped-system.ts`); characters.ts keeps a sheltered body's clothes dry.
  const shown: Person & { sheltered?: boolean } = { at: [0, 0, 0], yaw: 0, seed: o.seed, own: true, handR: new Float64Array(12), chest: new Float64Array(12) }
  const nearEye: NearEye = { close: false, hidden: false, fade: 1, gear: true, enough: NaN, geared: -Infinity, gearWait: 0, cut: false, clear: NaN, shown: -Infinity, wait: 0, back: -Infinity, off: Infinity }, isDrawn = () => visible && !shown.nearEye?.hidden
  /** Where the body was drawn when that was last asked, and how far it goes in a frame by no way of its own (cells). */
  const nearAt: [number, number, number] = [0, 0, 0], LEAPT = 100
  /** What kept them out of sight is over, and they do not come in from it where they are seen next. */
  const forgetNear = () => { nearEye.hidden = nearEye.cut = false; nearEye.fade = 1; nearEye.gear = true; nearEye.enough = nearEye.clear = NaN; nearEye.shown = nearEye.back = nearEye.geared = -Infinity }
  /** Whether what they wear and carry is drawn. */
  const carries = () => isDrawn() && (shown.nearEye?.gear ?? true)
  const footMotion = { requested: 0, measured: 0, timeScale: 1, goal: [0, 0] as [number, number], quick: FOOTING }
  let pendingFootTime = 0, motorScale = 1
  // Whether rain reaches the body (#1666): an explicit overhead probe, so it holds with character GI off.
  const cover = o.kind ? rainCover(o.kind) : null
  const shelteredAt = (p: readonly [number, number, number]): boolean => !!cover && !flying() && cover.at(p, playClock.now())
  // What a rule gave the figure (`world.person`: a look, a move): as presence.ts has it for everyone else's. A new
  // move takes over from the one before, and none brings it to rest from whatever it was in. A move begins when this
  // page hears of it: by the world's clock a strike of half a second told a little late began part way through.
  type Under = { n: number; move: Move; since: number; aim?: [number, number, number] }
  let limbs: Limbs = {}, doing: Under | null = null, before: Under | null = null, carry: Extra[] | undefined, phoneReading = false
  let weapon: Me['weapon'] = null, visible = false
  /** What it has in its hands: nothing in the sea, whatever it is given to hold. */
  const armed = (): Me['weapon'] => swim.wet ? null : weapon
  let carEntryPose: CarEntryPose | null = null
  let tumble: Tumble | null = null
  let weaponWas: Doing | undefined, weaponPutAwayAt = -1
  let emoting: { readonly n: number; readonly name: string; readonly ends: number } | null = null
  /** The seat the figure is on or getting up from, which emote it is held by, and how far onto it the figure is, 0 to 1. */
  let seat: { readonly place: readonly [number, number, number]; readonly yaw: number; readonly n: number; on: number; seen: number } | null = null
  // The rule's move as this page first heard it: which, and when it began (#1968).
  let begun: { n: number; at: number } | null = null
  /** How long (seconds) a one-shot nobody knows the length of holds the body: a donor pack is loaded in less, and one that never comes must not lock the wheel. */
  const UNKNOWN_HOLDS = 4
  /** The rule's move while it has the body. A one-shot played through no longer does: judged afresh each time by the best length known now, so a clip that comes late is neither cut nor begun again. */
  const ruleMove = (): Limbs['move'] => {
    const m = limbs.move
    if (!m || !begun) return undefined
    const move = m.name ? moveOf(m.name) : m.keys
    if (move?.loop || move?.hold) return m
    const long = (m.name ? clipLengthOf(m.name) : undefined) ?? (move ? lengthOf(move) : UNKNOWN_HOLDS)
    return playClock.now() / 1000 - begun.at < long ? m : undefined
  }
  /** Whether the player is asking the body to go, jump or stoop. */
  const stirring = () => jump || pressed > -Infinity || actions.held(o.input, 'moveForward') || actions.held(o.input, 'moveBack') || actions.held(o.input, 'moveLeft') || actions.held(o.input, 'moveRight') || actions.held(o.input, 'crouch') || o.input.held('ControlLeft') || Math.hypot(o.input.stick[0], o.input.stick[1]) > 0.01
  /** Standing on its feet, alive, with nothing else to do with its body: what an emote needs to start and to go on. */
  const free = () => on && !!at && !o.dead?.() && !flying() && !canopy && !(off && playClock.now() / 1000 - airborne > 0.25) && playClock.now() >= downUntil && lying < 0.2 && !posed && !carEntryPose && !carry && !phoneReading && !ruleMove() && !stirring()
  const moved = () => {
    const ruled = ruleMove(), m: Limbs['move'] = ruled ?? emoting ?? undefined, now = playClock.now() / 1000
    if (!m) { if (doing && doing.move !== REST) { before = doing; doing = { n: -1, move: REST, since: now } } return }
    if (doing?.n === m.n) { doing.aim = m.aim; return }
    const move = m.name ? moveOf(m.name) : m.keys
    if (!move) return
    before = doing
    doing = { n: m.n, move, since: ruled ? begun!.at : now, aim: m.aim }
  }
  const emote = (name: string | null): boolean => {
    const move = name === null ? null : moveOf(name)
    if (!move || !free()) {
      if (emoting && name === null) { emoting = null; moved() }
      return false
    }
    // (Numbered by the clock, so that a page loaded again does not say a number it has said before.)
    emoting = { n: Math.max(Date.now(), (emoting?.n ?? 0) + 1), name: name!, ends: move.loop || move.hold ? Infinity : playClock.now() / 1000 + (clipLengthOf(name!) ?? lengthOf(move)) }
    moved()
    return true
  }
  const jetFrame: Q = [0, 0, 0, 1]
  /** The body's middle over its feet (cells): what it lies about in flight. */
  const JET_MIDDLE = 9.5
  /** Moves the figure onto its seat, or off it again once the emote that holds it there is over. */
  const onSeat = (now: number) => {
    if (!seat) return
    const down = emoting?.n === seat.n
    seat.on = Math.max(0, Math.min(1, seat.on + (down ? 1 : -1) * Math.min(0.1, now - seat.seen) * 2.5))
    seat.seen = now
    if (!down && seat.on === 0) { seat = null; return }
    const t = seat.on * seat.on * (3 - 2 * seat.on), turn = Math.atan2(Math.sin(seat.yaw - shown.yaw), Math.cos(seat.yaw - shown.yaw))
    const from = shown.at
    shown.at = [from[0] + (seat.place[0] - from[0]) * t, from[1] + (seat.place[1] - from[1]) * t, from[2] + (seat.place[2] - from[2]) * t]
    shown.yaw += turn * t
  }
  const part = (d: Under, now: number): Doing => ({ move: d.move, t: now - d.since, aim: d.aim })
  o.folk.from.push((_view, seconds) => {
    // Brings the figure to rest when a one-shot is over. And a clip's name is known once the donor pack has loaded: a
    // move told before that begins when it has.
    moved()
    // Read while hidden too: a knockdown has to end first-person ADS, which is what hid it.
    shown.down = lying
    shown.ragdollPose = undefined
    shown.inCabin = undefined
    shown.barge = undefined
    const wasAsked = shown.nearEye !== undefined
    shown.nearEye = undefined
    if (on && tumble) {
      visible = true
      const lies = 'limbs' in tumble ? tumble : undefined, gets = 'on' in tumble ? tumble : undefined
      Object.assign(shown, {
        at: lies?.feetPos ?? gets!.at, yaw: tumble.yaw, ragdollPose: lies, frame: tumble.frame, canopy: 0, jet: undefined, stride, walking: 0, running: 0, pace: 0,
        footMotion: undefined, down: 0, struck: undefined, reading: 0, glance: 0, lookPitch: 0, time: seconds, look: dressed(), move: undefined, was: undefined,
        aloft: false, crouching: false, moveName: undefined, weaponAnim: undefined, weaponMesh: undefined, climbing: undefined,
        gettingUp: gets, carEntry: undefined, inCar: false, sheltered: shelteredAt(lies?.pelvisPos ?? gets!.at),
      })
      return [shown]
    }
    if (on && carEntryPose) {
      visible = true
      Object.assign(shown, {
        at: carEntryPose.at,
        yaw: carEntryPose.yaw,
        frame: carEntryPose.frame,
        canopy: 0, jet: undefined,
        stride: carEntryPose.stride,
        walking: carEntryPose.walking,
        running: carEntryPose.running,
        pace: carEntryPose.pace,
        footMotion: undefined,
        down: 0,
        struck: undefined,
        reading: 0,
        glance: 0,
        lookPitch: 0,
        time: seconds,
        look: dressed(),
        move: carEntryPose.move,
        was: undefined,
        aloft: false,
        crouching: false,
        moveName: carEntryPose.moveName,
        weaponAnim: undefined,
        weaponMesh: undefined,
        climbing: undefined,
        gettingUp: undefined,
        carEntry: carEntryPose.carEntry,
        inCar: false,
        inCabin: behindDoors(carEntryPose.enclosed, carEntryPose.seatBlend),
        cabinHeight: carEntryPose.cabinHeight,
        cabinHalfW: carEntryPose.cabinHalfW,
        cabinFloorOffset: carEntryPose.cabinFloorOffset,
        sheltered: shelteredAt(carEntryPose.at),
      })
      return [shown]
    }
    // In the head nobody sees their own figure; scoped ADS hides it too (#1270). The figure itself stands by its own up.
    if (!on || !at || (view === 'head' && !intoHead) || scoped || tilted()) { visible = false; return [] }
    shown.nearEye = nearEye
    nearEye.close = backNow < NEAR
    nearEye.off = backNow
    visible = true
    const now = playClock.now() / 1000, d = turned(frame, [0, -(com[1] + LEG), 0])
    // In the air its limbs are the air's: hung from a canopy, or out to a fall of more than a jump's.
    // (Only one who does not fly, and whom no rule has given a move: theirs are theirs.)
    const air: Under | null = canopy ? { n: -2, move: HUNG, since: airborne } : off && sinking > 60 && can.fly === 0 && !jet.on && (!doing || doing.move === REST) ? { n: -3, move: FALLING, since: airborne } : null
    const ruleActive = !!doing && doing.move !== REST
    let moveOut: Doing | undefined = air ? part(air, now) : doing ? part(doing, now) : undefined
    let wasOut: Doing | undefined = air ? undefined : before && doing ? part(before, now) : undefined
    if (!air && !ruleActive && !phoneReading && lying < 0.2) {
      const arms = armed()
      if (arms?.move) {
        moveOut = arms.move
        wasOut = undefined
        weaponWas = arms.move
        weaponPutAwayAt = -1
      } else if (weaponWas) {
        if (weaponPutAwayAt < 0) weaponPutAwayAt = now
        const elapsed = now - weaponPutAwayAt
        if (elapsed < 0.2) {
          moveOut = { move: REST, t: elapsed }
          wasOut = weaponWas
        } else {
          weaponWas = undefined
          weaponPutAwayAt = -1
        }
      }
    }
    const struckAge = struckAt >= 0 ? now - struckAt : -1
    const struckOut = struckAge >= 0 && struckAge < STRUCK_DURATION ? { t: struckAge, way: [struckWay[0], struckWay[1], struckWay[2]] as const, force: struckForce, seq: struckSeq } : undefined
    const getUpAge = gettingUpAt >= 0 ? now - gettingUpAt : -1
    const gettingUpOut = getUpAge >= 0 && getUpAge < GETUP_DURATION && lying < 0.85 ? { t: getUpAge, duration: GETUP_DURATION } : undefined
    // (Hands on a wall hold nothing else.)
    const weaponAnimOut = !air && !ruleActive && !phoneReading && !posed && lying < 0.2 ? armed()?.anim : undefined
    const looksNow = o.pose.yaw - Math.PI / 2
    const drawnHeading = Number.isNaN(pivotTarget) ? heading : pivotTarget
    let glanceOut = 0, lookPitchOut = 0
    if (!air && !ruleActive && !phoneReading && !posed && lying < 0.2 && !armed()?.ads && !canopy && !jet.on && !tumble && !carEntryPose && !emoting && view !== 'head' && !scoped && !tilted() && Number.isNaN(pivotTarget)) {
      let relYaw = looksNow - drawnHeading
      relYaw -= Math.round(relYaw / (Math.PI * 2)) * Math.PI * 2
      const u = Math.max(0, Math.min(1, (Math.abs(relYaw) - 1.25) / 1.1))
      const fade = 1 - u * u * (3 - 2 * u)
      glanceOut = Math.max(-0.85, Math.min(0.85, relYaw)) * fade
      lookPitchOut = Math.max(-0.45, Math.min(0.45, o.pose.pitch)) * fade
    }
    // The canopy is drawn by people.ts (`drawCanopy`): it fills from folded to whole over its first half second.
    // (Where the last frame put it, with the eye: an answer that came since is the next frame's.)
    Object.assign(shown, { at: shownFeet ?? [at[0] + d[0], at[1] + d[1], at[2] + d[2]], yaw: drawnHeading + Math.PI / 2, frame: tilted() ? frame : undefined, canopy: canopy ? Math.min(1, (playClock.now() - opened) / 500) : 0, jet: jet.on ? jet.cruising : undefined, stride, walking: air ? 0 : walking, running: runningAt(speed), pace: speed, down: lying, struck: struckOut, reading: phoneReading && !air ? 0.92 : 0, glance: glanceOut, lookPitch: lookPitchOut, time: seconds, look: dressed(), move: moveOut, was: wasOut, aloft: off && !posed, crouching, moveName: (ruleMove() ?? emoting)?.name, weaponAnim: weaponAnimOut, handWorks: armed()?.works, weaponMesh: carry || phoneReading || emoting || posed ? undefined : armed()?.model, climbing: posed ? { take: posed.take, t: posed.t, left: posed.left, right: posed.right } : undefined, gettingUp: gettingUpOut, carEntry: undefined, inCar: false, cabinHeight: undefined, cabinHalfW: undefined, cabinFloorOffset: undefined })
    shown.footMotion = off || posed || air || crouching || ruleActive || phoneReading || armed()?.strafe ? undefined : footMotion
    shown.moveInput = hasMoveInput
    // By jetpack it lies along its way, turned about its middle and not its feet. (A moment after it is put out too: it comes upright.)
    if (!tilted() && (Math.abs(jet.lean) > 0.01 || Math.abs(jet.bank) > 0.01)) {
      const q = jetLies(heading, jet.lean, jet.bank, jetFrame), mid = turned(q, [0, JET_MIDDLE, 0]), feetAt = shown.at
      shown.frame = q
      shown.at = [feetAt[0] - mid[0], feetAt[1] + JET_MIDDLE - mid[1], feetAt[2] - mid[2]]
    }
    onSeat(now)
    // (Drawn by something else since, or not at all, or put somewhere else. A boost with frames skipped may go as far, and then they are only solid at once.)
    if (!wasAsked || Math.hypot(shown.at[0] - nearAt[0], shown.at[1] - nearAt[1], shown.at[2] - nearAt[2]) > LEAPT) forgetNear()
    for (let a = 0; a < 3; a++) nearAt[a] = shown.at[a]
    shown.sheltered = shelteredAt(shown.at)
    shown.barge = bargeNow()
    return [shown]
  })
  // What it has on: a rule's look and the thing picked up by its hand. Rebuild when either changes.
  let worn: { of: Limbs['look']; carry: Extra[] | undefined; look: Limbs['look'] } | null = null
  const dressed = () => {
    const heldCarry = carry
    if (worn && worn.of === limbs.look && worn.carry === heldCarry) return worn.look
    worn = { of: limbs.look, carry: heldCarry, look: heldCarry ? { ...(limbs.look ?? {}), carry: heldCarry } : limbs.look }
    return worn.look
  }
  const heldPush = o.own ? heldPushes() : null
  /** Pushes the body (cells a second): the core's, or the page's own while it walks it. */
  const shove = (speed: readonly [number, number, number]) => {
    // (One that comes after the body was put back is both's: the core has it after `place`, and it is put no second time for it.)
    for (const to of carried ? put ? [carried, sent] : [carried] : [sent]) {
      for (let a = 0; a < 3; a++) to.vel[a] += speed[a]
      const horiz = Math.hypot(speed[0], speed[2])
      if (horiz >= REELS || (speed[1] < 0 && Math.hypot(...speed) >= REELS)) to.reel = REELING
    }
    if (carried && speed[1] > 0) carried.grounded = false
    if (!carried || put) o.send({ kick: { id, speed: [speed[0], speed[1], speed[2]] } })
    o.wake()
    awake = true
  }
  /** The highest thing that stands under the body at `p`, between its box and `down` cells under its feet (its top), or null. */
  const floorUnder = (p: readonly number[], down: number): number | null => {
    const box = p[1] - com[1]
    for (let c = Math.ceil(box) - 1; c + 1 >= box - LEG - down; c--) for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) if (stands(p[0] + i - 1.5, c, p[2] + j - 1.5)) return c + 1
    return null
  }
  /** The same of a car's top. */
  const deckUnder = (p: readonly number[], down: number): number | null => {
    const feet = p[1] - com[1] - LEG, on = decks.some ? decks.under(p[0], feet, p[2], LEG, down) : null
    return on && on.at[1] + topOf(on, p[0], p[2])
  }
  /** Whether there is land under `p` at all: none is known where no tile has come yet. One column of it, for a fall may be from a tower. */
  const landUnder = (p: readonly number[]): boolean => {
    const top = Math.floor(p[1] - com[1])
    for (let c = top; c > top - DEEPEST; c--) if (stands(p[0], c, p[2])) return true
    return false
  }
  /** What a run meets, to go round it: what is no cell of the world, and cells that no leg steps over. */
  const stepRound = createStepRound((x, z, dx, dz, up) => {
    const foot = at![1] - com[1] - LEG + up
    // (A car is climbed over or got into: they are led round it only once it has stopped them. One that lives, struck or shot at or
    // left standing, stops them in the core and puts nobody aside here: it is known by its outline.)
    if (decks.some && decks.stops(x, foot, z, dx, dz)) return NaN
    // (Only what is before them: a thing beside them they run along.)
    const push = footPushOut?.(x, foot, z, 3.5, pushed)
    if (push && push[0] * dx + push[2] * dz < -0.3) return decks.at(x + dx * 3, foot + 3, z + dz * 3) ? NaN : Infinity
    for (let across = -SIDE; across <= SIDE; across++) for (const high of ROUND_HIGH) if (stands(x - dz * across, foot + high, z + dx * across)) return Infinity
    for (let step = STRIDE; step >= -STRIDE; step--) if (stands(x, foot + step - 0.5, z)) return up + step
    return -Infinity
  })
  /** Walks the body on by `dt` of its own time with no word from the core: to the speed it is asked for, stopped by what stands, by cars and people, up and down kerbs, and falling. */
  const walkOn = (dt: number, way: NonNullable<Ask['walk']>) => {
    if (!at || !carried || dt <= 0) return
    const { vel } = carried, pull = 98 * can.fall
    if (carried.grounded) {
      // (Forward and aside at once is no faster than either, as the core has it.)
      const c = Math.cos(way.heading), s = Math.sin(way.heading), top = can.pace / Math.max(1, Math.hypot(way.go, way.side))
      const dx = (c * way.go - s * way.side) * top + rode[0] - vel[0], dz = (s * way.go + c * way.side) * top + rode[2] - vel[2]
      const k = carried.reel > 0 ? 0 : Math.min(1, FOOTING * dt / (Math.hypot(dx, dz) || 1))
      vel[0] += dx * k; vel[2] += dz * k
      if (way.jump) { vel[1] = jumpSpeedOf(able()); carried.grounded = false }
    }
    carried.reel = Math.max(0, carried.reel - dt)
    for (const a of [0, 2] as const) {
      const by = vel[a] * dt, went = until(at, a, by)
      at[a] += went
      if (Math.abs(went - by) > 1e-6) vel[a] = 0
    }
    const push = footPushOut?.(at[0], at[1] - com[1] - LEG, at[2], 3.5, pushed)
    // (No further than it could have walked in: it is let out of a car, not thrown from it.)
    if (push) for (const a of [0, 2] as const) at[a] += until(at, a, Math.max(-can.pace * dt, Math.min(can.pace * dt, push[a])))
    const foot = () => at![1] - com[1] - LEG
    // (A step down of less than a kerb's is walked down. With nothing known under it, it is not let fall out of the world.)
    const down = carried.grounded ? 3 : Math.max(0, -vel[1] * dt), land = floorUnder(at, down), top = deckUnder(at, down)
    const floor = land === null || top === null ? land ?? top : Math.max(land, top)
    if (floor !== null && vel[1] <= 0 && (carried.grounded || foot() - floor <= -vel[1] * dt)) {
      carried.grounded = true; vel[1] = 0
      const by = floor - foot()
      at[1] += by > 0 ? until(at, 1, Math.min(by, 30 * dt)) : Math.max(by, -60 * dt)
    } else if (vel[1] > 0 || landUnder(at)) {
      carried.grounded = false
      vel[1] -= pull * dt
      const by = vel[1] * dt, went = until(at, 1, by)
      at[1] += went
      if (Math.abs(went - by) > 1e-6) vel[1] = 0
    } else vel[1] = 0
    off = !carried.grounded
  }
  const flungNow = (f: NonNullable<typeof flung>): [number, number, number] => [f.vel[0], f.vel[1] - 98 * can.fall * f.ago, f.vel[2]]
  /** A step of `took` seconds has answered for what was in it. */
  const answered = (took: number) => {
    const { vel, reel } = inStep, jumps = inStep.jump && !off
    if (flung) flung.ago += took
    if (jumps || vel[0] || vel[1] || vel[2]) {
      const was = flung ? flungNow(flung) : going
      flung = { vel: [was[0] + vel[0], (jumps ? Math.max(0, was[1]) + jumpSpeedOf(able()) : off ? was[1] : 0) + vel[1], was[2] + vel[2]], reel, ago: took }
    } else if (flung && flung.ago > REELING) flung = null
    inStep = unsaid()
  }
  /** Whether what moves the body now is only the core's to work out: it waits for it. */
  const waits = () => flying() || canopy || jet.on || swim.wet || tilted()
  /** Takes the body over from the core, from where it is drawn and as fast as it was seen to go. */
  const takeOver = () => {
    if (!at) return
    if (drew) for (let a = 0; a < 3; a++) at[a] = drawnAt ? drawnAt[a] : drew[a]
    carried = { vel: [going[0], off ? going[1] : 0, going[2]], grounded: !off, reel: Math.max(sent.reel, inStep.reel) }
    if (flung) {
      const now = flungNow(flung)
      for (const a of [0, 2] as const) if (!sure[a]) carried.vel[a] = now[a]
      const up = sure[1] ? going[1] : now[1]
      if (up > 0 || off) carried.vel[1] = up
      carried.reel = Math.max(carried.reel, flung.reel - flung.ago)
      flung = null
    }
    for (let a = 0; a < 3; a++) carried.vel[a] += sent.vel[a] + inStep.vel[a]
    if (carried.grounded && (sent.jump || inStep.jump)) carried.vel[1] = Math.max(0, carried.vel[1]) + jumpSpeedOf(able())
    if (carried.vel[1] > 0) carried.grounded = false
    sent = unsaid(); inStep = unsaid()
    drew = null; drawnAt = null; put = null
  }
  /** Puts the core's body where the page has walked it, as fast as it goes. */
  const handBack = () => {
    if (!at || !carried) return
    const c = Math.cos(heading / 2), s = Math.sin(heading / 2), { vel } = carried
    put = [at[0], at[1], at[2]]
    // (`place` wipes what it was sent, and the speed told after it has all of that in it.)
    sent = unsaid(); inStep = unsaid()
    o.send({ place: { id, at: put, rot: [0, -s, 0, c] } })
    // (One still reeling is told in one push, and reels on.)
    const parts = carried.reel > 0 ? 1 : Math.ceil(Math.hypot(...vel) / (REELS - 1))
    for (let i = 0; i < parts; i++) o.send({ kick: { id, speed: [vel[0] / parts, vel[1] / parts, vel[2] / parts] } })
    o.wake()
  }
  /** The core has answered a step while the page walks the body. True while the body is still the page's. */
  const stillCarried = (): boolean => {
    if (!carried || !at) return false
    // (On a wall it is where its hands are, whatever the core makes of a body with nothing under it.)
    if (posed) { sent = unsaid(); inStep = unsaid(); o.send({ place: { id, at: [at[0], at[1], at[2]], rot: [0, -Math.sin(heading / 2), 0, Math.cos(heading / 2)] } }); return true }
    // (A step asked before it was put there says where it was; one that was late again, where it was a while ago.)
    // (One who waits has not moved since: a late answer is as good.)
    if (!put || (!waits() && ownTime - outSince > AHEAD_MOST)) { handBack(); return true }
    // (What it was sent since the step was asked is still to come.)
    const { vel, reel } = carried
    for (let a = 0; a < 3; a++) vel[a] -= sent.vel[a]
    if (sent.jump) { vel[1] = 0; off = false }
    flung = vel[1] > 0 || reel > 0 ? { vel: [vel[0], vel[1], vel[2]], reel, ago: 0 } : null
    // The core's again: drawn on from here, so that nothing is seen of it.
    drew = [at[0], at[1], at[2]]; drawnAt = [at[0], at[1], at[2]]
    for (let a = 0; a < 3; a++) { since1[a] = put[a]; going[a] = raw[a] = rawWas[a] = vel[a] }
    sure.fill(true); saidGoing.fill(NaN); took1 = 0
    carried = null; put = null
    return false
  }
  const drawn = (pos: readonly [number, number, number], took: number, horizon: number) => {
    if (carried || placed) return
    most = Math.min(AHEAD_MOST, horizon)
    if (!drew) {
      drawnAt = null; settling.fill(0); sure.fill(false)
      took1 = 0; going.fill(0); raw.fill(0); rawWas.fill(0); saidGoing.fill(NaN)
      for (let a = 0; a < 3; a++) since1[a] = pos[a]
    } else if ((took1 += took) >= SPEED_OVER) {
      // (In slow motion a step is too short to tell a speed by: some of them together are not.)
      // Its speed now is not its mean over the step while it sets off or stops: along its front the core's word is the nearer.
      // Its mean is borne out when it lies between what the core said before and says now and what it was asked to do: turned round in a
      // long step it changes by 45 and more. (What it was asked counts for one who was going: held fast, they ask to go and are only freed by
      // a push.) On both axes or on neither, as thrown or put elsewhere it may well be right on one.
      for (const a of [0, 2] as const) { saidWas[a] = saidGoing[a]; saidGoing[a] = saidSpeed === null ? NaN : saidSpeed * saidFront[a] }
      const between = (speed: number, a: 0 | 2, to: number) => speed >= Math.min(saidWas[a], saidGoing[a], to) - LURCH && speed <= Math.max(saidWas[a], saidGoing[a], to) + LURCH
      const meanX = (pos[0] - since1[0]) / took1, meanZ = (pos[2] - since1[2]) / took1
      const told = between(meanX, 0, saidGoing[0]) && between(meanZ, 2, saidGoing[2]), said = told || (Math.max(Math.hypot(raw[0], raw[2]), Math.hypot(rawWas[0], rawWas[2])) > LURCH && between(meanX, 0, asksFor[0]) && between(meanZ, 2, asksFor[2]))
      // (The core's word is gone by only where it bears the way out by itself.)
      const more = told && saidSpeed !== null ? saidSpeed - meanX * saidFront[0] - meanZ * saidFront[2] : 0
      for (let a = 0; a < 3; a++) {
        const speed = (pos[a] - since1[a]) / took1
        const lurch = jet.on ? JET_LURCH : LURCH
        const held = Math.max(Math.abs(speed - raw[a]), Math.abs(speed - rawWas[a])) <= lurch
        sure[a] = held || (said && a !== 1) || Math.abs(speed - going[a]) <= lurch
        going[a] = sure[a] ? speed + (a === 1 ? 0 : more * saidFront[a]) : 0
        rawWas[a] = raw[a]; raw[a] = speed; since1[a] = pos[a]
      }
      took1 = 0
    }
    drew = [pos[0], pos[1], pos[2]]
    const since = Math.min(most, Math.max(0, ownTime - drewTime))
    // (All of it or none: let go on one axis alone it would be drawn to the side of its way.)
    const fades = drawnAt && sure[0] && sure[2] && most > 0
    for (const a of [0, 2] as const) settling[a] = fades ? drawnAt![a] - pos[a] - going[a] * since : 0
    if (Math.hypot(settling[0], settling[2]) > SETTLE_MOST) settling[0] = settling[2] = 0
  }
  /** Keeps how fast `way` asks it to go along the ground; in the air it is not its feet that take it there, and nothing is known (NaN). */
  const askedFor = (way: NonNullable<Ask['walk']>) => {
    const c = Math.cos(way.heading), s = Math.sin(way.heading), top = flying() || canopy || jet.on ? NaN : can.pace
    asksFor[0] = (c * way.go - s * way.side) * top; asksFor[2] = (s * way.go + c * way.side) * top
  }
  /** How much of `by` along axis `a` the body can go from `from` before its side meets what stands. */
  const until = (from: readonly number[], a: 0 | 1 | 2, by: number): number => {
    if (!by) return 0
    const way = Math.sign(by), up = a === 1
    // Its feet going down, its head going up; its side from over a kerb's height, which it steps up.
    const edge = from[a] + (up ? (way < 0 ? -(com[1] + LEG) : BODY[1] - com[1]) : way * SIDE)
    const low = from[1] - com[1]
    for (let c = Math.floor(edge); ; c += way) {
      const face = way > 0 ? c : c + 1
      if ((face - edge) * way >= Math.abs(by)) return by
      // (Every cell of the side, up to the eye's: what is one cell thick is as hard as a wall.)
      for (let i = 0; i < 4; i++) for (let j = 0; j <= (up ? 3 : BODY[1]); j++) {
        const side = i - 1.5, deep = j - 1.5, high = Math.min(j, BODY[1] - 0.5)
        const hit = up ? stands(from[0] + side, c, from[2] + deep) : a === 0 ? stands(c, low + high, from[2] + side) : stands(from[0] + side, low + high, c)
        if (hit) return way * Math.max(0, (face - edge) * way)
      }
    }
  }
  /** How high the road lies under the whole of a body at (x, z) whose feet are at `foot`, or NaN where that is no surveyed road: bare cells, a kerb, a stair. */
  const roadUnder = (x: number, foot: number, z: number): number => {
    if (!o.roadTop) return NaN
    let mean = 0, alongX = 0, alongZ = 0, bare = true
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
      const px = x + i - 1.5, pz = z + j - 1.5
      let top = Math.floor(foot) + 5
      if (stands(px, top - 1, pz)) return NaN
      for (const low = top - 10; !stands(px, top - 1, pz);) if (--top < low) return NaN
      const high = tops[i * 4 + j] = o.roadTop(px, pz, top) - foot
      if (high + foot !== top) bare = false
      mean += high / 16; alongX += (i - 1.5) * high / 20; alongZ += (j - 1.5) * high / 20
    }
    if (bare) return NaN
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) if (Math.abs(tops[i * 4 + j]! - mean - (i - 1.5) * alongX - (j - 1.5) * alongZ) > ONE_ROAD) return NaN
    return mean + foot
  }
  /**
   * How far up or down the road takes a body that runs on it, `seconds` on from where the core last said it is, or NaN where it
   * does not. It lies up to a cell lower than the tops of its cells, which stop a body going down only now and then, and a
   * late answer leaves more of it to go than `RISE_ON` (#3167). `pushed`: it ran on the road and something has put it back from
   * where it was to be, so the road there is its height, whatever its speed says.
   */
  const alongRoad = (seconds: number, pushed = false): number => {
    if (!drew || off || !going[1] || seconds <= 0) return NaN
    const foot = drew[1] - com[1] - LEG
    if (roadOf !== drew) { roadOf = drew; roadWas = roadUnder(drew[0], foot, drew[2]) }
    // (On a car, or held up by anything else, it is not the road that it stands on.)
    if (!(Math.abs(roadWas - foot) < 1)) return NaN
    const by = roadUnder(drew[0] + onBy[0], foot, drew[2] + onBy[2]) - roadWas
    if (pushed) return by
    // (A road that is all but level is at the tops of its cells.)
    return by * going[1] > 0 && Math.abs(by / seconds) > LEVEL && Math.abs(by / seconds - going[1]) < WITH_ROAD ? by : NaN
  }
  /** How far on from where the core last said the body is to be drawn this frame: never into what stands, nor into a car or a person. */
  const drawOn = (dt: number): readonly [number, number, number] => {
    onBy.fill(0)
    if (!at) return onBy
    // (On a wall its sides are not the world's: it is drawn where it is said to be, as it is when nothing is said of the picture.)
    if (!drew || tilted()) { drawnAt = null; return onBy }
    const seconds = Math.min(most, Math.max(0, ownTime - drewTime))
    for (const a of [0, 2] as const) settling[a] *= Math.exp(-dt * SETTLE)
    for (const a of [0, 2] as const) onBy[a] = until([drew[0] + onBy[0], drew[1], drew[2] + onBy[2]], a, going[a] * seconds + settling[a])
    let rise = going[1] * seconds + settling[1]
    if (!off) rise = Math.max(-RISE_ON, Math.min(RISE_ON, rise))
    /** How far up or down, from straight over or under where it is by now: by the road, or by the cells. */
    const upTo = (road: number): number => road < 0 ? road : until([drew![0] + onBy[0], drew![1], drew![2] + onBy[2]], 1, Number.isNaN(road) ? rise : road)
    onBy[1] = upTo(alongRoad(seconds))
    if (footPushOut && !flying() && (onBy[0] || onBy[2])) {
      const out = footPushOut(drew[0] + onBy[0], drew[1] + onBy[1] - com[1] - LEG, drew[2] + onBy[2], 3.5, pushed), long = out ? Math.hypot(out[0], out[2]) : 0
      if (out && long > 1e-4) {
        const x = out[0] / long, z = out[2] / long, back = Math.min(long, Math.max(0, -(onBy[0] * x + onBy[2] * z)))
        onBy[0] += x * back; onBy[2] += z * back
        if (back) onBy[1] = upTo(alongRoad(seconds, true))
      }
    }
    drawnAt = [drew[0] + onBy[0], drew[1] + onBy[1], drew[2] + onBy[2]]
    for (let a = 0; a < 3; a++) onBy[a] += drew[a] - at[a]
    return onBy
  }
  const feet = () => { if (!at) return null; const d = turned(frame, [0, -(com[1] + LEG), 0]); return { at: [at[0] + d[0], at[1] + d[1], at[2] + d[2]] as [number, number, number], yaw: (Number.isNaN(pivotTarget) ? heading : pivotTarget) + Math.PI / 2, speed, frame: tilted() ? frame : undefined } }
  /** Looks for the cars round it, where they will be in this frame, and says which of them it stands on. */
  const standsOn = (dt: number): Deck | null => {
    const f = shownFeet ?? feet()?.at
    if (!f || !id) { decks.look(null, eyeAt, 0, 0); rode.fill(0); return null }
    decks.look(decksNear, f, DECKS, dt)
    const x = f[0] + rode[0] * dt, y = f[1] + rode[1] * dt, z = f[2] + rode[2] * dt, wasX = rode[0], wasZ = rode[2]
    const move = posed ? climbs?.rides : null
    const on = !decks.some ? null : move ? decks.again(move.of) : off || posed || canopy || flying() || tilted() ? null : decks.under(x, y, z, 3, 3.5)
    if (on) speedOf(on, x, z, rode); else rode.fill(0)
    carryOn(carriedBy, f, rode, on?.turning ?? 0, dt)
    shown.carried = carriedBy; shown.footGround = on && !posed ? topUnder : undefined
    legs[0] += wasX - rode[0]; legs[1] += wasZ - rode[2]
    return on
  }
  /** Lets go of whatever it climbs: struck, put down, or something else has the body. It falls from there. */
  /** What was on its way to the core and what it was drawn between are for a body that walks. */
  const sayNothing = () => { endLaunch(); emote(null); drew = null; drawnAt = null; flung = null; sent = unsaid(); inStep = unsaid(); settling.fill(0) }
  /** A move has the body: it is where that says. */
  const taken = (by: Posed) => {
    if (!posed) sayNothing()
    endPivot()
    for (let a = 0; a < 3; a++) at![a] = by.feet[a] + (a === 1 ? com[1] + LEG : 0)
    carried = { vel: [...by.speed], grounded: false, reel: 0 }
    put = null; posed = by; off = false; fallSpeed = 0; airSeconds = 0; sinking = 0; heading = by.yaw - Math.PI / 2
  }
  const letGo = () => { if (posed) { endPivot(); climbs?.drop(); carried = { vel: [posed.speed[0], Math.min(0, posed.speed[1]), posed.speed[2]], grounded: false, reel: 0 }; put = null; posed = null; off = true } }
  /** How fast it can go with what it carries (cells a second): raised, no faster than that lets it; carried low, that much of a full run less. */
  /** Whether its speed comes and goes as legs bring it: behind the eye. In the head, or aiming, it goes at once as it is told. */
  const legged = () => !(view === 'head' || scoped || tilted() || (armed()?.strafe && !phoneReading))
  const paceArmed = (): number => (weaponSpeed === null || swim.wet ? can.pace : Math.min(can.pace, weapon?.strafe || scoped ? weaponSpeed : can.pace * weaponSpeed / UNARMED))
  /** What the player asks of the hands and feet, for traverse.ts. */
  const asksOf = (wish: Asks['wish'], jumps: boolean, isPressed: boolean): Asks => ({
    feet: posed ? posed.feet : shownFeet ?? feet()!.at, speed: posed ? posed.speed : carried ? carried.vel : feltAt, yaw: (Number.isNaN(pivotTarget) ? heading : pivotTarget) + Math.PI / 2, wish,
    jump: jumps, pressed: isPressed, crouch: crouching || actions.held(o.input, 'crouch') || o.input.held('ControlLeft'), off: off || launch !== null, top: paceArmed(), ownLine, ...(swim.wet ? { water: SEA } : {}),
  })
  /** Where a body asked for, and not heard of yet, will have its head (cells). */
  const headAsked: [number, number, number] = [0, 0, 0]
  const lowAsked = (): [number, number, number] => [Math.round(headAsked[0]) - 2, Math.round(headAsked[1] - EYES + LEG), Math.round(headAsked[2]) - 1]
  // How far the eye still is from its own place behind the body, coming in from the car (cells); `comingFrom` until the first frame.
  const cameBy: [number, number, number] = [0, 0, 0]
  let comingFrom: readonly [number, number, number] | null = null
  // Out of a car and off at once in the first person, the eye is still behind the body: it comes into the head the same way.
  let intoHead = false
  /** Brings the placed eye in from where the car's was, in a third of a second and never through a wall: the step was 3.4 m, and 5.4 m at speed (#1924). */
  const comeIn = (head: readonly number[], dt: number) => {
    const eye = [o.pose.x * M, o.pose.y * M, o.pose.z * M]
    if (comingFrom) { for (let a = 0; a < 3; a++) cameBy[a] = comingFrom[a] - eye[a]; comingFrom = null; if (Math.hypot(...cameBy) > 80) cameBy.fill(0) }
    if (!cameBy[0] && !cameBy[1] && !cameBy[2]) return
    const left = Math.exp(-dt * 10)
    for (let a = 0; a < 3; a++) cameBy[a] *= left
    if (Math.hypot(...cameBy) < 0.05) { cameBy.fill(0); return }
    const off = eye.map((v, a) => v + cameBy[a] - head[a]), long = Math.hypot(...off)
    let free = clearWay(stands, head, off)
    // (The way there is looked along in steps, which can go by a corner the eye would be in.)
    while (free > 0 && !eyeClear(stands, head[0] + off[0] * free, head[1] + off[1] * free, head[2] + off[2] * free)) free = Math.max(0, free - 0.25 / Math.max(0.25, long))
    // (What a wall takes off it stays off: kept, it sprang back out as the wall went by.)
    if (free < 1) for (let a = 0; a < 3; a++) cameBy[a] = head[a] + off[a] * free - eye[a]
    o.pose.x = (eye[0] + cameBy[0]) / M; o.pose.y = (eye[1] + cameBy[1]) / M; o.pose.z = (eye[2] + cameBy[2]) / M
    backNow = long * free
  }
  /** The speed the core last moved the body at (cells a second), for the jetpack to start from and be told of. */
  const feltAt: [number, number, number] = [0, 0, 0]
  /** Puts the jetpack out and tells the core its motor is legs again. */
  const putOut = (say: JetEvent = 'cut') => {
    if (!jet.on) return
    const speed = jet.speed
    jet.cut()
    // (A fall is from here: how fast it dived before is none of the landing's.)
    fallSpeed = 0; airSeconds = 0
    if (id) tellCan()
    onJet?.(say, speed)
  }
  const ignite = (): boolean => {
    if (!on || !id || !at || tumble || carEntryPose || tilted() || playClock.now() < downUntil || lying > 0.35) return false
    // (From the ground it lifts from the walk it was in; its fall is what it was falling at.)
    if (!jet.ignite([feltAt[0], off ? feltAt[1] : 0, feltAt[2]])) return false
    canopy = false; crouching = false; jump = false; endPivot(true)
    interrupt()
    emote(null)
    tellCan()
    o.wake()
    onJet?.('lit', 0)
    return true
  }
  /** How far under the feet, or where they will be in a moment, something stands (cells), looked for JET_LOOKS down. */
  const jetClearance = (f: readonly number[]): number | null => {
    if (!o.kind) return null
    let least: number | null = null
    for (const t of [0, JET_AHEAD]) {
      const x = f[0] + jet.velocity[0] * t, y = f[1] + Math.min(0, jet.velocity[1] * t), z = f[2] + jet.velocity[2] * t
      // (Where it will be may be in a hill already: looked for from a little over it.)
      for (let c = Math.floor(y + (t ? JET_LOOKS / 2 : 0)); c > y - JET_LOOKS; c--) if (o.kind(Math.floor(x), c, Math.floor(z))) { least = Math.min(least ?? Infinity, y - c - 1); break }
    }
    // The sea is no cells, and is skimmed like a road.
    if (f[1] < JET_LOOKS) least = Math.min(least ?? Infinity, f[1])
    return least
  }
  let keepsHeld = false
  const walk = (to: boolean, streamingGround = false, from?: { readonly x: number; readonly y: number; readonly z: number }, keepHeld = false) => {
    if (to === on) return
    request = null
    endLaunch()
    emote(null)
    swim.leave('seat')
    on = to
    putOut()
    cameBy.fill(0)
    behindHead.cut()
    comingFrom = to && from ? [from.x * M, from.y * M, from.z * M] : null
    footMotion.measured = footMotion.requested = pendingFootTime = 0
    keepsHeld = keepHeld
    leave?.()
    leave = null
    if (!on) {
      forgetNear()
      if (id) o.send({ vanish: id })
      // Up from where the body stood, the eye where the head was.
      if (at) { o.pose.x = at[0] / M; o.pose.z = at[2] / M; o.pose.y = (at[1] - com[1] - LEG + EYES) / M }
      id = 0; at = null; drew = null; carried = null; put = null; stepOut = false; flung = null; sent = unsaid(); inStep = unsaid(); shownFeet = null; asked = false; askedAt = 0; askRetries = 0; waiting = false; owed = 0; sentHeading = null; scoped = false; aloft = false; off = false; canopy = false; visible = false; carEntryPose = null; tumble = null; crouching = false; crouchBlend = 0; moveSpeed = 0; hasPrevFoot = false; estFootVx = 0; estFootVz = 0; wasDown = false; gettingUpAt = -1; climbs?.drop(); posed = null; pressed = -Infinity; wind = 0; course = NaN; lean = 0; endPivot(); spotCooldown = 0; camOrbitAge = Infinity; lastPoseYaw = NaN; eyeAt[0] = NaN; overCars = climbOut = 0; rushes = 0; rushGoes = 0; dip = 0; dips = 0; o.pose.lens = undefined; struckAt = -1; struckForce = 0; struckSeq = 0; hasMoveInput = false; frame = [0, 0, 0, 1]; tilt = [0, 0, 0, 1]; o.pose.tilt = undefined
      return
    }
    // The body is made where the eye is, the eye in its head: from the air it falls to whatever is under it.
    headAsked[0] = o.pose.x * M; headAsked[1] = o.pose.y * M; headAsked[2] = o.pose.z * M
    const low = lowAsked()
    heading = o.pose.yaw - Math.PI / 2
    sinking = 0; fallSpeed = 0; airSeconds = 0; feetKnown = false
    eyeY = o.pose.y * M
    asked = true
    askedAt = performance.now()
    // The mover holds a figure request during a terrain jump for up to 3 s. Let it finish before asking again.
    spawnRetryMs = streamingGround ? 4000 : 2500
    askRetries = 0
    aloft = false
    o.send({ figure: { low, size: BODY, motor: numbers(motorOf(can, false)) } })
    o.wake()
    // On foot the page's own keys still do what they did (tools, the wand); Space jumps and V changes where the eye rides.
    // (In the air Space opens a canopy, where there is room for one.)
    leave = o.input.push({
      name: 'afoot',
      get keepHeld() { return keepsHeld },
      key: (code) => {
        if (jet.on && actions.matches('jump', code)) return true
        // (What it is for is known in the frame: over something, up it, off the ground, or a canopy.)
        if (actions.matches('jump', code)) { if (off || !launch) pressed = ownTime; return true }
        if (actions.matches('cameraView', code)) { view = view === 'behind' ? 'head' : 'behind'; return true }
        return false
      },
    })
  }
  return {
    get on() { return on },
    get id() { return id },
    walk,
    get view() { return view },
    set view(v) { view = v },
    get scoped() { return scoped },
    set scoped(v) { scoped = Boolean(v) && !swim.wet },
    get feet() { return on ? feet() : null },
    get moveSpeed() { return on ? moveSpeed : 0 },
    get crouching() { return on && crouching },
    get weaponSpeed() { return weaponSpeed },
    set weaponSpeed(v) { weaponSpeed = typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null },
    get aloft() { return on && off },
    get thrown() { return jumped + struckSeq },
    jet,
    ignite,
    cut() { putOut() },
    get lift() { return lift },
    set lift(by) { lift = by; if (by !== 'jet') putOut() },
    fly() {
      // (Knocked out, nobody gets up by it, nor leaves their body lying.)
      if (out && on) return false
      // (With no body there is always a way down.)
      if (!on) { walk(true); return true }
      if (jet.on) { putOut(); return true }
      if (lift === 'jet') return ignite()
      if (lift === 'free') { walk(false); return true }
      return false
    },
    get onJet() { return onJet },
    set onJet(fn) { onJet = fn },
    swim,
    get onDrown() { return onDrown },
    set onDrown(fn) { onDrown = fn },
    get canopy() { return canopy },
    get canOpenCanopy() { return canOpen() },
    get doings() {
      const now = playClock.now() / 1000, body = on && !tumble && !carEntryPose
      return {
        crouching: body && crouching, aloft: body && off, falling: body && off && !canopy && !jet.on && sinking > 60 && can.fly === 0, canopy: body && canopy,
        out, down: on && (lying > 0.5 || (!!tumble && 'limbs' in tumble)), rising: (on && !!tumble && 'on' in tumble) || body && gettingUpAt >= 0 && now - gettingUpAt < GETUP_DURATION, vaulting: body && posed !== null, ...(body && posed ? { climbing: posed } : {}), phone: body && phoneReading,
      }
    },
    set canopy(to) { if (to) open(); else canopy = false },
    get carry() { return carry },
    set carry(c) { carry = c; if (c) emote(null) },
    get weapon() { return armed() },
    set weapon(w) { weapon = w },
    get visible() { return isDrawn() },
    get packed() { return shown.packed === true },
    set packed(v) { shown.packed = v },
    get chest() { return carries() && shown.chest && shown.chest[3] ** 2 + shown.chest[4] ** 2 + shown.chest[5] ** 2 > 0.5 ? shown.chest : null },
    // (Solid, and the gun not back yet: a shot is from the hand all the same, and not from the eye. Once it is fired the gun is there in the next frame, near-eye.ts.)
    get handR() { return (carries() || isDrawn() && (shown.nearEye?.fade ?? 1) > 0.9999) && shown.handR && (shown.handR[0] !== 0 || shown.handR[1] !== 0 || shown.handR[2] !== 0) ? shown.handR : null },
    get limbs() { return limbs },
    get emoting() { return emoting && { n: emoting.n, name: emoting.name, ...(limbs.move && !ruleMove() ? { over: limbs.move.n } : {}) } },
    emote,
    sit(place, yaw) {
      if (!emote('sit') || !emoting) return false
      seat = { place, yaw, n: emoting.n, on: 0, seen: playClock.now() / 1000 }
      return true
    },
    get canEmote() { return free() },
    set limbs(l) {
      limbs = l
      if (l.move?.n !== begun?.n) begun = l.move ? { n: l.move.n, at: playClock.now() / 1000 } : null
      moved()
    },
    get figure() { return shown },
    get back() { return backNow },
    get standOff() { return standOff },
    // (Set, it is there at once: it is asked for where the eye is placed, not as a move of it.)
    set standOff(v) { standOff = stoodOff = Math.max(0, Math.min(1, v)); behindHead.cut() },
    get can() { return can },
    set can(c) { const next = { ...AS_IT_IS, ...c }; if (JSON.stringify(next) === JSON.stringify(can)) return; can = next; tellCan() },
    push(asked) {
      if (id) {
        // (Told by a shared world, it sends them no faster than anything there can, however often it is told: #2447.)
        const speed = heldPush ? heldPush(asked, playClock.now()) : asked
        const mag = Math.hypot(speed[0], speed[1], speed[2])
        // Only strong blows/knockbacks (`>= 24` cells/s) trigger the full hit-reel pose; gentle contact
        // bumps settle cleanly without throwing arms or chaining staggers (#1132).
        if (mag >= 24) {
          letGo()
          struckAt = playClock.now() / 1000
          struckForce = mag
          struckSeq++
          struckWay[0] = speed[0] / mag
          struckWay[1] = speed[1] / mag
          struckWay[2] = speed[2] / mag
        }
        shove(speed)
      }
    },
    down(seconds) {
      if (seconds > 0) {
        letGo()
        interrupt()
        downUntil = playClock.now() + seconds * 1000
        gettingUpAt = -1
      } else {
        downUntil = 0
        out = false
      }
    },
    get out() { return out },
    set out(to) { if (to) interrupt(); out = to },
    flinch(way) {
      const now = playClock.now() / 1000, long = Math.hypot(way[0], way[1], way[2])
      // (Held under fire they reel again, and are not shaken at every round.)
      if (!id || !(long > 0) || (struckAt >= 0 && now - struckAt < 0.4)) return
      struckAt = now; struckForce = 30; struckSeq++
      for (let i = 0; i < 3; i++) struckWay[i] = way[i] / long
    },
    get isDown() { return on && (tumble !== null || playClock.now() < downUntil || lying > 0.35) },
    get tumble() { return tumble },
    set tumble(p) {
      endPivot(true)
      if (p) { putOut(); letGo(); interrupt(); swim.leave('carried'); if (!tumble) emote(null); comingFrom = null; cameBy.fill(0); intoHead = false }
      else if (on && tumble) { comingFrom = [o.pose.x * M, o.pose.y * M, o.pose.z * M]; intoHead = view === 'head'; heading = tumble.yaw - Math.PI / 2; eyeY = NaN }
      tumble = p
    },
    get carEntryPose() { return carEntryPose },
    set carEntryPose(p) {
      // The eye was the sequence's while it ran: the glide from the car's own view is long over, and this one starts where
      // the sequence leaves it. (Kept for after, the old one threw the eye 4 m back to the driving view in one frame.)
      endPivot(true)
      if (p) { comingFrom = null; cameBy.fill(0); intoHead = false }
      else if (on && carEntryPose) { comingFrom = [o.pose.x * M, o.pose.y * M, o.pose.z * M]; intoHead = view === 'head'; eyeY = NaN }
      carEntryPose = p
      if (p) { putOut(); letGo(); interrupt(); swim.leave('seat'); emote(null) }
      // Leaving the Seat camera resets the view to the car's forward
      // direction. Carry the visible exterior heading into the walker.
      if (on && p && !p.frame) heading = p.yaw - Math.PI / 2
    },
    standAt(feet) {
      if (!id || !at) return
      endPivot(true)
      const to: [number, number, number] = [feet[0], feet[1] + com[1] + LEG, feet[2]]
      // (Its own legs hold it a little off the road: only a step away is worth putting it right.)
      if (Math.hypot(to[0] - at[0], to[2] - at[2]) < 0.3 && Math.abs(to[1] - at[1]) < 1.5) return
      // (Out of a launch it is there from now on, and still: of its way and speed before nothing is left, the page's own or the core's.)
      if (launch) {
        endLaunch()
        at = [...to]; placed = true
        carried = drew = flung = null
        sent = unsaid(); inStep = unsaid()
        going[0] = going[2] = 0; feltAt.fill(0)
      }
      o.send({ place: { id, at: to, rot: [0, -Math.sin(heading / 2), 0, Math.cos(heading / 2)] } })
      o.wake()
    },
    get barge() { return bargeNow() },
    get barging() { return barging },
    set barging(port) { barging = port; barge = undefined },
    get powered() { return powered },
    set powered(fn) { powered = fn },
    get wayRound() { return wayRound },
    set wayRound(fn) { wayRound = fn },
    get takes() { return takes },
    set takes(t) { takes = t },
    get voice() { return voice },
    set voice(v) { voice = v },
    get treads() { return treads },
    set treads(t) { treads = t },
    get climbing() { return posed?.take ?? null },
    get clock() { return clock },
    set clock(rate) { clock = rate },
    get phoneReading() { return phoneReading },
    set phoneReading(on) { phoneReading = on },
    get footPushOut() { return footPushOut },
    set footPushOut(fn) { footPushOut = fn ?? null },
    get decks() { return decksNear },
    set decks(fn) { decksNear = fn },
    edit(words) { if (o.own) o.send({ edit: words }) },
    heard(answer, told) {
      if (!o.own || answer.step || answer.failed) waiting = false
      // While the core says a body of its own is awake it is asked on: one in the air told nothing must still come down.
      awake = answer.bodies > 0
      const figId = answer.figure ?? (told.figures.length ? answer.spawned : undefined)
      // A body that could not be made (0) leaves the ask standing (#330), so it is asked again and then given up on.
      if (asked && figId) { id = figId; asked = false; askedAt = 0; askRetries = 0; const f = told.figures.find((f) => f.id === id); if (f) { com = f.com; at = null; drew = null; carried = null; put = null; stepOut = false; flung = null; sent = unsaid(); inStep = unsaid(); shownFeet = null } tellCan() }
      if (!id) return
      const took = !answer.step ? 0 : answer.steps !== undefined ? answer.steps / 120 : answer.steppedSeconds ?? 0, wasCarried = carried !== null
      if (answer.step) { stepOut = false; answered(took) }
      if (carried && (!answer.step || stillCarried())) return
      const previousX = at?.[0] ?? 0, previousY = at?.[1] ?? 0, previousZ = at?.[2] ?? 0
      const hadPosition = at !== null
      if (answer.step) { drewTime = askedTime; saidSpeed = null; for (const l of told.live) if (l.id === id) saidSpeed = l.speed }
      for (const m of told.moves) if (m.id === id && !placed) {
        if (answer.step) saidFront = turned(m.rot, [1, 0, 0])
        if (!at) at = [m.pos[0], m.pos[1], m.pos[2]]
        else { at[0] = m.pos[0]; at[1] = m.pos[1]; at[2] = m.pos[2] }
      }
      // A blast tells of everything again where it was. Told it is elsewhere and by no step, it was put there.
      if (drew && at && (answer.step ? !answer.drawMoves : at[0] !== previousX || at[1] !== previousY || at[2] !== previousZ)) drew = null
      if (o.own && answer.step && answer.drawMoves) for (const m of readInto(answer.drawMoves, drawTold ??= createToldScratch()).moves) if (m.id === id) drawn(m.pos, answer.simDt ?? 0, answer.poseHorizon ?? Infinity)
      // A render frame without a new position says nothing about the
      // player's speed. Use the time covered by the reply, including when
      // it contains several frames or no complete physics step at all.
      if (answer.step && hadPosition && at) {
        const dt = answer.steps !== undefined ? answer.steps / 120 : answer.steppedSeconds ?? 0
        if (dt > 0) {
          feltAt[0] = (at[0] - previousX) / dt; feltAt[1] = (at[1] - previousY) / dt; feltAt[2] = (at[2] - previousZ) / dt
          // (Put elsewhere, it went nowhere: only what a boost could do is a speed.)
          if (Math.hypot(...feltAt) > JET.boost * 1.5) feltAt.fill(0)
          else if (jet.on) {
            const speed = jet.speed, event = jet.felt(feltAt, dt)
            if (event && !jet.on) tellCan()
            if (event) onJet?.(event, speed)
          }
          // A long frame can hit the physics substep cap. Track the
          // seconds the motor actually completed per play second. Spread
          // the correction over several frames so a single late reply
          // and its catch-up do not double the next step.
          if (pendingFootTime > 0) {
            const shortfall = pendingFootTime * footMotion.timeScale - dt
            footMotion.timeScale = Math.max(0, Math.min(motorScale,
              footMotion.timeScale - shortfall / Math.max(0.4, pendingFootTime)))
            pendingFootTime = 0
          }
          const distance = Math.hypot(at[0] - previousX - rode[0] * dt, at[2] - previousZ - rode[2] * dt)
          footMotion.measured = distance < 20 ? groundSpeed(footMotion.measured, distance / dt, dt) : 0
        }
      }
      for (const l of told.live) if (l.id === id) {
        frame[0] = l.frame[0]; frame[1] = l.frame[1]; frame[2] = l.frame[2]; frame[3] = l.frame[3]
        const wasOff = off
        if (l.feet === 0 && !off) {
          airborne = playClock.now() / 1000
          fallSpeed = 0; airSeconds = 0
        }
        const dt = (answer.steps ?? 0) / 120
        if (o.onFoot && wasOff && dt > 0 && at && hadPosition) {
          airSeconds += dt
          // The last descent can arrive with contact, before the renderer sees it.
          const up = turned(frame, [0, 1, 0])
          const drop = (previousX - at[0]) * up[0] + (previousY - at[1]) * up[1] + (previousZ - at[2]) * up[2]
          if (Math.abs(drop) < 60) {
            const descent = drop / dt
            fallSpeed = canopy && (aloft || l.aloft) ? descent : Math.max(fallSpeed, descent)
          }
        }
        // Its feet on something, the canopy is done: the air had it and has let it go, or it never took the air at all.
        if (canopy && !l.aloft && (aloft || (l.feet > 0 && playClock.now() - opened > 300))) canopy = false
        aloft = l.aloft; off = l.feet === 0
        // The suspension ray can regain contact before the body settles. Keep light jumps audible.
        swim.felt(dt, feltAt[1], off && !aloft && !tumble && !carEntryPose)
        // (What the sea has taken of a fall is no landing's.)
        if (tumble || swim.wet) fallSpeed = airSeconds = 0
        if (feetKnown && wasOff && !off && can.fly === 0 && !jet.on && fallSpeed >= 12 && airSeconds >= 0.12 && o.onFoot) {
          const landing = feet(), felt = fallSpeed
          if (fallSpeed > 30) dips -= Math.min(120, fallSpeed) * 0.5
          // Down from a height it rolls on, or takes it on its hands.
          // (At once: drawn on its feet for a frame first, the roll began from that and went a third of a metre into the road.)
          const asks = landing && playClock.now() >= downUntil && asksOf(hasMoveInput ? [Math.cos(heading), Math.sin(heading)] : null, false, false)
          if (asks && climbs?.lands(asks, fallSpeed)) { const first = climbs.step(0, asks); if (first && !isEnd(first)) taken(first) }
          if (landing) o.onFoot({ kind: 'land', at: landing.at, speed: felt, ...(climbs?.doing === 'dropRoll' ? { rolls: true } : {}) })
        }
        feetKnown = true
      }
      // (On the floor it is over once it rises at less than half of what it left with, over the whole answer. A step from before the
      // jump says nothing of it, and where the page had walked the body to, nothing of how fast it rises.)
      if (launch && took > 0 && !sent.jump) {
        launch.moved += took
        if (!off && (launch.moved >= TAKEOFF_MOST || (!wasCarried && feltAt[1] < jumpSpeedOf(able()) / 2))) endLaunch()
      }
      if (motorNow() !== flyingMotor) { flyingMotor = motorNow(); o.send({ motor: { id, numbers: numbers(motorOf(able(), flying(), canopy, jet.on)) } }) }
    },
    drawn,
    asked(left) {
      askedTime = ownTime - left * motorScale
      stepOut = true; outSince = ownTime; outFrames = 0; placed = false
      inStep = sent; sent = unsaid()
    },
    requestGroundJump(height, onLaunch) { request = height !== null && height > 0 && height < Infinity ? { height, onLaunch } : null },
    frame(dt) {
      const requested = request
      request = null
      barge = undefined
      if (!on) return false
      const footY = feet()?.at[1]
      if (footY !== undefined) { if (!off || swim.wet) leftY = peakY = footY; else if (footY > peakY) peakY = footY }
      if ((view === 'head' && !intoHead) || scoped || tilted()) { comingFrom = null; cameBy.fill(0); intoHead = false }
      // The head turns as it always did.
      const [right, up] = o.input.turn()
      o.pose.yaw += right
      o.pose.pitch = Math.max(-1.5, Math.min(1.5, o.pose.pitch + up))
      let poseDelta = Number.isNaN(lastPoseYaw) ? 0 : o.pose.yaw - lastPoseYaw
      poseDelta -= Math.round(poseDelta / (Math.PI * 2)) * Math.PI * 2
      lastPoseYaw = o.pose.yaw
      if (Math.abs(poseDelta) > 1e-4) camOrbitAge = 0
      else camOrbitAge += dt
      // Forward and to the right as the eye looks: the keys, or a phone's left thumb. Shift runs; a thumb pushed right over runs.
      // Flying there is no walk: the keys go at the fly pace. On foot, KeyC / ControlLeft crouches for higher weapon accuracy (#863).
      const held = o.input.held, stick = o.input.stick
      const isDown = playClock.now() < downUntil
      if (wasDown && !isDown && lying > 0.35) {
        gettingUpAt = playClock.now() / 1000
      }
      wasDown = isDown
      crouching = !flying() && !canopy && !off && !isDown && (actions.held(o.input, 'crouch') || held('ControlLeft'))
      let go = (actions.held(o.input, 'moveForward') ? 1 : 0) - (actions.held(o.input, 'moveBack') ? 1 : 0), side = (actions.held(o.input, 'moveRight') ? 1 : 0) - (actions.held(o.input, 'moveLeft') ? 1 : 0)
      if (flying() || canopy) { go -= stick[1]; side += stick[0] }
      else {
        // How fast: a jog by the keys, by a stick as far as it is pushed, and a sprint, wound up smoothly over `WINDS_UP`. A pad's sprint
        // goes on until its stick comes back; a thumb pushed right over sprints.
        const keys = Math.hypot(go, side), pushed = Math.min(1, Math.hypot(stick[0], stick[1])), asksSprint = actions.held(o.input, 'sprint') || held('ShiftRight')
        latched = pushed > 0.5 && (latched || (asksSprint && keys === 0))
        const sprints = !crouching && (keys > 0 || pushed > 0.5) && (asksSprint || latched || (o.input.thumb !== null && pushed > 0.97))
        wind = Math.max(0, Math.min(1, wind + (sprints ? dt / WINDS_UP : -dt / WINDS_DOWN)))
        const jogs = phoneReading ? PACES.walk : keys > 0 ? PACES.jog : paceOf(pushed), most = Math.min(1, paceArmed() / Math.max(1, can.pace))
        const pace = Math.min(most, crouching ? PACES.crouch : jogs + (1 - jogs) * (wind * (2 - wind)))
        go -= stick[1]; side += stick[0]
        const all = Math.hypot(go, side)
        if (all > 1e-3) { go *= pace / all; side *= pace / all } else go = side = 0
      }
      // On the ground it goes nowhere until it is up.
      lying += ((isDown ? 1 : 0) - lying) * Math.min(1, dt * (isDown ? 7 : 2.2))
      if (isDown) { go = 0; side = 0; jump = false; pressed = -Infinity; letGo(); putOut() }
      // A shared world's local body can be exempt from slow motion.
      const scale = o.own ? clock : getActiveSimClock().unpausedRate
      // Its canopy goes under, and is of no more use to it.
      if (canopy && footY !== undefined && footY < SEA - 3) canopy = false
      // (Nor does the sea do anything to one that is dead already.)
      if (o.dead?.()) { swim.leave('death'); interrupt() }
      else if (at && !aloft && !jet.on && !canopy && !tumble && !carEntryPose && !tilted()) {
        const drowns = swim.step(dt * scale, { feet: posed ? posed.feet : feet()!.at, off, climbs: posed !== null })
        if (drowns) onDrown?.(drowns, feet()!.at)
        if (swim.wet) scoped = false
      } else if (swim.wet) swim.leave('carried')
      const jetForward = Math.max(-1, Math.min(1, (actions.held(o.input, 'moveForward') ? 1 : 0) - (actions.held(o.input, 'moveBack') ? 1 : 0) - stick[1]))
      const jetSide = Math.max(-1, Math.min(1, (actions.held(o.input, 'moveRight') ? 1 : 0) - (actions.held(o.input, 'moveLeft') ? 1 : 0) + stick[0]))
      const long = Math.hypot(go, side)
      hasMoveInput = long > 0.05
      if (emoting && (playClock.now() / 1000 >= emoting.ends || !free())) emote(null)
      footMotion.requested = Math.min(1, long) * can.pace
      if (motorScale !== scale || !footMotion.measured) {
        motorScale = footMotion.timeScale = scale
        pendingFootTime = 0
      }
      ownTime += dt * scale
      pendingFootTime += dt
      const deck = standsOn(dt * scale)
      // Behind it, the body turns to face the way it goes; in its head it faces where the eye looks and steps aside.
      const looks = o.pose.yaw - Math.PI / 2
      let ask: NonNullable<Ask['walk']> | null = null
      if (asked && !id && askedAt > 0 && performance.now() - askedAt > spawnRetryMs) {
        if (askRetries < 2) {
          askRetries++
          askedAt = performance.now()
          o.send({ figure: { low: lowAsked(), size: BODY, motor: numbers(motorOf(can, false)) } })
          o.wake()
        } else {
          // Mover failed to spawn the body after retries: drop back to flying instead of freezing in mid-air.
          walk(false)
          return false
        }
      }
      // (Stepped lit or not: put out, its boost comes back and the body comes upright.)
      const jetFeet = at ? feet()! : null, jetSpeed = jet.speed
      const jetEvent = jet.step(dt * scale, {
        yaw: o.pose.yaw, pitch: o.pose.pitch, forward: jetForward, side: jetSide,
        rise: (actions.held(o.input, 'jump') ? 1 : 0) - (actions.held(o.input, 'crouch') || held('ControlLeft') ? 1 : 0),
        boost: actions.held(o.input, 'sprint') || held('ShiftRight'),
        clearance: jet.on && jetFeet ? jetClearance(jetFeet.at) : null, height: jetFeet?.at[1] ?? 0, touching: !off || canopy,
      })
      if (jetEvent) { tellCan(); onJet?.(jetEvent, jetSpeed) }
      if (id && jet.on) {
        endPivot(true)
        // The body comes round to the look; its way is the model's, told along its front and to its right.
        let round = looks - heading
        round -= Math.round(round / (Math.PI * 2)) * Math.PI * 2
        heading += round * (1 - Math.exp(-dt * scale * 9))
        const c = Math.cos(heading), s = Math.sin(heading), [vx, , vz] = jet.velocity
        // (Told to rise by anything at all it leaves the ground; told to sink onto something it is set down.)
        const climb = jet.climbAsked / JET.boost
        ask = { id, heading, go: (vx * c + vz * s) / JET.boost, side: (vz * c - vx * s) / JET.boost, rise: climb === 0 ? 1e-4 : climb, jump: false }
        jump = false
      } else if (id) {
        // One who flies rises with Space and sinks with C; a canopy only sinks (the air takes what is told to rise: a touch up as it opens).
        // In the sea it comes up with Space and dives with C.
        const rise = swim.wet && !isDown && !aloft ? (actions.held(o.input, 'jump') ? 1 : 0) - (actions.held(o.input, 'crouch') || held('ControlLeft') ? 1 : 0) : canopy ? (aloft ? -1 : 0.05) : can.fly > 0 ? (actions.held(o.input, 'jump') ? 1 : 0) - (actions.held(o.input, 'crouch') ? 1 : 0) : 0
        // Round something small in the way at a run (not by one who jumps: that is to go over it), and round a door left open behind them, whichever way they face.
        const ways: [number, number] = [Math.cos(looks + Math.atan2(side, go)), Math.sin(looks + Math.atan2(side, go))]
        const leaps = pressed > -Infinity || actions.held(o.input, 'jump')
        const fast = Math.hypot(feltAt[0] - rode[0], feltAt[2] - rode[2])
        ownLine = !!powered?.() && fast >= (ownLine ? OWN_LINE.until : OWN_LINE.from)
        const past = at && long > 0.01 && !ownLine && !leaps && !off && !canopy && !aloft && can.fly === 0 && !swim.wet && !posed && !tilted() ? stepRound(at, ways, Math.min(1, long) * can.pace, dt * scale, (feltAt[0] - rode[0]) * ways[0] + (feltAt[2] - rode[2]) * ways[1]) : ways
        const way = wayRound && at && long > 0.01 && !ownLine ? wayRound(at, past) : past, wants = Math.atan2(way[1], way[0])
        // Running, it comes round to a new way as fast as its feet can push it there; turned back on itself it stops and goes.
        spotCooldown = Math.max(0, spotCooldown - dt * scale)
        // (Carried round a bend it turns with what carries it.)
        if (deck && long <= 0.01) heading += deck.turning * dt * scale
        let bend = Number.isNaN(course) ? 0 : wants - course
        bend -= Math.round(bend / (Math.PI * 2)) * Math.PI * 2
        const most = CORNERS / Math.max(1, fast) * dt * scale
        const isLegged = legged()
        const canPivot = isLegged && long > 0.01 && !off && !posed && !canopy && !swim.wet && can.fly === 0 && !tilted()
        if (!Number.isNaN(pivotTarget)) {
          let targetShift = wants - pivotTarget
          targetShift -= Math.round(targetShift / (Math.PI * 2)) * Math.PI * 2
          if (!canPivot || fast <= BENDS.from || Math.abs(targetShift) > 0.45) {
            endPivot(true)
            bend = wants - course
            bend -= Math.round(bend / (Math.PI * 2)) * Math.PI * 2
          } else pivotTarget = wants
        }
        const bends = long > 0.01 && fast > BENDS.from && Math.abs(bend) < BENDS.most && Math.abs(bend) > most
        if (Number.isNaN(pivotTarget) && canPivot && fast > BENDS.from && Math.abs(bend) >= BENDS.most) {
          pivotTarget = wants
          pivotSign = Math.abs(bend) < Math.PI - 0.08 ? Math.sign(bend) : (lean ? Math.sign(lean) : 1)
        }
        let pivoting = !Number.isNaN(pivotTarget)
        if (pivoting) {
          const step = PIVOT_TURN_RATE * dt * scale
          if (Math.abs(bend) <= step || (Math.abs(bend) < Math.PI * 0.5 && bend * pivotSign <= 0)) {
            course = wants
            endPivot()
            pivoting = false
          } else {
            course += step * pivotSign
            course -= Math.round(course / (Math.PI * 2)) * Math.PI * 2
          }
        } else {
          course = long > 0.01 ? (bends ? course + Math.sign(bend) * most : wants) : NaN
        }
        const goes = long > 0.01 ? course : wants
        const turnSign = pivoting ? pivotSign : bends ? Math.sign(bend) : 0
        lean += ((turnSign ? turnSign * Math.min(1, fast / 70) : 0) - lean) * (1 - Math.exp(-dt * 7))
        if (!isLegged) { endPivot(); heading = looks; course = NaN; footMotion.quick = FOOTING; legs[0] = feltAt[0] - rode[0]; legs[1] = feltAt[2] - rode[2]; if (way !== ways) { go = long * Math.cos(wants - looks); side = long * Math.sin(wants - looks) } ask = { id, heading, go: Math.max(-1, Math.min(1, go)), side: Math.max(-1, Math.min(1, side)), rise, jump } }
        else {
          if (long > 0.01) { heading = goes; camOrbitAge = Infinity }
          else if (!off && !posed && !canopy && !jet.on && !swim.wet && !isDown && !emoting && !phoneReading && !seat && !deck && !tilted() && fast < 2) {
            let lookDiff = looks - heading
            lookDiff -= Math.round(lookDiff / (Math.PI * 2)) * Math.PI * 2
            const camSpin = dt > 1e-4 ? Math.abs(poseDelta) / dt : 0
            // Below 1.25 rad head/neck glance handles the offset; above 2.35 rad (~135 deg) the player is viewing the character's front, so the body stays put.
            if (camOrbitAge >= 0.22 && camOrbitAge < 0.8 && camSpin < 0.05 && Math.abs(lookDiff) > 1.25 && Math.abs(lookDiff) < 2.35 && spotCooldown <= 0) {
              heading = looks
              spotCooldown = 0.55
              camOrbitAge = Infinity
            }
          }
          const c = Math.cos(heading), s = Math.sin(heading), told = carried ? carried.vel : feltAt, felt = [told[0] - rode[0], told[1] - rode[1], told[2] - rode[2]], asks = Math.min(1, long) * can.pace, by = dt * scale
          // (In the air, held by a move or thrown, it goes as it goes; stopped by a wall, it does not go on pushing for a second.)
          if (posed || off || canopy || can.fly > 0) { legs[0] = felt[0]; legs[1] = felt[2] }
          const out = Math.hypot(legs[0] - felt[0], legs[1] - felt[2])
          if (out > 30) for (const a of [0, 1] as const) legs[a] = felt[a * 2] + (legs[a] - felt[a * 2]) * 30 / out
          let on = 0, aside = 0
          if (pivoting) {
            const cW = Math.cos(wants), sW = Math.sin(wants)
            let onW = legs[0] * cW + legs[1] * sW, asideW = legs[1] * cW - legs[0] * sW
            onW = onW < asks ? Math.min(asks, onW + (onW < 0 ? COMES_BACK : setsOff(asks - onW)) * by) : Math.max(asks, onW - pullsUp(onW - asks) * by)
            asideW -= Math.sign(asideW) * Math.min(Math.abs(asideW), CORNERS * by)
            legs[0] = onW * cW - asideW * sW; legs[1] = onW * sW + asideW * cW
            on = legs[0] * c + legs[1] * s; aside = legs[1] * c - legs[0] * s
          } else {
            on = legs[0] * c + legs[1] * s; aside = legs[1] * c - legs[0] * s
            if (long > 0.01) {
              on = on < asks ? Math.min(asks, on + (on < 0 ? COMES_BACK : setsOff(asks - on)) * by) : Math.max(asks, on - pullsUp(on - asks) * by)
              aside -= Math.sign(aside) * Math.min(Math.abs(aside), CORNERS * by)
            } else { const goesAt = Math.hypot(on, aside), k = goesAt > 0 ? Math.max(0, goesAt - pullsUp(goesAt) * by) / goesAt : 0; on *= k; aside *= k }
            legs[0] = on * c - aside * s; legs[1] = on * s + aside * c
          }
          footMotion.quick = COMES_BACK
          // (What a wall holds it up from is what it is told, not what it is on its way to.)
          footMotion.requested = Math.min(footMotion.requested, Math.hypot(on, aside))
          ask = canopy || off || can.fly > 0 ? { id, heading, go: Math.min(1, long), side: 0, rise, jump } : { id, heading, go: Math.max(-1, Math.min(1, on / can.pace)), side: Math.max(-1, Math.min(1, aside / can.pace)), rise, jump } }
      }
      // (Where it wants to go, not where its feet have got round to: what it is about to do shows in how it steps.)
      if (long > 0.01) { const to = looks + Math.atan2(side, go), v = Math.min(1, long) * can.pace; footMotion.goal[0] = Math.cos(to) * v; footMotion.goal[1] = Math.sin(to) * v } else footMotion.goal.fill(0)
      // Over, up and across what stands in the way (#2498): while a move has the body it goes where that says.
      const isPressed = ownTime - pressed < (climbs?.waits ? 0.7 : JUMP_KEPT)
      const wasHeld = posed !== null
      let climbing: ReturnType<NonNullable<typeof climbs>['step']> = null
      if (ask && at && climbs && !jet.on && !flying() && !canopy && !tilted() && !isDown && can.fly === 0 && !carEntryPose && !tumble && !carry) {
        const to = Number.isNaN(pivotTarget) ? course : pivotTarget
        const wish: Asks['wish'] = long > 0.01 ? [Math.cos(to), Math.sin(to)] : null
        const looked: Asks['wish'] = long > 0.01 && Number.isNaN(to) ? [Math.cos(looks + Math.atan2(side, go)), Math.sin(looks + Math.atan2(side, go))] : wish
        climbing = climbs.step(dt * scale, asksOf(looked, isPressed || actions.held(o.input, 'jump'), pressed > -Infinity))
      } else if (posed) letGo()
      if (climbing && ask && at) {
        const on = isEnd(climbing) ? null : climbing
        if (on) { taken(on); course = NaN }
        else if (!wasHeld) sayNothing()
        if (isEnd(climbing)) {
          endPivot()
          carried = { vel: [...climbing.speed], grounded: climbing.grounded, reel: 0 }
          if (climbing.feet) for (let a = 0; a < 3; a++) at[a] = climbing.feet[a] + (a === 1 ? com[1] + LEG : 0)
          const from = posed?.take
          put = null; posed = null; off = !climbing.grounded; airborne = playClock.now() / 1000; heading = climbing.yaw - Math.PI / 2; course = heading
          if (off) { leftY = peakY = at[1] - com[1] - LEG } else if (!GROUNDED.has(from)) o.onFoot?.({ kind: 'land', at: [at[0], at[1] - com[1] - LEG, at[2]], speed: 20 })
        }
        ask = { id, heading, go: posed ? 0 : Math.min(1, long), side: 0, rise: 0, jump: false }
        pressed = -Infinity; jump = false
      } else if (requested && ask && at && !o.own && !off && !launch && pressed === -Infinity && !isDown && lying <= 0.35 && !out && !o.dead?.() && !tilted() && !tumble && !carEntryPose && !canopy && can.fly === 0 && !swim.wet && !jet.on) {
        // (Up from a seat or out of an emote, as Space has it.)
        emote(null)
        launch = { height: requested.height, moved: 0 }
        tellNew()
        requested.onLaunch?.()
        // (Put elsewhere in there, it does not jump.)
        ask.jump = launch !== null
        if (ask.jump) jumped++
      } else if (pressed > -Infinity && !climbs?.waits) {
        // Not for climbing: a canopy where there is room for one, else a jump, from the floor or a moment past its edge.
        if (open()) pressed = -Infinity
        else if (!off || ownTime - pressed > JUMP_KEPT) { jump = !off && !launch; pressed = -Infinity }
        else if (!launch && playClock.now() / 1000 - airborne < COYOTE && feltAt[1] < 5 && !swim.wet) { shove([0, jumpSpeedOf(can) - feltAt[1], 0]); airborne = 0; pressed = -Infinity; jumped++ }
        if (jump && ask) { ask.jump = true; jumped++ }
      }
      let pushedOut = false
      const curFeet = at ? feet() : null
      if (curFeet && dt > 1e-4) {
        if (hasPrevFoot) {
          const dx = curFeet.at[0] - prevFootX, dz = curFeet.at[2] - prevFootZ
          if (Math.hypot(dx, dz) < 20) { estFootVx = dx / dt; estFootVz = dz / dt }
          else { estFootVx = 0; estFootVz = 0 }
        }
        prevFootX = curFeet.at[0]; prevFootZ = curFeet.at[2]; hasPrevFoot = true
      }
      if (ask && curFeet && footPushOut && !posed && !flying() && !tilted()) {
        let hit = footPushOut(curFeet.at[0], curFeet.at[1], curFeet.at[2], 3.5, footPushScratch)
        // (What they run at is felt as far off as they need to stop: at a sprint they were 0.9 m into the side of a car, #2590.)
        const nears = !hit && !off && pressed === -Infinity && !actions.held(o.input, 'jump')
        if (nears) { const vx = feltAt[0] - rode[0], vz = feltAt[2] - rode[2], stops = Math.hypot(vx, vz) / (2 * FOOTING); hit = footPushOut(curFeet.at[0] + vx * stops, curFeet.at[1], curFeet.at[2] + vz * stops, 3.5, footPushScratch) }
        if (hit) {
          const sepX = hit[0], sepZ = hit[2], sepLen = Math.hypot(sepX, sepZ)
          if (sepLen > 1e-4) {
            const nx = sepX / sepLen, nz = sepZ / sepLen
            const ch = Math.cos(ask.heading), sh = Math.sin(ask.heading)
            let wx = ch * ask.go - sh * ask.side
            let wz = sh * ask.go + ch * ask.side
            const vn = wx * nx + wz * nz
            if (vn < 0) {
              wx -= vn * nx
              wz -= vn * nz
              ask.go = Math.max(-1, Math.min(1, wx * ch + wz * sh))
              ask.side = Math.max(-1, Math.min(1, -wx * sh + wz * ch))
            }
            if (sepLen > 0.5 && !nears) {
              const pen = sepLen - 0.5
              const velOut = estFootVx * nx + estFootVz * nz
              // Heavily damped contact separation (`<= 12` cells/s total, `dv <= 8` cells/s): keeps leg friction
              // active in `living.rs` (`|speed| < 15`) so bumping counters, shelves, cars, or NPCs settles
              // cleanly without bouncing into chain reactions (#1132).
              const wantOut = Math.min(12, 2.5 + pen * 4.0)
              const nowMs = performance.now()
              // (While the page walks the body, `walkOn` lets it out itself.)
              if (!carried && velOut < wantOut - 1.0 && nowMs - lastFootPushKickAt >= 90) {
                const dv = Math.min(8, wantOut - Math.max(0, velOut))
                if (dv > 1.0) {
                  shove([nx * dv, 0, nz * dv])
                  lastFootPushKickAt = nowMs
                }
              }
              pushedOut = true
            }
          }
        }
      }
      since += dt
      if (ask && at && (!o.own || carried) && !posed) {
        // (One who has stood still has not been told of for a while: their answer is late only once it has been waited for.)
        // (One long frame of the page's own is no word on the core: its answer has been in no frame yet.)
        if (stepOut) outFrames++
        const late = stepOut && outFrames > 1 && ownTime - (drewTime > outSince - AHEAD_MOST ? drewTime : outSince) > AHEAD_MOST
        // (One who opens a canopy while the page has them waits where they have got to, and is put there like any other: let go
        // of here, they were back where the core last had them, 24 m up.)
        if (!waits()) {
          if (!carried && late && !o.own) takeOver()
          if (carried) {
            // (A jump after it was put back is the core's to make as well.)
            const tells = put !== null && carried.grounded && ask.jump
            walkOn(dt * scale, ask)
            if (!tells) ask.jump = jump = false
            // (The jump is the page's own unless the core has still to make it. After a late answer it is given the body as it is here.)
            if (launch && (!(sent.jump || inStep.jump || ask.jump) || (stepOut && ownTime - outSince > AHEAD_MOST))) {
              launch.moved += dt * scale
              if (!off) endLaunch()
            }
          }
        }
      }
      let headingChanged = false
      if (ask) {
        let dh = ask.heading - (sentHeading ?? ask.heading)
        dh -= Math.round(dh / (Math.PI * 2)) * Math.PI * 2
        headingChanged = sentHeading === null || Math.abs(dh) > 1e-3
      }
      // (Let go of the keys, the legs still slow down over some tenths of a second. Told of that every quarter of one, the body
      // ran on for as long, and then stopped in jerks.)
      const slowing = ask !== null && (Math.abs(ask.go - sentGo) > 1e-3 || Math.abs(ask.side - sentSide) > 1e-3)
      const moving = jet.on || carried !== null || long > 0.01 || headingChanged || slowing || pushedOut || (ask?.jump ?? false) || (ask?.rise ?? 0) !== 0
      if (ask && o.own) {
        // Its own core: asked for a step each frame while anything of it moves, and not again before it has answered.
        // A jump asked while the last step is still out waits for the next: taken as sent, it was lost.
        // The step is all the time since the last one asked (up to a tenth of a second), not this frame's alone (#367):
        // a frame that came while a step was out gave its time to nobody, and the body walked slower than its pace.
        owed = Math.min(owed + dt, 0.1)
        if (!waiting) { if (moving || awake || since < 1) { waiting = true; sentHeading = ask.heading; sentGo = ask.go; sentSide = ask.side; if (headingChanged) o.wake(); askedTime = outSince = ownTime; askedFor(ask); o.send({ walk: ask, tick: owed * clock, ...(decks.some ? { cars: decks.words() } : {}) }); jump = false } owed = 0 }
        if (moving) since = 0
      } else if (ask && (moving || since > 0.25)) { sentHeading = ask.heading; sentGo = ask.go; sentSide = ask.side; askedFor(ask); o.send({ walk: ask }); if (ask.jump) sent.jump = true; if (moving) o.wake(); since = 0; jump = false }
      if (at) {
        const f = feet()!, was = shown.at, by = drawOn(dt)
        for (let a = 0; a < 3; a++) f.at[a] += by[a]
        shownFeet = f.at
        // How far along its own floor: a fall is not a walk, whichever way down is for it.
        const lasts = dt * scale, mine = turned(frame, [0, 1, 0]), d = [f.at[0] - was[0] - rode[0] * lasts, f.at[1] - was[1] - rode[1] * lasts, f.at[2] - was[2] - rode[2] * lasts], rise = d[0] * mine[0] + d[1] * mine[1] + d[2] * mine[2]
        const step = Math.hypot(d[0] - mine[0] * rise, d[1] - mine[1] * rise, d[2] - mine[2] * rise)
        const stepMost = jet.on ? JET_STEP_MOST : STEP_MOST
        if (step < stepMost) {
          const instSpeed = dt > 1e-4 ? step / dt : 0
          stride += step / strideAt(speed)
          speed += (instSpeed - speed) * Math.min(1, dt * 10)
          moveSpeed = groundSpeed(moveSpeed, instSpeed, dt)
        }
        if (dt > 0 && Math.abs(rise) < 60) sinking += (-rise / dt - sinking) * Math.min(1, dt * 10)
        // A step is heard as the drawn shoe comes down, where the figure says when it does. Else by how far it has gone.
        const halfStride = Math.floor(stride * 2), down = treads(), isDrawn = !Number.isNaN(down) && !Number.isNaN(trod)
        const steps = isDrawn ? down !== trod : halfStride !== footfall
        trod = down; footfall = halfStride
        moveSounds?.(posed, dt)
        if (steps) {
          if (feetKnown && !posed && !off && !isDown && !jet.on && step < STEP_MOST && moveSpeed > 3) {
            o.onFoot?.({ kind: 'step', at: f.at, speed: moveSpeed })
          }
        }
        walking += ((speed > 3 ? 1 : 0) - walking) * Math.min(1, dt * 8)
        crouchBlend += ((crouching ? 1 : 0) - crouchBlend) * (1 - Math.exp(-dt * 14))
        if (!crouching && crouchBlend < 1e-3) crouchBlend = 0
        shown.at = f.at
        // (Once a frame, before the eye and the figure. Neither goes by it: they are as without it.)
        if (barging?.on()) barge = barging.look(dt * scale, f.at, carried ? carried.vel : feltAt, heading + Math.PI / 2)
        // The eye: in the head, or behind and above it, the height eased so that a kerb is not a jolt.
        // The eye's frame comes round to the body's over a fifth of a second: at once, the world snapped a quarter turn.
        const same = tilt[0] * frame[0] + tilt[1] * frame[1] + tilt[2] * frame[2] + tilt[3] * frame[3] < 0 ? -1 : 1, ease = 1 - Math.exp(-dt * 9)
        const next = tilt.map((v, i) => v + (frame[i] * same - v) * ease), long = Math.hypot(...next)
        tilt = next.map((v) => v / long) as Q
        const level = Math.abs(tilt[3]) > 0.99999
        o.pose.tilt = level ? undefined : tilt
        const up = turned(tilt, [0, 1, 0]), cp = Math.cos(o.pose.pitch)
        const look = turned(tilt, [Math.sin(o.pose.yaw) * cp, Math.sin(o.pose.pitch), -Math.cos(o.pose.yaw) * cp]), right = turned(tilt, [Math.cos(o.pose.yaw), 0, Math.sin(o.pose.yaw)])
        // The eye: in the head, or behind and above it. Level, its height is eased so that a kerb is not a jolt.
        const eyesNow = EYES - CROUCH_DROP * crouchBlend
        // (Along with it at the speed it goes, and after it no faster than a head turns: the way of a move is all starts and stops.)
        if (posed && Number.isNaN(eyeAt[0])) for (let a = 0; a < 3; a++) { eyeAt[a] = was[a]; eyeGoes[a] = dt > 0 ? feltAt[a] : 0; bodyWas[a] = was[a] }
        if (!Number.isNaN(eyeAt[0]) && dt > 0) {
          let off = 0
          for (let a = 0; a < 3; a++) {
            const goes = (f.at[a] - bodyWas[a]) / dt
            // (Its place and speed beside the body's, which goes evenly through the frame.)
            sprung[0] = eyeAt[a] - bodyWas[a]; sprung[1] = eyeGoes[a] - goes
            stepSpring(sprung, FOLLOWS * FOLLOWS, 2 * FOLLOWS, dt)
            eyeAt[a] = f.at[a] + sprung[0]; eyeGoes[a] = goes + sprung[1]
            bodyWas[a] = f.at[a]
            off += Math.abs(f.at[a] - eyeAt[a]) + Math.abs(goes - eyeGoes[a]) * 0.02
          }
          if (off > 60 || (!posed && off < 0.15)) eyeAt[0] = NaN
        }
        const inHead = view === 'head' || scoped || tilted(), seen: readonly number[] = Number.isNaN(eyeAt[0]) || inHead ? f.at : eyeAt
        sprung[0] = dip; sprung[1] = dips
        stepSpring(sprung, SETTLES * SETTLES, 1.5 * SETTLES, dt)
        dip = Math.max(-5, sprung[0]); dips = sprung[1]
        const want = seen[1] + eyesNow
        // (Not known, it is the height now: something else has had the body, perhaps some way down the hill.)
        if (Number.isNaN(eyeY)) eyeY = want
        eyeY += (want - eyeY) * (Math.abs(want - eyeY) > 30 || !level || jet.on ? 1 : 1 - Math.exp(-dt * 14))
        const head = level ? [seen[0], eyeY + dip, seen[2]] : [f.at[0] + up[0] * eyesNow, f.at[1] + up[1] * eyesNow, f.at[2] + up[2] * eyesNow]
        // Behind: back from the head, over it, and a little to the right, so that what is aimed at is not behind one's own head.
        // On a wall the eye is in the head: behind and above, it would be inside the wall or the ground as often as not (nothing keeps the eye out of what is solid).
        // Under a canopy it stands off further and higher: from close behind, the cloth was the top half of the picture.
        jetOut += (jet.cruising - jetOut) * (1 - Math.exp(-dt * 3))
        hung += ((canopy ? 1 : 0) - hung) * (1 - Math.exp(-dt * 3))
        // (Stood off where it arrived until it walks: then in to its own place, over a second or so.)
        if (walking > 0.5) standOff = 0
        stoodOff += (standOff - stoodOff) * (1 - Math.exp(-dt * 2))
        seated += ((seat && emoting?.n === seat.n ? 1 : 0) - seated) * (1 - Math.exp(-dt * 2))
        climbOut += ((posed && !PASSING.has(posed.take) ? 1 : 0) - climbOut) * (1 - Math.exp(-dt * 4))
        slideOut += ((posed?.take === 'slide' ? 1 : 0) - slideOut) * (1 - Math.exp(-dt * 7))
        const blown = wind * wind * (3 - 2 * wind) * Math.min(1, moveSpeed / 60)
        sprung[0] = rushes - blown; sprung[1] = rushGoes
        stepSpring(sprung, 14, 7.5, dt)
        rushes = blown + sprung[0]; rushGoes = sprung[1]
        const near = behind()
        // On a sideways phone the lower crosshair mark meets the head at level pitch.
        // Ease right on draw so the carry dot and both shoulder zooms share the same sightline.
        const gun = armed()
        if (near === BEHIND.touchWide) shoulder += ((gun?.shoulder ? 10 : 0) - shoulder) * (1 - Math.exp(-dt / 0.035))
        else if (near === BEHIND.desk) shoulder += ((gun?.shoulder ? gun.ads ? AIMS.aside : AIMS.carries : 0) - shoulder) * (1 - Math.exp(-dt / 0.07))
        else shoulder = 0
        aimsIn += ((near === BEHIND.desk && gun?.shoulder && gun.ads ? 1 : 0) - aimsIn) * (1 - Math.exp(-dt / 0.07))
        const back = inHead ? 0 : near.back + 30 * hung + SEATED.back * seated + STAND_OFF.back * stoodOff + JET_BACK * jetOut + JET_BOOST_BACK * jet.boosting + RUSH.back * rushes + CLIMBS.back * climbOut + SLIDES.back * slideOut + AIMS.back * aimsIn
        const over = inHead ? 0 : near.over + 12 * hung + SEATED.over * seated + STAND_OFF.over * stoodOff + JET_OVER * jetOut + CLIMBS.over * climbOut + SLIDES.over * slideOut + AIMS.over * aimsIn
        lens.wide = scoped ? 0 : RUSH.wide * rushes; lens.roll += (RUSH.roll * lean * rushes - lens.roll) * (1 - Math.exp(-dt * 6))
        if (lens.wide < 0.01) lens.wide = 0
        if (Math.abs(lens.roll) < 1e-5) lens.roll = 0
        o.pose.lens = lens
        const aside = inHead ? 0 : near.aside + shoulder + STAND_OFF.aside * stoodOff
        const eyeOffset = [up[0] * over - look[0] * back + right[0] * aside, up[1] * over - look[1] * back + right[1] * aside, up[2] * over - look[2] * back + right[2] * aside]
        // Over a car that would hide the body, once it is off it or past it.
        const hides = inHead || !decks.some ? 0 : decks.hides(head, eyeOffset, deck)
        overCars += (hides - overCars) * (1 - Math.exp(-dt * (hides > overCars ? 9 : 3)))
        if (!inHead) eyeOffset[1] += overCars
        const far = Math.hypot(eyeOffset[0], eyeOffset[1], eyeOffset[2])
        // Not through a wall, and in for one without a jump (`footEye`).
        const climbsFoot = posed !== null && !PASSING.has(posed.take) && posed.take !== 'leap' && !climbs?.rides // (a climb, not carried by a car)
        const room = behindHead.room(head, eyeOffset, dt, aimsIn > 0.3 ? look : undefined, climbsFoot, off && !flying() && !canopy && !jet.on && !swim.wet ? feltAt[1] : undefined)
        backNow = inHead ? 0 : far * room
        // (And a step aside of what is slim, level and square to that way.)
        const round = inHead ? 0 : behindHead.aside / Math.max(1, Math.hypot(eyeOffset[0], eyeOffset[2]))
        o.pose.x = (head[0] + eyeOffset[0] * room - eyeOffset[2] * round) / M
        o.pose.y = (head[1] + eyeOffset[1] * room) / M
        o.pose.z = (head[2] + eyeOffset[2] * room + eyeOffset[0] * round) / M
        if (!inHead || intoHead) comeIn(head, dt)
        if (!comingFrom && !cameBy[0] && !cameBy[1] && !cameBy[2]) intoHead = false
      } else if (view === 'behind' && !scoped) {
        // The mover takes a frame or three to make the body, and another to say where it is. The eye waits behind where it
        // will stand: from its head, every car got out of and every respawn flashed a picture from inside the body (#1924).
        const feetAsked = [headAsked[0], headAsked[1] - EYES, headAsked[2]]
        const eye = behindAt(feetAsked, o.pose.yaw, o.pose.pitch, stoodOff = standOff)
        for (let a = 0; a < 3; a++) eye[a] -= headAsked[a]
        const room = behindHead.room(headAsked, eye, dt)
        o.pose.x = (headAsked[0] + eye[0] * room) / M
        o.pose.y = (headAsked[1] + eye[1] * room) / M
        o.pose.z = (headAsked[2] + eye[2] * room) / M
        comeIn(headAsked, dt)
      }
      return true
    },
  }
}
