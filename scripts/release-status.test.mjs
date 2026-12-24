import assert from 'node:assert/strict'
import test from 'node:test'
import { buildReport, loadLanes, loadRubric, normalizeLaneLabel, renderNextTerminal, sortReadyIssues, validateLanes, validateRubric } from './release-status.mjs'

test('release/rubric.json validates cleanly', () => {
  const rubric = loadRubric()
  const errors = validateRubric(rubric)
  assert.deepEqual(errors, [])
  assert.equal(rubric.milestone.title, 'Public Release 1')
  assert.ok(rubric.pillars.length >= 10)
})

test('the public signoff watches the single-player entry guards', () => {
  const { watchedPaths } = loadRubric().pillars.find((pillar) => pillar.id === 'public')
  for (const path of ['games/voxels-world/places/sf/main/boot.ts', 'games/voxels-world/places/sf/main/racing-boot.ts', 'engine/page/local.ts']) {
    assert.ok(watchedPaths.includes(path), `${path} must invalidate a stale public signoff`)
  }
})

test('buildReport offline produces consistent pillar and device summary', () => {
  const rubric = loadRubric()
  const report = buildReport(rubric, { offline: true })
  assert.equal(report.pillars.length, rubric.pillars.length)
  assert.equal(report.devices.length, 3)
  assert.equal(report.summary.totalPillars, rubric.pillars.length)
  assert.ok(report.summary.rubricPct >= 0 && report.summary.rubricPct <= 100)
})

test('release/lanes.json validates cleanly and normalizeLaneLabel handles aliases', () => {
  const lanes = loadLanes()
  assert.deepEqual(validateLanes(lanes), [])
  // The owner's MacBook (2026-12-14) and steamdeck (2026-12-18) are retired as development hosts: only knz-omarchy runs local jobs.
  const ids = lanes.machines.map((m) => m.id)
  assert.deepEqual(ids, ['knz-omarchy'])
  for (const [issue, id] of Object.entries(lanes.machineAffinity)) assert.ok(ids.includes(id), `issue ${issue} is pinned to ${id}, which is not a listed machine`)
  assert.ok(validateLanes(null).length > 0)
  assert.ok(validateLanes({ milestone: 'Public Release 1', machines: lanes.machines }).some(e => e.includes('lanes.gpu.label')))
  assert.equal(normalizeLaneLabel('gpu'), 'lane:gpu')
  assert.equal(normalizeLaneLabel('lane:headless'), 'lane:headless')
  assert.equal(normalizeLaneLabel(null), null)
  assert.throws(() => normalizeLaneLabel('invalid'))
})

test('renderNextTerminal formats ready, needs-owner, and blocked queues cleanly', () => {
  const out = renderNextTerminal({
    milestone: { title: 'Public Release 1', number: 14 },
    filterLabel: 'v1:cars',
    filterLane: 'lane:gpu',
    counts: { ready: 1, inProgressOrPr: 1, needsOwner: 1, blocked: 1 },
    ready: [{ number: 947, title: 'Draw textured car', lane: 'gpu', pillars: ['v1:cars'] }],
    inProgressOrPr: [{ number: 961, title: 'Mesh cars', lane: 'gpu', pillars: ['v1:cars'] }],
    needsOwner: [{ number: 1081, title: 'Starter cars', lane: 'gpu', pillars: ['v1:cars'] }],
    blocked: [{ number: 1086, title: 'Intro onboarding', lane: 'gpu', pillars: ['v1:intro'] }],
  })
  assert.match(out, /\[v1:cars, lane:gpu\]/)
  assert.match(out, /#947\s+\[gpu\] \[v1:cars\] Draw textured car/)
  assert.match(out, /#1081\s+Starter cars/)
  assert.match(out, /#1086\s+Intro onboarding/)
})

test('sortReadyIssues prioritizes manual override, unblock fan-out, pillar gap, and bugs', () => {
  const rubric = {
    pillars: [
      { label: 'v1:perf', currentLevel: 'L1', targetLevel: 'L3', subchecks: [{ done: false }, { done: false }, { done: true }] },
      { label: 'v1:sound', currentLevel: 'L1', targetLevel: 'L2', subchecks: [{ done: false }] },
      { label: 'v1:cars', currentLevel: 'L1', targetLevel: 'L3', subchecks: [{ done: false }, { done: true }] },
    ],
  }
  const issues = [
    { number: 100, title: 'Normal sound', labels: [{ name: 'v1:sound' }] },
    { number: 101, title: 'Normal cars', labels: [{ name: 'v1:cars' }] },
    { number: 102, title: 'Perf feature', labels: [{ name: 'v1:perf' }] },
    { number: 103, title: 'Perf bug', labels: [{ name: 'v1:perf' }, { name: 'bug' }] },
    { number: 104, title: 'Unblocker', labels: [{ name: 'v1:sound' }] },
    { number: 105, title: 'Manual P1', labels: [{ name: 'v1:sound' }, { name: 'priority:p1' }] },
    { number: 106, title: 'Manual P0', labels: [{ name: 'v1:sound' }, { name: 'priority:p0' }] },
  ]
  const blockingCounts = new Map([[104, 3], [101, 1]])
  const sorted = sortReadyIssues(issues, rubric, blockingCounts).map(r => r.issue.number)
  assert.deepEqual(sorted, [106, 105, 104, 101, 103, 102, 100])
})
