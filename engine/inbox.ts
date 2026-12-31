// Local telemetry & feedback inbox (#64): persists gameplay session traces and user/playtest feedback
// bundles under ~/.village/engine/inbox/ (or --inbox DIR), keeping screenshots beside their JSON
// payloads so humans and multimodal agents can open them at full size.
//
// Endpoints (same-origin only):
//   POST /api/feedback   stores feedback/<id>.json (+ <id>.jpg|.webp|.png if screenshot present) & index.jsonl
//   POST /api/session    stores sessions/<id>.json & index.jsonl
//   GET  /api/inbox      lists recent feedback and session summaries (?limit=50)
import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile, type FileHandle } from 'node:fs/promises'
import { existsSync, readFileSync, type PathLike } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import type { IncomingMessage, ServerResponse } from 'node:http'

/** A picture as bytes, and the ending its file gets. */
interface Shot { ext: string; bytes: Buffer }
/** What a page left of a session that never said it ended (page/recorder.ts `CrashBreadcrumb`), as far as it is read here. */
export interface SentCrumb {
  sessionId?: unknown; uptimeS?: unknown; mode?: unknown; street?: unknown
  ui?: { settings?: unknown } | null; perf?: { graphics?: unknown; scale?: unknown } | null
  memory?: { totalWasm?: unknown; gpu?: { totalBytes?: unknown; peakBytes?: unknown } | null; jsHeap?: { used?: unknown } | null } | null
  events?: ({ kind?: unknown } | null)[] | null
}
/** An anomaly as it was sent (page/recorder.ts `Anomaly`). `screenshot` is a data URL; the stored one names a file beside it. */
export interface SentAnomaly {
  id?: unknown; kind?: unknown; summary?: unknown; screenshot?: unknown; screenshotFile?: string
  where?: { street?: unknown } | null; detail?: { breadcrumb?: SentCrumb | null; previousSessionId?: unknown } | null
  [more: string]: unknown
}
/**
 * A bundle as it was sent. The page's recorder wrote it (page/recorder.ts `SessionTrace`, `FeedbackPayload`), but
 * whoever sends may leave out any of it or put anything there: a list is asked whether it is one, and words and
 * numbers are cleaned where they are read. That what holds other things is an object is taken on trust.
 */
export interface SentBundle {
  sessionId?: unknown; reason?: unknown; category?: unknown; message?: unknown; pin?: unknown; tags?: unknown; screenshot?: unknown
  feedback?: { category?: unknown; message?: unknown; pin?: unknown } | null
  meta?: { tags?: unknown } | null
  pick?: { geo?: { tile?: unknown; street?: unknown } | null } | null
  summary?: { durationS?: unknown; frames?: unknown; fpsP50?: unknown; criticalCount?: unknown; highCount?: unknown } | null
  anomalies?: (SentAnomaly | null)[] | null
  previousCrash?: SentCrumb | null
  /** Never read: no sender may give a picture this way. It is left out of what is kept. */ _binaryShot?: unknown
  [more: string]: unknown
}
/** An `unclean_exit` in short: what was cleaned out of its breadcrumb, and null for what that did not say. */
export interface CrashSummary {
  previousSessionId: string | null; uptimeS: number | null; mode: string | null; street: string | null; settingsOpen: boolean
  graphics: string | null; scale: number | null; gpuBytes: number | null; gpuPeakBytes: number | null; wasmBytes: number | null; jsHeapUsed: number | null
  lastEvent: string | null; summary: string | null
}
/** A line of an index: what every stored bundle has there. `file` is from the inbox's folder. */
interface Indexed { id: string; receivedAt: string; sessionId: string; file: string; anomalies: number; uncleanExit: boolean; crash?: CrashSummary }
export interface FeedbackEntry extends Indexed {
  kind: 'feedback'; message: string; category: string | null; screenshot: string | null; tile: string | null; street: string | null; reason?: undefined
}
export interface SessionEntry extends Indexed {
  kind: 'session'; reason: string; tags?: string[]; durationS: number; frames: number; fpsP50: number; critical: number; high: number
}
/** A body that was not taken, with the status to say so. */
interface NotTaken { status: 400 | 413; error: string }
/** A body that was read. `shot`: a form's own picture, named by this server; a body sent as JSON has none here. */
interface Taken { status: 200; body: SentBundle; shot?: Shot | null }

export const DEFAULT_INBOX = join(homedir(), '.village', 'engine', 'inbox')
export const INBOX_BODY_MAX = 4 << 20 // 4 MiB

const cleanText = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, max) : '')

/** Extracts compact unclean_exit crash summary from a session or feedback bundle, or null when clean. */
export function extractUncleanExit(body: SentBundle | null | undefined): CrashSummary | null {
  const anomalies = Array.isArray(body?.anomalies) ? body.anomalies : []
  const anomaly = anomalies.find((a) => a?.kind === 'unclean_exit') ?? null
  const crumb = anomaly?.detail?.breadcrumb ?? body?.previousCrash ?? null
  if (!anomaly && !crumb) return null
  const lastEv = Array.isArray(crumb?.events) && crumb.events.length ? crumb.events[crumb.events.length - 1] : null
  return {
    previousSessionId: cleanText(crumb?.sessionId ?? anomaly?.detail?.previousSessionId, 64) || null,
    // (A number that is finite was there, and so was what it is in: a missing one is NaN.)
    uptimeS: Number.isFinite(Number(crumb?.uptimeS)) ? Number(crumb!.uptimeS) : null,
    mode: cleanText(crumb?.mode, 20) || null,
    street: cleanText(crumb?.street ?? anomaly?.where?.street, 100) || null,
    settingsOpen: Boolean(crumb?.ui?.settings),
    graphics: cleanText(crumb?.perf?.graphics, 20) || null,
    scale: Number.isFinite(Number(crumb?.perf?.scale)) ? Number(crumb!.perf!.scale) : null,
    gpuBytes: Number.isFinite(Number(crumb?.memory?.gpu?.totalBytes)) ? Number(crumb!.memory!.gpu!.totalBytes) : null,
    gpuPeakBytes: Number.isFinite(Number(crumb?.memory?.gpu?.peakBytes)) ? Number(crumb!.memory!.gpu!.peakBytes) : null,
    wasmBytes: Number.isFinite(Number(crumb?.memory?.totalWasm)) ? Number(crumb!.memory!.totalWasm) : null,
    jsHeapUsed: Number.isFinite(Number(crumb?.memory?.jsHeap?.used)) ? Number(crumb!.memory!.jsHeap!.used) : null,
    lastEvent: cleanText(lastEv?.kind, 40) || null,
    summary: cleanText(anomaly?.summary, 240) || null,
  }
}

const stampId = (prefix: string) => {
  const iso = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-')
  return `${prefix}-${iso}-${randomBytes(3).toString('hex')}`
}

async function readRawBody(req: IncomingMessage, limit = INBOX_BODY_MAX): Promise<NotTaken | { status: 200; buf: Buffer<ArrayBuffer> }> {
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) return { status: 413, error: 'payload too large' }
    parts.push(chunk)
  }
  return { status: 200, buf: Buffer.concat(parts) }
}

async function readJsonBody(req: IncomingMessage, limit = INBOX_BODY_MAX): Promise<NotTaken | Taken> {
  const raw = await readRawBody(req, limit)
  if (raw.status !== 200) return raw
  let parsed
  try { parsed = JSON.parse(raw.buf.toString('utf8')) } catch { return { status: 400, error: 'not JSON' } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 400, error: 'body must be a JSON object' }
  return { status: 200, body: parsed }
}

async function readFeedbackBody(req: IncomingMessage, limit = INBOX_BODY_MAX): Promise<NotTaken | Taken> {
  const ct = String(req.headers['content-type'] || '').toLowerCase()
  if (!ct.includes('multipart/form-data')) return readJsonBody(req, limit)
  const raw = await readRawBody(req, limit)
  if (raw.status !== 200) return raw
  let form: FormData
  try {
    form = await new Response(raw.buf, { headers: { 'content-type': req.headers['content-type'] } }).formData()
  } catch {
    return { status: 400, error: 'malformed multipart/form-data' }
  }
  const metaField = form.get('meta')
  if (typeof metaField !== 'string' && !(metaField instanceof Blob)) {
    return { status: 400, error: 'missing meta field' }
  }
  let meta
  try {
    meta = JSON.parse(typeof metaField === 'string' ? metaField : await metaField.text())
  } catch {
    return { status: 400, error: 'malformed meta JSON' }
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return { status: 400, error: 'meta must be a JSON object' }
  }
  let trace = null
  const traceField = form.get('trace')
  if (traceField instanceof Blob && traceField.size > 0) {
    try {
      let buf = Buffer.from(await traceField.arrayBuffer())
      if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf)
      const parsedTrace = JSON.parse(buf.toString('utf8'))
      if (parsedTrace && typeof parsedTrace === 'object' && !Array.isArray(parsedTrace)) trace = parsedTrace
    } catch {
      return { status: 400, error: 'malformed gzipped trace' }
    }
  }
  let binaryShot: { ext: string; bytes: Buffer<ArrayBuffer> } | null = null
  const shotField = form.get('screenshot')
  if (shotField instanceof Blob && shotField.size >= 32 && shotField.size <= 3 << 20) {
    const type = String(shotField.type || '').toLowerCase()
    const ext = type.includes('webp') ? '.webp' : type.includes('png') ? '.png' : '.jpg'
    binaryShot = { ext, bytes: Buffer.from(await shotField.arrayBuffer()) }
  }
  return { status: 200, body: { ...(trace ?? {}), ...meta }, shot: binaryShot }
}

/** Extracts a base64 JPEG, WebP or PNG data URL into raw bytes + extension. */
function decodeScreenshot(raw: unknown): Shot | null {
  if (typeof raw !== 'string') return null
  const m = /^data:image\/(jpeg|webp|png);base64,([A-Za-z0-9+/=]+)$/.exec(raw)
  if (!m) return null
  const bytes = Buffer.from(m[2], 'base64')
  if (bytes.length < 32 || bytes.length > 3 << 20) return null
  return { ext: m[1] === 'jpeg' ? '.jpg' : m[1] === 'webp' ? '.webp' : '.png', bytes }
}

/**
 * Saves one feedback bundle (and extracted screenshot file) under `<inboxDir>/feedback/`. `body` is what the sender
 * wrote: nothing in it may name a file. A picture sent as a form's own field comes in `meta.shot`, named by this server.
 */
export async function saveFeedback(inboxDir: string, body: SentBundle, meta: { userAgent?: string; shot?: Shot | null } = {}) {
  const dir = join(inboxDir, 'feedback')
  await mkdir(dir, { recursive: true })
  const id = stampId('fb')
  const receivedAt = new Date().toISOString()
  const rawCategory = cleanText(body?.feedback?.category ?? body?.category, 40)
  const rawPin = body?.feedback?.pin ?? body?.pin
  const hasPin = Array.isArray(rawPin) && rawPin.length === 2 && Number.isFinite(Number(rawPin[0])) && Number.isFinite(Number(rawPin[1]))
  const rawMessage = cleanText(body?.feedback?.message ?? body?.message, 2000)
  if (!rawMessage && !rawCategory && !hasPin) {
    throw Object.assign(new Error('feedback message is required'), { status: 400 })
  }
  const message = rawMessage || (rawCategory === 'spot' ? 'This spot looks wrong' : rawCategory === 'bug' ? 'Bug / glitch' : rawCategory === 'feature' ? 'Request a place / feature' : 'Pinned spot')

  const shot = meta.shot ?? decodeScreenshot(body.screenshot)
  let screenshotFile: string | null = null
  if (shot) {
    screenshotFile = `${id}${shot.ext}`
    await writeFile(join(dir, screenshotFile), shot.bytes)
  }

  const tags = cleanTags(body.tags ?? body.meta?.tags)
  const stored = {
    ...body,
    id,
    receivedAt,
    ...(tags.length ? { tags } : {}),
    feedback: {
      ...(body.feedback && typeof body.feedback === 'object' ? body.feedback : {}),
      message,
      category: rawCategory || undefined,
    },
    ...(screenshotFile ? { screenshotFile } : {}),
    screenshot: undefined, // kept on disk as image file, not duplicated inline in JSON
    ...(meta.userAgent ? { serverMeta: { userAgent: cleanText(meta.userAgent, 200) } } : {}),
  }
  delete stored.screenshot
  delete stored._binaryShot

  const jsonPath = join(dir, `${id}.json`)
  await writeFile(jsonPath, JSON.stringify(stored, null, 2))

  const crash = extractUncleanExit(body)
  const indexEntry: FeedbackEntry = {
    id,
    kind: 'feedback',
    receivedAt,
    sessionId: cleanText(body.sessionId, 64),
    message: message.slice(0, 240),
    category: stored.feedback.category ?? null,
    file: join('feedback', `${id}.json`),
    screenshot: screenshotFile ? join('feedback', screenshotFile) : null,
    anomalies: Array.isArray(body.anomalies) ? body.anomalies.length : 0,
    uncleanExit: Boolean(crash),
    ...(crash ? { crash } : {}),
    tile: cleanText(body?.pick?.geo?.tile, 40) || null,
    street: cleanText(body?.pick?.geo?.street, 100) || null,
  }
  await appendFile(join(dir, 'index.jsonl'), JSON.stringify(indexEntry) + '\n')
  return { id, path: jsonPath, screenshotPath: screenshotFile ? join(dir, screenshotFile) : null, indexEntry }
}

/** Normalizes an optional list of session tags (e.g. `['fault-injection']`). */
const cleanTags = (raw: unknown): string[] => {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const t of raw) {
    const c = cleanText(t, 64)
    if (c && !out.includes(c)) out.push(c)
  }
  return out
}

/** Saves one play session black-box trace under `<inboxDir>/sessions/`. */
export async function saveSession(inboxDir: string, body: SentBundle, meta: { userAgent?: string } = {}) {
  const dir = join(inboxDir, 'sessions')
  await mkdir(dir, { recursive: true })
  const id = stampId('sess')
  const receivedAt = new Date().toISOString()

  const rawAnomalies = Array.isArray(body.anomalies) ? body.anomalies : []
  const storedAnomalies: SentAnomaly[] = []
  let shotIndex = 0
  for (const a of rawAnomalies) {
    if (!a || typeof a !== 'object') continue
    const shot = decodeScreenshot(a.screenshot)
    if (shot) {
      const safeAid = cleanText(a.id, 32).replace(/[^a-zA-Z0-9_-]/g, '') || `a${++shotIndex}`
      const screenshotFile = `${id}-${safeAid}${shot.ext}`
      await writeFile(join(dir, screenshotFile), shot.bytes)
      const copy = { ...a, screenshotFile }
      delete copy.screenshot
      storedAnomalies.push(copy)
    } else if ('screenshot' in a) {
      const copy = { ...a }
      delete copy.screenshot
      storedAnomalies.push(copy)
    } else {
      storedAnomalies.push(a)
    }
  }

  const tags = cleanTags(body.tags ?? body.meta?.tags)
  const stored = {
    ...body,
    id,
    receivedAt,
    ...(tags.length ? { tags } : {}),
    anomalies: storedAnomalies,
    ...(meta.userAgent ? { serverMeta: { userAgent: cleanText(meta.userAgent, 200) } } : {}),
  }
  const jsonPath = join(dir, `${id}.json`)
  await writeFile(jsonPath, JSON.stringify(stored, null, 2))

  const crash = extractUncleanExit(stored)
  const indexEntry: SessionEntry = {
    id,
    kind: 'session',
    receivedAt,
    sessionId: cleanText(body.sessionId, 64),
    reason: cleanText(body.reason, 40) || 'session',
    ...(tags.length ? { tags } : {}),
    file: join('sessions', `${id}.json`),
    durationS: Number(body?.summary?.durationS ?? 0),
    frames: Number(body?.summary?.frames ?? 0),
    fpsP50: Number(body?.summary?.fpsP50 ?? 0),
    anomalies: storedAnomalies.length,
    critical: Number(body?.summary?.criticalCount ?? 0),
    high: Number(body?.summary?.highCount ?? 0),
    uncleanExit: Boolean(crash),
    ...(crash ? { crash } : {}),
  }
  await appendFile(join(dir, 'index.jsonl'), JSON.stringify(indexEntry) + '\n')
  return { id, path: jsonPath, anomalies: storedAnomalies.length, indexEntry }
}

/** Reads recent feedback and session index entries from `<inboxDir>`, surfacing `unclean_exit` crashes separately too. */
export function listInbox(inboxDir: string, { limit = 50 }: { limit?: number } = {}) {
  // (Only this file writes an index: a line that can be read is taken to be one of its own.)
  const readIdx = <E extends FeedbackEntry | SessionEntry>(sub: string): E[] => {
    const file = join(inboxDir, sub, 'index.jsonl')
    if (!existsSync(file)) return []
    try {
      return readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l) } catch { return null } })
        .filter(Boolean)
    } catch {
      return []
    }
  }
  const feedback = readIdx<FeedbackEntry>('feedback').reverse().slice(0, limit)
  const sessions = readIdx<SessionEntry>('sessions').reverse().slice(0, limit)
  // Deduplicate unclean_exit crashes by previousSessionId so multi-flush sessions & feedback reports count once (#395).
  const seenCrashes = new Set<string>()
  const crashes: (FeedbackEntry | SessionEntry)[] = []
  for (const e of [...sessions, ...feedback]
    .filter((x) => x.uncleanExit || x.reason === 'unclean_exit')
    .sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1))) {
    const key = e.crash?.previousSessionId ? `prev:${e.crash.previousSessionId}` : `id:${e.id}`
    if (seenCrashes.has(key)) continue
    seenCrashes.add(key)
    crashes.push(e)
    if (crashes.length >= limit) break
  }
  return { inbox: inboxDir, feedback, sessions, crashes }
}

/**
 * Returns an HTTP request handler for `/api/feedback`, `/api/session`, and `/api/inbox`.
 * Returns `true` if it handled the request, `false` otherwise.
 */
export function createInboxRoutes(inboxDir: string, { send, foreign }: {
  send: (res: ServerResponse, code: number, body: string, type?: string) => void
  foreign?: (req: IncomingMessage) => boolean
}) {
  return (req: IncomingMessage, res: ServerResponse, url: URL): boolean => {
    const path = url.pathname
    if (path !== '/api/feedback' && path !== '/api/session' && path !== '/api/inbox') return false
    if (foreign && foreign(req)) {
      send(res, 403, 'not from another site')
      return true
    }
    if (path === '/api/inbox') {
      if (req.method !== 'GET') { send(res, 405, 'GET'); return true }
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? 50) || 50))
      send(res, 200, JSON.stringify(listInbox(inboxDir, { limit })), 'application/json')
      return true
    }
    if (req.method !== 'POST') {
      send(res, 405, 'POST')
      return true
    }
    void (async () => {
      const read = path === '/api/feedback' ? await readFeedbackBody(req) : await readJsonBody(req)
      if (read.status !== 200) return send(res, read.status, JSON.stringify({ error: read.error }), 'application/json')
      const meta = { userAgent: req.headers['user-agent'] }
      if (path === '/api/feedback') {
        const saved = await saveFeedback(inboxDir, read.body, { ...meta, shot: read.shot })
        console.log(`feedback ${saved.id}: "${saved.indexEntry.message.slice(0, 80)}" (${saved.indexEntry.anomalies} anomalies)`)
        return send(res, 201, JSON.stringify({ ok: true, id: saved.id, file: saved.indexEntry.file, screenshot: saved.indexEntry.screenshot }), 'application/json')
      }
      const saved = await saveSession(inboxDir, read.body, meta)
      if (saved.indexEntry.uncleanExit) {
        const c = saved.indexEntry.crash
        const mb = (b: number | undefined | null) => (typeof b === 'number' && b > 0 ? `${Math.round(b / 1048576)} MB` : '-')
        console.log(`session ${saved.id}: UNCLEAN_EXIT prev=${c?.previousSessionId ?? '?'} uptime=${c?.uptimeS ?? '?'}s mode=${c?.mode ?? '?'} settings=${c?.settingsOpen ? 'open' : 'closed'} gpu=${mb(c?.gpuBytes)} wasm=${mb(c?.wasmBytes)} last=${c?.lastEvent ?? '-'}`)
      } else {
        console.log(`session ${saved.id}: ${saved.indexEntry.durationS}s, ${saved.anomalies} anomalies (${saved.indexEntry.reason})`)
      }
      return send(res, 201, JSON.stringify({ ok: true, id: saved.id, file: saved.indexEntry.file, anomalies: saved.anomalies, uncleanExit: saved.indexEntry.uncleanExit }), 'application/json')
    })().catch((e) => {
      const code = typeof e?.status === 'number' ? e.status : 500
      if (!res.headersSent) send(res, code, JSON.stringify({ error: String(e?.message ?? e).slice(0, 200) }), 'application/json')
    })
    return true
  }
}

/** Reads a stored JSON bundle by path (helper shared by scan.ts and replay.ts). */
export async function readBundle(filePath: PathLike | FileHandle): Promise<unknown> {
  return JSON.parse(await readFile(filePath, 'utf8'))
}

/** Formats a single-line human summary of an `unclean_exit` crash entry for CLI tools. */
export function formatCrashLine(entry: Pick<Indexed, 'id' | 'receivedAt' | 'file' | 'crash'>) {
  const c: Partial<CrashSummary> = entry?.crash || {}
  const mb = (b: number | null | undefined) => (typeof b === 'number' && b > 0 ? `${Math.round(b / 1048576)} MB` : '-')
  const bits = [
    `prev=${c.previousSessionId ?? '?'}`,
    `uptime=${c.uptimeS ?? '?'}s`,
    `mode=${c.mode ?? '?'}`,
    c.settingsOpen ? 'settings=OPEN' : 'settings=closed',
    c.graphics ? `gfx=${c.graphics}` : null,
    `gpu=${mb(c.gpuBytes)}`,
    `wasm=${mb(c.wasmBytes)}`,
    c.lastEvent ? `last=${c.lastEvent}` : null,
    c.street ? `@ ${c.street}` : null,
  ].filter(Boolean)
  return `[UNCLEAN_EXIT] ${entry.id} (${entry.receivedAt}) ${bits.join(' · ')} -> ${entry.file}`
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name: string, fallback: string) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
  const has = (name: string) => process.argv.includes(`--${name}`)
  const inboxDir = resolve(arg('inbox', DEFAULT_INBOX))
  const limit = Math.max(1, Math.min(200, Number(arg('limit', '50')) || 50))
  const listed = listInbox(inboxDir, { limit })
  if (has('json')) {
    console.log(JSON.stringify(listed, null, 2))
    process.exit(0)
  }
  console.log(`Voxelwright inbox (${inboxDir}): ${listed.crashes.length} unclean_exit · ${listed.feedback.length} feedback · ${listed.sessions.length} sessions`)
  if (listed.crashes.length) {
    console.log('\nUnclean exits:')
    for (const c of listed.crashes) console.log(`  ${formatCrashLine(c)}`)
  }
  if (!has('crashes')) {
    if (listed.feedback.length) {
      console.log('\nRecent feedback:')
      for (const f of listed.feedback.slice(0, 10)) console.log(`  ${f.id} (${f.receivedAt}) "${f.message}"${f.uncleanExit ? ' [UNCLEAN_EXIT]' : ''} -> ${f.file}`)
    }
    if (listed.sessions.length) {
      console.log('\nRecent sessions:')
      for (const s of listed.sessions.slice(0, 10)) console.log(`  ${s.id} (${s.receivedAt}) ${s.reason} ${s.durationS}s anomalies=${s.anomalies}${s.uncleanExit ? ' [UNCLEAN_EXIT]' : ''} -> ${s.file}`)
    }
  }
}
