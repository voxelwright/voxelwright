#!/usr/bin/env node
// Live Launch Readiness Scorecard for Public Release 1.
// Combines release/rubric.json, git staleness checks on sign-offs, and open GitHub issues
// in the "Public Release 1" milestone so progress is never tracked on vibes alone.
//
//   node scripts/release-status.mjs                 terminal scorecard (queries gh if available)
//   node scripts/release-status.mjs --next          list unblocked, unclaimed v1 issues ready for agents to pick up
//   node scripts/release-status.mjs --next --label v1:perf   filter --next to one pillar label
//   node scripts/release-status.mjs --next --lane headless   filter --next to lane:headless or lane:gpu
//   node scripts/release-status.mjs --offline       skip gh CLI queries
//   node scripts/release-status.mjs --json          machine-readable JSON summary (works with --next too)
//   node scripts/release-status.mjs --html [file]   write standalone HTML dashboard (default: release/status.html)
//   node scripts/release-status.mjs --snapshot      append a dated entry to release/history.jsonl
//   node scripts/release-status.mjs --check         validate release/rubric.json and release/lanes.json

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RUBRIC_PATH = resolve(ROOT, 'release/rubric.json')
const LANES_PATH = resolve(ROOT, 'release/lanes.json')
const HISTORY_PATH = resolve(ROOT, 'release/history.jsonl')
const LEVEL_NUM = { L0: 0, L1: 1, L2: 2, L3: 3, L4: 4 }

function run(cmd, args, cwd = ROOT) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

export function loadRubric(path = RUBRIC_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function loadLanes(path = LANES_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function normalizeLaneLabel(lane) {
  if (!lane) return null
  const clean = String(lane).trim().toLowerCase()
  if (clean === 'gpu' || clean === 'lane:gpu') return 'lane:gpu'
  if (clean === 'headless' || clean === 'lane:headless') return 'lane:headless'
  throw new Error(`invalid --lane value "${lane}" (expected gpu or headless)`)
}

export function validateLanes(lanes) {
  const errors = []
  if (!lanes || typeof lanes !== 'object') return ['lanes config must be an object']
  if (!lanes.milestone) errors.push('lanes.json missing milestone')
  if (!lanes.lanes || typeof lanes.lanes !== 'object' || !lanes.lanes.gpu?.label || !lanes.lanes.headless?.label) {
    errors.push('lanes.json must define lanes.gpu.label and lanes.headless.label')
  }
  if (!Array.isArray(lanes.machines) || lanes.machines.length === 0) errors.push('lanes.json machines must be a non-empty array')
  for (const m of lanes.machines ?? []) {
    if (!m.id || !m.environmentId) errors.push(`machine missing id/environmentId: ${JSON.stringify(m)}`)
    if (typeof m.slots?.gpu !== 'number' || m.slots.gpu < 0) errors.push(`${m.id}: invalid slots.gpu`)
    if (typeof m.slots?.headless !== 'number' || m.slots.headless < 0) errors.push(`${m.id}: invalid slots.headless`)
  }
  return errors
}

export function validateRubric(rubric, root = ROOT) {
  const errors = []
  if (!rubric || typeof rubric !== 'object') return ['rubric must be an object']
  if (!rubric.milestone?.title) errors.push('missing milestone.title')
  if (!Array.isArray(rubric.pillars) || rubric.pillars.length === 0) errors.push('pillars must be a non-empty array')
  const seen = new Set()
  for (const p of rubric.pillars ?? []) {
    if (!p.id) errors.push('pillar missing id')
    if (seen.has(p.id)) errors.push(`duplicate pillar id: ${p.id}`)
    seen.add(p.id)
    if (!(p.currentLevel in LEVEL_NUM)) errors.push(`${p.id}: invalid currentLevel ${p.currentLevel}`)
    if (!(p.targetLevel in LEVEL_NUM)) errors.push(`${p.id}: invalid targetLevel ${p.targetLevel}`)
    if (!p.label || !p.label.startsWith('v1:')) errors.push(`${p.id}: label should start with v1:`)
    for (const wp of p.watchedPaths ?? []) {
      const full = resolve(root, wp)
      if (!existsSync(full)) errors.push(`${p.id}: watchedPath does not exist: ${wp}`)
    }
  }
  return errors
}

function getHeadSha(root = ROOT) {
  try {
    return run('git', ['rev-parse', '--short', 'HEAD'], root)
  } catch {
    return 'unknown'
  }
}

export function checkSignoffStaleness(signoff, watchedPaths, root = ROOT) {
  if (!signoff?.commit) return { state: 'unverified', commitsSince: null }
  if (!watchedPaths?.length) return { state: 'fresh', commitsSince: 0 }
  try {
    const out = run('git', ['rev-list', '--count', `${signoff.commit}..HEAD`, '--', ...watchedPaths], root)
    const n = Number.parseInt(out, 10)
    if (Number.isNaN(n)) return { state: 'unknown', commitsSince: null }
    return { state: n > 0 ? 'stale' : 'fresh', commitsSince: n }
  } catch {
    return { state: 'unknown', commitsSince: null }
  }
}

function fetchMilestoneIssues(milestoneTitle, root = ROOT) {
  try {
    const raw = run('gh', [
      'issue', 'list',
      '--state', 'all',
      '--milestone', milestoneTitle,
      '--limit', '200',
      '--json', 'number,title,state,labels,url,updatedAt',
    ], root)
    return { ok: true, issues: JSON.parse(raw) }
  } catch (err) {
    return { ok: false, issues: [], error: err?.message?.split('\n')[0] || 'gh unavailable' }
  }
}

function fetchSearchIssues(milestoneTitle, searchQuery, labels = [], root = ROOT) {
  const args = [
    'issue', 'list',
    '--milestone', milestoneTitle,
    '--search', searchQuery,
    '--limit', '100',
    '--json', 'number,title,labels,url,updatedAt',
  ]
  for (const l of labels) {
    if (l) args.push('--label', l)
  }
  const raw = run('gh', args, root)
  return JSON.parse(raw)
}

function fetchBlockingCounts(milestoneNumber, root = ROOT) {
  const counts = new Map()
  if (!milestoneNumber) return counts
  try {
    let cursor = null
    for (let page = 0; page < 10; page++) {
      const afterArg = cursor ? `, after: "${cursor}"` : ''
      const query = `query { repository(owner:"voxelwright", name:"voxelwright") { milestone(number:${Number(milestoneNumber)}) { issues(states:[OPEN], first:100${afterArg}) { pageInfo { hasNextPage endCursor } nodes { number blockedBy(first:25) { nodes { number state } } } } } } }`
      const raw = run('gh', ['api', 'graphql', '-f', `query=${query}`], root)
      const data = JSON.parse(raw)?.data?.repository?.milestone?.issues
      if (!data) break
      for (const issue of data.nodes ?? []) {
        for (const blocker of issue.blockedBy?.nodes ?? []) {
          if (blocker.state === 'OPEN') {
            counts.set(blocker.number, (counts.get(blocker.number) ?? 0) + 1)
          }
        }
      }
      if (!data.pageInfo?.hasNextPage || !data.pageInfo?.endCursor) break
      cursor = data.pageInfo.endCursor
    }
  } catch {
    return counts
  }
  return counts
}

export function scoreIssuePriority(issue, rubric, blockingCounts = new Map()) {
  const names = (issue.labels ?? []).map(l => typeof l === 'string' ? l : l.name)
  const manualPriority = names.includes('priority:p0') ? 2 : names.includes('priority:p1') ? 1 : 0
  const blockingCount = blockingCounts.get(issue.number) ?? 0
  let pillarGap = 0
  let incompleteSubchecks = 0
  for (const pillar of rubric?.pillars ?? []) {
    if (!names.includes(pillar.label)) continue
    const cur = LEVEL_NUM[pillar.currentLevel] ?? 0
    const tgt = LEVEL_NUM[pillar.targetLevel] ?? 3
    const gap = Math.max(0, tgt - cur)
    const incomplete = (pillar.subchecks ?? []).filter(s => !s.done).length
    if (gap > pillarGap || (gap === pillarGap && incomplete > incompleteSubchecks)) {
      pillarGap = gap
      incompleteSubchecks = incomplete
    }
  }
  const isBug = names.includes('bug') ? 1 : 0
  return { manualPriority, blockingCount, pillarGap, incompleteSubchecks, isBug }
}

export function sortReadyIssues(issues, rubric, blockingCounts = new Map()) {
  return [...issues]
    .map(issue => ({
      issue,
      priority: scoreIssuePriority(issue, rubric, blockingCounts),
    }))
    .sort((a, b) => {
      if (b.priority.manualPriority !== a.priority.manualPriority) {
        return b.priority.manualPriority - a.priority.manualPriority
      }
      if (b.priority.blockingCount !== a.priority.blockingCount) {
        return b.priority.blockingCount - a.priority.blockingCount
      }
      if (b.priority.pillarGap !== a.priority.pillarGap) {
        return b.priority.pillarGap - a.priority.pillarGap
      }
      if (b.priority.incompleteSubchecks !== a.priority.incompleteSubchecks) {
        return b.priority.incompleteSubchecks - a.priority.incompleteSubchecks
      }
      if (b.priority.isBug !== a.priority.isBug) {
        return b.priority.isBug - a.priority.isBug
      }
      return a.issue.number - b.issue.number
    })
}

export function buildNextQueue(rubric, { label = null, lane = null, root = ROOT } = {}) {
  const m = rubric.milestone.title
  const laneLabel = normalizeLaneLabel(lane)
  const labels = [label, laneLabel].filter(Boolean)
  const ready = fetchSearchIssues(m, 'is:open -is:blocked -linked:pr -label:in-progress -label:needs-owner', labels, root)
  const blocked = fetchSearchIssues(m, 'is:open is:blocked', labels, root)
  const needsOwner = fetchSearchIssues(m, 'is:open label:needs-owner', labels, root)
  const inProgress = fetchSearchIssues(m, 'is:open label:in-progress', labels, root)
  const linkedPr = fetchSearchIssues(m, 'is:open linked:pr', labels, root)
  const blockingCounts = fetchBlockingCounts(rubric.milestone?.number, root)
  const activeMap = new Map()
  for (const i of [...inProgress, ...linkedPr]) activeMap.set(i.number, i)
  const slim = (list, priorityByNumber = null) => list.map(i => {
    const names = (i.labels ?? []).map(l => l.name)
    const entry = {
      number: i.number,
      title: i.title,
      url: i.url,
      lane: names.includes('lane:gpu') ? 'gpu' : names.includes('lane:headless') ? 'headless' : null,
      pillars: names.filter(n => n.startsWith('v1:')),
      labels: names,
    }
    if (priorityByNumber?.has(i.number)) {
      entry.priority = priorityByNumber.get(i.number)
    }
    return entry
  })
  const sortedReady = sortReadyIssues(ready, rubric, blockingCounts)
  const priorityByNumber = new Map(sortedReady.map(r => [r.issue.number, r.priority]))
  return {
    generatedAt: new Date().toISOString(),
    milestone: rubric.milestone,
    filterLabel: label,
    filterLane: laneLabel,
    counts: {
      ready: ready.length,
      inProgressOrPr: activeMap.size,
      needsOwner: needsOwner.length,
      blocked: blocked.length,
    },
    ready: slim(sortedReady.map(r => r.issue), priorityByNumber),
    inProgressOrPr: slim([...activeMap.values()]),
    needsOwner: slim(needsOwner),
    blocked: slim(blocked),
  }
}

export function renderNextTerminal(queue) {
  const lines = []
  const scopes = [queue.filterLabel, queue.filterLane].filter(Boolean)
  const scope = scopes.length ? ` [${scopes.join(', ')}]` : ''
  lines.push(`\nVOXELWRIGHT — Next Unblocked Tasks (${queue.milestone.title}${scope})`)
  lines.push(`Ready: ${queue.counts.ready} | In Progress/PR: ${queue.counts.inProgressOrPr} | Needs Owner: ${queue.counts.needsOwner} | Blocked: ${queue.counts.blocked}`)
  lines.push('')
  if (!queue.ready.length) {
    lines.push('No unclaimed, unblocked tasks match right now.')
  } else {
    lines.push('Ready to claim (add `in-progress` label when starting):')
    for (const i of queue.ready) {
      const laneTag = i.lane ? `[${i.lane}] ` : ''
      const tags = i.pillars.length ? `[${i.pillars.join(',')}] ` : ''
      const prioTag = i.priority?.manualPriority === 2 ? '[P0] ' : i.priority?.manualPriority === 1 ? '[P1] ' : ''
      const unblockTag = i.priority?.blockingCount > 0 ? `(unblocks:${i.priority.blockingCount}) ` : ''
      lines.push(`  #${i.number}  ${prioTag}${laneTag}${tags}${unblockTag}${i.title}`)
    }
  }
  if (queue.needsOwner.length) {
    lines.push('\nWaiting on owner (`needs-owner`):')
    for (const i of queue.needsOwner) lines.push(`  #${i.number}  ${i.title}`)
  }
  if (queue.blocked.length) {
    lines.push('\nBlocked by GitHub dependencies (`is:blocked`):')
    for (const i of queue.blocked) lines.push(`  #${i.number}  ${i.title}`)
  }
  lines.push('')
  return lines.join('\n')
}

export function buildReport(rubric, { offline = false, root = ROOT } = {}) {
  const head = getHeadSha(root)
  const gh = offline ? { ok: false, issues: [], error: 'offline mode' } : fetchMilestoneIssues(rubric.milestone.title, root)
  const openIssues = gh.issues.filter(i => i.state === 'OPEN')
  const closedIssues = gh.issues.filter(i => i.state === 'CLOSED')

  const pillars = rubric.pillars.map(p => {
    const cur = LEVEL_NUM[p.currentLevel] ?? 0
    const tgt = LEVEL_NUM[p.targetLevel] ?? 3
    const matchedOpen = openIssues.filter(i => (i.labels ?? []).some(l => l.name === p.label))
    const matchedClosed = closedIssues.filter(i => (i.labels ?? []).some(l => l.name === p.label))
    const latestSignoff = (p.signoffs ?? []).at(-1) ?? null
    const staleness = checkSignoffStaleness(latestSignoff, p.watchedPaths, root)
    const subchecks = p.subchecks ?? []
    const subDone = subchecks.filter(s => s.done).length
    const effectiveReady = cur >= tgt && staleness.state === 'fresh' && matchedOpen.length === 0
    return {
      id: p.id,
      name: p.name,
      label: p.label,
      currentLevel: p.currentLevel,
      targetLevel: p.targetLevel,
      gap: Math.max(0, tgt - cur),
      subchecksDone: subDone,
      subchecksTotal: subchecks.length,
      openIssues: matchedOpen.map(i => ({ number: i.number, title: i.title, url: i.url })),
      closedIssueCount: matchedClosed.length,
      signoff: latestSignoff,
      staleness,
      effectiveReady,
      gates: p.gates ?? [],
      summary: p.summary,
    }
  })

  const unlabeledOpen = openIssues.filter(i => !(i.labels ?? []).some(l => l.name.startsWith('v1:')))
  const totalTargetPoints = pillars.reduce((a, p) => a + (LEVEL_NUM[p.targetLevel] ?? 0), 0)
  const totalCurrentPoints = pillars.reduce((a, p) => a + Math.min(LEVEL_NUM[p.currentLevel] ?? 0, LEVEL_NUM[p.targetLevel] ?? 0), 0)
  const readyPillars = pillars.filter(p => p.effectiveReady).length

  return {
    generatedAt: new Date().toISOString(),
    head,
    release: rubric.release,
    milestone: rubric.milestone,
    github: { ok: gh.ok, error: gh.error ?? null, openCount: openIssues.length, closedCount: closedIssues.length, unlabeledOpenCount: unlabeledOpen.length },
    summary: {
      readyPillars,
      totalPillars: pillars.length,
      rubricPoints: totalCurrentPoints,
      rubricTargetPoints: totalTargetPoints,
      rubricPct: totalTargetPoints ? Math.round((totalCurrentPoints / totalTargetPoints) * 100) : 0,
    },
    devices: rubric.devices ?? [],
    pillars,
    unlabeledOpen: unlabeledOpen.map(i => ({ number: i.number, title: i.title, url: i.url })),
  }
}

function pad(str, n) {
  const s = String(str)
  return s.length >= n ? s.slice(0, n - 1) + '…' : s + ' '.repeat(n - s.length)
}

function renderTerminal(report) {
  const lines = []
  lines.push(`\nVOXELWRIGHT — ${report.release} Readiness (${report.head})`)
  lines.push(`Milestone #${report.milestone.number} (${report.milestone.title}) | Rubric: ${report.summary.rubricPoints}/${report.summary.rubricTargetPoints} (${report.summary.rubricPct}%) | Launch-Ready Pillars: ${report.summary.readyPillars}/${report.summary.totalPillars}`)
  if (report.github.ok) {
    lines.push(`GitHub Milestone: ${report.github.openCount} open, ${report.github.closedCount} closed${report.github.unlabeledOpenCount ? ` (${report.github.unlabeledOpenCount} missing v1:* label)` : ''}`)
  } else {
    lines.push(`GitHub Milestone: unavailable (${report.github.error})`)
  }
  lines.push('')
  lines.push(
    pad('Pillar', 34) +
    pad('Level', 9) +
    pad('Checks', 9) +
    pad('Open', 7) +
    pad('Sign-off', 16) +
    'Label'
  )
  lines.push('-'.repeat(86))
  for (const p of report.pillars) {
    const lvl = `${p.currentLevel}/${p.targetLevel}`
    const chk = `${p.subchecksDone}/${p.subchecksTotal}`
    const open = report.github.ok ? String(p.openIssues.length) : '-'
    const sig = p.staleness.state === 'fresh'
      ? `fresh (${p.signoff.commit})`
      : p.staleness.state === 'stale'
        ? `STALE (+${p.staleness.commitsSince})`
        : 'unverified'
    lines.push(pad(p.name, 34) + pad(lvl, 9) + pad(chk, 9) + pad(open, 7) + pad(sig, 16) + p.label)
  }

  lines.push('\nTarget Hardware Matrix:')
  lines.push(pad('Device', 28) + pad('Cold Load', 13) + pad('Warm Load', 13) + pad('Play Gate', 13) + 'Controls')
  lines.push('-'.repeat(80))
  for (const d of report.devices) {
    lines.push(
      pad(d.name, 28) +
      pad(d.coldLoadStatus, 13) +
      pad(d.warmLoadStatus, 13) +
      pad(d.playGateStatus, 13) +
      d.controlsStatus
    )
  }

  if (report.github.ok && report.github.openCount > 0) {
    lines.push('\nOpen Milestone Blockers by Pillar:')
    for (const p of report.pillars) {
      if (!p.openIssues.length) continue
      const list = p.openIssues.map(i => `#${i.number}`).join(', ')
      lines.push(`  ${p.label.padEnd(10)} (${p.openIssues.length}): ${list}`)
    }
    if (report.unlabeledOpen.length) {
      lines.push(`  unlabeled  (${report.unlabeledOpen.length}): ${report.unlabeledOpen.map(i => `#${i.number}`).join(', ')}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function renderHtml(report) {
  const rows = report.pillars.map(p => {
    const pct = Math.round(((LEVEL_NUM[p.currentLevel] ?? 0) / (LEVEL_NUM[p.targetLevel] ?? 1)) * 100)
    const sigBadge = p.staleness.state === 'fresh'
      ? `<span class="badge ok">Fresh (${esc(p.signoff.commit)})</span>`
      : p.staleness.state === 'stale'
        ? `<span class="badge warn">STALE (+${p.staleness.commitsSince} commits)</span>`
        : `<span class="badge muted">Unverified</span>`
    const issues = p.openIssues.length
      ? p.openIssues.map(i => `<a href="${esc(i.url)}" target="_blank">#${i.number}</a>`).join(' ')
      : '<span class="muted">0</span>'
    return `<tr>
      <td><strong>${esc(p.name)}</strong><div class="sub">${esc(p.summary)}</div></td>
      <td><span class="mono">${esc(p.currentLevel)} / ${esc(p.targetLevel)}</span><div class="bar"><div style="width:${Math.min(100, pct)}%"></div></div></td>
      <td class="mono">${p.subchecksDone}/${p.subchecksTotal}</td>
      <td>${sigBadge}</td>
      <td class="mono">${issues}</td>
    </tr>`
  }).join('\n')

  const devRows = report.devices.map(d => `<tr>
    <td><strong>${esc(d.name)}</strong></td>
    <td><span class="badge muted">${esc(d.coldLoadStatus)}</span></td>
    <td><span class="badge muted">${esc(d.warmLoadStatus)}</span></td>
    <td><span class="badge muted">${esc(d.playGateStatus)}</span></td>
    <td><span class="badge muted">${esc(d.controlsStatus)}</span></td>
  </tr>`).join('\n')

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(report.release)} — Readiness Scorecard</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 28px; font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; background: #0d1117; color: #e6edf3; }
  h1 { margin: 0 0 6px; font-size: 22px; }
  h2 { margin: 28px 0 10px; font-size: 16px; color: #9ecbff; }
  .meta { color: #8b949e; margin-bottom: 18px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 22px; }
  .kpi { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 12px 14px; }
  .kpi .v { font-size: 22px; font-weight: 700; }
  .kpi .l { font-size: 12px; color: #8b949e; }
  table { width: 100%; border-collapse: collapse; background: #161b22; border: 1px solid #30363d; border-radius: 8px; overflow: hidden; }
  th, td { padding: 10px 12px; border-bottom: 1px solid #21262d; text-align: left; vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #8b949e; background: #12171e; }
  .sub { font-size: 12px; color: #8b949e; margin-top: 2px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .bar { height: 6px; background: #21262d; border-radius: 99px; margin-top: 6px; overflow: hidden; width: 90px; }
  .bar > div { height: 100%; background: #58a6ff; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 99px; font-size: 12px; font-weight: 600; }
  .badge.ok { background: #123622; color: #3fb950; }
  .badge.warn { background: #3b2608; color: #d29922; }
  .badge.muted { background: #21262d; color: #8b949e; }
  a { color: #58a6ff; text-decoration: none; }
  a:hover { text-decoration: underline; }
</style></head><body>
  <h1>Voxelwright — ${esc(report.release)} Readiness</h1>
  <div class="meta">Commit <span class="mono">${esc(report.head)}</span> · Generated ${esc(report.generatedAt)} · Milestone #${report.milestone.number}</div>
  <div class="kpis">
    <div class="kpi"><div class="v">${report.summary.rubricPct}%</div><div class="l">Rubric Maturity (${report.summary.rubricPoints}/${report.summary.rubricTargetPoints})</div></div>
    <div class="kpi"><div class="v">${report.summary.readyPillars}/${report.summary.totalPillars}</div><div class="l">Launch-Ready Pillars</div></div>
    <div class="kpi"><div class="v">${report.github.ok ? report.github.openCount : '—'}</div><div class="l">Open v1 Milestone Issues</div></div>
    <div class="kpi"><div class="v">${report.github.ok ? report.github.closedCount : '—'}</div><div class="l">Closed v1 Milestone Issues</div></div>
  </div>
  <h2>Pillar Readiness</h2>
  <table><thead><tr><th>Pillar</th><th>Level</th><th>Subchecks</th><th>Sign-off</th><th>Open Issues</th></tr></thead><tbody>${rows}</tbody></table>
  <h2>Target Hardware Matrix</h2>
  <table><thead><tr><th>Device</th><th>Cold Load</th><th>Warm Load</th><th>Play Gate</th><th>Controls</th></tr></thead><tbody>${devRows}</tbody></table>
</body></html>`
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const has = f => args.includes(f)
  const opt = f => {
    const i = args.indexOf(f)
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null
  }

  const rubric = loadRubric()
  if (has('--check')) {
    const errors = validateRubric(rubric)
    const hasLanes = existsSync(LANES_PATH)
    const lanes = hasLanes ? loadLanes() : null
    if (hasLanes) errors.push(...validateLanes(lanes))
    if (errors.length) {
      console.error('release config validation failed:\n' + errors.map(e => `  - ${e}`).join('\n'))
      process.exit(1)
    }
    const machineCount = lanes?.machines?.length ?? 0
    console.log(`OK: release/rubric.json & release/lanes.json valid (${rubric.pillars.length} pillars, ${rubric.devices.length} devices, ${machineCount} dispatch machines)`)
    process.exit(0)
  }

  if (has('--next')) {
    const queue = buildNextQueue(rubric, { label: opt('--label'), lane: opt('--lane') })
    if (has('--json')) console.log(JSON.stringify(queue, null, 2))
    else console.log(renderNextTerminal(queue))
    process.exit(0)
  }

  const report = buildReport(rubric, { offline: has('--offline') })

  if (has('--snapshot')) {
    mkdirSync(dirname(HISTORY_PATH), { recursive: true })
    const entry = {
      at: report.generatedAt,
      head: report.head,
      summary: report.summary,
      github: report.github,
      pillars: Object.fromEntries(report.pillars.map(p => [p.id, {
        level: p.currentLevel,
        target: p.targetLevel,
        subchecksDone: p.subchecksDone,
        subchecksTotal: p.subchecksTotal,
        open: p.openIssues.length,
        staleness: p.staleness.state,
      }])),
    }
    appendFileSync(HISTORY_PATH, JSON.stringify(entry) + '\n')
    console.error(`Appended snapshot to ${HISTORY_PATH}`)
  }

  if (has('--html')) {
    const outPath = resolve(ROOT, opt('--html') || 'release/status.html')
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, renderHtml(report))
    console.log(`Wrote HTML scorecard to ${outPath}`)
  } else if (has('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(renderTerminal(report))
  }
}
