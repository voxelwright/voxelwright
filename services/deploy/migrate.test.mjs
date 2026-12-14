import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEV_FEEDBACK_DB, PROD_FEEDBACK_DB, feedbackDbFor } from './feedback-db.mjs'
import { migrate, migrationPlan } from './migrate.mjs'

// Printed lines would reach the CI log, where a ::warning:: line becomes a real annotation on the run.
const quiet = () => {}

test('each target migrates the database its Worker binds', () => {
  assert.deepEqual(feedbackDbFor('production', {}), PROD_FEEDBACK_DB)
  assert.deepEqual(feedbackDbFor('dev', {}), DEV_FEEDBACK_DB)
  assert.deepEqual(feedbackDbFor('dev', { DEV_FEEDBACK_DB_ID: ' ', DEV_FEEDBACK_DB_NAME: '' }), DEV_FEEDBACK_DB)
  assert.deepEqual(feedbackDbFor('dev', { DEV_FEEDBACK_DB_ID: 'x', DEV_FEEDBACK_DB_NAME: 'y' }), { id: 'x', name: 'y' })
  assert.throws(() => feedbackDbFor('staging', {}), /Unknown deploy target/)
  const config = readFileSync(new URL('./cloudflare.config.ts', import.meta.url), 'utf8')
  assert.match(config, /from "\.\/feedback-db\.mjs"/, 'cloudflare.config.ts binds the databases from feedback-db.mjs')
  assert.doesNotMatch(config, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/, 'no second copy of a database id')
})

test('the plan applies migrations/ to the remote database with Wrangler', () => {
  const plan = migrationPlan('production', { env: {}, dir: '/tmp/x' })
  assert.deepEqual(plan.args, ['wrangler', 'd1', 'migrations', 'apply', PROD_FEEDBACK_DB.name, '--remote', '--config', '/tmp/x/wrangler.json'])
  const [d1] = plan.config.d1_databases
  assert.equal(d1.database_id, PROD_FEEDBACK_DB.id)
  assert.match(d1.migrations_dir, /services\/deploy\/migrations$/)
  assert.equal(migrationPlan('dev', { env: {}, list: true, dir: '/tmp/x' }).args[3], 'list')
})

test('a failed migration fails the deploy, and the temporary config is written for Wrangler to read', () => {
  let seen
  const ok = migrate('dev', { env: {}, log: quiet, run: (cmd, args) => { seen = JSON.parse(readFileSync(args.at(-1), 'utf8')); return { status: 0 } } })
  assert.equal(seen.d1_databases[0].database_name, DEV_FEEDBACK_DB.name)
  assert.equal(ok.db.id, DEV_FEEDBACK_DB.id)
  assert.throws(() => migrate('dev', { env: {}, log: quiet, run: () => ({ status: 1 }) }), /exited 1/)
  assert.throws(() => migrate('dev', { env: {}, log: quiet, run: () => ({ error: Error('spawn npx ENOENT') }) }), /ENOENT/)
})

test('migrations are numbered in order and publish.sh applies them before each world Worker deploys', () => {
  const files = readdirSync(new URL('./migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()
  files.forEach((f, i) => assert.match(f, new RegExp(`^${String(i + 1).padStart(4, '0')}_[a-z0-9_]+\\.sql$`), `${f} breaks the numbering`))
  const publish = readFileSync(new URL('./publish.sh', import.meta.url), 'utf8')
  const dev = publish.indexOf('node migrate.mjs dev'), devDeploy = publish.indexOf('publish voxelwright-dev ')
  const prod = publish.indexOf('node migrate.mjs production'), prodDeploy = publish.indexOf('publish voxelwright world ')
  assert.ok(dev > 0 && dev < devDeploy, 'dev migrates before voxelwright-dev deploys')
  assert.ok(prod > 0 && prod < prodDeploy, 'production migrates before voxelwright deploys')
})

test('a token without D1 access warns in the summary and lets the deploy go on; any other failure still stops it (#1771)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-migrate-test-'))
  try {
    const summary = join(dir, 'summary.md')
    const denied = { status: 1, stdout: '', stderr: 'X [ERROR] A request to the Cloudflare API failed.\n  The given account is not valid or is not authorized to access this service [code: 7403]\n' }
    const lines = []
    const r = migrate('dev', { env: { GITHUB_STEP_SUMMARY: summary }, log: (l) => lines.push(l), run: () => denied })
    assert.match(lines.join(''), /^::warning title=D1 migrations skipped::/m, 'the run carries a warning annotation')
    assert.equal(r.skipped, 'unauthorized')
    assert.match(readFileSync(summary, 'utf8'), /no D1 access \(code 7403\)/)
    const broken = { status: 1, stdout: '', stderr: 'Migration 0005_x.sql failed: near "TABEL": syntax error [code: 7500]' }
    assert.throws(() => migrate('dev', { env: {}, log: quiet, run: () => broken }), /exited 1/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
