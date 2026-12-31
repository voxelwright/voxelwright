#!/usr/bin/env node
// Apply the feedback database's pending migrations before a Worker deploy (publish.sh).
//
//   node migrate.ts <dev | production> [--list]
//
// Uses Wrangler's own D1 migrations: it applies each unapplied migrations/NNNN_*.sql in order, records it in the
// database's d1_migrations table, takes a backup first and rolls a failed migration back. Both databases had 0001-0004
// applied by hand and the worker's create-if-missing DDL (feedback-store.ts); they were recorded as applied on
// 2026-12-14, so only newer files run. A migration runs before the new Worker and while the old one still serves, so it
// must suit both: add tables, columns and indexes; never drop or rename what the live Worker reads.
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { feedbackDbFor } from './feedback-db.ts'

const here = import.meta.dirname
// Cloudflare's answer when the token lacks the D1 permission (seen on the first CI run, 2026-12-14).
const UNAUTHORIZED = /not authorized to access this service \[code: 7403\]/

/** The Wrangler config and command that apply (or list) the target's migrations. */
export function migrationPlan(target: string, { list = false, env = process.env, dir }: { list?: boolean; env?: NodeJS.ProcessEnv; dir?: string } = {}) {
  const db = feedbackDbFor(target, env)
  const config = {
    name: 'voxelwright-feedback-migrations',
    compatibility_date: '2026-11-13',
    d1_databases: [{ binding: 'FEEDBACK_DB', database_name: db.name, database_id: db.id, migrations_dir: join(here, 'migrations') }],
  }
  const configPath = join(dir ?? '.', 'wrangler.json')
  const args = ['wrangler', 'd1', 'migrations', list ? 'list' : 'apply', db.name, '--remote', '--config', configPath]
  return { db, config, configPath, args }
}

export function migrate(target: string, { list = false, env = process.env, run = spawnSync, log = (line: string) => process.stdout.write(line) } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vw-migrate-'))
  try {
    const plan = migrationPlan(target, { list, env, dir })
    writeFileSync(plan.configPath, JSON.stringify(plan.config, null, 2))
    const r = run('npx', plan.args, { cwd: here, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, CI: env.CI ?? 'true' } })
    if (r.error) throw r.error
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    log(out)
    if (r.status !== 0 && UNAUTHORIZED.test(out)) {
      // The deploy token cannot reach D1 (#1771): nothing was applied. Say so where it is seen and let the Worker
      // deploy, as before migrations ran here; the worker still creates missing tables itself (feedback-store.ts).
      const note = `Feedback-database migrations for ${plan.db.name} were not checked or applied: the deploy's Cloudflare token has no D1 access (code 7403). Give the token D1 Edit.`
      log(`::warning title=D1 migrations skipped::${note}\n`)
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `- ${note}\n`)
      return { ...plan, skipped: 'unauthorized' }
    }
    if (r.status !== 0) throw Error(`wrangler d1 migrations ${list ? 'list' : 'apply'} ${plan.db.name} exited ${r.status}`)
    return plan
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const target = process.argv[2]
  try {
    migrate(target, { list: process.argv.includes('--list') })
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
