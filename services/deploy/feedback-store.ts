// Community pin-reporting storage & async Jev classification for voxels.world.
// Writes raw gzipped traces + screenshots to R2 and metadata/hotspots to D1 in parallel so
// `POST /api/feedback` returns `202 Accepted` quickly (<30 ms at the edge), then runs the
// async Jev JSON classifier inside `ctx.waitUntil(...)` keyed by `(city_id, grid_cell)`.

import type { ClassifierEnv, Database, Fetch, RateLimit, RunContext, WorldEnv } from './bindings.ts'
import {
  classifyFeedbackWithJev,
  JEV_BUCKETS,
  JEV_PIPELINE_SYSTEMS,
  JEV_SEVERITIES,
  sanitizeUntrustedText,
  SEVERITY_RANK,
  type JevBucket,
  type JevPipelineSystem,
  type JevSeverity,
  type SentAnomaly,
} from './jev-classifier.ts'

/** What the store is given: the game's Worker's bindings but its files. */
export type FeedbackEnv = Omit<WorldEnv, 'ASSETS'>

/** An object as a page sent it: its fields may hold anything. */
type SentFields = Record<string, unknown>
interface SentKeyframe { pose?: unknown; foot?: { at?: unknown } | null; ride?: { at?: unknown } | null }
interface SentPick {
  cell?: unknown; material?: unknown; distanceM?: unknown
  nearVehicle?: { kind?: unknown; name?: unknown; distanceM?: unknown } | null
  geo?: { tile?: unknown; street?: unknown; latLon?: unknown } | null
}
/** The page's own state at the time (engine/page/recorder.ts `meta`). */
interface SentMeta extends SentFields {
  settings?: SentFields | null; gpu?: SentFields | null; governor?: SentFields | null; resolution?: SentFields | null; gpuPassMs?: SentFields | null
}
/** The report before, when the page that sent this one had crashed. */
interface SentCrash {
  sessionId?: unknown; uptimeS?: unknown; mode?: unknown; street?: unknown; graphics?: unknown; scale?: unknown; events?: unknown
  perf?: { graphics?: unknown; scale?: unknown } | null
}
/**
 * A report's `meta` as a page sends it (engine/page/recorder.ts `FeedbackPayload`, and older pages'). Anyone can post one:
 * parseSubmission has seen only that it is an object. The objects inside are named to be read with `?.`, which finds
 * nothing in a value of another kind, and what they hold is `unknown` until the code that keeps it has checked it.
 */
export interface SentReport {
  version?: unknown; sessionId?: unknown; city_id?: unknown; cityId?: unknown; grid_cell?: unknown; cell?: unknown; latLon?: unknown
  tile?: unknown; street?: unknown; release?: unknown; build?: unknown; commit?: unknown
  category?: unknown; message?: unknown; pin?: unknown; urgent?: unknown
  /** A data URL, in a report sent as JSON. */ screenshot?: unknown
  anomalies?: unknown; keyframes?: unknown
  feedback?: { category?: unknown; message?: unknown; pin?: unknown; urgent?: unknown } | null
  meta?: SentMeta | null; pick?: SentPick | null; summary?: SentFields | null; previousCrash?: SentCrash | null
}

/** Where a report is about, and the game it was sent from. */
export interface ReportPlace {
  city_id: string; grid_cell: string
  cell_x: number | null; cell_y: number | null; cell_z: number | null; lat: number | null; lon: number | null
  tile: string | null; street: string | null; release_sha: string | null; build: string | null
}
/** A screenshot or trace that came with a report. */
export interface ReportBlob { bytes: Uint8Array<ArrayBuffer>; contentType: string; contentEncoding?: string | null; /** Of its name in R2. */ ext: string }
/** What each blob's column in the report's row says. */
export interface BlobKeys { shot: string | null; trace: string | null }
type Submission = { ok: true; meta: SentReport; traceBlob: ReportBlob | null; shotBlob: ReportBlob | null } | { ok: false; status: number; error: string }

/** What the Worker answers with. */
export interface FeedbackAnswer {
  status: number; body: object; headers?: Record<string, string>
  /** What goes on after an accepted report's answer. */ asyncWork?: Promise<void>; webhookWork?: Promise<WebhookOutcome>
}
/** What became of an urgent report's webhook. */
export interface WebhookOutcome { dispatched: boolean; reason?: string; debounced?: boolean; burstCount?: number; status?: number; error?: string }

/** A row of `feedback_hotspots`, with the columns both statements below ask for. */
interface HotspotRow {
  city_id: string; grid_cell: string; report_count: number; max_severity: string; top_bucket: string; top_pipeline_system: string
  top_canonical_issue: string; sample_lat: number | null; sample_lon: number | null; sample_tile: string | null; sample_street: string | null
  last_report_id: string; last_report_at: string; latest_shot_key: string | null; latest_trace_key: string | null
  status: string; github_issue_number: number | null; resolved_release: string | null; resolved_at: string | null; updated_at: string
}
/** A row of `feedback_reports`, with the columns queryAdminHotspots asks for. */
interface ReportRow {
  id: string; created_at: string; city_id: string; grid_cell: string; category: string; message: string; pin_u: number | null; pin_v: number | null
  cell_x: number | null; cell_y: number | null; cell_z: number | null; lat: number | null; lon: number | null; tile: string | null; street: string | null
  bucket: string | null; pipeline_system: string | null; canonical_issue: string | null; severity: string | null; classifier_status: string
  r2_shot_key: string | null; r2_trace_key: string | null; context_json: string | null
}
/** What a triager sends to change a hotspot: updateHotspotStatus checks each field. */
export interface HotspotUpdate { city_id?: unknown; grid_cell?: unknown; status?: unknown; github_issue_number?: unknown; resolved_release?: unknown; resolved_at?: unknown }

export const FEEDBACK_BODY_MAX_BYTES = 5 * 1024 * 1024
export const FEEDBACK_TRACE_MAX_BYTES = 2 * 1024 * 1024
export const FEEDBACK_SHOT_MAX_BYTES = 2 * 1024 * 1024
export const FEEDBACK_CONTEXT_MAX_BYTES = 8192
export const GRID_CELL_SIZE_CELLS = 250 // 25 m grid cell (1 cell = 10 cm)
export const VALID_HOTSPOT_STATUSES = new Set(['open', 'promoted', 'resolved', 'ignored'])

// Cost guardrails (#1090): the site earns nothing, so what all visitors together can make it spend in a UTC day is
// bounded here, and what one address can send by the FEEDBACK_LIMITER binding (cloudflare.config.ts).
// A stored report writes about 13 D1 rows (free: 100,000 a day) and about 10 KiB. The database holds 500 MB on the
// free plan and nothing prunes it, so at this cap every day it fills in about 100 days.
export const FEEDBACK_DAILY_REPORTS = 500
// A Jev classification is about 3 Workers AI neurons (free: 10,000 a day). Past this the heuristic classifies.
export const FEEDBACK_DAILY_AI = 300
// A report's trace and screenshot are up to 4 MiB in R2. With the bucket expiring objects after 30 days
// (deploy/README.md), this stays under the 10 GB free tier. Past it a report keeps only its D1 row.
export const FEEDBACK_DAILY_BLOBS = 75
// With no R2 bucket bound, the blobs go to D1 (#1735). D1 holds a value or row up to 2 MB (Cloudflare's D1 limits page)
// and 500 MB a database on the free plan, so each blob is held to 512 KB (a screenshot is typically 64-100 KB, a
// gzipped trace 12-45 KB) and all of them together to 150 MB, leaving the reports' own rows room.
export const FEEDBACK_D1_BLOB_MAX_BYTES = 512 * 1024
export const FEEDBACK_D1_BLOBS_TOTAL_BYTES = 150 * 1024 * 1024
export const FEEDBACK_D1_BLOB_DAYS = 30
// Edge burst debounce for owner-only urgent triage webhooks (#2556): coalesces rapid play-session
// bursts before hitting T3's webhook coalesce window so reports never flood the agent queue.
export const FEEDBACK_WEBHOOK_DEBOUNCE_MS = 30_000
export const FEEDBACK_WEBHOOK_TIMEOUT_MS = 5_000

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS feedback_reports (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    city_id TEXT NOT NULL,
    grid_cell TEXT NOT NULL,
    category TEXT NOT NULL,
    message TEXT NOT NULL,
    pin_u REAL,
    pin_v REAL,
    cell_x INTEGER,
    cell_y INTEGER,
    cell_z INTEGER,
    lat REAL,
    lon REAL,
    tile TEXT,
    street TEXT,
    release_sha TEXT,
    build TEXT,
    r2_trace_key TEXT,
    r2_shot_key TEXT,
    trace_bytes INTEGER NOT NULL DEFAULT 0,
    shot_bytes INTEGER NOT NULL DEFAULT 0,
    context_json TEXT,
    bucket TEXT,
    pipeline_system TEXT,
    canonical_issue TEXT,
    severity TEXT,
    classifier_status TEXT NOT NULL DEFAULT 'pending',
    classified_at TEXT,
    trust_level TEXT NOT NULL DEFAULT 'untrusted'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_city_cell ON feedback_reports (city_id, grid_cell, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback_reports (created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS feedback_hotspots (
    city_id TEXT NOT NULL,
    grid_cell TEXT NOT NULL,
    report_count INTEGER NOT NULL DEFAULT 1,
    max_severity_rank INTEGER NOT NULL DEFAULT 1,
    max_severity TEXT NOT NULL DEFAULT 'low',
    top_bucket TEXT NOT NULL DEFAULT 'other',
    top_pipeline_system TEXT NOT NULL DEFAULT 'other',
    top_canonical_issue TEXT NOT NULL DEFAULT '',
    sample_lat REAL,
    sample_lon REAL,
    sample_tile TEXT,
    sample_street TEXT,
    last_report_id TEXT NOT NULL,
    last_report_at TEXT NOT NULL,
    latest_shot_key TEXT,
    latest_trace_key TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    github_issue_number INTEGER,
    resolved_release TEXT,
    resolved_at TEXT,
    trust_level TEXT NOT NULL DEFAULT 'untrusted',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (city_id, grid_cell)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_hotspots_rank ON feedback_hotspots (city_id, max_severity_rank DESC, report_count DESC, last_report_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_hotspots_status ON feedback_hotspots (status, city_id, max_severity_rank DESC, report_count DESC)`,
  `CREATE TABLE IF NOT EXISTS feedback_budget (day TEXT PRIMARY KEY, reports INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS feedback_blobs (
    report_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    content_type TEXT NOT NULL,
    content_encoding TEXT,
    bytes BLOB NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (report_id, kind)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_blobs_created ON feedback_blobs (created_at)`,
  `CREATE TABLE IF NOT EXISTS feedback_triage_webhook (
    target TEXT PRIMARY KEY,
    last_sent_at TEXT NOT NULL,
    last_report_id TEXT NOT NULL,
    burst_count INTEGER NOT NULL DEFAULT 1
  )`,
]

// One row a day. At the cap the upsert changes nothing and returns nothing, so a flood past it writes no rows.
export const CLAIM_BUDGET_SQL = `INSERT INTO feedback_budget (day, reports) VALUES (?, 1)
  ON CONFLICT(day) DO UPDATE SET reports = feedback_budget.reports + 1 WHERE feedback_budget.reports < ?
  RETURNING reports`
export const RELEASE_BUDGET_SQL = `UPDATE feedback_budget SET reports = reports - 1 WHERE day = ? AND reports > 0`

const VALID_CATEGORIES = new Set(['spot', 'bug', 'feature', 'building', 'stuck', 'vehicle', 'perf', 'other'])

let schemaInitialized = false

export async function ensureFeedbackSchema(db: Database) {
  await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)))
  schemaInitialized = true
}

/** Runs `fn`, and once more after making the tables when they are not there. */
async function withSchema<Result>(db: Database, fn: () => Promise<Result>): Promise<Result> {
  try {
    return await fn()
  } catch (err) {
    const msg = String((err as Error | null | undefined)?.message ?? err ?? '')
    if (!/no such table/i.test(msg)) throw err
    await ensureFeedbackSchema(db)
    return await fn()
  }
}

export function resetSchemaCacheForTests() {
  schemaInitialized = false
}

/** Which report of its UTC day this one is (1 is the first), or null when the day's reports are used up. */
export async function claimDailyReport(db: Database, day: string, cap = FEEDBACK_DAILY_REPORTS): Promise<number | null> {
  const res = await withSchema(db, () => db.prepare(CLAIM_BUDGET_SQL).bind(day, cap).all<{ reports: number }>())
  const n = Number(res?.results?.[0]?.reports)
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * Keeps a report's blobs in D1 (no R2 bound). Returns what each report column should say: `d1:<kind>/<id>` for a
 * stored blob, `skip:<reason>` for one dropped (too large, or the table is full), null for none or a fault. Blobs older
 * than FEEDBACK_D1_BLOB_DAYS are deleted first, as the R2 bucket's expiry would. A fault loses the blobs only.
 */
export async function storeBlobsInD1(db: Database, id: string, createdAt: string, blobs: { shot?: ReportBlob | null; trace?: ReportBlob | null }): Promise<BlobKeys> {
  const out: BlobKeys & Record<string, string | null> = { shot: null, trace: null }
  try {
    const cutoff = new Date(Date.parse(createdAt) - FEEDBACK_D1_BLOB_DAYS * 86400000).toISOString()
    await withSchema(db, () => db.prepare('DELETE FROM feedback_blobs WHERE created_at < ?').bind(cutoff).run())
    const sum = await db.prepare('SELECT COALESCE(SUM(LENGTH(bytes)), 0) AS n FROM feedback_blobs').all<{ n: number }>()
    let total = Number(sum?.results?.[0]?.n) || 0
    for (const [kind, blob] of Object.entries(blobs)) {
      if (!blob) continue
      const size = blob.bytes.byteLength
      if (size > FEEDBACK_D1_BLOB_MAX_BYTES) { out[kind] = 'skip:too_large'; continue }
      if (total + size > FEEDBACK_D1_BLOBS_TOTAL_BYTES) { out[kind] = 'skip:d1_full'; continue }
      await db
        .prepare('INSERT OR REPLACE INTO feedback_blobs (report_id, kind, content_type, content_encoding, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(id, kind, blob.contentType, blob.contentEncoding ?? null, blob.bytes, createdAt)
        .run()
      total += size
      out[kind] = `d1:${kind}/${id}`
    }
  } catch {
    // The report is still written, without the blobs it could not keep.
  }
  return out
}

/** False only when the binding says this address is over its rate: absent (local, tests) or failing, it lets through. */
async function underAddressRate(request: Request, limiter: RateLimit | undefined) {
  if (!limiter) return true
  try {
    const { success } = await limiter.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' })
    return success !== false
  } catch {
    return true // the daily budget still holds
  }
}

// 429 and 503 are answers the page keeps the report for and sends again later (recorder.ts `sendQueuedRecord`).
const later = (status: number, seconds: number, error: string): FeedbackAnswer => ({ status, body: { error }, headers: { 'Retry-After': String(seconds) } })
const secondsToUtcMidnight = (now: Date) => Math.max(1, Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000))
const STORAGE_DOWN = 'Feedback storage is not answering'

function cleanSlug(raw: unknown, max = 40, fallback = 'sf') {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_:-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, max)
  return s || fallback
}

function makeReportId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-')
  const bytes = new Uint8Array(4)
  crypto.getRandomValues(bytes)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0')
  return `fb-${stamp}-${hex}`
}

/** Resolves `(city_id, grid_cell)` and spatial metadata from a feedback payload/metadata object. */
export function deriveCityAndCell(meta: SentReport | null | undefined): ReportPlace {
  const rawCity =
    meta?.city_id ??
    meta?.cityId ??
    meta?.meta?.city_id ??
    meta?.meta?.localRealm ??
    (meta?.meta?.bay === false ? 'default' : 'sf')
  const city_id = cleanSlug(rawCity, 40, 'sf')

  const pickCell = Array.isArray(meta?.pick?.cell) && meta.pick.cell.length >= 3 ? meta.pick.cell : null
  const lastKf: SentKeyframe | null = Array.isArray(meta?.keyframes) && meta.keyframes.length ? meta.keyframes[meta.keyframes.length - 1] : null
  const poseCell =
    Array.isArray(lastKf?.pose) && lastKf.pose.length >= 3
      ? [Math.round(lastKf.pose[0] * 10), Math.round(lastKf.pose[1] * 10), Math.round(lastKf.pose[2] * 10)]
      : null
  const cell = pickCell ?? (Array.isArray(meta?.cell) && meta.cell.length >= 3 ? meta.cell : null) ?? lastKf?.foot?.at ?? lastKf?.ride?.at ?? poseCell

  let cell_x: number | null = null
  let cell_y: number | null = null
  let cell_z: number | null = null
  if (Array.isArray(cell) && cell.length >= 3 && cell.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    cell_x = Math.round(cell[0])
    cell_y = Math.round(cell[1])
    cell_z = Math.round(cell[2])
  }

  let grid_cell = typeof meta?.grid_cell === 'string' && meta.grid_cell.trim() ? cleanSlug(meta.grid_cell, 48, '') : ''
  if (!grid_cell) {
    if (cell_x !== null && cell_z !== null) {
      grid_cell = `${Math.floor(cell_x / GRID_CELL_SIZE_CELLS)}_${Math.floor(cell_z / GRID_CELL_SIZE_CELLS)}`
    } else if (typeof meta?.pick?.geo?.tile === 'string' && meta.pick.geo.tile.trim()) {
      grid_cell = cleanSlug(meta.pick.geo.tile, 48, 'global')
    } else {
      grid_cell = 'global'
    }
  }

  const latLon = meta?.pick?.geo?.latLon ?? meta?.latLon
  const lat = Array.isArray(latLon) && typeof latLon[0] === 'number' && Number.isFinite(latLon[0]) ? latLon[0] : null
  const lon = Array.isArray(latLon) && typeof latLon[1] === 'number' && Number.isFinite(latLon[1]) ? latLon[1] : null
  const tile = sanitizeUntrustedText(meta?.pick?.geo?.tile ?? meta?.tile ?? '', 40) || null
  const street = sanitizeUntrustedText(meta?.pick?.geo?.street ?? meta?.street ?? '', 100) || null
  const release_sha = sanitizeUntrustedText(meta?.meta?.release ?? meta?.release ?? '', 64) || null
  const build = sanitizeUntrustedText(meta?.meta?.build ?? meta?.build ?? '', 40) || null

  return { city_id, grid_cell, cell_x, cell_y, cell_z, lat, lon, tile, street, release_sha, build }
}

function decodeDataUrlImage(raw: unknown): ReportBlob | null {
  if (typeof raw !== 'string') return null
  const m = /^data:image\/(jpeg|webp|png);base64,([A-Za-z0-9+/=]+)$/.exec(raw)
  if (!m) return null
  const bin = atob(m[2])
  if (bin.length < 32 || bin.length > FEEDBACK_SHOT_MAX_BYTES) return null
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1]
  return { bytes, contentType: `image/${m[1]}`, ext }
}

function imageExtFromType(contentType = '', filename = '') {
  const ct = String(contentType).toLowerCase()
  if (ct.includes('webp') || filename.endsWith('.webp')) return { contentType: 'image/webp', ext: 'webp' }
  if (ct.includes('png') || filename.endsWith('.png')) return { contentType: 'image/png', ext: 'png' }
  return { contentType: 'image/jpeg', ext: 'jpg' }
}

async function parseSubmission(request: Request): Promise<Submission> {
  const cl = Number(request.headers.get('content-length') || '0')
  if (Number.isFinite(cl) && cl > FEEDBACK_BODY_MAX_BYTES) {
    return { ok: false, status: 413, error: 'Payload too large' }
  }
  const contentType = (request.headers.get('content-type') || '').toLowerCase()

  if (contentType.includes('multipart/form-data')) {
    let form: FormData
    try {
      form = await request.formData()
    } catch {
      return { ok: false, status: 400, error: 'Malformed multipart/form-data body' }
    }
    const metaField = form.get('meta')
    if (typeof metaField !== 'string' && !(metaField instanceof Blob)) {
      return { ok: false, status: 400, error: 'Missing meta field' }
    }
    let meta: SentReport | null // or any other JSON value, which the lines after it refuse
    try {
      const rawText = typeof metaField === 'string' ? metaField : await metaField.text()
      meta = JSON.parse(rawText)
    } catch {
      return { ok: false, status: 400, error: 'Malformed meta JSON' }
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      return { ok: false, status: 400, error: 'meta must be a JSON object' }
    }

    let traceBlob: ReportBlob | null = null
    const traceField = form.get('trace')
    if (traceField instanceof Blob) {
      if (traceField.size > FEEDBACK_TRACE_MAX_BYTES) {
        return { ok: false, status: 413, error: 'Trace exceeds 2 MiB limit' }
      }
      if (traceField.size > 0) {
        const bytes = new Uint8Array(await traceField.arrayBuffer())
        const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
        traceBlob = {
          bytes,
          contentType: isGzip ? 'application/json' : (traceField.type || 'application/json'),
          contentEncoding: isGzip ? 'gzip' : null,
          ext: isGzip ? 'trace.json.gz' : 'trace.json',
        }
      }
    }

    let shotBlob: ReportBlob | null = null
    const shotField = form.get('screenshot')
    if (shotField instanceof Blob && shotField.size > 0) {
      if (shotField.size > FEEDBACK_SHOT_MAX_BYTES) {
        return { ok: false, status: 413, error: 'Screenshot exceeds 2 MiB limit' }
      }
      const { contentType: shotType, ext } = imageExtFromType(shotField.type, shotField.name || '')
      shotBlob = {
        bytes: new Uint8Array(await shotField.arrayBuffer()),
        contentType: shotType,
        ext,
      }
    }

    return { ok: true, meta, traceBlob, shotBlob }
  }

  let body: SentReport | null // or any other JSON value, as above
  try {
    const text = await request.text()
    if (text.length > FEEDBACK_BODY_MAX_BYTES) {
      return { ok: false, status: 413, error: 'Payload too large' }
    }
    body = JSON.parse(text)
  } catch {
    return { ok: false, status: 400, error: 'Body must be multipart/form-data or JSON' }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Body must be a JSON object' }
  }

  const shotBlob = decodeDataUrlImage(body.screenshot)
  const cleanJson = { ...body }
  delete cleanJson.screenshot
  const traceBytes = new TextEncoder().encode(JSON.stringify(cleanJson))
  if (traceBytes.byteLength > FEEDBACK_TRACE_MAX_BYTES) {
    return { ok: false, status: 413, error: 'Trace exceeds 2 MiB limit' }
  }

  return {
    ok: true,
    meta: body,
    traceBlob: { bytes: traceBytes, contentType: 'application/json', contentEncoding: null, ext: 'trace.json' },
    shotBlob,
  }
}

/** An accepted report, for the classifier. */
interface ClassificationWork {
  db: Database; env: ClassifierEnv; id: string; createdAt: string; spatial: ReportPlace; shotKey: string | null; traceKey: string | null; fetchImpl: Fetch
  reportContext: { category: string; message: string; material: number | null; distance_m: number | null; near_vehicle: string | null; anomalies: SentAnomaly[] }
}

async function runAsyncClassification({ db, env, id, createdAt, reportContext, spatial, shotKey, traceKey, fetchImpl }: ClassificationWork): Promise<void> {
  const { classification, classifier } = await classifyFeedbackWithJev(
    {
      city_id: spatial.city_id,
      grid_cell: spatial.grid_cell,
      category: reportContext.category,
      message: reportContext.message,
      street: spatial.street,
      tile: spatial.tile,
      material: reportContext.material,
      distance_m: reportContext.distance_m,
      near_vehicle: reportContext.near_vehicle,
      anomalies: reportContext.anomalies,
    },
    env,
    { fetchImpl },
  )

  const classifiedAt = new Date().toISOString()
  const sevRank = SEVERITY_RANK[classification.severity] ?? 1
  const status = classifier === 'jev' ? 'classified' : 'fallback'

  await withSchema(db, () =>
    db.batch([
      db
        .prepare(
          `UPDATE feedback_reports
           SET bucket = ?, pipeline_system = ?, canonical_issue = ?, severity = ?, classifier_status = ?, classified_at = ?
           WHERE id = ?`,
        )
        .bind(
          classification.bucket,
          classification.pipeline_system,
          classification.canonical_issue,
          classification.severity,
          status,
          classifiedAt,
          id,
        ),
      db
        .prepare(
          `INSERT INTO feedback_hotspots (
             city_id, grid_cell, report_count, max_severity_rank, max_severity,
             top_bucket, top_pipeline_system, top_canonical_issue,
             sample_lat, sample_lon, sample_tile, sample_street,
             last_report_id, last_report_at, latest_shot_key, latest_trace_key,
             trust_level, updated_at
           ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'untrusted', ?)
           ON CONFLICT(city_id, grid_cell) DO UPDATE SET
             max_severity_rank = MAX(feedback_hotspots.max_severity_rank, excluded.max_severity_rank),
             max_severity = CASE
               WHEN excluded.max_severity_rank >= feedback_hotspots.max_severity_rank THEN excluded.max_severity
               ELSE feedback_hotspots.max_severity
             END,
             top_bucket = CASE
               WHEN excluded.max_severity_rank >= feedback_hotspots.max_severity_rank THEN excluded.top_bucket
               ELSE feedback_hotspots.top_bucket
             END,
             top_pipeline_system = CASE
               WHEN excluded.max_severity_rank >= feedback_hotspots.max_severity_rank THEN excluded.top_pipeline_system
               ELSE feedback_hotspots.top_pipeline_system
             END,
             top_canonical_issue = CASE
               WHEN excluded.max_severity_rank >= feedback_hotspots.max_severity_rank OR feedback_hotspots.top_canonical_issue = '' THEN excluded.top_canonical_issue
               ELSE feedback_hotspots.top_canonical_issue
             END,
             updated_at = excluded.updated_at`,
        )
        .bind(
          spatial.city_id,
          spatial.grid_cell,
          sevRank,
          classification.severity,
          classification.bucket,
          classification.pipeline_system,
          classification.canonical_issue,
          spatial.lat,
          spatial.lon,
          spatial.tile,
          spatial.street,
          id,
          createdAt,
          shotKey,
          traceKey,
          classifiedAt,
        ),
    ]),
  )
}

const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const SUMMARY_NUM_KEYS = [
  'durationS', 'frames', 'fpsP50', 'fpsP95', 'worstGapMs', 'stalls',
  'distanceM', 'blasts', 'crashes', 'nearMisses', 'vehiclesDriven',
  'anomalyCount', 'criticalCount', 'highCount', 'gpuIntervalMs', 'inFlightAtDismiss',
]

function finiteNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : undefined
}

function finiteNums(arr: unknown, maxLen: number): number[] | undefined {
  if (!Array.isArray(arr) || !arr.length) return undefined
  const out: number[] = []
  for (let i = 0; i < arr.length && out.length < maxLen; i++) {
    const n = finiteNum(arr[i])
    if (n === undefined) return undefined
    out.push(n)
  }
  return out.length ? out : undefined
}

function cleanKey(raw: string, max = 32) {
  return String(raw ?? '').replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, max)
}

/** A value of an anomaly's `detail` that is kept. */
type DetailValue = number | boolean | string | number[] | { [key: string]: DetailValue }

function sanitizeDetailValue(v: unknown, allowNested: boolean): DetailValue | undefined {
  if (typeof v === 'number') return finiteNum(v)
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') {
    const s = sanitizeUntrustedText(v, 96)
    return s || undefined
  }
  if (Array.isArray(v)) {
    return finiteNums(v, 6)
  }
  if (allowNested && v && typeof v === 'object') {
    const sub: Record<string, DetailValue> = {}
    let count = 0
    for (const [k, sv] of Object.entries(v)) {
      if (BLOCKED_KEYS.has(k) || count >= 12) continue
      const ck = cleanKey(k, 32)
      if (!ck || BLOCKED_KEYS.has(ck)) continue
      const cleanVal = sanitizeDetailValue(sv, false)
      if (cleanVal !== undefined) {
        sub[ck] = cleanVal
        count++
      }
    }
    return count > 0 ? sub : undefined
  }
  return undefined
}

/** An anomaly as the report's row keeps it. */
interface CompactAnomaly {
  id?: string; behindLoader?: boolean; /** Seconds. */ t?: number; at?: string; kind?: string; severity?: string; summary?: string
  where?: { cell?: number[]; tile?: string; street?: string }; detail?: Record<string, DetailValue>
}

function compactAnomaly(raw: SentAnomaly | string, { includeDetail = true, allowNested = true }: { includeDetail?: boolean; allowNested?: boolean } = {}): CompactAnomaly | string | null {
  if (typeof raw === 'string') return sanitizeUntrustedText(raw, 180)
  if (!raw || typeof raw !== 'object') return null
  const out: CompactAnomaly = {}
  const id = sanitizeUntrustedText(raw.id ?? '', 32)
  if (id) out.id = id
  if (typeof raw.behindLoader === 'boolean') out.behindLoader = raw.behindLoader
  const t = finiteNum(raw.t)
  if (t !== undefined) out.t = t
  const at = sanitizeUntrustedText(raw.at ?? '', 32)
  if (at) out.at = at
  const kind = sanitizeUntrustedText(raw.kind ?? '', 40)
  if (kind) out.kind = kind
  const severity = sanitizeUntrustedText(raw.severity ?? '', 16)
  if (severity) out.severity = severity
  const summary = sanitizeUntrustedText(raw.summary ?? '', 160)
  if (summary) out.summary = summary
  if (raw.where && typeof raw.where === 'object') {
    const where: NonNullable<CompactAnomaly['where']> = {}
    const cell = finiteNums(raw.where.cell, 3)
    if (cell && cell.length === 3) where.cell = cell
    const tile = sanitizeUntrustedText(raw.where.tile ?? '', 40)
    if (tile) where.tile = tile
    const street = sanitizeUntrustedText(raw.where.street ?? '', 100)
    if (street) where.street = street
    if (Object.keys(where).length) out.where = where
  }
  if (includeDetail && raw.detail && typeof raw.detail === 'object') {
    const detail: Record<string, DetailValue> = {}
    let count = 0
    for (const [k, v] of Object.entries(raw.detail)) {
      if (BLOCKED_KEYS.has(k) || count >= 16) continue
      const ck = cleanKey(k, 32)
      if (!ck || BLOCKED_KEYS.has(ck)) continue
      const cleanVal = ck === 'gpuIntervalMs' ? finiteNum(v)
        : ck === 'behindLoader' ? (typeof v === 'boolean' ? v : undefined)
          : sanitizeDetailValue(v, allowNested)
      if (cleanVal !== undefined) {
        detail[ck] = cleanVal
        count++
      }
    }
    if (count > 0) out.detail = detail
  }
  return Object.keys(out).length ? out : null
}

function compactSummary(raw: SentFields | null | undefined) {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, number | Record<string, number>> = {}
  for (const key of SUMMARY_NUM_KEYS) {
    const n = finiteNum(raw[key])
    if (n !== undefined) out[key] = n
  }
  if (raw.anomaliesByKind && typeof raw.anomaliesByKind === 'object') {
    const kinds: Record<string, number> = {}
    let count = 0
    for (const [k, v] of Object.entries(raw.anomaliesByKind)) {
      if (BLOCKED_KEYS.has(k) || count >= 16) continue
      const ck = cleanSlug(k, 40, '')
      const n = finiteNum(v)
      if (ck && n !== undefined && n > 0) {
        kinds[ck] = Math.round(n)
        count++
      }
    }
    if (count > 0) out.anomaliesByKind = kinds
  }
  return Object.keys(out).length ? out : undefined
}

type Settings = { graphics?: string; hud?: string } & Partial<Record<'scale' | 'fov' | 'hour' | 'rain' | 'fog', number>>
type Governor = { role?: string; scale?: number; floor?: number; shed?: number; pinned?: boolean; pinnedReason?: string }
interface LateCompile { mode: string; elapsedSec?: number; compileMs?: number; label: string; shaderId: string; overrideMask: string }
/** The page's state as the report's row keeps it. */
interface ClientContext {
  viewport?: number[]; dpr?: number; camera?: number[]; settings?: Settings; gpu?: Record<string, string>; governor?: Governor; targetFps?: number
  resolution?: Record<string, string | boolean>
  /** Milliseconds by pass, with `supported` and `mode`; null for a pass the page could not time. */ gpuPassMs?: Record<string, number | string | boolean | null>
  loaderDismissedAtMs?: number | null; inFlightAtDismiss?: number; completedAfterDismiss?: number; completedAfterDismissLabels?: string[]
  latePipelineCompileCount?: number; latePipelineCompiles?: LateCompile[]
}

function compactClient(rawMeta: SentMeta | null | undefined): ClientContext | undefined {
  if (!rawMeta || typeof rawMeta !== 'object') return undefined
  const out: ClientContext = {}
  const viewport = finiteNums(rawMeta.viewport, 2)
  if (viewport && viewport.length === 2) out.viewport = viewport.map((n) => Math.round(n))
  const dpr = finiteNum(rawMeta.dpr)
  if (dpr !== undefined) out.dpr = dpr
  const camera = finiteNums(rawMeta.camera, 6)
  if (camera && camera.length >= 3) out.camera = camera
  if (rawMeta.settings && typeof rawMeta.settings === 'object') {
    const s = rawMeta.settings
    const settings: Settings = {}
    const graphics = sanitizeUntrustedText(s.graphics ?? '', 24)
    if (graphics) settings.graphics = graphics
    const hud = sanitizeUntrustedText(s.hud ?? '', 24)
    if (hud) settings.hud = hud
    for (const key of ['scale', 'fov', 'hour', 'rain', 'fog'] as const) {
      const n = finiteNum(s[key])
      if (n !== undefined) settings[key] = n
    }
    if (Object.keys(settings).length) out.settings = settings
  }
  // Hardware and pacing (recorder.ts `meta.gpu`, `governor`, `targetFps`, `resolution`), field by field: never `env`,
  // which carries the user agent.
  if (rawMeta.gpu && typeof rawMeta.gpu === 'object') {
    const gpu: Record<string, string> = {}
    for (const key of ['vendor', 'architecture', 'device', 'description']) {
      const v = sanitizeUntrustedText(rawMeta.gpu[key] ?? '', 120)
      if (v) gpu[key] = v
    }
    if (Object.keys(gpu).length) out.gpu = gpu
  }
  if (rawMeta.governor && typeof rawMeta.governor === 'object') {
    const g = rawMeta.governor
    const governor: Governor = {}
    const role = sanitizeUntrustedText(g.role ?? '', 24)
    if (role) governor.role = role
    for (const key of ['scale', 'floor', 'shed'] as const) {
      const n = finiteNum(g[key])
      if (n !== undefined) governor[key] = n
    }
    // A pinned scale holds `scale` and `floor` equal (res-governor.ts, #1879): without the reason a report reads as a governor that did nothing.
    if (typeof g.pinned === 'boolean') governor.pinned = g.pinned
    const pinnedReason = sanitizeUntrustedText(g.pinnedReason ?? '', 24)
    if (pinnedReason) governor.pinnedReason = pinnedReason
    if (Object.keys(governor).length) out.governor = governor
  }
  const targetFps = finiteNum(rawMeta.targetFps)
  if (targetFps !== undefined) out.targetFps = targetFps
  if (rawMeta.resolution && typeof rawMeta.resolution === 'object') {
    const r = rawMeta.resolution
    const resolution: Record<string, string | boolean> = {}
    for (const key of ['setup', 'detected']) {
      const v = sanitizeUntrustedText(r[key] ?? '', 24)
      if (v) resolution[key] = v
    }
    for (const key of ['auto', 'autoDetected', 'fixed']) {
      if (typeof r[key] === 'boolean') resolution[key] = r[key]
    }
    if (Object.keys(resolution).length) out.resolution = resolution
  }
  if (rawMeta.gpuPassMs && typeof rawMeta.gpuPassMs === 'object' && !Array.isArray(rawMeta.gpuPassMs)) {
    const gp = rawMeta.gpuPassMs
    const gpuPassMs: NonNullable<ClientContext['gpuPassMs']> = {}
    if (typeof gp.supported === 'boolean') gpuPassMs.supported = gp.supported
    if (gp.mode === 'full' || gp.mode === 'clock' || gp.mode === 'none') gpuPassMs.mode = gp.mode
    for (const key of [
      'totalGpuMs', 'marchMs', 'marchSpan', 'spanMs', 'stampedPasses',
      'queueWaitMs', 'gpuInFlight', 'gpuIntervalMs',
      'marchVis', 'marchShade', 'gtao', 'froxelFog', 'volClouds',
      'water', 'heroMesh', 'glow', 'taa', 'groundTrails', 'windField',
      'brickSurface', 'optics', 'overlays',
      'gi', 'restir', 'dynShadows', 'clusterLights', 'skyLut', 'sun', 'other',
    ]) {
      if (gp[key] === null) {
        gpuPassMs[key] = null
        continue
      }
      const n = finiteNum(gp[key])
      if (n !== undefined && n >= 0) gpuPassMs[key] = n
    }
    if (Object.keys(gpuPassMs).length) out.gpuPassMs = gpuPassMs
  }
  const dismissed = finiteNum(rawMeta.loaderDismissedAtMs)
  if (rawMeta.loaderDismissedAtMs === null) out.loaderDismissedAtMs = null
  else if (dismissed !== undefined) out.loaderDismissedAtMs = dismissed
  for (const key of ['inFlightAtDismiss', 'completedAfterDismiss', 'latePipelineCompileCount'] as const) {
    const n = rawMeta[key] as number // isSafeInteger refuses anything else
    if (Number.isSafeInteger(n) && n >= 0) out[key] = n
  }
  if (Array.isArray(rawMeta.completedAfterDismissLabels)) {
    const labels = rawMeta.completedAfterDismissLabels.slice(0, 16)
      .filter((label) => typeof label === 'string').map((label: string) => sanitizeUntrustedText(label, 64)).filter(Boolean)
    if (labels.length) out.completedAfterDismissLabels = labels
  }
  if (Array.isArray(rawMeta.latePipelineCompiles) && rawMeta.latePipelineCompiles.length) {
    const items: LateCompile[] = []
    for (const raw of rawMeta.latePipelineCompiles.slice(-16)) {
      if (!raw || typeof raw !== 'object') continue
      const label = sanitizeUntrustedText(raw.label ?? '', 64)
      const shaderId = sanitizeUntrustedText(raw.shaderId ?? label, 64)
      const overrideMask = sanitizeUntrustedText(raw.overrideMask ?? 'none', 80)
      const mode = sanitizeUntrustedText(raw.mode ?? 'play', 24)
      const compileMs = finiteNum(raw.compileMs)
      const elapsedSec = finiteNum(raw.elapsedSec)
      if (!label && !shaderId) continue
      items.push({
        label: label || shaderId,
        shaderId: shaderId || label,
        overrideMask: overrideMask || 'none',
        ...(compileMs !== undefined && compileMs >= 0 ? { compileMs } : {}),
        ...(elapsedSec !== undefined && elapsedSec >= 0 ? { elapsedSec } : {}),
        mode: mode || 'play',
      })
    }
    if (items.length) {
      const explicitCount = finiteNum(rawMeta.latePipelineCompileCount)
      out.latePipelineCompileCount = explicitCount !== undefined && explicitCount >= items.length
        ? Math.floor(explicitCount)
        : rawMeta.latePipelineCompiles.length
      out.latePipelineCompiles = items
    }
  }
  return Object.keys(out).length ? out : undefined
}

function extractCodeCommit(meta: SentReport | null | undefined, build: string | null) {
  const explicit = sanitizeUntrustedText(meta?.meta?.commit ?? meta?.commit ?? '', 40)
  if (/^[0-9a-f]{7,40}$/i.test(explicit)) return explicit.slice(0, 12).toLowerCase()
  const m = /@([0-9a-f]{7,40})$/i.exec(String(build ?? ''))
  return m ? m[1].slice(0, 12).toLowerCase() : undefined
}

const CRITICAL_ANOMALY_KINDS = new Set([
  'unclean_exit',
  'worker_lost',
  'gpu_fault',
  'device_lost',
  'runtime_error',
  'nan_state',
])
const HIGH_ANOMALY_KINDS = new Set(['memory_pressure'])

function anomalyPriority(item: SentAnomaly) {
  if (!item || typeof item !== 'object') return 0
  const sev = typeof item.severity === 'string' ? item.severity.toLowerCase() : ''
  const kind = typeof item.kind === 'string' ? item.kind.toLowerCase() : ''
  if (sev === 'critical' || CRITICAL_ANOMALY_KINDS.has(kind)) return 3
  if (sev === 'high' || HIGH_ANOMALY_KINDS.has(kind)) return 2
  return 1
}

/** Keeps critical/high anomalies ahead of lower-severity repeats when capping (#1282), preserving order. */
export function selectPriorityAnomalies(anomalies: unknown, limit: number): SentAnomaly[] {
  if (!Array.isArray(anomalies) || limit <= 0) return []
  if (anomalies.length <= limit) return anomalies.slice()
  const chosen: number[] = []
  for (const tier of [3, 2, 1, 0]) {
    for (let i = anomalies.length - 1; i >= 0 && chosen.length < limit; i--) {
      if (anomalyPriority(anomalies[i]) === tier) chosen.push(i)
    }
  }
  chosen.sort((a, b) => a - b)
  return chosen.map((i) => anomalies[i])
}

/** The crash before this report as its row keeps it. */
interface CompactCrash { sessionId?: string; uptimeS?: number; mode?: string; street?: string; graphics?: string; scale?: number; recentEvents?: string[] }

function compactPreviousCrash(raw: SentCrash | null | undefined): CompactCrash | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: CompactCrash = {}
  const sessionId = sanitizeUntrustedText(raw.sessionId ?? '', 64)
  if (sessionId) out.sessionId = sessionId
  const uptimeS = finiteNum(raw.uptimeS)
  if (uptimeS !== undefined) out.uptimeS = uptimeS
  const mode = sanitizeUntrustedText(raw.mode ?? '', 24)
  if (mode) out.mode = mode
  const street = sanitizeUntrustedText(raw.street ?? '', 100)
  if (street) out.street = street
  const graphics = sanitizeUntrustedText(raw.perf?.graphics ?? raw.graphics ?? '', 24)
  if (graphics) out.graphics = graphics
  const scale = finiteNum(raw.perf?.scale ?? raw.scale)
  if (scale !== undefined) out.scale = scale
  const events = Array.isArray(raw.events)
    ? raw.events.slice(-4).map((e: { kind?: unknown } | null) => sanitizeUntrustedText(e?.kind ?? '', 40)).filter(Boolean)
    : []
  if (events.length) out.recentEvents = events
  return Object.keys(out).length ? out : undefined
}

export function buildBoundedContextJson(meta: SentReport | null | undefined, spatial: Pick<ReportPlace, 'tile' | 'street' | 'lat' | 'lon' | 'release_sha' | 'build'>, anomalies: unknown, { urgent = false, ownerVerified = false }: { urgent?: boolean; ownerVerified?: boolean } = {}): string {
  const pick = meta?.pick && typeof meta.pick === 'object'
    ? {
      cell: Array.isArray(meta.pick.cell) ? meta.pick.cell.slice(0, 3) : undefined,
      ...(typeof meta.pick.material === 'number' && Number.isFinite(meta.pick.material) ? { material: meta.pick.material } : {}),
      ...(typeof meta.pick.distanceM === 'number' && Number.isFinite(meta.pick.distanceM) ? { distanceM: meta.pick.distanceM } : {}),
      ...(meta.pick.nearVehicle && typeof meta.pick.nearVehicle === 'object'
        ? {
          nearVehicle: {
            kind: sanitizeUntrustedText(meta.pick.nearVehicle.kind ?? '', 32) || undefined,
            name: sanitizeUntrustedText(meta.pick.nearVehicle.name ?? '', 48) || undefined,
            distanceM: typeof meta.pick.nearVehicle.distanceM === 'number' && Number.isFinite(meta.pick.nearVehicle.distanceM)
              ? meta.pick.nearVehicle.distanceM
              : undefined,
          },
        }
        : {}),
      geo: meta.pick.geo && typeof meta.pick.geo === 'object'
        ? {
          tile: spatial.tile,
          street: spatial.street,
          latLon: spatial.lat !== null && spatial.lon !== null ? [spatial.lat, spatial.lon] : undefined,
        }
        : undefined,
    }
    : undefined

  const sessionId = sanitizeUntrustedText(meta?.sessionId ?? '', 64) || undefined
  const commit = extractCodeCommit(meta, spatial.build)
  const summary = compactSummary(meta?.summary)
  const client = compactClient(meta?.meta)
  const previousCrash = compactPreviousCrash(meta?.previousCrash)
  const recent = selectPriorityAnomalies(anomalies, 12)

  const core = {
    version: typeof meta?.version === 'number' ? meta.version : 1,
    ...(sessionId ? { sessionId } : {}),
    release: spatial.release_sha,
    build: spatial.build,
    ...(commit ? { commit } : {}),
    bay: meta?.meta?.bay ?? undefined,
    localRealm: sanitizeUntrustedText(meta?.meta?.localRealm ?? '', 40) || undefined,
    ...(pick ? { pick } : {}),
    ...(client ? { client } : {}),
    ...(summary ? { summary } : {}),
    ...(previousCrash ? { previousCrash } : {}),
    ...(ownerVerified ? { ownerVerified: true } : {}),
    ...(urgent ? { urgent: true } : {}),
  }

  const encoder = new TextEncoder()
  const candidates = [
    () => ({ ...core, anomalies: recent.map((a) => compactAnomaly(a, { includeDetail: true, allowNested: true })).filter(Boolean) }),
    () => ({ ...core, anomalies: selectPriorityAnomalies(recent, 8).map((a) => compactAnomaly(a, { includeDetail: true, allowNested: false })).filter(Boolean) }),
    () => ({ ...core, anomalies: selectPriorityAnomalies(recent, 6).map((a) => compactAnomaly(a, { includeDetail: false, allowNested: false })).filter(Boolean) }),
    // The anomalies are what triage reads: the earlier crash's summary goes before they do.
    () => ({ ...core, previousCrash: undefined, anomalies: selectPriorityAnomalies(recent, 6).map((a) => compactAnomaly(a, { includeDetail: false, allowNested: false })).filter(Boolean) }),
    () => ({ ...core, anomalies: [] }),
    () => ({ version: core.version, release: core.release, build: core.build, ...(commit ? { commit } : {}), ...(ownerVerified ? { ownerVerified: true } : {}), ...(urgent ? { urgent: true } : {}) }),
  ]
  for (const buildCandidate of candidates) {
    const raw = JSON.stringify(buildCandidate())
    if (encoder.encode(raw).byteLength <= FEEDBACK_CONTEXT_MAX_BYTES) return raw
  }
  return JSON.stringify({
    version: core.version,
    release: core.release,
    build: core.build,
    ...(ownerVerified ? { ownerVerified: true } : {}),
    ...(urgent ? { urgent: true } : {}),
  })
}

const WEBHOOK_ENCODER = new TextEncoder()

// Atomic claim: succeeds only when no row exists or the previous window has elapsed (#2556).
export const CLAIM_WEBHOOK_WINDOW_SQL = `INSERT INTO feedback_triage_webhook (target, last_sent_at, last_report_id, burst_count)
  VALUES (?, ?, ?, 1)
  ON CONFLICT(target) DO UPDATE SET
    last_sent_at = excluded.last_sent_at,
    last_report_id = excluded.last_report_id,
    burst_count = 1
  WHERE feedback_triage_webhook.last_sent_at <= ?
  RETURNING last_sent_at`
export const RELEASE_WEBHOOK_WINDOW_SQL = `DELETE FROM feedback_triage_webhook WHERE target = ? AND last_report_id = ?`
// Do NOT overwrite last_report_id during a burst bump so an in-flight leader that fails can still release its claim (#2556).
export const BUMP_WEBHOOK_BURST_SQL = `UPDATE feedback_triage_webhook SET burst_count = burst_count + 1 WHERE target = ? RETURNING burst_count`

/** True only when both webhook URL and HMAC signing secret are configured (never sends unsigned webhooks). */
export function isUrgentWebhookConfigured(env: Pick<FeedbackEnv, 'TRIAGE_WEBHOOK_URL' | 'TRIAGE_WEBHOOK_SECRET'> | undefined) {
  return Boolean(String(env?.TRIAGE_WEBHOOK_URL || '').trim() && String(env?.TRIAGE_WEBHOOK_SECRET || '').trim())
}

/** Computes `sha256=<hex>` HMAC signature for an urgent triage webhook payload. */
export async function signWebhookPayload(secret: string, rawBody: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    WEBHOOK_ENCODER.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, WEBHOOK_ENCODER.encode(rawBody)))
  let hex = ''
  for (let i = 0; i < mac.length; i++) hex += mac[i].toString(16).padStart(2, '0')
  return `sha256=${hex}`
}

/** An urgent report to announce: nothing its player wrote. */
export interface UrgentReport {
  /** Without one every report is announced by itself. */ db?: Database | null; env: Pick<FeedbackEnv, 'TRIAGE_WEBHOOK_URL' | 'TRIAGE_WEBHOOK_SECRET' | 'TRIAGE_WEBHOOK_DEBOUNCE_MS'>
  target?: string; reportId: string; city_id: string; grid_cell: string; category: string; createdAt: string; fetchImpl?: Fetch
}

/**
 * Dispatches a signed, untrusted-text-free urgent triage webhook for an owner-authenticated report.
 * Claims a per-target D1 debounce window atomically and releases the claim on delivery failure so the next
 * urgent report can retry immediately instead of being dropped inside a stale window.
 */
export async function dispatchUrgentWebhook({
  db,
  env,
  target = 'prod',
  reportId,
  city_id,
  grid_cell,
  category,
  createdAt,
  fetchImpl = fetch,
}: UrgentReport): Promise<WebhookOutcome> {
  if (!isUrgentWebhookConfigured(env)) return { dispatched: false, reason: 'unconfigured' }
  const webhookUrl = String(env.TRIAGE_WEBHOOK_URL).trim()
  const secret = String(env.TRIAGE_WEBHOOK_SECRET).trim()

  const rawDebounce = Number(env?.TRIAGE_WEBHOOK_DEBOUNCE_MS)
  const debounceMs = Number.isFinite(rawDebounce) && rawDebounce >= 0 ? rawDebounce : FEEDBACK_WEBHOOK_DEBOUNCE_MS
  const nowMs = Date.parse(createdAt) || Date.now()
  const cutoffIso = new Date(nowMs - debounceMs).toISOString()
  const safeTarget = target === 'dev' ? 'dev' : 'prod'
  let claimedWindow = false

  if (db && debounceMs > 0) {
    try {
      const claimed = await withSchema(db, () =>
        db.prepare(CLAIM_WEBHOOK_WINDOW_SQL).bind(safeTarget, createdAt, reportId, cutoffIso).all(),
      )
      if (!claimed?.results?.length) {
        const bumped = await db.prepare(BUMP_WEBHOOK_BURST_SQL).bind(safeTarget).all<{ burst_count: number }>()
        const burstCount = Number(bumped?.results?.[0]?.burst_count) || 2
        return { dispatched: false, debounced: true, burstCount }
      }
      claimedWindow = true
    } catch {
      // Never block urgent owner webhook dispatch on debounce bookkeeping errors.
    }
  }

  // SECURITY: never include player message text or classifier prose in webhook payloads.
  const payload = JSON.stringify({
    event: 'feedback.urgent',
    target: safeTarget,
    reportId,
    city_id,
    grid_cell,
    category,
    createdAt,
  })

  const headers = {
    'Content-Type': 'application/json',
    'X-Voxelwright-Signature': await signWebhookPayload(secret, payload),
  }

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), FEEDBACK_WEBHOOK_TIMEOUT_MS)
  try {
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers,
      body: payload,
      signal: ac.signal,
    })
    if (!res.ok && claimedWindow && db) {
      await db.prepare(RELEASE_WEBHOOK_WINDOW_SQL).bind(safeTarget, reportId).run().catch(() => {})
    }
    return { dispatched: res.ok, status: res.status }
  } catch (err) {
    if (claimedWindow && db) {
      await db.prepare(RELEASE_WEBHOOK_WINDOW_SQL).bind(safeTarget, reportId).run().catch(() => {})
    }
    return { dispatched: false, error: String((err as Error | null | undefined)?.message ?? err).slice(0, 120) }
  } finally {
    clearTimeout(timer)
  }
}

export interface IngestOptions {
  ctx?: RunContext; fetchImpl?: Fetch
  /** The sender is already known to be the owner. */ ownerVerified?: boolean
  /** Asks whether they are; called only after the cheaper checks. */ verifyOwner?: (() => Promise<boolean>) | null
  /** `dev` or `prod`. */ target?: string
}

/**
 * Handles `POST /api/feedback`:
 * Checks the address's rate before reading the body or verifying any Access JWT, validates the multipart/JSON payload,
 * claims one report of the day's budget, writes metadata + hotspot bump to D1 (and trace + screenshot to R2 when
 * bound and in budget), schedules async classification via `ctx.waitUntil` (Jev in budget, the heuristic past it),
 * optionally dispatches an owner-authenticated urgent triage webhook, and returns `202 Accepted` quickly.
 */
export async function ingestFeedback(request: Request, env: FeedbackEnv | undefined, { ctx, fetchImpl = fetch, ownerVerified = false, verifyOwner = null, target = 'prod' }: IngestOptions = {}): Promise<FeedbackAnswer> {
  const db = env?.FEEDBACK_DB
  if (!db) {
    return { status: 503, body: { error: 'Feedback storage is not configured' } }
  }
  if (!(await underAddressRate(request, env.FEEDBACK_LIMITER))) {
    return later(429, 60, 'Too many reports from this address; try again in a minute')
  }

  const parsed = await parseSubmission(request)
  if (!parsed.ok) {
    return { status: parsed.status, body: { error: parsed.error } }
  }

  const { meta, traceBlob, shotBlob } = parsed
  const rawCategory = String(meta?.feedback?.category ?? meta?.category ?? '').trim().toLowerCase()
  const category = VALID_CATEGORIES.has(rawCategory) ? rawCategory : (rawCategory ? 'other' : '')
  const message = sanitizeUntrustedText(meta?.feedback?.message ?? meta?.message ?? '', 2000)

  const rawPin = meta?.feedback?.pin ?? meta?.pin
  const hasPin =
    Array.isArray(rawPin) &&
    rawPin.length === 2 &&
    Number.isFinite(Number(rawPin[0])) &&
    Number.isFinite(Number(rawPin[1]))
  const pin_u = hasPin ? Math.max(0, Math.min(1, Math.round(Number(rawPin[0]) * 1000) / 1000)) : null
  const pin_v = hasPin ? Math.max(0, Math.min(1, Math.round(Number(rawPin[1]) * 1000) / 1000)) : null

  if (!message && !category && !hasPin) {
    return { status: 400, body: { error: 'Feedback must include a message, category chip, or pin' } }
  }

  const now = new Date()
  const createdAt = now.toISOString()
  const id = makeReportId(now)
  const spatial = deriveCityAndCell(meta)
  const datePrefix = createdAt.slice(0, 10)
  // The report is prepared before the claim: between the claim and the row only guarded writes run.
  const normalizedCategory = category || (hasPin ? 'spot' : 'other')
  const storedMessage = message || (normalizedCategory === 'spot' ? 'This spot looks wrong' : normalizedCategory === 'bug' ? 'Bug / glitch' : normalizedCategory === 'feature' ? 'Request a place / feature' : 'Pinned spot')
  const urgentRequested = Boolean(meta?.feedback?.urgent === true || meta?.urgent === true)
  // Verify Access JWT only after rate limiting and payload validation so unauthenticated floods never trigger signature/JWKS work.
  let isOwner = Boolean(ownerVerified)
  if (!isOwner && typeof verifyOwner === 'function') {
    try {
      isOwner = Boolean(await verifyOwner())
    } catch {
      isOwner = false
    }
  }
  const urgentAuthorized = Boolean(isOwner && urgentRequested && isUrgentWebhookConfigured(env))
  const anomalies = selectPriorityAnomalies(meta?.anomalies, 12)
  const contextJson = buildBoundedContextJson(meta, spatial, anomalies, { urgent: urgentAuthorized, ownerVerified: isOwner })
  let nth: number | null
  try {
    nth = await claimDailyReport(db, datePrefix)
  } catch {
    return later(503, 3600, STORAGE_DOWN)
  }
  if (nth === null) return later(429, secondsToUtcMidnight(now), 'Today’s reports are full; this one can be sent tomorrow')
  const blobsInBudget = nth <= FEEDBACK_DAILY_BLOBS
  const r2 = blobsInBudget ? env.FEEDBACK_R2 || null : null
  let traceKey = r2 && traceBlob ? `feedback/${spatial.city_id}/${datePrefix}/${id}.${traceBlob.ext}` : null
  let shotKey = r2 && shotBlob ? `feedback/${spatial.city_id}/${datePrefix}/${id}.${shotBlob.ext}` : null

  const r2Meta = {
    cityId: spatial.city_id,
    gridCell: spatial.grid_cell,
    trustLevel: 'untrusted',
  }

  // The blobs go first, and one that fails only loses itself: the report's row is still written, without its key.
  // Failing the request after the row was written would make the page send the report, and count it, twice.
  // `put` is called only with a key, and a key is made only when there is a bucket and that blob: hence each `!`.
  const put = async (key: string, bytes: Uint8Array<ArrayBuffer>, httpMetadata: { contentEncoding?: string; contentType: string }) => {
    try {
      await r2!.put(key, bytes, { httpMetadata, customMetadata: r2Meta })
      return key
    } catch {
      return null
    }
  }
  ;[traceKey, shotKey] = await Promise.all([
    traceKey
      ? put(traceKey, traceBlob!.bytes, {
        contentType: traceBlob!.contentType,
        ...(traceBlob!.contentEncoding ? { contentEncoding: traceBlob!.contentEncoding } : {}),
      })
      : null,
    shotKey ? put(shotKey, shotBlob!.bytes, { contentType: shotBlob!.contentType }) : null,
  ])

  // No R2 bound: the blobs go to D1 instead. `rowShotKey` and `rowTraceKey` are what the report row says, a dropped
  // blob included; the hotspot and the classifier only ever get a key that holds something.
  let rowShotKey = shotKey
  let rowTraceKey = traceKey
  if (blobsInBudget && !env.FEEDBACK_R2 && (traceBlob || shotBlob)) {
    const d1 = await storeBlobsInD1(db, id, createdAt, { shot: shotBlob, trace: traceBlob })
    rowShotKey = d1.shot
    rowTraceKey = d1.trace
    shotKey = d1.shot?.startsWith('d1:') ? d1.shot : null
    traceKey = d1.trace?.startsWith('d1:') ? d1.trace : null
  }

  const initialBucket = normalizedCategory === 'spot' || normalizedCategory === 'building'
    ? 'spot_wrong'
    : normalizedCategory === 'feature'
      ? 'feature_request'
      : normalizedCategory === 'other'
        ? 'other'
        : 'bug_glitch'

  const dbWrite = async () => {
    if (!schemaInitialized) {
      // Fast path skips DDL; lazy recovery creates tables once if D1 hasn't been migrated yet.
      schemaInitialized = true
    }
    return withSchema(db, () =>
      db.batch([
        db
          .prepare(
            `INSERT INTO feedback_reports (
               id, created_at, city_id, grid_cell, category, message,
               pin_u, pin_v, cell_x, cell_y, cell_z, lat, lon, tile, street,
               release_sha, build, r2_trace_key, r2_shot_key, trace_bytes, shot_bytes,
               context_json, classifier_status, trust_level
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'untrusted')`,
          )
          .bind(
            id,
            createdAt,
            spatial.city_id,
            spatial.grid_cell,
            normalizedCategory,
            storedMessage,
            pin_u,
            pin_v,
            spatial.cell_x,
            spatial.cell_y,
            spatial.cell_z,
            spatial.lat,
            spatial.lon,
            spatial.tile,
            spatial.street,
            spatial.release_sha,
            spatial.build,
            rowTraceKey,
            rowShotKey,
            traceBlob?.bytes.byteLength ?? 0,
            shotBlob?.bytes.byteLength ?? 0,
            contextJson,
          ),
        db
          .prepare(
            `INSERT INTO feedback_hotspots (
               city_id, grid_cell, report_count, max_severity_rank, max_severity,
               top_bucket, top_pipeline_system, top_canonical_issue,
               sample_lat, sample_lon, sample_tile, sample_street,
               last_report_id, last_report_at, latest_shot_key, latest_trace_key,
               status, trust_level, updated_at
             ) VALUES (?, ?, 1, 1, 'low', ?, 'other', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'untrusted', ?)
             ON CONFLICT(city_id, grid_cell) DO UPDATE SET
               report_count = feedback_hotspots.report_count + 1,
               status = CASE
                 WHEN feedback_hotspots.status = 'resolved' THEN 'open'
                 ELSE feedback_hotspots.status
               END,
               resolved_release = CASE
                 WHEN feedback_hotspots.status = 'resolved' THEN NULL
                 ELSE feedback_hotspots.resolved_release
               END,
               resolved_at = CASE
                 WHEN feedback_hotspots.status = 'resolved' THEN NULL
                 ELSE feedback_hotspots.resolved_at
               END,
               sample_lat = COALESCE(excluded.sample_lat, feedback_hotspots.sample_lat),
               sample_lon = COALESCE(excluded.sample_lon, feedback_hotspots.sample_lon),
               sample_tile = COALESCE(excluded.sample_tile, feedback_hotspots.sample_tile),
               sample_street = COALESCE(excluded.sample_street, feedback_hotspots.sample_street),
               last_report_id = excluded.last_report_id,
               last_report_at = excluded.last_report_at,
               latest_shot_key = COALESCE(excluded.latest_shot_key, feedback_hotspots.latest_shot_key),
               latest_trace_key = COALESCE(excluded.latest_trace_key, feedback_hotspots.latest_trace_key),
               updated_at = excluded.updated_at`,
          )
          .bind(
            spatial.city_id,
            spatial.grid_cell,
            initialBucket,
            storedMessage.slice(0, 100),
            spatial.lat,
            spatial.lon,
            spatial.tile,
            spatial.street,
            id,
            createdAt,
            shotKey,
            traceKey,
            createdAt,
          ),
      ]),
    )
  }

  try {
    await dbWrite()
  } catch {
    // Give the claimed place back, so a storage fault does not leave the day's reports spent once storage recovers;
    // not when a blob was stored, which would let the day's uploads pass FEEDBACK_DAILY_BLOBS.
    // D1 blobs are deleted with the refused row, so only an R2 blob that stays keeps the place.
    if (!r2 && (traceKey || shotKey)) await db.prepare('DELETE FROM feedback_blobs WHERE report_id = ?').bind(id).run().catch(() => {})
    if (!r2 || (!traceKey && !shotKey)) await db.prepare(RELEASE_BUDGET_SQL).bind(datePrefix).run().catch(() => {})
    return later(503, 3600, STORAGE_DOWN)
  }

  const asyncWork = runAsyncClassification({
    db,
    // With neither JEV_URL nor AI, classifyFeedbackWithJev answers with its heuristic.
    env: nth <= FEEDBACK_DAILY_AI ? env : {},
    id,
    createdAt,
    reportContext: {
      category: normalizedCategory,
      message: storedMessage,
      material: typeof meta?.pick?.material === 'number' && Number.isFinite(meta.pick.material) ? meta.pick.material : null,
      distance_m: typeof meta?.pick?.distanceM === 'number' && Number.isFinite(meta.pick.distanceM) ? meta.pick.distanceM : null,
      near_vehicle: sanitizeUntrustedText(meta?.pick?.nearVehicle?.name ?? '', 48) || null,
      anomalies,
    },
    spatial,
    shotKey,
    traceKey,
    fetchImpl,
  }).catch(() => {
    // Async classifier failure never invalidates the accepted 202 ingestion.
  })

  const webhookWork = urgentAuthorized
    ? dispatchUrgentWebhook({
      db,
      env,
      target,
      reportId: id,
      city_id: spatial.city_id,
      grid_cell: spatial.grid_cell,
      category: normalizedCategory,
      createdAt,
      fetchImpl,
    }).catch(() => ({ dispatched: false, error: 'webhook-failed' }))
    : null

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(asyncWork)
    if (webhookWork) ctx.waitUntil(webhookWork)
  }

  return {
    status: 202,
    body: {
      ok: true,
      accepted: true,
      id,
      city_id: spatial.city_id,
      grid_cell: spatial.grid_cell,
      traceKey: rowTraceKey,
      shotKey: rowShotKey,
      urgent: urgentAuthorized,
      storage: { d1: true, r2: Boolean(r2 && (traceKey || shotKey)), blobs: Boolean(traceKey || shotKey) },
    },
    asyncWork,
    ...(webhookWork ? { webhookWork } : {}),
  }
}

function formatHotspotRow(r: HotspotRow) {
  return {
    city_id: r.city_id,
    grid_cell: r.grid_cell,
    report_count: Number(r.report_count) || 0,
    max_severity: r.max_severity || 'low',
    bucket: r.top_bucket || 'other',
    pipeline_system: r.top_pipeline_system || 'other',
    canonical_issue: sanitizeUntrustedText(r.top_canonical_issue || '', 120),
    sample_lat: r.sample_lat ?? null,
    sample_lon: r.sample_lon ?? null,
    sample_tile: r.sample_tile ?? null,
    sample_street: sanitizeUntrustedText(r.sample_street || '', 100) || null,
    last_report_id: r.last_report_id,
    last_report_at: r.last_report_at,
    latest_shot_key: r.latest_shot_key ?? null,
    latest_trace_key: r.latest_trace_key ?? null,
    status: r.status || 'open',
    github_issue_number: r.github_issue_number !== undefined && r.github_issue_number !== null ? Number(r.github_issue_number) : null,
    resolved_release: r.resolved_release ?? null,
    resolved_at: r.resolved_at ?? null,
    updated_at: r.updated_at ?? null,
    untrusted: true,
  }
}

/**
 * Handles `GET /api/admin/hotspots`:
 * Returns multi-city aggregated hotspots keyed by `(city_id, grid_cell)`.
 * All returned user/classifier strings are explicitly marked untrusted and never meant for coding agents.
 */
export async function queryAdminHotspots(url: URL, env: Pick<FeedbackEnv, 'FEEDBACK_DB'> | undefined): Promise<FeedbackAnswer> {
  const db = env?.FEEDBACK_DB
  if (!db) {
    return { status: 503, body: { error: 'Feedback database is not configured' } }
  }

  const cityRaw = url.searchParams.get('city_id')
  const city_id = cityRaw ? cleanSlug(cityRaw, 40, '') : null
  const cellRaw = url.searchParams.get('grid_cell')
  const grid_cell = cellRaw ? cleanSlug(cellRaw, 48, '') : null
  const bucketRaw = url.searchParams.get('bucket')
  const bucket = bucketRaw && JEV_BUCKETS.includes(bucketRaw) ? bucketRaw : null
  const systemRaw = url.searchParams.get('pipeline_system')
  const pipeline_system = systemRaw && JEV_PIPELINE_SYSTEMS.includes(systemRaw) ? systemRaw : null
  const severityRaw = url.searchParams.get('severity')
  const severity = severityRaw && JEV_SEVERITIES.includes(severityRaw) ? severityRaw : null
  const statusRaw = url.searchParams.get('status')
  const hotspotStatus = statusRaw && VALID_HOTSPOT_STATUSES.has(statusRaw) ? statusRaw : null

  const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || '50') || 50))
  const offset = Math.max(0, Math.min(10_000, Number(url.searchParams.get('offset') || '0') || 0))

  const where: string[] = []
  const params: string[] = []
  if (city_id) { where.push('city_id = ?'); params.push(city_id) }
  if (grid_cell) { where.push('grid_cell = ?'); params.push(grid_cell) }
  if (bucket) { where.push('top_bucket = ?'); params.push(bucket) }
  if (pipeline_system) { where.push('top_pipeline_system = ?'); params.push(pipeline_system) }
  if (severity) { where.push('max_severity = ?'); params.push(severity) }
  if (hotspotStatus) { where.push('status = ?'); params.push(hotspotStatus) }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const sql = `SELECT
      city_id, grid_cell, report_count, max_severity, top_bucket, top_pipeline_system,
      top_canonical_issue, sample_lat, sample_lon, sample_tile, sample_street,
      last_report_id, last_report_at, latest_shot_key, latest_trace_key,
      status, github_issue_number, resolved_release, resolved_at, updated_at
    FROM feedback_hotspots
    ${whereSql}
    ORDER BY max_severity_rank DESC, report_count DESC, last_report_at DESC
    LIMIT ? OFFSET ?`

  const rowsRes = await withSchema(db, () =>
    db.prepare(sql).bind(...params, limit, offset).all<HotspotRow>(),
  )

  const hotspots = (rowsRes?.results ?? []).map(formatHotspotRow)

  let reports = undefined
  if (city_id && grid_cell) {
    const repRes = await withSchema(db, () =>
      db
        .prepare(
          `SELECT id, created_at, city_id, grid_cell, category, message, pin_u, pin_v,
                  cell_x, cell_y, cell_z, lat, lon, tile, street,
                  bucket, pipeline_system, canonical_issue, severity, classifier_status,
                  r2_shot_key, r2_trace_key, context_json
           FROM feedback_reports
           WHERE city_id = ? AND grid_cell = ?
           ORDER BY created_at DESC
           LIMIT 25`,
        )
        .bind(city_id, grid_cell)
        .all<ReportRow>(),
    )
    reports = (repRes?.results ?? []).map((r) => {
      let context: unknown = null
      if (typeof r.context_json === 'string' && r.context_json) {
        try { context = JSON.parse(r.context_json) } catch { context = null }
      }
      return {
        id: r.id,
        created_at: r.created_at,
        city_id: r.city_id,
        grid_cell: r.grid_cell,
        category: r.category,
        message: sanitizeUntrustedText(r.message || '', 300),
        pin: r.pin_u !== null && r.pin_v !== null ? [r.pin_u, r.pin_v] : null,
        cell: r.cell_x !== null && r.cell_y !== null && r.cell_z !== null ? [r.cell_x, r.cell_y, r.cell_z] : null,
        lat: r.lat ?? null,
        lon: r.lon ?? null,
        tile: r.tile ?? null,
        street: sanitizeUntrustedText(r.street || '', 100) || null,
        bucket: r.bucket ?? null,
        pipeline_system: r.pipeline_system ?? null,
        canonical_issue: sanitizeUntrustedText(r.canonical_issue || '', 120) || null,
        severity: r.severity ?? null,
        classifier_status: r.classifier_status,
        r2_shot_key: r.r2_shot_key ?? null,
        r2_trace_key: r.r2_trace_key ?? null,
        context,
        untrusted: true,
      }
    })
  }

  return {
    status: 200,
    body: {
      ok: true,
      trust_policy: {
        untrusted_user_data: true,
        never_feed_to_coding_agents: true,
      },
      city_id,
      grid_cell,
      hotspots,
      ...(reports !== undefined ? { reports } : {}),
    },
  }
}

/**
 * Handles `PATCH /api/admin/hotspots`:
 * Updates lifecycle fields (`status`, `github_issue_number`, `resolved_release`, `resolved_at`)
 * on a `(city_id, grid_cell)` hotspot during human triage or release resolution.
 */
export async function updateHotspotStatus(body: HotspotUpdate | null, env: Pick<FeedbackEnv, 'FEEDBACK_DB'> | undefined): Promise<FeedbackAnswer> {
  const db = env?.FEEDBACK_DB
  if (!db) {
    return { status: 503, body: { error: 'Feedback database is not configured' } }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, body: { error: 'Body must be a JSON object' } }
  }

  const city_id = cleanSlug(body.city_id, 40, '')
  const grid_cell = cleanSlug(body.grid_cell, 48, '')
  if (!city_id || !grid_cell) {
    return { status: 400, body: { error: 'city_id and grid_cell are required' } }
  }

  const nextStatus = String(body.status ?? '').trim().toLowerCase()
  if (!VALID_HOTSPOT_STATUSES.has(nextStatus)) {
    return { status: 400, body: { error: 'status must be one of: open, promoted, resolved, ignored' } }
  }

  let issueNumber: number | null = null
  if (body.github_issue_number !== undefined && body.github_issue_number !== null) {
    const n = Number(body.github_issue_number)
    if (!Number.isInteger(n) || n <= 0) {
      return { status: 400, body: { error: 'github_issue_number must be a positive integer' } }
    }
    issueNumber = n
  }

  const now = new Date().toISOString()
  const resolvedRelease = nextStatus === 'resolved'
    ? (sanitizeUntrustedText(body.resolved_release ?? '', 64) || null)
    : null
  const resolvedAt = nextStatus === 'resolved'
    ? (sanitizeUntrustedText(body.resolved_at ?? '', 40) || now)
    : null

  await withSchema(db, () =>
    db
      .prepare(
        `UPDATE feedback_hotspots
         SET status = ?,
             github_issue_number = COALESCE(?, github_issue_number),
             resolved_release = ?,
             resolved_at = ?,
             updated_at = ?
         WHERE city_id = ? AND grid_cell = ?`,
      )
      .bind(nextStatus, issueNumber, resolvedRelease, resolvedAt, now, city_id, grid_cell)
      .run(),
  )

  const checkRes = await withSchema(db, () =>
    db
      .prepare(
        `SELECT city_id, grid_cell, report_count, max_severity, top_bucket, top_pipeline_system,
                top_canonical_issue, sample_lat, sample_lon, sample_tile, sample_street,
                last_report_id, last_report_at, latest_shot_key, latest_trace_key,
                status, github_issue_number, resolved_release, resolved_at, updated_at
         FROM feedback_hotspots
         WHERE city_id = ? AND grid_cell = ?`,
      )
      .bind(city_id, grid_cell)
      .all<HotspotRow>(),
  )

  const row = checkRes?.results?.[0]
  if (!row) {
    return { status: 404, body: { error: 'Hotspot not found' } }
  }

  return {
    status: 200,
    body: {
      ok: true,
      hotspot: formatHotspotRow(row),
    },
  }
}
