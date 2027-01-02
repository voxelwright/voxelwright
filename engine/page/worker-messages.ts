import type { MassSpec } from './living/types.ts'

type Vec = [number, number, number]

/** A weapon's work (#166), each as the core's own call of that name takes it. */
export type Combat =
  | { op: 'carveSphere'; body: number; at: Vec; radius: number }
  | { op: 'carveCapsule'; body: number; a: Vec; b: Vec; radius: number }
  | { op: 'carvePlane'; body: number; at: Vec; normal: Vec; thick: number }
  | { op: 'ballistics'; caliber: number; from: Vec; dir: Vec }
  | { op: 'shockwave'; at: Vec; radius: number; pressure: number; shrapnel: number }
  | { op: 'beams'; from: Vec; dir: Vec; power: number; dt: number }
/** A joint (#166), as the core's `joints_add_*` take it: bodies `a` and `b` (0: the world). */
export type Joint = { handle: number } & (
  | { op: 'rope'; a: number; b: number; at: Vec; to: Vec; length: number; breaks: number }
  | { op: 'hinge'; a: number; b: number; at: Vec; axis: Vec; cell: Vec }
  | { op: 'fixed'; a: number; b: number; onA: Vec; onB: Vec; force: number; torque: number; yields: number; bends: number })

/** World-space anchors and cable length sent once to assemble a wrecking-ball rig (#2541). */
export interface WreckerAssemble {
  handle: number
  chassis: number
  boom: number
  ball: number
  hingePivot: Vec
  boomTip: Vec
  ballAnchor: Vec
  ropeLen: number
}

/** Non-boardable living attachment spawn request (#2541): spawns via `living_spawn` without setting `Answer.spawned`,
 *  keeping boom and ball bodies out of the normal living spawn/seat reply queue. */
export interface AttachmentSpawn {
  handle: number
  cells: Int32Array
  size: Vec
  low: Vec
  take?: boolean
  motor?: Float32Array
  mass?: MassSpec
}

/** Orders and edits are composable. The mover applies them before its primary. */
interface Orders {
  /** Original crater sequence for a solo blast or a recheck after rehire. */
  displayHit?: number
  refill?: { id: number; share: number }
  displayCursor?: number
  /** Page edits already sent when asking for a deferred support step. */
  displayThrough?: number
  /** Resident-L0 speculative blast opening applied ahead of authoritative commit (#1765). */
  predictBlast?: { intent: number; at: Vec; radius: number }
  /** Acknowledge speculative blast openings through this intent sequence (#1765). */
  ackPredict?: number
  /** Roll back speculative blast opening `intent` (`0` clears all) and rescue trapped bodies (#1765). */
  rollbackPredict?: number
  /** Phase 4B/4C (#1777, #1778): Pre-register a static region for O(1) Dynamic SBV detach. */
  regionRegister?: { cells: Int32Array; size: Vec; low: Vec; poolRoot: number; lod?: number }
  /** Phase 4B/4C (#1777, #1778): Trigger O(1) instant or queued detach of a registered RegionHandle. */
  regionDetach?: { handle: number; vel?: Vec; spin?: Vec; queued?: boolean }
  /** Phase 4B/4C (#1777, #1778): Evaluate brick-level connectivity & load-bearing stress over a 4^3 brick box. */
  structuralBrickCheck?: { low: Vec; dims: Vec; groundBottom?: boolean }
  /** Phase 4C (#1778): Register a tagged 20-40 cm breakaway support leg with capped shear impulse (5-12% dip). */
  breakawayRegister?: { lo: Vec; hi: Vec; shearDip?: number; triggerRegion?: number }
  /** Phase 4C (#1778): Acknowledge a cross-worker settled-rubble stamp batch id (`0` releases inflight lock for retry). */
  ackRubbleStamp?: number
  /** After any repair in the same ask: how much of a rolling vehicle's crumple reserve stays spent, 0..1 (#704: a racer's car put back on the course partly repaired). */ wear?: { id: number; wear: number }
  /** Whether a blow that would break a rolling vehicle spares it and marks it wrecked instead (#704: a race keeps its driver in; told.ts `wrecked`). Alone, it gets no answer. */ keep?: { id: number; on: boolean }
  /** Whether the driver of a rolling vehicle holds, steers and catches a slide, or it slides as before (#2017, the Race Tuner's `slideHold`). Alone, it gets no answer. */ slides?: { id: number; on: boolean }
  /** Whether a rolling vehicle goes through a thin thing it has the energy to break, or stops at it as before (#2017, the Race Tuner's `breakThrough`). Alone, it gets no answer. */ breaks?: { id: number; on: boolean }
  /** With `tick`, for that one step alone: the walking figure that goes through thin things with the strength of so many kilograms (#2969). A step that says nothing of it is one without. `rupture`: the walls tear open round them. */ smash?: { id: number; mass: number; rupture?: boolean }
  /** Tells a whole vehicle again what it weighs and where (#2017, the Race Tuner's `weightBalance`). What it leaves out is as its cells give it. Alone, it gets no answer. */ weigh?: { id: number; mass: MassSpec }
  /** Which world the page had when it asked (#450, main.ts `reset`): the answer says it again, and one of a world since put back is let by. */ age?: number
  radius?: number
  after?: number
  /** Whether the blast sets alight what can burn round it. */ spark?: boolean
  /** Sets alight what can burn within `radius` of a point. */ ignite?: Vec
  /** Edits made by the page (a cut, a thing placed), as edits.ts streams them; `release` is where to ask what they left unheld. */ edit?: Int32Array
  editGroup?: number
  walkInShell?: boolean
  /** Sorted page group IDs followed by sorted solver serials. */ retireEdits?: Int32Array
  retireGroupCount?: number
  /** What a living thing is told to do until it is told again, or for a second. Alone, it gets no answer. */ drive?: { id: number; go: number; turn: number; rise: number; roll?: boolean; jump?: boolean; boost?: boolean; wetness?: number; surfaceGrip?: number }
  /** Opt a lift flyer into rotor flight after motor setup, before applying any axes in this ask. */
  enableRotorcraft?: number
  /** Replace all held axes together (#2543). Each is in -1..1. Send four zeros to release. */
  driveRotorcraft?: { id: number; collective: number; forward: number; lateral: number; yaw: number }
  /** A living thing that lives no more: a loose body from now on. Alone, it gets no answer. */ end?: number
  /** How someone's body is to go: the way it faces (its front at cos, 0, sin), forward and to its right from -1 to 1, up and down, a jump. Alone, it gets no answer. */ walk?: { id: number; heading: number; go: number; side: number; rise: number; jump: boolean }
  /** A rolling vehicle driven along a line by the solver itself (#712, core bodies/pilot.rs): `line` x, z pairs in the world's cells (none keeps the line it has), held `offset` cells right of it at `speed` cells a second; no line and a negative speed takes the pilot off; `follow` holds `gap` cells behind body `lead` (pilot.rs `Follow`, null stops). Alone, it gets no answer. */ pilot?: { id: number; line?: Float32Array; offset: number; speed: number; follow?: { lead: number; gap: number } | null }
  /** New numbers for a living thing's motor. Alone, it gets no answer. */ motor?: { id: number; numbers: Float32Array }
  /** A living thing taken out of the world, leaving nothing. Alone, it gets no answer. */ vanish?: number
  /** How a living thing falls (1 as everything does) and how high a wall it climbs (cells). Alone, it gets no answer. */ ways?: { id: number; fall: number; climb: number }
  /** A push on a living thing: so much speed at once (cells a second). Alone, it gets no answer. */ kick?: { id: number; speed: Vec }
  /** A blast a living thing was not alive for (#2590): it is pushed and hurt by it as those that lived were, once, whichever comes first, this or the blast itself. After `place`. Alone, it gets no answer. */ blasted?: { id: number; at: Vec; radius: number }
  /** Vehicles whose panels, wheels and hull are asked after: struck ones. The next step tells (`Answer.hurts`). Alone, it gets no answer. */ hurts?: number[]
  /** Punctures wheel `wheel` (`0..3`, foot index) on rolling vehicle `id`, bleeding pressure to flat (#2168). Alone, it gets no answer. */ punctureTire?: { id: number; wheel: number }
  /** A living thing set at a place (its middle of mass, cells) and turned so (a quaternion), still: a car brought to life where it was drawn standing (#450, street.ts). Alone, it gets no answer. */ place?: { id: number; at: Vec; rot: [number, number, number, number] }
  /** Which way is down for a living thing (all zero for the world's own), and whether it clings to whatever face it walks onto. Alone, it gets no answer. */ down?: { id: number; way: Vec; cling: boolean }
  /** After a cleave, what was cut hangs in the air and is let go: moved on by the clock on the wall (seconds), whatever the world's own time does. Alone, it gets no answer. */ hang?: number
  /** A loose body put at a place (its middle of mass, cells), turned so (a quaternion), going so (cells a second) and turning so (radians a second): time let go after it was wound back (rewind.ts). Alone, it gets no answer. */ pose?: { id: number; pos: Vec; rot: [number, number, number, number]; vel: Vec; spin: Vec }
  /** Loose bodies within `radius` cells of `center` taken hold of, `max` of them at most, to be carried round it. Alone, it gets no answer. */ orbit?: { center: Vec; radius: number; max: number }
  /** What is held is thrown: which way, and how fast (cells a second). Alone, it gets no answer. */ fling?: { dir: Vec; speed: number }
  /** The sea (its top, cells, or null for none) and the rain (0 to 1) that loose bodies meet (#166). Alone, it gets no answer. */ env?: { sea: number | null; rain: number }
  /** The cars the page draws near a ragdoll, where they are now (core bodies/drawn.rs, #1405): all of them, in place of those told before, with the `tick` they are solid in. Alone, it gets no answer. */ cars?: Float32Array
  /** A joint between two bodies (0: the world), known from here on by the page's own `handle` (so that a winch needs no answer). Alone, it gets no answer. */ joint?: Joint
  /** A rope's winch (by the page's handle): cells a second, in if positive. Alone, it gets no answer. */ winch?: { handle: number; speed: number }
  /** A joint let go (by the page's handle, #412): a grapple's oldest rope evicted, or its cables cleared. Alone, it gets no answer. */ removeJoint?: number
  /** Assembles a wrecking-ball rig from three already-spawned living IDs and world anchors, mapping `handle` to the returned core joint IDs (#2541). Answered with `wreckerAssembled`. */ wreckerAssemble?: WreckerAssemble
  /** Commands a wrecking-ball rig's turntable hinge slew in `-1..1` (by page `handle`, #2541); `0` releases the motor. Alone, it gets no answer. */ wreckerSlew?: { handle: number; command: number }
  /** Stops a wrecking-ball rig (by page `handle`, #2541): releases the turntable hinge motor and zeroes chassis drive. Alone, it gets no answer. */ wreckerStop?: number
  /** Dismantles a wrecking-ball rig (by page `handle`, #2541), removing its joints and optionally vanishing its bodies. Alone, it gets no answer. */ wreckerRemove?: { handle: number; removeBodies?: boolean }
  /** Queries the current world-space rope anchor pair `[boomTip, ballAnchor]` (cells) for a wrecking-ball rig `handle` (#2541). Answered with `wreckerAnchors`. */ wreckerAnchors?: number
  /** A blow on a ragdoll's bone: its push (kg cells a second) and how much it cuts (0 none). Alone, it gets no answer. */ ragdollHit?: { id: number; bone: number; impulse: Vec; cut: number }
  /** Enables stumbling, blast cover and grabbing on a live ragdoll owned by this mover (#601, #859); getting up is asked for (`ragdollStandUp`). Alone, it gets no answer. */ ragdollEnableReflexes?: number
  /** Triggers a PD blast-cover survival pose on a live ragdoll owned by this mover (#601, #859). Alone, it gets no answer. */ ragdollBlastCover?: { id: number; blastPos: Vec; intensity: number }
  /** Latches a live ragdoll's forearm hand onto a world anchor (#601, #859). Alone, it gets no answer. */ ragdollGrab?: { id: number; hand: number; anchorPos: Vec }
  /** Releases a latched forearm grab anchor on a live ragdoll (#601, #859). Alone, it gets no answer. */ ragdollReleaseGrab?: { id: number; hand: number }
  /** Initiates dynamic prone/supine `GetUp` recovery on a live ragdoll owned by this mover (#601, #859). Alone, it gets no answer. */ ragdollStandUp?: number
  /** Takes a ragdoll out of the world (#1405). Alone, it gets no answer. */ ragdollRemove?: number
}

export interface Bail { car: number; off: Vec; yaw: number; push: Vec }

interface Payload {
  /** Repairs a rolling vehicle by id. */ repair: number
  /** Forgets everything done to the world and everything that moves (#264): the page is leaving this world for another, whose edits are told next. */ forget: true
  blast: Vec
  tick: number
  release: Vec
  /** A ball thrown: from where, how fast (cells a second), its radius and kind. */ ball: { from: Vec; speed: Vec; radius: number; kind: number }
  /** A living thing to make (#245): its cells (one kind each, laid out x, then z, then y), its size, where its low corner is, whether those cells are taken out of the world as it is born, its motor's numbers (living.ts `numbers`), and optional intact mass/ballast spec (`living_mass`, #1497). The answer says its id. */ spawn: { cells: Int32Array; size: Vec; low: Vec; take?: boolean; motor: Float32Array; mass?: MassSpec; rotorcraft?: boolean }
  /** A non-boardable living attachment (boom or wrecking ball, #2541): spawns via `living_spawn` and answers with `attachment: { handle, id }` instead of `spawned`, so it never enters the normal living spawn/seat reply queue. */ spawnAttachment: AttachmentSpawn
  /** Someone's body to make (#264, person.ts): where its low corner is, its size, its motor's numbers. The answer says its id. */ figure: { low: Vec; size: Vec; motor: Float32Array }
  /** The Cleave (#226, cleave.ts): everything the flat sheet through `eye` crosses comes apart along it. The sheet faces `normal` (up, so that what is above it is what slides); the stroke is the wedge from the eye that starts along `e1` and turns `theta` radians towards `e2`, and what it was drawn across within `reach` cells is cut through whole (bodies.rs `cleave_targets`); what is above goes the way of `slide`. Answered as a blast is (`released`), with nothing if this core cannot cleave. */ cleave: { eye: Vec; normal: Vec; e1: Vec; e2: Vec; theta: number; reach: number; slide: Vec }
  /** A weapon's work in the world (#166, combat-tools.ts): answered as a blast is (`released`), with what it cut, melted or set alight. */ combat: Combat
  /** A person gone limp (#166, ragdoll-live.ts): their feet, the way they faced (radians, as `Person.yaw`) and, if they were drawn, the pose they were in (`drawnWords`, #1405). The answer says the ragdoll's id (`ragdoll`), and nothing else. */ ragdoll: readonly [x: number, y: number, z: number, yaw: number, drawn?: Float32Array]
  /** Someone throws themselves out of a vehicle (#1405): their feet from its middle of mass, the way they face, and their push over its own speed. Answered as `ragdoll` is, with 0 where there is no room. */ bail: Bail
}

export type Primary = keyof Payload
type Without<K extends Primary> = { [P in Exclude<Primary, K>]?: never }

/** On the wire the required field name is the discriminant. This preserves
 * existing senders, including orders with no primary and tick zero. */
export type Ask = Orders & (Without<never> | {
  [K in Primary]: Pick<Payload, K> & Without<K>
}[Primary])

type Action = { kind: 'orders' } | {
  [K in Primary]: { kind: K; value: Payload[K] }
}[Primary]

/** Normalize at the worker boundary. The final assignment also checks that
 * every new payload is recognized here before it reaches the handler. */
export function actionOf(ask: Ask): Action {
  if (ask.blast !== undefined) return { kind: 'blast', value: ask.blast }
  if (ask.release !== undefined) return { kind: 'release', value: ask.release }
  if (ask.cleave !== undefined) return { kind: 'cleave', value: ask.cleave }
  if (ask.combat !== undefined) return { kind: 'combat', value: ask.combat }
  if (ask.ball !== undefined) return { kind: 'ball', value: ask.ball }
  if (ask.spawn !== undefined) return { kind: 'spawn', value: ask.spawn }
  if (ask.spawnAttachment !== undefined) return { kind: 'spawnAttachment', value: ask.spawnAttachment }
  if (ask.figure !== undefined) return { kind: 'figure', value: ask.figure }
  if (ask.ragdoll !== undefined) return { kind: 'ragdoll', value: ask.ragdoll }
  if (ask.bail !== undefined) return { kind: 'bail', value: ask.bail }
  if (ask.tick !== undefined) return { kind: 'tick', value: ask.tick }
  if (ask.repair !== undefined) return { kind: 'repair', value: ask.repair }
  if (ask.forget !== undefined) return { kind: 'forget', value: ask.forget }
  ask satisfies Without<never>
  return { kind: 'orders' }
}

// Type regression tests run with tsc even when the worker has no runtime tests.
type Holds<T extends true> = T
export type AskTypeHolds = [
  Holds<{ kick: { id: number; speed: Vec }; blast: Vec; edit: Int32Array } extends Ask ? true : false>,
  Holds<{ tick: 0; hang: number; ignite: Vec } extends Ask ? true : false>,
  Holds<{ blast: Vec; ball: Payload['ball'] } extends Ask ? false : true>,
  Holds<{ spawn: Payload['spawn']; tick: number } extends Ask ? false : true>,
  Holds<{ spawnAttachment: Payload['spawnAttachment']; tick: number } extends Ask ? false : true>,
  Holds<{ spawnAttachment: Payload['spawnAttachment']; spawn: Payload['spawn'] } extends Ask ? false : true>,
  Holds<{ wreckerSlew: { handle: number; command: number }; tick: number } extends Ask ? true : false>,
  Holds<{ forget: true; repair: number } extends Ask ? false : true>,
  Holds<{ blast: number } extends Ask ? false : true>,
]
