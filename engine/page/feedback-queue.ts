// Offline IndexedDB queue and multipart/form-data + gzip encoder for community pin-reporting (#64).
// Keeps `recorder.ts` compact and allows Node unit tests to exercise gzip + queue logic directly.

export const FEEDBACK_QUEUE_DB = 'vw-feedback-queue-v1'
export const FEEDBACK_QUEUE_STORE = 'reports'
export const FEEDBACK_QUEUE_MAX_ITEMS = 20
export const FEEDBACK_QUEUE_MAX_BYTES = 25 * 1024 * 1024
export const FEEDBACK_GRID_CELL_SIZE = 250 // 25 m grid cell (1 cell = 10 cm)

export interface QueuedFeedbackRecord {
  queueId: string
  endpoint: string
  createdAt: number
  attempts: number
  metaJson: string
  traceBytes: ArrayBuffer
  traceType: string
  traceFilename: string
  shotBytes: ArrayBuffer | null
  shotType: string | null
  shotFilename: string | null
}

export interface FeedbackMetaShape {
  sessionId: string
  startedAt: string
  capturedAt: string
  reason: string
  kind: 'feedback'
  meta: {
    url?: string
    pathname?: string
    build?: string
    release?: string | null
    frame?: string | null
    bay?: boolean
    localRealm?: string | null
    viewport?: [number, number]
    dpr?: number
    env?: Record<string, unknown>
    settings?: Record<string, unknown>
    camera?: number[]
  }
  feedback: {
    message: string
    category?: string
    pin?: [number, number] | null
    urgent?: boolean
  }
  pick?: {
    distanceM?: number
    cell?: [number, number, number]
    material?: number
    colour?: number
    geo?: { cell: [number, number, number]; latLon?: [number, number]; tile?: string; square?: string; street?: string }
    nearVehicle?: { id: number; kind: string; name: string; distanceM: number }
  } | null
  keyframes?: readonly { pose?: readonly number[]; foot?: { at: readonly number[] } | null; ride?: { at: readonly number[] } | null }[]
  summary?: object | null
  anomalies?: readonly unknown[]
  previousCrash?: unknown
  screenshot?: string | null
}

function cleanSlug(raw: unknown, max: number, fallback: string): string {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_:-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, max)
  return s || fallback
}

/** Computes `(city_id, grid_cell)` for multi-city hotspot aggregation. */
export function deriveCityAndGridCell(payload: FeedbackMetaShape): { city_id: string; grid_cell: string } {
  const city_id = cleanSlug(payload.meta?.localRealm ?? (payload.meta?.bay === false ? 'default' : 'sf'), 40, 'sf')
  const pickCell = Array.isArray(payload.pick?.cell) && payload.pick.cell.length >= 3 ? payload.pick.cell : null
  const lastKf = Array.isArray(payload.keyframes) && payload.keyframes.length ? payload.keyframes[payload.keyframes.length - 1] : null
  const poseCell =
    Array.isArray(lastKf?.pose) && lastKf.pose.length >= 3
      ? [Math.round(lastKf.pose[0] * 10), Math.round(lastKf.pose[1] * 10), Math.round(lastKf.pose[2] * 10)]
      : null
  const cell = pickCell ?? lastKf?.foot?.at ?? lastKf?.ride?.at ?? poseCell

  let grid_cell = ''
  if (Array.isArray(cell) && cell.length >= 3 && cell.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    grid_cell = `${Math.floor(cell[0] / FEEDBACK_GRID_CELL_SIZE)}_${Math.floor(cell[2] / FEEDBACK_GRID_CELL_SIZE)}`
  } else if (typeof payload.pick?.geo?.tile === 'string' && payload.pick.geo.tile.trim()) {
    grid_cell = cleanSlug(payload.pick.geo.tile, 48, 'global')
  } else {
    grid_cell = 'global'
  }
  return { city_id, grid_cell }
}

/** Compresses a JSON-serializable object with gzip when `CompressionStream('gzip')` is available. */
export async function gzipJsonBytes(data: unknown): Promise<{ bytes: Uint8Array; gzipped: boolean }> {
  const raw = new TextEncoder().encode(JSON.stringify(data))
  if (typeof CompressionStream !== 'function') {
    return { bytes: raw, gzipped: false }
  }
  try {
    const cs = new CompressionStream('gzip')
    const writer = cs.writable.getWriter()
    const writeDone = writer.write(raw).then(() => writer.close())
    const chunks: Uint8Array[] = []
    const reader = cs.readable.getReader()
    let total = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        chunks.push(value)
        total += value.byteLength
      }
    }
    await writeDone
    const out = new Uint8Array(total)
    let off = 0
    for (const c of chunks) {
      out.set(c, off)
      off += c.byteLength
    }
    return { bytes: out, gzipped: true }
  } catch {
    return { bytes: raw, gzipped: false }
  }
}

export function dataUrlToBinary(raw: string | null | undefined): { bytes: Uint8Array; contentType: string; ext: string } | null {
  if (typeof raw !== 'string') return null
  const m = /^data:image\/(jpeg|webp|png);base64,([A-Za-z0-9+/=]+)$/.exec(raw)
  if (!m) return null
  const bin = atob(m[2])
  if (bin.length < 32) return null
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1]
  return { bytes, contentType: `image/${m[1]}`, ext }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buf).set(bytes)
  return buf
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

function anomalyPriority(item: unknown): number {
  if (!item || typeof item !== 'object') return 0
  const rec = item as { severity?: unknown; kind?: unknown }
  const sev = typeof rec.severity === 'string' ? rec.severity.toLowerCase() : ''
  const kind = typeof rec.kind === 'string' ? rec.kind.toLowerCase() : ''
  if (sev === 'critical' || CRITICAL_ANOMALY_KINDS.has(kind)) return 3
  if (sev === 'high' || HIGH_ANOMALY_KINDS.has(kind)) return 2
  return 1
}

/** Retains critical/high anomalies ahead of lower-severity repeats when capping a list (#1282), preserving order. */
export function selectPriorityAnomalies<T>(anomalies: readonly T[], limit: number): T[] {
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

export async function encodeFeedbackUpload(payload: FeedbackMetaShape, endpoint: string): Promise<{
  record: QueuedFeedbackRecord
  city_id: string
  grid_cell: string
}> {
  const { city_id, grid_cell } = deriveCityAndGridCell(payload)
  const traceCopy: Record<string, unknown> = { ...payload, city_id, grid_cell }
  delete traceCopy.screenshot

  const compactMeta = {
    version: 1,
    kind: 'feedback',
    sessionId: payload.sessionId,
    startedAt: payload.startedAt,
    capturedAt: payload.capturedAt,
    reason: payload.reason,
    city_id,
    grid_cell,
    feedback: payload.feedback,
    pick: payload.pick ?? null,
    meta: payload.meta,
    summary: payload.summary ?? null,
    anomalies: Array.isArray(payload.anomalies) ? selectPriorityAnomalies(payload.anomalies, 20) : [],
    ...(payload.previousCrash ? { previousCrash: payload.previousCrash } : {}),
  }

  const { bytes: traceBytes, gzipped } = await gzipJsonBytes(traceCopy)
  const shot = dataUrlToBinary(payload.screenshot)
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

  return {
    city_id,
    grid_cell,
    record: {
      queueId: `q-${Date.now()}-${rand}`,
      endpoint,
      createdAt: Date.now(),
      attempts: 0,
      metaJson: JSON.stringify(compactMeta),
      traceBytes: toArrayBuffer(traceBytes),
      traceType: gzipped ? 'application/gzip' : 'application/json',
      traceFilename: `trace-${payload.sessionId}.${gzipped ? 'json.gz' : 'json'}`,
      shotBytes: shot ? toArrayBuffer(shot.bytes) : null,
      shotType: shot ? shot.contentType : null,
      shotFilename: shot ? `shot-${payload.sessionId}.${shot.ext}` : null,
    },
  }
}

export function buildFeedbackFormData(record: QueuedFeedbackRecord): FormData {
  const form = new FormData()
  form.append('meta', record.metaJson)
  form.append('trace', new Blob([record.traceBytes], { type: record.traceType }), record.traceFilename)
  if (record.shotBytes && record.shotType && record.shotFilename) {
    form.append('screenshot', new Blob([record.shotBytes], { type: record.shotType }), record.shotFilename)
  }
  return form
}

function recordBytes(r: QueuedFeedbackRecord): number {
  return r.metaJson.length + r.traceBytes.byteLength + (r.shotBytes?.byteLength ?? 0)
}

export interface FeedbackQueue {
  enqueue(record: QueuedFeedbackRecord): Promise<boolean>
  list(): Promise<QueuedFeedbackRecord[]>
  remove(queueId: string): Promise<void>
  count(): Promise<number>
  flush(sender: (record: QueuedFeedbackRecord) => Promise<{ sent: boolean; permanent?: boolean }>): Promise<{ sent: number; remaining: number }>
}

function openFeedbackDb(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = idb.open(FEEDBACK_QUEUE_DB, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(FEEDBACK_QUEUE_STORE)) {
        const store = db.createObjectStore(FEEDBACK_QUEUE_STORE, { keyPath: 'queueId' })
        store.createIndex('createdAt', 'createdAt', { unique: false })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('indexedDB open failed'))
  })
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('indexedDB request failed'))
  })
}

function idbTxDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('indexedDB tx failed'))
    tx.onabort = () => reject(tx.error ?? new Error('indexedDB tx aborted'))
  })
}

/** Creates an IndexedDB-backed offline feedback queue (or in-memory when `memoryStore` is supplied for tests). */
export function createFeedbackQueue(options?: {
  indexedDB?: IDBFactory | null
  memoryStore?: QueuedFeedbackRecord[]
}): FeedbackQueue {
  const mem = options?.memoryStore ?? null
  const idb = mem ? null : (options?.indexedDB !== undefined ? options.indexedDB : (typeof indexedDB !== 'undefined' ? indexedDB : null))
  let flushing: Promise<{ sent: number; remaining: number }> | null = null

  const list = async (): Promise<QueuedFeedbackRecord[]> => {
    if (mem) return [...mem].sort((a, b) => a.createdAt - b.createdAt)
    if (!idb) return []
    let db: IDBDatabase | null = null
    try {
      db = await openFeedbackDb(idb)
      const tx = db.transaction(FEEDBACK_QUEUE_STORE, 'readonly')
      const all = await idbReq(tx.objectStore(FEEDBACK_QUEUE_STORE).getAll() as IDBRequest<QueuedFeedbackRecord[]>)
      await idbTxDone(tx)
      return (all ?? []).sort((a, b) => a.createdAt - b.createdAt)
    } catch {
      return []
    } finally {
      db?.close()
    }
  }

  const remove = async (queueId: string): Promise<void> => {
    if (mem) {
      const idx = mem.findIndex((x) => x.queueId === queueId)
      if (idx >= 0) mem.splice(idx, 1)
      return
    }
    if (!idb) return
    let db: IDBDatabase | null = null
    try {
      db = await openFeedbackDb(idb)
      const tx = db.transaction(FEEDBACK_QUEUE_STORE, 'readwrite')
      tx.objectStore(FEEDBACK_QUEUE_STORE).delete(queueId)
      await idbTxDone(tx)
    } catch {
      // ignore cleanup failures
    } finally {
      db?.close()
    }
  }

  const enqueue = async (record: QueuedFeedbackRecord): Promise<boolean> => {
    if (recordBytes(record) > FEEDBACK_QUEUE_MAX_BYTES) return false
    if (mem) {
      mem.push(record)
      mem.sort((a, b) => a.createdAt - b.createdAt)
      let total = mem.reduce((acc, r) => acc + recordBytes(r), 0)
      while (mem.length > FEEDBACK_QUEUE_MAX_ITEMS || total > FEEDBACK_QUEUE_MAX_BYTES) {
        const dropped = mem.shift()
        if (!dropped) break
        total -= recordBytes(dropped)
      }
      return true
    }
    if (!idb) return false
    let db: IDBDatabase | null = null
    try {
      db = await openFeedbackDb(idb)
      const tx = db.transaction(FEEDBACK_QUEUE_STORE, 'readwrite')
      const store = tx.objectStore(FEEDBACK_QUEUE_STORE)
      const existing = ((await idbReq(store.getAll() as IDBRequest<QueuedFeedbackRecord[]>)) ?? []).sort((a, b) => a.createdAt - b.createdAt)
      let total = existing.reduce((acc, r) => acc + recordBytes(r), 0) + recordBytes(record)
      while (existing.length >= FEEDBACK_QUEUE_MAX_ITEMS || total > FEEDBACK_QUEUE_MAX_BYTES) {
        const oldest = existing.shift()
        if (!oldest) break
        total -= recordBytes(oldest)
        store.delete(oldest.queueId)
      }
      store.put(record)
      await idbTxDone(tx)
      return true
    } catch {
      return false
    } finally {
      db?.close()
    }
  }

  const count = async (): Promise<number> => {
    if (mem) return mem.length
    if (!idb) return 0
    let db: IDBDatabase | null = null
    try {
      db = await openFeedbackDb(idb)
      const tx = db.transaction(FEEDBACK_QUEUE_STORE, 'readonly')
      const n = await idbReq(tx.objectStore(FEEDBACK_QUEUE_STORE).count())
      await idbTxDone(tx)
      return n
    } catch {
      return 0
    } finally {
      db?.close()
    }
  }

  const flush = (sender: (record: QueuedFeedbackRecord) => Promise<{ sent: boolean; permanent?: boolean }>): Promise<{ sent: number; remaining: number }> => {
    if (flushing) return flushing
    flushing = (async () => {
      let sent = 0
      const items = await list()
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        try {
          const res = await sender(item)
          if (res.sent) {
            await remove(item.queueId)
            sent++
          } else if (res.permanent) {
            await remove(item.queueId)
          } else {
            break
          }
        } catch {
          break
        }
      }
      const remaining = await count()
      return { sent, remaining }
    })().finally(() => {
      flushing = null
    })
    return flushing
  }

  return { enqueue, list, remove, count, flush }
}
