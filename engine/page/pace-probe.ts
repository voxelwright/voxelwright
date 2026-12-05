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
//   targetMs       the interval the frame pacer locks to (features/pacing.ts), 0 when every refresh is drawn.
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
//   eye            where the eye was, SF world metres (x east, y up, z south).
//
// Strictly erasable TypeScript (Node strips the types): engine/test/frame-pace.mjs imports it as it is.
import type { StudioExtension } from './studio/types.ts'

// ---------------------------------------------------------------------------------------------------------------
// What is recorded

/** Frames the ring holds: two minutes at 30 fps, one at 60. */
export const PACE_FRAMES = 3600
/** The most a page may ask for (`?pace-frames=`): ten minutes at 60 fps, about 3.5 MB. */
export const PACE_FRAMES_MAX = 36_000

/**
 * Event bits (`mark`), each raised at its one source:
 *   TILE_SWAP         world.ts `take` (a worker's sector taken in) and far.ts (a far tile's faces uploaded)
 *   ENV_PROBE_WARMUP  march.ts, a warm-up frame of the hero's environment probe
 *   BREAKER_SMASH     racing/pursuit-breakers.ts `Breaker.trigger`: a breaker knocked down (its fall begins)
 *   BODY_SPAWN        street.ts, a race's cars: a rival or police car put on the road (`putOnRoad`) or its drawn
 *                     body taken down by the street (`hide`). Not every body made (pieces.ts `add` raised it once, and
 *                     every street car drawn ticked it on most frames of a drive, so it blamed nothing)
 *   SHADER_COMPILE    march.ts, a pipeline the frame needed and had to wait for
 *   CHECKPOINT_BURST  racing/race-core.ts: the player took a gate (race-core's `checkpoint`, the beacon's burst)
 *   HUD_REFLOW        racing/race-hud.ts: a plate shown or hidden, or the HUD built or taken down (not a number's text)
 */
export const TILE_SWAP = 1 << 0
export const ENV_PROBE_WARMUP = 1 << 1
export const BREAKER_SMASH = 1 << 2
export const BODY_SPAWN = 1 << 3
export const SHADER_COMPILE = 1 << 4
export const CHECKPOINT_BURST = 1 << 5
export const HUD_REFLOW = 1 << 6
export const EVENT_NAMES = ['TILE_SWAP', 'ENV_PROBE_WARMUP', 'BREAKER_SMASH', 'BODY_SPAWN', 'SHADER_COMPILE', 'CHECKPOINT_BURST', 'HUD_REFLOW'] as const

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
}

export function createPaceRing(size = PACE_FRAMES): PaceRing {
  return {
    size, count: 0,
    presentDtMs: new Float32Array(size), targetMs: new Float32Array(size),
    simSteps: new Uint16Array(size), flags: new Uint8Array(size), serial: new Uint32Array(size), events: new Uint16Array(size),
    cpu: new Float32Array(size * NC).fill(NaN), gpu: new Float32Array(size * NG).fill(NaN), gpuStatus: new Uint8Array(size * NG), eye: new Float32Array(size * 3),
  }
}

/** Clears the ring in place (no allocation). */
export function clearPaceRing(r: PaceRing): void {
  r.count = 0
  r.flags.fill(0); r.serial.fill(0); r.events.fill(0); r.cpu.fill(NaN); r.gpu.fill(NaN); r.gpuStatus.fill(0)
}

// ---------------------------------------------------------------------------------------------------------------
// The probe

/** What main.ts's `laps` holds (the frame's own laps, ms), read by name: a keyed read through a helper boxed each double. */
export interface PaceLaps { readonly steer?: number; readonly fallOn?: number; readonly street?: number; readonly update?: number; readonly spoil?: number; readonly step?: number; readonly tend?: number; readonly draw?: number; readonly present?: number }
/** What frameEnd reads of main.ts's `EngineFrame`. */
export interface PaceFrameInfo { readonly steps: number; readonly eye: readonly [number, number, number] }

const CELLS_PER_M = 10

export interface PaceStart {
  /** Whether the page was asked for the probe (`?pace=1`). */
  readonly on: boolean
  /** Frames the ring holds (`?pace-frames=`), PACE_FRAMES unless a run longer than two minutes at 30 fps asks for more. */
  readonly frames?: number
  /** Frames a second the pacer locks drawing at, 0 for every refresh (features/pacing.ts `rate`). */
  readonly rate?: () => number
  /** Whether the page has a frame clock to read GPU times from (`timestamp-query`; main.ts `gpu.canTime`). */
  readonly clocked?: boolean
}

let on = false
let ring: PaceRing | null = null
let rate: () => number = () => 0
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

/** Counts the display's refresh over 120 rAF ticks of its own (once, at start). */
function measureDisplay(): void {
  if (typeof requestAnimationFrame !== 'function') return
  const deltas = new Float64Array(120)
  let n = -1, last = 0
  const tick = (t: number) => {
    if (n >= 0) deltas[n] = t - last
    last = t
    if (++n < deltas.length) { requestAnimationFrame(tick); return }
    const sorted = Array.from(deltas).sort((a, b) => a - b)
    const mid = sorted[sorted.length >> 1]
    stats.displayHz = mid > 0 ? Math.round(1000 / mid) : 0
  }
  requestAnimationFrame(tick)
}

/** Registers the Studio extension once the Studio is up (it may boot after the page, or be booted into it by the game hub). */
function registerWhenStudio(ext: StudioExtension): void {
  const find = () => (globalThis as unknown as { engine?: { studio?: { registerExtension?(e: StudioExtension): unknown } } }).engine?.studio
  const tryNow = () => { const s = find(); if (s?.registerExtension) { s.registerExtension(ext); return true } return false }
  if (tryNow() || typeof setInterval !== 'function') return
  // Asked every half second for two minutes: a page with no Studio by then has none to be read through (the ring is
  // still kept; a Studio booted later can be handed `paceExtension()`).
  let tries = 240
  const timer = setInterval(() => { if (tryNow() || --tries <= 0) clearInterval(timer) }, 500)
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

/** The Studio extension: tools agents (MCP `game_ext_pace_*`) and scripts/frame-pace.mjs read the ring through. */
export function paceExtension(): StudioExtension {
  return {
    id: 'pace',
    title: 'Frame pace',
    gameTools: [
      { name: 'status', access: 'observe', description: 'Frame-pace probe (?pace=1): whether it records, frames held, GPU timing (untimed: which passes ran, no durations) and the measured display rate.', schema: { type: 'object', properties: {} }, run: () => paceStatus() },
      { name: 'dump', access: 'observe', description: 'The frame-pace ring (up to 3,600 frames, oldest first) as columns: presentDtMs, targetMs, simSteps, CPU buckets, GPU buckets with status (which passes ran), events, eye in SF metres. scripts/frame-pace.mjs --dump reads it.', schema: { type: 'object', properties: { last: { type: 'number', description: 'Only the newest N frames.' } } }, run: (_ctx, args) => paceDump(typeof args.last === 'number' ? args.last : undefined) },
      { name: 'reset', access: 'act', description: 'Empties the frame-pace ring so a measurement starts now.', schema: { type: 'object', properties: {} }, run: () => { paceReset(); return paceStatus() } },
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
  }
}

/** Empties the ring and the frame state (the next frame starts a fresh interval). */
export function paceReset(): void {
  if (ring) clearPaceRing(ring)
  clocks[0] = NaN; clocks[1] = NaN; row = -1; pendingEvents = 0; ran = 0
  stats.framesRecorded = 0; stats.clockFrames = 0; stats.clockLate = 0; stats.gpuTickNs = 0
}

/** The probe's entry points; main.ts calls each once a frame at its one place. */
export const paceProbe = {
  /** Turns the probe on when asked (`?pace=1`), allocating the ring. */
  start(opts: PaceStart): void {
    if (!opts.on || on) return
    on = true
    startedAt = new Date().toISOString()
    ring = createPaceRing(opts.frames && opts.frames > 0 ? Math.min(Math.floor(opts.frames), PACE_FRAMES_MAX) : PACE_FRAMES)
    rate = opts.rate ?? (() => 0)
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
    const fps = rate()
    r.targetMs[row] = fps > 0 ? 1000 / fps : 0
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
  frameEnd(laps: PaceLaps, frame: PaceFrameInfo): void {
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
    r.eye[row * 3] = frame.eye[0] / CELLS_PER_M; r.eye[row * 3 + 1] = frame.eye[1] / CELLS_PER_M; r.eye[row * 3 + 2] = frame.eye[2] / CELLS_PER_M
    for (let b = 0; b < NG; b++) if (ran & (1 << b)) r.gpuStatus[row * NG + b] = GPU_UNTIMED
    ran = 0
    stats.framesRecorded++
    clocks[1] = performance.now()
  },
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
  simSteps: number[]
  drawn: boolean[]
  events: number[]
  eye: [number, number, number][]
  cpu: Record<string, (number | null)[]>
  gpu: Record<string, { ms: (number | null)[]; status: string[] }>
}

const num = (v: number): number | null => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null)

/** The ring as columns, oldest first (allocates: for tools, never per frame). */
export function dumpPaceRing(r: PaceRing, meta: Record<string, unknown> = {}, last?: number): PaceDump {
  const held = Math.min(r.count, r.size)
  const n = last !== undefined ? Math.max(0, Math.min(held, Math.floor(last))) : held
  const first = r.count - n
  const out: PaceDump = { schema: PACE_SCHEMA, meta, frames: n, presentDtMs: [], targetMs: [], simSteps: [], drawn: [], events: [], eye: [], cpu: {}, gpu: {} }
  for (const name of CPU_BUCKETS) out.cpu[name] = []
  for (const name of GPU_BUCKETS) out.gpu[name] = { ms: [], status: [] }
  for (let j = 0; j < n; j++) {
    const i = (first + j) % r.size
    out.presentDtMs.push(num(r.presentDtMs[i]))
    out.targetMs.push(Math.round(r.targetMs[i] * 1000) / 1000)
    out.simSteps.push(r.simSteps[i])
    out.drawn.push((r.flags[i] & DRAWN) !== 0)
    out.events.push(r.events[i])
    out.eye.push([num(r.eye[i * 3]) ?? 0, num(r.eye[i * 3 + 1]) ?? 0, num(r.eye[i * 3 + 2]) ?? 0])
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

/** The standards (#704): both Quality (locked 30) and Performance (60). */
export const PACE_STANDARD = { lockPct: 95, lockToleranceMs: 1.5, sawtoothP95Ms: 2.5, hitches25x: 0 } as const
/** An interval longer than this is a discontinuity (a hidden tab, a breakpoint), not a hitch, and is left out. */
export const DISCONTINUITY_MS = 1000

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

export interface BlameLine { bucket: string; kind: 'cpu' | 'gpu'; frame: 'previous' | 'this'; ms: number; baselineMs: number; excessMs: number }
export interface BlamedHitch {
  /** Index in the dump (oldest frame = 0). */
  frame: number
  presentDtMs: number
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

export interface PaceReport {
  schema: 'voxelwright.pace-report/1'
  frames: number
  intervals: number
  discontinuities: number
  targetMs: number
  targetFrom: string
  lockPct: number | null
  sawtoothP95: number | null
  hitches15x: number
  hitches25x: number
  presentDt: { mean: number | null; p50: number | null; p95: number | null; p99: number | null; max: number | null }
  cpu: Record<string, { mean: number | null; p99: number | null; frames: number }>
  gpu: Record<string, { mean: number | null; p99: number | null; timed: number; untimed: number; idle: number }>
  topHitches: BlamedHitch[]
  standard: { lockPct: boolean | null; sawtoothP95: boolean | null; hitches25x: boolean }
  definitions: Record<string, string>
}

export const PACE_DEFINITIONS = {
  presentDtMs: 'requestAnimationFrame timestamp delta between consecutive drawn (pacer-admitted) frames; not a present time',
  lockPct: '100 * share of intervals with |presentDtMs - targetMs| <= 1.5 ms',
  sawtoothP95: 'nearest-rank 95th percentile of |presentDtMs[i] - presentDtMs[i-1]| over consecutive intervals',
  hitches15x: 'intervals with presentDtMs > 1.5 * targetMs',
  hitches25x: 'intervals with presentDtMs > 2.5 * targetMs',
  blame: 'for a late interval ending at frame i: each CPU and GPU bucket of frame i-1 (whose work delayed frame i) and gapMs of frame i, minus that bucket\'s median over the run; the largest excess is blamed',
  discontinuity: `an interval over ${DISCONTINUITY_MS} ms (hidden tab, breakpoint): excluded from every figure`,
} as const

/**
 * Judges a dump. `targetMs` wins; otherwise the frames' own lock (`targetMs` column, the median of the non-zero ones),
 * otherwise the display's interval (`meta.displayHz`), otherwise the median interval.
 */
export function analysePace(d: PaceDump, opts: { targetMs?: number; top?: number } = {}): PaceReport {
  const n = d.frames
  const locked = d.targetMs.filter((t) => t > 0)
  const hz = Number((d.meta as { displayHz?: number }).displayHz) || 0
  const dts = d.presentDtMs.map((v) => (v === null ? NaN : v))
  let targetMs: number, targetFrom: string
  if (opts.targetMs && opts.targetMs > 0) { targetMs = opts.targetMs; targetFrom = 'given' }
  else if (locked.length) { targetMs = median(locked)!; targetFrom = 'pacer lock' }
  else if (hz > 0) { targetMs = 1000 / hz; targetFrom = `display ${hz} Hz` }
  else { targetMs = median(dts.filter((v) => v < DISCONTINUITY_MS)) ?? 1000 / 60; targetFrom = 'median interval' }

  const valid = (i: number) => Number.isFinite(dts[i]) && dts[i] <= DISCONTINUITY_MS
  const ints: number[] = []
  let discontinuities = 0, inLock = 0, h15 = 0, h25 = 0
  const saw: number[] = []
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(dts[i])) continue
    if (!valid(i)) { discontinuities++; continue }
    ints.push(dts[i])
    if (Math.abs(dts[i] - targetMs) <= PACE_STANDARD.lockToleranceMs) inLock++
    if (dts[i] > 1.5 * targetMs) h15++
    if (dts[i] > 2.5 * targetMs) h25++
    if (i > 0 && valid(i - 1)) saw.push(Math.abs(dts[i] - dts[i - 1]))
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

  const hitches: BlamedHitch[] = []
  for (let i = 0; i < n; i++) {
    if (!valid(i) || dts[i] <= 1.5 * targetMs) continue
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
      frame: i, presentDtMs: r3(dts[i])!, targetMs: r3(targetMs)!, overMs: r3(dts[i] - targetMs)!, ratio: Math.round((dts[i] / targetMs) * 100) / 100,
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
    schema: 'voxelwright.pace-report/1',
    frames: n,
    intervals: ints.length,
    discontinuities,
    targetMs: r3(targetMs)!,
    targetFrom,
    lockPct,
    sawtoothP95,
    hitches15x: h15,
    hitches25x: h25,
    presentDt: { mean: r3(mean(ints)), p50: r3(percentile(ints, 50)), p95: r3(percentile(ints, 95)), p99: r3(percentile(ints, 99)), max: ints.length ? r3(Math.max(...ints)) : null },
    cpu,
    gpu,
    topHitches: hitches.slice(0, opts.top ?? 8),
    standard: {
      lockPct: lockPct === null ? null : lockPct >= PACE_STANDARD.lockPct,
      sawtoothP95: sawtoothP95 === null ? null : sawtoothP95 <= PACE_STANDARD.sawtoothP95Ms,
      hitches25x: h25 <= PACE_STANDARD.hitches25x,
    },
    definitions: { ...PACE_DEFINITIONS },
  }
}
