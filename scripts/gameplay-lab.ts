#!/usr/bin/env node
// Offline Gameplay Lab CLI (#2961): inspect or compare recorded Reporting v3 session traces
// (engine/page/recorder.ts) around a strike/edit or recorded timestamp without booting the city.
//
//   node scripts/gameplay-lab.ts <trace.json> [options]
//   node scripts/gameplay-lab.ts <baseline.json> <candidate.json> [options]
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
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

/** Recorded report as loaded from disk: reuses `SessionTrace` from `engine/page/recorder.ts`, allowing older/partial reports. */
export type RecorderReport = Partial<Omit<SessionTrace, 'meta' | 'summary' | 'keyframes' | 'events' | 'edits' | 'anomalies'>> & {
  meta?: Partial<Omit<SessionTrace['meta'], 'settings'>> & {
    settings?: Partial<SessionTrace['meta']['settings']>
  }
  summary?: Partial<SessionSummary>
  pick?: PickInfo | null
  keyframes?: readonly Partial<Keyframe>[]
  events?: readonly Partial<TraceEvent>[]
  edits?: readonly Partial<ReplayEdit>[]
  anomalies?: readonly Partial<Anomaly>[]
  feedback?: FeedbackPayload['feedback'] | null
  previousCrash?: Partial<CrashBreadcrumb> | null
}

export type ClockDomain = 'recorder_t_ms' | 'unix_epoch_ms' | 'seconds_scale' | 'non_monotonic' | 'empty'

export interface ClockAssessment {
  declaredSource: string
  detectedDomain: ClockDomain
  compatibleWithRecorderMs: boolean
  monotonic: boolean
  firstInversion: { keyframeIndex: number; prevTMs: number; tMs: number } | null
  worldClockPresent: boolean
  worldClockMaxDriftMs: number | null
  issues: string[]
}

export interface DedupedEdit {
  dedupIndex: number
  strikeIndex: number | null
  op: ReplayEdit['op'] | string
  tMs: number
  editTMs: number | null
  eventTMs: number | null
  sourceOffsetMs: number | null
  sources: { editIndex: number | null; eventIndex: number | null }
  sourceKinds: readonly ('edit' | 'event')[]
  at: [number, number, number] | null
  radius: number | null
  spark: boolean | null
  kind: number | null
  from: [number, number, number] | null
  speed: [number, number, number] | null
}

export interface KeyframeSample {
  keyframeIndex: number
  tMs: number
  relMs: number | null
  dtMs: number | null
  clockS: number | null
  mode: Keyframe['mode'] | 'unknown'
  inputTop: string | null
  input: {
    held: string[]
    stick: [number, number] | null
    missing: boolean
  }
  pose: [number, number, number, number, number, number] | null
  foot: Keyframe['foot']
  ride: {
    id: number
    at: [number, number, number]
    kmh: number
    gear: number
    slip: number
    drifting: boolean
    dents: number
  } | null
  carCount: number
}

export interface SanitizedEvent {
  eventIndex: number
  tMs: number
  relMs: number
  kind: string
  at?: [number, number, number]
  radius?: number
  material?: number
  speed?: number
  push?: number
  flags?: number
  toolName?: string
}

export interface SanitizedAnomaly {
  anomalyIndex: number
  tMs: number
  relMs: number
  kind: string
  severity: string | null
  behindLoader: boolean | null
  cell: [number, number, number] | null
}

export interface CadenceStats {
  keyframeCount: number
  gapCount: number
  minGapMs: number | null
  medianGapMs: number | null
  p95GapMs: number | null
  maxGapMs: number | null
  maxGapBetween: {
    fromIndex: number
    fromTMs: number
    toIndex: number
    toTMs: number
    gapMs: number
  } | null
}

export interface BracketAssessment {
  before: KeyframeSample | null
  after: KeyframeSample | null
  exactMatch: boolean
  beforeGapMs: number | null
  afterGapMs: number | null
  unobservedGapMs: number | null
  displacementM: number | null
  stationary: boolean
  caseRole: 'timing_control_stationary' | 'moving_approach_sparse' | 'incomplete_bracket' | 'no_anchor'
  contactTimeMs: null
  contactTimeStatus: 'unobservable_from_sparse_keyframes' | 'missing_bracket'
  contactTimeNote: string
}

export interface TraceProvenance {
  file: string | null
  version: number | null
  kind: string | null
  sessionId: string | null
  build: string | null
  release: string | null
  coreBuildHash: string | null
  frame: string | null
  localRealm: string | null
  bay: boolean | null
  viewport: [number, number] | null
  dpr: number | null
  settings: {
    hour: number | null
    rain: number | null
    fog: number | null
    graphics: string | null
    scale: number | null
    fov: number | null
    hud: string | null
  }
  camera: [number, number, number, number, number, number] | null
  streetRngSamples: number
  seed: number | string | null
}

export interface TimeOrigin {
  clockSource: string
  anchorKind: 'strike' | 'edit' | 'explicit_t_ms' | 'last_keyframe' | 'none'
  anchorTMs: number | null
  anchorStrikeIndex: number | null
  anchorEditIndex: number | null
  anchorEventIndex: number | null
  windowBeforeMs: number
  windowAfterMs: number
  windowStartMs: number | null
  windowEndMs: number | null
  sessionSpanMs: [number, number] | null
  replayDelayNote: string
}

export interface EvidenceLinks {
  file: string | null
  keyframeIndexRange: [number, number] | null
  editIndices: number[]
  eventIndices: number[]
  anomalyIndices: number[]
}

export interface RerunCommand {
  argv: string[]
  command: string
}

export interface InspectResult {
  mode: 'inspect'
  observationMode: 'recorded_only'
  provenance: TraceProvenance
  clock: ClockAssessment
  counts: {
    keyframes: number
    rawEdits: number
    rawEditEvents: number
    dedupedEdits: number
    rawStrikes: { edits: number; events: number }
    dedupedStrikes: number
    events: number
    anomalies: number
  }
  cadence: CadenceStats
  timeOrigin: TimeOrigin
  anchor: DedupedEdit | null
  bracket: BracketAssessment
  missingFields: string[]
  warnings: string[]
  window: {
    keyframes: KeyframeSample[]
    edits: DedupedEdit[]
    events: SanitizedEvent[]
    omittedEvents: number
    anomalies: SanitizedAnomaly[]
    evidenceLinks: EvidenceLinks
  }
  rerun: RerunCommand
}

export interface StrikeShift {
  strikeIndex: number
  status: 'shifted' | 'spatial_changed' | 'baseline_only' | 'candidate_only'
  baselineTMs: number | null
  candidateTMs: number | null
  offsetMs: number | null
  spatialDeltaCells: number | null
  baselineSources: { editIndex: number | null; eventIndex: number | null } | null
  candidateSources: { editIndex: number | null; eventIndex: number | null } | null
}

export interface InputChange {
  kind: 'input_changed' | 'truncated_stream'
  keyframeIndex: number
  baselineTMs: number | null
  candidateTMs: number | null
  timeOffsetMs: number | null
  baselineRelToAnchorMs: number | null
  candidateRelToAnchorMs: number | null
  changes: string[]
  baseline: {
    mode: Keyframe['mode'] | 'unknown'
    inputTop: string | null
    held: string[]
    stick: [number, number] | null
  } | null
  candidate: {
    mode: Keyframe['mode'] | 'unknown'
    inputTop: string | null
    held: string[]
    stick: [number, number] | null
  } | null
}

export interface PoseDivergence {
  keyframeIndex: number
  baselineTMs: number
  candidateTMs: number
  timeOffsetMs: number
  positionDeltaM: number
  yawDeltaRad: number
  pitchDeltaRad: number
  speedDelta: number | null
}

export interface TimestampShift {
  keyframeIndex: number
  baselineTMs: number
  candidateTMs: number
  timeOffsetMs: number
}

export interface FirstDivergence {
  kind: 'input' | 'strike' | 'pose' | 'timestamp_shift' | 'truncation'
  keyframeIndex: number | null
  strikeIndex: number | null
  baselineTMs: number | null
  candidateTMs: number | null
  offsetMs: number | null
  detail: string
}

export interface CompareSideSummary {
  provenance: TraceProvenance
  counts: InspectResult['counts']
  cadence: CadenceStats
  timeOrigin: TimeOrigin
  anchor: DedupedEdit | null
  bracket: BracketAssessment
  missingFields: string[]
  evidenceLinks: EvidenceLinks
}

export interface CompareResult {
  mode: 'compare'
  observationMode: 'recorded_only'
  compatibleClocks: boolean
  verdict: 'identical' | 'diverged' | 'incompatible_clocks' | 'incomplete_data'
  clockComparison: {
    baseline: ClockAssessment
    candidate: ClockAssessment
    mismatchReasons: string[]
  }
  baseline: CompareSideSummary
  candidate: CompareSideSummary
  strikeComparison: {
    baselineStrikeCount: number
    candidateStrikeCount: number
    anchorOffsetMs: number | null
    anchorBracketShifted: boolean
    shiftedStrikes: StrikeShift[]
  } | null
  inputComparison: {
    comparedKeyframes: number
    baselineKeyframeCount: number
    candidateKeyframeCount: number
    firstChangedInput: InputChange | null
    firstPoseDivergence: PoseDivergence | null
    firstTimestampShift: TimestampShift | null
  } | null
  firstDivergence: FirstDivergence | null
  contactTimeMs: null
  contactTimeNote: string
  warnings: string[]
  rerun: RerunCommand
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
  clock: { type: 'string', default: 'recorder_t_ms' },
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

function asVec6(value: unknown): [number, number, number, number, number, number] | null {
  if (!Array.isArray(value) || value.length < 6) return null
  const nums = value.slice(0, 6)
  return nums.every(isFiniteNum) ? [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]] : null
}

function safeToken(value: unknown, maxLen = 64): string | null {
  if (typeof value !== 'string') return null
  const clean = value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
  if (!clean) return null
  if (SECRET_LIKE.test(clean)) return '[redacted]'
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean
}

function sameOptNum(a: number | null, b: number | null, eps = 1e-6): boolean {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return Math.abs(a - b) <= eps
}

function sameOptVec3(a: readonly [number, number, number] | null, b: readonly [number, number, number] | null, eps = 1e-6): boolean {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps && Math.abs(a[2] - b[2]) <= eps
}

function vec3Dist(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

/** POSIX single-quoting for rerun commands without shell interpolation hazards. */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg
  return `'${arg.replaceAll("'", "'\\''")}'`
}

export function formatRerun(argv: string[]): RerunCommand {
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
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'parse error'
    throw new Error(`Invalid or truncated JSON in ${filePath}: ${msg}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`)
  }
  return parsed as RecorderReport
}

interface RawEditEntry {
  editIndex: number
  tMs: number
  op: string
  at: [number, number, number] | null
  radius: number | null
  spark: boolean | null
  kind: number | null
  from: [number, number, number] | null
  speed: [number, number, number] | null
}

interface RawEditEventEntry {
  eventIndex: number
  tMs: number
  op: string
  at: [number, number, number] | null
  radius: number | null
}

/**
 * Deduplicates `edits[]` against mirrored `events[]` (`edit:<op>`) using 1-to-1 identity matching.
 * Preserves simultaneous identical strikes as distinct entries, pairs small clock-tick offsets between
 * `edits.push` and `pushEvent` (<= 5 ms), and retains both source indices and recorded timestamps.
 */
export function dedupRecordedEdits(
  edits: readonly Partial<ReplayEdit>[] | undefined,
  events: readonly Partial<TraceEvent>[] | undefined,
): {
  deduped: DedupedEdit[]
  rawEditCount: number
  rawEditEventCount: number
  rawStrikeEdits: number
  rawStrikeEvents: number
} {
  const editEntries: RawEditEntry[] = []
  for (let i = 0; i < (edits?.length ?? 0); i++) {
    const ed = edits![i]
    if (!ed || typeof ed.op !== 'string' || !isFiniteNum(ed.t)) continue
    editEntries.push({
      editIndex: i,
      tMs: ed.t,
      op: ed.op,
      at: asVec3(ed.at),
      radius: isFiniteNum(ed.radius) ? ed.radius : null,
      spark: typeof ed.spark === 'boolean' ? ed.spark : null,
      kind: isFiniteNum(ed.kind) ? ed.kind : null,
      from: asVec3(ed.from),
      speed: asVec3(ed.speed),
    })
  }

  const eventEntries: RawEditEventEntry[] = []
  for (let i = 0; i < (events?.length ?? 0); i++) {
    const ev = events![i]
    if (!ev || typeof ev.kind !== 'string' || !ev.kind.startsWith('edit:') || !isFiniteNum(ev.t)) continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : null
    eventEntries.push({
      eventIndex: i,
      tMs: ev.t,
      op: ev.kind.slice('edit:'.length),
      at: data ? asVec3(data.at) : null,
      radius: data && isFiniteNum(data.radius) ? data.radius : null,
    })
  }

  const matchedEventForEdit = new Map<number, RawEditEventEntry>()
  const usedEventIndices = new Set<number>()

  const sameIdentity = (ed: RawEditEntry, ev: RawEditEventEntry): boolean =>
    ed.op === ev.op && sameOptVec3(ed.at, ev.at) && sameOptNum(ed.radius, ev.radius)

  const compatiblePartialIdentity = (ed: RawEditEntry, ev: RawEditEventEntry): boolean =>
    ed.op === ev.op &&
    (ed.at === null || ev.at === null || sameOptVec3(ed.at, ev.at)) &&
    (ed.radius === null || ev.radius === null || sameOptNum(ed.radius, ev.radius))

  // Pass 1: exact timestamp + full identity match (preserves source order for simultaneous identical strikes).
  for (const ed of editEntries) {
    const ev = eventEntries.find((cand) => !usedEventIndices.has(cand.eventIndex) && cand.tMs === ed.tMs && sameIdentity(ed, cand))
    if (ev) {
      matchedEventForEdit.set(ed.editIndex, ev)
      usedEventIndices.add(ev.eventIndex)
    }
  }

  // Pass 2: small mirror clock-tick offset (<= MAX_MIRROR_OFFSET_MS) by closest delta, preferring event.t >= edit.t.
  const candidates: { ed: RawEditEntry; ev: RawEditEventEntry; absDelta: number; negative: number }[] = []
  for (const ed of editEntries) {
    if (matchedEventForEdit.has(ed.editIndex)) continue
    for (const ev of eventEntries) {
      if (usedEventIndices.has(ev.eventIndex)) continue
      if (!sameIdentity(ed, ev)) continue
      const delta = ev.tMs - ed.tMs
      const absDelta = Math.abs(delta)
      if (absDelta <= MAX_MIRROR_OFFSET_MS) {
        candidates.push({ ed, ev, absDelta, negative: delta < 0 ? 1 : 0 })
      }
    }
  }
  candidates.sort((a, b) =>
    a.absDelta - b.absDelta ||
    a.negative - b.negative ||
    a.ed.editIndex - b.ed.editIndex ||
    a.ev.eventIndex - b.ev.eventIndex,
  )
  for (const cand of candidates) {
    if (matchedEventForEdit.has(cand.ed.editIndex) || usedEventIndices.has(cand.ev.eventIndex)) continue
    matchedEventForEdit.set(cand.ed.editIndex, cand.ev)
    usedEventIndices.add(cand.ev.eventIndex)
  }

  // Pass 3: exact timestamp fallback for older reports whose `edit:*` event omitted optional `at` or `radius`.
  for (const ed of editEntries) {
    if (matchedEventForEdit.has(ed.editIndex)) continue
    const ev = eventEntries.find((cand) => !usedEventIndices.has(cand.eventIndex) && cand.tMs === ed.tMs && compatiblePartialIdentity(ed, cand))
    if (ev) {
      matchedEventForEdit.set(ed.editIndex, ev)
      usedEventIndices.add(ev.eventIndex)
    }
  }

  const combined: Omit<DedupedEdit, 'dedupIndex' | 'strikeIndex'>[] = []
  for (const ed of editEntries) {
    const ev = matchedEventForEdit.get(ed.editIndex) ?? null
    combined.push({
      op: ed.op,
      tMs: ed.tMs,
      editTMs: ed.tMs,
      eventTMs: ev ? ev.tMs : null,
      sourceOffsetMs: ev ? round3(ev.tMs - ed.tMs) : null,
      sources: { editIndex: ed.editIndex, eventIndex: ev ? ev.eventIndex : null },
      sourceKinds: ev ? ['edit', 'event'] : ['edit'],
      at: ed.at,
      radius: ed.radius,
      spark: ed.spark,
      kind: ed.kind,
      from: ed.from,
      speed: ed.speed,
    })
  }
  for (const ev of eventEntries) {
    if (usedEventIndices.has(ev.eventIndex)) continue
    combined.push({
      op: ev.op,
      tMs: ev.tMs,
      editTMs: null,
      eventTMs: ev.tMs,
      sourceOffsetMs: null,
      sources: { editIndex: null, eventIndex: ev.eventIndex },
      sourceKinds: ['event'],
      at: ev.at,
      radius: ev.radius,
      spark: null,
      kind: null,
      from: null,
      speed: null,
    })
  }

  combined.sort((a, b) =>
    a.tMs - b.tMs ||
    (a.sources.editIndex ?? Number.MAX_SAFE_INTEGER) - (b.sources.editIndex ?? Number.MAX_SAFE_INTEGER) ||
    (a.sources.eventIndex ?? Number.MAX_SAFE_INTEGER) - (b.sources.eventIndex ?? Number.MAX_SAFE_INTEGER),
  )

  let strikeCursor = 0
  const deduped: DedupedEdit[] = combined.map((item, idx) => ({
    dedupIndex: idx,
    strikeIndex: item.op === 'strike' ? strikeCursor++ : null,
    ...item,
  }))

  return {
    deduped,
    rawEditCount: editEntries.length,
    rawEditEventCount: eventEntries.length,
    rawStrikeEdits: editEntries.filter((e) => e.op === 'strike').length,
    rawStrikeEvents: eventEntries.filter((e) => e.op === 'strike').length,
  }
}

export function assessClock(report: RecorderReport, declaredSource = 'recorder_t_ms'): ClockAssessment {
  const issues: string[] = []
  const kfs = Array.isArray(report.keyframes) ? report.keyframes : []
  const validKfs: { index: number; kf: Partial<Keyframe>; t: number }[] = []
  for (let i = 0; i < kfs.length; i++) {
    const kf = kfs[i]
    if (kf && isFiniteNum(kf.t)) validKfs.push({ index: i, kf, t: kf.t })
  }

  const allTs: number[] = validKfs.map((k) => k.t)
  for (const ed of report.edits ?? []) if (ed && isFiniteNum(ed.t)) allTs.push(ed.t)
  for (const ev of report.events ?? []) if (ev && isFiniteNum(ev.t)) allTs.push(ev.t)

  let monotonic = true
  let firstInversion: ClockAssessment['firstInversion'] = null
  for (let i = 1; i < validKfs.length; i++) {
    if (validKfs[i]!.t < validKfs[i - 1]!.t) {
      monotonic = false
      if (!firstInversion) {
        firstInversion = {
          keyframeIndex: validKfs[i]!.index,
          prevTMs: validKfs[i - 1]!.t,
          tMs: validKfs[i]!.t,
        }
      }
    }
  }
  if (!monotonic && firstInversion) {
    issues.push(`non-monotonic keyframe timestamp at index ${firstInversion.keyframeIndex} (${firstInversion.prevTMs} -> ${firstInversion.tMs})`)
  }

  // Check world clock (`keyframes[].clock` in seconds) alignment against recorded `t` (ms).
  let worldClockPresent = false
  let worldClockMaxDriftMs: number | null = null
  let prevClockKf: { t: number; clock: number } | null = null
  let secondsScaleVotes = 0
  let comparedClockPairs = 0
  for (const item of validKfs) {
    if (isFiniteNum(item.kf.clock)) {
      worldClockPresent = true
      if (prevClockKf) {
        const dtT = item.t - prevClockKf.t
        const dtClockS = item.kf.clock - prevClockKf.clock
        const dtClockMs = dtClockS * 1000
        if (dtT > 0 && dtClockS > 0) {
          comparedClockPairs++
          if (Math.abs(dtT - dtClockS) <= Math.max(0.05, dtClockS * 0.25) && dtClockMs >= 50) {
            secondsScaleVotes++
          }
        }
        const drift = Math.abs(dtClockMs - dtT)
        worldClockMaxDriftMs = worldClockMaxDriftMs === null ? drift : Math.max(worldClockMaxDriftMs, drift)
      }
      prevClockKf = { t: item.t, clock: item.kf.clock }
    }
  }
  if (worldClockMaxDriftMs !== null) worldClockMaxDriftMs = round3(worldClockMaxDriftMs)

  // Detect seconds-scale `t` even when `clock` is absent, using keyframe `dt` (ms) or `summary.durationS`.
  let looksLikeSeconds = comparedClockPairs > 0 && secondsScaleVotes >= Math.ceil(comparedClockPairs * 0.7)
  if (!looksLikeSeconds && validKfs.length >= 2) {
    const gaps = validKfs.slice(1).map((k, idx) => k.t - validKfs[idx]!.t).filter((g) => g > 0)
    const dts = validKfs.map((k) => k.kf.dt).filter(isFiniteNum).filter((d) => d > 0)
    if (gaps.length > 0 && dts.length > 0) {
      const medGap = median(gaps)!
      const medDt = median(dts)!
      if (medGap < 2 && medDt >= 8 && gaps.some((g) => !Number.isInteger(g))) {
        looksLikeSeconds = true
      }
    }
  }

  const hasNegative = allTs.some((t) => t < 0)
  if (hasNegative) {
    issues.push('negative recorded timestamps found; expected non-negative recorder ms')
  }

  let detectedDomain: ClockDomain
  if (allTs.length === 0) {
    detectedDomain = 'empty'
    issues.push('no recorded timestamps found in keyframes, edits, or events')
  } else if (allTs.some((t) => t >= EPOCH_MS_THRESHOLD)) {
    detectedDomain = 'unix_epoch_ms'
    issues.push('timestamps look like Unix epoch ms rather than recorder relative ms')
  } else if (looksLikeSeconds) {
    detectedDomain = 'seconds_scale'
    issues.push('timestamps look like seconds rather than recorder milliseconds')
  } else if (!monotonic || hasNegative) {
    detectedDomain = 'non_monotonic'
  } else {
    detectedDomain = 'recorder_t_ms'
  }

  if (declaredSource === 'replay_wall_ms') {
    issues.push('replay_wall_ms is incompatible with recorded_t_ms because engine/replay.ts clamps sleep delays to 40..350 ms')
  } else if (declaredSource !== 'recorder_t_ms') {
    issues.push(`declared clock source '${declaredSource}' differs from recorder_t_ms`)
  }
  if (detectedDomain === 'recorder_t_ms' && worldClockMaxDriftMs !== null && worldClockMaxDriftMs > 500) {
    issues.push(`keyframes[].clock diverged from recorded t by up to ${worldClockMaxDriftMs} ms`)
  }

  const compatibleWithRecorderMs =
    declaredSource === 'recorder_t_ms' &&
    detectedDomain === 'recorder_t_ms' &&
    monotonic

  return {
    declaredSource,
    detectedDomain,
    compatibleWithRecorderMs,
    monotonic,
    firstInversion,
    worldClockPresent,
    worldClockMaxDriftMs,
    issues,
  }
}

function median(sortedOrUnsorted: readonly number[]): number | null {
  if (!sortedOrUnsorted.length) return null
  const sorted = [...sortedOrUnsorted].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : round3((sorted[mid - 1]! + sorted[mid]!) / 2)
}

function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return sorted[idx]!
}

function computeCadence(keyframes: readonly Partial<Keyframe>[]): CadenceStats {
  const valid: { index: number; t: number }[] = []
  for (let i = 0; i < keyframes.length; i++) {
    const kf = keyframes[i]
    if (kf && isFiniteNum(kf.t)) valid.push({ index: i, t: kf.t })
  }
  const gaps: number[] = []
  let maxGapBetween: CadenceStats['maxGapBetween'] = null
  for (let i = 1; i < valid.length; i++) {
    const gap = round3(valid[i]!.t - valid[i - 1]!.t)
    gaps.push(gap)
    if (!maxGapBetween || gap > maxGapBetween.gapMs) {
      maxGapBetween = {
        fromIndex: valid[i - 1]!.index,
        fromTMs: valid[i - 1]!.t,
        toIndex: valid[i]!.index,
        toTMs: valid[i]!.t,
        gapMs: gap,
      }
    }
  }
  return {
    keyframeCount: keyframes.length,
    gapCount: gaps.length,
    minGapMs: gaps.length ? Math.min(...gaps) : null,
    medianGapMs: median(gaps),
    p95GapMs: percentile(gaps, 0.95),
    maxGapMs: gaps.length ? Math.max(...gaps) : null,
    maxGapBetween,
  }
}

function normalizeHeld(held: unknown): string[] {
  if (!Array.isArray(held)) return []
  const unique = new Set<string>()
  for (const item of held) {
    const tok = safeToken(item, 32)
    if (tok && tok !== '[redacted]') unique.add(tok)
  }
  return [...unique].sort()
}

function toKeyframeSample(kf: Partial<Keyframe>, keyframeIndex: number, anchorTMs: number | null): KeyframeSample {
  const tMs = isFiniteNum(kf.t) ? kf.t : 0
  const mode: KeyframeSample['mode'] =
    kf.mode === 'flying' || kf.mode === 'foot' || kf.mode === 'riding' ? kf.mode : 'unknown'
  const hasInput = Boolean(kf.input && typeof kf.input === 'object')
  const held = hasInput ? normalizeHeld(kf.input!.held) : []
  const stick = hasInput ? asVec2(kf.input!.stick) : null
  const footRaw = kf.foot && typeof kf.foot === 'object' ? kf.foot : null
  const footAt = footRaw ? asVec3(footRaw.at) : null
  const foot: Keyframe['foot'] = footRaw && footAt
    ? {
        at: footAt,
        yaw: isFiniteNum(footRaw.yaw) ? footRaw.yaw : 0,
        speed: isFiniteNum(footRaw.speed) ? footRaw.speed : 0,
        aloft: Boolean(footRaw.aloft),
        canopy: Boolean(footRaw.canopy),
      }
    : null
  const rideRaw = kf.ride && typeof kf.ride === 'object' ? kf.ride : null
  const rideAt = rideRaw ? asVec3(rideRaw.at) : null
  const ride = rideRaw && rideAt
    ? {
        id: isFiniteNum(rideRaw.id) ? rideRaw.id : 0,
        at: rideAt,
        kmh: isFiniteNum(rideRaw.kmh) ? rideRaw.kmh : 0,
        gear: isFiniteNum(rideRaw.gear) ? rideRaw.gear : 0,
        slip: isFiniteNum(rideRaw.slip) ? rideRaw.slip : 0,
        drifting: Boolean(rideRaw.drifting),
        dents: isFiniteNum(rideRaw.dents) ? rideRaw.dents : 0,
      }
    : null

  return {
    keyframeIndex,
    tMs,
    relMs: anchorTMs !== null ? round3(tMs - anchorTMs) : null,
    dtMs: isFiniteNum(kf.dt) ? kf.dt : null,
    clockS: isFiniteNum(kf.clock) ? kf.clock : null,
    mode,
    inputTop: safeToken(kf.inputTop, 32),
    input: { held, stick, missing: !hasInput },
    pose: asVec6(kf.pose),
    foot,
    ride,
    carCount: Array.isArray(kf.cars) ? kf.cars.length : 0,
  }
}

function positionMetersOf(sample: KeyframeSample): [number, number, number] | null {
  if (sample.mode === 'foot' && sample.foot) {
    return [sample.foot.at[0] / 10, sample.foot.at[1] / 10, sample.foot.at[2] / 10]
  }
  if (sample.mode === 'riding' && sample.ride) {
    return [sample.ride.at[0] / 10, sample.ride.at[1] / 10, sample.ride.at[2] / 10]
  }
  if (sample.pose) {
    return [sample.pose[0], sample.pose[1], sample.pose[2]]
  }
  return null
}

function isInputActive(sample: KeyframeSample): boolean {
  if (sample.input.held.length > 0) return true
  if (sample.input.stick && Math.hypot(sample.input.stick[0], sample.input.stick[1]) > 0.01) return true
  return false
}

function buildBracket(keyframes: readonly Partial<Keyframe>[], anchorTMs: number | null): BracketAssessment {
  if (anchorTMs === null) {
    return {
      before: null,
      after: null,
      exactMatch: false,
      beforeGapMs: null,
      afterGapMs: null,
      unobservedGapMs: null,
      displacementM: null,
      stationary: false,
      caseRole: 'no_anchor',
      contactTimeMs: null,
      contactTimeStatus: 'missing_bracket',
      contactTimeNote: 'No anchor timestamp available; cannot bracket keyframes or infer contact time.',
    }
  }

  let beforeIdx = -1
  let afterIdx = -1
  let exactIdx = -1
  for (let i = 0; i < keyframes.length; i++) {
    const kf = keyframes[i]
    if (!kf || !isFiniteNum(kf.t)) continue
    if (kf.t === anchorTMs && exactIdx === -1) exactIdx = i
    if (kf.t <= anchorTMs) beforeIdx = i
    if (kf.t >= anchorTMs && afterIdx === -1) afterIdx = i
  }

  const before = beforeIdx >= 0 ? toKeyframeSample(keyframes[beforeIdx]!, beforeIdx, anchorTMs) : null
  const after = afterIdx >= 0 ? toKeyframeSample(keyframes[afterIdx]!, afterIdx, anchorTMs) : null
  const exactMatch = exactIdx >= 0
  const beforeGapMs = before ? round3(anchorTMs - before.tMs) : null
  const afterGapMs = after ? round3(after.tMs - anchorTMs) : null
  const unobservedGapMs = before && after ? round3(after.tMs - before.tMs) : null

  if (!before || !after) {
    return {
      before,
      after,
      exactMatch,
      beforeGapMs,
      afterGapMs,
      unobservedGapMs,
      displacementM: null,
      stationary: false,
      caseRole: 'incomplete_bracket',
      contactTimeMs: null,
      contactTimeStatus: 'missing_bracket',
      contactTimeNote: `Missing ${!before && !after ? 'both bracketing keyframes' : !before ? 'preceding keyframe' : 'following keyframe'} around ${anchorTMs} ms; contact time cannot be inferred.`,
    }
  }

  const posBefore = positionMetersOf(before)
  const posAfter = positionMetersOf(after)
  const displacementM = posBefore && posAfter ? round3(vec3Dist(posBefore, posAfter)) : null
  const speedBefore = before.mode === 'riding' ? (before.ride?.kmh ?? 0) : (before.foot?.speed ?? 0)
  const speedAfter = after.mode === 'riding' ? (after.ride?.kmh ?? 0) : (after.foot?.speed ?? 0)
  const stationary =
    (displacementM !== null && displacementM <= 0.01) &&
    Math.abs(speedBefore) <= 0.01 &&
    Math.abs(speedAfter) <= 0.01 &&
    !isInputActive(before) &&
    !isInputActive(after)

  const caseRole = stationary ? 'timing_control_stationary' : 'moving_approach_sparse'
  const contactTimeNote = stationary
    ? `Adjacent keyframes [${before.keyframeIndex}] (${before.tMs} ms) and [${after.keyframeIndex}] (${after.tMs} ms) leave ${unobservedGapMs} ms unobserved and both report a stationary player; treat as a timing control, not proof of a running breach, and never infer contact time.`
    : `Player state changed across ${unobservedGapMs} ms between keyframes [${before.keyframeIndex}] (${before.tMs} ms) and [${after.keyframeIndex}] (${after.tMs} ms) (displacement ${displacementM ?? 'unknown'} m); exact contact time or first passable frame cannot be inferred from sparse keyframes alone.`

  return {
    before,
    after,
    exactMatch,
    beforeGapMs,
    afterGapMs,
    unobservedGapMs,
    displacementM,
    stationary,
    caseRole,
    contactTimeMs: null,
    contactTimeStatus: 'unobservable_from_sparse_keyframes',
    contactTimeNote,
  }
}

function sanitizeEvent(ev: Partial<TraceEvent>, eventIndex: number, anchorTMs: number): SanitizedEvent | null {
  if (!ev || typeof ev.kind !== 'string' || !isFiniteNum(ev.t)) return null
  const kind = safeToken(ev.kind, 40) ?? 'unknown'
  const out: SanitizedEvent = {
    eventIndex,
    tMs: ev.t,
    relMs: round3(ev.t - anchorTMs),
    kind,
  }
  const data = ev.data && typeof ev.data === 'object' ? ev.data : null
  if (data) {
    const at = asVec3(data.at)
    if (at) out.at = at
    if (isFiniteNum(data.radius)) out.radius = data.radius
    if (isFiniteNum(data.material)) out.material = data.material
    if (isFiniteNum(data.speed)) out.speed = data.speed
    if (isFiniteNum(data.push)) out.push = data.push
    if (isFiniteNum(data.flags)) out.flags = data.flags
    if (kind === 'tool') {
      const name = safeToken(data.name, 40)
      if (name && name !== '[redacted]') out.toolName = name
    }
  }
  return out
}

function sanitizeAnomaly(anom: Partial<Anomaly>, anomalyIndex: number, anchorTMs: number): SanitizedAnomaly | null {
  if (!anom || !isFiniteNum(anom.t)) return null
  return {
    anomalyIndex,
    tMs: anom.t,
    relMs: round3(anom.t - anchorTMs),
    kind: safeToken(anom.kind, 40) ?? 'unknown',
    severity: safeToken(anom.severity, 16),
    behindLoader: typeof anom.behindLoader === 'boolean' ? anom.behindLoader : null,
    cell: anom.where ? asVec3(anom.where.cell) : null,
  }
}

function extractProvenance(report: RecorderReport, file: string | null): TraceProvenance {
  const meta = report.meta
  const settings = meta?.settings
  const kfs = Array.isArray(report.keyframes) ? report.keyframes : []
  const streetRngSamples = kfs.filter((kf) => kf && isFiniteNum(kf.streetRng)).length
  const soakSeed = meta?.soak && typeof meta.soak === 'object' ? meta.soak.seed : undefined
  const seed = isFiniteNum(soakSeed) ? soakSeed : safeToken(soakSeed, 40)
  const coreBuildHash = meta?.coreBuild && typeof meta.coreBuild === 'object'
    ? safeToken((meta.coreBuild as { hash?: unknown }).hash, 64)
    : null

  return {
    file,
    version: isFiniteNum(report.version) ? report.version : null,
    kind: safeToken(report.kind, 24),
    sessionId: safeToken(report.sessionId, 64),
    build: safeToken(meta?.build, 64),
    release: safeToken(meta?.release, 64),
    coreBuildHash,
    frame: safeToken(meta?.frame, 32),
    localRealm: safeToken(meta?.localRealm, 32),
    bay: typeof meta?.bay === 'boolean' ? meta.bay : null,
    viewport: asVec2(meta?.viewport),
    dpr: isFiniteNum(meta?.dpr) ? meta.dpr : null,
    settings: {
      hour: isFiniteNum(settings?.hour) ? settings.hour : null,
      rain: isFiniteNum(settings?.rain) ? settings.rain : null,
      fog: isFiniteNum(settings?.fog) ? settings.fog : null,
      graphics: safeToken(settings?.graphics, 24),
      scale: isFiniteNum(settings?.scale) ? settings.scale : null,
      fov: isFiniteNum(settings?.fov) ? settings.fov : null,
      hud: safeToken(settings?.hud, 24),
    },
    camera: asVec6(meta?.camera),
    streetRngSamples,
    seed,
  }
}

function collectMissingFields(
  report: RecorderReport,
  provenance: TraceProvenance,
  dedupedStrikes: readonly DedupedEdit[],
  bracket: BracketAssessment,
  clock: ClockAssessment,
): string[] {
  const missing: string[] = []
  const kfs = Array.isArray(report.keyframes) ? report.keyframes : []

  if (provenance.version === null) missing.push('version')
  if (provenance.sessionId === null) missing.push('sessionId')
  if (provenance.build === null) missing.push('meta.build')
  if (provenance.release === null) missing.push('meta.release')
  if (provenance.coreBuildHash === null) missing.push('meta.coreBuild')
  if (provenance.frame === null && provenance.localRealm === null) missing.push('meta.place')
  if (provenance.camera === null) missing.push('meta.camera')
  if (provenance.seed === null) missing.push('seed')
  if (!report.summary || typeof report.summary !== 'object') missing.push('summary')

  if (!Array.isArray(report.keyframes) || kfs.length === 0) {
    missing.push('keyframes')
  } else {
    if (!clock.worldClockPresent) missing.push('keyframes.clock')
    if (kfs.some((kf) => !kf?.input || typeof kf.input !== 'object')) missing.push('keyframes.input')
    else if (kfs.some((kf) => !asVec2(kf.input?.stick))) missing.push('keyframes.input.stick')
    if (kfs.some((kf) => !asVec6(kf.pose))) missing.push('keyframes.pose')
  }
  if (!Array.isArray(report.edits)) missing.push('edits')
  if (!Array.isArray(report.events)) missing.push('events')

  // Truncation signals between summary counts and captured ring arrays.
  if (isFiniteNum(report.summary?.frames) && report.summary.frames > 0 && kfs.length === 0) {
    missing.push('truncated.keyframes_empty')
  }
  if (isFiniteNum(report.summary?.blasts) && report.summary.blasts > dedupedStrikes.length) {
    missing.push(`truncated.missing_blasts(${dedupedStrikes.length}/${report.summary.blasts})`)
  }
  if (bracket.caseRole === 'incomplete_bracket') {
    if (!bracket.before) missing.push('bracket.before_keyframe')
    if (!bracket.after) missing.push('bracket.after_keyframe')
  }

  // Always note observations that sparse 5 Hz recorder traces do not capture.
  missing.push('per_tick_inputs')
  missing.push('contact_events')
  return missing
}

function buildInspectRerun(options: InspectOptions): RerunCommand {
  const argv = ['node', 'scripts/gameplay-lab.ts', options.file ?? '<trace.json>']
  if (options.tMs !== undefined) argv.push('--t-ms', String(options.tMs))
  else if (options.strike !== undefined && options.strike !== 'last') argv.push('--strike', String(options.strike))
  if (options.beforeMs !== undefined && options.beforeMs !== DEFAULT_BEFORE_MS) argv.push('--before-ms', String(options.beforeMs))
  if (options.afterMs !== undefined && options.afterMs !== DEFAULT_AFTER_MS) argv.push('--after-ms', String(options.afterMs))
  if (options.maxEvents !== undefined && options.maxEvents !== DEFAULT_MAX_EVENTS) argv.push('--max-events', String(options.maxEvents))
  if (options.clockSource && options.clockSource !== 'recorder_t_ms') argv.push('--clock', options.clockSource)
  return formatRerun(argv)
}

function buildCompareRerun(options: CompareOptions): RerunCommand {
  const argv = [
    'node',
    'scripts/gameplay-lab.ts',
    options.baselineFile ?? '<baseline.json>',
    options.candidateFile ?? '<candidate.json>',
  ]
  if (options.tMs !== undefined) argv.push('--t-ms', String(options.tMs))
  else if (options.strike !== undefined && options.strike !== 'last') argv.push('--strike', String(options.strike))
  if (options.beforeMs !== undefined && options.beforeMs !== DEFAULT_BEFORE_MS) argv.push('--before-ms', String(options.beforeMs))
  if (options.afterMs !== undefined && options.afterMs !== DEFAULT_AFTER_MS) argv.push('--after-ms', String(options.afterMs))
  if (options.maxEvents !== undefined && options.maxEvents !== DEFAULT_MAX_EVENTS) argv.push('--max-events', String(options.maxEvents))
  if (options.baselineClockSource && options.baselineClockSource !== 'recorder_t_ms') {
    argv.push('--baseline-clock', options.baselineClockSource)
  }
  if (options.candidateClockSource && options.candidateClockSource !== 'recorder_t_ms') {
    argv.push('--candidate-clock', options.candidateClockSource)
  }
  return formatRerun(argv)
}

/** Inspects a single recorded session/feedback trace around a strike, edit, or recorded timestamp. */
export function inspectTrace(report: RecorderReport, options: InspectOptions = {}): InspectResult {
  const file = options.file ?? null
  const beforeMs = Math.max(0, options.beforeMs ?? DEFAULT_BEFORE_MS)
  const afterMs = Math.max(0, options.afterMs ?? DEFAULT_AFTER_MS)
  const maxEvents = Math.max(0, options.maxEvents ?? DEFAULT_MAX_EVENTS)
  const clockSource = options.clockSource ?? 'recorder_t_ms'

  const keyframes = Array.isArray(report.keyframes) ? report.keyframes : []
  const events = Array.isArray(report.events) ? report.events : []
  const edits = Array.isArray(report.edits) ? report.edits : []
  const anomalies = Array.isArray(report.anomalies) ? report.anomalies : []

  const provenance = extractProvenance(report, file)
  const clock = assessClock(report, clockSource)
  const cadence = computeCadence(keyframes)
  const { deduped, rawEditCount, rawEditEventCount, rawStrikeEdits, rawStrikeEvents } = dedupRecordedEdits(edits, events)
  const dedupedStrikes = deduped.filter((d) => d.op === 'strike')

  const warnings: string[] = [...clock.issues]
  let anchorKind: TimeOrigin['anchorKind'] = 'none'
  let anchor: DedupedEdit | null = null
  let anchorTMs: number | null = null

  if (options.tMs !== undefined) {
    anchorKind = 'explicit_t_ms'
    anchorTMs = options.tMs
  } else if (dedupedStrikes.length > 0) {
    const requested = options.strike ?? 'last'
    if (requested === 'last') {
      anchor = dedupedStrikes[dedupedStrikes.length - 1]!
      anchorKind = 'strike'
      anchorTMs = anchor.tMs
    } else if (Number.isInteger(requested) && requested >= 0 && requested < dedupedStrikes.length) {
      anchor = dedupedStrikes[requested]!
      anchorKind = 'strike'
      anchorTMs = anchor.tMs
    } else {
      warnings.push(`requested strike index ${String(requested)} out of range (0..${dedupedStrikes.length - 1}); falling back to last strike`)
      anchor = dedupedStrikes[dedupedStrikes.length - 1]!
      anchorKind = 'strike'
      anchorTMs = anchor.tMs
    }
  } else if (deduped.length > 0) {
    anchor = deduped[deduped.length - 1]!
    anchorKind = 'edit'
    anchorTMs = anchor.tMs
  } else {
    const lastValidKf = [...keyframes].reverse().find((kf) => kf && isFiniteNum(kf.t))
    if (lastValidKf && isFiniteNum(lastValidKf.t)) {
      anchorKind = 'last_keyframe'
      anchorTMs = lastValidKf.t
    }
  }

  const validKfTs = keyframes.map((kf) => kf?.t).filter(isFiniteNum)
  const sessionSpanMs: [number, number] | null = validKfTs.length
    ? [Math.min(...validKfTs), Math.max(...validKfTs)]
    : null
  const windowStartMs = anchorTMs !== null ? round3(anchorTMs - beforeMs) : null
  const windowEndMs = anchorTMs !== null ? round3(anchorTMs + afterMs) : null

  const bracket = buildBracket(keyframes, anchorTMs)
  const missingFields = collectMissingFields(report, provenance, dedupedStrikes, bracket, clock)

  const windowKeyframes: KeyframeSample[] = []
  const windowEdits: DedupedEdit[] = []
  const allWindowEvents: SanitizedEvent[] = []
  const windowAnomalies: SanitizedAnomaly[] = []

  if (anchorTMs !== null && windowStartMs !== null && windowEndMs !== null) {
    for (let i = 0; i < keyframes.length; i++) {
      const kf = keyframes[i]
      if (!kf || !isFiniteNum(kf.t)) continue
      if (kf.t >= windowStartMs && kf.t <= windowEndMs) {
        windowKeyframes.push(toKeyframeSample(kf, i, anchorTMs))
      }
    }
    for (const ed of deduped) {
      if (ed.tMs >= windowStartMs && ed.tMs <= windowEndMs) {
        windowEdits.push(ed)
      }
    }
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]
      if (!ev || !isFiniteNum(ev.t) || (typeof ev.kind === 'string' && ev.kind.startsWith('edit:'))) continue
      if (ev.t >= windowStartMs && ev.t <= windowEndMs) {
        const sanitized = sanitizeEvent(ev, i, anchorTMs)
        if (sanitized) allWindowEvents.push(sanitized)
      }
    }
    for (let i = 0; i < anomalies.length; i++) {
      const anom = anomalies[i]
      if (!anom || !isFiniteNum(anom.t)) continue
      if (anom.t >= windowStartMs && anom.t <= windowEndMs) {
        const sanitized = sanitizeAnomaly(anom, i, anchorTMs)
        if (sanitized) windowAnomalies.push(sanitized)
      }
    }
  }

  const windowEvents = allWindowEvents.slice(0, maxEvents)
  const omittedEvents = Math.max(0, allWindowEvents.length - windowEvents.length)
  const editIndices = [...new Set(windowEdits.map((e) => e.sources.editIndex).filter((i): i is number => i !== null))].sort((a, b) => a - b)
  const eventIndices = [...new Set([
    ...windowEdits.map((e) => e.sources.eventIndex).filter((i): i is number => i !== null),
    ...windowEvents.map((e) => e.eventIndex),
  ])].sort((a, b) => a - b)
  const anomalyIndices = windowAnomalies.map((a) => a.anomalyIndex)

  const evidenceLinks: EvidenceLinks = {
    file,
    keyframeIndexRange: windowKeyframes.length
      ? [windowKeyframes[0]!.keyframeIndex, windowKeyframes[windowKeyframes.length - 1]!.keyframeIndex]
      : null,
    editIndices,
    eventIndices,
    anomalyIndices,
  }

  return {
    mode: 'inspect',
    observationMode: 'recorded_only',
    provenance,
    clock,
    counts: {
      keyframes: keyframes.length,
      rawEdits: rawEditCount,
      rawEditEvents: rawEditEventCount,
      dedupedEdits: deduped.length,
      rawStrikes: { edits: rawStrikeEdits, events: rawStrikeEvents },
      dedupedStrikes: dedupedStrikes.length,
      events: events.length,
      anomalies: anomalies.length,
    },
    cadence,
    timeOrigin: {
      clockSource,
      anchorKind,
      anchorTMs,
      anchorStrikeIndex: anchor?.strikeIndex ?? null,
      anchorEditIndex: anchor?.sources.editIndex ?? null,
      anchorEventIndex: anchor?.sources.eventIndex ?? null,
      windowBeforeMs: beforeMs,
      windowAfterMs: afterMs,
      windowStartMs,
      windowEndMs,
      sessionSpanMs,
      replayDelayNote: REPLAY_DELAY_NOTE,
    },
    anchor,
    bracket,
    missingFields,
    warnings,
    window: {
      keyframes: windowKeyframes,
      edits: windowEdits,
      events: windowEvents,
      omittedEvents,
      anomalies: windowAnomalies,
      evidenceLinks,
    },
    rerun: buildInspectRerun(options),
  }
}

function summarizeSide(inspected: InspectResult): CompareSideSummary {
  return {
    provenance: inspected.provenance,
    counts: inspected.counts,
    cadence: inspected.cadence,
    timeOrigin: inspected.timeOrigin,
    anchor: inspected.anchor,
    bracket: inspected.bracket,
    missingFields: inspected.missingFields,
    evidenceLinks: inspected.window.evidenceLinks,
  }
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

function sameOptVec2(a: readonly [number, number] | null, b: readonly [number, number] | null, eps = 1e-4): boolean {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps
}

function compareStrikeLists(
  baseStrikes: readonly DedupedEdit[],
  candStrikes: readonly DedupedEdit[],
): StrikeShift[] {
  const shifts: StrikeShift[] = []
  const count = Math.max(baseStrikes.length, candStrikes.length)
  for (let i = 0; i < count; i++) {
    const b = baseStrikes[i] ?? null
    const c = candStrikes[i] ?? null
    if (b && !c) {
      shifts.push({
        strikeIndex: i,
        status: 'baseline_only',
        baselineTMs: b.tMs,
        candidateTMs: null,
        offsetMs: null,
        spatialDeltaCells: null,
        baselineSources: b.sources,
        candidateSources: null,
      })
      continue
    }
    if (!b && c) {
      shifts.push({
        strikeIndex: i,
        status: 'candidate_only',
        baselineTMs: null,
        candidateTMs: c.tMs,
        offsetMs: null,
        spatialDeltaCells: null,
        baselineSources: null,
        candidateSources: c.sources,
      })
      continue
    }
    if (!b || !c) continue
    const offsetMs = round3(c.tMs - b.tMs)
    const spatialDeltaCells = b.at && c.at ? round3(vec3Dist(b.at, c.at)) : (b.at === null && c.at === null ? 0 : null)
    const timeChanged = Math.abs(offsetMs) > 1e-6
    const spaceChanged = spatialDeltaCells === null || spatialDeltaCells > 1e-6 || !sameOptNum(b.radius, c.radius)
    if (timeChanged || spaceChanged) {
      shifts.push({
        strikeIndex: i,
        status: timeChanged ? 'shifted' : 'spatial_changed',
        baselineTMs: b.tMs,
        candidateTMs: c.tMs,
        offsetMs,
        spatialDeltaCells,
        baselineSources: b.sources,
        candidateSources: c.sources,
      })
    }
  }
  return shifts
}

/**
 * Compares two recorded traces without hiding timestamp offsets and refuses fake alignment across
 * incompatible clock sources. Pinpoints shifted strikes and the first changed input or pose.
 */
export function compareTraces(
  baselineReport: RecorderReport,
  candidateReport: RecorderReport,
  options: CompareOptions = {},
): CompareResult {
  const baseClockSource = options.baselineClockSource ?? 'recorder_t_ms'
  const candClockSource = options.candidateClockSource ?? 'recorder_t_ms'
  const baseInspect = inspectTrace(baselineReport, {
    file: options.baselineFile ?? null,
    strike: options.strike,
    tMs: options.tMs,
    beforeMs: options.beforeMs,
    afterMs: options.afterMs,
    maxEvents: options.maxEvents,
    clockSource: baseClockSource,
  })
  const candInspect = inspectTrace(candidateReport, {
    file: options.candidateFile ?? null,
    strike: options.strike,
    tMs: options.tMs,
    beforeMs: options.beforeMs,
    afterMs: options.afterMs,
    maxEvents: options.maxEvents,
    clockSource: candClockSource,
  })

  const mismatchReasons: string[] = []
  if (baseInspect.clock.declaredSource !== candInspect.clock.declaredSource) {
    mismatchReasons.push(`declared clock sources differ: baseline='${baseInspect.clock.declaredSource}' vs candidate='${candInspect.clock.declaredSource}'`)
  }
  if (baseInspect.clock.detectedDomain !== candInspect.clock.detectedDomain) {
    mismatchReasons.push(`detected timestamp domains differ: baseline='${baseInspect.clock.detectedDomain}' vs candidate='${candInspect.clock.detectedDomain}'`)
  }
  if (!baseInspect.clock.compatibleWithRecorderMs) {
    mismatchReasons.push(`baseline clock incompatible with recorder_t_ms (${baseInspect.clock.issues.join('; ') || baseInspect.clock.detectedDomain})`)
  }
  if (!candInspect.clock.compatibleWithRecorderMs) {
    mismatchReasons.push(`candidate clock incompatible with recorder_t_ms (${candInspect.clock.issues.join('; ') || candInspect.clock.detectedDomain})`)
  }

  const compatibleClocks = mismatchReasons.length === 0
  const warnings: string[] = [...mismatchReasons]
  const contactTimeNote = 'Exact contact time and first passable frame are never inferred from sparse 5 Hz keyframe snapshots.'

  if (!compatibleClocks) {
    return {
      mode: 'compare',
      observationMode: 'recorded_only',
      compatibleClocks: false,
      verdict: 'incompatible_clocks',
      clockComparison: {
        baseline: baseInspect.clock,
        candidate: candInspect.clock,
        mismatchReasons,
      },
      baseline: summarizeSide(baseInspect),
      candidate: summarizeSide(candInspect),
      strikeComparison: null,
      inputComparison: null,
      firstDivergence: null,
      contactTimeMs: null,
      contactTimeNote,
      warnings,
      rerun: buildCompareRerun(options),
    }
  }

  const baseDedup = dedupRecordedEdits(baselineReport.edits, baselineReport.events).deduped.filter((e) => e.op === 'strike')
  const candDedup = dedupRecordedEdits(candidateReport.edits, candidateReport.events).deduped.filter((e) => e.op === 'strike')
  const shiftedStrikes = compareStrikeLists(baseDedup, candDedup)
  const anchorOffsetMs =
    baseInspect.timeOrigin.anchorTMs !== null && candInspect.timeOrigin.anchorTMs !== null
      ? round3(candInspect.timeOrigin.anchorTMs - baseInspect.timeOrigin.anchorTMs)
      : null
  const anchorBracketShifted =
    (baseInspect.bracket.before?.keyframeIndex ?? null) !== (candInspect.bracket.before?.keyframeIndex ?? null) ||
    (baseInspect.bracket.after?.keyframeIndex ?? null) !== (candInspect.bracket.after?.keyframeIndex ?? null)

  const baseKfs = Array.isArray(baselineReport.keyframes) ? baselineReport.keyframes : []
  const candKfs = Array.isArray(candidateReport.keyframes) ? candidateReport.keyframes : []
  const sharedCount = Math.min(baseKfs.length, candKfs.length)

  let firstChangedInput: InputChange | null = null
  let firstPoseDivergence: PoseDivergence | null = null
  let firstTimestampShift: TimestampShift | null = null

  for (let i = 0; i < sharedCount; i++) {
    const b = toKeyframeSample(baseKfs[i]!, i, baseInspect.timeOrigin.anchorTMs)
    const c = toKeyframeSample(candKfs[i]!, i, candInspect.timeOrigin.anchorTMs)
    const timeOffsetMs = round3(c.tMs - b.tMs)

    if (!firstTimestampShift && Math.abs(timeOffsetMs) > 1e-6) {
      firstTimestampShift = { keyframeIndex: i, baselineTMs: b.tMs, candidateTMs: c.tMs, timeOffsetMs }
    }

    if (!firstChangedInput) {
      const changes: string[] = []
      if (b.mode !== c.mode) changes.push('mode')
      if (b.inputTop !== c.inputTop) changes.push('inputTop')
      if (b.input.missing !== c.input.missing) changes.push('input_missing')
      if (!sameStringArray(b.input.held, c.input.held)) changes.push('held')
      if (!sameOptVec2(b.input.stick, c.input.stick)) changes.push('stick')
      if (changes.length > 0) {
        firstChangedInput = {
          kind: 'input_changed',
          keyframeIndex: i,
          baselineTMs: b.tMs,
          candidateTMs: c.tMs,
          timeOffsetMs,
          baselineRelToAnchorMs: b.relMs,
          candidateRelToAnchorMs: c.relMs,
          changes,
          baseline: { mode: b.mode, inputTop: b.inputTop, held: b.input.held, stick: b.input.stick },
          candidate: { mode: c.mode, inputTop: c.inputTop, held: c.input.held, stick: c.input.stick },
        }
      }
    }

    if (!firstPoseDivergence) {
      const posB = positionMetersOf(b)
      const posC = positionMetersOf(c)
      const posDelta = posB && posC ? round3(vec3Dist(posB, posC)) : 0
      const yawDelta = b.pose && c.pose ? round3(Math.abs(c.pose[3] - b.pose[3])) : 0
      const pitchDelta = b.pose && c.pose ? round3(Math.abs(c.pose[4] - b.pose[4])) : 0
      const speedB = b.foot?.speed ?? null
      const speedC = c.foot?.speed ?? null
      const speedDelta = speedB !== null && speedC !== null ? round3(speedC - speedB) : null
      if (posDelta > 0.01 || yawDelta > 0.001 || pitchDelta > 0.001 || (speedDelta !== null && Math.abs(speedDelta) > 0.01)) {
        firstPoseDivergence = {
          keyframeIndex: i,
          baselineTMs: b.tMs,
          candidateTMs: c.tMs,
          timeOffsetMs,
          positionDeltaM: posDelta,
          yawDeltaRad: yawDelta,
          pitchDeltaRad: pitchDelta,
          speedDelta,
        }
      }
    }
  }

  if (!firstChangedInput && baseKfs.length !== candKfs.length) {
    const bExtra = baseKfs[sharedCount] ? toKeyframeSample(baseKfs[sharedCount]!, sharedCount, baseInspect.timeOrigin.anchorTMs) : null
    const cExtra = candKfs[sharedCount] ? toKeyframeSample(candKfs[sharedCount]!, sharedCount, candInspect.timeOrigin.anchorTMs) : null
    firstChangedInput = {
      kind: 'truncated_stream',
      keyframeIndex: sharedCount,
      baselineTMs: bExtra?.tMs ?? null,
      candidateTMs: cExtra?.tMs ?? null,
      timeOffsetMs: null,
      baselineRelToAnchorMs: bExtra?.relMs ?? null,
      candidateRelToAnchorMs: cExtra?.relMs ?? null,
      changes: ['keyframe_count'],
      baseline: bExtra ? { mode: bExtra.mode, inputTop: bExtra.inputTop, held: bExtra.input.held, stick: bExtra.input.stick } : null,
      candidate: cExtra ? { mode: cExtra.mode, inputTop: cExtra.inputTop, held: cExtra.input.held, stick: cExtra.input.stick } : null,
    }
  }

  const divergenceCandidates: (FirstDivergence & { sortT: number })[] = []
  if (firstChangedInput) {
    const t = firstChangedInput.baselineTMs ?? firstChangedInput.candidateTMs ?? Number.MAX_SAFE_INTEGER
    divergenceCandidates.push({
      kind: firstChangedInput.kind === 'truncated_stream' ? 'truncation' : 'input',
      keyframeIndex: firstChangedInput.keyframeIndex,
      strikeIndex: null,
      baselineTMs: firstChangedInput.baselineTMs,
      candidateTMs: firstChangedInput.candidateTMs,
      offsetMs: firstChangedInput.timeOffsetMs,
      detail: firstChangedInput.kind === 'truncated_stream'
        ? `keyframe stream truncated at index ${firstChangedInput.keyframeIndex} (${baseKfs.length} vs ${candKfs.length})`
        : `input changed at keyframe[${firstChangedInput.keyframeIndex}] (${firstChangedInput.changes.join(', ')})`,
      sortT: t,
    })
  }
  if (shiftedStrikes.length > 0) {
    const s = shiftedStrikes[0]!
    const t = Math.min(s.baselineTMs ?? Number.MAX_SAFE_INTEGER, s.candidateTMs ?? Number.MAX_SAFE_INTEGER)
    divergenceCandidates.push({
      kind: 'strike',
      keyframeIndex: null,
      strikeIndex: s.strikeIndex,
      baselineTMs: s.baselineTMs,
      candidateTMs: s.candidateTMs,
      offsetMs: s.offsetMs,
      detail: s.status === 'shifted'
        ? `strike[${s.strikeIndex}] shifted by ${s.offsetMs! >= 0 ? '+' : ''}${s.offsetMs} ms (${s.baselineTMs} -> ${s.candidateTMs} ms)`
        : `strike[${s.strikeIndex}] ${s.status}`,
      sortT: t,
    })
  }
  if (firstPoseDivergence) {
    divergenceCandidates.push({
      kind: 'pose',
      keyframeIndex: firstPoseDivergence.keyframeIndex,
      strikeIndex: null,
      baselineTMs: firstPoseDivergence.baselineTMs,
      candidateTMs: firstPoseDivergence.candidateTMs,
      offsetMs: firstPoseDivergence.timeOffsetMs,
      detail: `pose diverged at keyframe[${firstPoseDivergence.keyframeIndex}] (${firstPoseDivergence.positionDeltaM} m)`,
      sortT: Math.min(firstPoseDivergence.baselineTMs, firstPoseDivergence.candidateTMs),
    })
  }
  if (firstTimestampShift) {
    divergenceCandidates.push({
      kind: 'timestamp_shift',
      keyframeIndex: firstTimestampShift.keyframeIndex,
      strikeIndex: null,
      baselineTMs: firstTimestampShift.baselineTMs,
      candidateTMs: firstTimestampShift.candidateTMs,
      offsetMs: firstTimestampShift.timeOffsetMs,
      detail: `keyframe[${firstTimestampShift.keyframeIndex}] timestamp shifted by ${firstTimestampShift.timeOffsetMs >= 0 ? '+' : ''}${firstTimestampShift.timeOffsetMs} ms`,
      sortT: Math.min(firstTimestampShift.baselineTMs, firstTimestampShift.candidateTMs),
    })
  }
  divergenceCandidates.sort((a, b) => a.sortT - b.sortT)
  const firstDivergence: FirstDivergence | null = divergenceCandidates.length
    ? {
        kind: divergenceCandidates[0]!.kind,
        keyframeIndex: divergenceCandidates[0]!.keyframeIndex,
        strikeIndex: divergenceCandidates[0]!.strikeIndex,
        baselineTMs: divergenceCandidates[0]!.baselineTMs,
        candidateTMs: divergenceCandidates[0]!.candidateTMs,
        offsetMs: divergenceCandidates[0]!.offsetMs,
        detail: divergenceCandidates[0]!.detail,
      }
    : null

  const incomplete = baseKfs.length === 0 || candKfs.length === 0
  const verdict: CompareResult['verdict'] = incomplete
    ? 'incomplete_data'
    : firstDivergence
      ? 'diverged'
      : 'identical'

  return {
    mode: 'compare',
    observationMode: 'recorded_only',
    compatibleClocks: true,
    verdict,
    clockComparison: {
      baseline: baseInspect.clock,
      candidate: candInspect.clock,
      mismatchReasons: [],
    },
    baseline: summarizeSide(baseInspect),
    candidate: summarizeSide(candInspect),
    strikeComparison: {
      baselineStrikeCount: baseDedup.length,
      candidateStrikeCount: candDedup.length,
      anchorOffsetMs,
      anchorBracketShifted,
      shiftedStrikes,
    },
    inputComparison: {
      comparedKeyframes: sharedCount,
      baselineKeyframeCount: baseKfs.length,
      candidateKeyframeCount: candKfs.length,
      firstChangedInput,
      firstPoseDivergence,
      firstTimestampShift,
    },
    firstDivergence,
    contactTimeMs: null,
    contactTimeNote,
    warnings,
    rerun: buildCompareRerun(options),
  }
}

function formatTextInspect(res: InspectResult): string {
  const lines: string[] = [
    `gameplay-lab inspect (${res.observationMode}) · session=${res.provenance.sessionId ?? 'unknown'} · build=${res.provenance.build ?? 'unknown'} · clock=${res.clock.declaredSource}/${res.clock.detectedDomain}`,
    `  counts: keyframes=${res.counts.keyframes} strikes=${res.counts.dedupedStrikes} (raw edits=${res.counts.rawStrikes.edits}, events=${res.counts.rawStrikes.events}) events=${res.counts.events}`,
    `  cadence: median=${res.cadence.medianGapMs ?? '?'}ms max=${res.cadence.maxGapMs ?? '?'}ms`,
    `  anchor: ${res.timeOrigin.anchorKind} t=${res.timeOrigin.anchorTMs ?? '?'}ms (strike=${res.timeOrigin.anchorStrikeIndex ?? '-'}, edit=${res.timeOrigin.anchorEditIndex ?? '-'}, event=${res.timeOrigin.anchorEventIndex ?? '-'})`,
    `  bracket: before=${res.bracket.before ? `[${res.bracket.before.keyframeIndex}]@${res.bracket.before.tMs}ms` : 'missing'} after=${res.bracket.after ? `[${res.bracket.after.keyframeIndex}]@${res.bracket.after.tMs}ms` : 'missing'} gap=${res.bracket.unobservedGapMs ?? '?'}ms role=${res.bracket.caseRole} contactTimeMs=null`,
    `  missing: ${res.missingFields.join(', ')}`,
    `  rerun: ${res.rerun.command}`,
  ]
  return lines.join('\n')
}

function formatTextCompare(res: CompareResult): string {
  const lines: string[] = [
    `gameplay-lab compare (${res.observationMode}) · verdict=${res.verdict} · compatibleClocks=${res.compatibleClocks}`,
  ]
  if (!res.compatibleClocks) {
    lines.push(`  clock mismatch: ${res.clockComparison.mismatchReasons.join('; ')}`)
  } else {
    lines.push(`  strikes: base=${res.strikeComparison?.baselineStrikeCount} cand=${res.strikeComparison?.candidateStrikeCount} anchorOffset=${res.strikeComparison?.anchorOffsetMs ?? '?'}ms shifted=${res.strikeComparison?.shiftedStrikes.length ?? 0}`)
    lines.push(`  firstChangedInput: ${res.inputComparison?.firstChangedInput ? `kf[${res.inputComparison.firstChangedInput.keyframeIndex}] ${res.inputComparison.firstChangedInput.changes.join(',')} offset=${res.inputComparison.firstChangedInput.timeOffsetMs ?? '?'}ms` : 'none'}`)
    lines.push(`  firstDivergence: ${res.firstDivergence ? res.firstDivergence.detail : 'none'}`)
  }
  lines.push(`  rerun: ${res.rerun.command}`)
  return lines.join('\n')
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
  --clock <source>           Clock source label for single trace (default: recorder_t_ms)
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
