// The worker that moves what has come loose (#146): one instance of the core, which holds the
// bodies and the world as they meet it. The page tells it of each blast, which answers with
// what the blast threw out and loosened, and then asks it every frame to move the bodies on. It answers in the core's own
// words (told.ts reads them). Everything is done in the order asked.
import { dropped, ground, holds, near, need, open, setBudgetTier, setTaken, unpin } from './bay.ts'
import { SLEEPERS_A_LOOK, sleepWatch } from './sleep-watch.ts'
import type { DisplayOutcome } from './edits.ts'
import { DISPLAY_CUT, type DisplayCore, installMarks, retireCoreEdits, supportsDisplayCuts, wasmView, writeCoreEdits } from './wasm.ts'

/** Every field an ask can carry: a blast (where, how big, and how many of the mover's own edits the page had applied when it made it), or time to move on by, and the rest. `Ask` says which go together. */
export interface AskFields {
  /** Original crater sequence for a solo blast or a recheck after rehire. */
  displayHit?: number
  displayCursor?: number
  /** Page edits already sent when asking for a deferred support step. */
  displayThrough?: number
  /** Repairs a rolling vehicle by id. */ repair?: number; /** After any repair in the same ask: how much of a rolling vehicle's crumple reserve stays spent, 0..1 (#704: a racer's car put back on the course partly repaired). */ wear?: { id: number; wear: number }; /** Whether a blow that would break a rolling vehicle spares it and marks it wrecked instead (#704: a race keeps its driver in; told.ts `wrecked`). Alone, it gets no answer. */ keep?: { id: number; on: boolean }; /** Which world the page had when it asked (#450, main.ts `reset`): the answer says it again, and one of a world since put back is let by. */ age?: number; /** Forgets everything done to the world and everything that moves (#264): the page is leaving this world for another, whose edits are told next. */ forget?: true; blast?: [number, number, number]; radius?: number; after?: number; /** Whether the blast sets alight what can burn round it. */ spark?: boolean; tick?: number; /** Sets alight what can burn within `radius` of a point. */ ignite?: [number, number, number]; /** Edits made by the page (a cut, a thing placed), as edits.ts streams them; `release` is where to ask what they left unheld. */ edit?: Int32Array; editGroup?: number; walkInShell?: boolean; /** Sorted page group IDs followed by sorted solver serials. */ retireEdits?: Int32Array; retireGroupCount?: number; release?: [number, number, number]; /** A ball thrown: from where, how fast (cells a second), its radius and kind. */ ball?: { from: [number, number, number]; speed: [number, number, number]; radius: number; kind: number }; /** A living thing to make (#245): its cells (one kind each, laid out x, then z, then y), its size, where its low corner is, whether those cells are taken out of the world as it is born, and its motor's numbers (living.ts `numbers`). The answer says its id. */ spawn?: { cells: Int32Array; size: [number, number, number]; low: [number, number, number]; take?: boolean; motor: Float32Array }; /** What a living thing is told to do until it is told again, or for a second. Alone, it gets no answer. */ drive?: { id: number; go: number; turn: number; rise: number; roll?: boolean; jump?: boolean; boost?: boolean; wetness?: number; surfaceGrip?: number }; /** A living thing that lives no more: a loose body from now on. Alone, it gets no answer. */ end?: number; /** Someone's body to make (#264, person.ts): where its low corner is, its size, its motor's numbers. The answer says its id. */ figure?: { low: [number, number, number]; size: [number, number, number]; motor: Float32Array }; /** How someone's body is to go: the way it faces (its front at cos, 0, sin), forward and to its right from -1 to 1, up and down, a jump. Alone, it gets no answer. */ walk?: { id: number; heading: number; go: number; side: number; rise: number; jump: boolean }; /** A rolling vehicle driven along a line by the solver itself (#712, core bodies/pilot.rs): `line` x, z pairs in the world's cells (none keeps the line it has), held `offset` cells right of it at `speed` cells a second; no line and a negative speed takes the pilot off; `follow` holds `gap` cells behind body `lead` (pilot.rs `Follow`, null stops). Alone, it gets no answer. */ pilot?: { id: number; line?: Float32Array; offset: number; speed: number; follow?: { lead: number; gap: number } | null }; /** New numbers for a living thing's motor. Alone, it gets no answer. */ motor?: { id: number; numbers: Float32Array }; /** A living thing taken out of the world, leaving nothing. Alone, it gets no answer. */ vanish?: number; /** How a living thing falls (1 as everything does) and how high a wall it climbs (cells). Alone, it gets no answer. */ ways?: { id: number; fall: number; climb: number }; /** A push on a living thing: so much speed at once (cells a second). Alone, it gets no answer. */ kick?: { id: number; speed: [number, number, number] }; /** A living thing set at a place (its middle of mass, cells) and turned so (a quaternion), still: a car brought to life where it was drawn standing (#450, street.ts). Alone, it gets no answer. */ place?: { id: number; at: [number, number, number]; rot: [number, number, number, number] }; /** Which way is down for a living thing (all zero for the world's own), and whether it clings to whatever face it walks onto. Alone, it gets no answer. */ down?: { id: number; way: [number, number, number]; cling: boolean }; /** The Cleave (#226, cleave.ts): everything the flat sheet through `eye` crosses comes apart along it. The sheet faces `normal` (up, so that what is above it is what slides); the stroke is the wedge from the eye that starts along `e1` and turns `theta` radians towards `e2`, and what it was drawn across within `reach` cells is cut through whole (bodies.rs `cleave_targets`); what is above goes the way of `slide`. Answered as a blast is (`released`), with nothing if this core cannot cleave. */ cleave?: { eye: [number, number, number]; normal: [number, number, number]; e1: [number, number, number]; e2: [number, number, number]; theta: number; reach: number; slide: [number, number, number] }; /** After a cleave, what was cut hangs in the air and is let go: moved on by the clock on the wall (seconds), whatever the world's own time does. Alone, it gets no answer. */ hang?: number; /** A loose body put at a place (its middle of mass, cells), turned so (a quaternion), going so (cells a second) and turning so (radians a second): time let go after it was wound back (rewind.ts). Alone, it gets no answer. */ pose?: { id: number; pos: [number, number, number]; rot: [number, number, number, number]; vel: [number, number, number]; spin: [number, number, number] }; /** Loose bodies within `radius` cells of `center` taken hold of, `max` of them at most, to be carried round it. Alone, it gets no answer. */ orbit?: { center: [number, number, number]; radius: number; max: number }; /** What is held is thrown: which way, and how fast (cells a second). Alone, it gets no answer. */ fling?: { dir: [number, number, number]; speed: number }; /** The sea (its top, cells, or null for none) and the rain (0 to 1) that loose bodies meet (#166). Alone, it gets no answer. */ env?: { sea: number | null; rain: number }; /** A weapon's work in the world (#166, combat-tools.ts): answered as a blast is (`released`), with what it cut, melted or set alight. */ combat?: Combat; /** A joint between two bodies (0: the world), known from here on by the page's own `handle` (so that a winch needs no answer). Alone, it gets no answer. */ joint?: Joint; /** A rope's winch (by the page's handle): cells a second, in if positive. Alone, it gets no answer. */ winch?: { handle: number; speed: number }; /** A joint let go (by the page's handle, #412): a grapple's oldest rope evicted, or its cables cleared. Alone, it gets no answer. */ removeJoint?: number; /** A person gone limp (#166, ragdoll-live.ts): their feet. The answer says the ragdoll's id (`ragdoll`), and nothing else. */ ragdoll?: [number, number, number]; /** A blow on a ragdoll's bone: its push (kg cells a second) and how much it cuts (0 none). Alone, it gets no answer. */ ragdollHit?: { id: number; bone: number; impulse: [number, number, number]; cut: number }; /** Enables autonomous PD survival reflexes on a live ragdoll owned by this mover (#601, #859). Alone, it gets no answer. */ ragdollEnableReflexes?: number; /** Triggers a PD blast-cover survival pose on a live ragdoll owned by this mover (#601, #859). Alone, it gets no answer. */ ragdollBlastCover?: { id: number; blastPos: [number, number, number]; intensity: number }; /** Latches a live ragdoll's forearm hand onto a world anchor (#601, #859). Alone, it gets no answer. */ ragdollGrab?: { id: number; hand: number; anchorPos: [number, number, number] }; /** Releases a latched forearm grab anchor on a live ragdoll (#601, #859). Alone, it gets no answer. */ ragdollReleaseGrab?: { id: number; hand: number }; /** Initiates dynamic prone/supine `GetUp` recovery on a live ragdoll owned by this mover (#601, #859). Alone, it gets no answer. */ ragdollStandUp?: number }
/**
 * The parts of an ask that the worker answers by itself and does only one of (#398): a blast, a release, a cleave, a
 * weapon, a ball, a repair, a birth (`spawn`, `figure`, `ragdoll`) or a step (`tick`). Orders (drive, kick, walk, ...), a fire
 * (`ignite`), edits and `hang` go with any of them and are done first.
 */
export type Primary = 'blast' | 'release' | 'cleave' | 'combat' | 'ball' | 'spawn' | 'figure' | 'ragdoll' | 'tick' | 'repair'
/**
 * What the page asks (#398, code-craft rule 12): any orders, and at most one primary, so that two of them in one ask
 * (`{ blast, ball }`) do not compile rather than one being quietly left undone.
 */
export type Ask = { [K in Primary]: Omit<AskFields, Exclude<Primary, K>> & { [P in Exclude<Primary, K>]?: never } }[Primary]
/** What `Ask` promises, held by `tsc` (#398): orders go with a primary; two primaries in one ask do not compile. */
type Holds<T extends true> = T
type Vec = [number, number, number]
export type AskTypeHolds = [
  Holds<{ kick: { id: number; speed: Vec }; blast: Vec; edit: Int32Array } extends Ask ? true : false>,
  Holds<{ blast: Vec; ball: { from: Vec; speed: Vec; radius: number; kind: number } } extends Ask ? false : true>,
  Holds<{ spawn: NonNullable<AskFields['spawn']>; tick: number } extends Ask ? false : true>,
]
/** Whether the page waits for an answer to this ask (#398): one with a primary, a fire or a hang. Orders and edits alone get none. */
const answered = (ask: Ask): boolean => ask.repair !== undefined || ask.tick !== undefined || ask.hang !== undefined || !!(ask.blast || ask.release || ask.cleave || ask.combat || ask.ball || ask.spawn || ask.figure || ask.ragdoll || ask.ignite)
/** A weapon's work (#166), each as the core's own call of that name takes it. */
export type Combat =
  | { op: 'carveSphere'; body: number; at: [number, number, number]; radius: number }
  | { op: 'carveCapsule'; body: number; a: [number, number, number]; b: [number, number, number]; radius: number }
  | { op: 'carvePlane'; body: number; at: [number, number, number]; normal: [number, number, number]; thick: number }
  | { op: 'ballistics'; caliber: number; from: [number, number, number]; dir: [number, number, number] }
  | { op: 'shockwave'; at: [number, number, number]; radius: number; pressure: number; shrapnel: number }
  | { op: 'beams'; from: [number, number, number]; dir: [number, number, number]; power: number; dt: number }
/** A joint (#166), as the core's `joints_add_*` take it: bodies `a` and `b` (0: the world). */
export type Joint = { handle: number } & (
  | { op: 'rope'; a: number; b: number; at: [number, number, number]; to: [number, number, number]; length: number; breaks: number }
  | { op: 'hinge'; a: number; b: number; at: [number, number, number]; axis: [number, number, number]; cell: [number, number, number] }
  | { op: 'fixed'; a: number; b: number; onA: [number, number, number]; onB: [number, number, number]; force: number; torque: number; yields: number; bends: number })
/**
 * The asks of #226 as whoever holds this worker would call them: each is one `Ask` posted (`cleave`, `hang`, `pose`,
 * `orbit`, `fling`). This module is the worker itself and the page takes only its types, so the page builds these.
 */
export interface CleaveAsks {
  cleave(eye: readonly [number, number, number], normal: readonly [number, number, number], e1: readonly [number, number, number], e2: readonly [number, number, number], theta: number, reach: number, slide: readonly [number, number, number]): void
  hangTick(realDt: number): void
  setPose(id: number, pos: readonly [number, number, number], rot: readonly [number, number, number, number], vel: readonly [number, number, number], spin: readonly [number, number, number]): void
  captureOrbit(center: readonly [number, number, number], radius: number, maxCount: number): void
  captureFling(dir: readonly [number, number, number], speed: number): void
}
/** What comes back: the core's words, how long it took, how many bodies still move and how many points it tried against the world. */
export interface Answer extends DisplayOutcome {
  /** Edit position used for these cuts, independent of FIFO completion. */
  displayThrough?: number
  /** The id of a vehicle whose repair the core accepted. */ repaired?: number; /** The asking world's age, as the ask said it. */ age?: number; words: Uint32Array<ArrayBuffer>; ms: number; bodies: number; tried: number; released: boolean; /** True only for real simulation step replies (`fallOn` ticks / hang steps, #330). */ step?: true; /** Simulation seconds the core actually advanced after its busy-world cap. */ steppedSeconds?: number; /** 120 Hz fixed physics substeps run during this step. */ steps?: number; /** How many cells are alight. */ burning: number; /** Whether water is flowing, or may. */ flowing: boolean; failed?: string; /** Truncated error stack (up to 2 KB) when `failed` was thrown as an Error (#392). */ stack?: string; /** Mover core `WebAssembly.Memory.buffer.byteLength` at answer time (#255). */ wasmBytes?: number; /** The id of the living thing a `spawn` made, 0 if it could not be. */ spawned?: number; /** The id of the person figure a `figure` ask made (#330), 0 if it could not be. */ figure?: number; /** The id of the ragdoll a `ragdoll` ask made (#166), 0 if it could not be: such an answer says nothing else. */ ragdoll?: number; /** The answer to a `cleave`. */ cleft?: true; /** How many cells the cut freed (#254), though most come loose in later answers. */ cleftCells?: number; /** What the Cleave still holds in the air or has yet to lift (#254): the page keeps sending `hang` while it is not 0. */ hanging?: number; /** Bodies asleep with nothing under them (#370): how many, and the first one's id and place. Asked when nothing is left awake, and twice a second while anything is; absent in between. None is the only right answer. */ asleepUnsupported?: { count: number; id: number; at: [number, number, number]; unjudged?: number } }

interface Core extends DisplayCore {
  bay_room(bytes: number): number
  bay_marks(): number
  memory: WebAssembly.Memory
  edits_room(words: number): number
  bodies_blast(x: number, y: number, z: number, radius: number, after: number, spark: number): number
  bodies_advance(dt: number): number
  bodies_last_dt?(): number
  bodies_last_steps?(): number
  bodies_flush?(): number
  bodies_words(): number
  bodies_count(): number
  bodies_tried(): number
  bodies_ignite(x: number, y: number, z: number, radius: number): number
  world_edit(after: number): void
  world_edit_transient?(after: number, group: number): void
  world_page_retires_edits?(): void
  world_retire_edits?(groupCount: number): void
  world_forget(): void
  world_podium?(on: number): void
  world_set_focus?(x: number, z: number): void
  world_memory_budget?(keeps: number): void
  /** Has the solver make again what it kept over a box of columns, and wake what sleeps there (#398). Missing from an older core. */
  world_regrow?(x0: number, z0: number, x1: number, z1: number): void
  world_budget?(tier: number, keeps: number, maxBodies: number, maxFires: number): void
  bodies_release(x: number, y: number, z: number, radius: number): number
  bodies_throw(x: number, y: number, z: number, vx: number, vy: number, vz: number, radius: number, kind: number): number
  bodies_burning(): number
  bodies_flowing(): number
  living_spawn(sx: number, sy: number, sz: number, x: number, y: number, z: number, take: number): number
  living_last(): number
  living_motor(id: number, count: number): number
  living_traits?(id: number, sport: number, heavy: number): number
  /** A whole car's mass (kg), middle of mass (its grid's cells) and moments (kg·m²), #1149: a mass or moment of 0, or a middle not finite, keeps what its cells give. */
  living_mass?(id: number, mass: number, cx: number, cy: number, cz: number, ix: number, iy: number, iz: number): number
  living_drive(id: number, go: number, turn: number, rise: number, roll: number, jump: number): number
  living_drive_aux?(id: number, boost: number, wetness: number, surfaceGrip: number): number
  living_repair(id: number): number
  living_keep?(id: number, on: number): number
  living_pilot(id: number, count: number, offset: number, speed: number): number
  living_follow(id: number, lead: number, gap: number): number
  living_wear?(id: number, wear: number): number
  living_end(id: number): number
  living_figure(x: number, y: number, z: number, wide: number, tall: number, deep: number): number
  living_walk(id: number, heading: number, go: number, side: number, rise: number, jump: number): number
  living_vanish(id: number): number
  living_ways(id: number, fall: number, climb: number): number
  living_kick(id: number, vx: number, vy: number, vz: number): number
  living_down(id: number, dx: number, dy: number, dz: number, cling: number): number
  living_place(id: number, x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number): number
  // The Cleave and what goes with it (#226). The cleave answers as a blast does: how many words it wrote. The hang
  // answers how many bodies still hang, and writes nothing: their places come with the step after it.
  bodies_cleave(ex: number, ey: number, ez: number, nx: number, ny: number, nz: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, theta: number, reach: number, sx: number, sy: number, sz: number): number
  bodies_hang_tick(realDt: number): number
  /** What the Cleave holds in the air or has yet to lift (#254): while not 0, the page keeps sending `hang`. Missing from an older core. */
  bodies_hanging?(): number
  /** How many bodies sleep with nothing under them (#370), and the first of them: its id (0) or place (1 to 3). */
  bodies_asleep_unsupported?(): number
  bodies_asleep_unsupported_at?(what: number): number
  /** The same of at most so many sleepers a call, going on from where the last stopped, and how many the last look could not judge. Missing from an older core. */
  bodies_asleep_unsupported_some?(most: number): number
  bodies_asleep_unjudged?(): number
  bodies_cleft_cells?(): number
  bodies_set_pose(id: number, x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number, vx: number, vy: number, vz: number, wx: number, wy: number, wz: number): number
  bodies_capture_orbit(x: number, y: number, z: number, radius: number, max: number): number
  bodies_capture_fling(dx: number, dy: number, dz: number, speed: number): number
  // The world that loose bodies meet, and what weapons do to it (#166). Each carve answers how many words it wrote;
  // the beam its segments, its words told by `bodies_said`.
  bodies_set_env(seaOn: number, seaY: number, rain: number): void
  bodies_carve_sphere(body: number, x: number, y: number, z: number, r: number): number
  bodies_carve_capsule(body: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number): number
  bodies_carve_plane(body: number, px: number, py: number, pz: number, nx: number, ny: number, nz: number, thick: number): number
  ballistics_fire(caliber: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): number
  shockwave_blast(x: number, y: number, z: number, radius: number, pressure: number, shrapnel: number): number
  beams_fire(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, power: number, dt: number): number
  bodies_said(): number
  joints_add_hinge(a: number, b: number, px: number, py: number, pz: number, ax: number, ay: number, az: number, wx: number, wy: number, wz: number): number
  joints_add_rope(a: number, b: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, maxLen: number, breakForce: number): number
  joints_set_winch(joint: number, speed: number): number
  joints_remove?(joint: number): number
  joints_add_fixed(a: number, b: number, lax: number, lay: number, laz: number, lbx: number, lby: number, lbz: number, breakForce: number, breakTorque: number, yieldTorque: number, breakBend: number): number
  ragdoll_spawn(x: number, y: number, z: number): number
  ragdoll_hit(id: number, bone: number, ix: number, iy: number, iz: number, cutEnergy: number): number
  ragdoll_enable_reflexes?(id: number): number
  ragdoll_blast_cover?(id: number, bx: number, by: number, bz: number, intensity: number): number
  ragdoll_try_grab?(id: number, handBone: number, ax: number, ay: number, az: number): number
  ragdoll_release_grab?(id: number, handBone: number): number
  ragdoll_stand_up?(id: number): number
}
/** The core's joint for each of the page's handles (#166): the page names a joint before the core has made it. */
const joints = new Map<number, number>()
/** A weapon's work, done: how many words it left at `bodies_words`. */
const fight = (core: Core, c: Combat): number => {
  switch (c.op) {
    case 'carveSphere': return core.bodies_carve_sphere(c.body, c.at[0], c.at[1], c.at[2], c.radius)
    case 'carveCapsule': return core.bodies_carve_capsule(c.body, c.a[0], c.a[1], c.a[2], c.b[0], c.b[1], c.b[2], c.radius)
    case 'carvePlane': return core.bodies_carve_plane(c.body, c.at[0], c.at[1], c.at[2], c.normal[0], c.normal[1], c.normal[2], c.thick)
    // (a shot and a blast's shock are moved on by the steps after, and tell what they do there)
    case 'ballistics': core.ballistics_fire(c.caliber, c.from[0], c.from[1], c.from[2], c.dir[0], c.dir[1], c.dir[2]); return 0
    case 'shockwave': core.shockwave_blast(c.at[0], c.at[1], c.at[2], c.radius, c.pressure, c.shrapnel); return 0
    case 'beams': core.beams_fire(c.from[0], c.from[1], c.from[2], c.dir[0], c.dir[1], c.dir[2], c.power, c.dt); return core.bodies_said()
  }
}
const join = (core: Core, j: Joint): number => {
  switch (j.op) {
    case 'rope': return core.joints_add_rope(j.a, j.b, j.at[0], j.at[1], j.at[2], j.to[0], j.to[1], j.to[2], j.length, j.breaks)
    case 'hinge': return core.joints_add_hinge(j.a, j.b, j.at[0], j.at[1], j.at[2], j.axis[0], j.axis[1], j.axis[2], j.cell[0], j.cell[1], j.cell[2])
    case 'fixed': return core.joints_add_fixed(j.a, j.b, j.onA[0], j.onA[1], j.onA[2], j.onB[0], j.onB[1], j.onB[2], j.force, j.torque, j.yields, j.bends)
  }
}
/**
 * A Bay tile taken by this core after the solver was asked about its place (#398 box 4): what it kept there (air, or a
 * coarser pack's ground) is made again from the tile, past its edge as far as a sector reaches, as the world's process
 * does (world.mjs `taken`), and what sleeps over it wakes to stand on it.
 */
setTaken((c, x0, z0, size) => (c as Core).world_regrow?.(x0 - 96, z0 - 96, x0 + size + 96, z0 + size + 96))
const reportMem = (core: Core): Core => { (self as unknown as Worker).postMessage({ wasmOnly: core.memory.buffer.byteLength }); return core }
/**
 * A core that will not open is reported by the next ask, whose `await ready` throws and posts `{ failed }` (#398):
 * the rejection is seen here as well only so that a boot that fails before any ask is not an unhandled rejection.
 */
const watched = (p: Promise<Core>): Promise<Core> => { p.catch(() => {}); return p }
let ready: Promise<Core> = watched(open<Core>(new URL('./core.wasm', import.meta.url).href).then(reportMem))
/** Explicit device tier, sector cache, body, and fire budget forwarded from main.ts so Rust never guesses tier from keeps (#255). */
type CoreBudget = { tier: number; keeps: number; maxBodies: number; maxFires: number; pageRetiresEdits?: boolean; shopWindows?: boolean }
let coreBudget: CoreBudget | null = null
let pendingDisplayHit: number | undefined
const displayChecks = new Map<number, { at: readonly [number, number, number]; radius: number; cursor: number }>()

function clearDisplayChecks() {
  pendingDisplayHit = undefined
  displayChecks.clear()
}

/** A receipt commits detached rows and the first unprocessed layer together.
 * Query only the bounded set of checks still outstanding on this worker. */
function displayOutcome(core: Core, ask: Ask): DisplayOutcome | undefined {
  // Consume untracked overflow on the call that produced it. A fuse
  // cannot abandon earlier player hits that were admitted successfully.
  const status = core.bodies_display_status!()
  const id = ask.displayHit
  const displayIncomplete = status === 2 ? id : undefined
  const at = ask.blast ?? ask.release
  if (status !== 2 && id !== undefined && at) {
    pendingDisplayHit = id
    if (displayChecks.size >= core.world_display_hit_limit!()) {
      const oldest = displayChecks.keys().next().value
      if (oldest !== undefined) displayChecks.delete(oldest)
    }
    displayChecks.set(id, { at, radius: ask.radius ?? (ask.release ? 1 : 0), cursor: ask.displayCursor ?? 0 })
  }
  if (status === 0 && pendingDisplayHit !== undefined) {
    const displayDone = pendingDisplayHit
    clearDisplayChecks()
    return { displayDone }
  }
  let displayProgress: DisplayOutcome['displayProgress']
  for (const [seq, check] of displayChecks) {
    const cursor = core.bodies_display_progress!(...check.at, check.radius, check.cursor)
    if (cursor === check.cursor) continue
    if (cursor === -1) displayChecks.delete(seq)
    else check.cursor = cursor
    displayProgress ??= []
    displayProgress.push([seq, cursor])
  }
  if (displayProgress || displayIncomplete !== undefined) return { displayProgress, displayIncomplete }
}
let podiumOn = false
let roadMarks: Uint8Array | null = null
function loadRoadMarks(core: Core): Core {
  if (roadMarks && !installMarks(core, roadMarks)) console.warn('Mover could not load road marks')
  return core
}
const applyBudget = (p: Promise<Core>): Promise<Core> => p.then((core) => {
  if (podiumOn) core.world_podium?.(1)
  if (coreBudget !== null) {
    if (coreBudget.shopWindows && !supportsDisplayCuts(core)) throw new Error('Mover cannot retain display damage')
    // Sync worker-side `bay.ts` tier caps (`HOLD.keep`, `DEVICE`) in case the mover started without `&tier=` (#544).
    // Phone mover only loads L0 ±110 m (<= 4 tiles) + 1 L1 tile under target, so clamp its worker LRU to `pageKeep` (`[4, 1, 0]`).
    if (typeof setBudgetTier === 'function') {
      setBudgetTier(
        coreBudget.tier === 2 ? 'phone' : coreBudget.tier === 1 ? 'tablet' : 'desktop',
        coreBudget.tier === 2 ? 'page' : 'worker',
      )
    }
    if (coreBudget.pageRetiresEdits) core.world_page_retires_edits?.()
    if (core.world_budget) core.world_budget(coreBudget.tier, coreBudget.keeps, coreBudget.maxBodies, coreBudget.maxFires)
    else core.world_memory_budget?.(coreBudget.keeps)
  }
  return reportMem(core)
})
/** In the Bay that comes in tiles (#373): initial/teleport tile gate (bounded so a stalled tile never deadlocks physics). */
let here: Promise<void> = Promise.resolve()
/** Last tile center told to this mover; nearby streaming updates run serialized and coalesced without overlapping `need()` pins (#544). */
let bayAt: [number, number] | null = null
/** The eye's last told ground velocity (cells a second, #651): off a phone, the tiles ahead of a fast eye are held too (bay.ts `near`). */
let bayVel: [number, number] | null = null
let bayLoading = false
let pendingBay: { target: [number, number]; onStart?: () => void; onDone?: () => void } | null = null
const loadBayFor = (core: Core, target: [number, number]) => {
  // On phones (`tier === 2`), L0 ±110 m (+9.6 m reach = 239.2 m < 250 m tile) guarantees <= 2x2 = 4 L0 packs
  // (never 3x3 = 9), and a single L1 tile under `target` prevents 2x2 = 4 L1 corner spikes so `wasmMover` stays flat (#255, #544).
  const load = coreBudget?.tier === 2
    ? Promise.all([
        need(core, target[0] - 1100, target[1] - 1100, target[0] + 1100, target[1] + 1100, 1, 8000),
        need(core, target[0], target[1], target[0] + 1, target[1] + 1, 16, 8000),
      ])
    : near(core, target[0], target[1], 8000, bayVel ?? undefined)
  return load.then(() => { reportMem(core) }).then(() => {}, () => {})
}
const pumpBay = (target: [number, number], gateMs?: number): Promise<void> => {
  // Superseding a queued pending target resolves its waiter so an older jump never hangs.
  if (pendingBay) {
    pendingBay.onStart?.()
    pendingBay.onDone?.()
  }
  let resolveGate: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | null = null
  const finishGate = () => {
    if (timer !== null) { clearTimeout(timer); timer = null }
    resolveGate?.()
    resolveGate = undefined
  }
  const gate = gateMs !== undefined
    ? new Promise<void>((r) => { resolveGate = r })
    : Promise.resolve()
  // Start the teleport wait budget only once this target actually begins loading, never eaten by a stale prior tile (#544).
  const onStart = gateMs !== undefined
    ? () => { if (resolveGate && timer === null) timer = setTimeout(finishGate, gateMs) }
    : undefined
  pendingBay = { target, onStart, onDone: finishGate }
  if (!bayLoading) {
    bayLoading = true
    void (async () => {
      try {
        while (pendingBay) {
          const job = pendingBay
          pendingBay = null
          job.onStart?.()
          try {
            const core = await ready
            await loadBayFor(core, job.target)
          } finally {
            job.onDone?.()
          }
        }
      } catch {
        if (pendingBay) {
          pendingBay.onStart?.()
          pendingBay.onDone?.()
          pendingBay = null
        }
      } finally {
        bayLoading = false
      }
    })()
  }
  return gate
}
/** A supported bottle is a decision too. Send the outcome and any cuts
 * together before the full reply, leaving its solver serials intact. */
export interface DisplayReceipt {
  age?: number
  displayThrough: number
  displayCuts: Uint32Array<ArrayBuffer>[]
  outcome: DisplayOutcome
}

function sendDisplayReceipt(words: Uint32Array<ArrayBuffer>, displayThrough: number, outcome?: DisplayOutcome, age?: number) {
  let displayCuts: DisplayReceipt['displayCuts'] | undefined
  for (let i = 0; i + 2 <= words.length;) {
    const end = i + 2 + words[i + 1]
    if (end > words.length) break
    if (words[i] === DISPLAY_CUT) (displayCuts ??= []).push(words.slice(i, end))
    i = end
  }
  if (displayCuts || outcome) {
    const receipt: DisplayReceipt = { age, displayThrough, displayCuts: displayCuts ?? [], outcome: outcome ?? {} }
    const worker = self as unknown as Worker
    worker.postMessage(receipt, receipt.displayCuts.map(cut => cut.buffer))
  }
}

const post = (answer: Answer, age?: number) => (self as unknown as Worker).postMessage(age === undefined ? answer : { ...answer, age }, [answer.words.buffer])

/** Serializes worker message handling in strict FIFO order so `{ forget: true }` never reorders behind later `{ bay }`/`{ spawn }` asks (#330). */
let queue: Promise<void> = Promise.resolve()
/**
 * Set once an ask has failed (#398): a trap leaves the core's `RefCell` borrowed, so every later call would trap too.
 * The worker says so once, then closes; the asks already queued behind the failure are let go unread, and the page
 * hires another (main.ts `loseMover`), which it tells the world again.
 */
let dead = false

export interface LandingGroundAsk {
  id: number
  x: number
  z: number
  radius: number
  reply: MessagePort
}

// A recovery probe runs alongside ordinary steps. Keep its tiles until the page's
// release arrives in the same FIFO as the figure or vehicle placement.
const landingPins = new Map<number, () => void>()
function finishLanding(id: number): void {
  landingPins.get(id)?.()
  landingPins.delete(id)
}
async function prepareLanding({ id, x, z, radius, reply }: LandingGroundAsk): Promise<void> {
  const pins: object[] = []
  let cancelled = false, settled = false, ok = false
  landingPins.set(id, () => { cancelled = true; if (settled) unpin(pins) })
  try {
    const core = await ready, lowX = x - radius, lowZ = z - radius, highX = x + radius + 1, highZ = z + radius + 1
    const why = await ground(core, lowX, lowZ, highX, highZ, 1, 2000, pins, 'staged')
    ok = !why && holds(core, lowX, lowZ, highX, highZ, 1)
  } catch { /* The page can retry without placing a body. */ }
  settled = true
  if (cancelled) unpin(pins)
  else if (!ok) finishLanding(id)
  reply.postMessage(ok && !cancelled)
  reply.close()
}

async function handle(data: Ask): Promise<void> {
  if (dead) return
  const podium = (data as unknown as { podium?: boolean }).podium
  if (typeof podium === 'boolean') {
    podiumOn = podium
    const core = await ready
    core.world_podium?.(podiumOn ? 1 : 0)
    return
  }
  const budget = (data as unknown as { budget?: number | CoreBudget }).budget
  if (typeof budget === 'number' && Number.isFinite(budget)) {
    coreBudget = { tier: 0, keeps: budget, maxBodies: 0, maxFires: 0 }
    ready = watched(applyBudget(ready))
    return
  }
  if (budget && typeof budget === 'object' && Number.isFinite(budget.keeps)) {
    coreBudget = budget
    ready = watched(applyBudget(ready))
    return
  }
  // The core built again (#264, main.ts `recore`): what is asked from here on is done by the new one, which knows
  // nothing yet: whoever sent this tells it the world's edits again and makes its bodies again.
  const recoreMsg = data as unknown as { core?: string; module?: WebAssembly.Module }
  if (recoreMsg.core || recoreMsg.module) {
    const prev = ready
    const next = recoreMsg.module
      ? open<Core>(recoreMsg.core ?? '', { module: recoreMsg.module })
      : open<Core>(recoreMsg.core!, { fresh: true })
    // Do not discard live stock or its solver if a replacement cannot keep
    // new cuts. The next queued hit must still reach the original instance.
    if (coreBudget?.shopWindows) {
      const candidate = await next.catch(() => null)
      if (!candidate || !supportsDisplayCuts(candidate)) {
        if (candidate) dropped(candidate)
        console.warn('Keeping the active mover because the replacement cannot retain display damage')
        return
      }
    }
    clearDisplayChecks()
    ready = watched(applyBudget(next).then(loadRoadMarks))
    void prev.then((c) => dropped(c), () => {})
    bayAt = null; if (pendingBay) { pendingBay.onStart?.(); pendingBay.onDone?.(); pendingBay = null } here = Promise.resolve(); joints.clear()
    return
  }
  const bay = (data as unknown as { bay?: [number, number] }).bay
  if (bay) {
    const vel = (data as unknown as { vel?: [number, number] }).vel
    bayVel = vel && Number.isFinite(vel[0]) && Number.isFinite(vel[1]) ? [vel[0], vel[1]] : null
    const jumped = !bayAt || Math.hypot(bay[0] - bayAt[0], bay[1] - bayAt[1]) > 1500
    bayAt = [bay[0], bay[1]]
    const focus = ready.then((core) => core.world_set_focus?.(Math.round(bay[0]), Math.round(bay[1])))
    const p = pumpBay([bay[0], bay[1]], jumped ? 3000 : undefined)
    if (jumped) here = p
    await focus.catch(() => {})
    return
  }
  const ask = data, t0 = performance.now(), released = !!ask.blast || !!ask.release || !!ask.cleave || !!ask.combat
  const isStep = !released && !ask.ball && !ask.ignite && (ask.tick !== undefined || ask.hang !== undefined)
  try {
    const core = await ready
    // Forgetting waits for the tiles of a jump too (#330): what is asked after it, a reset's cars, stands on them.
    // Do not wipe `pendingBay` here: Bay terrain packs are stateless geographic data, not world edits (#544).
    await here
    if (ask.forget) { clearDisplayChecks(); bayAt = null; here = Promise.resolve(); joints.clear(); core.world_forget(); return }
    if (ask.drive) {
      core.living_drive(ask.drive.id, ask.drive.go, ask.drive.turn, ask.drive.rise, ask.drive.roll ? 1 : 0, ask.drive.jump ? 1 : 0)
      // Every drive says whether boost is held (a drive without it means off, as in world.mjs); rain wetness is owned
      // by `bodies_set_env` (`rain_intensity`), while an omitted wetness or surface grip override goes as NaN (`drive_aux`, #307).
      core.living_drive_aux?.(ask.drive.id, ask.drive.boost ? 1 : 0, ask.drive.wetness ?? NaN, ask.drive.surfaceGrip ?? NaN)
    }
    if (ask.keep) core.living_keep?.(ask.keep.id, ask.keep.on ? 1 : 0)
    if (ask.end !== undefined) core.living_end(ask.end)
    if (ask.walk) core.living_walk(ask.walk.id, ask.walk.heading, ask.walk.go, ask.walk.side, ask.walk.rise, ask.walk.jump ? 1 : 0)
    if (ask.vanish !== undefined) core.living_vanish(ask.vanish)
    const motor = (id: number, numbers: Float32Array) => { const room = core.edits_room(numbers.length); wasmView(Float32Array, core.memory, room, numbers.length).set(numbers); return core.living_motor(id, numbers.length) }
    if (ask.motor) motor(ask.motor.id, ask.motor.numbers)
    if (ask.pilot) {
      const line = ask.pilot.line
      if (line?.length) wasmView(Float32Array, core.memory, core.edits_room(line.length), line.length).set(line)
      core.living_pilot(ask.pilot.id, line?.length ?? 0, ask.pilot.offset, ask.pilot.speed)
      if (ask.pilot.follow !== undefined) core.living_follow(ask.pilot.id, ask.pilot.follow?.lead ?? 0, ask.pilot.follow?.gap ?? -1)
    }
    if (ask.ways) core.living_ways(ask.ways.id, ask.ways.fall, ask.ways.climb)
    if (ask.down) core.living_down(ask.down.id, ask.down.way[0], ask.down.way[1], ask.down.way[2], ask.down.cling ? 1 : 0)
    if (ask.kick) core.living_kick(ask.kick.id, ask.kick.speed[0], ask.kick.speed[1], ask.kick.speed[2])
    if (ask.place) core.living_place(ask.place.id, ask.place.at[0], ask.place.at[1], ask.place.at[2], ask.place.rot[0], ask.place.rot[1], ask.place.rot[2], ask.place.rot[3])
    // The Cleave's own orders (#226): like a living thing's they are answered by the next step. What hangs is moved on
    // by the wall's clock, and the step it comes with (`tick`, or one of no time if it comes alone) tells where it is
    // now, so that it is seen to lift and tip while the world's own time all but stands.
    if (ask.hang !== undefined) core.bodies_hang_tick(ask.hang)
    if (ask.pose) { const { id, pos, rot, vel, spin } = ask.pose; core.bodies_set_pose(id, pos[0], pos[1], pos[2], rot[0], rot[1], rot[2], rot[3], vel[0], vel[1], vel[2], spin[0], spin[1], spin[2]) }
    if (ask.orbit) core.bodies_capture_orbit(ask.orbit.center[0], ask.orbit.center[1], ask.orbit.center[2], ask.orbit.radius, ask.orbit.max)
    if (ask.fling) core.bodies_capture_fling(ask.fling.dir[0], ask.fling.dir[1], ask.fling.dir[2], ask.fling.speed)
    // The world loose bodies meet, joints and blows on ragdolls (#166): answered by the next step too.
    if (ask.env) core.bodies_set_env(ask.env.sea === null ? 0 : 1, ask.env.sea ?? 0, ask.env.rain)
    if (ask.joint) { const id = join(core, ask.joint); if (id) joints.set(ask.joint.handle, id) }
    if (ask.winch) { const id = joints.get(ask.winch.handle); if (id) core.joints_set_winch(id, ask.winch.speed) }
    if (ask.removeJoint !== undefined) { const id = joints.get(ask.removeJoint); if (id !== undefined) { joints.delete(ask.removeJoint); core.joints_remove?.(id) } }
    if (ask.ragdollHit) { const h = ask.ragdollHit; core.ragdoll_hit(h.id, h.bone, h.impulse[0], h.impulse[1], h.impulse[2], h.cut) }
    if (ask.ragdollEnableReflexes !== undefined) core.ragdoll_enable_reflexes?.(ask.ragdollEnableReflexes)
    if (ask.ragdollBlastCover) { const c = ask.ragdollBlastCover; core.ragdoll_blast_cover?.(c.id, c.blastPos[0], c.blastPos[1], c.blastPos[2], c.intensity) }
    if (ask.ragdollGrab) { const g = ask.ragdollGrab; core.ragdoll_try_grab?.(g.id, g.hand, g.anchorPos[0], g.anchorPos[1], g.anchorPos[2]) }
    if (ask.ragdollReleaseGrab) { const g = ask.ragdollReleaseGrab; core.ragdoll_release_grab?.(g.id, g.hand) }
    if (ask.ragdollStandUp !== undefined) {
      // `ragdoll_release_grab` wakes a sleeping ragdoll (`active.stir()`) without altering grip when idle, ensuring `ragdoll_stand_up` is stepped (#859).
      core.ragdoll_release_grab?.(ask.ragdollStandUp, 4)
      core.ragdoll_stand_up?.(ask.ragdollStandUp)
    }
    if (ask.ignite) core.bodies_ignite(ask.ignite[0], ask.ignite[1], ask.ignite[2], ask.radius ?? 3)
    const rested = (ask.edit || ask.retireEdits) && core.bodies_count() === 0
    if (ask.edit?.length) writeCoreEdits(core, ask.edit, ask.after, ask.editGroup, ask.walkInShell)
    if (ask.retireEdits) retireCoreEdits(core, ask.retireEdits, ask.retireGroupCount ?? 0)
    // Orders and edits told on their own are answered by the next step. Everything else in the ask was done above, so
    // the one primary it may carry (`Ask`) is done below and answered: none is left undone for want of an answer (#398).
    if (!answered(ask)) {
      // An edit may leave the solver something to do where nothing moves (a pole it cut the foot of, #1450): the page,
      // which steps a world only while it is busy, is told that it is. (Where something moved already it steps anyway.)
      if (rested && core.bodies_count() > 0) post({ words: new Uint32Array(0), ms: performance.now() - t0, bodies: core.bodies_count(), tried: 0, released: false, burning: core.bodies_burning(), flowing: core.bodies_flowing() !== 0, wasmBytes: core.memory.buffer.byteLength }, ask.age)
      return
    }
    if (ask.ragdoll) {
      const ragdoll = core.ragdoll_spawn(ask.ragdoll[0], ask.ragdoll[1], ask.ragdoll[2])
      post({ words: new Uint32Array(0), ms: performance.now() - t0, bodies: core.bodies_count(), tried: 0, released: false, burning: core.bodies_burning(), flowing: core.bodies_flowing() !== 0, wasmBytes: core.memory.buffer.byteLength, ragdoll }, ask.age)
      return
    }
    if (ask.figure) {
      const { low, size } = ask.figure
      const n = core.living_figure(low[0], low[1], low[2], size[0], size[1], size[2]), at = core.bodies_words()
      const words = wasmView(Uint32Array, core.memory, at, n).slice(), figure = core.living_last()
      if (figure) motor(figure, ask.figure.motor)
      post({ words, ms: performance.now() - t0, bodies: core.bodies_count(), tried: 0, released: false, burning: core.bodies_burning(), flowing: core.bodies_flowing() !== 0, wasmBytes: core.memory.buffer.byteLength, figure }, ask.age)
      return
    }
    if (ask.spawn) {
      const { cells, size, low, take, motor } = ask.spawn
      // The room first, then the memory: making room may grow it.
      let room = core.edits_room(cells.length)
      wasmView(Int32Array, core.memory, room, cells.length).set(cells)
      const n = core.living_spawn(size[0], size[1], size[2], low[0], low[1], low[2], take ? 1 : 0), at = core.bodies_words()
      const words = wasmView(Uint32Array, core.memory, at, n).slice(), spawned = core.living_last()
      room = core.edits_room(motor.length)
      wasmView(Float32Array, core.memory, room, motor.length).set(motor)
      if (spawned) core.living_motor(spawned, motor.length)
      post({ words, ms: performance.now() - t0, bodies: core.bodies_count(), tried: 0, released: false, burning: core.bodies_burning(), flowing: core.bodies_flowing() !== 0, wasmBytes: core.memory.buffer.byteLength, spawned }, ask.age)
      return
    }
    const repaired = ask.repair !== undefined && core.living_repair(ask.repair) === 1 ? ask.repair : undefined
    if (ask.wear) core.living_wear?.(ask.wear.id, ask.wear.wear)
    const cleft = (c: NonNullable<Ask['cleave']>) => core.bodies_cleave(c.eye[0], c.eye[1], c.eye[2], c.normal[0], c.normal[1], c.normal[2], c.e1[0], c.e1[1], c.e1[2], c.e2[0], c.e2[1], c.e2[2], c.theta, c.reach, c.slide[0], c.slide[1], c.slide[2])
    const advanceOrFlush = (dt: number | undefined) => (dt !== undefined && dt > 0 ? core.bodies_advance(dt) : (core.bodies_flush ? core.bodies_flush() : core.bodies_advance(0)))
    if (ask.displayHit !== undefined && !coreBudget?.shopWindows) throw new Error('Display recovery requires a stocked solo mover')
    const n = ask.release && ask.displayHit !== undefined ? core.bodies_replay_display_blast!(...ask.release, ask.radius ?? 1, ask.displayCursor ?? 0)
      : ask.cleave ? cleft(ask.cleave) : ask.combat ? fight(core, ask.combat) : ask.ball ? core.bodies_throw(...ask.ball.from, ...ask.ball.speed, ask.ball.radius, ask.ball.kind) : ask.release ? core.bodies_release(ask.release[0], ask.release[1], ask.release[2], 0) : ask.blast ? core.bodies_blast(ask.blast[0], ask.blast[1], ask.blast[2], ask.radius ?? 0, ask.after ?? -1, ask.spark ? 1 : 0) : advanceOrFlush(ask.tick)
    // On phones an overlapping job can defer even a small release to a
    // later step. Only acknowledge the prefix whose cuts have all been sent.
    const displayThrough = ask.displayHit ?? ask.displayThrough
    const outcome = coreBudget?.shopWindows ? displayOutcome(core, ask) : undefined
    // The call first, then the memory: making bodies may have grown it.
    const words = wasmView(Uint32Array, core.memory, core.bodies_words(), n).slice()
    // Immediate chips and secondary collapses can both decide stock cuts,
    // even when there is no pending player hit to acknowledge.
    if (displayThrough !== undefined) sendDisplayReceipt(words, displayThrough, outcome, ask.age)
    const steppedSeconds = isStep ? core.bodies_last_dt?.() : undefined
    const steps = isStep ? core.bodies_last_steps?.() : undefined
    post({ words, ms: performance.now() - t0, bodies: core.bodies_count(), tried: core.bodies_tried(), released, repaired, ...(displayThrough !== undefined ? { displayThrough } : {}), ...outcome, ...(isStep ? { step: true as const, steppedSeconds, steps } : {}), burning: core.bodies_burning(), flowing: core.bodies_flowing() !== 0, wasmBytes: core.memory.buffer.byteLength, hanging: core.bodies_hanging?.() ?? 0, ...unsupported(core), ...(ask.cleave ? { cleft: true as const, cleftCells: core.bodies_cleft_cells?.() ?? 0 } : {}) }, ask.age)
  } catch (failed) {
    // Out of memory, most likely: the page is told, so that a device can report it.
    const stack = failed instanceof Error && failed.stack ? failed.stack.slice(0, 2048) : undefined
    // A birth that failed says 0 (#398): the page's waiters for it (living.ts, person.ts, ragdolls) are answered in
    // order, and the next birth's id does not go to the wrong one.
    dead = true
    post({ words: new Uint32Array(0), ms: performance.now() - t0, bodies: 0, tried: 0, released, ...(isStep ? { step: true as const } : {}), ...(ask.ragdoll ? { ragdoll: 0 } : {}), ...(ask.spawn ? { spawned: 0 } : {}), ...(ask.figure ? { figure: 0 } : {}), burning: 0, flowing: false, failed: String(failed), ...(stack ? { stack } : {}) }, ask.age)
    // After the answer, never before it: a closed worker posts nothing more, and answers no ping (bay.ts `share`).
    ;(self as unknown as { close?: () => void }).close?.()
  }
}

/** What sleeps with nothing under it (#370): asked of the core when `sleepWatch` says, all of it once as everything
 *  comes to rest and a few sleepers at most twice a second otherwise (sleep-watch.ts). */
const look = sleepWatch()
const unsupported = (core: Core): Pick<Answer, 'asleepUnsupported'> => {
  if (!core.bodies_asleep_unsupported) return {}
  const what = look(core.bodies_count() > 0, performance.now())
  if (!what) return {}
  const count = what === 'some' && core.bodies_asleep_unsupported_some ? core.bodies_asleep_unsupported_some(SLEEPERS_A_LOOK) : core.bodies_asleep_unsupported()
  const at = core.bodies_asleep_unsupported_at
  return { asleepUnsupported: { count, id: count && at ? at(0) : 0, at: count && at ? [at(1), at(2), at(3)] : [0, 0, 0], unjudged: core.bodies_asleep_unjudged?.() ?? 0 } }
}

self.onmessage = (e: MessageEvent<Ask | { roadMarks: Uint8Array } | { prepareLanding: LandingGroundAsk } | { finishLanding: number }>) => {
  const data = e.data
  if ('prepareLanding' in data) {
    void prepareLanding(data.prepareLanding)
    return
  }
  queue = queue.then(() => {
    if ('roadMarks' in data) {
      roadMarks = data.roadMarks
      ready = watched(ready.then(loadRoadMarks))
    } else if ('finishLanding' in data) finishLanding(data.finishLanding)
    else return handle(data)
  }).catch(() => {})
}
