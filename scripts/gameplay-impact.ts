// Offline single-hit timing explainer (#2963): joins real Perf Lab and recorder
// captures only when clock origins and hit identity are proven, never by ordinal.
import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { WORLD } from '../engine/page/sound/kinds.ts'
import { buildImpactRows } from '../engine/perf/damage-latency.mjs'
import { normalizeAudioTrack } from '../engine/perf/audio-track.mjs'
import { dedupRecordedEdits, inspectTrace, loadReportFile, type RecorderReport } from './gameplay-lab.ts'

export type Vec3 = readonly [number, number, number]
export type JoinStatus = 'not_provided' | 'time_only' | 'no_anchor' | 'matched' | 'refused_unaligned_clock' | 'refused_unrelated_impact' | 'refused_ambiguous'
export interface DamageImpactRaw {
  intent?: number; impactMs?: number; workerPostMs?: number; workerStartMs?: number; workerDoneMs?: number
  replyMs?: number; appliedMs?: number; predictedSubmitMs?: number; predictedPresentedMs?: number
  confirmedSubmitMs?: number; confirmedPresentedMs?: number; work?: Record<string, number>
  rooms?: number; patchLen?: number; at?: Vec3
}
export interface DamageRawRun { errors?: readonly unknown[]; impacts?: readonly DamageImpactRaw[]; presentationSource?: string }
export interface AudioEventRaw { id?: string | number; kind: string; scheduledMs: number; travelMs: number; pos: Vec3 }
export type AudioTrackInput = readonly AudioEventRaw[] | { version: number; meta?: Record<string, unknown>; events: readonly AudioEventRaw[] }
export interface TimelineTraceInput { metadata?: { originUs?: number; notes?: readonly string[] }; traceEvents?: readonly Record<string, unknown>[] }
type Source = 'damage' | 'audio' | 'recorder'
export interface ClockBridge {
  audioOriginPerfMs?: number
  recorderOriginPerfMs?: number
  /** performance.timeOrigin recorded alongside each input, when available. */
  timeOrigins?: Partial<Record<Source, number>>
}
export interface JoinReport { status: JoinStatus; reason?: string; evidence?: Record<string, unknown> }
export interface ImpactFinding {
  kind: 'inconsistent_timestamps' | 'clock_or_identity_suspect' | 'early_change' | 'delayed_cue' | 'delayed_presentation' | 'unconfirmed_impact'
  field: string; offsetMs: number | null; detail: string; source: Record<string, unknown>
}
export interface ExplainImpactOptions {
  damage?: DamageRawRun; audio?: AudioTrackInput; recorder?: RecorderReport; timeline?: TimelineTraceInput
  intent?: number; impactIndex?: number; strike?: number | 'last'; audioEventId?: string | number
  audioKinds?: readonly string[]; impactAt?: Vec3; clockBridge?: ClockBridge; refreshHz?: number
  maxJoinDeltaMs?: number; maxSpatialDeltaCells?: number; maxAudioAssociationMs?: number
  maxEarlyAudioMs?: number; maxAudioLagMs?: number; maxConfirmedMs?: number
}

const STAGE_KEYS = [
  'impactToFirstPresentedMs', 'impactToConfirmedPresentedMs', 'impactToWorkerPostMs', 'workerQueueWaitMs',
  'workerTurnMs', 'returnToPageMs', 'pageApplyMs', 'applyToSubmitMs', 'submitToPresentMs',
] as const
const readImpactRows = buildImpactRows as (raw: { impacts?: readonly DamageImpactRaw[] }) => Record<string, unknown>[]
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const r3 = (n: number): number => Math.round(n * 1000) / 1000
const num = (v: unknown): number | null => fin(v) ? r3(v) : null
const vec3 = (v: unknown): Vec3 | null => Array.isArray(v) && v.length === 3 && v.every(fin) ? [v[0], v[1], v[2]] : null
const dist3 = (a: Vec3, b: Vec3): number => r3(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]))
const signed = (a: number | null, t: unknown): number | null => fin(a) && fin(t) ? r3(t - a) : null
const toFrames = (ms: number | null, hz: number): number | null => ms === null ? null : r3((ms * hz) / 1000)
const isHeadPos = (p: Vec3): boolean => p[0] === 0 && p[1] === 0 && p[2] === 0

function readAudioEvents(input: AudioTrackInput): AudioEventRaw[] {
  if (Array.isArray(input)) return normalizeAudioTrack(input, undefined).events as AudioEventRaw[]
  const obj = input as { version?: unknown; meta?: Record<string, unknown>; events?: readonly AudioEventRaw[] }
  if (obj && obj.version === 1 && Array.isArray(obj.events)) return normalizeAudioTrack(obj.events, obj.meta).events as AudioEventRaw[]
  throw new Error('expected a version 1 audio track or audio event array')
}

function selectDamageImpact(damage: DamageRawRun, opts: ExplainImpactOptions): { idx: number; raw: DamageImpactRaw } {
  const list = damage.impacts
  if (!Array.isArray(list) || !list.length) throw new Error('expected a raw damage capture with impacts')
  if (opts.intent !== undefined && opts.impactIndex !== undefined) throw new Error('select by intent or impactIndex, not both')
  if (list.length > 1 && opts.intent === undefined && opts.impactIndex === undefined) throw new Error('select one impact by intent or impactIndex')
  const seen = new Set<number>()
  for (const row of list) {
    if (!row || typeof row !== 'object') throw new Error('invalid damage row')
    if (row.intent == null) continue
    if (!Number.isSafeInteger(row.intent)) throw new Error('invalid damage intent')
    if (seen.has(row.intent)) throw new Error('duplicate damage intent')
    seen.add(row.intent)
  }
  const idx = opts.intent !== undefined ? list.findIndex(row => row?.intent === opts.intent) : (opts.impactIndex ?? 0)
  if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
    throw new Error(opts.intent !== undefined ? `no damage impact with intent ${opts.intent}` : `invalid damage impactIndex ${idx}`)
  }
  return { idx, raw: list[idx]! }
}

function recorderSummary(trace: ReturnType<typeof inspectTrace>, idx: number | null, strikePerfMs: number | null, strikeOffsetMs: number | null) {
  const s = trace.anchor
  return {
    strikeIndex: idx, strikeTMs: s?.tMs ?? null, strikePerfMs, strikeOffsetMs, at: s?.at ?? null, radius: s?.radius ?? null,
    sources: s?.sources ?? null, unobservedGapMs: trace.bracket.unobservedGapMs,
    beforeKeyframeIndex: trace.bracket.before?.keyframeIndex ?? null, afterKeyframeIndex: trace.bracket.after?.keyframeIndex ?? null,
    caseRole: trace.bracket.caseRole,
  }
}

// Names follow the page-side audio-track probe. A blast may produce both at the same point.
const blastKinds = [WORLD.crack, WORLD.boom].map(p => [p.how, p.shape ?? 'custom', p.pitch].join('/'))
const confirmedPath = ['impactMs', 'workerPostMs', 'workerStartMs', 'workerDoneMs', 'replyMs', 'appliedMs',
  'confirmedSubmitMs', 'confirmedPresentedMs'] as const
const predictedPath = ['impactMs', 'predictedSubmitMs', 'predictedPresentedMs'] as const

function checkStages(row: DamageImpactRaw, missing: Set<string>, findings: ImpactFinding[], source: Record<string, unknown>) {
  const earlyChanges = new Set(['predictedSubmitMs', 'predictedPresentedMs', 'appliedMs', 'confirmedSubmitMs', 'confirmedPresentedMs'])
  for (const key of confirmedPath) if (!fin(row[key])) missing.add('damage.impacts[].' + key)
  for (const path of [confirmedPath, predictedPath]) {
    let previous: { key: string; time: number; worker: boolean } | undefined
    for (const key of path) {
      const time = row[key]
      if (time == null) continue
      if (!fin(time) || time < 0) throw new Error('invalid damage timestamp ' + key)
      const worker = key === 'workerStartMs' || key === 'workerDoneMs'
      // Same cross-thread rounding allowance as damage-latency.
      const offsetMs = signed(num(row.impactMs), time)
      if (earlyChanges.has(key) && offsetMs !== null && offsetMs < 0) {
        findings.push({ kind: 'early_change', field: 'damage.' + key, offsetMs, detail: key + ' precedes impactMs', source })
      } else if (previous && time < previous.time - (previous.worker === worker ? 0 : 0.201)) {
        findings.push({ kind: 'inconsistent_timestamps', field: 'damage.' + key, offsetMs,
          detail: key + ' precedes ' + previous.key, source })
      }
      previous = { key, time, worker }
    }
  }
}

/** Explains one hit across damage-latency, recorder, audio-track, and timeline captures. */
export function explainImpact(opts: ExplainImpactOptions) {
  if (!opts.damage && !opts.recorder) throw new Error('supply at least damage or recorder evidence')
  const maxJoinDeltaMs = opts.maxJoinDeltaMs ?? 50, maxSpatialDeltaCells = opts.maxSpatialDeltaCells ?? 1
  const maxAudioAssociationMs = opts.maxAudioAssociationMs ?? 250, maxEarlyAudioMs = opts.maxEarlyAudioMs ?? 25
  const maxAudioLagMs = opts.maxAudioLagMs ?? 25, maxConfirmedMs = opts.maxConfirmedMs ?? 100
  if (![maxJoinDeltaMs, maxSpatialDeltaCells, maxAudioAssociationMs, maxEarlyAudioMs, maxAudioLagMs, maxConfirmedMs].every(n => fin(n) && n >= 0)) {
    throw new Error('expected finite non-negative limits')
  }
  if (opts.impactAt !== undefined && !vec3(opts.impactAt)) throw new Error('invalid impact position')
  if (!opts.damage && (opts.intent !== undefined || opts.impactIndex !== undefined)) throw new Error('select a damage file with the impact')
  if (!opts.recorder && opts.strike !== undefined) throw new Error('select a recorder file with the strike')
  const origins = opts.clockBridge?.timeOrigins
  const sources: Source[] = []
  if (opts.damage) sources.push('damage')
  if (opts.recorder) sources.push('recorder')
  if (opts.audio) sources.push('audio')
  const knownOrigins = sources.map(s => origins?.[s]).filter(fin)
  const clockEvidence = sources.length < 2 ? 'single_source'
    : new Set(knownOrigins).size > 1 ? 'different_pages'
    : knownOrigins.length === sources.length ? 'same_time_origin' : 'caller_asserted'
  const differentPage = (key: Source) => {
    const primary = origins?.[opts.damage ? 'damage' : 'recorder']
    return clockEvidence === 'different_pages' && (!fin(primary) || (fin(origins?.[key]) && primary !== origins?.[key]))
  }
  const captureErrorCount = opts.damage?.errors?.length ?? 0
  const missing = new Set<string>(['contact_events', 'display_scanout_and_visible_opening'])
  const findings: ImpactFinding[] = []
  const joins: Record<'damage' | 'recorder' | 'audio' | 'timeline', JoinReport> = {
    damage: { status: 'not_provided' }, recorder: { status: 'not_provided' },
    audio: { status: 'not_provided' }, timeline: { status: 'not_provided' },
  }

  let anchorPerfMs: number | null = null, anchorRecorderTMs: number | null = null
  let hitAt: Vec3 | null = vec3(opts.impactAt), impactIdx: number | null = null, intent: number | null = null
  let rawHit: DamageImpactRaw | null = null, builtRow: Record<string, unknown> | null = null

  if (opts.damage) {
    const selected = selectDamageImpact(opts.damage, opts)
    impactIdx = selected.idx; rawHit = selected.raw; intent = fin(rawHit.intent) ? rawHit.intent : null
    builtRow = readImpactRows({ impacts: [rawHit] })[0] ?? null
    anchorPerfMs = num(rawHit.impactMs)
    if (anchorPerfMs === null) missing.add('damage.impacts[].impactMs')
    if (hitAt && rawHit.at && (!vec3(rawHit.at) || dist3(hitAt, rawHit.at) > maxSpatialDeltaCells)) throw new Error('impactAt conflicts with damage position')
    hitAt ??= vec3(rawHit.at)
    if (!hitAt) missing.add('damage.impacts[].at')
    joins.damage = { status: anchorPerfMs === null ? 'no_anchor' : 'matched', evidence: { impactIndex: impactIdx, intent, impactMs: anchorPerfMs } }
    checkStages(rawHit, missing, findings, { impactIndex: impactIdx, intent })
    const confOff = signed(anchorPerfMs, rawHit.confirmedPresentedMs)
    if (anchorPerfMs !== null && (rawHit.appliedMs == null || rawHit.confirmedPresentedMs == null)) findings.push({
      kind: 'unconfirmed_impact', field: rawHit.appliedMs == null ? 'damage.appliedMs' : 'damage.confirmedPresentedMs',
      offsetMs: confOff, detail: 'impact lacks confirmed apply or post-submit presentation estimate', source: { impactIndex: impactIdx, intent },
    })
    else if (confOff !== null && confOff > maxConfirmedMs) findings.push({
      kind: 'delayed_presentation', field: 'damage.confirmedPresentedMs', offsetMs: confOff,
      detail: `confirmed post-submit rAF estimate is ${confOff} ms (limit ${maxConfirmedMs} ms)`, source: { impactIndex: impactIdx, intent },
    })
  } else missing.add('damage-latency.raw')

  const rivals = (t: number, at: Vec3 | null, early: number, late: number) => (opts.damage?.impacts ?? []).some((row, idx) => {
    if (idx === impactIdx || !fin(row.impactMs) || t < row.impactMs - early || t > row.impactMs + late) return false
    const other = vec3(row.at)
    return !at || !other || dist3(at, other) <= maxSpatialDeltaCells
  })
  const strikes = opts.recorder ? dedupRecordedEdits(opts.recorder.edits, opts.recorder.events).deduped.filter(e => e.op === 'strike') : []
  const recOrigin = opts.clockBridge?.recorderOriginPerfMs
  let recorderInfo: ReturnType<typeof recorderSummary> | null = null
  if (opts.recorder) {
    const inspected = inspectTrace(opts.recorder, { strike: opts.strike })
    if (differentPage('recorder')) joins.recorder = { status: 'refused_unaligned_clock', reason: 'different page time origins' }
    else if (!inspected.anchor) joins.recorder = { status: 'no_anchor', reason: 'no selected recorder strike' }
    else if (!opts.damage) {
      if (!inspected.clock.valid) joins.recorder = { status: 'refused_unaligned_clock', reason: inspected.clock.issues.join('; ') || `invalid recorder clock ${inspected.clock.detectedDomain}`, evidence: { recorderClock: inspected.clock.detectedDomain, issues: inspected.clock.issues } }
      else {
        const s = inspected.anchor
        anchorRecorderTMs = s.tMs
        anchorPerfMs = inspected.clock.compatibleWithRecorderMs && fin(recOrigin) ? r3(recOrigin + s.tMs) : null
        if (hitAt && s.at && dist3(hitAt, s.at) > maxSpatialDeltaCells) throw new Error('impactAt conflicts with recorder strike')
        hitAt ??= s.at
        joins.recorder = { status: 'matched', evidence: { clock: inspected.clock.detectedDomain, strikeIndex: inspected.timeOrigin.anchorStrikeIndex, sources: s?.sources ?? null } }
        recorderInfo = recorderSummary(inspected, inspected.timeOrigin.anchorStrikeIndex, anchorPerfMs, anchorPerfMs !== null ? 0 : null)
        if (inspected.clock.compatibleWithRecorderMs && !fin(recOrigin)) missing.add('clockBridge.recorderOriginPerfMs')
      }
    } else if (!inspected.clock.compatibleWithRecorderMs || !fin(recOrigin)) {
      joins.recorder = { status: 'refused_unaligned_clock', evidence: { recorderClock: inspected.clock.detectedDomain, issues: inspected.clock.issues }, reason: !inspected.clock.compatibleWithRecorderMs ? `recorder clock ${inspected.clock.detectedDomain} is incompatible with page_performance_ms` : 'missing clockBridge.recorderOriginPerfMs to map recorder_t_ms onto page_performance_ms' }
      if (!fin(recOrigin)) missing.add('clockBridge.recorderOriginPerfMs')
    } else if (anchorPerfMs === null) {
      joins.recorder = { status: 'refused_unrelated_impact', reason: 'damage impact has no valid impactMs' }
    } else {
      const selected = strikes.map((s, idx) => ({ idx, s })).filter(({ idx }) => opts.strike === undefined || idx === inspected.timeOrigin.anchorStrikeIndex)
      const hits = selected.filter(({ s }) => Math.abs(recOrigin + s.tMs - anchorPerfMs!) <= maxJoinDeltaMs && (!hitAt || !s.at || dist3(hitAt, s.at) <= maxSpatialDeltaCells))
      if (hits.length !== 1) joins.recorder = {
        status: hits.length === 0 ? 'refused_unrelated_impact' : 'refused_ambiguous',
        reason: hits.length === 0 ? `no recorder strike within ±${maxJoinDeltaMs} ms and ${maxSpatialDeltaCells} cells of impactMs=${anchorPerfMs}` : `${hits.length} recorder strikes fell inside the match window`,
        evidence: hits.length === 0 ? { candidateCount: strikes.length } : { strikeIndices: hits.map(h => h.idx) },
      }
      else if (rivals(recOrigin + hits[0]!.s.tMs, hits[0]!.s.at, maxJoinDeltaMs, maxJoinDeltaMs)) {
        joins.recorder = { status: 'refused_ambiguous', reason: 'another damage request could explain this strike' }
      } else if (!hitAt || !hits[0]!.s.at) {
        joins.recorder = { status: 'time_only', evidence: { strikeIndex: hits[0]!.idx, offsetMs: signed(anchorPerfMs, recOrigin + hits[0]!.s.tMs) } }
      } else {
        const { idx, s } = hits[0]!, trace = opts.strike !== undefined ? inspected : inspectTrace(opts.recorder, { strike: idx })
        const strikePerfMs = r3(recOrigin + s.tMs), strikeOffsetMs = r3(strikePerfMs - anchorPerfMs)
        anchorRecorderTMs = s.tMs
        joins.recorder = { status: 'matched', evidence: { basis: 'time_and_position', strikeIndex: idx, strikeTMs: s.tMs, strikePerfMs, strikeOffsetMs, sources: s.sources } }
        recorderInfo = recorderSummary(trace, idx, strikePerfMs, strikeOffsetMs)
        if (strikeOffsetMs < -5) findings.push({ kind: 'clock_or_identity_suspect', field: 'recorder.edits.t', offsetMs: strikeOffsetMs, detail: `recorder edit[${s.sources.editIndex ?? '?'}] precedes damage impactMs by ${Math.abs(strikeOffsetMs)} ms`, source: { strikeIndex: idx, ...s.sources } })
      }
    }
  }

  let audioSched = {
    id: null as string | number | null, kind: null as string | null, eventIndex: null as number | null, pos: null as Vec3 | null,
    emissionScheduledMs: null as number | null, travelMs: null as number | null, nodeStartScheduledMs: null as number | null,
    emissionOffsetMs: null as number | null, nodeStartOffsetMs: null as number | null, spatialDeltaCells: null as number | null,
  }
  type Cue = { id: string | number | null; kind: string; eventIndex: number; pos: Vec3; emissionScheduledMs: number; travelMs: number
    nodeStartScheduledMs: number; emissionOffsetMs: number; nodeStartOffsetMs: number; spatialDeltaCells: number | null }
  let members: Cue[] = []
  if (opts.audio) {
    const events = readAudioEvents(opts.audio), audioOrigin = opts.clockBridge?.audioOriginPerfMs
    missing.add('audio.outputLatencyMs'); missing.add('audio.events[].intent')
    if (differentPage('audio')) joins.audio = { status: 'refused_unaligned_clock', reason: 'different page time origins' }
    else if (!fin(audioOrigin) || anchorPerfMs === null) {
      joins.audio = { status: 'refused_unaligned_clock', evidence: { audioEventCount: events.length }, reason: 'audio-track scheduledMs uses audio_context_rel_ms; supply clockBridge.audioOriginPerfMs and page-aligned anchor' }
      if (!fin(audioOrigin)) missing.add('clockBridge.audioOriginPerfMs')
    } else {
      const kinds = new Set(opts.audioKinds ?? blastKinds)
      const cues: Cue[] = []
      for (const [eventIndex, ev] of events.entries()) {
        if (opts.audioEventId !== undefined && ev.id !== opts.audioEventId) continue
        if ((opts.audioKinds || opts.audioEventId === undefined) && !kinds.has(ev.kind)) continue
        if (isHeadPos(ev.pos) && opts.audioEventId === undefined) continue
        const emissionScheduledMs = r3(audioOrigin + ev.scheduledMs), nodeStartScheduledMs = r3(emissionScheduledMs + ev.travelMs)
        const spatialDeltaCells = hitAt && !isHeadPos(ev.pos) ? dist3(hitAt, ev.pos) : null
        if (spatialDeltaCells !== null && spatialDeltaCells > maxSpatialDeltaCells) continue
        cues.push({ id: ev.id ?? null, kind: ev.kind, eventIndex, pos: ev.pos, emissionScheduledMs, travelMs: r3(ev.travelMs),
          nodeStartScheduledMs, emissionOffsetMs: r3(emissionScheduledMs - anchorPerfMs),
          nodeStartOffsetMs: r3(nodeStartScheduledMs - anchorPerfMs), spatialDeltaCells })
      }
      const candidates = cues.filter(c => c.emissionOffsetMs >= -maxEarlyAudioMs && c.emissionOffsetMs <= maxAudioAssociationMs)
        .sort((a, b) => a.emissionScheduledMs - b.emissionScheduledMs)
      const [first, second] = candidates
      // world.blast plays a crack and a boom in the same call. Never pool an arbitrary crowd of nearby sounds.
      const pair = candidates.length === 2 && blastKinds.every(k => candidates.some(c => c.kind === k)) &&
        dist3(first!.pos, second!.pos) === 0 && second!.emissionScheduledMs - first!.emissionScheduledMs <= 3
      const competing = candidates.some(c => rivals(c.emissionScheduledMs, c.pos, maxEarlyAudioMs, maxAudioAssociationMs) ||
        (joins.recorder.status === 'matched' && fin(recOrigin) && strikes.some((s, idx) => {
          if (idx === recorderInfo?.strikeIndex || (s.at && dist3(s.at, c.pos) > maxSpatialDeltaCells)) return false
          const offset = c.emissionScheduledMs - (recOrigin + s.tMs)
          return offset >= -maxEarlyAudioMs && offset <= maxAudioAssociationMs
        })))
      if (!first) {
        const nearest = cues.sort((a, b) => Math.abs(a.emissionOffsetMs) - Math.abs(b.emissionOffsetMs))[0]
        joins.audio = { status: 'refused_unrelated_impact', reason: 'no selected cue inside the time and position limits',
          evidence: { audioEventCount: events.length, nearestOffsetMs: nearest?.emissionOffsetMs ?? null, eventIndex: nearest?.eventIndex ?? null } }
      } else if (competing || (second && !pair)) {
        joins.audio = { status: 'refused_ambiguous', reason: competing ? 'another impact could explain the cue' : 'multiple candidate cues',
          evidence: { eventIndices: candidates.map(c => c.eventIndex), offsetsMs: candidates.map(c => c.emissionOffsetMs) } }
      } else if (first.spatialDeltaCells === null) {
        joins.audio = { status: 'time_only', evidence: { eventIndex: first.eventIndex, offsetMs: first.emissionOffsetMs } }
      } else {
        members = candidates
        audioSched = first
        joins.audio = { status: 'matched', evidence: { basis: 'time_position_and_cue', eventIndices: members.map(c => c.eventIndex), spatialDeltaCells: first.spatialDeltaCells } }
        for (const { emissionOffsetMs, eventIndex, travelMs } of members) {
          if (emissionOffsetMs >= -5 && emissionOffsetMs <= maxAudioLagMs) continue
          findings.push({ kind: emissionOffsetMs < 0 ? 'clock_or_identity_suspect' : 'delayed_cue', field: 'audio.events.scheduledMs',
            offsetMs: emissionOffsetMs, detail: 'emission scheduling offset in ms, excluding travel', source: { eventIndex, travelMs } })
        }
      }
    }
  } else missing.add('audio-track')

  let timelineInfo: { impactIndex: number | null; originUs: number | null; frame: { frame: number; startMs: number; endMs: number; late: boolean; onset: boolean } | null; chromeApproximate: boolean } | null = null
  if (opts.timeline) {
    const originUs = opts.timeline.metadata?.originUs, events = opts.timeline.traceEvents ?? []
    const chromeApproximate = (opts.timeline.metadata?.notes ?? []).some(n => n.includes('earliest timestamp'))
    if (impactIdx === null) joins.timeline = { status: 'no_anchor', reason: 'timeline requires the original damage row' }
    else if (!fin(originUs) || anchorPerfMs === null) {
      joins.timeline = { status: 'refused_unaligned_clock', reason: 'timeline trace lacks finite metadata.originUs or page-clock anchor' }
      if (!fin(originUs)) missing.add('timeline.metadata.originUs')
    } else {
      const matched = events.filter(e => e.cat === 'impact' && e.name === 'impact' && e.ph === 'i' &&
        (e.args as { impact?: number } | undefined)?.impact === impactIdx && fin(e.ts) && Math.abs((originUs + e.ts) / 1000 - anchorPerfMs!) <= 0.5)
      if (matched.length !== 1) joins.timeline = { status: matched.length === 0 ? 'refused_unrelated_impact' : 'refused_ambiguous', reason: matched.length === 0 ? `no timeline impact marker at ${anchorPerfMs} ms` : `${matched.length} timeline impact markers matched` }
      else {
        const args = matched[0]!.args as Record<string, unknown> | undefined
        const frameEv = events.find(e => e.cat === 'frame' && e.ph === 'X' && fin(e.ts) && fin(e.dur) && (originUs + e.ts) / 1000 <= anchorPerfMs! && (originUs + e.ts + e.dur) / 1000 > anchorPerfMs!)
        const fArgs = frameEv?.args as Record<string, unknown> | undefined
        const frame = frameEv && fin(frameEv.ts) && fin(frameEv.dur) && fin(fArgs?.frame)
          ? { frame: fArgs.frame, startMs: r3((originUs + frameEv.ts) / 1000), endMs: r3((originUs + frameEv.ts + frameEv.dur) / 1000), late: fArgs.late === true, onset: fArgs.onset === true } : null
        timelineInfo = { impactIndex: fin(args?.impact) ? args.impact : null, originUs, frame, chromeApproximate }
        joins.timeline = { status: 'matched', evidence: { timelineImpactIndex: timelineInfo.impactIndex, frame: frame?.frame ?? null, chromeApproximate } }
      }
    }
  }

  const predSubOff = signed(anchorPerfMs, rawHit?.predictedSubmitMs), predPresOff = signed(anchorPerfMs, rawHit?.predictedPresentedMs)
  const confSubOff = signed(anchorPerfMs, rawHit?.confirmedSubmitMs), confPresOff = signed(anchorPerfMs, rawHit?.confirmedPresentedMs)
  const refused = Object.values(joins).some(j => j.status.startsWith('refused_'))
  const independent = joins.audio.status === 'matched' || joins.recorder.status === 'matched'
  const partial = Object.values(joins).some(j => j.status === 'time_only' || j.status === 'no_anchor') ||
    captureErrorCount > 0 || [...missing].some(k => k.startsWith('damage.impacts[].') && k !== 'damage.impacts[].at')
  const firstMismatch = [...findings].sort((a, b) => (a.offsetMs ?? Infinity) - (b.offsetMs ?? Infinity))[0] ?? null
  const supportedMismatch = findings.some(f => f.field.startsWith('damage.') || clockEvidence === 'same_time_origin')
  const verdict = supportedMismatch ? 'mismatch' : refused ? 'refused'
    : !partial && independent && clockEvidence === 'same_time_origin' && joins.damage.status === 'matched' ? 'matched_control' : 'partial'
  const hz = fin(opts.refreshHz) && opts.refreshHz > 0 ? opts.refreshHz : null

  return {
    verdict, clockEvidence, captureErrorCount, clockDomain: opts.damage ? 'page_performance_ms' : (opts.recorder?.scenario === 'breach-approach' ? 'simulation-ms' : 'recorder_t_ms'),
    anchor: { kind: opts.damage ? 'damage_impact' : 'recorder_strike', perfMs: anchorPerfMs, recorderTMs: anchorRecorderTMs, intent, impactIndex: impactIdx, at: hitAt, sourceField: opts.damage ? 'damage.impacts[].impactMs' : 'recorder.edits[].t' },
    contact: { contactMs: null, status: 'unobserved_not_emitted_by_producers' as const },
    simulation: {
      impactRequestMs: num(rawHit?.impactMs), workerPostMs: num(rawHit?.workerPostMs), workerStartMs: num(rawHit?.workerStartMs),
      workerDoneMs: num(rawHit?.workerDoneMs), replyMs: num(rawHit?.replyMs), appliedMs: num(rawHit?.appliedMs),
      offsetsMs: { workerPost: signed(anchorPerfMs, rawHit?.workerPostMs), workerStart: signed(anchorPerfMs, rawHit?.workerStartMs), workerDone: signed(anchorPerfMs, rawHit?.workerDoneMs), reply: signed(anchorPerfMs, rawHit?.replyMs), applied: signed(anchorPerfMs, rawHit?.appliedMs) },
      stages: builtRow ? Object.fromEntries(STAGE_KEYS.map(k => [k, num(builtRow![k])])) as Record<(typeof STAGE_KEYS)[number], number | null> : null,
      work: (builtRow?.work as Record<string, number> | undefined) ?? null, rooms: (builtRow?.rooms as number | undefined) ?? null, patchLen: (builtRow?.patchLen as number | undefined) ?? null,
    },
    visual: {
      drawSubmission: { predictedSubmitMs: num(rawHit?.predictedSubmitMs), confirmedSubmitMs: num(rawHit?.confirmedSubmitMs), predictedOffsetMs: predSubOff, confirmedOffsetMs: confSubOff },
      presentationEstimate: { source: opts.damage?.presentationSource === 'post-submit-rAF' ? 'post-submit-rAF' : null, predictedPresentedMs: num(rawHit?.predictedPresentedMs), confirmedPresentedMs: num(rawHit?.confirmedPresentedMs), predictedOffsetMs: predPresOff, confirmedOffsetMs: confPresOff },
      visibility: { visibleOpeningMs: null, scanoutMs: null, status: 'unobserved_draw_submit_and_raf_only' as const },
    },
    audio: { scheduling: audioSched, members, heard: { heardMs: null, status: 'unobserved_audio_scheduling_only' as const } },
    recorder: recorderInfo, timeline: timelineInfo,
    frames: hz ? { refreshHz: hz, predictedSubmit: toFrames(predSubOff, hz), predictedPresentedEstimate: toFrames(predPresOff, hz), confirmedSubmit: toFrames(confSubOff, hz), confirmedPresentedEstimate: toFrames(confPresOff, hz), audioEmissionScheduled: toFrames(audioSched.emissionOffsetMs, hz), audioNodeStartScheduled: toFrames(audioSched.nodeStartOffsetMs, hz) } : null,
    joins, findings, firstMismatch, missingObservations: [...missing],
  }
}

const usage = `node scripts/gameplay-impact.ts --damage raw.json --intent N | --recorder session.json [--strike N]
  [--impact-index N instead of --intent N] [--at x,y,z] [--audio track.json] [--timeline timeline.json]
  [--bridge clocks.json] [--audio-kind KIND ...] [--audio-event-id ID] [--hz HZ] [--text]
Use local test captures from one page. See scripts/gameplay-lab.md for clock and location evidence.`

function readInput<T>(path: string | undefined, reader: (path: string) => unknown = p => JSON.parse(readFileSync(p, 'utf8'))): T | undefined {
  if (path === undefined) return undefined
  if (path.endsWith('.trace.json')) throw new Error('Use engine/replay.ts for private traces')
  try {
    return reader(path) as T
  } catch {
    throw new Error('Could not read a local JSON input')
  }
}

function asIndex(raw: string | undefined) {
  if (raw === undefined) return undefined
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error('Expected a non-negative integer selector')
  return Number(raw)
}

function describe(result: ReturnType<typeof explainImpact>) {
  const { anchor, joins, recorder, firstMismatch, simulation, audio, visual } = result
  const ms = (t: number | null) => t == null ? 'unknown' : t + ' ms'
  return [
    [result.verdict, anchor.kind, result.clockEvidence, 'page ' + ms(anchor.perfMs), 'recorder ' + ms(anchor.recorderTMs)].join(' · '),
    ...Object.entries(joins).filter(([, j]) => j.status !== 'not_provided').map(([source, j]) =>
      [source, j.status, j.reason, j.evidence && JSON.stringify(j.evidence)].filter(Boolean).join(' ')),
    ...(recorder ? ['keyframe gap ' + ms(recorder.unobservedGapMs)] : []),
    'Offsets from request · apply ' + ms(simulation.offsetsMs.applied) + ' · confirmed submit ' + ms(visual.drawSubmission.confirmedOffsetMs) +
      ' · post-submit estimate ' + ms(visual.presentationEstimate.confirmedOffsetMs),
    ...audio.members.map(m => 'cue #' + m.eventIndex + ' · scheduled ' + ms(m.emissionOffsetMs) + ' · travel ' + ms(m.travelMs)),
    'Physical contact, visible opening, scanout and heard sound remain unobserved.',
    ...(firstMismatch ? [firstMismatch.kind + ' ' + firstMismatch.field + ' ' + ms(firstMismatch.offsetMs)] : []),
  ].join('\n')
}

export function runImpactCli(args: string[]) {
  const str = { type: 'string' } as const
  const { values: v } = parseArgs({ args, options: {
    damage: str, recorder: str, audio: str, timeline: str, bridge: str, intent: str, 'impact-index': str, strike: str, at: str,
    'audio-kind': { ...str, multiple: true }, 'audio-event-id': str, hz: str, text: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (v.help) return usage
  const at = v.at?.split(',').map(n => n.trim() ? Number(n) : NaN)
  const refreshHz = v.hz === undefined ? undefined : Number(v.hz)
  if (v.at !== undefined && !vec3(at)) throw new Error('Expected --at x,y,z in cells')
  if (refreshHz !== undefined && (!fin(refreshHz) || refreshHz <= 0)) throw new Error('Expected a positive refresh rate')
  const id = v['audio-event-id']
  const result = explainImpact({
    damage: readInput<DamageRawRun>(v.damage), recorder: readInput<RecorderReport>(v.recorder, loadReportFile),
    audio: readInput<AudioTrackInput>(v.audio), timeline: readInput<TimelineTraceInput>(v.timeline), clockBridge: readInput<ClockBridge>(v.bridge),
    intent: asIndex(v.intent), impactIndex: asIndex(v['impact-index']), strike: asIndex(v.strike), impactAt: vec3(at) ?? undefined,
    audioKinds: v['audio-kind'], audioEventId: id && /^\d+$/.test(id) ? asIndex(id) : id, refreshHz,
  })
  return v.text ? describe(result) : JSON.stringify(result, null, 2)
}

if (import.meta.main) {
  try {
    console.log(runImpactCli(process.argv.slice(2)))
  } catch (err) {
    // Parse failures and third-party validators may quote raw input.
    const message = err instanceof Error && /^(select |duplicate damage intent|Use engine|Expected |Could not read|expected a raw damage|supply at least)/.test(err.message)
      ? err.message : 'Invalid selection or capture'
    console.error(message + '\n' + usage)
    process.exitCode = 1
  }
}
