import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runTimeline } from '../engine/perf/timeline.ts'
import { normalizeAudioTrack } from '../engine/perf/audio-track.mjs'
import { loadReportFile, type RecorderReport } from './gameplay-lab.ts'
import { explainImpact, runImpactCli, type DamageRawRun, type TimelineTraceInput } from './gameplay-impact.ts'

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
      { kind: 'struck/skin/46', scheduledMs: 100, travelMs: 2, pos: [521358, 296, 663399] },
      { kind: 'struck/skin/46', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 4, travelMs: 8, pos: [...STRIKE_14_AT] },
    ], { route: 'clay', demolition: 'drive', seconds: 30 })

    const res = explainImpact({
      damage: makeDamageRun(),
      recorder,
      audio,
      timeline: makeTimeline(),
      impactAt: STRIKE_14_AT,
      intent: 114,
      clockBridge: { recorderOriginPerfMs: RECORDER_ORIGIN_PERF_MS, audioOriginPerfMs: AUDIO_ORIGIN_PERF_MS, timeOrigins: { damage: 100, audio: 100, recorder: 100 } },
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
    assert.equal(res.audio.scheduling.id, 'struck/skin/46:2')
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
      recorder, impactAt: STRIKE_14_AT,
      intent: 114,
      clockBridge: { recorderOriginPerfMs: RECORDER_ORIGIN_PERF_MS, timeOrigins: { damage: 100, recorder: 100 } },
    })
    assert.equal(earlyEdit.verdict, 'mismatch')
    assert.equal(earlyEdit.joins.recorder.status, 'matched')
    assert.equal(earlyEdit.firstMismatch?.kind, 'clock_or_identity_suspect')
    assert.equal(earlyEdit.firstMismatch?.field, 'recorder.edits.t')
    assert.equal(earlyEdit.firstMismatch?.offsetMs, -18)
    assert.deepEqual(earlyEdit.firstMismatch?.source, { strikeIndex: 14, editIndex: 14, eventIndex: 75 })
  })

  it('catches an intentionally delayed audio cue while separating physical acoustic travelMs from scheduling lag', () => {
    const delayedTrack = normalizeAudioTrack([
      { kind: 'struck/lump/800', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 65, travelMs: 5, pos: [...STRIKE_14_AT] },
    ])
    const delayed = explainImpact({
      damage: makeDamageRun(),
      audio: delayedTrack,
      intent: 114,
      impactAt: STRIKE_14_AT,
      clockBridge: { audioOriginPerfMs: AUDIO_ORIGIN_PERF_MS, timeOrigins: { damage: 100, audio: 100 } },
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
    const bareEvents = [{ kind: 'struck/lump/800', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 3, travelMs: 100, pos: [...STRIKE_14_AT] as const }]
    const distant = explainImpact({
      damage: makeDamageRun(),
      audio: bareEvents,
      intent: 114,
      impactAt: STRIKE_14_AT,
      clockBridge: { audioOriginPerfMs: AUDIO_ORIGIN_PERF_MS },
    })
    assert.equal(distant.verdict, 'partial')
    assert.equal(distant.firstMismatch, null)
    assert.equal(distant.audio.scheduling.emissionOffsetMs, 3)
    assert.equal(distant.audio.scheduling.travelMs, 100)
    assert.equal(distant.audio.scheduling.nodeStartOffsetMs, 103)
  })

  it('refuses unaligned clocks across real producers and returns a safe partial result listing missing observations', () => {
    const recorder = loadReportFile(FIXTURE_BLASTS)
    const audio = normalizeAudioTrack([
      { kind: 'struck/skin/46', scheduledMs: 805, travelMs: 4, pos: [...STRIKE_14_AT] },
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
      { kind: 'struck/skin/46', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 4, travelMs: 2, pos: [521786, 340, 663354] },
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
      { kind: 'struck/skin/46', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 1200, travelMs: 2, pos: [...STRIKE_14_AT] },
    ])
    const timeRefused = explainImpact({
      damage: makeDamageRun(), audio: lateCue, intent: 114, impactAt: STRIKE_14_AT,
      clockBridge: { audioOriginPerfMs: AUDIO_ORIGIN_PERF_MS },
    })
    assert.equal(timeRefused.verdict, 'refused')
    assert.equal(timeRefused.joins.audio.status, 'refused_unrelated_impact')

    // Two audio cues in the same window -> ambiguous, refuses to pick index 0.
    const dupCues = normalizeAudioTrack([
      { kind: 'struck/skin/46', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 2, travelMs: 2, pos: [...STRIKE_14_AT] },
      { kind: 'struck/lump/800', scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + 6, travelMs: 2, pos: [...STRIKE_14_AT] },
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

const hitAt = STRIKE_14_AT
const damage = makeDamageRun()
const intent = 114
const clockBridge = { audioOriginPerfMs: AUDIO_ORIGIN_PERF_MS, recorderOriginPerfMs: RECORDER_ORIGIN_PERF_MS }
const cue = (offset: number, kind = 'struck/lump/800', pos: readonly [number, number, number] = hitAt) =>
  ({ kind, pos, scheduledMs: IMPACT_PERF_MS - AUDIO_ORIGIN_PERF_MS + offset, travelMs: 5 })

it('requires an unambiguous hit selector and a real anchor', () => {
  assert.throws(() => explainImpact({ damage }), /select/)
  assert.throws(() => explainImpact({ damage, intent, impactIndex: 0 }), /select/)
  assert.throws(() => explainImpact({ damage: { impacts: [{ intent }, { intent }] }, intent }), /duplicate/)
  assert.equal(explainImpact({ damage: { impacts: [{}] } }).joins.damage.status, 'no_anchor')
  assert.equal(explainImpact({ recorder: { keyframes: [{ t: 1000 }] } }).joins.recorder.status, 'no_anchor')
})

it('never promotes a timestamp alone to proof of location or a late cue', () => {
  const rec = loadReportFile(FIXTURE_BLASTS)
  const one = explainImpact({ damage, intent, recorder: rec, audio: [cue(140)], clockBridge })
  assert.equal(one.joins.recorder.status, 'time_only')
  assert.equal(one.joins.audio.status, 'time_only')
  assert.equal(one.anchor.at, null)
  assert.equal(one.recorder, null)
  assert.equal(one.verdict, 'partial')
  assert.equal(one.firstMismatch, null)
  const head = explainImpact({ damage, intent, impactAt: hitAt, clockBridge, audio: [cue(200, 'ui_click', [0, 0, 0])] })
  assert.equal(head.audio.scheduling.emissionOffsetMs, null)
  assert.equal(head.firstMismatch, null)
  assert.notEqual(head.verdict, 'matched_control')
  const dog = explainImpact({ damage, intent, impactAt: hitAt, clockBridge, audio: [cue(200, 'dog_bark')] })
  assert.equal(dog.joins.audio.status, 'refused_unrelated_impact')
})

it('rejects a competing strike and keeps the nearest out-of-window cue for diagnosis', () => {
  const impacts = [...damage.impacts!, { intent: 115, impactMs: IMPACT_PERF_MS + 200 }]
  const opts = { damage: { impacts }, intent, impactAt: hitAt, clockBridge }
  const competing = explainImpact({ ...opts, audio: [cue(204)] })
  assert.equal(competing.joins.audio.status, 'refused_ambiguous')
  assert.equal(competing.firstMismatch, null)
  impacts[2]!.impactMs = IMPACT_PERF_MS + 15
  const recorder = explainImpact({ ...opts, recorder: loadReportFile(FIXTURE_BLASTS) })
  assert.equal(recorder.joins.recorder.status, 'refused_ambiguous')
  for (const offset of [300, -30]) {
    const rejected = explainImpact({ damage, intent, impactAt: hitAt, clockBridge, audio: [cue(offset)] })
    assert.equal(rejected.joins.audio.status, 'refused_unrelated_impact')
    assert.equal(rejected.joins.audio.evidence?.nearestOffsetMs, offset)
    assert.equal(rejected.audio.scheduling.emissionOffsetMs, null)
  }
})

it('recognizes the paired blast, retaining both members and provenance of the clock', () => {
  const opts = { damage, intent, impactAt: hitAt, clockBridge, audio: [cue(3), cue(4, 'struck/skin/46')] }
  const result = explainImpact(opts)
  assert.equal(result.joins.audio.status, 'matched')
  assert.equal(result.audio.members.length, 2)
  assert.equal(result.verdict, 'partial')
  assert.equal(result.clockEvidence, 'caller_asserted')
  assert.equal(explainImpact({ ...opts, audioKinds: ['struck/skin/46'] }).audio.scheduling.emissionOffsetMs, 4)
  assert.equal(explainImpact({ ...opts, audioEventId: 'struck/lump/800:1' }).audio.scheduling.emissionOffsetMs, 3)
  const uncertain = explainImpact({ ...opts, audio: [cue(65)] })
  assert.equal(uncertain.verdict, 'partial')
  assert.equal(uncertain.firstMismatch?.kind, 'delayed_cue')
  const unrelated = explainImpact({ ...opts, clockBridge: { ...clockBridge, timeOrigins: { damage: 100, audio: 200 } } })
  assert.equal(unrelated.joins.audio.status, 'refused_unaligned_clock')
})

it('checks the timeline index and time, without counting a re-export as independent evidence', () => {
  const timeline = makeTimeline()
  assert.equal(explainImpact({ damage, intent, timeline }).verdict, 'partial')
  const wrong = { ...timeline.traceEvents![1], args: { impact: 0 } }
  assert.equal(explainImpact({ damage, intent, timeline: { ...timeline, traceEvents: [wrong] } }).joins.timeline.status, 'refused_unrelated_impact')
  const both = { ...timeline, traceEvents: [...timeline.traceEvents!, wrong] }
  assert.equal(explainImpact({ damage, intent, timeline: both }).joins.timeline.status, 'matched')
})

it('reports missing or inconsistent times and keeps known faults when other sources cannot join', () => {
  const broken = explainImpact({ intent, damage: makeDamageRun({ appliedMs: IMPACT_PERF_MS + 17 }), audio: [cue(3)] })
  assert.equal(broken.firstMismatch?.kind, 'inconsistent_timestamps')
  assert.equal(broken.verdict, 'mismatch')
  assert.equal(broken.joins.audio.status, 'refused_unaligned_clock')
  const sparse = explainImpact({ damage: { impacts: [{ impactMs: 10, appliedMs: 20, confirmedPresentedMs: 30 }], errors: ['PRIVATE_TEXT'] } })
  for (const key of ['workerPostMs', 'workerStartMs', 'workerDoneMs', 'replyMs', 'confirmedSubmitMs']) {
    assert.ok(sparse.missingObservations.includes('damage.impacts[].' + key))
  }
  assert.equal(sparse.captureErrorCount, 1)
  assert.doesNotMatch(JSON.stringify(sparse), /PRIVATE_TEXT/)
})

it('exposes hit and sound selectors at the command line without echoing malformed files', async () => {
  assert.match(runImpactCli(['--recorder', FIXTURE_BLASTS, '--strike', '14', '--text']), /keyframe gap 267 ms/)
  assert.throws(() => runImpactCli(['--recorder', 'private.trace.json']), /engine\/replay/)
  assert.throws(() => runImpactCli(['--at', '1,,3']), /Expected --at/)
  const dir = mkdtempSync(join(tmpdir(), 'impact-'))
  try {
    const write = (name: string, value: unknown) => {
      const path = join(dir, name + '.json')
      writeFileSync(path, JSON.stringify(value))
      return path
    }
    const args = ['--damage', write('damage', damage), '--intent', '114', '--at', hitAt.join(','), '--hz', '120',
      '--audio', write('audio', [cue(3), cue(4, 'struck/skin/46')]), '--bridge', write('bridge', clockBridge)]
    const timeline = join(dir, 'timeline.json')
    await runTimeline(['--damage', args[1]!, '--out', timeline], async () => {})
    const result = JSON.parse(runImpactCli([...args, '--audio-kind', 'struck/skin/46', '--timeline', timeline]))
    assert.equal(result.joins.timeline.status, 'matched')
    assert.equal(result.timeline.impactIndex, 1)
    assert.equal(result.frames.audioEmissionScheduled, 0.48)
    assert.match(runImpactCli([...args, '--audio-event-id', 'struck/lump/800:1', '--text']), /scheduled 3 ms/)
    writeFileSync(args[1]!, '{"errors":[PRIVATE_TEXT')
    assert.throws(() => runImpactCli(args), /^Error: Could not read a local JSON input$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
