import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  assessClock,
  compareTraces,
  dedupRecordedEdits,
  inspectTrace,
  loadReportFile,
  runCli,
  shellQuote,
  type RecorderReport,
} from './gameplay-lab.ts'

const FIXTURE_BLASTS = 'engine/test/fixtures/sessions/sf-blasts-foot.json'
const FIXTURE_UNCLEAN = 'engine/test/fixtures/sessions/sf-unclean-exit-drive.json'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function makeMovingApproachReport(overrides?: {
  strikeTMs?: number
  releaseAtIndex?: number
  timeShiftMs?: number
}): RecorderReport {
  const shift = overrides?.timeShiftMs ?? 0
  const strikeT = overrides?.strikeTMs ?? 1050
  const releaseAt = overrides?.releaseAtIndex ?? 3
  const baseTimes = [600, 800, 1000, 1200, 1400]
  const positionsZ = [663400, 663390.4, 663380.8, 663376.0, 663376.0]
  const speeds = [4.8, 4.8, 4.8, 0, 0]

  const keyframes = baseTimes.map((rawT, i) => {
    const t = rawT + shift
    const moving = i < releaseAt
    return {
      t,
      dt: 16.7,
      clock: Math.round((1000 + t / 1000) * 100) / 100,
      mode: 'foot' as const,
      inputTop: 'afoot',
      pose: [52125.0, 28.65, positionsZ[i]! / 10, 0, 0, 80] as [number, number, number, number, number, number],
      input: {
        held: moving ? ['KeyW'] : [],
        stick: [0, 0] as [number, number],
      },
      foot: {
        at: [521250, 270, positionsZ[i]!] as [number, number, number],
        yaw: 0,
        speed: speeds[i]!,
        aloft: false,
        canopy: false,
      },
      ride: null,
      cars: [],
      streetRng: 100 + i,
    }
  })

  return {
    version: 1,
    kind: 'session',
    sessionId: 'synthetic-moving-approach',
    meta: {
      build: 'synthetic-1',
      release: 'deadbeef',
      frame: '10n4250',
      localRealm: 'sf',
      bay: true,
      viewport: [1280, 720],
      dpr: 1,
      settings: { hour: 12, rain: 0, fog: 0, graphics: 'high', scale: 1, fov: 80, hud: 'wheel' },
      camera: [52125.0, 28.65, 66337.6, 0, 0, 80],
    },
    summary: {
      sessionId: 'synthetic-moving-approach',
      durationS: 1.4,
      frames: 84,
      blasts: 1,
    },
    keyframes,
    edits: [
      { t: strikeT, op: 'strike', at: [521250, 280, 663372], radius: 24, spark: true },
    ],
    events: [
      { t: strikeT, kind: 'edit:strike', data: { at: [521250, 280, 663372], radius: 24 } },
      { t: strikeT + 6, kind: 'tool', data: { name: 'Big charge', at: [521250, 280, 663372], material: 9 } },
    ],
    anomalies: [],
  }
}

describe('gameplay-lab offline CLI and analysis (#2961)', () => {
  it('inspects checked-in sf-blasts-foot.json with exact counts, cadence, bracket, dedup and determinism', () => {
    const report = loadReportFile(FIXTURE_BLASTS)
    const result = inspectTrace(report, { file: FIXTURE_BLASTS })

    assert.equal(result.observationMode, 'recorded_only')
    assert.equal(result.clock.compatibleWithRecorderMs, true)
    assert.equal(result.clock.detectedDomain, 'recorder_t_ms')
    assert.equal(result.clock.monotonic, true)

    // 150 keyframes, 15 strikes counted once while retaining both edit and event sources.
    assert.equal(result.counts.keyframes, 150)
    assert.equal(result.counts.rawStrikes.edits, 15)
    assert.equal(result.counts.rawStrikes.events, 15)
    assert.equal(result.counts.dedupedStrikes, 15)

    // Cadence matches documented fixture bounds.
    assert.equal(result.cadence.medianGapMs, 215)
    assert.equal(result.cadence.maxGapMs, 4566)

    // Last strike at 40,801 ms retains both editIndex=14 and eventIndex=75.
    assert.equal(result.timeOrigin.anchorKind, 'strike')
    assert.equal(result.timeOrigin.anchorTMs, 40801)
    assert.equal(result.timeOrigin.anchorStrikeIndex, 14)
    assert.equal(result.timeOrigin.anchorEditIndex, 14)
    assert.equal(result.timeOrigin.anchorEventIndex, 75)
    assert.deepEqual(result.anchor?.sources, { editIndex: 14, eventIndex: 75 })
    assert.equal(result.anchor?.sourceOffsetMs, 0)

    // Adjacent keyframes at 40,726 and 40,993 ms leave 267 ms unobserved; stationary timing control.
    assert.equal(result.bracket.before?.keyframeIndex, 137)
    assert.equal(result.bracket.before?.tMs, 40726)
    assert.equal(result.bracket.before?.relMs, -75)
    assert.equal(result.bracket.after?.keyframeIndex, 138)
    assert.equal(result.bracket.after?.tMs, 40993)
    assert.equal(result.bracket.after?.relMs, 192)
    assert.equal(result.bracket.unobservedGapMs, 267)
    assert.equal(result.bracket.displacementM, 0)
    assert.equal(result.bracket.stationary, true)
    assert.equal(result.bracket.caseRole, 'timing_control_stationary')
    assert.equal(result.bracket.contactTimeMs, null)
    assert.equal(result.bracket.contactTimeStatus, 'unobservable_from_sparse_keyframes')

    // Bounded window contains only nearby evidence + tool event + missing-field audit.
    assert.deepEqual(result.window.evidenceLinks.keyframeIndexRange, [132, 142])
    assert.equal(result.window.edits.length, 1)
    assert.equal(result.window.events.length, 1)
    assert.equal(result.window.events[0]?.eventIndex, 76)
    assert.equal(result.window.events[0]?.kind, 'tool')
    assert.equal(result.window.events[0]?.toolName, 'Big charge')
    assert.ok(result.missingFields.includes('seed'))
    assert.ok(result.missingFields.includes('per_tick_inputs'))
    assert.ok(result.missingFields.includes('contact_events'))

    // Deterministic CLI execution twice yields byte-identical JSON.
    const run1 = runCli([FIXTURE_BLASTS])
    const run2 = runCli([FIXTURE_BLASTS])
    assert.equal(run1.exitCode, 0)
    assert.equal(run2.exitCode, 0)
    assert.equal(run1.stdout, run2.stdout)
    assert.equal(result.rerun.command, `node scripts/gameplay-lab.ts ${FIXTURE_BLASTS}`)
  })

  it('deduplicates simultaneous identical, simultaneous distinct, offset mirror, and event-only strikes correctly', () => {
    // 1. Simultaneous identical strikes at t=40801 must NOT collapse into one.
    const simIdentical = dedupRecordedEdits(
      [
        { t: 40801, op: 'strike', at: [100, 200, 300], radius: 32, spark: true },
        { t: 40801, op: 'strike', at: [100, 200, 300], radius: 32, spark: true },
      ],
      [
        { t: 40801, kind: 'edit:strike', data: { at: [100, 200, 300], radius: 32 } },
        { t: 40801, kind: 'edit:strike', data: { at: [100, 200, 300], radius: 32 } },
      ],
    )
    assert.equal(simIdentical.deduped.length, 2)
    assert.deepEqual(simIdentical.deduped[0]?.sources, { editIndex: 0, eventIndex: 0 })
    assert.deepEqual(simIdentical.deduped[1]?.sources, { editIndex: 1, eventIndex: 1 })

    // 2. Simultaneous distinct strikes with reversed event order pair by identity, not position.
    const simDistinct = dedupRecordedEdits(
      [
        { t: 5000, op: 'strike', at: [1, 2, 3], radius: 16 },
        { t: 5000, op: 'strike', at: [9, 8, 7], radius: 32 },
      ],
      [
        { t: 5000, kind: 'edit:strike', data: { at: [9, 8, 7], radius: 32 } },
        { t: 5000, kind: 'edit:strike', data: { at: [1, 2, 3], radius: 16 } },
      ],
    )
    assert.equal(simDistinct.deduped.length, 2)
    assert.deepEqual(simDistinct.deduped[0]?.sources, { editIndex: 0, eventIndex: 1 })
    assert.deepEqual(simDistinct.deduped[1]?.sources, { editIndex: 1, eventIndex: 0 })

    // 3. Offset mirror (+2 ms clock tick between edits.push and pushEvent) counts once and reports sourceOffsetMs.
    const offsetMirror = dedupRecordedEdits(
      [{ t: 40801, op: 'strike', at: [521386, 340, 663354], radius: 32 }],
      [{ t: 40803, kind: 'edit:strike', data: { at: [521386, 340, 663354], radius: 32 } }],
    )
    assert.equal(offsetMirror.deduped.length, 1)
    assert.deepEqual(offsetMirror.deduped[0]?.sources, { editIndex: 0, eventIndex: 0 })
    assert.equal(offsetMirror.deduped[0]?.editTMs, 40801)
    assert.equal(offsetMirror.deduped[0]?.eventTMs, 40803)
    assert.equal(offsetMirror.deduped[0]?.sourceOffsetMs, 2)

    // 3b. Simultaneous identical strikes where one mirror event ticked +1 ms later.
    const simPlusOffset = dedupRecordedEdits(
      [
        { t: 40801, op: 'strike', at: [100, 200, 300], radius: 32 },
        { t: 40801, op: 'strike', at: [100, 200, 300], radius: 32 },
      ],
      [
        { t: 40801, kind: 'edit:strike', data: { at: [100, 200, 300], radius: 32 } },
        { t: 40802, kind: 'edit:strike', data: { at: [100, 200, 300], radius: 32 } },
      ],
    )
    assert.equal(simPlusOffset.deduped.length, 2)
    assert.deepEqual(simPlusOffset.deduped[0]?.sources, { editIndex: 0, eventIndex: 0 })
    assert.equal(simPlusOffset.deduped[0]?.sourceOffsetMs, 0)
    assert.deepEqual(simPlusOffset.deduped[1]?.sources, { editIndex: 1, eventIndex: 1 })
    assert.equal(simPlusOffset.deduped[1]?.sourceOffsetMs, 1)

    // 4. Rapid repeated strikes 13 ms apart with missing first event must NOT let first edit steal second event.
    const rapidRepeated = dedupRecordedEdits(
      [
        { t: 32755, op: 'strike', at: [521358, 296, 663399], radius: 32 },
        { t: 32768, op: 'strike', at: [521358, 296, 663399], radius: 32 },
        { t: 32781, op: 'strike', at: [521358, 296, 663399], radius: 32 },
      ],
      [
        { t: 32768, kind: 'edit:strike', data: { at: [521358, 296, 663399], radius: 32 } },
        { t: 32781, kind: 'edit:strike', data: { at: [521358, 296, 663399], radius: 32 } },
      ],
    )
    assert.equal(rapidRepeated.deduped.length, 3)
    assert.deepEqual(rapidRepeated.deduped[0]?.sources, { editIndex: 0, eventIndex: null })
    assert.deepEqual(rapidRepeated.deduped[1]?.sources, { editIndex: 1, eventIndex: 0 })
    assert.deepEqual(rapidRepeated.deduped[2]?.sources, { editIndex: 2, eventIndex: 1 })

    // 5. Event-only strike when edits[] was truncated + older event missing data at exact timestamp.
    const eventOnly = dedupRecordedEdits(
      [],
      [{ t: 9000, kind: 'edit:strike', data: { at: [10, 20, 30], radius: 12 } }],
    )
    assert.equal(eventOnly.deduped.length, 1)
    assert.deepEqual(eventOnly.deduped[0]?.sources, { editIndex: null, eventIndex: 0 })

    const olderEventNoData = dedupRecordedEdits(
      [{ t: 9000, op: 'strike', at: [10, 20, 30], radius: 12 }],
      [{ t: 9000, kind: 'edit:strike' }],
    )
    assert.equal(olderEventNoData.deduped.length, 1)
    assert.deepEqual(olderEventNoData.deduped[0]?.sources, { editIndex: 0, eventIndex: 0 })
  })

  it('compares shifted strikes and pinpoints first changed input without hiding timestamp offsets', () => {
    const base = loadReportFile(FIXTURE_BLASTS)

    // Identical traces report identical verdict.
    const same = compareTraces(base, clone(base), {
      baselineFile: FIXTURE_BLASTS,
      candidateFile: FIXTURE_BLASTS,
    })
    assert.equal(same.compatibleClocks, true)
    assert.equal(same.verdict, 'identical')
    assert.equal(same.strikeComparison?.anchorOffsetMs, 0)
    assert.equal(same.strikeComparison?.shiftedStrikes.length, 0)
    assert.equal(same.inputComparison?.firstChangedInput, null)
    assert.equal(same.firstDivergence, null)

    // Shifted last strike (+250 ms, crossing keyframe 138 at 40,993 ms) + single changed input + keyframe clock offset (+35 ms).
    const shifted = clone(base)
    for (const kf of shifted.keyframes!) {
      if (typeof kf.t === 'number') kf.t += 35
      if (typeof kf.clock === 'number') kf.clock = Math.round((kf.clock + 0.035) * 100) / 100
    }
    shifted.keyframes![136]!.input = { held: ['KeyW'], stick: [0, 0] }
    shifted.edits![14]!.t = 41051
    shifted.events![75]!.t = 41051

    const diff = compareTraces(base, shifted, {
      baselineFile: 'base.json',
      candidateFile: 'shifted.json',
    })
    assert.equal(diff.compatibleClocks, true)
    assert.equal(diff.verdict, 'diverged')

    // Strike shift (+250 ms) and bracket crossing are both preserved without hiding offset.
    assert.equal(diff.strikeComparison?.anchorOffsetMs, 250)
    assert.equal(diff.strikeComparison?.anchorBracketShifted, true)
    assert.equal(diff.strikeComparison?.shiftedStrikes.length, 1)
    assert.equal(diff.strikeComparison?.shiftedStrikes[0]?.strikeIndex, 14)
    assert.equal(diff.strikeComparison?.shiftedStrikes[0]?.offsetMs, 250)

    // First changed input is pinpointed at keyframe 136 while retaining the +35 ms keyframe offset.
    assert.equal(diff.inputComparison?.firstChangedInput?.keyframeIndex, 136)
    assert.equal(diff.inputComparison?.firstChangedInput?.baselineTMs, 40421)
    assert.equal(diff.inputComparison?.firstChangedInput?.candidateTMs, 40456)
    assert.equal(diff.inputComparison?.firstChangedInput?.timeOffsetMs, 35)
    assert.deepEqual(diff.inputComparison?.firstChangedInput?.changes, ['held'])
    assert.deepEqual(diff.inputComparison?.firstChangedInput?.candidate?.held, ['KeyW'])
    assert.equal(diff.inputComparison?.firstTimestampShift?.keyframeIndex, 0)
    assert.equal(diff.inputComparison?.firstTimestampShift?.timeOffsetMs, 35)
    assert.equal(diff.contactTimeMs, null)
  })

  it('handles synthetic moving approach honestly and never infers contact time from sparse keyframes', () => {
    const movingA = makeMovingApproachReport()
    const inspected = inspectTrace(movingA, { file: 'moving-a.json' })

    assert.equal(inspected.bracket.stationary, false)
    assert.equal(inspected.bracket.caseRole, 'moving_approach_sparse')
    assert.equal(inspected.bracket.before?.keyframeIndex, 2)
    assert.equal(inspected.bracket.after?.keyframeIndex, 3)
    assert.equal(inspected.bracket.unobservedGapMs, 200)
    assert.ok((inspected.bracket.displacementM ?? 0) > 0.4)
    assert.deepEqual(inspected.bracket.before?.input.held, ['KeyW'])
    assert.equal(inspected.bracket.before?.foot?.speed, 4.8)
    assert.deepEqual(inspected.bracket.after?.input.held, [])
    assert.equal(inspected.bracket.after?.foot?.speed, 0)
    assert.equal(inspected.bracket.contactTimeMs, null)
    assert.equal(inspected.bracket.contactTimeStatus, 'unobservable_from_sparse_keyframes')

    // Compare against a candidate that releases KeyW one keyframe earlier and shifts strike by +80 ms.
    const movingB = makeMovingApproachReport({ releaseAtIndex: 2, strikeTMs: 1130, timeShiftMs: 10 })
    const cmp = compareTraces(movingA, movingB, {
      baselineFile: 'moving-a.json',
      candidateFile: 'moving-b.json',
    })
    assert.equal(cmp.compatibleClocks, true)
    assert.equal(cmp.verdict, 'diverged')
    assert.equal(cmp.strikeComparison?.anchorOffsetMs, 80)
    assert.equal(cmp.inputComparison?.firstChangedInput?.keyframeIndex, 2)
    assert.equal(cmp.inputComparison?.firstChangedInput?.timeOffsetMs, 10)
    assert.deepEqual(cmp.inputComparison?.firstChangedInput?.changes, ['held'])
    assert.equal(cmp.contactTimeMs, null)
  })

  it('refuses fake alignment across incompatible clock sources and domains', () => {
    const base = makeMovingApproachReport()

    // 1. Mismatched declared clock sources (recorder_t_ms vs replay_wall_ms).
    const declaredMismatch = compareTraces(base, clone(base), {
      baselineClockSource: 'recorder_t_ms',
      candidateClockSource: 'replay_wall_ms',
    })
    assert.equal(declaredMismatch.compatibleClocks, false)
    assert.equal(declaredMismatch.verdict, 'incompatible_clocks')
    assert.equal(declaredMismatch.strikeComparison, null)
    assert.equal(declaredMismatch.inputComparison, null)
    assert.ok(declaredMismatch.clockComparison.mismatchReasons.length >= 2)

    // 2. Auto-detected Unix epoch ms vs recorder relative ms.
    const epochTrace = clone(base)
    const epochBase = 1767225600000
    for (const kf of epochTrace.keyframes!) kf.t = epochBase + (kf.t ?? 0)
    for (const ed of epochTrace.edits!) ed.t = epochBase + (ed.t ?? 0)
    for (const ev of epochTrace.events!) ev.t = epochBase + (ev.t ?? 0)
    const epochMismatch = compareTraces(base, epochTrace)
    assert.equal(epochMismatch.compatibleClocks, false)
    assert.equal(epochMismatch.verdict, 'incompatible_clocks')
    assert.equal(epochMismatch.clockComparison.candidate.detectedDomain, 'unix_epoch_ms')

    // 3. Auto-detected seconds scale vs milliseconds.
    const secondsTrace = clone(base)
    for (const kf of secondsTrace.keyframes!) kf.t = (kf.t ?? 0) / 1000
    for (const ed of secondsTrace.edits!) ed.t = (ed.t ?? 0) / 1000
    for (const ev of secondsTrace.events!) ev.t = (ev.t ?? 0) / 1000
    const secMismatch = compareTraces(base, secondsTrace)
    assert.equal(secMismatch.compatibleClocks, false)
    assert.equal(secMismatch.clockComparison.candidate.detectedDomain, 'seconds_scale')

    // 4. Non-monotonic keyframe timestamps.
    const backwards = clone(base)
    backwards.keyframes![3]!.t = 700
    const clockCheck = assessClock(backwards)
    assert.equal(clockCheck.monotonic, false)
    assert.equal(clockCheck.compatibleWithRecorderMs, false)
    assert.equal(clockCheck.firstInversion?.keyframeIndex, 3)
  })

  it('supports older partial reports and flags truncated reports cleanly', () => {
    // Older report: missing version, camera, coreBuild, clock, stick, edits array, summary.
    const olderReport: RecorderReport = {
      sessionId: 'legacy-report-01',
      meta: { build: 'city-1', localRealm: 'sf' },
      keyframes: [
        { t: 1000, mode: 'foot', pose: [10, 2, 30, 0, 0, 75], input: { held: ['KeyW'] } },
        { t: 1220, mode: 'foot', pose: [10, 2, 29, 0, 0, 75], input: { held: [] } },
      ],
      events: [
        { t: 1100, kind: 'edit:strike', data: { at: [100, 20, 285], radius: 20 } },
      ],
    }
    const olderRes = inspectTrace(olderReport)
    assert.equal(olderRes.counts.dedupedStrikes, 1)
    assert.deepEqual(olderRes.anchor?.sources, { editIndex: null, eventIndex: 0 })
    assert.equal(olderRes.bracket.unobservedGapMs, 220)
    assert.equal(olderRes.bracket.contactTimeMs, null)
    assert.ok(olderRes.missingFields.includes('version'))
    assert.ok(olderRes.missingFields.includes('meta.camera'))
    assert.ok(olderRes.missingFields.includes('keyframes.clock'))
    assert.ok(olderRes.missingFields.includes('keyframes.input.stick'))
    assert.ok(olderRes.missingFields.includes('edits'))

    // Truncated report: keyframes cut off before the last strike and summary claims more blasts than recorded.
    const truncated: RecorderReport = {
      version: 1,
      sessionId: 'truncated-mid-strike',
      summary: { frames: 500, blasts: 15 },
      keyframes: [
        { t: 40500, dt: 20, clock: 100.5, mode: 'foot', inputTop: 'afoot', pose: [1, 2, 3, 0, 0, 80], input: { held: [], stick: [0, 0] }, foot: null, ride: null, cars: [], streetRng: null },
      ],
      edits: [
        { t: 38000, op: 'strike', at: [10, 20, 30], radius: 32 },
        { t: 40801, op: 'strike', at: [10, 20, 30], radius: 32 },
      ],
      events: [],
    }
    const truncRes = inspectTrace(truncated)
    assert.equal(truncRes.bracket.caseRole, 'incomplete_bracket')
    assert.equal(truncRes.bracket.before?.tMs, 40500)
    assert.equal(truncRes.bracket.after, null)
    assert.ok(truncRes.missingFields.includes('truncated.missing_blasts(2/15)'))
    assert.ok(truncRes.missingFields.includes('bracket.after_keyframe'))

    // Checked-in unclean-exit fixture has empty keyframes/edits/events.
    const unclean = inspectTrace(loadReportFile(FIXTURE_UNCLEAN), { file: FIXTURE_UNCLEAN })
    assert.equal(unclean.bracket.caseRole, 'no_anchor')
    assert.ok(unclean.missingFields.includes('truncated.keyframes_empty'))
    assert.equal(unclean.bracket.contactTimeMs, null)

    // Corrupt/truncated JSON on disk fails cleanly without leaking raw text.
    const dir = mkdtempSync(join(tmpdir(), 'gameplay-lab-'))
    try {
      const badPath = join(dir, 'truncated.json')
      writeFileSync(badPath, '{"sessionId":"x","feedback":{"message":"PRIVATE_LEAK_TOKEN_999"')
      const cli = runCli([badPath])
      assert.equal(cli.exitCode, 1)
      assert.match(cli.stderr, /Invalid or truncated JSON/)
      assert.ok(!cli.stderr.includes('PRIVATE_LEAK_TOKEN_999'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('strips raw report text, credentials, private data, and safely quotes rerun shell arguments', () => {
    const dirty: RecorderReport = {
      ...makeMovingApproachReport(),
      sessionId: 'Bearer ghp_superSecretToken123456',
      meta: {
        url: 'https://voxels.world/sf?token=SECRET_QUERY_TOKEN',
        search: '?api_key=SECRET_API_KEY',
        build: 'city-4',
        env: { ua: 'PRIVATE_USER_AGENT', email: 'player@example.com' },
        settings: { hour: 12, rain: 0, fog: 0, graphics: 'high', scale: 1, fov: 80, hud: 'wheel' },
      },
      feedback: {
        message: 'RAW_PLAYER_FEEDBACK_DO_NOT_EMIT contact me at alice@example.com',
        category: 'bug',
      },
      events: [
        { t: 1050, kind: 'edit:strike', data: { at: [521250, 280, 663372], radius: 24 } },
        { t: 1060, kind: 'mark', data: { note: 'RAW_EVENT_TEXT_SHOULD_NOT_LEAK', speed: 3.5 } },
      ],
      anomalies: [
        {
          id: 'a-1',
          t: 1070,
          at: '2026-01-01T00:00:01Z',
          kind: 'runtime_error',
          behindLoader: false,
          severity: 'high',
          summary: 'RAW_ANOMALY_STACK_SECRET_TOKEN',
          detail: { stack: 'SECRET_STACK_TRACE' },
        },
      ],
    }

    const weirdPath = "reports/test'file; $(whoami) \"quoted\".json"
    const res = inspectTrace(dirty, { file: weirdPath })
    const serialized = JSON.stringify(res)

    for (const forbidden of [
      'ghp_superSecretToken123456',
      'SECRET_QUERY_TOKEN',
      'SECRET_API_KEY',
      'PRIVATE_USER_AGENT',
      'alice@example.com',
      'RAW_PLAYER_FEEDBACK_DO_NOT_EMIT',
      'RAW_EVENT_TEXT_SHOULD_NOT_LEAK',
      'RAW_ANOMALY_STACK_SECRET_TOKEN',
      'SECRET_STACK_TRACE',
    ]) {
      assert.ok(!serialized.includes(forbidden), `Output leaked forbidden string: ${forbidden}`)
    }

    assert.equal(res.provenance.sessionId, '[redacted]')
    assert.equal(shellQuote(weirdPath), "'reports/test'\\''file; $(whoami) \"quoted\".json'")
    assert.ok(res.rerun.command.includes("'reports/test'\\''file; $(whoami) \"quoted\".json'"))

    // Verify CLI subprocess execution on real fixture works end-to-end (inspect + compare).
    const out = execFileSync(process.execPath, ['scripts/gameplay-lab.ts', FIXTURE_BLASTS, '--text'], {
      encoding: 'utf8',
    })
    assert.match(out, /strikes=15/)
    assert.match(out, /gap=267ms/)
    assert.match(out, /contactTimeMs=null/)

    const cmpCli = runCli([
      FIXTURE_BLASTS,
      FIXTURE_BLASTS,
      '--strike', '14',
      '--before-ms', '500',
      '--after-ms', '500',
      '--baseline-clock', 'recorder_t_ms',
      '--candidate-clock', 'replay_wall_ms',
      '--text',
    ])
    assert.equal(cmpCli.exitCode, 0)
    assert.match(cmpCli.stdout, /verdict=incompatible_clocks/)
    assert.match(cmpCli.stdout, /compatibleClocks=false/)
  })
})

// Match the course producer. At 1 s the controller samples step 60, then
// the blast runs, then step 61 runs. No renderer supplies a field of view.
function courseTrace(length = 150): RecorderReport {
  return {
    scenario: 'breach-approach', clock: 'simulation-ms', shot: 'glass', fps: 60, seed: 1,
    meta: { build: '42b7fac', dirty: false, coreBuild: {
      sha256: '131379b9a5f1', profile: 'release', bytes: 100, rustc: null, wasmOpt: null, optFlags: null,
    } },
    wall: { material: 'glass', nearZ: 3940, farZ: 3937 },
    edits: [{ t: 1000, op: 'strike', at: [700, 523, 3939], radius: 12, spark: false }],
    events: [],
    keyframes: Array.from({ length }, (_, i) => ({
      t: Math.round((i + 1) * 1000 / 60), step: i + 1, mode: 'foot',
      pose: [70, 53, 406 - i / 10, 0, 0],
      input: { held: ['KeyW', 'ShiftLeft'], stick: [0, 0] },
      foot: { at: [700, 513, 4060 - i], speed: 60, yaw: 0, aloft: false, canopy: false },
    })),
  }
}

it('reads the offline controller clock, build, camera and distinct steps bracketing the edit', () => {
  const base = courseTrace()
  const r = inspectTrace(base)
  assert.equal(r.timeOrigin.clockSource, 'simulation-ms')
  assert.equal(r.observationMode, 'offline_simulation')
  assert.equal(r.provenance.coreBuildHash, '131379b9a5f1')
  assert.equal(r.provenance.seed, 1)
  assert.equal(r.bracket.before?.step, 60)
  assert.equal(r.bracket.after?.step, 61)
  assert.equal(r.bracket.unobservedGapMs, 17)
  assert.equal(r.bracket.contactTimeMs, null)
  assert.equal(r.bracket.before?.pose?.length, 5)
  assert.ok(!r.missingFields.includes('per_tick_inputs'))
  assert.ok(!r.missingFields.includes('keyframes.pose'))
  assert.equal(compareTraces(base, clone(base)).verdict, 'identical')
  assert.equal(compareTraces(base, makeMovingApproachReport()).verdict, 'incompatible_clocks')
  assert.equal(compareTraces(base, base, { candidateClockSource: 'recorder_t_ms' }).verdict, 'incompatible_clocks')
  const turn = clone(base)
  turn.keyframes![60]!.pose![3] += 0.05
  assert.equal(compareTraces(base, turn).firstDivergence?.keyframeIndex, 60)
})

it('reports the sampled crossing, end speed and missing ticks without inferring contact', () => {
  const base = courseTrace()
  const stopped = clone(base)
  for (const k of stopped.keyframes!.slice(118)) {
    k.foot!.at[2] = 3942
    k.foot!.speed = 0
  }
  const cmp = compareTraces(base, stopped)
  assert.equal(cmp.baseline.approach?.firstPastFarFaceMs, 2083)
  assert.equal(cmp.baseline.approach?.finalSpeedMps, 6)
  assert.equal(cmp.candidate.approach?.firstPastFarFaceMs, null)
  assert.equal(cmp.candidate.approach?.finalSpeedMps, 0)
  assert.equal(cmp.inputComparison?.firstChangedInput, null)
  assert.equal(cmp.firstDivergence?.keyframeIndex, 118)
  assert.equal(cmp.contactTimeMs, null)
  const missing = clone(base)
  missing.keyframes = missing.keyframes!.filter(k => k.step !== 61)
  assert.ok(inspectTrace(missing).missingFields.includes('per_tick_inputs'))
  assert.equal(compareTraces(missing, missing).verdict, 'incomplete_data')
})

it('accepts the complete four-second brick run and detects a missing tail', () => {
  const brick = { ...courseTrace(240), shot: 'brick' }
  assert.equal(compareTraces(brick, brick).verdict, 'identical')
  assert.equal(compareTraces(brick, { ...brick, keyframes: brick.keyframes!.slice(0, -1) }).verdict, 'incomplete_data')
  assert.equal(compareTraces(courseTrace(240), courseTrace(240)).verdict, 'incomplete_data')
})

it('separates the first fragment, the largest loss and the two speeds at the far face', () => {
  const base = blockedCourse()
  Object.assign(base.firstImpact!, { otherId: 63, material: 'brick', candidateCell: null, speedAfter: 50, speedLost: 20, took: 20 })
  base.solverSteps = Array.from({ length: 91 }, (_, i) => ({
    step: 60 + i, speed: i < 58 ? 70 : i === 58 ? 50 : 10,
    hits: i === 58 ? [{ otherId: 63, closing: 72, fragment: { bornStep: 60, low: [699, 514, 3937], cells: 35, forward: -2, lastWorldStep: 90 } }] : [],
  }))
  const result = inspectTrace(base).approach?.solver
  assert.equal(result?.firstHit?.fragment?.cells, 35)
  assert.equal(result?.firstHit?.fragment?.forwardMps, -0.2)
  assert.equal(result?.firstHit?.closingMps, 7.2)
  assert.equal(result?.largestLoss?.step, 119)
  assert.equal(result?.largestLoss?.speedLostMps, 4)
  assert.deepEqual(result?.largestLoss?.hits, [])
  assert.equal(result?.crossing?.speedMps, 1)
  assert.equal(result?.crossing?.displayMps, 6)
  const different = clone(base)
  different.solverSteps![59].speed = 20
  assert.equal(compareTraces(base, different).firstDivergence?.keyframeIndex, 118)
  const legacy = { ...base, solverSteps: undefined }
  assert.equal(inspectTrace(legacy).approach?.solver, null)
  assert.equal(compareTraces(base, legacy).verdict, 'incomplete_data')
  for (const broken of [base.solverSteps.slice(1), base.solverSteps.slice(0, -1), base.solverSteps.toReversed()]) {
    const bad = { ...base, solverSteps: broken }
    assert.equal(compareTraces(bad, bad).verdict, 'incomplete_data')
    assert.equal(inspectTrace(bad).approach?.solver, null)
  }
  for (const broken of [{ bornStep: 119 }, { lastWorldStep: 118 }, { cells: -3 }, { forward: 'PRIVATE_TEXT' }]) {
    const bad = clone(base)
    Object.assign(bad.solverSteps![58].hits[0].fragment!, broken)
    const result = compareTraces(bad, bad)
    assert.equal(result.verdict, 'incomplete_data')
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TEXT/)
  }
})

it('never reports a match on timestamps alone or invents a sample from an absent timestamp', () => {
  for (const keyframes of [[{ t: 0 }, { t: 5 }], [{}], [null]]) {
    const partial = { keyframes } as RecorderReport
    assert.equal(compareTraces(partial, partial).verdict, 'incomplete_data')
  }
  const truncated = makeMovingApproachReport()
  truncated.keyframes = truncated.keyframes!.slice(0, 3)
  assert.equal(compareTraces(truncated, truncated).verdict, 'incomplete_data')
})

it('does not echo JSON parser excerpts in errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gameplay-error-'))
  try {
    const path = join(dir, 'bad.json')
    writeFileSync(path, 'PRIVATE!!!')
    const result = runCli([path])
    assert.equal(result.exitCode, 1)
    assert.doesNotMatch(result.stderr, /PRIVATE/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('finds a single changed key on the step before the blast, even if the shot also shifts', () => {
  const base = courseTrace()
  const changed = clone(base)
  changed.keyframes![59]!.input!.held = ['KeyW']
  const diff = compareTraces(base, changed)
  assert.equal(diff.firstDivergence?.kind, 'input')
  assert.equal(diff.firstDivergence?.keyframeIndex, 59)
  assert.equal(diff.firstDivergence?.baselineTMs, 1000)
  changed.edits![0]!.at![0] += 54
  assert.equal(compareTraces(base, changed).firstDivergence?.kind, 'input')
})

it('keeps unknown event labels and tool names out of the output', () => {
  const report = makeMovingApproachReport()
  report.events = [{ t: 1050, kind: 'PRIVATE_KIND' }, { t: 1050, kind: 'tool', data: { name: 'PRIVATE_NAME' } }]
  assert.doesNotMatch(JSON.stringify(inspectTrace(report)), /PRIVATE_/)
})

it('reports the earliest changed world edit even when the strike stream matches', () => {
  const original = loadReportFile(FIXTURE_BLASTS)
  for (const op of ['cut', 'ignite', 'place', 'set', 'shoot', 'reset'] as const) {
    const changed = clone(original)
    const at: [number, number, number] = [521300, 300, 663390]
    changed.edits = [...changed.edits!, { t: 30000, op, at, radius: 20 }]
    changed.events = [...changed.events!, { t: 30000, kind: 'edit:' + op, data: { at, radius: 20 } }]
    const diff = compareTraces(original, changed)
    assert.equal(diff.verdict, 'diverged', op)
    assert.equal(diff.firstDivergence?.kind, 'edit')
    assert.equal(diff.firstDivergence?.candidateTMs, 30000)
    assert.match(diff.firstDivergence!.detail, new RegExp(op))
    assert.equal(diff.strikeComparison?.shiftedStrikes.length, 0)
  }
  const base = courseTrace()
  base.edits = [...base.edits!, { t: 500, op: 'shoot', from: [1, 2, 3], speed: [0, 0, -10], kind: 1 }]
  for (const key of ['kind', 'from', 'speed'] as const) {
    const changed = clone(base)
    const shot = changed.edits![1]!
    if (key === 'kind') shot.kind = 2
    else shot[key]![1] += 1
    assert.equal(compareTraces(base, changed).firstDivergence?.candidateTMs, 500, key)
  }
})

it('keeps the sampled crossing and course clock when focusing on a time', () => {
  const base = courseTrace()
  const tMs = 2083
  const whole = inspectTrace(base)
  const focused = inspectTrace(base, { tMs, beforeMs: 50, afterMs: 50 })
  assert.equal(focused.timeOrigin.anchorKind, 'explicit_t_ms')
  assert.equal(focused.anchor, null)
  assert.equal(focused.approach?.firstPastFarFaceMs, tMs)
  assert.deepEqual(focused.approach, whole.approach)
  assert.equal(focused.bracket.caseRole, 'moving_course')
  assert.equal(focused.bracket.contactTimeStatus, 'contact_not_sampled')
  assert.equal(inspectTrace(base, { tMs: 1000 }).bracket.before?.step, 60)
  const diff = compareTraces(base, clone(base), { tMs })
  assert.equal(diff.candidate.approach?.firstPastFarFaceMs, tMs)
  assert.equal(diff.verdict, 'identical')
})

it('treats event-only edits as incomplete, without manufacturing a spark change', () => {
  const recorded = loadReportFile(FIXTURE_BLASTS)
  for (const edits of [undefined, []]) {
    const partial = { ...recorded, edits }
    const diff = compareTraces(recorded, partial)
    assert.equal(diff.verdict, 'incomplete_data')
    assert.equal(diff.firstDivergence, null)
    assert.equal(diff.strikeComparison?.shiftedStrikes.length, 0)
    assert.equal(diff.candidate.counts.dedupedStrikes, 15)
  }
  const changed = clone(recorded)
  changed.edits![0]!.spark = !recorded.edits![0]!.spark
  assert.equal(compareTraces(recorded, changed).strikeComparison?.shiftedStrikes[0]?.status, 'spark_changed')
})

it('includes vehicle orientation even when the camera is unchanged', () => {
  const original = loadReportFile('engine/test/fixtures/sessions/sf-drive-coupe-crashes.json')
  const changed = clone(original)
  const k = changed.keyframes!.findIndex(f => f.ride)
  changed.keyframes![k]!.ride!.rot = [0, 1, 0, 0]
  const tMs = original.keyframes![5]!.t
  assert.equal(compareTraces(original, changed, { tMs }).firstDivergence?.keyframeIndex, k)
})

it('shows build, core, dirty state and clock drift in a text comparison', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gameplay-provenance-'))
  try {
    const other = makeMovingApproachReport()
    const baseline = join(dir, 'baseline.json'), candidate = join(dir, 'candidate.json')
    writeFileSync(baseline, JSON.stringify(other))
    other.meta!.build = 'next-build'
    other.meta!.dirty = true
    other.meta!.coreBuild = courseTrace().meta!.coreBuild
    other.keyframes![1]!.clock! += 3600
    writeFileSync(candidate, JSON.stringify(other))
    const run = runCli([baseline, candidate, '--text'])
    assert.equal(run.exitCode, 0)
    for (const word of ['next-build', '131379b9a5f1', 'dirty', 'clock drift']) assert.ok(run.stdout.includes(word), word)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function blockedCourse(): RecorderReport {
  const course = courseTrace()
  return {
    ...course, shot: 'offset',
    firstImpact: {
      step: 118, t: 1967, at: [700.5, 524.1, 3939.8], otherId: 0, material: 'glass',
      took: 70, pushZ: 1, speedBefore: 70, speedAfter: 0, speedLost: 70,
      runner: { id: 1, size: [4, 14, 3], center: [700, 523, 3941.8], rot: [0, 0, 0, 1], groundedFeet: 1 },
      candidateCell: { at: [700, 524, 3939], material: 'glass' },
    },
  }
}

it('links the first opposing hit to its solver step even outside the selected window', () => {
  const base = blockedCourse()
  const result = inspectTrace(base, { tMs: 1000, afterMs: 20 })
  const impact = result.approach?.firstImpact
  assert.ok(impact)
  assert.equal(impact.keyframeIndex, 117)
  assert.equal(impact.stepEndMs, 1967)
  assert.equal(impact.speedLostMps, 7)
  assert.equal(impact.otherId, 0)
  assert.deepEqual(impact.candidateCell?.at, [700, 524, 3939])
  assert.equal(result.bracket.contactTimeMs, null)
  assert.ok(!result.missingFields.includes('contact_events'))
  const debris = clone(base)
  Object.assign(debris.firstImpact!, { otherId: 59, material: 'brick', candidateCell: null })
  const changed = compareTraces(base, debris)
  assert.equal(changed.verdict, 'diverged')
  assert.equal(changed.firstDivergence?.kind, 'impact')
  assert.equal(changed.firstDivergence?.keyframeIndex, 117)
  assert.equal(changed.firstDivergence?.baselineTMs, 1967)
  assert.equal(changed.candidate.approach?.firstImpact?.otherId, 59)
})

it('describes an unresolved solver material without claiming the runner hit air', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gameplay-material-'))
  try {
    const file = join(dir, 'unknown.json')
    for (const otherId of [0, 59]) for (const material of ['unknown', 'air']) {
      const report = blockedCourse()
      Object.assign(report.firstImpact!, { otherId, material, candidateCell: null })
      assert.equal(inspectTrace(report).approach?.firstImpact?.material, 'unknown')
      writeFileSync(file, JSON.stringify(report))
      const run = runCli([file, '--text'])
      assert.equal(run.exitCode, 0)
      assert.ok(run.stdout.includes((otherId ? 'body 59' : 'standing world') + ' (material unknown)'))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('requires an explicit cell result and only permits a solid candidate for standing hits', () => {
  const base = blockedCourse()
  for (const change of [{ candidateCell: undefined }, { otherId: 59 }, { candidateCell: { at: [700, 524, 3939], material: 'air' } }]) {
    const inconsistent = clone(base)
    Object.assign(inconsistent.firstImpact!, change)
    assert.equal(compareTraces(base, inconsistent).verdict, 'incomplete_data')
  }
})

it('separates an absent probe, a run with no reported hit and inconsistent impact data', () => {
  const legacy = courseTrace()
  const clear = { ...legacy, firstImpact: null }
  assert.equal(compareTraces(legacy, legacy).verdict, 'identical')
  assert.equal(compareTraces(clear, clear).verdict, 'identical')
  assert.equal(compareTraces(clear, legacy).verdict, 'incomplete_data')
  assert.equal(compareTraces(clear, blockedCourse()).firstDivergence?.kind, 'impact')
  for (const bad of [{ t: 1966 }, { step: 500 }, { otherId: 1 }, { material: 'PRIVATE_TEXT' }, { speedLost: 2 }]) {
    const malformed = blockedCourse()
    Object.assign(malformed.firstImpact!, bad)
    const output = compareTraces(malformed, malformed)
    assert.equal(output.verdict, 'incomplete_data')
    assert.ok(output.baseline.missingFields.includes('course.invalid_impact'))
    assert.doesNotMatch(JSON.stringify(output), /PRIVATE_TEXT/)
  }
})
