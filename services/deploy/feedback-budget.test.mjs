// The cost guardrails on POST /api/feedback (#1090): one address's rate, the whole day's budget for D1 rows, R2 blobs
// and model calls, and the answers the page can send again later. The budget's SQL runs on real SQLite.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { claimDailyReport, ensureFeedbackSchema, FEEDBACK_D1_BLOB_MAX_BYTES, FEEDBACK_D1_BLOBS_TOTAL_BYTES, FEEDBACK_DAILY_AI, FEEDBACK_DAILY_BLOBS, FEEDBACK_DAILY_REPORTS } from './feedback-store.mjs'
import { createWorldWorker } from './worker.mjs'

/** D1's `prepare().bind().all()` and `batch()` over SQLite in memory: the real statements, the real constraints. */
function sqliteD1() {
  const sql = new DatabaseSync(':memory:')
  const prepare = (text) => {
    let bound = []
    return {
      bind(...args) { bound = args; return this },
      async all() { return { results: sql.prepare(text).all(...bound) } },
      async run() { return this.all() },
    }
  }
  return { sql, prepare, async batch(all) { const out = []; for (const s of all) out.push(await s.all()); return out } }
}

const today = () => new Date().toISOString().slice(0, 10)
const count = (db, table) => db.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
/** Makes today's reports so far `n`, so the next one is the n+1th. */
async function used(db, n) {
  await claimDailyReport(db, today())
  db.sql.prepare('UPDATE feedback_budget SET reports = ? WHERE day = ?').run(n, today())
}

function post(env, { report = {}, ip = '203.0.113.7', trace = new Blob(['{}'], { type: 'application/json' }), shot = null } = {}) {
  const form = new FormData()
  form.append('meta', JSON.stringify({ ...report, feedback: { category: 'bug', message: 'the car sank into the road', pin: [0.5, 0.5] } }))
  form.append('trace', trace, 'trace.json')
  if (shot) form.append('screenshot', shot, 'shot.jpg')
  const waits = []
  const request = new Request('https://voxels.world/api/feedback', { method: 'POST', body: form, headers: { 'CF-Connecting-IP': ip } })
  return createWorldWorker().fetch(request, env, { waitUntil: (p) => waits.push(p) }).then(async (res) => {
    await Promise.all(waits)
    return res
  })
}

function world() {
  const blobs = [], models = []
  const env = {
    FEEDBACK_DB: sqliteD1(),
    FEEDBACK_R2: { async put(key) { blobs.push(key) } },
    AI: { async run(model) { models.push(model); return { response: '{"bucket":"bug_glitch","pipeline_system":"vehicle_physics","canonical_issue":"car sinks","severity":"high"}' } } },
  }
  return { env, blobs, models }
}

test('the day’s budget counts up to its cap, then writes nothing; the next day starts over', async () => {
  const db = sqliteD1()
  assert.equal(await claimDailyReport(db, '2026-12-09', 2), 1)
  assert.equal(await claimDailyReport(db, '2026-12-09', 2), 2)
  assert.equal(await claimDailyReport(db, '2026-12-09', 2), null)
  assert.equal(db.sql.prepare('SELECT reports FROM feedback_budget').get().reports, 2)
  assert.equal(await claimDailyReport(db, '2026-12-10', 2), 1)
})

test('an address over its rate gets 429 with Retry-After before anything is read or written', async () => {
  const { env, blobs, models } = world()
  const keys = []
  env.FEEDBACK_LIMITER = { async limit({ key }) { keys.push(key); return { success: false } } }
  const res = await post(env)
  assert.equal(res.status, 429)
  assert.equal(res.headers.get('Retry-After'), '60')
  assert.deepEqual(keys, ['203.0.113.7'])
  assert.deepEqual([blobs.length, models.length], [0, 0])
  assert.throws(() => count(env.FEEDBACK_DB, 'feedback_reports'), /no such table/)
})

test('the deploy’s empty report gets 400 or 429 with a database and 503 without, and writes nothing (publish.sh, #1187)', async () => {
  const empty = () => new Request('https://dev.voxels.world/api/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  const { env, blobs, models } = world()
  assert.equal((await createWorldWorker().fetch(empty(), env, {})).status, 400)
  assert.deepEqual([blobs.length, models.length], [0, 0])
  env.FEEDBACK_LIMITER = { async limit() { return { success: false } } }
  assert.equal((await createWorldWorker().fetch(empty(), env, {})).status, 429)
  assert.throws(() => count(env.FEEDBACK_DB, 'feedback_reports'), /no such table/)
  delete env.FEEDBACK_DB
  assert.equal((await createWorldWorker().fetch(empty(), env, {})).status, 503)
})

test('a limiter that fails lets the report through: the day’s budget still holds', async () => {
  const { env } = world()
  env.FEEDBACK_LIMITER = { async limit() { throw new Error('limiter down') } }
  assert.equal((await post(env)).status, 202)
})

test('a report inside every budget stores its row and blob and is classified by the model', async () => {
  const { env, blobs, models } = world()
  assert.equal((await post(env)).status, 202)
  assert.deepEqual([count(env.FEEDBACK_DB, 'feedback_reports'), blobs.length, models.length], [1, 1, 1])
})

test('past the blob budget a report keeps its row but stores nothing in R2', async () => {
  const { env, blobs, models } = world()
  await used(env.FEEDBACK_DB, FEEDBACK_DAILY_BLOBS)
  const res = await post(env)
  assert.equal(res.status, 202)
  assert.equal((await res.json()).storage.r2, false)
  assert.deepEqual([count(env.FEEDBACK_DB, 'feedback_reports'), blobs.length, models.length], [1, 0, 1])
})

test('past the model budget a report is classified by the heuristic and calls no model', async () => {
  const { env, models } = world()
  await used(env.FEEDBACK_DB, FEEDBACK_DAILY_AI)
  assert.equal((await post(env)).status, 202)
  assert.equal(models.length, 0)
  assert.equal(env.FEEDBACK_DB.sql.prepare('SELECT classifier_status AS s FROM feedback_reports').get().s, 'fallback')
})

test('past the day’s reports the answer is 429 until UTC midnight, and nothing is stored', async () => {
  const { env, blobs, models } = world()
  await used(env.FEEDBACK_DB, FEEDBACK_DAILY_REPORTS)
  const res = await post(env)
  assert.equal(res.status, 429)
  const wait = Number(res.headers.get('Retry-After'))
  assert.ok(wait >= 1 && wait <= 86400, `Retry-After ${wait}`)
  assert.deepEqual([count(env.FEEDBACK_DB, 'feedback_reports'), blobs.length, models.length], [0, 0, 0])
})

test('a database that refuses (its daily limit) is a 503 the page can send again, not a thrown Worker', async () => {
  const { env } = world()
  const refuse = async () => { throw new Error('D1_ERROR: daily row write limit exceeded') }
  env.FEEDBACK_DB = { prepare: () => ({ bind() { return this }, all: refuse, run: refuse }), batch: refuse }
  const res = await post(env)
  assert.equal(res.status, 503)
  assert.equal(res.headers.get('Retry-After'), '3600')
})

test('a report whose row is refused, with nothing stored in R2, gives its place in the day’s budget back', async () => {
  const { env } = world()
  delete env.FEEDBACK_R2
  const db = env.FEEDBACK_DB
  await ensureFeedbackSchema(db)
  db.batch = async () => { throw new Error('D1_ERROR: database full') }
  assert.equal((await post(env)).status, 503)
  assert.equal(db.sql.prepare('SELECT reports FROM feedback_budget').get().reports, 0)
})

test('a refused row whose blob was stored keeps its place, so uploads stay inside the day’s budget', async () => {
  const { env, blobs } = world()
  const db = env.FEEDBACK_DB
  await ensureFeedbackSchema(db)
  db.batch = async () => { throw new Error('D1_ERROR: database full') }
  assert.equal((await post(env)).status, 503)
  assert.equal(blobs.length, 1)
  assert.equal(db.sql.prepare('SELECT reports FROM feedback_budget').get().reports, 1)
})

test('an R2 upload that fails keeps the report once, with no key to a missing blob: a retry would store it twice', async () => {
  const { env } = world()
  env.FEEDBACK_R2 = { async put() { throw new Error('R2 is not answering') } }
  const res = await post(env)
  assert.equal(res.status, 202)
  const body = await res.json()
  assert.deepEqual([body.traceKey, body.storage.r2], [null, false])
  assert.equal(count(env.FEEDBACK_DB, 'feedback_reports'), 1)
  assert.equal(env.FEEDBACK_DB.sql.prepare('SELECT r2_trace_key AS k FROM feedback_reports').get().k, null)
})

// D1 holds the blobs while no R2 bucket is bound (#1735).
const jpeg = (n) => { const b = new Uint8Array(n).fill(0x55); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; return new Blob([b], { type: 'image/jpeg' }) }
const noR2 = () => { const w = world(); delete w.env.FEEDBACK_R2; return w.env }
const row = (db, sql) => db.sql.prepare(sql).get()

test('with no R2 bound a report keeps its screenshot and trace in D1 and reads them back', async () => {
  const env = noR2()
  const res = await post(env, { shot: jpeg(2000) })
  assert.equal(res.status, 202)
  const body = await res.json()
  assert.deepEqual([body.traceKey, body.shotKey], [`d1:trace/${body.id}`, `d1:shot/${body.id}`])
  const report = row(env.FEEDBACK_DB, 'SELECT r2_trace_key AS t, r2_shot_key AS s FROM feedback_reports')
  assert.deepEqual([report.t, report.s], [body.traceKey, body.shotKey])
  const shot = row(env.FEEDBACK_DB, `SELECT * FROM feedback_blobs WHERE kind = 'shot'`)
  assert.equal(shot.content_type, 'image/jpeg')
  assert.equal(shot.bytes.byteLength, 2000)
  assert.equal(row(env.FEEDBACK_DB, `SELECT bytes FROM feedback_blobs WHERE kind = 'trace'`).bytes.byteLength, 2)
  // The triage script reads them through hex(), the one form a D1 JSON answer carries.
  const hex = row(env.FEEDBACK_DB, `SELECT hex(bytes) AS h FROM feedback_blobs WHERE kind = 'shot'`).h
  assert.deepEqual(new Uint8Array(Buffer.from(hex, 'hex')), shot.bytes)
})

test('a blob over the D1 size cap is skipped with its reason, and the report is still kept', async () => {
  const env = noR2()
  const res = await post(env, { shot: jpeg(FEEDBACK_D1_BLOB_MAX_BYTES + 1) })
  assert.equal(res.status, 202)
  const report = row(env.FEEDBACK_DB, 'SELECT r2_trace_key AS t, r2_shot_key AS s FROM feedback_reports')
  assert.equal(report.s, 'skip:too_large')
  assert.match(report.t, /^d1:trace\//)
  assert.equal(count(env.FEEDBACK_DB, 'feedback_blobs'), 1)
  assert.equal(row(env.FEEDBACK_DB, 'SELECT latest_shot_key AS k FROM feedback_hotspots').k, null)
})

test('D1 blobs stop at their total size cap', async () => {
  const env = noR2()
  await ensureFeedbackSchema(env.FEEDBACK_DB)
  env.FEEDBACK_DB.sql.prepare(`INSERT INTO feedback_blobs VALUES ('fb-old', 'shot', 'image/jpeg', NULL, ?, ?)`)
    .run(new Uint8Array(FEEDBACK_D1_BLOBS_TOTAL_BYTES), new Date().toISOString())
  await post(env, { shot: jpeg(2000) })
  const report = row(env.FEEDBACK_DB, 'SELECT r2_trace_key AS t, r2_shot_key AS s FROM feedback_reports')
  assert.deepEqual([report.s, report.t], ['skip:d1_full', 'skip:d1_full'])
})

test('the day’s blob cap holds for D1 blobs: past it a report keeps only its row', async () => {
  const env = noR2()
  await used(env.FEEDBACK_DB, FEEDBACK_DAILY_BLOBS - 1)
  await post(env)
  await post(env)
  assert.equal(count(env.FEEDBACK_DB, 'feedback_reports'), 2)
  assert.equal(count(env.FEEDBACK_DB, 'feedback_blobs'), 1)
  const second = row(env.FEEDBACK_DB, 'SELECT r2_trace_key AS t FROM feedback_reports ORDER BY created_at DESC, rowid DESC')
  assert.equal(second.t, null)
})

test('a write deletes D1 blobs older than 30 days and keeps the newer', async () => {
  const env = noR2()
  await ensureFeedbackSchema(env.FEEDBACK_DB)
  const ins = env.FEEDBACK_DB.sql.prepare(`INSERT INTO feedback_blobs VALUES (?, 'shot', 'image/jpeg', NULL, ?, ?)`)
  const day = 86400000
  ins.run('fb-old', new Uint8Array(8), new Date(Date.now() - 31 * day).toISOString())
  ins.run('fb-recent', new Uint8Array(8), new Date(Date.now() - 29 * day).toISOString())
  await post(env)
  const ids = env.FEEDBACK_DB.sql.prepare('SELECT report_id FROM feedback_blobs').all().map((r) => r.report_id)
  assert.ok(!ids.includes('fb-old'))
  assert.ok(ids.includes('fb-recent'))
})

test('with R2 bound the blobs still go to R2 and none to D1', async () => {
  const { env, blobs } = world()
  await post(env)
  assert.equal(blobs.length, 1)
  assert.equal(count(env.FEEDBACK_DB, 'feedback_blobs'), 0)
})

test('feedback-blob.mjs writes a kept screenshot and trace to files', async () => {
  const { fetchBlobRows, writeBlobs, fileNameFor } = await import('./feedback-blob.mjs')
  const env = noR2()
  const body = await (await post(env, { shot: jpeg(300) })).json()
  const hexRows = env.FEEDBACK_DB.sql.prepare('SELECT kind, content_type, content_encoding, hex(bytes) AS hex FROM feedback_blobs WHERE report_id = ?').all(body.id)
  const exec = () => JSON.stringify([{ success: true, results: hexRows }])
  const rows = fetchBlobRows('db', body.id, exec)
  const dir = await import('node:fs').then((fs) => fs.mkdtempSync(`${process.env.TMPDIR || '/tmp'}/fbblob-`))
  const files = writeBlobs(body.id, rows, dir)
  assert.deepEqual(files.map((f) => f.slice(dir.length + 1)).sort(), [fileNameFor(body.id, rows[0]), fileNameFor(body.id, rows[1])].sort())
  const fs = await import('node:fs')
  assert.equal(fs.statSync(files.find((f) => f.endsWith('.jpg'))).size, 300)
  fs.rmSync(dir, { recursive: true })
})

test('multipart feedback keeps the loader boundary and GPU completion intervals in D1 (#1878)', async () => {
  const { env } = world()
  const report = {
    meta: { loaderDismissedAtMs: 4550.5, inFlightAtDismiss: 1, completedAfterDismiss: 1,
      completedAfterDismissLabels: ['clouds'], latePipelineCompiles: [], latePipelineCompileCount: 0 },
    summary: { gpuIntervalMs: 31.25, inFlightAtDismiss: 1 },
    anomalies: [true, false].map(behindLoader => ({ kind: 'frame_stall', behindLoader, detail: { gpuIntervalMs: 41.5 } })),
  }
  assert.equal((await post(env, { report })).status, 202)
  const { client, summary, anomalies } = JSON.parse(env.FEEDBACK_DB.sql.prepare('SELECT context_json FROM feedback_reports').get().context_json)
  assert.equal(client.loaderDismissedAtMs, 4550.5)
  assert.equal(client.inFlightAtDismiss, 1)
  assert.equal(client.completedAfterDismiss, 1)
  assert.deepEqual(client.completedAfterDismissLabels, ['clouds'])
  assert.equal(client.latePipelineCompileCount, 0)
  assert.deepEqual(summary, report.summary)
  assert.deepEqual(anomalies, report.anomalies)
})
