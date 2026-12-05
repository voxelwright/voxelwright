// A race on a San Francisco course (courses.ts): the phases, the countdown and its launch window, who has taken
// which gate, the standings, split deltas against the best run, best times kept in storage, and instant restart.
//
//   idle --start--> countdown --3, 2, 1, GO--> racing --the player finishes--> finished
//   countdown, racing, finished --abort--> aborted;  any but idle --restart--> countdown;  any --reset--> idle
//
// It draws nothing, moves no car and reads no clock or key by itself: the caller steps it with a millisecond clock
// (`step(nowMs)`; the countdown starts at the first step after `start` or `restart`), reports where each racer is (`report`), passes throttle edges (`throttle`) and R presses
// (`restartKey`). HUD, sound and AI subscribe to its events (`on`, or the `listeners` option) and never reach into
// its state. Everything is in world metres, [x, z] on the ground and y up, as courses.ts has it.
//
// A gate is taken when the path between two reports passes within its radius (a swept test, so a car at 90 m/s
// cannot jump one), at the time interpolated along that path. A jump longer than TELEPORT_M between two reports is a
// respawn, not driving, and takes nothing.
import { lapGates, type Course, type Gate, type XZ } from './courses.ts'
import { save } from '../save.ts'
import { CHECKPOINT_BURST, mark } from '../pace-probe.ts'

export type RacePhase = 'idle' | 'countdown' | 'racing' | 'finished' | 'aborted'

/** 3, 2, 1, GO: a second each. */
export const COUNTDOWN_MS = 3000
/**
 * The launch window around GO (ms). Throttle pressed from `perfectEarlyMs` before GO to `perfectLateMs` after is a
 * perfect launch; later, up to `goodLateMs`, a good one. Held down from before the window is a bogged, early launch:
 * no boost. `boostMs` is how long the boost lasts at full strength; the car module scales its push by `boost`.
 */
export const LAUNCH = { perfectEarlyMs: 250, perfectLateMs: 100, goodLateMs: 350, perfectBoost: 1, goodBoost: 0.5, boostMs: 1500 } as const
/** Farther than this (metres) between two reports is a respawn or a teleport: it takes no gate. */
export const TELEPORT_M = 150
/** Where best times live in storage; the course's id and rev follow, so a moved gate starts a new record. */
export const BEST_KEY = 'voxelwright.race.best.v1'

export type LaunchGrade = 'perfect' | 'good' | 'early' | 'none'

export interface LaunchResult {
  readonly racerId: string
  readonly grade: LaunchGrade
  /** 0 to 1: how hard the launch boost pushes. */
  readonly boost: number
  readonly boostMs: number
  /** When the throttle went down, from GO (negative is before); null when it never did in time. */
  readonly offsetMs: number | null
}

export interface RacerSpec {
  readonly id: string
  readonly name?: string
  /** The local player: best times, deltas and the finished phase follow this racer. At most one. */
  readonly player?: boolean
}

export interface Standing {
  readonly racerId: string
  readonly name: string
  /** 1 is first. */
  readonly place: number
  readonly finished: boolean
  readonly finishMs: number | null
  /** Gates taken so far, every lap counted. */
  readonly taken: number
  readonly total: number
  /** Metres to the nearest gate it may take next (0 once finished). */
  readonly distanceM: number
  /** The lap it is on, from 1 (circuits; 1 otherwise). */
  readonly lap: number
}

export interface CountdownEvent { readonly count: 3 | 2 | 1 | 0 }
export interface CheckpointEvent {
  readonly racerId: string
  readonly gate: Gate
  /** Index in the course's checkpoints, or -1 for the finish (or a circuit's start/finish line). */
  readonly gateIndex: number
  /** The lap it was taken on, from 1. */
  readonly lap: number
  /** Gates taken in this race so far, this one included. */
  readonly taken: number
  readonly total: number
  /** Race time when taken, and since the gate before. */
  readonly splitMs: number
  readonly sectorMs: number
  /** The best run's split at this gate (the player only), and this split less it: negative is ahead. */
  readonly bestSplitMs: number | null
  readonly deltaMs: number | null
}
export interface LapEvent {
  readonly racerId: string
  /** The lap just completed, from 1. */
  readonly lap: number
  readonly lapMs: number
  /** The best lap before this one (the player only), and this lap less it. */
  readonly bestLapMs: number | null
  readonly deltaMs: number | null
}
export interface FinishEvent {
  readonly racerId: string
  readonly totalMs: number
  readonly place: number
  /** The player's record before this run, and whether this run beat it. */
  readonly previousBestMs: number | null
  readonly newBest: boolean
  /** Whether the new best reached storage (false: none was set, or storage refused it). */
  readonly saved: boolean
}
export interface ResetEvent { readonly reason: 'restart' | 'idle' }
export interface PhaseEvent { readonly phase: RacePhase; readonly from: RacePhase }

export interface RaceEvents {
  countdown: CountdownEvent
  launch: LaunchResult
  checkpoint: CheckpointEvent
  lap: LapEvent
  finish: FinishEvent
  reset: ResetEvent
  phase: PhaseEvent
}

/** The same events by the names a module may pass in `listeners`. */
export interface RaceListeners {
  onCountdown(e: CountdownEvent): void
  onLaunch(e: LaunchResult): void
  onCheckpoint(e: CheckpointEvent): void
  onLap(e: LapEvent): void
  onFinish(e: FinishEvent): void
  onReset(e: ResetEvent): void
  onPhase(e: PhaseEvent): void
}

/** Where best times are kept: the save on the page (`pageStorage`), a Map in a check. */
export interface RaceStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface BestRun {
  /** The fastest finished run; null when only a lap has been kept. */
  readonly totalMs: number | null
  /** Race time at each gate of that run, in the order taken. */
  readonly splits: readonly number[]
  /** The best single lap (circuits), from any run. */
  readonly lapMs: number | null
}

export interface RaceOptions {
  readonly racers: readonly RacerSpec[]
  /** Defaults to the save (`pageStorage`) where there is a window; null keeps nothing. */
  readonly storage?: RaceStorage | null
  readonly listeners?: Partial<RaceListeners>
}

/** What a beacon draws for one racer: the gates it may take next, and the one after (ordered courses). */
export interface BeaconTargets {
  readonly next: readonly Gate[]
  readonly after: Gate | null
  /** The next gate is the finish (or a circuit's line on its last lap). */
  readonly finishNext: boolean
}

export interface Race {
  readonly course: Course
  readonly phase: RacePhase
  /** Race time: negative during the countdown, frozen at the player's finish. */
  readonly clockMs: number
  /** True during the countdown: cars hold still. */
  readonly controlsLocked: boolean
  start(): boolean
  restart(): boolean
  abort(): boolean
  reset(): void
  step(nowMs: number): void
  report(racerId: string, x: number, z: number, y?: number): void
  throttle(racerId: string, down: boolean, atMs?: number): void
  standings(): Standing[]
  launchOf(racerId: string): LaunchResult | null
  targets(racerId: string): BeaconTargets
  best(): BestRun | null
  on<K extends keyof RaceEvents>(type: K, fn: (e: RaceEvents[K]) => void): () => void
}

interface RacerState {
  readonly spec: RacerSpec
  readonly order: number
  x: number; z: number; y: number | undefined
  seen: boolean
  /** Clock time of the last report. */
  at: number
  /** Ordered courses: index into lapGates (the last is the finish). Open: unused. */
  next: number
  /** Open courses: which checkpoints are taken this run. */
  readonly hit: boolean[]
  lap: number
  taken: number
  lastSplitMs: number
  lapStartMs: number
  finishMs: number | null
  readonly splits: number[]
  throttleDownAt: number | null
  launch: LaunchResult | null
}

const LISTENER_NAMES: { [K in keyof RaceEvents]: keyof RaceListeners } = {
  countdown: 'onCountdown', launch: 'onLaunch', checkpoint: 'onCheckpoint', lap: 'onLap', finish: 'onFinish', reset: 'onReset', phase: 'onPhase',
}

export function bestKey(course: Course): string {
  return `${BEST_KEY}/${course.id}@${course.rev}`
}

const finiteMs = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0

/** A stored best run, or null when there is none or it is not one (a hand-edited or older entry is ignored). */
export function readBest(storage: RaceStorage | null, course: Course): BestRun | null {
  if (!storage) return null
  let text: string | null
  try { text = storage.getItem(bestKey(course)) } catch { return null }
  if (!text) return null
  try {
    const v = JSON.parse(text) as Partial<BestRun> | null
    if (!v || typeof v !== 'object' || !Array.isArray(v.splits) || !v.splits.every(finiteMs)) return null
    const totalMs = finiteMs(v.totalMs) ? v.totalMs : null, lapMs = finiteMs(v.lapMs) ? v.lapMs : null
    if (totalMs === null && lapMs === null) return null
    return { totalMs, splits: totalMs === null ? [] : v.splits, lapMs }
  } catch { return null }
}

function writeBest(storage: RaceStorage | null, course: Course, best: BestRun): boolean {
  if (!storage) return false
  try { storage.setItem(bestKey(course), JSON.stringify(best)); return true } catch { return false }
}

/**
 * The page's best times: every course's under one kept setting (`save.prefs` `voxelwright.race.best.v1`, a map from
 * `bestKey` to the run's JSON). A course kept under its own localStorage key before the save (#709) is still read
 * from there until it is next beaten.
 */
function pageStorage(): RaceStorage | null {
  if (typeof window === 'undefined') return null
  const all = (): Record<string, string> => {
    try { const m: unknown = JSON.parse(save.prefs.getItem(BEST_KEY) ?? '{}'); return m && typeof m === 'object' && !Array.isArray(m) ? m as Record<string, string> : {} } catch { return {} }
  }
  return {
    getItem(key) {
      const kept = all()[key]
      if (typeof kept === 'string') return kept
      try { return window.localStorage.getItem(key) } catch { return null }
    },
    setItem(key, value) { save.prefs.setItem(BEST_KEY, JSON.stringify({ ...all(), [key]: value })) },
  }
}

/** Where `n` cars line up: two columns behind the start, 7 m apart across and 9 m back per row. [x, z] metres. */
export function gridSlots(course: Course, n: number): XZ[] {
  const h = (course.start.headingDeg * Math.PI) / 180
  const fx = Math.sin(h), fz = -Math.cos(h) // forward, with z counted south
  const rx = Math.cos(h), rz = Math.sin(h) // to the right of forward
  const out: XZ[] = []
  for (let i = 0; i < n; i++) {
    const back = 9 * Math.floor(i / 2) + (i % 2) * 4.5, side = i % 2 ? 3.5 : -3.5
    out.push([course.start.at[0] - fx * back + rx * side, course.start.at[1] - fz * back + rz * side])
  }
  return out
}

/**
 * Where along the path a–b (from 0 to 1) it comes nearest `c`, and whether that is within `r`. Returns -1 when the
 * path misses the circle.
 */
export function sweepHit(ax: number, az: number, bx: number, bz: number, c: XZ, r: number): number {
  const dx = bx - ax, dz = bz - az, len2 = dx * dx + dz * dz
  let u = len2 > 0 ? ((c[0] - ax) * dx + (c[1] - az) * dz) / len2 : 0
  u = Math.max(0, Math.min(1, u))
  const px = ax + u * dx - c[0], pz = az + u * dz - c[1]
  if (px * px + pz * pz > r * r) return -1
  // The first point of the path inside the circle, not the nearest: a car that enters it is through the gate.
  if (len2 > 0) {
    const t = Math.sqrt(Math.max(0, r * r - (px * px + pz * pz)) / len2)
    u = Math.max(0, u - t)
  }
  return u
}

export function createRace(course: Course, options: RaceOptions): Race {
  if (!options.racers.length) throw new Error('a race needs at least one racer')
  const ids = new Set<string>()
  for (const r of options.racers) {
    if (ids.has(r.id)) throw new Error(`racer ${r.id} is listed twice`)
    ids.add(r.id)
  }
  if (options.racers.filter((r) => r.player).length > 1) throw new Error('a race has at most one player')
  const storage = options.storage === undefined ? pageStorage() : options.storage
  const gates = lapGates(course)
  const ordered = course.mode !== 'open'
  const total = ordered ? gates.length * course.laps : gates.length
  const finishIndex = gates.length - 1

  const listeners: { [K in keyof RaceEvents]: Set<(e: RaceEvents[K]) => void> } = {
    countdown: new Set(), launch: new Set(), checkpoint: new Set(), lap: new Set(), finish: new Set(), reset: new Set(), phase: new Set(),
  }
  const emit = <K extends keyof RaceEvents>(type: K, e: RaceEvents[K]) => {
    for (const fn of listeners[type]) {
      // One broken subscriber (a HUD) must not stop the race or the others hearing it.
      try { fn(e) } catch (err) { console.error(`race ${type} listener failed`, err) }
    }
  }
  const on = <K extends keyof RaceEvents>(type: K, fn: (e: RaceEvents[K]) => void) => {
    listeners[type].add(fn)
    return () => { listeners[type].delete(fn) }
  }
  if (options.listeners) {
    for (const type of Object.keys(LISTENER_NAMES) as (keyof RaceEvents)[]) {
      const fn = options.listeners[LISTENER_NAMES[type]]
      if (fn) on(type, fn as (e: RaceEvents[typeof type]) => void)
    }
  }

  const racers: RacerState[] = options.racers.map((spec, order) => ({
    spec, order, x: 0, z: 0, y: undefined, seen: false, at: 0, next: 0, hit: course.checkpoints.map(() => false), lap: 0, taken: 0,
    lastSplitMs: 0, lapStartMs: 0, finishMs: null, splits: [], throttleDownAt: null, launch: null,
  }))
  const byId = new Map(racers.map((r) => [r.spec.id, r]))
  const player = racers.find((r) => r.spec.player) ?? null

  let phase: RacePhase = 'idle'
  let now = 0
  let goAt = 0
  /** The countdown numbers still to announce: 3, 2, 1, then 0 for GO. */
  let nextCount = 3
  /** Whether GO is set: a countdown begins at the first step after start or restart, so a clock last stepped long
   * ago (or never) does not count it down in one frame. */
  let anchored = false
  const stored = readBest(storage, course)
  /** The record this run is measured against: splits change only when a run finishes, the lap whenever one is beaten. */
  let bestTotalMs = stored?.totalMs ?? null
  let bestSplits: readonly number[] = stored?.splits ?? []
  let bestLapMs = stored?.lapMs ?? null
  const saveBest = () => writeBest(storage, course, { totalMs: bestTotalMs, splits: bestSplits, lapMs: bestLapMs })
  let finishedCount = 0

  const racer = (id: string) => {
    const r = byId.get(id)
    if (!r) throw new Error(`no racer ${id} in this race`)
    return r
  }
  const setPhase = (to: RacePhase) => {
    if (to === phase) return
    const from = phase
    phase = to
    emit('phase', { phase: to, from })
  }
  const clearRun = () => {
    finishedCount = 0
    for (const r of racers) {
      // The car is put back on the grid by whoever owns it: the next report is a jump, not a drive through gates.
      r.seen = false
      r.next = 0; r.lap = 0; r.taken = 0; r.lastSplitMs = 0; r.lapStartMs = 0; r.finishMs = null
      r.hit.fill(false)
      r.splits.length = 0
      r.launch = null
    }
  }
  const beginCountdown = () => {
    anchored = false
    nextCount = 3
    setPhase('countdown')
  }
  const announceCounts = () => {
    while (phase === 'countdown' && nextCount >= 0 && now >= goAt - nextCount * 1000) {
      const count = nextCount as 3 | 2 | 1 | 0
      nextCount--
      if (count === 0) {
        setPhase('racing')
        emit('countdown', { count })
        for (const r of racers) settleLaunchAtGo(r)
      } else emit('countdown', { count })
    }
  }

  const launchResult = (r: RacerState, grade: LaunchGrade, offsetMs: number | null): LaunchResult => {
    const boost = grade === 'perfect' ? LAUNCH.perfectBoost : grade === 'good' ? LAUNCH.goodBoost : 0
    return { racerId: r.spec.id, grade, boost, boostMs: boost > 0 ? LAUNCH.boostMs : 0, offsetMs }
  }
  const settleLaunch = (r: RacerState, grade: LaunchGrade, offsetMs: number | null) => {
    r.launch = launchResult(r, grade, offsetMs)
    emit('launch', r.launch)
  }
  // At GO: a throttle already down is judged by when it went down. One still up waits for its press (`throttle`).
  const settleLaunchAtGo = (r: RacerState) => {
    if (r.throttleDownAt === null) return
    const offset = r.throttleDownAt - goAt
    settleLaunch(r, offset >= -LAUNCH.perfectEarlyMs ? 'perfect' : 'early', offset)
  }

  const gateAt = (i: number) => gates[i]
  const levelOk = (g: Gate, y: number | undefined) => g.floorM === undefined || (y !== undefined && Math.abs(y - g.floorM) <= (g.bandM ?? 0))
  const targetsOf = (r: RacerState): Gate[] => {
    if (r.finishMs !== null) return []
    if (ordered) return [gateAt(r.next)]
    const open = course.checkpoints.filter((_, i) => !r.hit[i])
    return open.length ? open : [course.finish]
  }

  const take = (r: RacerState, g: Gate, atMs: number) => {
    const splitMs = Math.max(0, Math.round(atMs - goAt))
    const sectorMs = splitMs - r.lastSplitMs
    r.lastSplitMs = splitMs
    r.taken++
    const isPlayer = r === player
    if (isPlayer) mark(CHECKPOINT_BURST)
    const k = r.splits.length
    r.splits.push(splitMs)
    const bestSplitMs = isPlayer && k < bestSplits.length ? bestSplits[k] : null
    const gateIndex = course.checkpoints.indexOf(g)
    emit('checkpoint', {
      racerId: r.spec.id, gate: g, gateIndex, lap: r.lap + 1, taken: r.taken, total, splitMs, sectorMs,
      bestSplitMs, deltaMs: bestSplitMs === null ? null : splitMs - bestSplitMs,
    })
    if (ordered) {
      if (r.next < finishIndex) { r.next++; return }
      // The finish, or a circuit's line.
      r.lap++
      if (course.mode === 'circuit') {
        const lapMs = splitMs - r.lapStartMs
        r.lapStartMs = splitMs
        const before = isPlayer ? bestLapMs : null
        emit('lap', { racerId: r.spec.id, lap: r.lap, lapMs, bestLapMs: before, deltaMs: before === null ? null : lapMs - before })
        // A best lap is kept as soon as it is driven: a run abandoned after it still set it.
        if (isPlayer && (before === null || lapMs < before)) { bestLapMs = lapMs; saveBest() }
      }
      if (r.lap < course.laps) { r.next = 0; return }
      finishRacer(r, splitMs)
      return
    }
    if (gateIndex >= 0) { r.hit[gateIndex] = true; return }
    r.lap = 1
    finishRacer(r, splitMs)
  }
  const finishRacer = (r: RacerState, totalMs: number) => {
    r.finishMs = totalMs
    finishedCount++
    const place = finishedCount
    if (r !== player) {
      emit('finish', { racerId: r.spec.id, totalMs, place, previousBestMs: null, newBest: false, saved: false })
      if (!player && finishedCount === racers.length) setPhase('finished')
      return
    }
    const previous = bestTotalMs
    const newBest = previous === null || totalMs < previous
    let saved = false
    if (newBest) {
      bestTotalMs = totalMs
      bestSplits = [...r.splits]
      saved = saveBest()
    }
    setPhase('finished')
    emit('finish', { racerId: r.spec.id, totalMs, place, previousBestMs: previous, newBest, saved })
  }

  const sweep = (r: RacerState, x: number, z: number, y: number | undefined, atMs: number) => {
    let ax = r.x, az = r.z, ay = r.y, aAt = r.at
    // Fast cars on close gates take several in one report: each from where the last one was taken.
    for (let guard = 0; guard < gates.length + 1; guard++) {
      let firstU = 2, first: Gate | null = null
      for (const g of targetsOf(r)) {
        const u = sweepHit(ax, az, x, z, g.at, g.radiusM)
        if (u < 0 || u >= firstU) continue
        const yAt = ay === undefined || y === undefined ? undefined : ay + (y - ay) * u
        if (!levelOk(g, yAt)) continue
        firstU = u
        first = g
      }
      if (!first) return
      const tAt = aAt + (atMs - aAt) * firstU
      take(r, first, tAt)
      ax = ax + (x - ax) * firstU; az = az + (z - az) * firstU
      ay = ay === undefined || y === undefined ? y : ay + (y - ay) * firstU
      aAt = tAt
    }
  }

  const self: Race = {
    course,
    get phase() { return phase },
    get clockMs() {
      if (phase === 'idle') return 0
      if (!anchored) return -COUNTDOWN_MS
      if (player?.finishMs != null) return player.finishMs
      return now - goAt
    },
    get controlsLocked() { return phase === 'countdown' },
    start() {
      if (phase !== 'idle') return false
      clearRun()
      beginCountdown()
      return true
    },
    restart() {
      if (phase === 'idle') return false
      clearRun()
      emit('reset', { reason: 'restart' })
      beginCountdown()
      return true
    },
    abort() {
      if (phase !== 'countdown' && phase !== 'racing' && phase !== 'finished') return false
      setPhase('aborted')
      return true
    },
    reset() {
      clearRun()
      setPhase('idle')
      emit('reset', { reason: 'idle' })
    },
    step(nowMs) {
      if (!Number.isFinite(nowMs)) return
      now = Math.max(now, nowMs)
      if (phase === 'countdown' && !anchored) { goAt = now + COUNTDOWN_MS; anchored = true }
      if (phase === 'countdown') announceCounts()
      if (phase === 'racing' || phase === 'finished') {
        // A launch nobody pressed for, settled once the window has closed.
        for (const r of racers) if (!r.launch && now > goAt + LAUNCH.goodLateMs) settleLaunch(r, 'none', null)
      }
    },
    report(racerId, x, z, y) {
      const r = racer(racerId)
      if (!Number.isFinite(x) || !Number.isFinite(z)) return
      const live = (phase === 'racing' || phase === 'finished') && r.finishMs === null
      if (live && r.seen && Math.hypot(x - r.x, z - r.z) <= TELEPORT_M) sweep(r, x, z, y, Math.max(now, goAt))
      r.x = x; r.z = z; r.y = y; r.at = Math.max(now, goAt); r.seen = true
    },
    throttle(racerId, down, atMs = now) {
      const r = racer(racerId)
      if (!down) { r.throttleDownAt = null; return }
      if (r.throttleDownAt !== null) return
      r.throttleDownAt = atMs
      if (r.launch || phase !== 'racing') return
      const offset = atMs - goAt
      if (offset <= LAUNCH.perfectLateMs) settleLaunch(r, 'perfect', offset)
      else if (offset <= LAUNCH.goodLateMs) settleLaunch(r, 'good', offset)
      else settleLaunch(r, 'none', null)
    },
    standings() {
      const rows = racers.map((r) => {
        let distanceM = 0
        if (r.finishMs === null) {
          distanceM = Infinity
          for (const g of targetsOf(r)) distanceM = Math.min(distanceM, Math.hypot(g.at[0] - r.x, g.at[1] - r.z))
          if (!r.seen) distanceM = Infinity
        }
        return { r, distanceM }
      })
      rows.sort((a, b) => {
        const fa = a.r.finishMs, fb = b.r.finishMs
        if (fa !== null || fb !== null) return fa === null ? 1 : fb === null ? -1 : fa - fb || a.r.order - b.r.order
        return b.r.taken - a.r.taken || a.distanceM - b.distanceM || a.r.order - b.r.order
      })
      return rows.map(({ r, distanceM }, i) => ({
        racerId: r.spec.id, name: r.spec.name ?? r.spec.id, place: i + 1, finished: r.finishMs !== null, finishMs: r.finishMs,
        taken: r.taken, total, distanceM, lap: Math.min(course.laps, r.lap + 1),
      }))
    },
    launchOf(racerId) { return racer(racerId).launch },
    targets(racerId) {
      const r = racer(racerId)
      const next = targetsOf(r)
      if (!next.length) return { next, after: null, finishNext: false }
      if (!ordered) {
        const finishNext = next.length === 1 && next[0] === course.finish
        return { next, after: finishNext ? null : next.length === 1 ? course.finish : null, finishNext }
      }
      const lastLap = r.lap === course.laps - 1
      const finishNext = r.next === finishIndex && lastLap
      const after = r.next < finishIndex ? gateAt(r.next + 1) : lastLap ? null : gateAt(0)
      return { next, after, finishNext }
    },
    best() { return bestTotalMs === null && bestLapMs === null ? null : { totalMs: bestTotalMs, splits: bestSplits, lapMs: bestLapMs } },
    on,
  }
  return self
}

/**
 * The R key's handler: restarts a race that is under way, finished or aborted, and says whether it did (so the caller
 * can stop the key there). A held key's repeats and keys typed into a field are not presses. It listens to nothing:
 * whoever owns the keyboard calls it.
 */
export function restartKey(race: Race): (e: { readonly code: string; readonly repeat?: boolean; readonly target?: unknown }) => boolean {
  return (e) => {
    if (e.code !== 'KeyR' || e.repeat) return false
    const t = e.target as { tagName?: unknown; isContentEditable?: unknown } | null | undefined
    if (t && (t.isContentEditable === true || (typeof t.tagName === 'string' && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))) return false
    return race.restart()
  }
}
