// The worker that moves what has come loose (#146): one instance of the core, which holds the
// bodies and the world as they meet it. The page tells it of each blast, which answers with
// what the blast threw out and loosened, and then asks it every frame to move the bodies on. It answers in the core's own
// words (told.ts reads them). Everything is done in the order asked.
import { dropped, ground, holds, levels, owning, near, need, open, setBudgetTier, setTaken, unpin } from './bay.ts'
import { tellMass, tellMotor } from './living/motor.ts'
import { SLEEPERS_A_LOOK, sleepWatch } from './sleep-watch.ts'
import { stepBudget } from './step-budget.ts'
import { readStepWork, spin, type StepLaps, type StepStages } from './step-stats.ts'
import type { DisplayOutcome } from './edits.ts'
import { DISPLAY_CUT, type DisplayCore, installMarks, retireCoreEdits, supportsDisplayCuts, wasmView, writeCoreEdits } from './wasm.ts'
import { LIVING_DAMAGE_WORDS, unpackPhysicalDamage, type CoreHurt } from './vehicle-damage.ts'

declare const self: Pick<Worker, 'postMessage'> & { close(): void; onmessage: (e: MessageEvent<WorkerMessage>) => void }

import { actionOf, type Ask, type AttachmentSpawn, type Combat, type Joint, type WreckerAssemble } from './worker-messages.ts'
export type { Ask, AttachmentSpawn, Combat, Joint, Primary, WreckerAssemble } from './worker-messages.ts'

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
/** Where one ask's time in this worker went (ms), for the motion probe (#1924, pace-probe.ts). */
export interface MoverTiming {
  /** What was asked (worker-messages.ts `actionOf`): `tick`, `blast`, `release`, `orders` and so on. */
  kind: string
  /** The handler's own time, `readyMs`, `waitHereMs` and `supportMs` included. */
  ms: number
  /** From the ask being taken in to its turn. A synchronous call ahead of it keeps it from being taken in: not seen here. */
  queueWaitMs: number
  /** Waiting for the core itself (being made, or made again). */
  readyMs: number
  /** Waiting for the tiles of a jump (`here`). */
  waitHereMs: number
  /** How far (cells) the jump went whose tiles were waited for. Left out when none was, or it was the first place told. */
  bayJumpCells?: number
  /** In the brick-level structural check. Support work the solver does inside a step is not told apart from it. */
  supportMs: number
  /** What a step this slow spent its time on (`SLOW_STEP_MS` and over): step-stats.ts. */
  stages?: StepStages
  /** The slowest ask since the last answer that was slow and answered nothing itself (edits and orders alone). `keys`:
   *  what it asked for (worker-messages.ts `Ask`), without what only says how. */
  silent?: Omit<MoverTiming, 'queueWaitMs' | 'silent'> & { keys: string[] }
}
/** Fields of an ask that ask for nothing themselves. */
const ASK_HOW = new Set(['age', 'after', 'editGroup', 'walkInShell', 'retireGroupCount', 'radius', 'displayThrough', 'displayCursor'])
/** An ask this slow (ms) that posts no answer is told with the next. */
const SILENT_SLOW_MS = 30
/** A step this slow (ms) is told with its stages. */
const SLOW_STEP_MS = 30
let silent: MoverTiming['silent']

/** told.ts's tag for the cells a vehicle cut through: five words each, the body first. */
const PLOUGH = 19
/** How many cells each body cut through, by the answer's own words: `[id, cells]`. Read here, before the page has them:
 *  it lets the words' buffer go as soon as it has read them. */
function ploughedBy(words: Uint32Array): [number, number][] | undefined {
  let cuts: Map<number, number> | undefined
  for (let i = 0; i + 2 <= words.length;) {
    const end = i + 2 + words[i + 1]
    if (end > words.length) break
    if (words[i] === PLOUGH) for (let at = i + 2; at + 5 <= end; at += 5) (cuts ??= new Map()).set(words[at], (cuts.get(words[at]) ?? 0) + 1)
    i = end
  }
  return cuts && [...cuts]
}

/** What comes back: the core's words, how long it took, how many bodies still move and how many points it tried against the world. */
export interface Answer extends DisplayOutcome {
  /** In a shared world: the server's time of the step these places are of, the low 32 bits of its clock in ms. A server from before it says none. */
  stepAt?: number
  /** Where this ask's time went (`MoverTiming`). */
  timing?: MoverTiming
  /** The cells each body cut through (`[id, cells]`), when any did: a contact the strikes do not tell (#1924). */
  ploughed?: [number, number][]
  /** Interpolated MOVES for drawing. Gameplay reads the solver poses in words. */
  drawMoves?: Uint32Array<ArrayBuffer>
  /** Maximum seconds the next sample can advance with the current awake set. */
  poseHorizon?: number
  /** Edit position used for these cuts, independent of FIFO completion. */
  displayThrough?: number
  /** Phase 4B/4C (#1778): Authoritative 64-byte-strided `DynamicSbvDesc` words (`count * 16`) when `?brickmap=paged` is active. */
  sbvDescs?: Uint32Array<ArrayBuffer>
  /** Phase 4C (#1778): Authoritative f64 world positions (`count * 3` metres) sidecar for UTM-scale SBV rendering. */
  sbvPosF64?: Float64Array<ArrayBuffer>
  /** Phase 4B/4C (#1778): Batched settled SBV rubble runs (`[1, n, x0, x1, y, z, kind, ...]`) for `paged_stamp_rubble`. */
  rubbleStampWords?: Int32Array<ArrayBuffer>
  /** Phase 4C (#1778): Stable batch id for `rubbleStampWords` acknowledged via `{ ackRubbleStamp }`. */
  rubbleStampBatchId?: number
  /** Phase 4C (#1778): Count of owned solver `Ground` edits absorbed into batched SBV rubble since last answer (keeps page `heard` in lockstep). */
  rubbleStampSerials?: number
  /** Phase 4C (#1778): Cumulative domino crush intents emitted by Rust physics. */
  dominoCrushes?: number
  /** Phase 4B/4C: Returned `RegionHandle` id from `regionRegister` (0 if rejected). */
  regionHandle?: number
  /** Phase 4C: Returned breakaway support id from `breakawayRegister` (0 if rejected). */
  breakawayId?: number
  /** All enabled aircraft on a step. Blade phase is radians, clearance is cells below the skid plane
   * or null when no surface is found within 1024 cells. An empty list clears the last removed aircraft. */
  rotorcraft?: { id: number; rpm: number; phase: number; damaged: boolean; clearance: number | null; grounded: boolean }[]
  /** Reply to a non-boardable `spawnAttachment` ask (#2541): never sets `spawned`, so boom/ball attachments never enter the living spawn/seat reply queue. */
  attachment?: { handle: number; id: number }
  /** Reply to `wreckerAssemble` (#2541): `ok` indicates whether the core accepted all three bodies and created both joints. */
  wreckerAssembled?: { handle: number; ok: boolean; hinge: number; rope: number }
  /** World-space cable endpoints `[boomTip, ballAnchor]` (cells) per wrecking-ball rig handle (`null` if missing/stale/broken, #2541). */
  wreckerAnchors?: { handle: number; anchors: readonly [[number, number, number], [number, number, number]] | null }[]
  /** The id of a vehicle whose repair the core accepted. */ repaired?: number; /** How whole the panels, wheels and hull of the vehicles asked after are (`Ask.hurts`). */ hurts?: ({ id: number } & CoreHurt)[]; /** Live per-vehicle tire pressure/puncture/shredding updates streamed for tracked living vehicles (#2168). */ tires?: { id: number; pressure: [number, number, number, number]; punctured: number; shredded: number }[]; /** The asking world's age, as the ask said it. */ age?: number; words: Uint32Array<ArrayBuffer>; ms: number; bodies: number; tried: number; released: boolean; /** True only for real simulation step replies (`fallOn` ticks / hang steps, #330). */ step?: true; /** Simulation seconds the core actually advanced after its busy-world cap. */ steppedSeconds?: number; /** Simulation seconds the core dropped by capping this step (#2268). */ droppedSeconds?: number; /** Seconds between interpolated rigid poses, including the step cap and remainder. */ simDt?: number; /** 120 Hz fixed physics substeps run during this step. */ steps?: number; /** The longest stretch, in seconds of the world's time, for which the last walker given strength had no foot on anything, if it reached into this step: whole, with what of it came before (#2969). Only from a core that counts it. */ footless?: number; /** How many thin things the walker of this step's `Ask.smash` itself went through in it (#2969). Told only then, and only by a core that counts them. */ smashed?: number; /** How many cells are alight. */ burning: number; /** Whether water is flowing, or may. */ flowing: boolean; failed?: string; /** Truncated error stack (up to 2 KB) when `failed` was thrown as an Error (#392). */ stack?: string; /** Mover core `WebAssembly.Memory.buffer.byteLength` at answer time (#255). */ wasmBytes?: number; /** The id of the living thing a `spawn` made, 0 if it could not be. */ spawned?: number; /** The id of the person figure a `figure` ask made (#330), 0 if it could not be. */ figure?: number; /** The id of the ragdoll a `ragdoll` ask made (#166), 0 if it could not be: such an answer says nothing else. */ ragdoll?: number; /** The answer to a `cleave`. */ cleft?: true; /** How many cells the cut freed (#254), though most come loose in later answers. */ cleftCells?: number; /** What the Cleave still holds in the air or has yet to lift (#254): the page keeps sending `hang` while it is not 0. */ hanging?: number; /** Bodies asleep with nothing under them (#370): how many, and the first one's id and place. Asked when nothing is left awake, and twice a second while anything is; absent in between. None is the only right answer. */ asleepUnsupported?: { count: number; id: number; at: [number, number, number]; unjudged?: number } }

import type { CoreSubset } from './core-abi.d.ts'

type Core = DisplayCore & CoreSubset<
  | 'bay_room' | 'bay_marks' | 'edits_room' | 'bodies_blast' | 'bodies_advance'
  | 'bodies_words' | 'bodies_count' | 'bodies_tried' | 'bodies_ignite'
  | 'world_edit' | 'world_forget' | 'bodies_release' | 'bodies_throw'
  | 'bodies_burning' | 'bodies_flowing' | 'living_spawn' | 'living_last'
  | 'enable_rotorcraft' | 'drive_rotorcraft' | 'rotorcraft_telemetry'
  | 'living_motor' | 'living_drive' | 'living_repair' | 'living_pilot'
  | 'living_follow' | 'living_end' | 'living_figure' | 'living_walk'
  | 'living_vanish' | 'living_ways' | 'living_kick' | 'living_blast' | 'living_down'
  | 'living_place' | 'bodies_cleave' | 'bodies_hang_tick' | 'bodies_set_pose'
  | 'bodies_capture_orbit' | 'bodies_capture_fling' | 'bodies_set_env'
  | 'bodies_carve_sphere' | 'bodies_carve_capsule' | 'bodies_carve_plane'
  | 'ballistics_fire' | 'shockwave_blast' | 'beams_fire' | 'bodies_said'
  | 'joints_add_hinge' | 'joints_add_rope' | 'joints_set_winch'
  | 'joints_add_fixed' | 'ragdoll_spawn' | 'ragdoll_hit',
  | 'bodies_draw_moves' | 'bodies_pose_horizon'
  | 'bodies_last_dt' | 'bodies_last_dropped_dt' | 'bodies_last_pose_dt' | 'bodies_last_steps' | 'bodies_flush'
  | 'bodies_step_stats' | 'bodies_sector_builds'
  | 'world_edit_transient' | 'world_page_retires_edits' | 'world_retire_edits'
  | 'world_podium' | 'world_set_focus' | 'world_memory_budget' | 'world_regrow'
  | 'world_budget' | 'bodies_keep_settle_region' | 'living_traits' | 'living_mass' | 'living_drive_aux'
  | 'living_keep' | 'living_slides' | 'living_breaks' | 'living_smash' | 'living_refill' | 'living_wear' | 'living_puncture_tire' | 'living_damage_get' | 'living_damage_ptr' | 'bodies_hanging' | 'bodies_asleep_unsupported'
  | 'bodies_asleep_unsupported_at' | 'bodies_asleep_unsupported_some'
  | 'bodies_asleep_unjudged' | 'bodies_cleft_cells' | 'joints_remove'
  | 'ragdoll_enable_reflexes' | 'ragdoll_blast_cover' | 'ragdoll_try_grab'
  | 'ragdoll_release_grab' | 'ragdoll_stand_up' | 'ragdoll_bail' | 'ragdoll_remove' | 'bodies_drawn_cars' | 'ragdoll_spawn_drawn'
  | 'bay_furniture' | 'bay_furniture_told'
  | 'bay_furniture_lockstep' | 'bay_furniture_tile_ready'
  | 'bay_room' | 'world_rules_load'
  | 'paged_predict_blast' | 'paged_predict_ack' | 'paged_predict_rollback'
  | 'bodies_sbv_sync' | 'bodies_sbv_ptr' | 'bodies_sbv_count' | 'bodies_sbv_pos_f64_ptr'
  | 'bodies_set_sbv_rubble_batched' | 'bodies_sbv_tier_budget'
  | 'bodies_region_register' | 'bodies_region_detach' | 'bodies_region_queue_detach'
  | 'bodies_rubble_stamp_drain' | 'bodies_rubble_stamp_ptr'
  | 'bodies_rubble_stamp_batch_id' | 'bodies_rubble_stamp_ack' | 'bodies_rubble_stamp_serials'
  | 'bodies_structural_brick_check' | 'bodies_breakaway_register' | 'bodies_domino_crush_count'
  | 'assemble_wrecker' | 'wrecker_last_hinge' | 'wrecker_last_rope'
  | 'wrecker_slew' | 'wrecker_stop' | 'wrecker_remove'
  | 'wrecker_rope_anchors_world' | 'wrecker_rope_anchors_ptr'
> & {
  /** How many things someone on foot has gone through by their own strength (#2969). Not in every core yet. */
  living_smashed?: (id: number) => number
  living_footless?: (id: number) => number
  living_rupture?: (id: number, on: number) => number
}
/** The core's joint for each of the page's handles (#166): the page names a joint before the core has made it. */
const joints = new Map<number, number>()
/** Assembled wrecking-ball rigs keyed by page handle (#2541): cleared on world reset (`forget`) or core swap. */
interface WreckerEntry { chassis: number; boom: number; ball: number; hinge: number; rope: number }
const wreckers = new Map<number, WreckerEntry>()
const validU32Id = (n: number): boolean => Number.isInteger(n) && n > 0 && n <= 0xffff_ffff
const rotorcraftIds = new Set<number>()
function enableRotorcraft(core: Core, id: number): void {
  if (validU32Id(id) && core.enable_rotorcraft(id) === 1) rotorcraftIds.add(id)
}
function readRotorcraft(core: Core): Answer['rotorcraft'] {
  if (!rotorcraftIds.size) return
  const snapshot: NonNullable<Answer['rotorcraft']> = []
  for (const id of rotorcraftIds) {
    const ptr = core.rotorcraft_telemetry(id)
    if (!ptr) {
      rotorcraftIds.delete(id)
      continue
    }
    // The next read reuses the same five floats.
    const v = wasmView(Float32Array, core.memory, ptr, 5)
    snapshot.push({ id, rpm: v[0], phase: v[1], damaged: v[2] !== 0, clearance: v[3] < 0 ? null : v[3], grounded: v[4] !== 0 })
  }
  return snapshot
}
const readWreckerAnchors = (core: Core, handle: number): { handle: number; anchors: readonly [[number, number, number], [number, number, number]] | null } => {
  const rig = wreckers.get(handle)
  if (!rig || !core.wrecker_rope_anchors_world || !core.wrecker_rope_anchors_ptr) return { handle, anchors: null }
  if (core.wrecker_rope_anchors_world(rig.rope) !== 1) return { handle, anchors: null }
  const v = wasmView(Float32Array, core.memory, core.wrecker_rope_anchors_ptr(), 6)
  return { handle, anchors: [[v[0], v[1], v[2]], [v[3], v[4], v[5]]] }
}
/** Living vehicle body ids with active tire punctures/shredding streamed back to the page (#2168). */
const tireTracked = new Set<number>()
/** The vehicles whose damage the page has asked after since the last step. */
const hurtAsked = new Set<number>()
/** Who was last given strength (`Ask.smash`): how long they are off their feet is told from then on. */
let strong = 0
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
type TileCore = CoreSubset<never, 'world_regrow' | 'bay_furniture' | 'bay_furniture_told'>
function isTileCore(c: object): c is TileCore {
  return 'memory' in c && c.memory instanceof WebAssembly.Memory &&
    (!('world_regrow' in c) || typeof c.world_regrow === 'function') &&
    (!('bay_furniture' in c) || typeof c.bay_furniture === 'function') &&
    (!('bay_furniture_told' in c) || typeof c.bay_furniture_told === 'function')
}
/**
 * A Bay tile taken by this core after the solver was asked about its place (#398 box 4): what it kept there (air, or a
 * coarser pack's ground) is made again from the tile, past its edge as far as a sector reaches, as the world's process
 * does (world.ts `taken`), and what sleeps over it wakes to stand on it.
 */
setTaken((core, x0, z0, size) => {
  if (!isTileCore(core)) return
  core.world_regrow?.(x0 - 96, z0 - 96, x0 + size + 96, z0 + size + 96)
  if (!core.bay_furniture || !core.bay_furniture_told) return
  const n = core.bay_furniture(x0, z0, size)
  if (!n) return
  const words = wasmView(Int32Array, core.memory, core.bay_furniture_told(), n * 8).slice()
  self.postMessage({ furnitureTile: `${x0 / size}_${z0 / size}`, words }, [words.buffer])
})
const reportMem = (core: Core): Core => { self.postMessage({ wasmOnly: core.memory.buffer.byteLength }); return core }
/**
 * A core that will not open is reported by the next ask, whose `await ready` throws and posts `{ failed }` (#398):
 * the rejection is seen here as well only so that a boot that fails before any ask is not an unhandled rejection.
 */
const watched = (p: Promise<Core>): Promise<Core> => { p.catch(() => {}); return p }
let ready: Promise<Core> = watched(open<Core>(new URL('./core.wasm', import.meta.url).href).then(reportMem))
/** Explicit device tier, sector cache, body, and fire budget forwarded from main.ts so Rust never guesses tier from keeps (#255). */
type CoreBudget = { tier: number; keeps: number; maxBodies: number; maxFires: number; pageRetiresEdits?: boolean; shopWindows?: boolean; pagedMode?: boolean }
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
  if (!core.bodies_display_status || !core.world_display_hit_limit || !core.bodies_display_progress) throw new Error('Missing display status')
  const status = core.bodies_display_status()
  const id = ask.displayHit
  const displayIncomplete = status === 2 ? id : undefined
  const at = ask.blast ?? ask.release
  if (status !== 2 && id !== undefined && at) {
    pendingDisplayHit = id
    if (displayChecks.size >= core.world_display_hit_limit()) {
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
    const cursor = core.bodies_display_progress(...check.at, check.radius, check.cursor)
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
let lockstepCfg: { on: boolean; tileSize: number } | null = null
const readyFurnitureTiles = new Set<string>()
function applyFurnitureLockstep(core: Core): Core {
  if (lockstepCfg) {
    core.bay_furniture_lockstep?.(lockstepCfg.on ? 1 : 0, lockstepCfg.tileSize)
    if (lockstepCfg.on) {
      for (const key of readyFurnitureTiles) {
        const u = key.indexOf('_')
        if (u > 0) core.bay_furniture_tile_ready?.(Number(key.slice(0, u)), Number(key.slice(u + 1)), 1)
      }
    }
  }
  return core
}
function loadRoadMarks(core: Core): Core {
  if (roadMarks && !installMarks(core, roadMarks)) console.warn('Mover could not load road marks')
  return core
}
let rubbleStampInflightId = 0
function applyPagedConfig(core: Core): void {
  const paged = coreBudget?.pagedMode ? 1 : 0
  core.bodies_set_sbv_rubble_batched?.(paged)
  core.bodies_sbv_tier_budget?.(paged)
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
    // A desktop's blasts and fires gather into one region the size of a `SETTLE` box: made now, not mid-fight (#1924).
    core.bodies_keep_settle_region?.(coreBudget.tier === 0 ? 1 : 0)
    applyPagedConfig(core)
  }
  applyFurnitureLockstep(core)
  return reportMem(core)
})
/** In the Bay that comes in tiles (#373): initial/teleport tile gate (bounded so a stalled tile never deadlocks physics). */
let here: Promise<void> = Promise.resolve()
/** How far (cells) the jump behind each open gate went (`MoverTiming.bayJumpCells`). */
const jumpOf = new WeakMap<Promise<void>, number>()
/** Last tile center told to this mover; nearby streaming updates run serialized and coalesced without overlapping `need()` pins (#544). */
let bayAt: [number, number] | null = null
/** The eye's last told ground velocity (cells a second, #651): off a phone, the tiles ahead of a fast eye are held too (bay.ts `near`). */
let bayVel: [number, number] | null = null
let branchTargets: number[] = []
let bayLoading = false
let pendingBay: { target: [number, number]; onStart?: () => void; onDone?: () => void } | null = null
const loadBayFor = (core: Core, target: [number, number]) => {
  // Pin the nearest four collision tiles. Inset the 96-cell border added by keysOf.
  const side = levels()[0]?.size ?? 2500
  const cx = Math.round(target[0] / side) * side, cz = Math.round(target[1] / side) * side
  const r = side - 96
  owning(core, [[cx - r, cz - r, cx + r, cz + r]])
  const skirt = need(core, cx - r, cz - r, cx + r, cz + r, 1, 8000)
  const extras = []
  if (coreBudget?.tier !== 2) for (let i = 0; i < branchTargets.length; i += 2) {
    const x = branchTargets[i], z = branchTargets[i + 1]
    extras.push(need(core, x, z, x + 1, z + 1, 1, 8000))
  }
  const load = coreBudget?.tier === 2
    ? need(core, target[0], target[1], target[0] + 1, target[1] + 1, 16, 8000)
    : near(core, target[0], target[1], 8000, bayVel ?? undefined)
  return Promise.all([load, skirt, ...extras]).then(() => { reportMem(core) }).then(() => {}, () => {})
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
    self.postMessage(receipt, receipt.displayCuts.map(cut => cut.buffer))
  }
}

const post = (answer: Answer, age?: number) => {
  const transfer: Transferable[] = [answer.words.buffer]
  if (answer.drawMoves) transfer.push(answer.drawMoves.buffer)
  if (answer.sbvDescs) transfer.push(answer.sbvDescs.buffer)
  if (answer.sbvPosF64) transfer.push(answer.sbvPosF64.buffer)
  if (answer.rubbleStampWords) transfer.push(answer.rubbleStampWords.buffer)
  self.postMessage(age === undefined ? answer : { ...answer, age }, transfer)
}

/** Phase 4C (#1778): Extracts authoritative 4B `DynamicSbvDesc` + f64 positions + identified cross-worker rubble stamp batch when `?brickmap=paged` is active. */
const collectPagedSbv = (core: Core): Pick<Answer, 'sbvDescs' | 'sbvPosF64' | 'rubbleStampWords' | 'rubbleStampBatchId' | 'rubbleStampSerials' | 'dominoCrushes'> => {
  if (!coreBudget?.pagedMode || !core.bodies_sbv_sync || !core.bodies_sbv_ptr) return {}
  const out: Pick<Answer, 'sbvDescs' | 'sbvPosF64' | 'rubbleStampWords' | 'rubbleStampBatchId' | 'rubbleStampSerials' | 'dominoCrushes'> = {}
  const sbvCount = core.bodies_sbv_sync()
  // Always emit `sbvDescs` (empty array when 0) so `physics-bridge.ts` distinguishes an explicit
  // empty SBV sync from replies like `spawn`/`figure`/`ragdoll` that omit `sbvDescs`.
  if (sbvCount > 0) {
    out.sbvDescs = wasmView(Uint32Array, core.memory, core.bodies_sbv_ptr(), sbvCount * 16).slice()
    if (core.bodies_sbv_pos_f64_ptr) {
      out.sbvPosF64 = wasmView(Float64Array, core.memory, core.bodies_sbv_pos_f64_ptr(), sbvCount * 3).slice()
    }
  } else {
    out.sbvDescs = new Uint32Array(0)
  }
  if (core.bodies_rubble_stamp_serials) {
    const serials = core.bodies_rubble_stamp_serials()
    if (serials > 0) out.rubbleStampSerials = serials
  }
  // Only dispatch one identified <= 256-sector rubble batch at a time until acknowledged via `{ ackRubbleStamp }`.
  if (rubbleStampInflightId === 0 && core.bodies_rubble_stamp_drain && core.bodies_rubble_stamp_ptr) {
    const nWords = core.bodies_rubble_stamp_drain()
    if (nWords > 2) {
      const batchId = core.bodies_rubble_stamp_batch_id?.() ?? 0
      if (batchId > 0) {
        rubbleStampInflightId = batchId
        out.rubbleStampBatchId = batchId
        out.rubbleStampWords = wasmView(Int32Array, core.memory, core.bodies_rubble_stamp_ptr(), nWords).slice()
      }
    }
  }
  if (core.bodies_domino_crush_count) {
    const crushes = core.bodies_domino_crush_count()
    if (crushes > 0) out.dominoCrushes = crushes
  }
  return out
}

/** Serializes worker message handling in strict FIFO order so `{ forget: true }` never reorders behind later `{ bay }`/`{ spawn }` asks (#330). */
let queue: Promise<void> = Promise.resolve()
const pace = stepBudget()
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

type MoverMessage = Ask
  | { podium: boolean }
  | { budget: number | CoreBudget }
  | { core: string; module?: WebAssembly.Module }
  | { core?: string; module: WebAssembly.Module }
  | { bayReady: { id: number; x: number; z: number; vel?: [number, number]; timeoutMs?: number } }
  | { bay: [number, number]; branches?: number[]; vel?: [number, number] }

async function handle(data: MoverMessage, received: number): Promise<void> {
  if (dead) return
  if ('podium' in data) {
    if (podiumOn !== data.podium) rotorcraftIds.clear()
    podiumOn = data.podium
    rubbleStampInflightId = 0
    const core = await ready
    core.world_podium?.(podiumOn ? 1 : 0)
    applyPagedConfig(core)
    return
  }
  if ('budget' in data) {
    const { budget } = data
    if (!Number.isFinite(typeof budget === 'number' ? budget : budget.keeps)) return
    coreBudget = typeof budget === 'number' ? { tier: 0, keeps: budget, maxBodies: 0, maxFires: 0 } : budget
    ready = watched(applyBudget(ready))
    return
  }
  // The core built again (#264, main.ts `recore`): what is asked from here on is done by the new one, which knows
  // nothing yet: whoever sent this tells it the world's edits again and makes its bodies again.
  if ('module' in data || 'core' in data) {
    const prev = ready
    const next = data.module
      ? open<Core>(data.core ?? '', { module: data.module })
      : open<Core>(data.core ?? '', { fresh: true })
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
    rubbleStampInflightId = 0
    ready = watched(applyBudget(next).then(loadRoadMarks))
    void prev.then((c) => dropped(c), () => {})
    branchTargets = []; bayAt = null; if (pendingBay) { pendingBay.onStart?.(); pendingBay.onDone?.(); pendingBay = null } here = Promise.resolve(); joints.clear(); wreckers.clear(); tireTracked.clear(); rotorcraftIds.clear()
    return
  }
  if ('bayReady' in data) {
    branchTargets = []
    const { id, x, z, vel, timeoutMs } = data.bayReady
    bayVel = vel && Number.isFinite(vel[0]) && Number.isFinite(vel[1]) ? [vel[0], vel[1]] : null
    bayAt = [x, z]
    let ok = false
    try {
      const core = await ready
      core.world_set_focus?.(Math.round(x), Math.round(z))
      const p = pumpBay([x, z], Math.max(1000, timeoutMs ?? 15_000))
      here = p
      await p
      const r = coreBudget?.tier === 2 ? 1000 : 2000
      ok = holds(core, x - r, z - r, x + r, z + r, 1)
    } catch {
      ok = false
    }
    self.postMessage({ bayReady: id, ok })
    return
  }
  if ('bay' in data) {
    const { bay, vel } = data
    branchTargets = data.branches ?? []
    bayVel = vel && Number.isFinite(vel[0]) && Number.isFinite(vel[1]) ? [vel[0], vel[1]] : null
    const went = bayAt ? Math.hypot(bay[0] - bayAt[0], bay[1] - bayAt[1]) : null, jumped = went === null || went > 1500
    bayAt = [bay[0], bay[1]]
    const focus = ready.then((core) => core.world_set_focus?.(Math.round(bay[0]), Math.round(bay[1])))
    const p = pumpBay([bay[0], bay[1]], jumped ? 3000 : undefined)
    if (jumped) {
      here = p
      if (went !== null) { jumpOf.set(p, Math.round(went)); void p.then(() => jumpOf.delete(p)) }
    }
    await focus.catch(() => {})
    return
  }
  const ask = data, t0 = performance.now(), released = !!ask.blast || !!ask.release || !!ask.cleave || !!ask.combat
  const isStep = !released && !ask.ball && !ask.ignite && (ask.tick !== undefined || ask.hang !== undefined)
  let kind = 'unknown', readyMs = 0, waitHereMs = 0, supportMs = 0, bayJumpCells: number | undefined
  const spent = () => ({ kind, ms: performance.now() - t0, readyMs, waitHereMs, supportMs, ...(bayJumpCells === undefined ? {} : { bayJumpCells }) })
  let stages: StepStages | undefined
  const timing = (): MoverTiming => {
    const told: MoverTiming = { ...spent(), queueWaitMs: t0 - received, ...(stages ? { stages } : {}), ...(silent ? { silent } : {}) }
    // (the spin that rates the thread is the probe's own time, not the ask's)
    if (stages) told.ms -= stages.spinMs
    silent = undefined
    return told
  }
  const reply = (answer: Answer) => post({ ...answer, timing: timing() }, ask.age)
  const supported = <T>(check: () => T): T => { const from = performance.now(), out = check(); supportMs += performance.now() - from; return out }
  try {
    const action = actionOf(ask)
    kind = action.kind
    const core = await ready
    /** Somebody goes limp: in the pose they were last drawn in, or standing. Their id. */
    const fallen = ([x, y, z, yaw, drawn]: Extract<typeof action, { kind: 'ragdoll' }>['value']) => {
      if (!drawn || !core.ragdoll_spawn_drawn) return core.ragdoll_spawn(x, y, z, yaw)
      // The room first, then the memory: making room may grow it.
      const room = core.edits_room(drawn.length)
      wasmView(Float32Array, core.memory, room, drawn.length).set(drawn)
      return core.ragdoll_spawn_drawn(x, y, z, yaw, drawn.length)
    }
    // Forgetting waits for the tiles of a jump too (#330): what is asked after it, a reset's cars, stands on them.
    // Do not wipe `pendingBay` here: Bay terrain packs are stateless geographic data, not world edits (#544).
    const waitFrom = performance.now()
    readyMs = waitFrom - t0
    bayJumpCells = jumpOf.get(here)
    await here
    waitHereMs = performance.now() - waitFrom
    // Where a step's time goes (#1924): a lap a stretch of the handler, kept only if the step proves slow.
    const laps: StepLaps = { ordersMs: 0, stepWasmMs: 0, wordsMs: 0, displayMs: 0, poseCopyMs: 0, countMs: 0, lookMs: 0, sbvMs: 0 }
    const memoryFrom = core.memory.buffer.byteLength, buildsFrom = core.bodies_sector_builds?.() ?? 0
    let lappedAt = performance.now(), lappedSupport = supportMs
    const lap = (name: keyof StepLaps) => {
      const now = performance.now()
      laps[name] += now - lappedAt - (supportMs - lappedSupport)
      lappedAt = now
      lappedSupport = supportMs
    }
    if (action.kind === 'forget') { clearDisplayChecks(); rubbleStampInflightId = 0; branchTargets = []; bayAt = null; here = Promise.resolve(); joints.clear(); wreckers.clear(); tireTracked.clear(); rotorcraftIds.clear(); strong = 0; core.world_forget(); applyPagedConfig(core); return }
    if (ask.drive) {
      core.living_drive(ask.drive.id, ask.drive.go, ask.drive.turn, ask.drive.rise, ask.drive.roll ? 1 : 0, ask.drive.jump ? 1 : 0)
      // Every drive says whether boost is held (a drive without it means off, as in world.ts); rain wetness is owned
      // by `bodies_set_env` (`rain_intensity`), while an omitted wetness or surface grip override goes as NaN (`drive_aux`, #307).
      core.living_drive_aux?.(ask.drive.id, ask.drive.boost ? 1 : 0, ask.drive.wetness ?? NaN, ask.drive.surfaceGrip ?? NaN)
    }
    if (ask.refill) core.living_refill?.(ask.refill.id, ask.refill.share)
    if (ask.keep) core.living_keep?.(ask.keep.id, ask.keep.on ? 1 : 0)
    if (ask.slides) core.living_slides?.(ask.slides.id, ask.slides.on ? 1 : 0)
    if (ask.breaks) core.living_breaks?.(ask.breaks.id, ask.breaks.on ? 1 : 0)
    if (ask.weigh) tellMass(core, ask.weigh.id, ask.weigh.mass)
    if (ask.end !== undefined) core.living_end(ask.end)
    if (ask.walk) core.living_walk(ask.walk.id, ask.walk.heading, ask.walk.go, ask.walk.side, ask.walk.rise, ask.walk.jump ? 1 : 0)
    if (ask.vanish !== undefined) { tireTracked.delete(ask.vanish); core.living_vanish(ask.vanish) }
    const motor = (id: number, numbers: Float32Array) => tellMotor(core, id, numbers)
    if (ask.motor) motor(ask.motor.id, ask.motor.numbers)
    if (ask.enableRotorcraft !== undefined) enableRotorcraft(core, ask.enableRotorcraft)
    if (ask.driveRotorcraft) {
      const { id, collective, forward, lateral, yaw } = ask.driveRotorcraft
      if (validU32Id(id)) core.drive_rotorcraft(id, collective, forward, lateral, yaw)
    }
    if (ask.pilot) {
      const line = ask.pilot.line
      if (line?.length) wasmView(Float32Array, core.memory, core.edits_room(line.length), line.length).set(line)
      core.living_pilot(ask.pilot.id, line?.length ?? 0, ask.pilot.offset, ask.pilot.speed)
      if (ask.pilot.follow !== undefined) core.living_follow(ask.pilot.id, ask.pilot.follow?.lead ?? 0, ask.pilot.follow?.gap ?? -1)
    }
    if (ask.ways) core.living_ways(ask.ways.id, ask.ways.fall, ask.ways.climb)
    if (ask.down) core.living_down(ask.down.id, ask.down.way[0], ask.down.way[1], ask.down.way[2], ask.down.cling ? 1 : 0)
    if (ask.kick) core.living_kick(ask.kick.id, ask.kick.speed[0], ask.kick.speed[1], ask.kick.speed[2])
    if (ask.hurts) for (const id of ask.hurts) hurtAsked.add(id)
    if (ask.punctureTire && core.living_puncture_tire?.(ask.punctureTire.id, ask.punctureTire.wheel) === 1) {
      tireTracked.add(ask.punctureTire.id)
    }
    if (ask.place) core.living_place(ask.place.id, ask.place.at[0], ask.place.at[1], ask.place.at[2], ask.place.rot[0], ask.place.rot[1], ask.place.rot[2], ask.place.rot[3])
    if (ask.blasted) core.living_blast(ask.blasted.id, ask.blasted.at[0], ask.blasted.at[1], ask.blasted.at[2], ask.blasted.radius)
    // The Cleave's own orders (#226): like a living thing's they are answered by the next step. What hangs is moved on
    // by the wall's clock, and the step it comes with (`tick`, or one of no time if it comes alone) tells where it is
    // now, so that it is seen to lift and tip while the world's own time all but stands.
    if (ask.hang !== undefined) core.bodies_hang_tick(ask.hang)
    if (ask.pose) { const { id, pos, rot, vel, spin } = ask.pose; core.bodies_set_pose(id, pos[0], pos[1], pos[2], rot[0], rot[1], rot[2], rot[3], vel[0], vel[1], vel[2], spin[0], spin[1], spin[2]) }
    if (ask.orbit) core.bodies_capture_orbit(ask.orbit.center[0], ask.orbit.center[1], ask.orbit.center[2], ask.orbit.radius, ask.orbit.max)
    if (ask.fling) core.bodies_capture_fling(ask.fling.dir[0], ask.fling.dir[1], ask.fling.dir[2], ask.fling.speed)
    // The world loose bodies meet, joints and blows on ragdolls (#166): answered by the next step too.
    if (ask.env) core.bodies_set_env(ask.env.sea === null ? 0 : 1, ask.env.sea ?? 0, ask.env.rain)
    if (ask.cars) {
      const words = ask.cars
      if (words.length) wasmView(Float32Array, core.memory, core.edits_room(words.length), words.length).set(words)
      core.bodies_drawn_cars?.(words.length)
    }
    if (ask.joint) { const id = join(core, ask.joint); if (id) joints.set(ask.joint.handle, id) }
    if (ask.winch) { const id = joints.get(ask.winch.handle); if (id) core.joints_set_winch(id, ask.winch.speed) }
    if (ask.removeJoint !== undefined) { const id = joints.get(ask.removeJoint); if (id !== undefined) { joints.delete(ask.removeJoint); core.joints_remove?.(id) } }
    const wreckerWasIdle = (ask.wreckerSlew || ask.wreckerRemove) && core.bodies_count() === 0
    let wreckerAssembled: Answer['wreckerAssembled']
    if (ask.wreckerAssemble) {
      const w = ask.wreckerAssemble
      const validHandle = Number.isInteger(w.handle) && w.handle > 0 && !wreckers.has(w.handle)
      const validIds = validU32Id(w.chassis) && validU32Id(w.boom) && validU32Id(w.ball)
      let ok = false, hinge = 0, rope = 0
      if (validHandle && validIds && core.assemble_wrecker && core.wrecker_last_hinge && core.wrecker_last_rope) {
        if (core.assemble_wrecker(
          w.chassis, w.boom, w.ball,
          w.hingePivot[0], w.hingePivot[1], w.hingePivot[2],
          w.boomTip[0], w.boomTip[1], w.boomTip[2],
          w.ballAnchor[0], w.ballAnchor[1], w.ballAnchor[2],
          w.ropeLen,
        ) === 1) {
          hinge = core.wrecker_last_hinge()
          rope = core.wrecker_last_rope()
          if (hinge > 0 && rope > 0) {
            wreckers.set(w.handle, { chassis: w.chassis, boom: w.boom, ball: w.ball, hinge, rope })
            ok = true
          }
        }
      }
      wreckerAssembled = { handle: w.handle, ok, hinge, rope }
    }
    if (ask.wreckerSlew) {
      const rig = wreckers.get(ask.wreckerSlew.handle)
      if (rig) core.wrecker_slew?.(rig.hinge, ask.wreckerSlew.command)
    }
    if (ask.wreckerStop !== undefined) {
      const rig = wreckers.get(ask.wreckerStop)
      if (rig) core.wrecker_stop?.(rig.chassis, rig.boom, rig.ball, rig.hinge, rig.rope)
    }
    if (ask.wreckerRemove) {
      const rig = wreckers.get(ask.wreckerRemove.handle)
      if (rig) {
        wreckers.delete(ask.wreckerRemove.handle)
        core.wrecker_remove?.(rig.chassis, rig.boom, rig.ball, rig.hinge, rig.rope, ask.wreckerRemove.removeBodies ? 1 : 0)
      }
    }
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
    if (ask.ragdollRemove !== undefined) core.ragdoll_remove?.(ask.ragdollRemove)
    if (ask.ignite) core.bodies_ignite(ask.ignite[0], ask.ignite[1], ask.ignite[2], ask.radius ?? 3)
    if (ask.predictBlast) core.paged_predict_blast?.(ask.predictBlast.intent, ask.predictBlast.at[0], ask.predictBlast.at[1], ask.predictBlast.at[2], ask.predictBlast.radius)
    if (ask.rollbackPredict !== undefined) core.paged_predict_rollback?.(ask.rollbackPredict)
    if (ask.ackRubbleStamp !== undefined) {
      if (ask.ackRubbleStamp > 0) {
        core.bodies_rubble_stamp_ack?.(ask.ackRubbleStamp)
        if (rubbleStampInflightId === ask.ackRubbleStamp) rubbleStampInflightId = 0
      } else {
        rubbleStampInflightId = 0
      }
    }
    // Sample idle state BEFORE mutating/detaching so the first regionDetach or structuralBrickCheck wakes the page!
    const rested = wreckerWasIdle || ((ask.edit || ask.retireEdits || ask.regionDetach || ask.structuralBrickCheck) && core.bodies_count() === 0)
    let queuedDetach = false
    let regionHandle: number | undefined
    let breakawayId: number | undefined
    if (ask.regionRegister && core.bodies_region_register) {
      const { cells, size, low, poolRoot } = ask.regionRegister
      const room = core.edits_room(cells.length)
      wasmView(Int32Array, core.memory, room, cells.length).set(cells)
      regionHandle = core.bodies_region_register(poolRoot, low[0], low[1], low[2], size[0], size[1], size[2], 0)
    }
    if (ask.regionDetach) {
      const { handle, vel = [0, 0, 0], spin = [0, 0, 0], queued } = ask.regionDetach
      if (queued) queuedDetach = core.bodies_region_queue_detach?.(handle, vel[0], vel[1], vel[2], spin[0], spin[1], spin[2]) === 1
      else core.bodies_region_detach?.(handle, vel[0], vel[1], vel[2], spin[0], spin[1], spin[2])
    }
    if (ask.structuralBrickCheck && core.bodies_structural_brick_check) {
      const { low, dims } = ask.structuralBrickCheck
      supported(() => core.bodies_structural_brick_check?.(low[0], low[1], low[2], dims[0], dims[1], dims[2]))
    }
    if (ask.breakawayRegister && core.bodies_breakaway_register) {
      const { lo, hi, shearDip = 0.08, triggerRegion = 0 } = ask.breakawayRegister
      breakawayId = core.bodies_breakaway_register(lo[0], lo[1], lo[2], hi[0], hi[1], hi[2], shearDip, triggerRegion)
    }
    if (ask.edit?.length) writeCoreEdits(core, ask.edit, ask.after, ask.editGroup, ask.walkInShell)
    if (ask.retireEdits) retireCoreEdits(core, ask.retireEdits, ask.retireGroupCount ?? 0)
    // Orders and edits told on their own are answered by the next step. Everything else in the ask was done above, so
    // the one primary it may carry (`Ask`) is done below and answered: none is left undone for want of an answer (#398).
    if (action.kind === 'orders' && ask.hang === undefined && !ask.ignite) {
      const wreckerAnchors = ask.wreckerAnchors !== undefined ? [readWreckerAnchors(core, ask.wreckerAnchors)] : undefined
      if (ask.regionRegister || ask.breakawayRegister || wreckerAssembled !== undefined || wreckerAnchors !== undefined) {
        reply({ words: new Uint32Array(0), ms: performance.now() - t0, bodies: core.bodies_count(), tried: 0, released: false, burning: core.bodies_burning(), flowing: core.bodies_flowing() !== 0, wasmBytes: core.memory.buffer.byteLength, ...(regionHandle !== undefined ? { regionHandle } : {}), ...(breakawayId !== undefined ? { breakawayId } : {}), ...(wreckerAssembled !== undefined ? { wreckerAssembled } : {}), ...(wreckerAnchors !== undefined ? { wreckerAnchors } : {}), ...(coreBudget?.pagedMode ? collectPagedSbv(core) : {}) })
        return
      }
      if (ask.ackPredict !== undefined) core.paged_predict_ack?.(ask.ackPredict)
      // An edit may leave the solver something to do where nothing moves (a pole it cut the foot of, #1450): the page,
      // which steps a world only while it is busy, is told that it is. Also dispatch any remaining overflow or refused
      // rubble stamp batch immediately after an `ackRubbleStamp` so an idle solver never strands pending rubble (#1778).
      // An accepted detach needs a step even if the core counts only spawned bodies.
      const busy = rested ? Math.max(core.bodies_count(), Number(queuedDetach)) : 0
      const pagedSbv = (ask.ackRubbleStamp !== undefined || busy > 0)
        ? collectPagedSbv(core)
        : undefined
      if (busy > 0 || pagedSbv?.rubbleStampWords) {
        reply({ words: new Uint32Array(0), ms: performance.now() - t0, bodies: busy || core.bodies_count(), tried: 0, released: false, burning: core.bodies_burning(), flowing: core.bodies_flowing() !== 0, wasmBytes: core.memory.buffer.byteLength, ...(regionHandle !== undefined ? { regionHandle } : {}), ...(breakawayId !== undefined ? { breakawayId } : {}), ...pagedSbv })
      } else {
        const took = spent()
        if (took.ms >= SILENT_SLOW_MS && !(silent && silent.ms >= took.ms)) silent = { ...took, keys: Object.keys(ask).filter((k) => ask[k as keyof Ask] !== undefined && !ASK_HOW.has(k)) }
      }
      return
    }
    if (action.kind === 'ragdoll' || action.kind === 'bail') {
      const b = action.kind === 'bail' ? action.value : null
      const ragdoll = b ? core.ragdoll_bail?.(b.car, ...b.off, b.yaw, ...b.push) ?? 0
        : action.kind === 'ragdoll' ? fallen(action.value) : 0
      reply({ words: new Uint32Array(0), ms: performance.now() - t0, bodies: core.bodies_count(), tried: 0, released: false, burning: core.bodies_burning(), flowing: core.bodies_flowing() !== 0, wasmBytes: core.memory.buffer.byteLength, ragdoll })
      return
    }
    if (action.kind === 'figure') {
      const { low, size } = action.value
      const n = core.living_figure(low[0], low[1], low[2], size[0], size[1], size[2]), at = core.bodies_words()
      const words = wasmView(Uint32Array, core.memory, at, n).slice(), figure = core.living_last()
      if (figure) motor(figure, action.value.motor)
      reply({ words, ms: performance.now() - t0, bodies: core.bodies_count(), tried: 0, released: false, burning: core.bodies_burning(), flowing: core.bodies_flowing() !== 0, wasmBytes: core.memory.buffer.byteLength, figure })
      return
    }
    if (action.kind === 'spawn') {
      const { cells, size, low, take, motor, mass } = action.value
      // The room first, then the memory: making room may grow it.
      const room = core.edits_room(cells.length)
      wasmView(Int32Array, core.memory, room, cells.length).set(cells)
      const n = core.living_spawn(size[0], size[1], size[2], low[0], low[1], low[2], take ? 1 : 0), at = core.bodies_words()
      const words = wasmView(Uint32Array, core.memory, at, n).slice(), spawned = core.living_last()
      if (spawned) {
        const fitted = tellMotor(core, spawned, motor)
        if (fitted && action.value.rotorcraft === true) enableRotorcraft(core, spawned)
        tellMass(core, spawned, mass)
      }
      reply({ words, ms: performance.now() - t0, bodies: core.bodies_count(), tried: 0, released: false, burning: core.bodies_burning(), flowing: core.bodies_flowing() !== 0, wasmBytes: core.memory.buffer.byteLength, spawned })
      return
    }
    if (action.kind === 'spawnAttachment') {
      const { handle, cells, size, low, take, motor, mass } = action.value
      const room = core.edits_room(cells.length)
      wasmView(Int32Array, core.memory, room, cells.length).set(cells)
      const n = core.living_spawn(size[0], size[1], size[2], low[0], low[1], low[2], take ? 1 : 0), at = core.bodies_words()
      const words = wasmView(Uint32Array, core.memory, at, n).slice(), id = core.living_last()
      if (id) {
        if (motor) tellMotor(core, id, motor)
        tellMass(core, id, mass)
      }
      reply({ words, ms: performance.now() - t0, bodies: core.bodies_count(), tried: 0, released: false, burning: core.bodies_burning(), flowing: core.bodies_flowing() !== 0, wasmBytes: core.memory.buffer.byteLength, attachment: { handle, id }, ...(wreckerAssembled !== undefined ? { wreckerAssembled } : {}) })
      return
    }
    const repaired = ask.repair !== undefined && core.living_repair(ask.repair) === 1 ? ask.repair : undefined
    if (ask.wear) core.living_wear?.(ask.wear.id, ask.wear.wear)
    const cleft = (c: NonNullable<Ask['cleave']>) => core.bodies_cleave(c.eye[0], c.eye[1], c.eye[2], c.normal[0], c.normal[1], c.normal[2], c.e1[0], c.e1[1], c.e1[2], c.e2[0], c.e2[1], c.e2[2], c.theta, c.reach, c.slide[0], c.slide[1], c.slide[2])
    const advanceOrFlush = (dt: number | undefined) => (dt !== undefined && dt > 0 ? core.bodies_advance(dt) : (core.bodies_flush ? core.bodies_flush() : core.bodies_advance(0)))
    if (ask.displayHit !== undefined && !coreBudget?.shopWindows) throw new Error('Display recovery requires a stocked solo mover')
    let n: number, smashed: number | undefined, footless: number | undefined
    lap('ordersMs')
    switch (action.kind) {
      case 'release':
        if (ask.displayHit === undefined) n = core.bodies_release(...action.value, 0)
        else {
          if (!core.bodies_replay_display_blast) throw new Error('Missing display recovery')
          n = core.bodies_replay_display_blast(...action.value, ask.radius ?? 1, ask.displayCursor ?? 0)
        }
        break
      case 'cleave': n = cleft(action.value); break
      case 'combat': n = fight(core, action.value); break
      case 'ball': {
        const { from, speed, radius, kind } = action.value
        n = core.bodies_throw(...from, ...speed, radius, kind)
        break
      }
      case 'blast': n = core.bodies_blast(...action.value, ask.radius ?? 0, ask.after ?? -1, ask.spark ? 1 : 0); break
      case 'tick': {
        // Only a desktop's core takes a tenth of a second whatever it costs: the others' caps are their own (`step_budget`).
        const bounded = coreBudget?.tier === 0 && action.value !== undefined && action.value > 0
        const from = performance.now()
        const had = ask.smash && core.living_smashed?.(ask.smash.id)
        if (ask.smash) core.living_smash?.(ask.smash.id, ask.smash.mass)
        if (ask.smash?.rupture) core.living_rupture?.(ask.smash.id, 1)
        n = advanceOrFlush(bounded ? Math.min(action.value, pace.most()) : action.value)
        // (It never outlives the step it came with.)
        if (ask.smash) core.living_smash?.(ask.smash.id, 0)
        if (ask.smash && had !== undefined) smashed = Math.max(0, (core.living_smashed?.(ask.smash.id) ?? had) - had)
        // (In a step down they are given none, and how long it takes is asked all the same.)
        if (ask.smash) strong = ask.smash.id
        if (strong) footless = core.living_footless?.(strong)
        if (bounded) pace.took(core.bodies_last_steps?.() ?? 0, performance.now() - from)
        break
      }
      case 'repair':
      case 'orders': n = advanceOrFlush(undefined); break
      default: action satisfies never; throw new Error('Unknown mover command')
    }
    lap('stepWasmMs')
    // Copy primary blast/action output BEFORE running any secondary brick-level structural check so
    // `bodies_structural_brick_check` never overwrites blast words, then flush and append any detached
    // structural words cleanly without leaving `out_pending` stale for the next tick (#1778).
    let words = wasmView(Uint32Array, core.memory, core.bodies_words(), n).slice()
    if (coreBudget?.pagedMode && ask.blast && (ask.radius ?? 0) >= 6 && (ask.radius ?? 0) <= 24 && core.bodies_structural_brick_check) {
      const [bx, by, bz] = ask.blast
      // Enclose the blast plus an intact brick on each side. The largest
      // crop is 16³ bricks, the structural solver's 4096-brick limit.
      const half = Math.ceil((ask.radius ?? 0) / 4) + 2
      const side = 2 * half
      const low = (c: number) => (Math.floor(c / 4) - half) * 4
      const detached = supported(() => core.bodies_structural_brick_check?.(low(bx), low(by), low(bz), side, side, side) ?? 0)
      if (detached > 0) {
        const extraLen = core.bodies_flush ? core.bodies_flush() : 0
        if (extraLen > 0) {
          const extra = wasmView(Uint32Array, core.memory, core.bodies_words(), extraLen)
          const merged = new Uint32Array(words.length + extra.length)
          merged.set(words, 0)
          merged.set(extra, words.length)
          words = merged
        }
      }
    }
    if (ask.ackPredict !== undefined) core.paged_predict_ack?.(ask.ackPredict)
    lap('wordsMs')
    // On phones an overlapping job can defer even a small release to a
    // later step. Only acknowledge the prefix whose cuts have all been sent.
    const displayThrough = ask.displayHit ?? ask.displayThrough
    const outcome = coreBudget?.shopWindows ? displayOutcome(core, ask) : undefined
    // Immediate chips and secondary collapses can both decide stock cuts,
    // even when there is no pending player hit to acknowledge.
    if (displayThrough !== undefined) sendDisplayReceipt(words, displayThrough, outcome, ask.age)
    lap('displayMs')
    const steppedSeconds = isStep ? core.bodies_last_dt?.() : undefined
    const drawAt = isStep && core.bodies_draw_moves?.()
    const drawMoves = drawAt ? wasmView(Uint32Array, core.memory, drawAt, 2 + wasmView(Uint32Array, core.memory, drawAt, 2)[1]).slice() : undefined
    // (The next step goes on no further than it may: drawn past there, what moves would come back.)
    const horizon = isStep ? core.bodies_pose_horizon?.() : undefined
    const poseHorizon = horizon !== undefined && coreBudget?.tier === 0 ? Math.min(horizon, pace.most()) : horizon
    const droppedSeconds = isStep ? core.bodies_last_dropped_dt?.() : undefined
    const simDt = isStep ? core.bodies_last_pose_dt?.() : undefined
    const steps = isStep ? core.bodies_last_steps?.() : undefined
    const rotorcraft = isStep ? readRotorcraft(core) : undefined
    const ploughed = ploughedBy(words)
    lap('poseCopyMs')
    const ms = performance.now() - t0, bodies = core.bodies_count(), tried = core.bodies_tried()
    const burning = core.bodies_burning(), flowing = core.bodies_flowing() !== 0, wasmBytes = core.memory.buffer.byteLength, hanging = core.bodies_hanging?.() ?? 0
    lap('countMs')
    const looked = unsupported(core)
    const cleftCells = ask.cleave ? core.bodies_cleft_cells?.() ?? 0 : 0
    lap('lookMs')
    const paged = collectPagedSbv(core)
    lap('sbvMs')
    let tires: Answer['tires']
    if (repaired !== undefined && tireTracked.delete(repaired)) {
      (tires ??= []).push({ id: repaired, pressure: [1, 1, 1, 1], punctured: 0, shredded: 0 })
    }
    if (tireTracked.size > 0 && core.living_damage_get && core.living_damage_ptr) {
      for (const id of [...tireTracked]) {
        const len = core.living_damage_get(id)
        if (len < LIVING_DAMAGE_WORDS) {
          tireTracked.delete(id)
          continue
        }
        const phys = unpackPhysicalDamage(wasmView(Uint32Array, core.memory, core.living_damage_ptr(), len))
        if (!phys) continue
        ;(tires ??= []).push({
          id,
          pressure: [...phys.tire_pressure],
          punctured: phys.tire_punctured,
          shredded: phys.tire_shredded,
        })
        if (phys.tire_punctured === 0 && phys.tire_shredded === 0 && phys.tire_pressure.every((p) => p >= 0.999)) {
          tireTracked.delete(id)
        }
      }
    }
    let hurts: Answer['hurts']
    if (isStep && hurtAsked.size && core.living_damage_get && core.living_damage_ptr) {
      for (const id of hurtAsked) {
        const len = core.living_damage_get(id)
        const phys = len < LIVING_DAMAGE_WORDS ? null : unpackPhysicalDamage(wasmView(Uint32Array, core.memory, core.living_damage_ptr(), len))
        if (phys) (hurts ??= []).push({ id, wheel_health: phys.wheel_health, panel_health: phys.panel_health, hull_crush: phys.hull_crush })
      }
      hurtAsked.clear()
    }
    let wreckerAnchors: Answer['wreckerAnchors']
    if ((isStep && wreckers.size > 0) || ask.wreckerAnchors !== undefined) {
      const handles = isStep ? [...wreckers.keys()] : []
      if (ask.wreckerAnchors !== undefined && !handles.includes(ask.wreckerAnchors)) handles.push(ask.wreckerAnchors)
      if (handles.length > 0) wreckerAnchors = handles.map((h) => readWreckerAnchors(core, h))
    }
    if (performance.now() - t0 >= SLOW_STEP_MS) {
      // The core counts a step that moved time on, and a blast, release, cut, shot or throw (`Bodies::counted`, #1924).
      // A flush (orders, repair) counts nothing: what the core then holds is an earlier call's.
      const counted = action.kind === 'tick' ? action.value !== undefined && action.value > 0 : action.kind === 'blast' || action.kind === 'release' || action.kind === 'cleave' || action.kind === 'combat' || action.kind === 'ball'
      const work = counted && core.bodies_step_stats ? readStepWork(core.memory, core.bodies_step_stats()) : undefined
      stages = { ...laps, ...(work ? { work } : {}), sectorBuilds: ((core.bodies_sector_builds?.() ?? 0) - buildsFrom) >>> 0, grownBytes: core.memory.buffer.byteLength - memoryFrom, ...spin() }
    }
    reply({ words, ...(ploughed ? { ploughed } : {}), ms, bodies, tried, released, repaired, ...(tires ? { tires } : {}), ...(hurts ? { hurts } : {}), ...(rotorcraft ? { rotorcraft } : {}), ...(displayThrough !== undefined ? { displayThrough } : {}), ...outcome, ...(isStep ? { step: true as const, steppedSeconds, ...(droppedSeconds ? { droppedSeconds } : {}), simDt, steps, drawMoves, poseHorizon } : {}), ...(smashed !== undefined ? { smashed } : {}), ...(footless !== undefined ? { footless: footless / 120 } : {}), burning, flowing, wasmBytes, hanging, ...looked, ...(ask.cleave ? { cleft: true as const, cleftCells } : {}), ...(regionHandle !== undefined ? { regionHandle } : {}), ...(breakawayId !== undefined ? { breakawayId } : {}), ...(wreckerAssembled !== undefined ? { wreckerAssembled } : {}), ...(wreckerAnchors !== undefined ? { wreckerAnchors } : {}), ...paged })
  } catch (failed) {
    // Out of memory, most likely: the page is told, so that a device can report it.
    const stack = failed instanceof Error && failed.stack ? failed.stack.slice(0, 2048) : undefined
    // A birth that failed says 0 (#398): the page's waiters for it (living.ts, person.ts, ragdolls) are answered in
    // order, and the next birth's id does not go to the wrong one.
    dead = true
    reply({ words: new Uint32Array(0), ms: performance.now() - t0, bodies: 0, tried: 0, released, ...(isStep ? { step: true as const } : {}), ...(ask.ragdoll || ask.bail ? { ragdoll: 0 } : {}), ...(ask.spawn ? { spawned: 0 } : {}), ...(ask.spawnAttachment ? { attachment: { handle: ask.spawnAttachment.handle, id: 0 } } : {}), ...(ask.figure ? { figure: 0 } : {}), ...(ask.regionRegister ? { regionHandle: 0 } : {}), ...(ask.breakawayRegister ? { breakawayId: 0 } : {}), ...(ask.wreckerAssemble ? { wreckerAssembled: { handle: ask.wreckerAssemble.handle, ok: false, hinge: 0, rope: 0 } } : {}), ...(ask.wreckerAnchors !== undefined ? { wreckerAnchors: [{ handle: ask.wreckerAnchors, anchors: null }] } : {}), burning: 0, flowing: false, failed: String(failed), ...(stack ? { stack } : {}) })
    // After the answer, never before it: a closed worker posts nothing more, and answers no ping (bay.ts `share`).
    self.close?.()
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

type WorkerMessage = MoverMessage | { roadMarks: Uint8Array } | { rules: ArrayBuffer } | { prepareLanding: LandingGroundAsk } | { finishLanding: number } | { furnitureLockstep: { on: boolean; tileSize: number } } | { furnitureReady: { tiles: [number, number, number][] } }

self.onmessage = (e) => {
  const data = e.data
  if ('prepareLanding' in data) {
    void prepareLanding(data.prepareLanding)
    return
  }
  const received = performance.now()
  queue = queue.then(async () => {
    if ('roadMarks' in data) {
      roadMarks = data.roadMarks
      ready = watched(ready.then(loadRoadMarks))
    } else if ('rules' in data) {
      const core = await ready
      if (core.bay_room && core.world_rules_load) {
        const bytes = new Uint8Array(data.rules)
        const at = core.bay_room(bytes.byteLength)
        if (at) {
          wasmView(Uint8Array, core.memory, at, bytes.byteLength).set(bytes)
          if (core.world_rules_load() < 0) console.warn('mover: live place rules pack rejected by core')
        }
      }
    } else if ('furnitureLockstep' in data) {
      lockstepCfg = data.furnitureLockstep
      if (!lockstepCfg.on) readyFurnitureTiles.clear()
      const core = await ready
      applyFurnitureLockstep(core)
    } else if ('furnitureReady' in data) {
      const core = await ready
      for (const [tx, tz, on] of data.furnitureReady.tiles) {
        const key = `${tx}_${tz}`
        if (on) readyFurnitureTiles.add(key); else readyFurnitureTiles.delete(key)
        core.bay_furniture_tile_ready?.(tx, tz, on ? 1 : 0)
      }
    } else if ('finishLanding' in data) finishLanding(data.finishLanding)
    else return handle(data, received)
  }).catch(() => {})
}
