#!/usr/bin/env node
// Apply the feedback database's pending migrations before a Worker deploy (publish.sh).
//
//   node migrate.mjs <dev | production> [--list]
//
// Uses Wrangler's own D1 migrations: it applies each unapplied migrations/NNNN_*.sql in order, records it in the
// database's d1_migrations table, takes a backup first and rolls a failed migration back. Both databases had 0001-0004
// applied by hand and the worker's create-if-missing DDL (feedback-store.mjs); they were recorded as applied on
// 2026-12-14, so only newer files run. A migration runs before the new Worker and while the old one still serves, so it
// must suit both: add tables, columns and indexes; never drop or rename what the live Worker reads.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { feedbackDbFor } from './feedback-db.mjs'

const here = import.meta.dirname

/** The Wrangler config and command that apply (or list) the target's migrations. */
export function migrationPlan(target, { list = false, env = process.env, dir } = {}) {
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

export function migrate(target, { list = false, env = process.env, run = spawnSync } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vw-migrate-'))
  try {
    const plan = migrationPlan(target, { list, env, dir })
    writeFileSync(plan.configPath, JSON.stringify(plan.config, null, 2))
    const r = run('npx', plan.args, { cwd: here, stdio: 'inherit', env: { ...env, CI: env.CI ?? 'true' } })
    if (r.error) throw r.error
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
