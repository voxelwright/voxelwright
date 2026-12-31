// Offline single-hit timing explainer (#2963): joins real Perf Lab and recorder
// captures only when clock origins and hit identity are proven, never by ordinal.
import { buildImpactRows } from '../engine/perf/damage-latency.mjs'
import { normalizeAudioTrack } from '../engine/perf/audio-track.mjs'
import { dedupRecordedEdits, inspectTrace, type RecorderReport } from './gameplay-lab.ts'

export type Vec3 = readonly [number, number, number]
export type JoinStatus = 'not_provided' | 'matched' | 'refused_unaligned_clock' | 'refused_unrelated_impact' | 'refused_ambiguous'
export interface DamageImpactRaw {
  intent?: number; impactMs?: number; workerPostMs?: number; workerStartMs?: number; workerDoneMs?: number
  replyMs?: number; appliedMs?: number; predictedSubmitMs?: number; predictedPresentedMs?: number
  confirmedSubmitMs?: number; confirmedPresentedMs?: number; work?: Record<string, number>
  rooms?: number; patchLen?: number; at?: Vec3
}
export interface DamageRawRun { impacts?: readonly DamageImpactRaw[]; presentationSource?: string }
export interface AudioEventRaw { id?: string | number; kind: string; scheduledMs: number; travelMs: number; pos: Vec3 }
export type AudioTrackInput = readonly AudioEventRaw[] | { version: number; meta?: Record<string, unknown>; events: readonly AudioEventRaw[] }
export interface TimelineTraceInput { metadata?: { originUs?: number; notes?: readonly string[] }; traceEvents?: readonly Record<string, unknown>[] }
export interface ClockBridge { audioOriginPerfMs?: number; recorderOriginPerfMs?: number }
export interface JoinReport { status: JoinStatus; reason?: string; evidence?: Record<string, unknown> }
export interface ImpactFinding {
  kind: 'early_change' | 'delayed_cue' | 'delayed_presentation' | 'unconfirmed_impact'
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
  const list = damage.impacts ?? []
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

/** Explains one hit across damage-latency, recorder, audio-track, and timeline captures. */
export function explainImpact(opts: ExplainImpactOptions) {
  if (!opts.damage && !opts.recorder) throw new Error('supply at least damage or recorder evidence')
  const maxJoinDeltaMs = opts.maxJoinDeltaMs ?? 50, maxSpatialDeltaCells = opts.maxSpatialDeltaCells ?? 50
  const maxAudioAssociationMs = opts.maxAudioAssociationMs ?? 250, maxEarlyAudioMs = opts.maxEarlyAudioMs ?? 25
  const maxAudioLagMs = opts.maxAudioLagMs ?? 25, maxConfirmedMs = opts.maxConfirmedMs ?? 100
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
    hitAt ??= vec3(rawHit.at)
    if (!hitAt) missing.add('damage.impacts[].at')
    joins.damage = { status: 'matched', evidence: { impactIndex: impactIdx, intent, impactMs: anchorPerfMs } }
    for (const [field, t] of [
      ['damage.predictedSubmitMs', rawHit.predictedSubmitMs], ['damage.predictedPresentedMs', rawHit.predictedPresentedMs],
      ['damage.appliedMs', rawHit.appliedMs], ['damage.confirmedSubmitMs', rawHit.confirmedSubmitMs],
      ['damage.confirmedPresentedMs', rawHit.confirmedPresentedMs],
    ] as const) {
      const off = signed(anchorPerfMs, t)
      if (off !== null && off < 0) findings.push({ kind: 'early_change', field, offsetMs: off, detail: `${field} precedes impactMs by ${Math.abs(off)} ms`, source: { impactIndex: impactIdx, intent } })
    }
    const confOff = signed(anchorPerfMs, rawHit.confirmedPresentedMs)
    if (rawHit.appliedMs == null || rawHit.confirmedPresentedMs == null) findings.push({
      kind: 'unconfirmed_impact', field: rawHit.appliedMs == null ? 'damage.appliedMs' : 'damage.confirmedPresentedMs',
      offsetMs: confOff, detail: 'impact lacks confirmed apply or post-submit presentation estimate', source: { impactIndex: impactIdx, intent },
    })
    else if (confOff !== null && confOff > maxConfirmedMs) findings.push({
      kind: 'delayed_presentation', field: 'damage.confirmedPresentedMs', offsetMs: confOff,
      detail: `confirmed post-submit rAF estimate is ${confOff} ms (limit ${maxConfirmedMs} ms)`, source: { impactIndex: impactIdx, intent },
    })
  } else missing.add('damage-latency.raw')

  let recorderInfo: ReturnType<typeof recorderSummary> | null = null
  if (opts.recorder) {
    const inspected = inspectTrace(opts.recorder, { strike: opts.strike }), recOrigin = opts.clockBridge?.recorderOriginPerfMs
    if (!opts.damage) {
      if (!inspected.clock.valid) joins.recorder = { status: 'refused_unaligned_clock', reason: inspected.clock.issues.join('; ') || `invalid recorder clock ${inspected.clock.detectedDomain}`, evidence: { recorderClock: inspected.clock.detectedDomain, issues: inspected.clock.issues } }
      else {
        const s = inspected.anchor
        anchorRecorderTMs = s?.tMs ?? null
        anchorPerfMs = inspected.clock.compatibleWithRecorderMs && fin(recOrigin) && s ? r3(recOrigin + s.tMs) : null
        hitAt ??= s?.at ?? null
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
      const strikes = opts.strike !== undefined
        ? (inspected.anchor ? [{ idx: inspected.timeOrigin.anchorStrikeIndex ?? 0, s: inspected.anchor }] : [])
        : dedupRecordedEdits(opts.recorder.edits, opts.recorder.events).deduped.filter(e => e.op === 'strike').map((s, idx) => ({ idx, s }))
      const hits = strikes.filter(({ s }) => Math.abs(recOrigin + s.tMs - anchorPerfMs!) <= maxJoinDeltaMs && (!hitAt || !s.at || dist3(hitAt, s.at) <= maxSpatialDeltaCells))
      if (hits.length !== 1) joins.recorder = {
        status: hits.length === 0 ? 'refused_unrelated_impact' : 'refused_ambiguous',
        reason: hits.length === 0 ? `no recorder strike within ±${maxJoinDeltaMs} ms and ${maxSpatialDeltaCells} cells of impactMs=${anchorPerfMs}` : `${hits.length} recorder strikes fell inside the match window`,
        evidence: hits.length === 0 ? { candidateCount: strikes.length } : { strikeIndices: hits.map(h => h.idx) },
      }
      else {
        const { idx, s } = hits[0]!, trace = opts.strike !== undefined ? inspected : inspectTrace(opts.recorder, { strike: idx })
        const strikePerfMs = r3(recOrigin + s.tMs), strikeOffsetMs = r3(strikePerfMs - anchorPerfMs)
        anchorRecorderTMs = s.tMs; hitAt ??= s.at
        joins.recorder = { status: 'matched', evidence: { strikeIndex: idx, strikeTMs: s.tMs, strikePerfMs, strikeOffsetMs, sources: s.sources } }
        recorderInfo = recorderSummary(trace, idx, strikePerfMs, strikeOffsetMs)
        if (strikeOffsetMs < -5) findings.push({ kind: 'early_change', field: 'recorder.edits.t', offsetMs: strikeOffsetMs, detail: `recorder edit[${s.sources.editIndex ?? '?'}] precedes damage impactMs by ${Math.abs(strikeOffsetMs)} ms`, source: { strikeIndex: idx, ...s.sources } })
      }
    }
  }

  let audioSched = {
    id: null as string | number | null, kind: null as string | null, eventIndex: null as number | null, pos: null as Vec3 | null,
    emissionScheduledMs: null as number | null, travelMs: null as number | null, nodeStartScheduledMs: null as number | null,
    emissionOffsetMs: null as number | null, nodeStartOffsetMs: null as number | null, spatialDeltaCells: null as number | null,
  }
  if (opts.audio) {
    const events = readAudioEvents(opts.audio), audioOrigin = opts.clockBridge?.audioOriginPerfMs
    missing.add('audio.outputLatencyMs'); missing.add('audio.events[].intent')
    if (!fin(audioOrigin) || anchorPerfMs === null) {
      joins.audio = { status: 'refused_unaligned_clock', evidence: { audioEventCount: events.length }, reason: 'audio-track scheduledMs uses audio_context_rel_ms; supply clockBridge.audioOriginPerfMs and page-aligned anchor' }
      if (!fin(audioOrigin)) missing.add('clockBridge.audioOriginPerfMs')
    } else {
      const kinds = opts.audioKinds ? new Set(opts.audioKinds) : null
      const candidates = events.flatMap((ev, eventIndex) => {
        if ((opts.audioEventId !== undefined && ev.id !== opts.audioEventId) || (kinds && !kinds.has(ev.kind))) return []
        const emissionScheduledMs = r3(audioOrigin + ev.scheduledMs), emissionOffsetMs = r3(emissionScheduledMs - anchorPerfMs!)
        const spatialDeltaCells = hitAt && !isHeadPos(ev.pos) ? dist3(hitAt, ev.pos) : null
        return emissionOffsetMs >= -maxEarlyAudioMs && emissionOffsetMs <= maxAudioAssociationMs && (spatialDeltaCells === null || spatialDeltaCells <= maxSpatialDeltaCells)
          ? [{ ev, eventIndex, emissionScheduledMs, emissionOffsetMs, spatialDeltaCells }] : []
      })
      if (candidates.length !== 1) joins.audio = {
        status: candidates.length === 0 ? 'refused_unrelated_impact' : 'refused_ambiguous',
        reason: candidates.length === 0 ? `no audio event within [-${maxEarlyAudioMs}, +${maxAudioAssociationMs}] ms${hitAt ? ` and ${maxSpatialDeltaCells} cells` : ''}` : `${candidates.length} audio events fell inside the match window`,
        evidence: candidates.length === 0 ? { audioEventCount: events.length, hitAt } : { ids: candidates.map(c => c.ev.id) },
      }
      else {
        const { ev, eventIndex, emissionScheduledMs, emissionOffsetMs, spatialDeltaCells } = candidates[0]!
        const nodeStartScheduledMs = r3(emissionScheduledMs + ev.travelMs), nodeStartOffsetMs = r3(nodeStartScheduledMs - anchorPerfMs)
        audioSched = { id: ev.id ?? null, kind: ev.kind, eventIndex, pos: ev.pos, emissionScheduledMs, travelMs: r3(ev.travelMs), nodeStartScheduledMs, emissionOffsetMs, nodeStartOffsetMs, spatialDeltaCells }
        joins.audio = { status: 'matched', evidence: { id: ev.id, kind: ev.kind, eventIndex, emissionOffsetMs, spatialDeltaCells } }
        if (emissionOffsetMs < -5) findings.push({ kind: 'early_change', field: 'audio.events.scheduledMs', offsetMs: emissionOffsetMs, detail: `audio cue ${ev.id} was scheduled ${Math.abs(emissionOffsetMs)} ms before impactMs`, source: { id: ev.id, kind: ev.kind, eventIndex } })
        if (emissionOffsetMs > maxAudioLagMs) findings.push({ kind: 'delayed_cue', field: 'audio.events.scheduledMs', offsetMs: emissionOffsetMs, detail: `audio cue ${ev.id} emission scheduled ${emissionOffsetMs} ms after impactMs (limit ${maxAudioLagMs} ms; travelMs=${r3(ev.travelMs)})`, source: { id: ev.id, kind: ev.kind, eventIndex, travelMs: r3(ev.travelMs) } })
      }
    }
  } else missing.add('audio-track')

  let timelineInfo: { impactIndex: number | null; originUs: number | null; frame: { frame: number; startMs: number; endMs: number; late: boolean; onset: boolean } | null; chromeApproximate: boolean } | null = null
  if (opts.timeline) {
    const originUs = opts.timeline.metadata?.originUs, events = opts.timeline.traceEvents ?? []
    const chromeApproximate = (opts.timeline.metadata?.notes ?? []).some(n => n.includes('earliest timestamp'))
    if (!fin(originUs) || anchorPerfMs === null) {
      joins.timeline = { status: 'refused_unaligned_clock', reason: 'timeline trace lacks finite metadata.originUs or page-clock anchor' }
      if (!fin(originUs)) missing.add('timeline.metadata.originUs')
    } else {
      const matched = events.filter(e => e.cat === 'impact' && e.name === 'impact' && fin(e.ts) && Math.abs((originUs + e.ts) / 1000 - anchorPerfMs!) <= 0.5)
      if (matched.length !== 1) joins.timeline = { status: matched.length === 0 ? 'refused_unrelated_impact' : 'refused_ambiguous', reason: matched.length === 0 ? `no timeline impact marker at ${anchorPerfMs} ms` : `${matched.length} timeline impact markers matched` }
      else {
        const args = matched[0]!.args as Record<string, unknown> | undefined
        const frameEv = events.find(e => e.cat === 'frame' && e.ph === 'X' && fin(e.ts) && fin(e.dur) && (originUs + e.ts) / 1000 <= anchorPerfMs! && (originUs + e.ts + e.dur) / 1000 >= anchorPerfMs!)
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
  const matchedSources = Object.values(joins).filter(j => j.status === 'matched').length
  const firstMismatch = [...findings].sort((a, b) => (a.offsetMs ?? Infinity) - (b.offsetMs ?? Infinity))[0] ?? null
  const verdict = refused ? 'refused' : findings.length ? 'mismatch' : matchedSources >= 2 && joins.damage.status === 'matched' ? 'matched_control' : 'partial'
  const hz = fin(opts.refreshHz) && opts.refreshHz > 0 ? opts.refreshHz : null

  return {
    verdict, clockDomain: opts.damage ? 'page_performance_ms' : (opts.recorder?.scenario === 'breach-approach' ? 'simulation-ms' : 'recorder_t_ms'),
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
      presentationEstimate: { source: opts.damage?.presentationSource ?? null, predictedPresentedMs: num(rawHit?.predictedPresentedMs), confirmedPresentedMs: num(rawHit?.confirmedPresentedMs), predictedOffsetMs: predPresOff, confirmedOffsetMs: confPresOff },
      visibility: { visibleOpeningMs: null, scanoutMs: null, status: 'unobserved_draw_submit_and_raf_only' as const },
    },
    audio: { scheduling: audioSched, heard: { heardMs: null, status: 'unobserved_audio_scheduling_only' as const } },
    recorder: recorderInfo, timeline: timelineInfo,
    frames: hz ? { refreshHz: hz, predictedSubmit: toFrames(predSubOff, hz), predictedPresentedEstimate: toFrames(predPresOff, hz), confirmedSubmit: toFrames(confSubOff, hz), confirmedPresentedEstimate: toFrames(confPresOff, hz), audioEmissionScheduled: toFrames(audioSched.emissionOffsetMs, hz), audioNodeStartScheduled: toFrames(audioSched.nodeStartOffsetMs, hz) } : null,
    joins, findings, firstMismatch, missingObservations: [...missing],
  }
}
