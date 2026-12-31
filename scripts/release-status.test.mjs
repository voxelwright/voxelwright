import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildReport, loadLanes, loadRubric, normalizeLaneLabel, renderNextTerminal, validateLanes, validateRubric } from './release-status.ts'

test('release/rubric.json validates cleanly', () => {
  const rubric = loadRubric()
  const errors = validateRubric(rubric)
  assert.deepEqual(errors, [])
  assert.deepEqual(rubric.milestone, { title: 'Voxels.World roadmap', number: 14 })
  assert.equal(rubric.release, rubric.milestone.title)
  assert.equal(loadLanes().milestone, rubric.milestone.title)
  for (const pillar of rubric.pillars) assert.equal(pillar.label, `area:${pillar.id}`)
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
  assert.ok(validateLanes({ milestone: 'Voxels.World roadmap', machines: lanes.machines }).some(e => e.includes('lanes.gpu.label')))
  assert.equal(normalizeLaneLabel('gpu'), 'lane:gpu')
  assert.equal(normalizeLaneLabel('lane:headless'), 'lane:headless')
  assert.equal(normalizeLaneLabel(null), null)
  assert.throws(() => normalizeLaneLabel('invalid'))
})

test('renderNextTerminal formats ready, needs-owner, and blocked queues cleanly', () => {
  const out = renderNextTerminal({
    milestone: { title: 'Voxels.World roadmap', number: 14 },
    filterLabel: 'area:cars',
    filterLane: 'lane:gpu',
    counts: { ready: 1, inProgressOrPr: 1, needsOwner: 1, blocked: 1 },
    ready: [{ number: 947, title: 'Draw textured car', lane: 'gpu', pillars: ['area:cars'] }],
    inProgressOrPr: [{ number: 961, title: 'Mesh cars', lane: 'gpu', pillars: ['area:cars'] }],
    needsOwner: [{ number: 1081, title: 'Starter cars', lane: 'gpu', pillars: ['area:cars'] }],
    blocked: [{ number: 1086, title: 'Intro onboarding', lane: 'gpu', pillars: ['area:intro'] }],
  })
  assert.match(out, /\[area:cars, lane:gpu\]/)
  assert.match(out, /#947\s+\[gpu\] \[area:cars\] Draw textured car/)
  assert.match(out, /#1081\s+Starter cars/)
  assert.match(out, /#1086\s+Intro onboarding/)
})

test('scorecard and filtered queue include older issues beyond the GitHub search limit', (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'roadmap-'))
  t.after(() => rmSync(bin, { recursive: true, force: true }))
  // Mimic gh's result cap and issues sharing a creation second at the page boundary.
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
    const args = process.argv.slice(2)
    const opt = key => args.includes(key) ? args[args.indexOf(key) + 1] : ''
    const search = opt('--search')
    if (opt('--milestone') !== 'Voxels.World roadmap' || !search.includes('sort:created-desc')) process.exit(1)
    const before = search.match(/created:<=([^ ]+)/)?.[1]
    const all = opt('--state') === 'all'
    const issues = Array.from({ length: 1006 }, (_, i) => ({
      number: 1006 - i, title: 'Issue ' + i, url: 'https://example.org/' + i,
      state: i === 1005 ? 'CLOSED' : 'OPEN',
      createdAt: new Date(1700000000000 - Math.floor((i + 1) / 2) * 1000).toISOString(),
      labels: i === 1004 ? [] : [
        { name: i === 2 ? 'area:loop' : 'area:cars' },
        { name: i === 3 ? 'lane:headless' : 'lane:gpu' },
      ],
    }))
    const labels = args.flatMap((a, i) => a === '--label' ? [args[i + 1]] : [])
    const matches = issues.filter(i =>
      (all || (search.includes('-is:blocked') && i.state === 'OPEN')) &&
      labels.every(label => i.labels.some(l => l.name === label)) &&
      (!before || i.createdAt <= before))
    console.log(JSON.stringify(matches.slice(0, Math.min(1000, Number(opt('--limit'))))))
  `, { mode: 0o755 })
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('./release-status.ts', import.meta.url)), '--json', ...args,
  ], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }))
  const report = cli()
  assert.equal(report.github.openCount, 1005)
  assert.equal(report.github.closedCount, 1)
  assert.deepEqual(report.unlabeledOpen.map(i => i.number), [2])
  assert.equal(report.pillars.find(p => p.id === 'cars').closedIssueCount, 1)
  const queue = cli('--next', '--label', 'area:cars', '--lane', 'gpu')
  assert.equal(queue.counts.ready, 1002)
  assert.equal(new Set(queue.ready.map(i => i.number)).size, 1002)
  assert.equal(queue.ready.at(-1).number, 3)
  assert.deepEqual(queue.ready.at(-1).pillars, ['area:cars'])
})
