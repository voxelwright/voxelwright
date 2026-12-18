// The frame-pace microscope (#704): for every drawn frame, how long since the last one, what the main thread spent
// it on, which GPU passes ran, and what happened, kept in a ring of the last 3,600 frames an agent can read.
//
//   ?pace=1        turns it on (main.ts `paceProbe.start`). Off, every hook is one boolean test and nothing is allocated.
//   Studio         the extension `pace` offers `status`, `dump` and `reset` (MCP `game_ext_pace_*`); the dump is
//                  what scripts/frame-pace.mjs reads and judges with `analysePace` below (one copy of the math).
//
// What a frame records (all in milliseconds unless named otherwise):
//   presentDtMs    the delta between this frame's `requestAnimationFrame` timestamp and the last drawn frame's. It is
//                  not a present: Chrome gives the page no present time for a WebGPU canvas. The rAF timestamp is
//                  the frame's vsync-aligned begin time, so it measures when the page was let draw, at the display's
//                  own rate (a lock at 30 on a 120 Hz panel is every fourth refresh).
//   targetMs       the interval the frame pacer locks to (features/pacing.ts `interval`: a whole number of refreshes,
//                  30.3 ms for Quality on 165 Hz), 0 when every refresh is drawn.
//   refreshMs      the display's refresh period the pacer measured from every rAF timestamp, drawn or let go by
//                  (perf-mode.ts `createRefreshMeter`): what the analyser counts vsyncs in. A clean lock's own
//                  intervals hold no shorter period (every one is 5 refreshes), so this column is what says it.
//   simSteps       fixed sim steps the frame ran (perf-mode.ts `createFixedStep`).
//   CPU buckets    from main.ts's per-frame `laps` (see `CPU_BUCKETS`), plus `gapMs`: from the end of the last
//                  drawn frame's work to the start of this one (idle waiting for vsync, and every other task: worker
//                  messages, GC, far tiles uploaded in their message handlers).
//   GPU buckets    what each bucket's passes took on the GPU, read from main.ts's frame clock: the one owner of
//                  timestamp-query on the page (`paceClockWords`). The probe writes no timestamps of its own: its own
//                  pairs, in query sets beside the clock's, lost the device on Chrome's Metal backend (M1 Pro,
//                  Chrome 158, December 2026: "Metal command buffer failed: Insufficient Memory" within three seconds
//                  of the city opening) however few it wrote. With the probe on, the clock takes a fifth phase
//                  (`PACE_CLOCK_PHASE`) on every other frame it times, whose pairs time gi, froxel and postFx
//                  (`PACE_CLOCK_BUCKET_SLOTS` says why visTrace, shade, envProbe, piecesHero and restir have
//                  none). A bucket is `timed` in a frame whose passes ran
//                  and were stamped, `untimed` when they ran unstamped (the clock skips a frame while a readback is in
//                  flight, each phase stamps only some buckets, and five are never stamped), `idle` when they did not.
//                  Each number is one bucket's own stretch of GPU time, begin to end; they are not a frame's GPU time
//                  (passes outside every bucket, and the clock's other pairs, fall between them).
//   events         a bitmask of what happened since the last frame (`mark(bit)`).
//   renderScale    the scale the frame was drawn at, per axis, and `shed`, the quality steps the dynamic resolution
//                  governor had shed (res-governor.ts, #704).
//   eye            where the eye was, SF world metres (x east, y up, z south).
//
// Strictly erasable TypeScript (Node strips the types): engine/test/frame-pace.mjs imports it as it is.
import type { MoverTiming } from './mover.ts'
import type { StudioExtension } from './studio/types.ts'
import { refreshPeriodOf } from './perf-mode.ts'

// ---------------------------------------------------------------------------------------------------------------
// What is recorded

/** Frames the ring holds: two minutes at 30 fps, one at 60. */
export const PACE_FRAMES = 3600
/** The most a page may ask for (`?pace-frames=`): ten minutes at 60 fps, about 3.5 MB. */
export const PACE_FRAMES_MAX = 36_000

/**
 * Event bits (`mark`), each raised at its one source:
 *   TILE_SWAP         world.ts `take`: a worker's sector answer taken in. On a drive it is raised on about half of all
 *                     frames and a late frame is no likelier with it than without (the Gate 1 and 2 races, #704), so
 *                     it places nothing; the three bits at the end, and stream-probe.ts, say what the stream did
 *   ENV_PROBE_WARMUP  march.ts, a warm-up frame of the hero's environment probe
 *   BREAKER_SMASH     racing/pursuit-breakers.ts `Breaker.trigger`: a breaker knocked down (its fall begins)
 *   BODY_SPAWN        street.ts, a race's cars: a rival or police car put on the road (`putOnRoad`) or its drawn
 *                     body taken down by the street (`hide`). Not every body made (pieces.ts `add` raised it once, and
 *                     every street car drawn ticked it on most frames of a drive, so it blamed nothing)
 *   SHADER_COMPILE    march.ts, a pipeline the frame needed and had to wait for
 *   CHECKPOINT_BURST  racing/race-core.ts: the player took a gate (race-core's `checkpoint`, the beacon's burst)
 *   HUD_REFLOW        racing/race-hud.ts: a plate shown or hidden, or the HUD built or taken down (not a number's text)
 *   FAR_UPLOAD        far.ts: a far tile's faces uploaded (a buffer made and written); it was TILE_SWAP's until #704
 *   BOX_SHIFT         world.ts `update`: a box's origin moved, so a face of it is asked for and its sun maps aged
 *   POOL_EVICT        world.ts `evictFor`: the pool was full and a sector was put out to make room for another
 */
export const TILE_SWAP = 1 << 0
export const ENV_PROBE_WARMUP = 1 << 1
export const BREAKER_SMASH = 1 << 2
export const BODY_SPAWN = 1 << 3
export const SHADER_COMPILE = 1 << 4
export const CHECKPOINT_BURST = 1 << 5
export const HUD_REFLOW = 1 << 6
export const FAR_UPLOAD = 1 << 7
export const BOX_SHIFT = 1 << 8
export const POOL_EVICT = 1 << 9
export const EVENT_NAMES = ['TILE_SWAP', 'ENV_PROBE_WARMUP', 'BREAKER_SMASH', 'BODY_SPAWN', 'SHADER_COMPILE', 'CHECKPOINT_BURST', 'HUD_REFLOW', 'FAR_UPLOAD', 'BOX_SHIFT', 'POOL_EVICT'] as const

/**
 * Main-thread buckets, from main.ts `laps` (the frame's own laps, not smoothed):
 *   playerTickMs  lap `steer`: input, the player or the car moving, spells, the features' tick (racing), the view
 *   wasmSimMs     laps `fallOn` + `step`: handing the mover worker its step (its wasm physics runs off this thread),
 *                 bodies, debris, smoke, tyre tracks and wheels stepped on this thread
 *   streetAiMs    lap `street`: street life and the neighbourhood's people
 *   tileUnpackMs  laps `update` + `spoil`: world.update (sectors made by workers taken into the pool and uploaded)
 *                 and the sun's maps spoiled by edits
 *   gpuEncodeMs   laps `tend` + `draw` less `present`: encoding every pass of the frame
 *   swapWaitMs    lap `present`: getCurrentTexture and submit, where a GPU that is behind holds the thread
 *   domHudMs      from the `draw` lap to the frame's end: the HUD, social, the status line, the features' overlay
 *   gapMs         from the last drawn frame's end to this frame's start (see the header)
 */
export const CPU_BUCKETS = ['playerTickMs', 'wasmSimMs', 'streetAiMs', 'tileUnpackMs', 'gpuEncodeMs', 'swapWaitMs', 'domHudMs', 'gapMs'] as const
export const CPU_GAP = 7

/**
 * GPU buckets and the passes they stand for (march.ts unless named), each raised by one `paceRan` where they encode:
 *   visTrace    the primary visibility trace: `march-vis-podium`, or `march-beam` / `march-vis-coarse` / `march-vis`
 *               through `march-vis-edges`
 *   shade       Pass 2, the deferred shading render pass (not the pick and count readback marches)
 *   gi          the voxel GI: `gi-vox-*` (gi-world.ts) through the last `gi-svgf-atrous-*` (gi.ts)
 *   restir      ReSTIR-DI's passes
 *   froxel      the froxel fog's inject to integrate (froxel-fog.ts, through march.updateFroxelFog)
 *   envProbe    the hero's environment cubemap: `march-env-probe-trace` and its mip prefilter (env-probe.ts)
 *   piecesHero  main.ts's shared `overlay-tbdr` pass: falling pieces and every car (the hero's body included), with
 *               the shades, tracks, wheels, signs, people and crumbs that share it
 *   postFx      the TAA/upscale resolve (taa.ts)
 */
export const GPU_BUCKETS = ['visTrace', 'shade', 'gi', 'restir', 'froxel', 'envProbe', 'piecesHero', 'postFx'] as const
export const PACE_GPU_VIS_TRACE = 0
export const PACE_GPU_SHADE = 1
export const PACE_GPU_GI = 2
export const PACE_GPU_RESTIR = 3
export const PACE_GPU_FROXEL = 4
export const PACE_GPU_ENV_PROBE = 5
export const PACE_GPU_PIECES_HERO = 6
export const PACE_GPU_POST_FX = 7

/** A GPU bucket's status in a frame. Only `timed` carries a number (see the header). */
export const GPU_IDLE = 0
export const GPU_TIMED = 1
export const GPU_UNTIMED = 2
export const GPU_STATUS_NAMES = ['idle', 'timed', 'untimed'] as const

/** Frame flags. */
const DRAWN = 1

const NC = CPU_BUCKETS.length, NG = GPU_BUCKETS.length

// ---------------------------------------------------------------------------------------------------------------
// The ring: structure of arrays, allocated once

export interface PaceRing {
  readonly size: number
  /** Rows written so far (the ring holds the last `size` of them). */
  count: number
  readonly presentDtMs: Float32Array
  readonly targetMs: Float32Array
  /** The display's refresh period the pacer measured when the frame was drawn (NaN when the page gave none). */
  readonly refreshMs: Float32Array
  readonly simSteps: Uint16Array
  readonly flags: Uint8Array
  /** Which frame each row holds (`paceProbe.frame`): the clock's words, read back a frame or two later, land only
   *  on the row of the frame they were encoded in, never on a row reused since (a wrap or a reset). */
  readonly serial: Uint32Array
  readonly events: Uint16Array
  /** `size * NC`, row-major. */
  readonly cpu: Float32Array
  /** `size * NG`, row-major: NaN unless the status is TIMED. */
  readonly gpu: Float32Array
  readonly gpuStatus: Uint8Array
  /** `size * 3`, metres. */
  readonly eye: Float32Array
  /** The scale each frame was drawn at, and the governor's shed quality steps. */
  readonly renderScale: Float32Array
  readonly shed: Uint8Array
}

export function createPaceRing(size = PACE_FRAMES): PaceRing {
  return {
    size, count: 0,
    presentDtMs: new Float32Array(size), targetMs: new Float32Array(size), refreshMs: new Float32Array(size).fill(NaN),
    simSteps: new Uint16Array(size), flags: new Uint8Array(size), serial: new Uint32Array(size), events: new Uint16Array(size),
    cpu: new Float32Array(size * NC).fill(NaN), gpu: new Float32Array(size * NG).fill(NaN), gpuStatus: new Uint8Array(size * NG), eye: new Float32Array(size * 3),
    renderScale: new Float32Array(size).fill(NaN), shed: new Uint8Array(size),
  }
}

/** Clears the ring in place (no allocation). */
export function clearPaceRing(r: PaceRing): void {
  r.count = 0
  r.refreshMs.fill(NaN); r.flags.fill(0); r.serial.fill(0); r.events.fill(0); r.cpu.fill(NaN); r.gpu.fill(NaN); r.gpuStatus.fill(0); r.renderScale.fill(NaN); r.shed.fill(0)
}

// ---------------------------------------------------------------------------------------------------------------
// The probe

/** What main.ts's `laps` holds (the frame's own laps, ms), read by name: a keyed read through a helper boxed each double. */
export interface PaceLaps { readonly steer?: number; readonly fallOn?: number; readonly street?: number; readonly update?: number; readonly spoil?: number; readonly step?: number; readonly tend?: number; readonly draw?: number; readonly present?: number }
/** What frameEnd reads of main.ts's `EngineFrame`. */
export interface PaceFrameInfo { readonly steps: number; readonly eye: readonly [number, number, number] }
/** What frameEnd reads of the dynamic resolution (main.ts): the scale the frame was drawn at and the shed quality steps. */
export interface PaceScaleInfo { readonly renderScale: number; readonly shed: number }

const CELLS_PER_M = 10

export interface PaceStart {
  /** Whether the page was asked for the probe (`?pace=1`). */
  readonly on: boolean
  /** Frames the ring holds (`?pace-frames=`), PACE_FRAMES unless a run longer than two minutes at 30 fps asks for more. */
  readonly frames?: number
  /** The pacer's interval, ms, 0 for every refresh (features/pacing.ts `interval`). */
  readonly targetMs?: () => number
  /** The display's refresh period the pacer measured, ms (features/pacing.ts `refreshMs`). */
  readonly refreshMs?: () => number
  /** Frames a second the pacer locks drawing at, 0 for every refresh: read only when `targetMs` is not given (tests). */
  readonly rate?: () => number
  /** Whether the page has a frame clock to read GPU times from (`timestamp-query`; main.ts `gpu.canTime`). */
  readonly clocked?: boolean
}

let on = false
let ring: PaceRing | null = null
let targetOf: () => number = () => 0
let refreshOf: () => number = () => NaN
/** The last drawn frame's rAF timestamp [0], when its work ended [1], and when this frame's began [2]: in a typed
 *  array, because a double stored in a module-level `let` is boxed afresh on every store, and the recorder must
 *  allocate nothing (engine/test/frame-pace.mjs measures it). */
const clocks = new Float64Array([NaN, NaN, NaN])
let row = -1
/** The serial of the frame being recorded (`paceProbe.frame`); never reset, so words for a frame recorded before a
 *  reset find no row. */
let serial = 0
let clocked = false
let pendingEvents = 0
/** GPU buckets whose passes ran this frame, one bit each (`paceRan`). */
let ran = 0
const stats = {
  framesRecorded: 0, displayHz: 0,
  /** Frames whose clock words reached their row, and words that came after their row was gone (wrapped or reset). */
  clockFrames: 0, clockLate: 0,
  /** The greatest common divisor of every bucket duration read, in ns: the clock's quantum as Chrome gives it. */
  gpuTickNs: 0,
}
let startedAt = ''

/** Raises an event bit for the frame being recorded (or the next one, if raised between frames). Free when the probe is off. */
export function mark(bit: number): void {
  if (on) pendingEvents |= bit
}

/** Notes that a GPU bucket's passes were encoded this frame (`PACE_GPU_*`). Free when the probe is off. */
export function paceRan(bucket: number): void {
  if (on) ran |= 1 << bucket
}

/** Whether the probe is recording. */
export const paceOn = (): boolean => on

/** Counts the display's refresh over 120 rAF ticks of its own (once, at start): the period every delta is a whole
 *  number of (`refreshPeriodOf`), not their median, which read 83 Hz on a 165 Hz panel whose page was behind. */
function measureDisplay(): void {
  if (typeof requestAnimationFrame !== 'function') return
  const deltas = new Float64Array(120)
  let n = -1, last = 0
  const tick = (t: number) => {
    if (n >= 0) deltas[n] = t - last
    last = t
    if (++n < deltas.length) { requestAnimationFrame(tick); return }
    const p = refreshPeriodOf(deltas)
    stats.displayHz = p ? Math.round(1000 / p) : 0
  }
  requestAnimationFrame(tick)
}

/** Registers the Studio extension once the Studio is up (it may boot after the page, or be booted into it by the game hub). */
export function registerWhenStudio(ext: StudioExtension): void {
  const find = () => (globalThis as unknown as { engine?: { studio?: { registerExtension?(e: StudioExtension): unknown } } }).engine?.studio
  const tryNow = () => { const s = find(); if (s?.registerExtension) { s.registerExtension(ext); return true } return false }
  if (tryNow() || typeof setInterval !== 'function') return
  // Asked every half second for two minutes: a page with no Studio by then has none to be read through (the ring is
  // still kept; a Studio booted later can be handed `paceExtension()`).
  let tries = 240
  const timer = setInterval(() => { if (tryNow() || --tries <= 0) clearInterval(timer) }, 500)
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

// ---------------------------------------------------------------------------------------------------------------
// Always-on structural smoothness window (zero GPU clocks, zero per-frame allocations)
//
// Stalls, gaps, sync compiles, in-flight compiles and mover steps are counted at their one call site in every session.
// Layout reads and storage writes have no call site of their own: they are counted by wrapping the browser's methods
// (`installStructuralHooks`), which a normal player session never does. Until the hooks are in, those counters read
// `null`, and a budget on them fails: a gate that reads 0 because nothing counts would pass forever.

export interface StructuralPaceSnapshot {
  windowMs: number
  frames: number
  stalls: number
  worstGapMs: number
  syncCompiles: number
  syncCompilesAfterReady: number
  peakInFlightPostBoot: number
  /** Whether `installStructuralHooks` has wrapped every layout and storage method; the four fields below are `null` until then. */
  hooked: boolean
  layoutReads: number | null
  storageWrites: number | null
  moverStepsTotal: number
  moverStepsPeak: number
  moverStepMsPeak: number
  /** Per-second rates over the window, counted from the later of the window's start and the hooks' install
   *  (0 while that span is under 100 ms, `null` while not hooked). */
  layoutReadsPerSec: number | null
  storageWritesPerSec: number | null
}

export interface StructuralPaceBudgets {
  maxSyncCompilesAfterReady?: number
  maxInFlightPostBoot?: number
  maxLayoutReadsPerSec?: number
  maxStorageWritesPerSec?: number
  maxMoverStepMs?: number
  maxMoverStepsPeak?: number
  maxWindowStalls?: number
  maxWindowWorstGapMs?: number
}

export interface StructuralPaceVerdict {
  ok: boolean
  failures: string[]
  snapshot: StructuralPaceSnapshot
}

const SW_START = 0
const SW_WORST_GAP = 1
const SW_MOVER_STEP_MS_PEAK = 2
const SW_FRAMES = 3
const SW_STALLS = 4
const SW_SYNC = 5
const SW_SYNC_AFTER = 6
const SW_PEAK_INFLIGHT = 7
const SW_LAYOUT_READS = 8
const SW_STORAGE_WRITES = 9
const SW_MOVER_STEPS_TOTAL = 10
const SW_MOVER_STEPS_PEAK = 11

const perfNow = (): number => (typeof performance !== 'undefined' ? performance.now() : 0)
const round3 = (v: number): number => Math.round(v * 1000) / 1000

/** All structural counters live in one typed array so hot-path updates never box HeapNumbers. */
const structData = new Float64Array(12)
structData[SW_START] = perfNow()

/** Set once every layout and storage method is wrapped; outside `structData` so a window reset keeps it. */
let structHooked = false
/** When the hooks went in (performance.now() ms): rates count from the later of this and the window's start. */
let structHookedAt = 0

export function resetStructuralWindow(nowMs?: number): void {
  const t = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : perfNow()
  structData.fill(0)
  structData[SW_START] = t
}

export function noteStructuralFrame(gapMs: number, stallMsThreshold = 100): void {
  const g = Number.isFinite(gapMs) && gapMs > 0 ? gapMs : 0
  structData[SW_FRAMES] += 1
  if (g > structData[SW_WORST_GAP]) structData[SW_WORST_GAP] = g
  const thresh = Number.isFinite(stallMsThreshold) && stallMsThreshold > 0 ? stallMsThreshold : 100
  if (g >= thresh) structData[SW_STALLS] += 1
}

export function noteSyncCompile(afterReady: boolean): void {
  structData[SW_SYNC] += 1
  if (afterReady) structData[SW_SYNC_AFTER] += 1
}

export function notePeakInFlightPostBoot(n: number): void {
  if (Number.isFinite(n) && n > structData[SW_PEAK_INFLIGHT]) structData[SW_PEAK_INFLIGHT] = n
}

/** Called by the wrappers `installStructuralHooks` puts on layout-reading DOM methods. */
export function noteLayoutRead(n = 1): void {
  if (Number.isFinite(n) && n > 0) structData[SW_LAYOUT_READS] += n
}

/** Called by the wrappers `installStructuralHooks` puts on `Storage.prototype`. */
export function noteStorageWrite(n = 1): void {
  if (Number.isFinite(n) && n > 0) structData[SW_STORAGE_WRITES] += n
}

/** One step answer from the mover. `steppedSeconds` and `simDt` are the core's own (`bodies_last_dt`,
 *  `bodies_last_pose_dt`), for the motion probe. */
export function noteMoverStep(steps: number, stepMs: number, steppedSeconds = 0, simDt = 0): void {
  if (motionRows) motionAnswered(steps, steppedSeconds, simDt)
  if (Number.isFinite(steps) && steps > 0) {
    structData[SW_MOVER_STEPS_TOTAL] += steps
    if (steps > structData[SW_MOVER_STEPS_PEAK]) structData[SW_MOVER_STEPS_PEAK] = steps
  }
  if (Number.isFinite(stepMs) && stepMs > structData[SW_MOVER_STEP_MS_PEAK]) {
    structData[SW_MOVER_STEP_MS_PEAK] = stepMs
  }
}

/** The globals `installStructuralHooks` patches; a Node test passes fakes of the same shape. */
export interface StructuralHookScope {
  Element?: { prototype: object }
  HTMLElement?: { prototype: object }
  Storage?: { prototype: object }
  getComputedStyle?: (...args: never[]) => unknown
}

export interface StructuralHookResult {
  /** Every target was wrapped (now or by an earlier call): the layout and storage counters are live. */
  hooked: boolean
  /** This call wrapped something that was not wrapped before. */
  installed: boolean
  /** Targets this scope lacks (none in a browser; all of them under bare Node). */
  missing: string[]
}

const HOOK_MARK: unique symbol = Symbol('vw.structuralHook')
type Marked = { [HOOK_MARK]?: true }
const hookedScopes = new WeakSet<object>()

/** The object on `proto`'s chain that owns `name`, or null. */
function ownerOf(proto: object | undefined, name: string): object | null {
  for (let o: object | null = proto ?? null; o; o = Object.getPrototypeOf(o) as object | null) {
    if (Object.prototype.hasOwnProperty.call(o, name)) return o
  }
  return null
}

/** Wraps a method so it runs the original with the caller's `this` and arguments, then counts. `apply(this, arguments)`
 *  rather than rest parameters: V8 passes `arguments` through without building an array. */
function wrapMethod(owner: object, name: string, count: () => void): 'wrapped' | 'already' | 'missing' {
  const desc = Object.getOwnPropertyDescriptor(owner, name)
  const orig = desc?.value as (((...a: unknown[]) => unknown) & Marked) | undefined
  if (typeof orig !== 'function') return 'missing'
  if (orig[HOOK_MARK]) return 'already'
  const wrapped = function (this: unknown): unknown {
    const r = orig.apply(this, arguments as unknown as unknown[])
    count()
    return r
  } as ((...a: unknown[]) => unknown) & Marked
  wrapped[HOOK_MARK] = true
  Object.defineProperty(owner, name, { ...desc, value: wrapped })
  return 'wrapped'
}

/** Wraps an accessor's getter (keeping its setter) so reading it runs the original getter, then counts. */
function wrapGetter(owner: object, name: string, count: () => void): 'wrapped' | 'already' | 'missing' {
  const desc = Object.getOwnPropertyDescriptor(owner, name)
  const get = desc?.get as ((() => unknown) & Marked) | undefined
  if (typeof get !== 'function') return 'missing'
  if (get[HOOK_MARK]) return 'already'
  const wrapped = function (this: unknown): unknown {
    const v = get.call(this)
    count()
    return v
  } as (() => unknown) & Marked
  wrapped[HOOK_MARK] = true
  Object.defineProperty(owner, name, { ...desc, get: wrapped })
  return 'wrapped'
}

const countLayout = (): void => { structData[SW_LAYOUT_READS] += 1 }
const countStorage = (): void => { structData[SW_STORAGE_WRITES] += 1 }

/**
 * Counts layout reads (`getBoundingClientRect`, `getComputedStyle`, `offsetWidth`/`offsetHeight`,
 * `clientWidth`/`clientHeight`) and storage writes (`Storage` `setItem`/`removeItem`) from now on, by wrapping each so
 * it runs the original and then counts. Off in a player's session: on with `?pace=1`, `engine.pace.hook()`, the
 * Studio's `pace` `hook` tool, or the first `game_assert` that sets a layout or storage budget. Idempotent: a target
 * already wrapped is left alone. Everything that reads layout counts once hooked, the Studio's own reads included.
 */
export function installStructuralHooks(scope: StructuralHookScope = globalThis as unknown as StructuralHookScope): StructuralHookResult {
  if (hookedScopes.has(scope)) return { hooked: structHooked, installed: false, missing: [] }
  const missing: string[] = []
  let installed = false
  const tally = (what: string, r: 'wrapped' | 'already' | 'missing'): void => {
    if (r === 'missing') missing.push(what)
    else if (r === 'wrapped') installed = true
  }
  const elementProto = scope.HTMLElement?.prototype ?? scope.Element?.prototype
  const rectOwner = ownerOf(scope.Element?.prototype, 'getBoundingClientRect')
  tally('Element.getBoundingClientRect', rectOwner ? wrapMethod(rectOwner, 'getBoundingClientRect', countLayout) : 'missing')
  tally('getComputedStyle', typeof scope.getComputedStyle === 'function' ? wrapMethod(ownerOf(scope, 'getComputedStyle') ?? scope, 'getComputedStyle', countLayout) : 'missing')
  for (const name of ['offsetWidth', 'offsetHeight', 'clientWidth', 'clientHeight']) {
    const owner = ownerOf(elementProto, name)
    tally(name, owner ? wrapGetter(owner, name, countLayout) : 'missing')
  }
  for (const name of ['setItem', 'removeItem']) {
    const owner = ownerOf(scope.Storage?.prototype, name)
    tally(`Storage.${name}`, owner ? wrapMethod(owner, name, countStorage) : 'missing')
  }
  if (missing.length === 0) {
    hookedScopes.add(scope)
    if (!structHooked) {
      structHooked = true
      structHookedAt = perfNow()
    }
  }
  return { hooked: structHooked, installed, missing }
}

export function structuralSnapshot(nowMs?: number): StructuralPaceSnapshot {
  const t = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : perfNow()
  const windowMs = Math.max(0, t - structData[SW_START])
  const countedMs = Math.max(0, t - Math.max(structData[SW_START], structHookedAt))
  const rate = (n: number): number => (countedMs >= 100 ? round3((n * 1000) / countedMs) : 0)
  const layoutReads = structHooked ? structData[SW_LAYOUT_READS] : null
  const storageWrites = structHooked ? structData[SW_STORAGE_WRITES] : null
  return {
    windowMs: round3(windowMs),
    frames: structData[SW_FRAMES],
    stalls: structData[SW_STALLS],
    worstGapMs: round3(structData[SW_WORST_GAP]),
    syncCompiles: structData[SW_SYNC],
    syncCompilesAfterReady: structData[SW_SYNC_AFTER],
    peakInFlightPostBoot: structData[SW_PEAK_INFLIGHT],
    hooked: structHooked,
    layoutReads,
    storageWrites,
    moverStepsTotal: structData[SW_MOVER_STEPS_TOTAL],
    moverStepsPeak: structData[SW_MOVER_STEPS_PEAK],
    moverStepMsPeak: round3(structData[SW_MOVER_STEP_MS_PEAK]),
    layoutReadsPerSec: layoutReads === null ? null : rate(layoutReads),
    storageWritesPerSec: storageWrites === null ? null : rate(storageWrites),
  }
}

export function analyseStructuralPace(snap: StructuralPaceSnapshot, budgets: StructuralPaceBudgets = {}): StructuralPaceVerdict {
  const failures: string[] = []
  if (typeof budgets.maxSyncCompilesAfterReady === 'number' && snap.syncCompilesAfterReady > budgets.maxSyncCompilesAfterReady) {
    failures.push(`syncCompilesAfterReady ${snap.syncCompilesAfterReady} exceeded ${budgets.maxSyncCompilesAfterReady}`)
  }
  if (typeof budgets.maxInFlightPostBoot === 'number' && snap.peakInFlightPostBoot > budgets.maxInFlightPostBoot) {
    failures.push(`peakInFlightPostBoot ${snap.peakInFlightPostBoot} exceeded ${budgets.maxInFlightPostBoot}`)
  }
  // A layout or storage budget on a window that was not counting fails: its counter is null, not 0.
  const rateBudget = (field: 'layoutReadsPerSec' | 'storageWritesPerSec', budget: number | undefined): void => {
    if (typeof budget !== 'number') return
    const v = snap[field]
    if (v === null || v === undefined) {
      failures.push(`${field} not counted: layout/storage hooks not installed. Call engine.pace.hook() (or open the page with ?pace=1), then reset the window and measure again`)
    } else if (v > budget) {
      failures.push(`${field} ${v} exceeded ${budget}`)
    }
  }
  rateBudget('layoutReadsPerSec', budgets.maxLayoutReadsPerSec)
  rateBudget('storageWritesPerSec', budgets.maxStorageWritesPerSec)
  if (typeof budgets.maxMoverStepMs === 'number' && snap.moverStepMsPeak > budgets.maxMoverStepMs) {
    failures.push(`moverStepMsPeak ${snap.moverStepMsPeak} exceeded ${budgets.maxMoverStepMs}`)
  }
  if (typeof budgets.maxMoverStepsPeak === 'number' && snap.moverStepsPeak > budgets.maxMoverStepsPeak) {
    failures.push(`moverStepsPeak ${snap.moverStepsPeak} exceeded ${budgets.maxMoverStepsPeak}`)
  }
  if (typeof budgets.maxWindowStalls === 'number' && snap.stalls > budgets.maxWindowStalls) {
    failures.push(`window stalls ${snap.stalls} exceeded ${budgets.maxWindowStalls}`)
  }
  if (typeof budgets.maxWindowWorstGapMs === 'number' && snap.worstGapMs > budgets.maxWindowWorstGapMs) {
    failures.push(`window worstGapMs ${snap.worstGapMs} exceeded ${budgets.maxWindowWorstGapMs}`)
  }
  return { ok: failures.length === 0, failures, snapshot: snap }
}

/** The Studio extension: tools agents (MCP `game_ext_pace_*`) and scripts/frame-pace.mjs read the ring through. */
export function paceExtension(): StudioExtension {
  return {
    id: 'pace',
    title: 'Frame pace',
    gameTools: [
      { name: 'status', access: 'observe', description: 'Frame-pace probe (?pace=1) and always-on structural smoothness window: whether it records, frames held, GPU timing (untimed: which passes ran, no durations), measured display rate, and structural counters.', schema: { type: 'object', properties: {} }, run: () => paceStatus() },
      { name: 'dump', access: 'observe', description: 'The frame-pace ring (up to 3,600 frames, oldest first) as columns: presentDtMs, targetMs, simSteps, CPU buckets, GPU buckets with status (which passes ran), events, eye in SF metres. scripts/frame-pace.mjs --dump reads it.', schema: { type: 'object', properties: { last: { type: 'number', description: 'Only the newest N frames.' } } }, run: (_ctx, args) => paceDump(typeof args.last === 'number' ? args.last : undefined) },
      { name: 'reset', access: 'act', description: 'Empties the frame-pace ring and resets the structural smoothness window so a measurement starts now.', schema: { type: 'object', properties: {} }, run: () => { paceReset(); return paceStatus() } },
      { name: 'structural', access: 'observe', description: 'Read the always-on structural smoothness window counters (stalls, worstGapMs, syncCompiles, moverSteps; layoutReads and storageWrites, which are null until the hook tool or ?pace=1 installs their hooks).', schema: { type: 'object', properties: {} }, run: () => structuralSnapshot() },
      { name: 'hook', access: 'act', description: 'Start counting layout reads and storage writes by wrapping the DOM and Storage methods (idempotent). Reset the window afterwards so the rates cover only counted time.', schema: { type: 'object', properties: {} }, run: () => ({ ...installStructuralHooks(), structural: structuralSnapshot() }) },
      { name: 'resetWindow', access: 'act', description: 'Reset the always-on structural smoothness window counters without touching the ?pace=1 ring.', schema: { type: 'object', properties: {} }, run: () => { resetStructuralWindow(); return structuralSnapshot() } },
    ],
    collectors: [
      {
        kind: 'game-pace',
        label: 'Frame Guard & Shaders',
        collect(ctx) {
          const eng = ctx.engine as unknown as { shaders?: unknown }
          return {
            structural: structuralSnapshot(),
            shaders: eng.shaders ?? null,
          }
        },
      },
    ],
  }
}

export function paceStatus() {
  return {
    on,
    frames: ring ? Math.min(ring.count, ring.size) : 0,
    capacity: ring?.size ?? 0,
    gpuTiming: !on ? 'off' : clocked ? 'clock' : 'untimed',
    ...stats,
    startedAt,
    structural: structuralSnapshot(),
  }
}

/** Empties the ring and the frame state (the next frame starts a fresh interval). */
export function paceReset(): void {
  if (ring) clearPaceRing(ring)
  clocks[0] = NaN; clocks[1] = NaN; row = -1; pendingEvents = 0; ran = 0
  stats.framesRecorded = 0; stats.clockFrames = 0; stats.clockLate = 0; stats.gpuTickNs = 0
  resetStructuralWindow()
}

/** The probe's entry points; main.ts calls each once a frame at its one place. */
export const paceProbe = {
  /** Turns the probe on when asked (`?pace=1`), allocating the ring and counting layout reads and storage writes. */
  start(opts: PaceStart): void {
    if (!opts.on || on) return
    on = true
    installStructuralHooks()
    startedAt = new Date().toISOString()
    ring = createPaceRing(opts.frames && opts.frames > 0 ? Math.min(Math.floor(opts.frames), PACE_FRAMES_MAX) : PACE_FRAMES)
    const rate = opts.rate
    targetOf = opts.targetMs ?? (rate ? () => { const fps = rate(); return fps > 0 ? 1000 / fps : 0 } : () => 0)
    refreshOf = opts.refreshMs ?? (() => NaN)
    clocked = opts.clocked === true
    measureDisplay()
    registerWhenStudio(paceExtension())
  },

  /** A frame the pacer let through (after `pacing.due`): opens its row. `now` is the rAF timestamp. */
  frameStart(now: number): void {
    if (!on) return
    const r = ring!
    row = r.count % r.size
    r.count++
    r.presentDtMs[row] = now - clocks[0]
    clocks[0] = now
    r.targetMs[row] = targetOf()
    r.refreshMs[row] = refreshOf()
    r.flags[row] = 0
    r.serial[row] = ++serial
    r.events[row] = 0
    r.simSteps[row] = 0
    ran = 0
    for (let b = 0; b < NG; b++) { r.gpu[row * NG + b] = NaN; r.gpuStatus[row * NG + b] = GPU_IDLE }
    for (let k = 0; k < NC; k++) r.cpu[row * NC + k] = NaN
    clocks[2] = performance.now()
    r.cpu[row * NC + CPU_GAP] = clocks[2] - clocks[1]
  },

  /** The serial of the frame being recorded, 0 when the probe is off: main.ts keeps it with the clock's readback
   *  and hands it back to `paceClockWords`. */
  frame(): number {
    return on && row >= 0 ? serial : 0
  },

  /** After submit, at the frame's end: the CPU buckets from `laps`, the passes that ran, the events and where the eye is. */
  frameEnd(laps: PaceLaps, frame: PaceFrameInfo, drawn?: PaceScaleInfo): void {
    if (!on || row < 0) return
    const r = ring!, t = performance.now(), c = row * NC
    const steer = laps.steer ?? 0, fallOn = laps.fallOn ?? 0, street = laps.street ?? 0, update = laps.update ?? 0
    const spoil = laps.spoil ?? 0, step = laps.step ?? 0, tend = laps.tend ?? 0, draw = laps.draw ?? 0, present = laps.present ?? 0
    r.cpu[c] = steer
    r.cpu[c + 1] = fallOn + step
    r.cpu[c + 2] = street
    r.cpu[c + 3] = update + spoil
    r.cpu[c + 4] = tend + Math.max(0, draw - present)
    r.cpu[c + 5] = present
    r.cpu[c + 6] = Math.max(0, t - clocks[2] - (steer + fallOn + street + update + spoil + step + tend + draw))
    r.flags[row] = DRAWN
    r.events[row] = pendingEvents
    pendingEvents = 0
    r.simSteps[row] = frame.steps
    r.renderScale[row] = drawn ? drawn.renderScale : NaN
    r.shed[row] = drawn ? drawn.shed : 0
    r.eye[row * 3] = frame.eye[0] / CELLS_PER_M; r.eye[row * 3 + 1] = frame.eye[1] / CELLS_PER_M; r.eye[row * 3 + 2] = frame.eye[2] / CELLS_PER_M
    for (let b = 0; b < NG; b++) if (ran & (1 << b)) r.gpuStatus[row * NG + b] = GPU_UNTIMED
    ran = 0
    stats.framesRecorded++
    clocks[1] = performance.now()
  },

  resetStructuralWindow,
  noteStructuralFrame,
  noteSyncCompile,
  notePeakInFlightPostBoot,
  noteLayoutRead,
  noteStorageWrite,
  noteMoverStep,
  installStructuralHooks,
  structuralSnapshot,
  analyseStructuralPace,
}

// ---------------------------------------------------------------------------------------------------------------
// The motion probe (#1924): what moved, and why the picture's history was dropped, for every drawn frame.
//
//   ?motion=1     turns it on. It is its own switch: `?pace=1` adds a GPU clock phase and wraps DOM methods, and a
//                 playtest has to run the page a player runs. Off, the frame loop asks `motionOn()` and does nothing.
//   __motion      the page's global while it is on: `dump()` and `reset()`, read by engine/test/playtest-action-slice.mjs
//                 and judged by engine/test/playtest-action-slice-lib.mjs.
//
// Rows hold one drawn frame each (`MOTION_COLUMNS`): positions in metres, times in ms (`now`, `answerAgeMs`) or
// seconds (the rest), NaN where there is nothing to say. `askedS` is the wall time covered by the mover ticks
// answered since the last row and `steppedS` what the mover simulated for them: a tick and its answer are paired here
// (one is in flight at a time), so the ratio of their sums is exact at any frame rate. `waitingS` is how long the tick
// now out has been out, so that a mover which never answers is not read as one with nothing to do.
// `frame` counts drawn frames, `submitted` those handed to the GPU, `gpuDone` the latest the GPU has finished and
// `gpuDoneAt` when the page was told (a page cannot see the display; this is as near as it gets). `shownSpeed` is the
// number on the driving dial itself, `shownMph` its unit.
// `shake` is how far the drive camera's shake can have moved the eye (metres) and `room` how much of its way back it has
// (0..1, for what stands behind the car); `covered` is 1 while the
// screen is black to move the player (recovery.ts), not while it fades.
// Body events are [now, key, channel, value]: channel 0 is a mesh car's level of detail (no longer drawn: -2 when where it
// last was is in the picture that lacks it, -1 when that is off the screen or at its edge), 1 a living thing's look (-1: gone).
// `ploughed` counts the cells the ridden car cut through since the last row, a contact no strike tells. `slowAnswers` holds
// the mover's slow answers and where their time went (`MotionSlowAnswer`, with `stages` on a slow step: step-stats.ts);
// a shared world's mover is not in the page.

export const MOTION_SCHEMA = 'voxelwright.motion/1'
export const MOTION_COLUMNS = [
  'now', 'simDt', 'drawDt', 'skipped', 'worldRate', 'paused', 'tickTook', 'askedS', 'steppedS', 'answers', 'answerAgeMs', 'bodies',
  'carId', 'drawnX', 'drawnY', 'drawnZ', 'solverX', 'solverY', 'solverZ', 'kmh', 'frontX', 'frontZ', 'touches', 'carHits',
  'eyeX', 'eyeY', 'eyeZ', 'yaw', 'pitch', 'fov', 'keys', 'taaReset', 'cutBits', 'indoors',
  'frame', 'solverFrontX', 'solverFrontZ', 'shownSpeed', 'shownMph', 'submitted', 'gpuDone', 'gpuDoneAt', 'waitingS',
  'shake', 'room', 'covered', 'ploughed',
] as const
export type MotionColumn = (typeof MOTION_COLUMNS)[number]
export const MOTION_NOT_RECORDED: readonly string[] = []
/** Why the frame loop called a frame a camera cut (bits), and the two other ways TAA's history is dropped. */
export const MOTION_CUT = { invalid: 1, teleport: 2, turn: 4, fov: 8, flags: 16, 'march.maps': 32, 'march.under': 64, requested: 128, 'was-inactive': 256 } as const
export const MOTION_KEYS = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'Space', 'KeyF'] as const
export const MOTION_BODY_LOD = 0
export const MOTION_BODY_LOOK = 1
/** Two minutes at 120 frames a second. */
export const MOTION_FRAMES = 14_400
const MOTION_EVENTS = 20_000
/** A mover answer is kept, with where its time went, when its handler ran this long (ms), waited this long for tiles or
 *  its turn, or was this long coming back to a step. */
export const MOTION_SLOW = { ms: 30, waitHereMs: 10, queueWaitMs: 30, waitedMs: 150 }
/** Slow answers kept, the newest. */
const MOTION_SLOW_KEPT = 2000
/** A `Struck` flag (living/mod.rs) for a wheel's load from the road: not something the car ran into. */
const MOTION_ROAD_LOAD = 32
const NM = MOTION_COLUMNS.length
const COL = Object.fromEntries(MOTION_COLUMNS.map((name, i) => [name, i])) as Record<MotionColumn, number>

let motionRows: Float64Array | null = null
let motionSize = 0, motionCount = 0
let motionEvents: Float64Array | null = null
let motionEventCount = 0
// Between two drawn rows.
let motionSkipped = 0, motionTick = NaN, motionAsked = 0, motionStepped = 0, motionAnswers = 0, motionAnswerAt = NaN
// The mover tick in flight: the wall time it covers, and when the last one was sent.
let motionTickWall = NaN, motionTickNow = NaN, motionTickSentAt = 0, motionOwed = 0, motionOut = false
let motionStruckSeen: unknown = null
let motionSubmits = 0, motionGpuDone = NaN, motionGpuDoneAt = NaN, motionRun = 0
/** Each body's last state by `key * 2 + channel`, and the plan it was last seen in. */
const motionBodies = new Map<number, { value: number; seen: number; x: number; y: number; z: number }>()
/** A place this far out from the picture's middle (1: its edge) or nearer is in the picture; past it, a car may be leaving. */
const MOTION_IN_PICTURE = 0.95
let motionPlan = 0
/** A slow mover answer: when it came, how long the step it answers had been out (`waitedMs`), and `MoverTiming`. */
export interface MotionSlowAnswer extends MoverTiming {
  at: number
  waitedMs?: number
}
const motionSlow: MotionSlowAnswer[] = []
/** Cells each body has cut through since the last drawn frame. */
const motionPloughed = new Map<number, number>()
let motionMover: unknown = null
let motionMoverAge: (() => number) | undefined

/** What the probe reads of a mover answer (mover.ts `Answer`). Never its `words`: the bridge lets their buffer go. */
export interface MotionMoverAnswer {
  readonly timing?: MoverTiming
  readonly ploughed?: readonly (readonly [number, number])[]
  readonly step?: boolean
  readonly age?: number
}
function motionMoverAnswer(e: { data?: unknown }): void {
  const answer = e.data as MotionMoverAnswer | undefined
  if (!motionRows || !answer) return
  // One about the world before it was put back: the bridge does not apply it either.
  if ((answer.timing || answer.ploughed) && motionMoverAge && answer.age !== motionMoverAge()) return
  for (const [id, cells] of answer.ploughed ?? []) motionPloughed.set(id, (motionPloughed.get(id) ?? 0) + cells)
  const timing = answer.timing
  if (!timing) return
  const at = perfNow()
  // (The bridge has heard this answer already, listening first: the tick's own start is still held.)
  const waitedMs = answer.step && Number.isFinite(motionTickNow) ? at - motionTickNow : undefined
  if (!(timing.ms >= MOTION_SLOW.ms || timing.waitHereMs >= MOTION_SLOW.waitHereMs || timing.queueWaitMs >= MOTION_SLOW.queueWaitMs || (waitedMs ?? 0) >= MOTION_SLOW.waitedMs || timing.silent)) return
  if (motionSlow.length >= MOTION_SLOW_KEPT) motionSlow.shift()
  motionSlow.push({ at, ...(waitedMs === undefined ? {} : { waitedMs }), ...timing })
}

/** Listens to the worker that moves things, whichever it is now: the bridge hires another when one is lost. `age`: the
 *  world's, as the bridge counts it. */
export function motionWatchMover(worker: { addEventListener(type: 'message', heard: (e: { data?: unknown }) => void): void } | null, age?: () => number): void {
  if (!motionRows) return
  motionMoverAge = age
  if (!worker || worker === motionMover) return
  motionMover = worker
  worker.addEventListener('message', motionMoverAnswer)
}

/** World seconds one step answer advanced. Rigid substeps are the measure when any ran. A tick with none and no pose
 *  time had every rigid body asleep: fire, water, projectiles and support still advanced by the core's capped
 *  `steppedSeconds`. A tick with none but pose time is a short one still owed to the next step, counted there. */
const moverAnswer = (steps: number, steppedSeconds: number, simDt: number) => {
  if (Number.isFinite(steps) && steps > 0) return steps / 120
  return steps === 0 && !(simDt > 0) && steppedSeconds > 0 && Number.isFinite(steppedSeconds) ? steppedSeconds : 0
}
function motionAnswered(steps: number, steppedSeconds: number, simDt: number): void {
  motionAnswers++
  motionOut = false
  motionAnswerAt = perfNow()
  // An answer whose tick's wall time is unknown (the first after a rest) is left out of both sums.
  if (Number.isFinite(motionTickWall)) {
    motionAsked += motionTickWall
    motionStepped += moverAnswer(steps, steppedSeconds, simDt)
    motionTickWall = NaN
  }
}

/** Whether the motion probe records. */
export const motionOn = (): boolean => motionRows !== null

/** Once every due tick, drawn or not, after the mover has been asked. `blocked`: the draw is skipped (the GPU queue
 *  is full) while the sim runs all the same. `tickSentAt`, `ticking`: the frame loop's `getTickSentAt`, `getTicking`. */
export function motionSim(now: number, simDt: number, blocked: boolean, paused: boolean, ticking: boolean, tickSentAt: number): void {
  if (!motionRows) return
  if (blocked) motionSkipped++
  motionOwed += simDt
  if (!ticking) motionOut = false
  if (tickSentAt > 0 && tickSentAt !== motionTickSentAt) {
    motionTickSentAt = tickSentAt
    // (The bridge restarts its watchdog's clock when a queued blast answers: the same tick, still out.)
    if (motionOut) return
    motionOut = true
    motionTick = Math.min(0.1, motionOwed)
    motionTickWall = Number.isFinite(motionTickNow) ? (now - motionTickNow) / 1000 : NaN
    motionTickNow = now
    motionOwed = 0
  } else if (paused || (!ticking && !(motionEngineBodies() > 0))) {
    // Nothing to move: the time until the next tick is not the mover's to make up.
    motionTickNow = NaN
    motionOwed = 0
  }
}

/** Once a drawn frame, after its work is submitted: counts it, and notes when the GPU has finished it. */
export function motionSubmitted(queue: { onSubmittedWorkDone?(): Promise<unknown> }): void {
  if (!motionRows || typeof queue.onSubmittedWorkDone !== 'function') return
  const seq = ++motionSubmits, run = motionRun
  void queue.onSubmittedWorkDone().then(() => {
    if (run !== motionRun || seq <= motionGpuDone) return
    motionGpuDone = seq
    motionGpuDoneAt = perfNow()
  }, () => { /* a lost device finishes nothing */ })
}

export interface MotionCar {
  readonly id: number
  readonly drawn: readonly number[]
  readonly solver: readonly number[] | null
  readonly front: readonly number[]
  readonly solverFront: readonly number[] | null
  readonly kmh: number
  readonly touches: number
  /** The number on the driving dial and whether it reads in mph; NaN with no dial. */
  readonly shownSpeed: number
  readonly shownMph: boolean
  /** The drive camera's (living.ts `driveCam`); NaN with none. */
  readonly shake?: number
  readonly room?: number
}

export interface MotionFrame {
  readonly now: number
  readonly simDt: number
  readonly drawDt: number
  readonly worldRate: number
  readonly paused: boolean
  readonly bodies: number
  /** World cells (10 to a metre). */
  readonly eye: readonly number[]
  readonly yaw: number
  readonly pitch: number
  readonly tanHalf: number
  readonly keys: number
  readonly taaReset: boolean
  readonly cutBits: number
  readonly indoors: boolean
  readonly covered?: boolean
  /** World cells. */
  readonly car: MotionCar | null
  readonly struck: readonly { a: number; b: number; flags?: number }[] | null
}

/** One drawn frame. */
export function motionFrame(f: MotionFrame): void {
  const rows = motionRows
  if (!rows) return
  const o = (motionCount % motionSize) * NM
  motionCount++
  rows.fill(NaN, o, o + NM)
  const set = (name: MotionColumn, v: number) => { rows[o + COL[name]] = v }
  set('now', f.now); set('simDt', f.simDt); set('drawDt', f.drawDt); set('skipped', motionSkipped); set('worldRate', f.worldRate); set('paused', f.paused ? 1 : 0)
  set('tickTook', motionTick); set('askedS', motionAsked); set('steppedS', motionStepped); set('answers', motionAnswers)
  set('answerAgeMs', perfNow() - motionAnswerAt); set('bodies', f.bodies)
  motionSkipped = 0; motionTick = NaN; motionAsked = 0; motionStepped = 0; motionAnswers = 0
  const car = f.car
  let hits = 0
  const struck = f.struck
  if (struck?.length) {
    for (let i = struck.length - 1; i >= 0 && struck[i] !== motionStruckSeen; i--) {
      const s = struck[i]
      if (car && (s.a === car.id || s.b === car.id) && !((s.flags ?? 0) & MOTION_ROAD_LOAD)) hits++
    }
    motionStruckSeen = struck[struck.length - 1]
  }
  set('carId', car?.id ?? 0)
  if (car) {
    set('drawnX', car.drawn[0] / CELLS_PER_M); set('drawnY', car.drawn[1] / CELLS_PER_M); set('drawnZ', car.drawn[2] / CELLS_PER_M)
    if (car.solver) { set('solverX', car.solver[0] / CELLS_PER_M); set('solverY', car.solver[1] / CELLS_PER_M); set('solverZ', car.solver[2] / CELLS_PER_M) }
    set('kmh', car.kmh); set('frontX', car.front[0]); set('frontZ', car.front[2]); set('touches', car.touches)
    if (car.solverFront) { set('solverFrontX', car.solverFront[0]); set('solverFrontZ', car.solverFront[2]) }
    set('shownSpeed', car.shownSpeed); set('shownMph', car.shownMph ? 1 : 0)
    set('shake', car.shake ?? NaN); set('room', car.room ?? NaN)
  }
  set('waitingS', motionOut && Number.isFinite(motionTickNow) ? (f.now - motionTickNow) / 1000 : 0)
  set('frame', motionCount); set('submitted', motionSubmits); set('gpuDone', motionGpuDone); set('gpuDoneAt', motionGpuDoneAt)
  set('carHits', hits)
  set('ploughed', car ? motionPloughed.get(car.id) ?? 0 : 0)
  motionPloughed.clear()
  set('eyeX', f.eye[0] / CELLS_PER_M); set('eyeY', f.eye[1] / CELLS_PER_M); set('eyeZ', f.eye[2] / CELLS_PER_M)
  set('yaw', f.yaw); set('pitch', f.pitch); set('fov', (2 * Math.atan(f.tanHalf) * 180) / Math.PI)
  set('keys', f.keys); set('taaReset', f.taaReset ? 1 : 0); set('indoors', f.indoors ? 1 : 0); set('covered', f.covered ? 1 : 0)
  // (With TAA off "asked for" and "was not running" stand on every frame and drop nothing.)
  set('cutBits', f.taaReset ? f.cutBits : f.cutBits & ~(MOTION_CUT.requested | MOTION_CUT['was-inactive']))
}

function motionEvent(now: number, key: number, channel: number, value: number): void {
  const e = motionEvents!
  const o = (motionEventCount % MOTION_EVENTS) * 4
  motionEventCount++
  e[o] = now; e[o + 1] = key; e[o + 2] = channel; e[o + 3] = value
}

/** Starts a look at the bodies of one frame; `motionBody` names each, `motionBodiesEnd` marks those gone. */
export function motionBodiesBegin(): void { motionPlan++ }

/** One body's drawn state on one channel: recorded when it differs from the last. `at`: where it is (cells). */
export function motionBody(now: number, key: number, channel: number, value: number, x = NaN, y = NaN, z = NaN): void {
  if (!motionRows) return
  const id = key * 2 + channel
  const had = motionBodies.get(id)
  if (!had) {
    motionBodies.set(id, { value, seen: motionPlan, x, y, z })
    motionEvent(now, key, channel, value)
    return
  }
  had.seen = motionPlan
  had.x = x; had.y = y; had.z = z
  if (had.value === value) return
  had.value = value
  motionEvent(now, key, channel, value)
}

/** Whatever was drawn on `channel` and was not named since `motionBodiesBegin` is no longer drawn: -2 where `inPicture` says its last place is in this frame's picture. */
export function motionBodiesEnd(now: number, channel: number, inPicture?: (x: number, y: number, z: number) => boolean): void {
  if (!motionRows) return
  for (const [id, b] of motionBodies) {
    if (((id % 2) + 2) % 2 !== channel || b.seen === motionPlan || b.value < 0) continue
    b.value = inPicture?.(b.x, b.y, b.z) ? -2 : -1
    motionEvent(now, (id - channel) / 2, channel, b.value)
  }
}

export interface MotionDump {
  schema: typeof MOTION_SCHEMA
  columns: readonly string[]
  /** Oldest first, one array a drawn frame; null where there was no number. */
  rows: (number | null)[][]
  events: number[][]
  /** Rows and events the rings could not hold. */
  droppedRows: number
  droppedEvents: number
  notRecorded: readonly string[]
  /** Oldest first. */
  slowAnswers: MotionSlowAnswer[]
}

export function motionDump(): MotionDump {
  const rows: (number | null)[][] = [], events: number[][] = []
  const held = Math.min(motionCount, motionSize)
  for (let j = motionCount - held; j < motionCount; j++) {
    const o = (j % motionSize) * NM
    const row: (number | null)[] = new Array(NM)
    for (let c = 0; c < NM; c++) { const v = motionRows![o + c]; row[c] = Number.isFinite(v) ? Math.round(v * 1e5) / 1e5 : null }
    rows.push(row)
  }
  const heldEvents = Math.min(motionEventCount, MOTION_EVENTS)
  for (let j = motionEventCount - heldEvents; j < motionEventCount; j++) {
    const o = (j % MOTION_EVENTS) * 4
    events.push([motionEvents![o], motionEvents![o + 1], motionEvents![o + 2], motionEvents![o + 3]])
  }
  return { schema: MOTION_SCHEMA, columns: MOTION_COLUMNS, rows, events, droppedRows: motionCount - held, droppedEvents: motionEventCount - heldEvents, notRecorded: MOTION_NOT_RECORDED, slowAnswers: motionSlow.slice() }
}

/** Empties the rings, so a recording starts now. */
export function motionReset(): void {
  motionCount = 0; motionEventCount = 0
  motionSkipped = 0; motionTick = NaN; motionAsked = 0; motionStepped = 0; motionAnswers = 0; motionAnswerAt = NaN
  motionTickWall = NaN; motionTickNow = NaN; motionOwed = 0; motionOut = false
  motionStruckSeen = null
  motionSubmits = 0; motionGpuDone = NaN; motionGpuDoneAt = NaN; motionRun++
  motionBodies.clear()
  motionSlow.length = 0
  motionPloughed.clear()
}

/** What the sampler reads of living.ts `Living`: the car ridden, its drawn and solver poses, what struck, every thing's look. */
export interface MotionLiving<T extends { id: number; lookHeld?: boolean; state?: { touches: number } }> {
  readonly riding: T | null
  where(thing: T, source?: 'solver'): { at: readonly number[]; front: readonly number[] } | null
  readonly telemetry: { kmh: number } | null
  readonly driveCam?: { readonly shakeM: number; readonly room: number } | null
  readonly struck: readonly { a: number; b: number; flags?: number }[]
  readonly things: readonly T[]
  pieces(thing: T): { body?: { meshDrawn?: boolean } | undefined; worn: readonly unknown[] }
}

/** The frame loop's part of one drawn frame; the rest the sampler reads from `alive` and `husk`. */
export interface MotionSample<T extends { id: number; lookHeld?: boolean; state?: { touches: number } }> {
  readonly now: number
  readonly simDt: number
  readonly drawDt: number
  readonly worldRate: number
  readonly paused: boolean
  /** World cells. */
  readonly eye: readonly number[]
  /** The camera's own forward (unit): what the picture is drawn along, shake and all. */
  readonly forward: readonly number[]
  readonly right: readonly number[]
  readonly up: readonly number[]
  readonly tanHalf: number
  readonly aspect: number
  readonly indoors: boolean
  readonly taaReset: boolean
  readonly cutBits: number
  held(code: string): boolean
  readonly alive: MotionLiving<T> | null
  /** husk-car.ts `huskStreet()`: `levels` rows are a drawn car's key, level, pixels, then where it is (cells). */
  readonly husk: { stats(): { levels: readonly (readonly number[])[] } } | null
}

const motionEngineBodies = (): number => (globalThis as unknown as { engine?: { bodies?: number } }).engine?.bodies ?? NaN

/** Whether the cover over a move of the player hides the picture yet: it fades in over 140 ms, and all of that is seen. */
function fullyCovered(cover: unknown): boolean {
  return !!cover && Number(getComputedStyle(cover as Element).opacity) > 0.99
}

/** Reads the car, the keys and every body's drawn state, and writes the frame's row. Allocates: call only while on. */
export function motionSample<T extends { id: number; lookHeld?: boolean; state?: { touches: number } }>(f: MotionSample<T>): void {
  if (!motionRows) return
  const alive = f.alive
  let keys = 0
  for (let i = 0; i < MOTION_KEYS.length; i++) if (f.held(MOTION_KEYS[i])) keys |= 1 << i
  let car: MotionCar | null = null
  const page = (globalThis as unknown as { document?: { querySelector(s: string): { textContent: string | null } | null } }).document
  const riding = alive?.riding
  if (riding) {
    const drawn = alive!.where(riding)
    if (drawn) {
      const solver = alive!.where(riding, 'solver')
      // (living/readout.ts's dial: what the player reads, not what it was told.)
      const dial = page?.querySelector('.dh-spd')?.textContent
      car = {
        id: riding.id, drawn: drawn.at, front: drawn.front, solver: solver?.at ?? null, solverFront: solver?.front ?? null,
        kmh: alive!.telemetry?.kmh ?? NaN, touches: riding.state?.touches ?? 0,
        shake: alive!.driveCam?.shakeM, room: alive!.driveCam?.room,
        shownSpeed: dial ? Number(dial) : NaN, shownMph: page?.querySelector('.dh-unit')?.textContent === 'MPH',
      }
    }
  }
  motionFrame({
    now: f.now, simDt: f.simDt, drawDt: f.drawDt, worldRate: f.worldRate, paused: f.paused, bodies: motionEngineBodies(),
    eye: f.eye, yaw: Math.atan2(f.forward[0], -f.forward[2]), pitch: Math.asin(Math.max(-1, Math.min(1, f.forward[1]))), tanHalf: f.tanHalf, keys, taaReset: f.taaReset, cutBits: f.cutBits, indoors: f.indoors,
    covered: fullyCovered(page?.querySelector('#recovery-fade.covered')),
    car, struck: alive?.struck ?? null,
  })
  if (f.husk) {
    motionBodiesBegin()
    for (const [key, level, , x, y, z] of f.husk.stats().levels) motionBody(f.now, key, MOTION_BODY_LOD, level, x, y, z)
    motionBodiesEnd(f.now, MOTION_BODY_LOD, (atX, atY, atZ) => {
      const x = atX - f.eye[0], y = atY - f.eye[1], z = atZ - f.eye[2]
      const ahead = (x * f.forward[0] + y * f.forward[1] + z * f.forward[2]) * f.tanHalf * MOTION_IN_PICTURE
      return ahead > 0 && Math.abs(x * f.right[0] + y * f.right[1] + z * f.right[2]) < ahead * f.aspect && Math.abs(x * f.up[0] + y * f.up[1] + z * f.up[2]) < ahead
    })
  }
  if (alive) {
    motionBodiesBegin()
    for (const thing of alive.things) {
      const look = alive.pieces(thing)
      motionBody(f.now, thing.id, MOTION_BODY_LOOK, (look.body ? 1 : 0) | (look.body?.meshDrawn ? 2 : 0) | (thing.lookHeld ? 4 : 0) | (look.worn.length << 3))
    }
    motionBodiesEnd(f.now, MOTION_BODY_LOOK)
  }
}

/** Turns the motion probe on when asked (`?motion=1`). */
export function motionStart(opts: { readonly on: boolean; readonly frames?: number }): void {
  if (!opts.on || motionRows) return
  motionSize = opts.frames && opts.frames > 0 ? Math.min(Math.floor(opts.frames), PACE_FRAMES_MAX) : MOTION_FRAMES
  motionRows = new Float64Array(motionSize * NM)
  motionEvents = new Float64Array(MOTION_EVENTS * 4)
  motionReset()
  ;(globalThis as unknown as { __motion?: unknown }).__motion = { dump: motionDump, reset: motionReset }
}

// ---------------------------------------------------------------------------------------------------------------
// The frame clock's words (main.ts `clock`, the one timestamp owner)

/** The clock phase that stamps the pace buckets: main.ts takes it on every other timed frame while the probe is on
 *  (phases 0 to 3 are the clock's own round-robin, unchanged). It writes slots 0 to 5 as every phase does, and puts
 *  the GI, TAA and froxel pairs on 6/7, 8/9 and 16/17, the slots phases 1 and 0 time them on. */
export const PACE_CLOCK_PHASE = 4

/**
 * For each clock phase, which [begin, end] slots of main.ts's 18-slot clock time each GPU bucket (`GPU_BUCKETS`
 * order; -1: never in that phase). The pairs follow the clock's rule (each slot written at most once a frame, every
 * pair begun and ended on passes of that frame) and sit on compute passes at both ends. The other buckets have none,
 * from what Chrome's Metal backend did (M1 Pro, Chrome 158, December 2026):
 *   shade, piecesHero  render passes. A render pass's beginning is written as its vertex stage starts, ahead of the
 *                      work before it: the shading pass's read 0.015 ms after the march's first vis pass began, and
 *                      the overlay pass "took" 14 to 17 ms. Stable, and wrong.
 *   visTrace           an end on its last pass (`march-vis-edges`, an indirect dispatch, closing the range slot 0
 *                      opened) lost the device; a stamp on an empty pass after it wrote nothing; and the next pass's
 *                      beginning is a render pass's.
 *   restir             stamps on its passes lost the device (#255, test/sf-device-loss.mjs).
 *   envProbe           compute at both ends (trace, last mip), but only a hero car draws it, and no run could put
 *                      one on the page: a stamp never run on the GPU is not shipped.
 * Phases 0 and 1 already time froxel and TAA (16/17, 8/9) and the whole GI (6/7, cascade begin to SVGF end), so the
 * probe reads those frames with no stamp of its own.
 */
export const PACE_CLOCK_BUCKET_SLOTS: readonly (readonly (readonly [number, number])[])[] = [
  // visTrace, shade, gi, restir, froxel, envProbe, piecesHero, postFx
  [[-1, -1], [-1, -1], [-1, -1], [-1, -1], [16, 17], [-1, -1], [-1, -1], [8, 9]], // phase 0
  [[-1, -1], [-1, -1], [6, 7], [-1, -1], [-1, -1], [-1, -1], [-1, -1], [-1, -1]], // phase 1
  [[-1, -1], [-1, -1], [-1, -1], [-1, -1], [-1, -1], [-1, -1], [-1, -1], [-1, -1]],
  [[-1, -1], [-1, -1], [-1, -1], [-1, -1], [-1, -1], [-1, -1], [-1, -1], [-1, -1]],
  [[-1, -1], [-1, -1], [6, 7], [-1, -1], [16, 17], [-1, -1], [-1, -1], [8, 9]], // the pace phase
]

const gcd = (a: number, b: number): number => { while (b) { const t = a % b; a = b; b = t } return a }

/**
 * Hands the probe a frame's resolved clock words (main.ts, in the clock's readback). `frame` is `paceProbe.frame()`
 * read as the frame was encoded, `phase` the clock phase it was encoded in. Each bucket that ran that frame and has a
 * pair in that phase becomes `timed`, with its end less its begin. A slot nothing wrote this frame holds the last time
 * written to it (0 if never): so a pair counts only where its passes ran, and only if it begins at or after slot 0,
 * which the march (or the planet) writes first in every frame the clock times. Anything else stays `untimed`. Words
 * for a frame no longer in the ring (wrapped, or recorded before a reset) are dropped.
 */
export function paceClockWords(frame: number, phase: number, words: ArrayLike<bigint>): void {
  if (!on || !ring || frame <= 0) return
  const r = ring
  // How many frames back it was recorded: its row, if still held, is that many before the newest.
  const back = serial - frame
  const i = (r.count - 1 - back) % r.size
  if (back < 0 || back >= Math.min(r.count, r.size) || r.serial[i] !== frame) { stats.clockLate++; return }
  const pairs = PACE_CLOCK_BUCKET_SLOTS[phase]
  if (!pairs) return
  const first = words[0]
  let any = false
  for (let b = 0; b < NG; b++) {
    const [begin, end] = pairs[b]
    if (begin < 0 || end >= words.length || r.gpuStatus[i * NG + b] === GPU_IDLE) continue
    const t0 = words[begin], t1 = words[end]
    if (first === 0n || t0 < first || !(t1 > t0)) continue
    const ns = Number(t1 - t0)
    r.gpu[i * NG + b] = ns / 1e6
    r.gpuStatus[i * NG + b] = GPU_TIMED
    stats.gpuTickNs = gcd(ns, stats.gpuTickNs)
    any = true
  }
  if (any) stats.clockFrames++
}

// ---------------------------------------------------------------------------------------------------------------
// The dump: what tools read (oldest frame first; JSON has no NaN, so a missing number is null)

export const PACE_SCHEMA = 'voxelwright.pace-ring/1'

export interface PaceDump {
  schema: typeof PACE_SCHEMA
  meta: Record<string, unknown>
  frames: number
  presentDtMs: (number | null)[]
  targetMs: number[]
  /** The pacer's measured refresh period per frame (absent in dumps from before #704's divisor pacer). */
  refreshMs?: (number | null)[]
  simSteps: number[]
  drawn: boolean[]
  events: number[]
  eye: [number, number, number][]
  cpu: Record<string, (number | null)[]>
  gpu: Record<string, { ms: (number | null)[]; status: string[] }>
  /** The scale each frame was drawn at and the governor's shed steps (absent in dumps from before #704's governor). */
  renderScale?: (number | null)[]
  shed?: number[]
}

const num = (v: number): number | null => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null)

/** The ring as columns, oldest first (allocates: for tools, never per frame). */
export function dumpPaceRing(r: PaceRing, meta: Record<string, unknown> = {}, last?: number): PaceDump {
  const held = Math.min(r.count, r.size)
  const n = last !== undefined ? Math.max(0, Math.min(held, Math.floor(last))) : held
  const first = r.count - n
  const out: PaceDump = { schema: PACE_SCHEMA, meta, frames: n, presentDtMs: [], targetMs: [], refreshMs: [], simSteps: [], drawn: [], events: [], eye: [], cpu: {}, gpu: {}, renderScale: [], shed: [] }
  for (const name of CPU_BUCKETS) out.cpu[name] = []
  for (const name of GPU_BUCKETS) out.gpu[name] = { ms: [], status: [] }
  for (let j = 0; j < n; j++) {
    const i = (first + j) % r.size
    out.presentDtMs.push(num(r.presentDtMs[i]))
    out.targetMs.push(Math.round(r.targetMs[i] * 1000) / 1000)
    out.refreshMs!.push(num(r.refreshMs[i]))
    out.simSteps.push(r.simSteps[i])
    out.drawn.push((r.flags[i] & DRAWN) !== 0)
    out.events.push(r.events[i])
    out.eye.push([num(r.eye[i * 3]) ?? 0, num(r.eye[i * 3 + 1]) ?? 0, num(r.eye[i * 3 + 2]) ?? 0])
    out.renderScale!.push(num(r.renderScale[i]))
    out.shed!.push(r.shed[i])
    for (let k = 0; k < NC; k++) out.cpu[CPU_BUCKETS[k]].push(num(r.cpu[i * NC + k]))
    for (let b = 0; b < NG; b++) {
      const st = r.gpuStatus[i * NG + b]
      out.gpu[GPU_BUCKETS[b]].ms.push(st === GPU_TIMED ? num(r.gpu[i * NG + b]) : null)
      out.gpu[GPU_BUCKETS[b]].status.push(GPU_STATUS_NAMES[st] ?? 'untimed')
    }
  }
  return out
}

export function paceDump(last?: number): PaceDump {
  const meta = { ...paceStatus(), userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'node', devicePixelRatio: typeof devicePixelRatio === 'number' ? devicePixelRatio : 1, screen: typeof screen !== 'undefined' ? [screen.width, screen.height] : null, presentDtIs: 'requestAnimationFrame timestamp delta between drawn frames (not a present time)' }
  return dumpPaceRing(ring ?? createPaceRing(1), meta, last)
}

// ---------------------------------------------------------------------------------------------------------------
// Judging a dump (scripts/frame-pace.mjs and engine/test/frame-pace.mjs share this one copy)

/** The standards (#704), both Quality (locked 30) and Performance (60), measured in whole vsyncs. */
export const PACE_STANDARD = { lockPct: 95, sawtoothP95Ms: 2.5, hitches25x: 0 } as const
/** The old raw-millisecond lock window, kept under `raw` so reports made before the vsync definitions still compare. */
export const RAW_LOCK_TOLERANCE_MS = 1.5
/** An interval over this was a discontinuity the raw figures leave out (the vsync figures count it as a hitch). */
export const RAW_DISCONTINUITY_MS = 1000
/** Nearest-rank percentile of finite values (`p` 0..100): the smallest value with at least p% of values at or below it. */
export function percentile(values: readonly number[], p: number): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return null
  const rank = Math.max(1, Math.ceil((p / 100) * v.length))
  return v[Math.min(v.length, rank) - 1]
}
const mean = (values: readonly number[]): number | null => { const v = values.filter((x) => Number.isFinite(x)); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null }
const median = (values: readonly number[]): number | null => percentile(values, 50)
const r3 = (v: number | null): number | null => (v === null ? null : Math.round(v * 1000) / 1000)

/**
 * The display's refresh period for a run (#704), from the best source it has:
 *   1. `recorded`: the pacer's own measurement, recorded each frame (`refreshMs`); its median. It saw every refresh,
 *      the ones it let go by too, so it holds even for a clean lock whose intervals are all 5 refreshes.
 *   2. The intervals' common period (perf-mode.ts `refreshPeriodOf`): the largest period every interval is a whole
 *      number of. Performance at 165 Hz drew on 3, 4 or 5 refreshes and never 1: its smallest interval was 18.2 ms,
 *      which the old reading took as the period (`lockPct` 67.9% where the page drew no refresh it was asked to).
 *   3. `displayHz`, the probe's own count at start, when the intervals are all one multiple of it.
 * When 1 and 2 disagree (2 is not a whole multiple of 1), `from` says so and 1 is used.
 */
export function measurePeriod(intervals: readonly number[], displayHz = 0, recorded: readonly number[] = []): { periodMs: number; from: string } | null {
  const rec = median(recorded.filter((x) => Number.isFinite(x) && x > 0))
  const common = refreshPeriodOf(intervals.filter((x) => Number.isFinite(x)))
  if (rec !== null) {
    if (common === null) return { periodMs: rec, from: 'pacer refresh (recorded)' }
    const k = common / rec, whole = Math.round(k)
    const agrees = whole >= 1 && Math.abs(k - whole) < 0.05 * whole
    return { periodMs: rec, from: agrees ? `pacer refresh (recorded; the intervals' common period ${r3(common)} ms is ${whole === 1 ? 'the same' : `${whole} of it`})` : `pacer refresh (recorded; the intervals' common period ${r3(common)} ms disagrees)` }
  }
  if (common === null) return null
  if (displayHz > 0) {
    const p = 1000 / displayHz, k = common / p, whole = Math.round(k)
    if (whole >= 2 && Math.abs(k - whole) < 0.05 * whole) return { periodMs: p, from: `display ${displayHz} Hz (every interval is ${whole} refreshes or a multiple: the intervals' common period ${r3(common)} ms)` }
  }
  return { periodMs: common, from: 'intervals\' common period' }
}

export interface BlameLine { bucket: string; kind: 'cpu' | 'gpu'; frame: 'previous' | 'this'; ms: number; baselineMs: number; excessMs: number }
export interface BlamedHitch {
  /** Index in the dump (oldest frame = 0). */
  frame: number
  presentDtMs: number
  /** The interval in whole refreshes (at least 1). */
  vsyncs: number
  targetMs: number
  overMs: number
  ratio: number
  /** The bucket with the largest excess over its own median: what made this interval long. */
  blame: BlameLine | null
  /** The three largest positive excesses, the blamed one first. */
  contributors: BlameLine[]
  events: string[]
  /** Where the eye was when the late interval began (the previous frame), SF world metres. */
  at: [number, number, number]
}

/** The figures as defined before the vsync definitions (#704 gate 2): raw milliseconds, kept so an old report compares. */
export interface RawPace {
  targetMs: number
  targetFrom: string
  lockPct: number | null
  sawtoothP95: number | null
  hitches15x: number
  hitches25x: number
  discontinuities: number
}

export interface PaceReport {
  schema: typeof PACE_REPORT_SCHEMA
  frames: number
  intervals: number
  /** The display's refresh period, measured from the run (see `measurePeriod`), and where it came from. */
  periodMs: number | null
  periodFrom: string
  /** `1000 / periodMs`, to one decimal. */
  refreshHz: number | null
  /** The rate the lock asks of the display: `1000 / targetMs`, to one decimal (33 for Quality on 165 Hz). */
  targetFps: number | null
  /** The page's pacing mode in refreshes per frame (30 on a 60 Hz screen is 2, 60 on 60 Hz is 1). */
  targetVsyncs: number
  /** `targetVsyncs * periodMs`. */
  targetMs: number
  targetFrom: string
  lockPct: number | null
  sawtoothP95: number | null
  /** Share (%) of consecutive frame pairs whose whole-refresh counts differ. */
  alternatingPct: number | null
  /** Frames that missed at least one refresh (`vsyncs >= targetVsyncs + 1`). */
  hitchesMissed: number
  hitches25x: number
  /** The longest interval, ms: kept and counted as a hitch, however long. */
  longestFreezeMs: number | null
  /** Frames at each whole-refresh count: { "2": 6024, "3": 1997, ... }. */
  vsyncHistogram: Record<string, number>
  presentDt: { mean: number | null; p50: number | null; p95: number | null; p99: number | null; max: number | null }
  cpu: Record<string, { mean: number | null; p99: number | null; frames: number }>
  gpu: Record<string, { mean: number | null; p99: number | null; timed: number; untimed: number; idle: number }>
  topHitches: BlamedHitch[]
  /** The dynamic resolution over the run: the scale's min, median and max, the share of frames at the min, and the frames with quality steps shed (null without a scale column). */
  scale: { min: number; p50: number; max: number; atMinPct: number; changes: number; shedFrames: number; shedMax: number } | null
  standard: { lockPct: boolean | null; sawtoothP95: boolean | null; hitches25x: boolean }
  raw: RawPace
  definitions: Record<string, string>
}

/** Report schema: /3 since #704's divisor pacer (the period from the pacer's own refresh or the intervals' common
 *  period, `refreshHz` and `targetFps`). A /2 report's period may be several refreshes: judge it again from its ring. */
export const PACE_REPORT_SCHEMA = 'voxelwright.pace-report/3'

export const PACE_DEFINITIONS = {
  presentDtMs: 'requestAnimationFrame timestamp delta between consecutive drawn (pacer-admitted) frames; not a present time',
  periodMs: 'the display\'s refresh period: the median of the pacer\'s own measurement recorded each frame (refreshMs, from every rAF timestamp); without it, the largest period every interval is a whole number of (perf-mode.ts refreshPeriodOf); when every interval is one multiple of the probe\'s counted display rate, that rate\'s period',
  refreshHz: '1000 / periodMs',
  targetFps: '1000 / targetMs: the rate the lock asks of this display (a whole fraction of refreshHz)',
  vsyncs: 'max(1, round(presentDtMs / periodMs)): the interval in whole refreshes',
  targetVsyncs: 'the pacer\'s lock in refreshes per frame: max(1, round(the targetMs column\'s median non-zero value / periodMs)); 1 when every refresh is drawn',
  lockPct: '100 * share of intervals with vsyncs === targetVsyncs',
  sawtoothP95: 'nearest-rank 95th percentile of |vsyncs[i] - vsyncs[i-1]| * periodMs over consecutive frames, in ms: 0 is even, any alternation scores a whole period',
  alternatingPct: '100 * share of consecutive frame pairs with vsyncs[i] !== vsyncs[i-1]',
  hitchesMissed: 'intervals with vsyncs >= targetVsyncs + 1: a refresh was missed',
  hitches25x: 'intervals with vsyncs >= ceil(2.5 * targetVsyncs)',
  longestFreezeMs: 'the longest interval, however long: a freeze is counted as a hitch, never dropped',
  raw: 'the figures before the vsync definitions, in raw milliseconds: lock within 1.5 ms of the target, sawtooth over raw intervals, hitches over 1.5x and 2.5x the target, intervals over 1000 ms dropped (discontinuities)',
  blame: 'for a late interval ending at frame i: each CPU and GPU bucket of frame i-1 (whose work delayed frame i) and gapMs of frame i, minus that bucket\'s median over the run; the largest excess is blamed',
} as const

/** The old raw-millisecond figures of a dump (what `analysePace` reported before vsyncs; kept under `raw`). */
function rawFigures(dts: readonly number[], d: PaceDump, given: number | undefined): RawPace {
  const locked = d.targetMs.filter((t) => t > 0)
  const hz = Number((d.meta as { displayHz?: number }).displayHz) || 0
  let targetMs: number, targetFrom: string
  if (given && given > 0) { targetMs = given; targetFrom = 'given' }
  else if (locked.length) { targetMs = median(locked)!; targetFrom = 'pacer lock' }
  else if (hz > 0) { targetMs = 1000 / hz; targetFrom = `display ${hz} Hz` }
  else { targetMs = median(dts.filter((v) => v < RAW_DISCONTINUITY_MS)) ?? 1000 / 60; targetFrom = 'median interval' }
  const valid = (i: number) => Number.isFinite(dts[i]) && dts[i] <= RAW_DISCONTINUITY_MS
  let intervals = 0, inLock = 0, h15 = 0, h25 = 0, discontinuities = 0
  const saw: number[] = []
  for (let i = 0; i < dts.length; i++) {
    if (!Number.isFinite(dts[i])) continue
    if (!valid(i)) { discontinuities++; continue }
    intervals++
    if (Math.abs(dts[i] - targetMs) <= RAW_LOCK_TOLERANCE_MS) inLock++
    if (dts[i] > 1.5 * targetMs) h15++
    if (dts[i] > 2.5 * targetMs) h25++
    if (i > 0 && valid(i - 1)) saw.push(Math.abs(dts[i] - dts[i - 1]))
  }
  return { targetMs: r3(targetMs)!, targetFrom, lockPct: intervals ? Math.round((inLock / intervals) * 10000) / 100 : null, sawtoothP95: r3(percentile(saw, 95)), hitches15x: h15, hitches25x: h25, discontinuities }
}

/** The scale column's summary (`PaceReport.scale`). */
function scaleSummary(d: PaceDump): PaceReport['scale'] {
  const sc = (d.renderScale ?? []).filter((v): v is number => v !== null && Number.isFinite(v))
  if (!sc.length) return null
  const lo = Math.min(...sc), sh = d.shed ?? []
  let changes = 0
  for (let i = 1; i < sc.length; i++) if (Math.abs(sc[i] - sc[i - 1]) > 1e-6) changes++
  return { min: r3(lo)!, p50: r3(percentile(sc, 50))!, max: r3(Math.max(...sc))!, atMinPct: Math.round((sc.filter((v) => v <= lo + 1e-6).length / sc.length) * 10000) / 100, changes, shedFrames: sh.filter((v) => v > 0).length, shedMax: sh.length ? Math.max(...sh) : 0 }
}

/**
 * Judges a dump in whole vsyncs. The display's period is measured from the run (`measurePeriod`); the target is the
 * pacer's lock (the `targetMs` column, the median of the non-zero ones; `opts.targetMs` wins) in refreshes, or 1 when
 * the page draws every refresh. The old raw-millisecond figures are kept under `raw`.
 */
export function analysePace(d: PaceDump, opts: { targetMs?: number; top?: number } = {}): PaceReport {
  const n = d.frames
  const locked = d.targetMs.filter((t) => t > 0)
  const hz = Number((d.meta as { displayHz?: number }).displayHz) || 0
  const dts = d.presentDtMs.map((v) => (v === null ? NaN : v))
  const raw = rawFigures(dts, d, opts.targetMs)

  const finite = dts.filter((v) => Number.isFinite(v))
  const measured = measurePeriod(finite, hz, (d.refreshMs ?? []).filter((v): v is number => v !== null))
  let periodMs: number | null = measured?.periodMs ?? (hz > 0 ? 1000 / hz : null)
  let periodFrom = measured?.from ?? (hz > 0 ? `display ${hz} Hz` : 'none')
  let wantMs = 0, targetFrom: string
  if (opts.targetMs && opts.targetMs > 0) { wantMs = opts.targetMs; targetFrom = 'given' }
  else if (locked.length) { wantMs = median(locked)!; targetFrom = 'pacer lock' }
  else targetFrom = 'every refresh'
  if (periodMs === null) { periodMs = wantMs > 0 ? wantMs : 1000 / 60; periodFrom = 'assumed (no intervals, no display rate)' }
  const period = periodMs
  // Nothing in the run was shorter than the lock and the probe counted no display rate: the lock's own interval is the
  // only period there is, so a locked 30 on a 60 Hz screen would read as one refresh a frame. Say so.
  if (wantMs > 0 && hz === 0 && !d.refreshMs?.some((v) => v !== null) && Math.abs(period - wantMs) / wantMs < 0.15) periodFrom += ' (equal to the pacer lock: no shorter interval and no display rate, so refreshes are not resolved)'
  const targetVsyncs = Math.max(1, Math.round(wantMs / period))
  const missedAt = targetVsyncs + 1
  const freezeAt = Math.ceil(2.5 * targetVsyncs)

  const vs = dts.map((v) => (Number.isFinite(v) ? Math.max(1, Math.round(v / period)) : NaN))
  const ints: number[] = []
  const hist: Record<string, number> = {}
  let inLock = 0, missed = 0, h25 = 0, pairs = 0, alternating = 0
  const saw: number[] = []
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(vs[i])) continue
    ints.push(dts[i])
    hist[vs[i]] = (hist[vs[i]] ?? 0) + 1
    if (vs[i] === targetVsyncs) inLock++
    if (vs[i] >= missedAt) missed++
    if (vs[i] >= freezeAt) h25++
    if (i > 0 && Number.isFinite(vs[i - 1])) { pairs++; saw.push(Math.abs(vs[i] - vs[i - 1]) * period); if (vs[i] !== vs[i - 1]) alternating++ }
  }

  const cpuCols: Record<string, number[]> = {}
  const cpu: PaceReport['cpu'] = {}
  const cpuBase: Record<string, number> = {}
  for (const name of CPU_BUCKETS) {
    const col = (d.cpu[name] ?? []).map((v, i) => (v === null || !d.drawn[i] ? NaN : v))
    cpuCols[name] = col
    const fin = col.filter((v) => Number.isFinite(v))
    cpu[name] = { mean: r3(mean(fin)), p99: r3(percentile(fin, 99)), frames: fin.length }
    cpuBase[name] = median(fin) ?? 0
  }
  const gpu: PaceReport['gpu'] = {}
  const gpuBase: Record<string, number> = {}
  for (const name of GPU_BUCKETS) {
    const g = d.gpu[name] ?? { ms: [], status: [] }
    const fin = g.ms.filter((v): v is number => v !== null && Number.isFinite(v))
    const count = (s: string) => g.status.filter((x) => x === s).length
    gpu[name] = { mean: r3(mean(fin)), p99: r3(percentile(fin, 99)), timed: fin.length, untimed: count('untimed'), idle: count('idle') }
    gpuBase[name] = median(fin) ?? 0
  }

  const targetMs = targetVsyncs * period
  const hitches: BlamedHitch[] = []
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(vs[i]) || vs[i] < missedAt) continue
    const lines: BlameLine[] = []
    const p = i - 1
    if (p >= 0 && d.drawn[p]) {
      for (const name of CPU_BUCKETS) {
        if (name === 'gapMs') continue
        const v = cpuCols[name][p]
        if (Number.isFinite(v)) lines.push({ bucket: name, kind: 'cpu', frame: 'previous', ms: r3(v)!, baselineMs: r3(cpuBase[name])!, excessMs: r3(v - cpuBase[name])! })
      }
      for (const name of GPU_BUCKETS) {
        const v = d.gpu[name]?.ms[p]
        if (v !== null && v !== undefined && Number.isFinite(v)) lines.push({ bucket: name, kind: 'gpu', frame: 'previous', ms: r3(v)!, baselineMs: r3(gpuBase[name])!, excessMs: r3(v - gpuBase[name])! })
      }
    }
    const gap = cpuCols.gapMs[i]
    if (Number.isFinite(gap)) lines.push({ bucket: 'gapMs', kind: 'cpu', frame: 'this', ms: r3(gap)!, baselineMs: r3(cpuBase.gapMs)!, excessMs: r3(gap - cpuBase.gapMs)! })
    lines.sort((a, b) => b.excessMs - a.excessMs)
    const ev = (d.events[i] ?? 0) | (p >= 0 ? d.events[p] ?? 0 : 0)
    const at = d.eye[p >= 0 ? p : i] ?? [0, 0, 0]
    hitches.push({
      frame: i, presentDtMs: r3(dts[i])!, vsyncs: vs[i], targetMs: r3(targetMs)!, overMs: r3(dts[i] - targetMs)!, ratio: Math.round((dts[i] / targetMs) * 100) / 100,
      blame: lines[0] && lines[0].excessMs > 0 ? lines[0] : null,
      contributors: lines.filter((l) => l.excessMs > 0).slice(0, 3),
      events: EVENT_NAMES.filter((_, b) => (ev & (1 << b)) !== 0),
      at: [at[0], at[1], at[2]],
    })
  }
  hitches.sort((a, b) => b.presentDtMs - a.presentDtMs || a.frame - b.frame)

  const lockPct = ints.length ? Math.round((inLock / ints.length) * 10000) / 100 : null
  const sawtoothP95 = r3(percentile(saw, 95))
  return {
    schema: PACE_REPORT_SCHEMA,
    frames: n,
    intervals: ints.length,
    periodMs: r3(period),
    periodFrom,
    refreshHz: Math.round(10000 / period) / 10,
    targetFps: Math.round(10000 / targetMs) / 10,
    targetVsyncs,
    targetMs: r3(targetMs)!,
    targetFrom,
    lockPct,
    sawtoothP95,
    alternatingPct: pairs ? Math.round((alternating / pairs) * 10000) / 100 : null,
    hitchesMissed: missed,
    hitches25x: h25,
    longestFreezeMs: ints.length ? r3(Math.max(...ints)) : null,
    vsyncHistogram: hist,
    presentDt: { mean: r3(mean(ints)), p50: r3(percentile(ints, 50)), p95: r3(percentile(ints, 95)), p99: r3(percentile(ints, 99)), max: ints.length ? r3(Math.max(...ints)) : null },
    cpu,
    gpu,
    topHitches: hitches.slice(0, opts.top ?? 8),
    scale: scaleSummary(d),
    standard: {
      lockPct: lockPct === null ? null : lockPct >= PACE_STANDARD.lockPct,
      sawtoothP95: sawtoothP95 === null ? null : sawtoothP95 <= PACE_STANDARD.sawtoothP95Ms,
      hitches25x: h25 <= PACE_STANDARD.hitches25x,
    },
    raw,
    definitions: { ...PACE_DEFINITIONS },
  }
}
