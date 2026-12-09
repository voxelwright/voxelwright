import assert from 'node:assert/strict'
import test from 'node:test'
import { buildReport, loadRubric, validateRubric } from './release-status.mjs'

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
