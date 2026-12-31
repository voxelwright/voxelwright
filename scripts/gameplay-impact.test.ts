import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { normalizeAudioTrack } from '../engine/perf/audio-track.mjs'
import { loadReportFile, type RecorderReport } from './gameplay-lab.ts'
import { explainImpact, type DamageRawRun, type TimelineTraceInput } from './gameplay-impact.ts'

const FIXTURE_BLASTS = 'engine/test/fixtures/sessions/sf-blasts-foot.json'
const STRIKE_14_AT = [521386, 340, 663354] as const
const RECORDER_ORIGIN_PERF_MS = 10_000
const AUDIO_ORIGIN_PERF_MS = 50_000
const IMPACT_PERF_MS = RECORDER_ORIGIN_PERF_MS + 40_801 // 50_801 ms on page clock

function makeDamageRun(overrides: Partial<NonNullable<DamageRawRun['impacts']>[number]> = {}): DamageRawRun {
  return {
    presentationSource: 'post-submit-rAF',
    impacts: [
      {
        intent: 99, impactMs: 49_000, workerPostMs: 49_001, workerStartMs: 49_002, workerDoneMs: 49_006,
        replyMs: 49_008, appliedMs: 49_009, confirmedSubmitMs: 49_012, confirmedPresentedMs: 49_018,
      },
      {
        intent: 114,
        impactMs: IMPACT_PERF_MS,
        workerPostMs: IMPACT_PERF_MS + 1,
        workerStartMs: IMPACT_PERF_MS + 2.5,
        workerDoneMs: IMPACT_PERF_MS + 7.5,
        replyMs: IMPACT_PERF_MS + 9,
        appliedMs: IMPACT_PERF_MS + 10,
        predictedSubmitMs: IMPACT_PERF_MS + 3,
        predictedPresentedMs: IMPACT_PERF_MS + 9,
        confirmedSubmitMs: IMPACT_PERF_MS + 13,
        confirmedPresentedMs: IMPACT_PERF_MS + 19,
        work: { prepare: 1.2, mutation: 3.1, effects: 0.5 },
        rooms: 2,
        patchLen: 640,
        ...overrides,
      },
    ],
  }
}

function makeTimeline(impactPerfMs = IMPACT_PERF_MS, originUs = 50_000_000): TimelineTraceInput {
  const relUs = Math.round(impactPerfMs * 1000 - originUs)
  return {
    metadata: { originUs, notes: [] },
    traceEvents: [
      { pid: 1, tid: 1, ts: relUs - 4000, dur: 16667, ph: 'X', cat: 'frame', name: 'frame', args: { frame: 42, late: false, onset: false } },
      { pid: 1, tid: 1, ts: relUs, ph: 'i', s: 't', cat: 'impact', name: 'impact', args: { impact: 1 } },
    ],
  }
}

describe('gameplay-impact offline single-hit explainer (#2963)', () => {
  it('explains a matched control across damage, recorder, audio and timeline while keeping unobserved physical times null', () => {
    const recorder = loadReportFile(FIXTURE_BLASTS)
    // Include an earlier cue of the same kind so ordinal #1 does NOT correspond to strike 14.
    const audio = normalizeAudioTrack([
      { kind: 'weapon_boom', scheduledMs: 100, travelMs: 2, pos: [521358, 296, 663399] },
      { kind: 'weapon_boom', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 4, travelMs: 8, pos: [...STRIKE_14_AT] },
    ], { route: 'clay', demolition: 'drive', seconds: 30 })

    const res = explainImpact({
      damage: makeDamageRun(),
      recorder,
      audio,
      timeline: makeTimeline(),
      intent: 114,
      clockBridge: { recorderOriginPerfMs: RECORDER_ORIGIN_PERF_MS, audioOriginPerfMs: AUDIO_ORIGIN_PERF_MS },
      refreshHz: 60,
    })

    assert.equal(res.verdict, 'matched_control')
    assert.equal(res.clockDomain, 'page_performance_ms')
    assert.equal(res.findings.length, 0)
    assert.equal(res.firstMismatch, null)
    assert.equal(res.joins.damage.status, 'matched')
    assert.equal(res.joins.recorder.status, 'matched')
    assert.equal(res.joins.audio.status, 'matched')
    assert.equal(res.joins.timeline.status, 'matched')

    // Exact contact, scanout/visible opening, and heard sound remain unobserved (null).
    assert.equal(res.contact.contactMs, null)
    assert.equal(res.visual.visibility.visibleOpeningMs, null)
    assert.equal(res.visual.visibility.scanoutMs, null)
    assert.equal(res.audio.heard.heardMs, null)

    // Draw submission is separated from post-submit rAF presentation estimate.
    assert.equal(res.visual.drawSubmission.predictedOffsetMs, 3)
    assert.equal(res.visual.presentationEstimate.predictedOffsetMs, 9)
    assert.equal(res.visual.drawSubmission.confirmedOffsetMs, 13)
    assert.equal(res.visual.presentationEstimate.confirmedOffsetMs, 19)
    assert.equal(res.visual.presentationEstimate.source, 'post-submit-rAF')

    // Simulation stages reuse damage-latency buildImpactRows.
    assert.equal(res.simulation.stages?.workerTurnMs, 5)
    assert.equal(res.simulation.stages?.applyToSubmitMs, 3)
    assert.equal(res.simulation.stages?.submitToPresentMs, 6)
    assert.equal(res.simulation.rooms, 2)
    assert.equal(res.simulation.patchLen, 640)

    // Audio matched cue #2 by aligned time + matching cell position, not ordinal #1.
    assert.equal(res.audio.scheduling.id, 'weapon_boom:2')
    assert.equal(res.audio.scheduling.emissionOffsetMs, 4)
    assert.equal(res.audio.scheduling.travelMs, 8)
    assert.equal(res.audio.scheduling.nodeStartOffsetMs, 12)
    assert.equal(res.audio.scheduling.spatialDeltaCells, 0)

    // Recorder provenance and sparse keyframe bracket are preserved without inventing contact.
    assert.equal(res.recorder?.strikeIndex, 14)
    assert.deepEqual(res.recorder?.sources, { editIndex: 14, eventIndex: 75 })
    assert.equal(res.recorder?.unobservedGapMs, 267)
    assert.equal(res.timeline?.frame?.frame, 42)
    assert.equal(res.frames?.refreshHz, 60)
    assert.equal(res.frames?.confirmedSubmit, 0.78)
    assert.equal(res.frames?.confirmedPresentedEstimate, 1.14)
    assert.equal(res.frames?.audioEmissionScheduled, 0.24)
  })

  it('catches an intentionally early visual submit/change and an intentionally early recorder edit', () => {
    const earlyVisual = explainImpact({
      damage: makeDamageRun({ predictedSubmitMs: IMPACT_PERF_MS - 12, predictedPresentedMs: IMPACT_PERF_MS - 4 }),
      intent: 114,
      refreshHz: 120,
    })
    assert.equal(earlyVisual.verdict, 'mismatch')
    assert.equal(earlyVisual.firstMismatch?.kind, 'early_change')
    assert.equal(earlyVisual.firstMismatch?.field, 'damage.predictedSubmitMs')
    assert.equal(earlyVisual.firstMismatch?.offsetMs, -12)
    assert.equal(earlyVisual.visual.drawSubmission.predictedOffsetMs, -12)
    assert.equal(earlyVisual.visual.presentationEstimate.predictedOffsetMs, -4)
    assert.equal(earlyVisual.simulation.stages?.impactToFirstPresentedMs, null)
    assert.equal(earlyVisual.frames?.predictedSubmit, -1.44)

    // Recorder edit precedes damage impactMs by 18 ms on an aligned clock.
    const recorder = loadReportFile(FIXTURE_BLASTS)
    const earlyEdit = explainImpact({
      damage: makeDamageRun({ impactMs: IMPACT_PERF_MS + 18, workerPostMs: IMPACT_PERF_MS + 19, workerStartMs: IMPACT_PERF_MS + 20, workerDoneMs: IMPACT_PERF_MS + 24, replyMs: IMPACT_PERF_MS + 26, appliedMs: IMPACT_PERF_MS + 27, predictedSubmitMs: IMPACT_PERF_MS + 20, predictedPresentedMs: IMPACT_PERF_MS + 26, confirmedSubmitMs: IMPACT_PERF_MS + 30, confirmedPresentedMs: IMPACT_PERF_MS + 36 }),
      recorder,
      intent: 114,
      clockBridge: { recorderOriginPerfMs: RECORDER_ORIGIN_PERF_MS },
    })
    assert.equal(earlyEdit.verdict, 'mismatch')
    assert.equal(earlyEdit.joins.recorder.status, 'matched')
    assert.equal(earlyEdit.firstMismatch?.kind, 'early_change')
    assert.equal(earlyEdit.firstMismatch?.field, 'recorder.edits.t')
    assert.equal(earlyEdit.firstMismatch?.offsetMs, -18)
    assert.deepEqual(earlyEdit.firstMismatch?.source, { strikeIndex: 14, editIndex: 14, eventIndex: 75 })
  })

  it('catches an intentionally delayed audio cue while separating physical acoustic travelMs from scheduling lag', () => {
    const delayedTrack = normalizeAudioTrack([
      { kind: 'break_brick', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 65, travelMs: 5, pos: [...STRIKE_14_AT] },
    ])
    const delayed = explainImpact({
      damage: makeDamageRun(),
      audio: delayedTrack,
      intent: 114,
      impactAt: STRIKE_14_AT,
      clockBridge: { audioOriginPerfMs: AUDIO_ORIGIN_PERF_MS },
    })
    assert.equal(delayed.verdict, 'mismatch')
    assert.equal(delayed.joins.audio.status, 'matched')
    assert.equal(delayed.firstMismatch?.kind, 'delayed_cue')
    assert.equal(delayed.firstMismatch?.field, 'audio.events.scheduledMs')
    assert.equal(delayed.firstMismatch?.offsetMs, 65)
    assert.equal(delayed.audio.scheduling.emissionOffsetMs, 65)
    assert.equal(delayed.audio.scheduling.travelMs, 5)
    assert.equal(delayed.audio.scheduling.nodeStartOffsetMs, 70)
    assert.equal(delayed.audio.heard.heardMs, null)

    // Distant cue (34 m -> travelMs=100) scheduled promptly (+3 ms) is NOT a delayed scheduling bug.
    const bareEvents = [{ kind: 'break_brick', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 3, travelMs: 100, pos: [...STRIKE_14_AT] as const }]
    const distant = explainImpact({
      damage: makeDamageRun(),
      audio: bareEvents,
      intent: 114,
      impactAt: STRIKE_14_AT,
      clockBridge: { audioOriginPerfMs: AUDIO_ORIGIN_PERF_MS },
    })
    assert.equal(distant.verdict, 'matched_control')
    assert.equal(distant.audio.scheduling.emissionOffsetMs, 3)
    assert.equal(distant.audio.scheduling.travelMs, 100)
    assert.equal(distant.audio.scheduling.nodeStartOffsetMs, 103)
  })

  it('refuses unaligned clocks across real producers and returns a safe partial result listing missing observations', () => {
    const recorder = loadReportFile(FIXTURE_BLASTS)
    const audio = normalizeAudioTrack([
      { kind: 'weapon_boom', scheduledMs: 805, travelMs: 4, pos: [...STRIKE_14_AT] },
    ])

    // Real damage-latency + real recorder + real audio with NO clockBridge cannot be joined.
    const unbridged = explainImpact({ damage: makeDamageRun(), recorder, audio, intent: 114 })
    assert.equal(unbridged.verdict, 'refused')
    assert.equal(unbridged.joins.damage.status, 'matched')
    assert.equal(unbridged.joins.recorder.status, 'refused_unaligned_clock')
    assert.equal(unbridged.joins.audio.status, 'refused_unaligned_clock')
    // Primary damage evidence survives intact; unjoined cross-clock fields stay null.
    assert.equal(unbridged.visual.presentationEstimate.confirmedOffsetMs, 19)
    assert.equal(unbridged.recorder, null)
    assert.equal(unbridged.audio.scheduling.emissionScheduledMs, null)
    assert.ok(unbridged.missingObservations.includes('clockBridge.recorderOriginPerfMs'))
    assert.ok(unbridged.missingObservations.includes('clockBridge.audioOriginPerfMs'))
    assert.ok(unbridged.missingObservations.includes('damage.impacts[].at'))
    assert.ok(unbridged.missingObservations.includes('audio.events[].intent'))

    // Offline simulation-ms course clock cannot be bridged onto page_performance_ms.
    const simCourse: RecorderReport = {
      scenario: 'breach-approach', clock: 'simulation-ms', fps: 60, seed: 1,
      wall: { material: 'glass', nearZ: 20, farZ: 16 },
      keyframes: [{ t: 1000, step: 60, mode: 'foot', pose: [0, 1, 2, 0, 0], input: { held: ['KeyW'], stick: [0, 0] } }],
      edits: [{ t: 1000, op: 'strike', at: [0, 10, 20], radius: 24 }],
      events: [{ t: 1000, kind: 'edit:strike', data: { at: [0, 10, 20], radius: 24 } }],
    }
    const simRefused = explainImpact({ damage: makeDamageRun(), recorder: simCourse, intent: 114, clockBridge: { recorderOriginPerfMs: 0 } })
    assert.equal(simRefused.verdict, 'refused')
    assert.equal(simRefused.joins.recorder.status, 'refused_unaligned_clock')

    // Timeline trace lacking metadata.originUs is refused.
    const badTimeline = explainImpact({ damage: makeDamageRun(), timeline: { metadata: {}, traceEvents: [] }, intent: 114 })
    assert.equal(badTimeline.verdict, 'refused')
    assert.equal(badTimeline.joins.timeline.status, 'refused_unaligned_clock')
    assert.ok(badTimeline.missingObservations.includes('timeline.metadata.originUs'))
  })

  it('refuses unrelated impacts and ambiguous cues instead of aligning by ordinal', () => {
    // Ordinal 1 audio cue at a distant world position (400 cells = 40 m away) is refused.
    const farCue = normalizeAudioTrack([
      { kind: 'weapon_boom', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 4, travelMs: 2, pos: [521786, 340, 663354] },
    ])
    const spatialRefused = explainImpact({
      damage: makeDamageRun(), audio: farCue, intent: 114, impactAt: STRIKE_14_AT,
      clockBridge: { audioOriginPerfMs: AUDIO_ORIGIN_PERF_MS },
    })
    assert.equal(spatialRefused.verdict, 'refused')
    assert.equal(spatialRefused.joins.audio.status, 'refused_unrelated_impact')
    assert.equal(spatialRefused.audio.scheduling.emissionScheduledMs, null)

    // Same location, but +1200 ms later -> unrelated impact.
    const lateCue = normalizeAudioTrack([
      { kind: 'weapon_boom', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 1200, travelMs: 2, pos: [...STRIKE_14_AT] },
    ])
    const timeRefused = explainImpact({
      damage: makeDamageRun(), audio: lateCue, intent: 114, impactAt: STRIKE_14_AT,
      clockBridge: { audioOriginPerfMs: AUDIO_ORIGIN_PERF_MS },
    })
    assert.equal(timeRefused.verdict, 'refused')
    assert.equal(timeRefused.joins.audio.status, 'refused_unrelated_impact')

    // Two audio cues in the same window -> ambiguous, refuses to pick index 0.
    const dupCues = normalizeAudioTrack([
      { kind: 'weapon_boom', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 2, travelMs: 2, pos: [...STRIKE_14_AT] },
      { kind: 'break_brick', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 6, travelMs: 2, pos: [...STRIKE_14_AT] },
    ])
    const ambiguous = explainImpact({
      damage: makeDamageRun(), audio: dupCues, intent: 114, impactAt: STRIKE_14_AT,
      clockBridge: { audioOriginPerfMs: AUDIO_ORIGIN_PERF_MS },
    })
    assert.equal(ambiguous.verdict, 'refused')
    assert.equal(ambiguous.joins.audio.status, 'refused_ambiguous')

    // Aligned recorder strike 500 ms away is refused even when pinned by index.
    const recorder = loadReportFile(FIXTURE_BLASTS)
    const wrongStrike = explainImpact({
      damage: makeDamageRun(), recorder, intent: 114, strike: 14,
      clockBridge: { recorderOriginPerfMs: RECORDER_ORIGIN_PERF_MS + 500 },
    })
    assert.equal(wrongStrike.verdict, 'refused')
    assert.equal(wrongStrike.joins.recorder.status, 'refused_unrelated_impact')

    // Timeline marker at a different timestamp is refused even if ordinal args.impact matches.
    const wrongTimeline = explainImpact({ damage: makeDamageRun(), timeline: makeTimeline(IMPACT_PERF_MS + 25), intent: 114 })
    assert.equal(wrongTimeline.verdict, 'refused')
    assert.equal(wrongTimeline.joins.timeline.status, 'refused_unrelated_impact')
  })

  it('produces an honest partial result for checked-in sf-blasts-foot.json and preserves missing timestamps', () => {
    const recorder = loadReportFile(FIXTURE_BLASTS)
    const partial = explainImpact({ recorder })
    assert.equal(partial.verdict, 'partial')
    assert.equal(partial.clockDomain, 'recorder_t_ms')
    assert.equal(partial.anchor.recorderTMs, 40801)
    assert.equal(partial.anchor.perfMs, null)
    assert.equal(partial.contact.contactMs, null)
    assert.equal(partial.recorder?.strikeIndex, 14)
    assert.equal(partial.recorder?.unobservedGapMs, 267)
    assert.equal(partial.simulation.impactRequestMs, null)
    assert.equal(partial.visual.drawSubmission.confirmedSubmitMs, null)
    assert.equal(partial.visual.presentationEstimate.confirmedPresentedMs, null)
    assert.equal(partial.audio.scheduling.emissionScheduledMs, null)
    assert.ok(partial.missingObservations.includes('damage-latency.raw'))
    assert.ok(partial.missingObservations.includes('audio-track'))
    assert.ok(partial.missingObservations.includes('contact_events'))
    assert.ok(partial.missingObservations.includes('display_scanout_and_visible_opening'))

    // Incomplete damage capture preserves every absent timestamp as null and flags unconfirmed_impact.
    const sparse = explainImpact({
      damage: { impacts: [{ intent: 5, impactMs: 1000, workerPostMs: 1002 }] },
      intent: 5,
      refreshHz: 60,
    })
    assert.equal(sparse.verdict, 'mismatch')
    assert.equal(sparse.firstMismatch?.kind, 'unconfirmed_impact')
    assert.equal(sparse.simulation.appliedMs, null)
    assert.equal(sparse.visual.drawSubmission.predictedSubmitMs, null)
    assert.equal(sparse.visual.drawSubmission.confirmedSubmitMs, null)
    assert.equal(sparse.visual.presentationEstimate.confirmedPresentedMs, null)
    assert.equal(sparse.frames?.confirmedSubmit, null)
    assert.equal(sparse.frames?.confirmedPresentedEstimate, null)
  })
})
