import assert from 'node:assert/strict'
import test from 'node:test'
import { buildReport, loadRubric, renderNextTerminal, validateRubric } from './release-status.mjs'

test('release/rubric.json validates cleanly', () => {
  const rubric = loadRubric()
  const errors = validateRubric(rubric)
  assert.deepEqual(errors, [])
  assert.equal(rubric.milestone.title, 'Public Release 1')
  assert.ok(rubric.pillars.length >= 10)
})

test('buildReport offline produces consistent pillar and device summary', () => {
  const rubric = loadRubric()
  const report = buildReport(rubric, { offline: true })
  assert.equal(report.pillars.length, rubric.pillars.length)
  assert.equal(report.devices.length, 3)
  assert.equal(report.summary.totalPillars, rubric.pillars.length)
  assert.ok(report.summary.rubricPct >= 0 && report.summary.rubricPct <= 100)
})

test('renderNextTerminal formats ready, needs-owner, and blocked queues cleanly', () => {
  const out = renderNextTerminal({
    milestone: { title: 'Public Release 1', number: 14 },
    filterLabel: 'v1:cars',
    counts: { ready: 1, inProgressOrPr: 1, needsOwner: 1, blocked: 1 },
    ready: [{ number: 947, title: 'Draw textured car', pillars: ['v1:cars'] }],
    inProgressOrPr: [{ number: 961, title: 'Mesh cars', pillars: ['v1:cars'] }],
    needsOwner: [{ number: 1081, title: 'Starter cars', pillars: ['v1:cars'] }],
    blocked: [{ number: 1086, title: 'Intro onboarding', pillars: ['v1:intro'] }],
  })
  assert.match(out, /#947\s+\[v1:cars\] Draw textured car/)
  assert.match(out, /#1081\s+Starter cars/)
  assert.match(out, /#1086\s+Intro onboarding/)
})
