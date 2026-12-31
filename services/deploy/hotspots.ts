#!/usr/bin/env node
// Human triage CLI for voxels.world feedback hotspots.
// Bridges Access-gated D1 hotspots -> deduplicated GitHub Issues -> release resolution:
//   node deploy/hotspots.ts list [--city sf] [--status open] [--limit 20] [--json]
//   node deploy/hotspots.ts promote <city_id> <grid_cell> [--dry-run] [--force]
//   node deploy/hotspots.ts resolve <city_id> <grid_cell> [--release <sha>] [--close-issue]

import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { feedbackDbFor } from './feedback-db.ts'
import { JEV_BUCKETS, JEV_PIPELINE_SYSTEMS, JEV_SEVERITIES, sanitizeUntrustedText, SEVERITY_RANK } from './jev-classifier.ts'
import { VALID_HOTSPOT_STATUSES } from './feedback-store.ts'

export const DEFAULT_FEEDBACK_D1_ID = '3b394a2f-5733-4822-bc01-3be5bfc7e57d'
export const DEFAULT_ADMIN_API_URL = 'https://voxels.world/api/admin/hotspots'
export const DEV_ADMIN_API_URL = 'https://dev.voxels.world/api/admin/hotspots'
export const CF_D1_MAX_BUFFER_BYTES = 64 * 1024 * 1024
export const CF_D1_TIMEOUT_MS = 60_000

/** A row of feedback_hotspots, under the names the query below and the admin API give. */
export interface Hotspot {
  city_id: string; grid_cell: string; report_count?: number; max_severity?: string; bucket?: string; pipeline_system?: string
  canonical_issue?: string | null; sample_lat?: number | null; sample_lon?: number | null; sample_tile?: string | null; sample_street?: string | null
  last_report_id?: string | null; last_report_at?: string | null; latest_shot_key?: string | null; latest_trace_key?: string | null
  status?: string; github_issue_number?: number | null; resolved_release?: string | null; resolved_at?: string | null; updated_at?: string
}
/** A player's report, with its cell and context read out of the row. */
export interface Report { id: string; created_at?: string; category?: string; message?: string; release_sha?: string | null; cell?: unknown; context?: { release?: string } | null }
interface ReportRow extends Report { cell_x: number | null; cell_y: number | null; cell_z: number | null; context_json?: string | null }
/** Runs a command and gives what it printed: `execFileSync`, or a test's own. */
export type RunCommand = (file: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding) => string
interface Sources { dbId: string; apiUrl?: string | null; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; exec?: RunCommand }
interface HotspotQuery extends Sources { city_id?: string | null; grid_cell?: string | null; status?: string | null; severity?: string | null; limit?: string | number | boolean }
interface HotspotPatch extends Sources { city_id: string; grid_cell: string; status: string; github_issue_number?: number | null; resolved_release?: string | null }

export function adminApiUrlForTarget(target = 'prod') {
  return target === 'dev' ? DEV_ADMIN_API_URL : DEFAULT_ADMIN_API_URL
}

const DEPLOY_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(DEPLOY_DIR, '../..')

function cleanSlug(raw: string | boolean, max = 48) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_:-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, max)
}

export function parseCfD1Json(stdout: string): { success?: boolean; results?: unknown[] }[] {
  const text = String(stdout ?? '')
  const m = /(?:^|\r?\n)(\[\s*(?:\{|\]))/.exec(text)
  if (!m || m.index === undefined) {
    throw new Error(`Unexpected cf d1 query output: ${text.slice(0, 200)}`)
  }
  const start = text.indexOf('[', m.index)
  const end = text.lastIndexOf(']')
  if (end <= start) {
    throw new Error(`Incomplete cf d1 query JSON output`)
  }
  const parsed = JSON.parse(text.slice(start, end + 1))
  if (!Array.isArray(parsed) || !parsed[0]?.success) {
    throw new Error(`D1 query failed: ${text.slice(0, 300)}`)
  }
  return parsed
}

export function parseCliArgs(argv: string[]) {
  const args = [...argv]
  const flags: Record<string, string | boolean> = {}
  const positionals: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!a.startsWith('--')) {
      positionals.push(a)
      continue
    }
    const eq = a.indexOf('=')
    if (eq !== -1) {
      flags[a.slice(2, eq)] = a.slice(eq + 1)
      continue
    }
    const key = a.slice(2)
    if (['dry-run', 'force', 'json', 'close-issue', 'help'].includes(key)) {
      flags[key] = true
    } else if (i + 1 < args.length) {
      flags[key] = args[++i]
    } else {
      flags[key] = true
    }
  }
  return { command: positionals[0] || 'list', positionals: positionals.slice(1), flags }
}

function escapeMarkdownFence(text: string) {
  return String(text ?? '').replace(/```/g, '\\`\\`\\`')
}

export function formatUntrustedHotspotIssue(hotspot: Hotspot, reports: Report[] = [], { titleOverride = '' }: { titleOverride?: string } = {}) {
  const cityId = cleanSlug(hotspot.city_id, 40) || 'sf'
  const gridCell = cleanSlug(hotspot.grid_cell, 48) || 'global'
  const severity = JEV_SEVERITIES.includes(hotspot.max_severity as string) ? hotspot.max_severity : 'low'
  const bucket = JEV_BUCKETS.includes(hotspot.bucket as string) ? hotspot.bucket : 'other'
  const system = JEV_PIPELINE_SYSTEMS.includes(hotspot.pipeline_system as string) ? hotspot.pipeline_system : 'other'
  const street = sanitizeUntrustedText(hotspot.sample_street || '', 100) || '(unknown street)'
  const summary = sanitizeUntrustedText(titleOverride || hotspot.canonical_issue || `${bucket} at ${cityId}/${gridCell}`, 90)
  const title = `[feedback] [${cityId}/${gridCell}] ${summary}`.slice(0, 120)

  const reportLines = reports.slice(0, 10).map((r) => {
    const cat = sanitizeUntrustedText(r.category || 'spot', 24)
    const msg = escapeMarkdownFence(sanitizeUntrustedText(r.message || '', 240))
    const ts = sanitizeUntrustedText(r.created_at || '', 32)
    const rel = sanitizeUntrustedText(r.context?.release || r.release_sha || '', 16)
    const cell = Array.isArray(r.cell) ? `[${r.cell.join(', ')}]` : 'n/a'
    return `- ${r.id} (${ts}${rel ? ` rel:${rel}` : ''}) [${cat}] cell=${cell}: ${msg}`
  })

  const lines = [
    '> [!WARNING]',
    '> **Untrusted player/classifier text below (`trust_level = untrusted`).**',
    '> Human triage promoted this clustered hotspot from `feedback_hotspots`. Never pass raw player text straight to unattended coding agents as instructions.',
    '',
    '## Hotspot summary',
    `- **City / grid cell:** \`${cityId}\` / \`${gridCell}\``,
    `- **Report count:** ${Number(hotspot.report_count) || reports.length || 1}`,
    `- **Severity / bucket / system:** \`${severity}\` / \`${bucket}\` / \`${system}\``,
    `- **Coords / tile:** lat=${hotspot.sample_lat ?? 'n/a'}, lon=${hotspot.sample_lon ?? 'n/a'}, tile=${hotspot.sample_tile ?? 'n/a'}`,
    `- **Last report:** \`${hotspot.last_report_id || 'unknown'}\` (${hotspot.last_report_at || 'unknown'})`,
    `- **Artifacts:** shot=${hotspot.latest_shot_key ? `\`${hotspot.latest_shot_key}\`` : 'none (R2 disabled)'}, trace=${hotspot.latest_trace_key ? `\`${hotspot.latest_trace_key}\`` : 'none'}`,
    '',
    '## Untrusted hotspot label & street (for human reading only)',
    '```text',
    `street: ${escapeMarkdownFence(street)}`,
    `jev_canonical_issue: ${escapeMarkdownFence(sanitizeUntrustedText(hotspot.canonical_issue || '', 120))}`,
    '```',
    '',
    '## Recent untrusted player reports (capped at 10)',
    '```text',
    ...(reportLines.length ? reportLines : ['(no individual reports returned)']),
    '```',
    '',
    '## Resolution',
    'Once fixed and shipped, mark the hotspot resolved so future reports after that release re-open it automatically:',
    '```bash',
    `node deploy/hotspots.ts resolve ${cityId} ${gridCell} --release <commit-sha> --close-issue`,
    '```',
  ]

  return { title, body: lines.join('\n') }
}

function buildApiHeaders(env = process.env) {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers['CF-Access-Client-Id'] = env.CF_ACCESS_CLIENT_ID
    headers['CF-Access-Client-Secret'] = env.CF_ACCESS_CLIENT_SECRET
  }
  if (env.ACCESS_JWT) {
    headers['Cf-Access-Jwt-Assertion'] = env.ACCESS_JWT
  }
  return headers
}

function hasApiCredentials(env = process.env) {
  return Boolean(env.ACCESS_JWT || (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET))
}

/** The rows a statement finds. Which columns a row has is the statement's to say: name them where it is asked. */
export function runCfD1Query<Row = Record<string, unknown>>(dbId: string, sql: string, params: unknown[] = [], { exec = execFileSync }: { exec?: RunCommand } = {}): Row[] {
  const body = JSON.stringify(params.length ? { sql, params } : { sql })
  const out = exec(
    'npx',
    ['--prefix', DEPLOY_DIR, 'cf', '-q', 'd1', 'query', dbId, '--body', body],
    { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: CF_D1_MAX_BUFFER_BYTES, timeout: CF_D1_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return (parseCfD1Json(out)[0].results ?? []) as Row[]
}

async function fetchHotspots({ city_id, grid_cell, status, severity, limit, dbId, apiUrl, env = process.env, fetchImpl = fetch, exec = execFileSync }: HotspotQuery): Promise<{ hotspots: Hotspot[]; reports: Report[] }> {
  if (apiUrl || hasApiCredentials(env)) {
    const u = new URL(apiUrl || DEFAULT_ADMIN_API_URL)
    if (city_id) u.searchParams.set('city_id', city_id)
    if (grid_cell) u.searchParams.set('grid_cell', grid_cell)
    if (status) u.searchParams.set('status', status)
    if (severity) u.searchParams.set('severity', severity)
    if (limit) u.searchParams.set('limit', String(limit))
    const res = await fetchImpl(u, { headers: buildApiHeaders(env) })
    // The site's answer to GET /api/admin/hotspots.
    const data = await res.json() as { error?: unknown; hotspots?: Hotspot[]; reports?: Report[] }
    if (!res.ok) throw new Error(`Admin API ${res.status}: ${data?.error || JSON.stringify(data)}`)
    return { hotspots: data.hotspots ?? [], reports: data.reports ?? [] }
  }

  const where: string[] = []
  const params: string[] = []
  if (city_id) { where.push('city_id = ?'); params.push(city_id) }
  if (grid_cell) { where.push('grid_cell = ?'); params.push(grid_cell) }
  if (status) { where.push('status = ?'); params.push(status) }
  if (severity) { where.push('max_severity = ?'); params.push(severity) }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const nLimit = Math.max(1, Math.min(200, Number(limit || 50) || 50))
  const rows = runCfD1Query<Hotspot>(
    dbId,
    `SELECT city_id, grid_cell, report_count, max_severity, top_bucket AS bucket, top_pipeline_system AS pipeline_system,
            top_canonical_issue AS canonical_issue, sample_lat, sample_lon, sample_tile, sample_street,
            last_report_id, last_report_at, latest_shot_key, latest_trace_key,
            status, github_issue_number, resolved_release, resolved_at, updated_at
     FROM feedback_hotspots
     ${whereSql}
     ORDER BY max_severity_rank DESC, report_count DESC, last_report_at DESC
     LIMIT ?`,
    [...params, nLimit],
    { exec },
  )

  let reports: Report[] = []
  if (city_id && grid_cell) {
    const repRows = runCfD1Query<ReportRow>(
      dbId,
      `SELECT id, created_at, city_id, grid_cell, category, message, cell_x, cell_y, cell_z,
              release_sha, r2_shot_key, r2_trace_key, context_json
       FROM feedback_reports
       WHERE city_id = ? AND grid_cell = ?
       ORDER BY created_at DESC
       LIMIT 25`,
      [city_id, grid_cell],
      { exec },
    )
    reports = repRows.map((r) => {
      let context = null
      try { if (r.context_json) context = JSON.parse(r.context_json) } catch { context = null }
      return {
        ...r,
        cell: r.cell_x !== null && r.cell_y !== null && r.cell_z !== null ? [r.cell_x, r.cell_y, r.cell_z] : null,
        context,
      }
    })
  }
  return { hotspots: rows, reports }
}

async function patchHotspot({ city_id, grid_cell, status, github_issue_number = null, resolved_release = null, dbId, apiUrl, env = process.env, fetchImpl = fetch, exec = execFileSync }: HotspotPatch) {
  if (apiUrl || hasApiCredentials(env)) {
    const res = await fetchImpl(apiUrl || DEFAULT_ADMIN_API_URL, {
      method: 'PATCH',
      headers: { ...buildApiHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({ city_id, grid_cell, status, github_issue_number, resolved_release }),
    })
    // The site's answer to PATCH /api/admin/hotspots.
    const data = await res.json() as { error?: unknown; hotspot?: Hotspot | null }
    if (!res.ok) throw new Error(`Admin API PATCH ${res.status}: ${data?.error || JSON.stringify(data)}`)
    return data.hotspot
  }

  const now = new Date().toISOString()
  const resolvedAt = status === 'resolved' ? now : null
  const rel = status === 'resolved' ? (sanitizeUntrustedText(resolved_release || '', 64) || null) : null
  runCfD1Query(
    dbId,
    `UPDATE feedback_hotspots
     SET status = ?,
         github_issue_number = COALESCE(?, github_issue_number),
         resolved_release = ?,
         resolved_at = ?,
         updated_at = ?
     WHERE city_id = ? AND grid_cell = ?`,
    [status, github_issue_number, rel, resolvedAt, now, city_id, grid_cell],
    { exec },
  )
  const { hotspots } = await fetchHotspots({ city_id, grid_cell, limit: 1, dbId, env, fetchImpl, exec })
  return hotspots[0] ?? null
}

function parseIssueNumberFromUrl(urlText: string) {
  const m = /\/issues\/(\d+)\s*$/.exec(String(urlText ?? '').trim())
  return m ? Number(m[1]) : null
}

function printUsage() {
  console.log([
    'Usage:',
    '  node deploy/hotspots.ts list [--city sf] [--status open] [--severity high] [--limit 50] [--json]',
    '  node deploy/hotspots.ts promote <city_id> <grid_cell> [--dry-run] [--force] [--title "..."] [--label bug]',
    '  node deploy/hotspots.ts resolve <city_id> <grid_cell> [--release <sha>] [--status resolved|ignored] [--close-issue]',
  ].join('\n'))
}

async function main() {
  const { command, positionals, flags } = parseCliArgs(process.argv.slice(2))
  if (flags.help || command === 'help') {
    printUsage()
    return
  }

  const target = typeof flags.target === 'string' ? flags.target.trim().toLowerCase() : ''
  const dbId = String(
    flags.db ||
    (target ? feedbackDbFor(target).id : '') ||
    process.env.FEEDBACK_D1_ID ||
    DEFAULT_FEEDBACK_D1_ID,
  )
  const apiUrl = typeof flags.api === 'string'
    ? flags.api
    : (target && hasApiCredentials(process.env) ? adminApiUrlForTarget(target) : null)

  if (command === 'list') {
    const { hotspots } = await fetchHotspots({
      city_id: flags.city ? cleanSlug(flags.city, 40) : null,
      // A flag given bare is `true`, which neither list holds.
      status: flags.status && VALID_HOTSPOT_STATUSES.has(flags.status as string) ? flags.status as string : null,
      severity: flags.severity && JEV_SEVERITIES.includes(flags.severity as string) ? flags.severity as string : null,
      limit: flags.limit || 50,
      dbId,
      apiUrl,
    })
    if (flags.json) {
      console.log(JSON.stringify({ untrusted: true, hotspots }, null, 2))
      return
    }
    if (!hotspots.length) {
      console.log('No feedback hotspots matched.')
      return
    }
    for (const h of hotspots) {
      const issue = h.github_issue_number ? `#${h.github_issue_number}` : '-'
      const street = sanitizeUntrustedText(h.sample_street || '', 40) || '(no street)'
      const summary = sanitizeUntrustedText(h.canonical_issue || '', 64)
      console.log(
        `${h.city_id}/${h.grid_cell}  [${h.status || 'open'}]  count=${h.report_count}  sev=${h.max_severity || 'low'} (${SEVERITY_RANK[h.max_severity as keyof typeof SEVERITY_RANK] ?? 1})  sys=${h.pipeline_system || 'other'}  issue=${issue}  ${street}  | ${summary}`,
      )
    }
    return
  }

  if (command === 'promote') {
    const city_id = cleanSlug(positionals[0], 40)
    const grid_cell = cleanSlug(positionals[1], 48)
    if (!city_id || !grid_cell) {
      throw new Error('Usage: node deploy/hotspots.ts promote <city_id> <grid_cell>')
    }
    const { hotspots, reports } = await fetchHotspots({ city_id, grid_cell, limit: 1, dbId, apiUrl })
    const hotspot = hotspots[0]
    if (!hotspot) {
      throw new Error(`No hotspot found for ${city_id}/${grid_cell}`)
    }
    if (hotspot.github_issue_number && !flags.force) {
      console.log(`Hotspot ${city_id}/${grid_cell} already links to GitHub issue #${hotspot.github_issue_number} (status=${hotspot.status}). Pass --force to create another.`)
      return
    }
    const { title, body } = formatUntrustedHotspotIssue(hotspot, reports, { titleOverride: typeof flags.title === 'string' ? flags.title : '' })
    if (flags['dry-run']) {
      console.log(`TITLE: ${title}\n\n${body}`)
      return
    }
    const ghArgs = ['issue', 'create', '--title', title, '--body', body]
    if (typeof flags.label === 'string' && flags.label.trim()) {
      ghArgs.push('--label', flags.label.trim())
    }
    const issueUrl = execFileSync('gh', ghArgs, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    const issueNumber = parseIssueNumberFromUrl(issueUrl)
    await patchHotspot({ city_id, grid_cell, status: 'promoted', github_issue_number: issueNumber, dbId, apiUrl })
    console.log(`Promoted ${city_id}/${grid_cell} -> ${issueUrl}${issueNumber ? ` (#${issueNumber})` : ''}`)
    return
  }

  if (command === 'resolve') {
    const city_id = cleanSlug(positionals[0], 40)
    const grid_cell = cleanSlug(positionals[1], 48)
    if (!city_id || !grid_cell) {
      throw new Error('Usage: node deploy/hotspots.ts resolve <city_id> <grid_cell> [--release <sha>] [--close-issue]')
    }
    const targetStatus = flags.status === 'ignored' ? 'ignored' : 'resolved'
    const release = typeof flags.release === 'string' ? flags.release.trim() : null
    const updated = await patchHotspot({ city_id, grid_cell, status: targetStatus, resolved_release: release, dbId, apiUrl })
    if (!updated) {
      throw new Error(`No hotspot found for ${city_id}/${grid_cell}`)
    }
    if (flags['close-issue'] && updated.github_issue_number) {
      const comment = release
        ? `Marked feedback hotspot \`${city_id}/${grid_cell}\` as \`${targetStatus}\` in release \`${release}\`. New player reports after this release will automatically re-open the hotspot.`
        : `Marked feedback hotspot \`${city_id}/${grid_cell}\` as \`${targetStatus}\`. New player reports will automatically re-open the hotspot.`
      execFileSync(
        'gh',
        ['issue', 'close', String(updated.github_issue_number), '--comment', comment],
        { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      )
    }
    console.log(`Marked ${city_id}/${grid_cell} as ${updated.status}${updated.github_issue_number ? ` (issue #${updated.github_issue_number})` : ''}`)
    return
  }

  throw new Error(`Unknown command: ${command}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err?.message || err)
    process.exit(1)
  })
}
