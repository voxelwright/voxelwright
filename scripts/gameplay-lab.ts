#!/usr/bin/env node
// Offline Gameplay Lab CLI (#2961): inspect or compare recorded Reporting v3 session traces
// (engine/page/recorder.ts) around a strike/edit or recorded timestamp without booting the city.
//
//   node scripts/gameplay-lab.ts <trace.json> [options]
//   node scripts/gameplay-lab.ts <baseline.json> <candidate.json> [options]
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import type { breachApproach, SolverStep } from '../kits/test/motion/breach.ts'
import { MATERIALS } from '../engine/rules/blows.ts'
import { TRACKED_KEYS } from '../engine/page/recorder/shared.ts'
import { WEAPON_CLASS } from '../engine/page/weapon-roster.ts'
import { KNOWN_ANOMALY_KINDS, KNOWN_SEVERITIES } from './report-triage.ts'
import type {
  Anomaly,
  CrashBreadcrumb,
  FeedbackPayload,
  Keyframe,
  PickInfo,
  ReplayEdit,
  SessionSummary,
  SessionTrace,
  TraceEvent,
} from '../engine/page/recorder.ts'

type Frame = Omit<Partial<Keyframe>, 'pose' | 'input'> & {
  step?: number
  pose?: Keyframe['pose'] | [number, number, number, number, number]
  input?: Partial<Keyframe['input']>
}

/** Recorded report as loaded from disk: reuses `SessionTrace` from `engine/page/recorder.ts`, allowing older/partial reports. */
export type RecorderReport = Partial<Omit<SessionTrace, 'meta' | 'summary' | 'keyframes' | 'events' | 'edits' | 'anomalies'>> & {
  meta?: Partial<Omit<SessionTrace['meta'], 'settings'>> & {
    dirty?: boolean
    settings?: Partial<SessionTrace['meta']['settings']>
  }
  summary?: Partial<SessionSummary>
  pick?: PickInfo | null
  keyframes?: readonly Frame[]
  // The small deterministic controller course has no session, display or world clock.
  clock?: string
  scenario?: string
  shot?: string
  firstImpact?: ReturnType<typeof breachApproach>['firstImpact']
  solverSteps?: SolverStep[]
  fps?: number
  seed?: number
  wall?: { material: string; nearZ: number; farZ: number }
  events?: readonly Partial<TraceEvent>[]
  edits?: readonly Partial<ReplayEdit>[]
  anomalies?: readonly Partial<Anomaly>[]
  feedback?: FeedbackPayload['feedback'] | null
  previousCrash?: Partial<CrashBreadcrumb> | null
}

export interface InspectOptions {
  file?: string | null
  strike?: number | 'last'
  tMs?: number
  beforeMs?: number
  afterMs?: number
  maxEvents?: number
  clockSource?: string
}

export interface CompareOptions {
  baselineFile?: string | null
  candidateFile?: string | null
  strike?: number | 'last'
  tMs?: number
  beforeMs?: number
  afterMs?: number
  maxEvents?: number
  baselineClockSource?: string
  candidateClockSource?: string
}

const DEFAULT_BEFORE_MS = 1500
const DEFAULT_AFTER_MS = 1500
const DEFAULT_MAX_EVENTS = 64
/** Max clock tick jitter between `edits.push({ t: nowT() })` and `pushEvent('edit:' + op)` in `engine/page/recorder.ts`. */
const MAX_MIRROR_OFFSET_MS = 5
const EPOCH_MS_THRESHOLD = 1e11
const REPLAY_DELAY_NOTE = 'Using recorded timestamps (t ms); engine/replay.ts clamps playback sleep delays to 40..350 ms.'
const SECRET_LIKE = /(?:bearer\s+\S|ghp_|gho_|github_pat_|sk-[a-z0-9]|xox[baprs]-|token=|apikey=|api_key=|password=|secret=|:\/\/|[^\s@]+@[^\s@]+\.[^\s@]+)/i

const CLI_OPTIONS = {
  strike: { type: 'string' },
  't-ms': { type: 'string' },
  'before-ms': { type: 'string', default: String(DEFAULT_BEFORE_MS) },
  'after-ms': { type: 'string', default: String(DEFAULT_AFTER_MS) },
  'max-events': { type: 'string', default: String(DEFAULT_MAX_EVENTS) },
  clock: { type: 'string' },
  'baseline-clock': { type: 'string' },
  'candidate-clock': { type: 'string' },
  text: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
} as const

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function asVec2(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length < 2) return null
  const a = value[0], b = value[1]
  return isFiniteNum(a) && isFiniteNum(b) ? [a, b] : null
}

function asVec3(value: unknown): [number, number, number] | null {
  if (!Array.isArray(value) || value.length < 3) return null
  const a = value[0], b = value[1], c = value[2]
  return isFiniteNum(a) && isFiniteNum(b) && isFiniteNum(c) ? [a, b, c] : null
}

function safeToken(value: unknown, maxLen = 64): string | null {
  if (typeof value !== 'string') return null
  const clean = value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
  if (!clean) return null
  if (SECRET_LIKE.test(clean)) return '[redacted]'
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean
}

function vec3Dist(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

/** POSIX single-quoting for rerun commands without shell interpolation hazards. */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg
  return `'${arg.replaceAll("'", "'\\''")}'`
}

export function formatRerun(argv: string[]) {
  return { argv, command: argv.map(shellQuote).join(' ') }
}

/** Loads and validates a local JSON report file without leaking raw text on parse failure. */
export function loadReportFile(filePath: string): RecorderReport {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    throw new Error(`Cannot read report file ${filePath}${code ? ` (${code})` : ''}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // SyntaxError.message can contain an excerpt of the original feedback.
    throw new Error(`Invalid or truncated JSON in ${filePath}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`)
  }
  for (const key of ['keyframes', 'events', 'edits', 'anomalies']) {
    const value = (parsed as Record<string, unknown>)[key]
    if (value != null && !Array.isArray(value)) throw new Error(`Expected an array for ${key}`)
  }
  return parsed as RecorderReport
}

function numeric(value: unknown) {
  return isFiniteNum(value) ? value : null
}

function camera(value: unknown): Frame['pose'] | null {
  if (!Array.isArray(value) || (value.length !== 5 && value.length !== 6) || !value.every(isFiniteNum)) return null
  return value as Frame['pose']
}

function getClock(report: RecorderReport) {
  return report.clock === undefined ? 'recorder_t_ms' : safeToken(report.clock, 32) ?? 'unknown'
}

export function assessClock(report: RecorderReport, declaredSource = getClock(report)) {
  const issues: string[] = []
  const frames = report.keyframes ?? []
  const times = [...frames, ...report.edits ?? [], ...report.events ?? []].map(row => row?.t).filter(isFiniteNum)
  let firstInversion: { keyframeIndex: number; prevTMs: number; tMs: number } | null = null
  let previous: number | null = null
  let prevClock: { t: number; clock: number } | null = null
  let seconds = 0, comparisons = 0
  let worldClockMaxDriftMs: number | null = null
  for (const [i, frame] of frames.entries()) {
    if (!isFiniteNum(frame?.t)) continue
    const { t, clock } = frame
    if (previous !== null && t < previous) firstInversion ??= { keyframeIndex: i, prevTMs: previous, tMs: t }
    previous = t
    if (!isFiniteNum(clock)) continue
    if (prevClock) {
      const dt = t - prevClock.t
      const worldS = clock - prevClock.clock
      worldClockMaxDriftMs = Math.max(worldClockMaxDriftMs ?? 0, round3(Math.abs(worldS * 1000 - dt)))
      if (dt > 0 && worldS > 0) {
        comparisons++
        if (worldS >= 0.05 && Math.abs(dt - worldS) <= Math.max(0.05, worldS * 0.25)) seconds++
      }
    }
    prevClock = { t, clock }
  }
  const detectedDomain = !times.length ? 'empty' : times.some(t => t >= EPOCH_MS_THRESHOLD) ? 'unix_epoch_ms'
    : firstInversion || times.some(t => t < 0) ? 'non_monotonic'
    : comparisons && seconds >= comparisons * 0.7 ? 'seconds_scale' : getClock(report)
  const recognized = detectedDomain === (report.scenario === 'breach-approach' ? 'simulation-ms' : 'recorder_t_ms')
  if (!recognized) issues.push(`Unsupported time domain ${detectedDomain}`)
  if (declaredSource !== detectedDomain) issues.push(`Declared clock ${declaredSource} conflicts with ${detectedDomain}`)
  if (worldClockMaxDriftMs !== null && worldClockMaxDriftMs > 500) issues.push(`World clock drift reached ${worldClockMaxDriftMs} ms`)
  return {
    declaredSource, detectedDomain, monotonic: !firstInversion, firstInversion, issues,
    compatibleWithRecorderMs: declaredSource === 'recorder_t_ms' && detectedDomain === declaredSource,
    valid: recognized && declaredSource === detectedDomain,
    worldClockPresent: prevClock !== null, worldClockMaxDriftMs,
  }
}

function cadence(frames: readonly Frame[]) {
  const times = frames.map(k => k?.t).filter(isFiniteNum)
  const gaps = times.slice(1).map((t, i) => round3(t - times[i]!)).sort((a, b) => a - b)
  const mid = Math.floor(gaps.length / 2)
  const medianGapMs = !gaps.length ? null : gaps.length % 2 ? gaps[mid]! : (gaps[mid - 1]! + gaps[mid]!) / 2
  return { medianGapMs, maxGapMs: gaps.at(-1) ?? null, gapCount: gaps.length }
}

const operations = new Set<ReplayEdit['op']>(['strike', 'ignite', 'shoot', 'cut', 'place', 'set', 'reset'])

function editRow(op: unknown, t: unknown, data: Partial<ReplayEdit> | TraceEvent['data'], editIndex: number | null, eventIndex: number | null) {
  if (!operations.has(op as ReplayEdit['op']) || !isFiniteNum(t)) return []
  return [{
    op: op as ReplayEdit['op'], tMs: t, at: asVec3(data?.at), radius: numeric(data?.radius),
    spark: typeof data?.spark === 'boolean' ? data.spark : null, kind: numeric(data?.kind),
    from: asVec3(data?.from), speed: asVec3(data?.speed),
    sources: { editIndex, eventIndex }, editTMs: editIndex === null ? null : t,
    eventTMs: eventIndex === null ? null : t, sourceOffsetMs: null as number | null,
  }]
}

type Edit = ReturnType<typeof editRow>[number]
function equal(a: unknown, b: unknown) { return JSON.stringify(a) === JSON.stringify(b) }

// Reserve exact mirror matches first, then adjacent clock ticks. A legacy
// event with incomplete geometry may only pair at the exact timestamp.
export function dedupRecordedEdits(edits: RecorderReport['edits'] = [], events: RecorderReport['events'] = []) {
  const rows = (edits ?? []).flatMap((e, i) => editRow(e?.op, e?.t, e, i, null))
  const mirrors = (events ?? []).flatMap((e, i) => typeof e?.kind === 'string' && e.kind.startsWith('edit:')
    ? editRow(e.kind.slice(5), e.t, e.data, null, i) : [])
  const free = new Set(mirrors)
  function match(delta: number, legacy = false) {
    for (const row of rows) {
      if (row.sources.eventIndex !== null) continue
      for (const m of free) {
        if (m.op !== row.op || m.tMs !== row.tMs + delta) continue
        if (!equal(row.at, m.at) && !(legacy && (!row.at || !m.at))) continue
        if (row.radius !== m.radius && !(legacy && (row.radius === null || m.radius === null))) continue
        row.sources.eventIndex = m.sources.eventIndex
        row.eventTMs = m.tMs
        row.sourceOffsetMs = delta
        row.at ??= m.at
        row.radius ??= m.radius
        free.delete(m)
        break
      }
    }
  }
  match(0)
  for (let dt = 1; dt <= MAX_MIRROR_OFFSET_MS && free.size; dt++) {
    match(dt)
    match(-dt)
  }
  if (free.size) match(0, true)
  const deduped = [...rows, ...free].sort((a, b) => a.tMs - b.tMs)
  return {
    deduped, rawEditEvents: mirrors.length,
    rawStrikes: { edits: rows.filter(e => e.op === 'strike').length, events: mirrors.filter(e => e.op === 'strike').length },
  }
}

const trackedKeys: ReadonlySet<string> = new Set(TRACKED_KEYS)
const eventKinds = new Set(['impact', 'tool', 'anomaly', 'marker', 'blast_latency', 'invisible_hit', 'mount', 'dismount', 'teleport'])

function rotation(value: unknown): [number, number, number, number] | null {
  return Array.isArray(value) && value.length === 4 && value.every(isFiniteNum)
    ? [value[0], value[1], value[2], value[3]] : null
}

function sample(k: Frame, keyframeIndex: number, tMs: number, anchor: number | null) {
  const held = Array.isArray(k.input?.held) ? k.input.held.filter(v => trackedKeys.has(v)) : []
  const stick = asVec2(k.input?.stick)
  const foot = k.foot, ride = k.ride
  const feet = asVec3(foot?.at), car = asVec3(ride?.at)
  return {
    keyframeIndex, tMs, relMs: anchor === null ? null : round3(tMs - anchor), step: numeric(k.step),
    dtMs: numeric(k.dt), clockS: numeric(k.clock), pose: camera(k.pose),
    mode: k.mode === 'foot' || k.mode === 'riding' || k.mode === 'flying' ? k.mode : 'unknown',
    inputTop: safeToken(k.inputTop, 32),
    input: { held: [...new Set(held)].sort(), stick, missing: held.length !== k.input?.held?.length || !Array.isArray(k.input?.held) },
    foot: foot && feet ? { at: feet, speed: numeric(foot.speed), yaw: numeric(foot.yaw), aloft: foot.aloft === true, canopy: foot.canopy === true } : null,
    ride: ride && car ? {
      at: car, kmh: numeric(ride.kmh), id: numeric(ride.id), rot: rotation(ride.rot), front: asVec3(ride.front),
      drifting: typeof ride.drifting === 'boolean' ? ride.drifting : null, dents: numeric(ride.dents),
    } : null,
    streetRng: numeric(k.streetRng),
  }
}
type Sample = ReturnType<typeof sample>
function position(k: Sample) {
  const at = k.mode === 'foot' ? k.foot?.at : k.mode === 'riding' ? k.ride?.at : null
  return at ? asVec3(at.map(n => n / 10)) : asVec3(k.pose)
}

function bracket(frames: Sample[], anchor: number | null, course: boolean, beforeStrike: boolean) {
  // Only the course defines order inside one timestamp. For the recorder,
  // retain the equal-time sample in the window and use strict neighbours.
  const before = anchor === null ? null : frames.findLast(f => f.tMs < anchor || (beforeStrike && f.tMs === anchor)) ?? null
  const after = anchor === null ? null : frames.find(f => f.tMs > anchor) ?? null
  const a = before && position(before), b = after && position(after)
  const displacementM = a && b ? round3(vec3Dist(a, b)) : null
  const still = (k: Sample) => !k.input.missing && !k.input.held.length && k.input.stick?.every(n => n === 0) &&
    (k.mode === 'foot' ? k.foot?.speed === 0 : k.mode === 'riding' ? k.ride?.kmh === 0 : false)
  const stationary = !!before && !!after && displacementM === 0 && still(before) && still(after)
  const caseRole = anchor === null ? 'no_anchor' : !before || !after || !a || !b ? 'incomplete_bracket'
    : stationary ? 'timing_control_stationary' : course ? 'moving_course' : 'moving_approach_sparse'
  return {
    before, after, exactMatch: frames.some(k => k.tMs === anchor),
    unobservedGapMs: before && after ? round3(after.tMs - before.tMs) : null,
    displacementM, stationary, caseRole, contactTimeMs: null,
    contactTimeStatus: !before || !after ? 'missing_bracket' : course ? 'contact_not_sampled' : 'unobservable_from_sparse_keyframes',
  }
}

// The solver reports the strongest few impacts per answer. Keep the end of
// the reporting step separate from both the blast and exact time of contact.
function opposingHit(hit: RecorderReport['firstImpact'], frames: Sample[], strike: Edit | null) {
  if (hit === undefined) return { status: 'unavailable' as const, firstImpact: null }
  if (hit === null) return { status: 'none_reported' as const, firstImpact: null }
  const invalid = { status: 'invalid' as const, firstImpact: null }
  const { step, t, otherId, speedBefore, speedAfter, speedLost, took, pushZ, runner } = hit
  // Earlier captures looked up kind zero as air even when the solver had no material.
  const material = hit.material === 'air' ? 'unknown' : hit.material
  if (material !== 'unknown' && !MATERIALS.includes(material)) return invalid
  if (!Number.isSafeInteger(step) || step <= 0) return invalid
  const frame = frames[step - 1]
  const at = asVec3(hit.at), size = asVec3(runner?.size), center = asVec3(runner?.center), rot = rotation(runner?.rot)
  if (!strike || !frame || frame.step !== step || frame.tMs !== t || t <= strike.tMs ||
      !at || !size || size.some(n => n <= 0) || !center || !rot ||
      !Number.isSafeInteger(otherId) || otherId < 0 || !Number.isSafeInteger(runner.id) || runner.id <= 0 || otherId === runner.id ||
      !Number.isSafeInteger(runner.groundedFeet) || runner.groundedFeet < 0 ||
      ![speedBefore, speedAfter, speedLost, took, pushZ].every(isFiniteNum) || took <= 0 || pushZ <= 0 || pushZ > 1.00001 ||
      Math.abs(speedBefore - speedAfter - speedLost) > 1e-6) return invalid
  const cell = hit.candidateCell
  let candidateCell: typeof cell = null
  if (cell !== null) {
    if (!cell || otherId !== 0 || cell.material === 'air') return invalid
    const point = asVec3(cell.at)
    if (!point || !equal(point, at.map(Math.floor)) || !MATERIALS.includes(cell.material)) return invalid
    candidateCell = { at: point, material: cell.material }
  }
  return { status: 'reported' as const, firstImpact: {
    step, stepEndMs: t, keyframeIndex: frame.keyframeIndex, at, otherId, material, candidateCell,
    runner: { size, center, rot, groundedFeet: runner.groundedFeet },
    speedBeforeMps: speedBefore / 10, speedAfterMps: speedAfter / 10, speedLostMps: speedLost / 10,
    tookMps: took / 10, pushZ,
  } }
}

function readHit(hit: SolverStep['hits'][number], start: number, step: number) {
  if (!hit || !Number.isSafeInteger(hit.otherId) || hit.otherId < 0 || !isFiniteNum(hit.closing)) return null
  const { otherId, closing, fragment } = hit
  const closingMps = closing / 10
  if (fragment === null) return { otherId, closingMps, fragment: null }
  if (!otherId || !fragment) return null
  const { bornStep, cells, forward, lastWorldStep } = fragment
  const low = asVec3(fragment.low)
  if (!low?.every(Number.isSafeInteger) || !Number.isSafeInteger(cells) || cells <= 0 ||
      !Number.isSafeInteger(bornStep) || bornStep < start || bornStep >= step ||
      (lastWorldStep !== null && (!Number.isSafeInteger(lastWorldStep) || lastWorldStep < bornStep || lastWorldStep >= step)) ||
      (forward !== null && (!isFiniteNum(forward) || step - bornStep < 2))) return null
  return { otherId, closingMps, fragment: { bornStep, cells, low, forwardMps: forward === null ? null : forward / 10, lastWorldStep } }
}

// Keep every opposing contact in a step. Peak forward loss can occur on
// another step entirely, including one with no reported collision.
function solverTimeline(report: RecorderReport, frames: Sample[], strike: Edit | null) {
  const rows = report.solverSteps
  const start = frames.findIndex(f => f.tMs === strike?.tMs)
  if (!Array.isArray(rows) || start < 0 || rows.length !== frames.length - start) return null
  type Contact = NonNullable<ReturnType<typeof readHit>>
  const timeline: { step: number; stepEndMs: number; keyframeIndex: number; speedMps: number; speedLostMps: number; hits: Contact[] }[] = []
  for (const [i, row] of rows.entries()) {
    const frame = frames[start + i]
    if (!row || row.step !== start + i + 1 || row.step !== frame.step || !isFiniteNum(row.speed) ||
        !Array.isArray(row.hits) || row.hits.length > 8 || (!i && row.hits.length)) return null
    const hits: Contact[] = []
    for (const value of row.hits) {
      const hit = readHit(value, start + 1, row.step)
      if (!hit) return null
      hits.push(hit)
    }
    const speedLostMps = i ? (rows[i - 1].speed - row.speed) / 10 : 0
    timeline.push({ step: row.step, stepEndMs: frame.tMs, keyframeIndex: frame.keyframeIndex, speedMps: row.speed / 10, speedLostMps, hits })
  }
  const first = timeline.find(s => s.hits.length)
  const original = report.firstImpact
  if (original === undefined || (!original && first) || (original && (!first || !isFiniteNum(original.speedAfter) ||
      !isFiniteNum(original.speedLost) || original.step !== first.step ||
      original.otherId !== first.hits[0].otherId || original.speedAfter / 10 !== first.speedMps ||
      Math.abs(original.speedLost / 10 - first.speedLostMps) > 1e-6))) return null
  return timeline
}

function inspectCourse(report: RecorderReport, frames: Sample[], strike: Edit | null, timeline: ReturnType<typeof solverTimeline>) {
  const near = numeric(report.wall?.nearZ), far = numeric(report.wall?.farZ)
  const shot = report.shot === 'glass' || report.shot === 'brick' || report.shot === 'offset' ? report.shot : null
  const fps = report.fps === 30 || report.fps === 60 || report.fps === 120 ? report.fps : null
  const final = frames.at(-1)?.foot
  const { status: impactStatus, firstImpact } = opposingHit(report.firstImpact, frames, strike)
  // This course runs down -Z. A foot sample beyond the far plane proves
  // progress, without asserting time of contact or full body clearance.
  const firstPast = far === null || !strike ? null : frames.find(k => k.tMs > strike.tMs && k.foot && k.foot.at[2] < far)
  const crossing = timeline?.find(s => s.step === firstPast?.step)
  const solver = timeline && {
    firstHit: timeline.find(s => s.hits.length)?.hits[0] ?? null,
    largestLoss: timeline.reduce<typeof timeline[number] | null>((best, s) => s.speedLostMps > (best?.speedLostMps ?? 0) ? s : best, null),
    crossing: crossing ? { step: crossing.step, speedMps: crossing.speedMps, displayMps: firstPast?.foot?.speed == null ? null : firstPast.foot.speed / 10 } : null,
  }
  return {
    shot, fps, impactStatus, firstImpact, solver, nearZ: near, farZ: far, material: safeToken(report.wall?.material, 16),
    firstPastFarFaceMs: firstPast?.tMs ?? null, firstPastFarFaceIndex: firstPast?.keyframeIndex ?? null,
    finalSpeedMps: final?.speed == null ? null : round3(final.speed / 10),
    finalBeyondFarFaceM: final && far !== null ? round3((far - final.at[2]) / 10) : null,
    captureCommand: shot && fps ? `node kits/test/motion/breach.ts ${shot} ${fps}` : null,
  }
}

function provenance(report: RecorderReport, file: string | null) {
  const meta = report.meta
  return {
    file, version: numeric(report.version), sessionId: safeToken(report.sessionId),
    build: safeToken(meta?.build), release: safeToken(meta?.release),
    dirty: typeof meta?.dirty === 'boolean' ? meta.dirty : null,
    coreBuildHash: safeToken(meta?.coreBuild?.sha256), profile: safeToken(meta?.coreBuild?.profile),
    frame: safeToken(meta?.frame), localRealm: safeToken(meta?.localRealm), camera: camera(meta?.camera),
    seed: numeric(report.seed) ?? numeric(meta?.soak?.seed) ?? safeToken(meta?.soak?.seed),
    scenario: report.scenario === 'breach-approach' ? report.scenario : null,
  }
}

function rerun(options: InspectOptions & CompareOptions, compare = false) {
  const files = compare ? [options.baselineFile ?? '<baseline.json>', options.candidateFile ?? '<candidate.json>']
    : [options.file ?? '<trace.json>']
  const argv = ['node', 'scripts/gameplay-lab.ts', ...files.map(f => f.startsWith('-') ? './' + f : f)]
  if (options.tMs !== undefined) argv.push('--t-ms', String(options.tMs))
  else if (options.strike !== undefined) argv.push('--strike', String(options.strike))
  if (options.beforeMs !== undefined && options.beforeMs !== DEFAULT_BEFORE_MS) argv.push('--before-ms', String(options.beforeMs))
  if (options.afterMs !== undefined && options.afterMs !== DEFAULT_AFTER_MS) argv.push('--after-ms', String(options.afterMs))
  if (options.maxEvents !== undefined && options.maxEvents !== DEFAULT_MAX_EVENTS) argv.push('--max-events', String(options.maxEvents))
  if (options.clockSource) argv.push('--clock', options.clockSource)
  if (options.baselineClockSource) argv.push('--baseline-clock', options.baselineClockSource)
  if (options.candidateClockSource) argv.push('--candidate-clock', options.candidateClockSource)
  return formatRerun(argv)
}

function analyse(report: RecorderReport, options: InspectOptions) {
  const file = options.file ?? null
  const clock = assessClock(report, options.clockSource)
  const source = provenance(report, file)
  const course = source.scenario === 'breach-approach'
  const { deduped, rawStrikes, rawEditEvents } = dedupRecordedEdits(report.edits, report.events)
  const strikes = deduped.filter(e => e.op === 'strike')
  const raw = report.keyframes ?? []
  const index = typeof options.strike === 'number' ? options.strike : strikes.length - 1
  const explicit = options.tMs !== undefined
  const anchor = explicit ? null : strikes[index] ?? null
  const anchorTMs = options.tMs ?? anchor?.tMs ?? (options.strike === undefined ? numeric(raw.at(-1)?.t) : null)
  const frames = raw.flatMap((k, i) => isFiniteNum(k?.t) ? [sample(k, i, k.t, anchorTMs)] : [])
  // The evidence window can move anywhere. Measure the attempt from
  // its own blast even when the chosen window does not contain it.
  const courseStrike = course ? strikes[0] ?? null : null
  const surrounding = bracket(frames, anchorTMs, course, courseStrike?.tMs === anchorTMs)
  const timeline = course && report.solverSteps !== undefined ? solverTimeline(report, frames, courseStrike) : null
  const approach = course ? inspectCourse(report, frames, courseStrike, timeline) : null
  const missingFields: string[] = []
  const missing = (field: string) => missingFields.push(field)
  if (!source.build) missing('meta.build')
  if (!source.coreBuildHash) missing('meta.coreBuild')
  if (source.seed === null) missing('seed')
  if (!course) {
    if (source.version === null) missing('version')
    if (!source.sessionId) missing('sessionId')
    if (!source.release) missing('meta.release')
    if (!source.frame && !source.localRealm) missing('meta.place')
    if (!source.camera) missing('meta.camera')
    if (!report.summary) missing('summary')
    if (!clock.worldClockPresent) missing('keyframes.clock')
  }
  if (!frames.length) missing('keyframes')
  if (frames.length !== raw.length) missing('keyframes.t')
  if (frames.some(k => !k.pose || (!course && k.pose.length !== 6))) missing('keyframes.pose')
  if (frames.some(k => k.mode === 'unknown')) missing('keyframes.mode')
  if (frames.some(k => k.input.missing)) missing('keyframes.input')
  if (frames.some(k => !k.input.stick)) missing('keyframes.input.stick')
  if (!report.edits) missing('edits')
  if (deduped.some(e => e.sources.editIndex === null)) missing('edits.event_only')
  if (course && !courseStrike) missing('course.strike')
  if (!report.events) missing('events')
  if (!anchor && !explicit) missing('strike')
  if (strikes.some(k => k.at === null || k.radius === null)) missing('strike.geometry')
  if ((report.summary?.frames ?? 0) > 0 && !frames.length) missing('truncated.keyframes_empty')
  const blasts = report.summary?.blasts
  if (isFiniteNum(blasts) && blasts > strikes.length) missing(`truncated.missing_blasts(${strikes.length}/${blasts})`)
  if (!surrounding.before) missing('bracket.before_keyframe')
  if (!surrounding.after) missing('bracket.after_keyframe')
  const fps = approach?.fps
  // Older brick captures ended at 2.5 s, before the per-step solver probe.
  const legacyBrick = report.solverSteps === undefined && fps && frames.length === fps * 2.5
  const seconds = approach?.shot === 'brick' && !legacyBrick ? 4 : 2.5
  if (!fps || frames.length !== fps * seconds || frames.some((k, i) =>
    k.step !== i + 1 || k.tMs !== Math.round((i + 1) * 1000 / fps) || k.input.missing || !k.input.stick)) missing('per_tick_inputs')
  if (course && (!fps || !approach.shot || approach.farZ === null || approach.nearZ === null || !approach.material)) missing('course')
  if (course && frames.some(k => k.foot?.speed == null)) missing('keyframes.foot')
  if (!approach || approach.impactStatus === 'unavailable') missing('contact_events')
  if (approach?.impactStatus === 'invalid') missing('course.invalid_impact')
  if (course && report.solverSteps !== undefined && !timeline) missing('course.invalid_solver')

  const windowStartMs = anchorTMs === null ? null : anchorTMs - (options.beforeMs ?? DEFAULT_BEFORE_MS)
  const windowEndMs = anchorTMs === null ? null : anchorTMs + (options.afterMs ?? DEFAULT_AFTER_MS)
  const inside = (t: unknown): t is number =>
    isFiniteNum(t) && windowStartMs !== null && windowEndMs !== null && t >= windowStartMs && t <= windowEndMs
  const keyframes = frames.filter(k => inside(k.tMs))
  const edits = deduped.filter(e => inside(e.tMs))
  const nearby = (report.events ?? []).flatMap((e, eventIndex) => {
    if (!inside(e?.t) || typeof e.kind !== 'string' || e.kind.startsWith('edit:')) return []
    return [{
      eventIndex, tMs: e.t, relMs: round3(e.t - anchorTMs!), kind: eventKinds.has(e.kind) ? e.kind : 'unknown',
      at: asVec3(e.data?.at), material: numeric(e.data?.material), speed: numeric(e.data?.speed),
      toolName: e.kind === 'tool' && typeof e.data?.name === 'string' && Object.hasOwn(WEAPON_CLASS, e.data.name) ? e.data.name : null,
    }]
  })
  const events = nearby.slice(0, options.maxEvents ?? DEFAULT_MAX_EVENTS)
  const anomalies = (report.anomalies ?? []).flatMap((a, anomalyIndex) => inside(a?.t)
    ? [{
        anomalyIndex, tMs: a.t, relMs: round3(a.t - anchorTMs!),
        kind: a.kind && KNOWN_ANOMALY_KINDS.has(a.kind) ? a.kind : 'unknown',
        severity: a.severity && KNOWN_SEVERITIES.has(a.severity) ? a.severity : 'unknown',
      }] : [])
  const evidenceLinks = {
    file, keyframeIndexRange: keyframes.length ? [keyframes[0]!.keyframeIndex, keyframes.at(-1)!.keyframeIndex] : null,
    editIndices: edits.map(e => e.sources.editIndex).filter(isFiniteNum),
    eventIndices: [...edits.map(e => e.sources.eventIndex).filter(isFiniteNum), ...events.map(e => e.eventIndex)].sort((a, b) => a - b),
    anomalyIndices: anomalies.map(a => a.anomalyIndex),
  }
  const summary = {
    observationMode: course ? 'offline_simulation' : 'recorded_only', provenance: source, approach,
    counts: { keyframes: raw.length, rawStrikes, rawEditEvents, dedupedStrikes: strikes.length, events: report.events?.length ?? 0 },
    cadence: cadence(raw), anchor, bracket: surrounding, missingFields, evidenceLinks,
    timeOrigin: {
      clockSource: clock.declaredSource, anchorTMs,
      anchorKind: explicit ? 'explicit_t_ms' : anchor ? 'strike' : anchorTMs === null ? 'none' : 'last_keyframe',
      anchorStrikeIndex: anchor ? index : null, anchorEditIndex: anchor?.sources.editIndex ?? null,
      anchorEventIndex: anchor?.sources.eventIndex ?? null, windowStartMs, windowEndMs,
      replayDelayNote: course ? 'Step sample precedes a strike at the same simulation time.' : REPLAY_DELAY_NOTE,
    },
  }
  const incomplete = missingFields.some(f => f.startsWith('truncated.') || f.startsWith('bracket.') ||
    ['edits', 'edits.event_only', 'course.strike', 'course.invalid_impact', 'keyframes', 'keyframes.t', 'keyframes.pose', 'keyframes.input', 'keyframes.input.stick', 'keyframes.mode', 'strike', 'strike.geometry'].includes(f) ||
    (course && ['course', 'seed', 'course.invalid_solver', 'keyframes.foot', 'per_tick_inputs'].includes(f)))
  return { summary, frames, strikes, deduped, clock, incomplete, timeline, window: { keyframes, edits, events, anomalies, omittedEvents: nearby.length - events.length } }
}

export function inspectTrace(report: RecorderReport, options: InspectOptions = {}) {
  const { summary: { evidenceLinks, ...summary }, clock, window } = analyse(report, options)
  return { mode: 'inspect', ...summary, clock, warnings: clock.issues, window: { ...window, evidenceLinks }, rerun: rerun(options) }
}

// Event mirrors record geometry but omit the operation-specific fields.
// Their absence is reported as incomplete evidence, never a change of value.
function editChange(a: Edit | undefined, b: Edit | undefined) {
  if (!a) return 'candidate_only'
  if (!b) return 'baseline_only'
  if (a.tMs !== b.tMs) return 'shifted'
  if (a.op !== b.op) return 'op_changed'
  const partial = a.sources.editIndex === null || b.sources.editIndex === null
  for (const key of ['at', 'radius', 'spark', 'kind', 'from', 'speed'] as const) {
    if ((partial || key === 'spark') && (a[key] === null || b[key] === null)) continue
    if (!equal(a[key], b[key])) return key === 'at' || key === 'radius' ? 'spatial_changed' : key + '_changed'
  }
  return null
}

function firstEditChange(base: Edit[], candidate: Edit[]) {
  for (let i = 0; i < Math.max(base.length, candidate.length); i++) {
    const a = base[i], b = candidate[i]
    const status = editChange(a, b)
    if (!status) continue
    return {
      kind: 'edit', editIndex: i, status,
      baselineTMs: a?.tMs ?? null, candidateTMs: b?.tMs ?? null,
      baselineSources: a?.sources ?? null, candidateSources: b?.sources ?? null,
      detail: `edit[${i}] ${a?.op ?? 'missing'} vs ${b?.op ?? 'missing'} (${status})`,
    }
  }
  return null
}

function compareStrikes(base: Edit[], candidate: Edit[]) {
  const changes: (Difference & {
    strikeIndex: number; status: string; offsetMs: number | null; spatialDeltaCells: number | null
    baselineSources: Edit['sources'] | null; candidateSources: Edit['sources'] | null
  })[] = []
  for (let i = 0; i < Math.max(base.length, candidate.length); i++) {
    const a = base[i], b = candidate[i]
    const offsetMs = a && b ? round3(b.tMs - a.tMs) : null
    const status = editChange(a, b)
    if (status) changes.push({
      strikeIndex: i, status, offsetMs, baselineTMs: a?.tMs ?? null, candidateTMs: b?.tMs ?? null,
      spatialDeltaCells: a?.at && b?.at ? round3(vec3Dist(a.at, b.at)) : null,
      baselineSources: a?.sources ?? null, candidateSources: b?.sources ?? null,
    })
  }
  return changes
}

function controls(k: Sample) {
  return { mode: k.mode, inputTop: k.inputTop, ...k.input }
}

function compareFrames(base: Sample[], candidate: Sample[]) {
  const comparedKeyframes = Math.min(base.length, candidate.length)
  let firstChangedInput, firstPoseDivergence, firstTimestampShift
  for (let i = 0; i < comparedKeyframes; i++) {
    const a = base[i]!, b = candidate[i]!
    const times = { keyframeIndex: a.keyframeIndex, baselineTMs: a.tMs, candidateTMs: b.tMs, timeOffsetMs: round3(b.tMs - a.tMs) }
    if (times.timeOffsetMs || a.step !== b.step) firstTimestampShift ??= times
    if (!firstChangedInput) {
      const baseline = controls(a), candidateInput = controls(b)
      const changes = (Object.keys(baseline) as (keyof typeof baseline)[]).filter(k => !equal(baseline[k], candidateInput[k]))
      if (changes.length) firstChangedInput = { ...times, changes, baseline, candidate: candidateInput }
    }
    if (!firstPoseDivergence) {
      const pa = position(a), pb = position(b)
      const changes = (['pose', 'foot', 'ride'] as const).filter(k => !equal(a[k], b[k]))
      if (changes.length) firstPoseDivergence = {
        ...times, changes, positionDeltaM: pa && pb ? round3(vec3Dist(pa, pb)) : null,
        yawDeltaRad: a.pose && b.pose ? round3(b.pose[3] - a.pose[3]) : null,
        pitchDeltaRad: a.pose && b.pose ? round3(b.pose[4] - a.pose[4]) : null,
      }
    }
  }
  return {
    comparedKeyframes, baselineKeyframeCount: base.length, candidateKeyframeCount: candidate.length,
    firstChangedInput: firstChangedInput ?? null, firstPoseDivergence: firstPoseDivergence ?? null, firstTimestampShift: firstTimestampShift ?? null,
  }
}

interface Difference {
  keyframeIndex?: number
  strikeIndex?: number
  baselineTMs: number | null
  candidateTMs: number | null
}

export function compareTraces(baselineReport: RecorderReport, candidateReport: RecorderReport, options: CompareOptions = {}) {
  const a = analyse(baselineReport, { ...options, file: options.baselineFile, clockSource: options.baselineClockSource })
  const b = analyse(candidateReport, { ...options, file: options.candidateFile, clockSource: options.candidateClockSource })
  const baseline = a.summary, candidate = b.summary
  const mismatchReasons: string[] = []
  if (a.clock.declaredSource !== b.clock.declaredSource) mismatchReasons.push('Declared clock sources differ')
  if (a.clock.detectedDomain !== b.clock.detectedDomain) mismatchReasons.push('Detected timestamp domains differ')
  if (!a.clock.valid) mismatchReasons.push(...a.clock.issues)
  if (!b.clock.valid) mismatchReasons.push(...b.clock.issues)
  const compatibleClocks = !mismatchReasons.length
  const missingTimes = [a, b].some(side => side.clock.detectedDomain === 'empty' || side.summary.missingFields.includes('keyframes.t'))
  const result = {
    mode: 'compare', observationMode: baseline.observationMode === candidate.observationMode ? baseline.observationMode : 'mixed',
    compatibleClocks, clockComparison: { baseline: a.clock, candidate: b.clock, mismatchReasons },
    baseline, candidate, contactTimeMs: null, rerun: rerun(options, true),
  }
  if (missingTimes || !compatibleClocks) return {
    ...result, verdict: missingTimes ? 'incomplete_data' : 'incompatible_clocks',
    firstChangedEdit: null, strikeComparison: null, inputComparison: null, firstDivergence: null,
  }

  const shiftedStrikes = compareStrikes(a.strikes, b.strikes)
  const firstChangedEdit = firstEditChange(a.deduped, b.deduped)
  const inputs = compareFrames(a.frames, b.frames)
  const t0 = baseline.timeOrigin.anchorTMs, t1 = candidate.timeOrigin.anchorTMs
  const differences: (Difference & { kind: string; detail: string })[] = []
  const setup: string[] = (['seed', 'scenario', 'frame', 'localRealm'] as const)
    .filter(k => baseline.provenance[k] !== candidate.provenance[k])
  let impactUnavailable = false
  if (baseline.approach && candidate.approach) {
    for (const k of ['material', 'nearZ', 'farZ', 'fps'] as const) if (baseline.approach[k] !== candidate.approach[k]) setup.push(k)
    const left = baseline.approach, right = candidate.approach
    impactUnavailable = (left.impactStatus === 'unavailable') !== (right.impactStatus === 'unavailable')
    if (Boolean(a.timeline) !== Boolean(b.timeline)) impactUnavailable = true
    if (a.timeline && b.timeline) {
      const other = b.timeline
      const i = a.timeline.findIndex((row, i) => i < other.length && !equal(row, other[i]))
      if (i >= 0) differences.push({
        kind: 'solver', keyframeIndex: a.timeline[i].keyframeIndex,
        baselineTMs: a.timeline[i].stepEndMs, candidateTMs: other[i].stepEndMs,
        detail: `Solver speed or opposing contacts differ at step ${a.timeline[i].step}`,
      })
    }
    const x = left.firstImpact, y = right.firstImpact
    const first = x && y ? (x.stepEndMs <= y.stepEndMs ? x : y) : x ?? y
    if (first && !impactUnavailable && left.impactStatus !== 'invalid' && right.impactStatus !== 'invalid' && !equal(x, y)) {
      differences.push({
        kind: 'impact', keyframeIndex: first.keyframeIndex,
        baselineTMs: x?.stepEndMs ?? null, candidateTMs: y?.stepEndMs ?? null,
        detail: `First opposing impact differs at step ${first.step} (step end ${first.stepEndMs} ms)`,
      })
    }
  }
  if (setup.length) differences.push({ kind: 'setup', baselineTMs: 0, candidateTMs: 0, detail: `Different starting conditions (${setup.join(', ')})` })
  const strike = shiftedStrikes[0]
  if (strike) differences.push({ ...strike, kind: 'strike', detail: `strike[${strike.strikeIndex}] ${strike.status}` })
  if (firstChangedEdit) differences.push(firstChangedEdit)
  const { firstChangedInput: input, firstPoseDivergence: pose, firstTimestampShift: timing } = inputs
  if (timing) differences.push({ ...timing, kind: 'timestamp_shift', detail: `keyframe[${timing.keyframeIndex}] timing changed by ${timing.timeOffsetMs} ms` })
  if (input) differences.push({ ...input, kind: 'input', detail: `keyframe[${input.keyframeIndex}] input changed (${input.changes.join(', ')})` })
  if (pose) differences.push({ ...pose, kind: 'pose', detail: `keyframe[${pose.keyframeIndex}] ${pose.changes.join(', ')} changed` })
  if (a.frames.length !== b.frames.length) {
    const i = inputs.comparedKeyframes
    differences.push({
      kind: 'truncation', keyframeIndex: i, baselineTMs: a.frames[i]?.tMs ?? null, candidateTMs: b.frames[i]?.tMs ?? null,
      detail: `Only one stream contains keyframe[${i}]`,
    })
  }
  const firstTime = (d: Difference) => Math.min(d.baselineTMs ?? Infinity, d.candidateTMs ?? Infinity)
  // The course commits each controller step before the strike with that timestamp.
  const rank = (d: typeof differences[number]) => (d.kind === 'strike' || d.kind === 'edit') && baseline.approach ? 1 : 0
  const firstDivergence = differences.sort((x, y) => firstTime(x) - firstTime(y) || rank(x) - rank(y)).at(0) ?? null
  return {
    ...result, verdict: a.incomplete || b.incomplete || impactUnavailable ? 'incomplete_data' : firstDivergence ? 'diverged' : 'identical',
    strikeComparison: {
      baselineStrikeCount: a.strikes.length, candidateStrikeCount: b.strikes.length, shiftedStrikes,
      anchorOffsetMs: t0 !== null && t1 !== null ? round3(t1 - t0) : null,
      anchorBracketShifted: (['before', 'after'] as const).some(k => baseline.bracket[k]?.keyframeIndex !== candidate.bracket[k]?.keyframeIndex),
    },
    firstChangedEdit, inputComparison: inputs, firstDivergence,
  }
}

function describeObstacle({ otherId, material }: { otherId: number, material: string }) {
  if (material === 'unknown') return (otherId === 0 ? 'standing world' : 'body ' + otherId) + ' (material unknown)'
  return otherId === 0 ? 'standing ' + material : material + ' body ' + otherId
}

function describeApproach(r: ReturnType<typeof inspectCourse>) {
  const hit = r.firstImpact
  const impact = hit
    ? `${describeObstacle(hit)} at step ${hit.step} (ends ${hit.stepEndMs}ms), forward speed ${round3(hit.speedBeforeMps)} → ${round3(hit.speedAfterMps)}m/s`
    : r.impactStatus.replaceAll('_', ' ')
  const lines = [`${r.shot} @ ${r.fps} Hz · first foot past far face=${r.firstPastFarFaceMs == null ? 'unobserved' : r.firstPastFarFaceMs + 'ms'} · final speed=${r.finalSpeedMps ?? '?'}m/s · first opposing hit=${impact}`]
  if (r.solver) {
    const { firstHit, largestLoss, crossing } = r.solver
    const piece = firstHit?.fragment
    if (piece) lines.push(`first fragment=${piece.cells} cells born at step ${piece.bornStep} · preceding forward motion=${piece.forwardMps === null ? '?' : round3(piece.forwardMps)}m/s · last world hit=${piece.lastWorldStep ?? 'unreported'} · closing=${round3(firstHit.closingMps)}m/s`)
    if (largestLoss) {
      const contacts = new Set(largestLoss.hits.map(h => h.otherId ? `body ${h.otherId}` : 'standing world'))
      lines.push(`largest forward loss=${round3(largestLoss.speedLostMps)}m/s at step ${largestLoss.step} (${largestLoss.stepEndMs}ms) · opposing contacts=${[...contacts].join(', ') || 'none reported'}`)
    }
    if (crossing) lines.push(`far face at step ${crossing.step} · solver=${round3(crossing.speedMps)}m/s · display=${crossing.displayMps === null ? '?' : round3(crossing.displayMps)}m/s`)
  }
  return lines.join('\n    ')
}

function formatTextInspect(res: ReturnType<typeof inspectTrace>) {
  const { bracket: b, cadence: c } = res
  return [
    `gameplay-lab inspect (${res.observationMode}) · build=${res.provenance.build ?? '?'} · clock=${res.clock.declaredSource}`,
    `  keyframes=${res.counts.keyframes} strikes=${res.counts.dedupedStrikes} median=${c.medianGapMs ?? '?'}ms max=${c.maxGapMs ?? '?'}ms`,
    `  anchor=${res.timeOrigin.anchorTMs ?? '?'}ms before=${b.before?.tMs ?? '?'}ms after=${b.after?.tMs ?? '?'}ms gap=${b.unobservedGapMs ?? '?'}ms role=${b.caseRole} contactTimeMs=null`,
    ...res.approach ? ['  ' + describeApproach(res.approach)] : [],
    ...res.warnings, ...(res.missingFields.length ? ['  missing ' + res.missingFields.join(', ')] : []), '  ' + res.rerun.command,
  ].join('\n')
}

function formatTextCompare(res: ReturnType<typeof compareTraces>) {
  const lines = [`gameplay-lab compare (${res.observationMode}) · verdict=${res.verdict} · compatibleClocks=${res.compatibleClocks}`]
  lines.push(...res.clockComparison.mismatchReasons)
  const { baseline, candidate } = res.clockComparison
  if (res.compatibleClocks) {
    for (const warning of new Set([...baseline.issues, ...candidate.issues])) lines.push('  ' + warning)
  }
  for (const [name, side] of [['baseline', res.baseline], ['candidate', res.candidate]] as const) {
    const p = side.provenance
    lines.push(`  ${name} build=${p.build ?? '?'} core=${p.coreBuildHash ?? '?'} dirty=${p.dirty ?? '?'}`)
    if (side.approach) lines.push('  ' + describeApproach(side.approach))
    if (res.verdict === 'incomplete_data') lines.push('  missing ' + side.missingFields.join(', '))
  }
  if (res.inputComparison) {
    const input = res.inputComparison.firstChangedInput
    lines.push(`  firstChangedInput=${input ? 'keyframe[' + input.keyframeIndex + '] ' + input.changes.join(',') : 'none'}`)
    lines.push(`  firstDivergence=${res.firstDivergence?.detail ?? 'none'}`)
  }
  return [...lines, '  ' + res.rerun.command].join('\n')
}

function parseNonNegNumber(flag: string, value: string): number {
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) throw new Error(`${flag} must be a non-negative finite number`)
  return num
}

function parseStrikeOption(value: string | undefined): number | 'last' | undefined {
  if (value === undefined) return undefined
  if (value === 'last') return 'last'
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) throw new Error('--strike must be a non-negative integer or "last"')
  return n
}

const USAGE = `Usage:
  node scripts/gameplay-lab.ts <trace.json> [options]
  node scripts/gameplay-lab.ts <baseline.json> <candidate.json> [options]

Options:
  --strike <n|last>          0-based deduplicated strike index or "last" (default: last)
  --t-ms <ms>                Anchor window at explicit recorded ms instead of a strike
  --before-ms <ms>           Window before anchor in recorded ms (default: ${DEFAULT_BEFORE_MS})
  --after-ms <ms>            Window after anchor in recorded ms (default: ${DEFAULT_AFTER_MS})
  --max-events <n>           Maximum non-edit events in bounded window (default: ${DEFAULT_MAX_EVENTS})
  --clock <source>           Clock source label for single trace (defaults to the trace clock)
  --baseline-clock <source>  Clock source label for baseline in compare mode
  --candidate-clock <source> Clock source label for candidate in compare mode
  --text                     Print concise plain-text summary instead of JSON
  --help                     Show this usage text`

export function runCli(argv: string[]): { exitCode: number; stdout: string; stderr: string } {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof CLI_OPTIONS; allowPositionals: true }>>
  try {
    parsed = parseArgs({ args: argv, options: CLI_OPTIONS, allowPositionals: true })
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: `${err instanceof Error ? err.message : String(err)}\n${USAGE}\n` }
  }

  const { values, positionals } = parsed
  if (values.help) {
    return { exitCode: 0, stdout: `${USAGE}\n`, stderr: '' }
  }
  if (positionals.length < 1 || positionals.length > 2) {
    return { exitCode: 1, stdout: '', stderr: `Expected 1 trace file (inspect) or 2 trace files (compare).\n${USAGE}\n` }
  }

  try {
    const strike = parseStrikeOption(values.strike)
    if (strike !== undefined && values['t-ms'] !== undefined) throw new Error('Choose one of --strike or --t-ms')
    const tMs = values['t-ms'] !== undefined ? parseNonNegNumber('--t-ms', values['t-ms']) : undefined
    const beforeMs = parseNonNegNumber('--before-ms', values['before-ms'])
    const afterMs = parseNonNegNumber('--after-ms', values['after-ms'])
    const maxEvents = Math.floor(parseNonNegNumber('--max-events', values['max-events']))

    if (positionals.length === 1) {
      const file = positionals[0]!
      const report = loadReportFile(file)
      const result = inspectTrace(report, {
        file,
        strike,
        tMs,
        beforeMs,
        afterMs,
        maxEvents,
        clockSource: values.clock,
      })
      const stdout = values.text ? `${formatTextInspect(result)}\n` : `${JSON.stringify(result, null, 2)}\n`
      return { exitCode: 0, stdout, stderr: '' }
    }

    const [baselineFile, candidateFile] = positionals as [string, string]
    const baselineReport = loadReportFile(baselineFile)
    const candidateReport = loadReportFile(candidateFile)
    const result = compareTraces(baselineReport, candidateReport, {
      baselineFile,
      candidateFile,
      strike,
      tMs,
      beforeMs,
      afterMs,
      maxEvents,
      baselineClockSource: values['baseline-clock'] ?? values.clock,
      candidateClockSource: values['candidate-clock'] ?? values.clock,
    })
    const stdout = values.text ? `${formatTextCompare(result)}\n` : `${JSON.stringify(result, null, 2)}\n`
    return { exitCode: 0, stdout, stderr: '' }
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: `${err instanceof Error ? err.message : String(err)}\n` }
  }
}

if (import.meta.main) {
  const { exitCode, stdout, stderr } = runCli(process.argv.slice(2))
  if (stdout) process.stdout.write(stdout)
  if (stderr) process.stderr.write(stderr)
  process.exitCode = exitCode
}
