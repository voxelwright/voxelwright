// Unit & integration tests for frictionless community pin-reporting client pipeline (#64):
//   - multi-city (city_id, grid_cell) derivation
//   - gzip + multipart/form-data encoding (no screenshot base64 bloat in meta/trace)
//   - offline queue eviction & flush semantics
//   - createRecorder feedbackEndpoint decoupled from telemetry endpointBase + synchronous snapshotSync
//   - local inbox.mjs multipart/form-data + gzip ingestion + 1-click pin+chip submit
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { createInboxRoutes } from '../inbox.mjs'
import {
  buildFeedbackFormData,
  createFeedbackQueue,
  deriveCityAndGridCell,
  encodeFeedbackUpload,
  FEEDBACK_QUEUE_MAX_ITEMS,
  gzipJsonBytes,
} from '../page/feedback-queue.ts'
import { createRecorder } from '../page/recorder.ts'

function makeRecorderDeps(overrides = {}) {
  return {
    build: 'test',
    localRealm: 'sf',
    bay: true,
    env: () => ({}),
    release: async () => 'abc123',
    gpuFaults: () => [],
    input: { top: 'play', held: () => false, stick: [0, 0] },
    pose: { x: 5165, y: 12, z: 6640, yaw: 0, pitch: 0 },
    fov: () => 60,
    view: () => ({ eye: [51650, 120, 66400], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: null, things: [], struck: [], where: () => null, telemetry: null, damage: () => null },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 0, poolUsed: 0, poolWords: 1, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }),
    tileFails: () => 0,
    perf: () => ({ frameMs: 16.7, gpuMs: 4, cpuMs: 12, workCpuMs: 6, presentWaitMs: 6, scale: 1, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 0,
    groundAt: () => 0,
    topAt: () => 0,
    worldKind: () => 0,
    whereLabel: () => 'Hyde St',
    endpointBase: null,
    storage: null,
    locks: null,
    ...overrides,
  }
}

test('deriveCityAndGridCell computes multi-city (city_id, grid_cell) from pick or pose', () => {
  const sf = deriveCityAndGridCell({
    sessionId: 's1',
    startedAt: 't0',
    capturedAt: 't1',
    reason: 'feedback',
    kind: 'feedback',
    meta: { localRealm: 'sf', bay: true },
    feedback: { message: 'spot' },
    pick: { cell: [516500, 120, 664000] },
  })
  assert.deepEqual(sf, { city_id: 'sf', grid_cell: '2066_2656' })

  const tokyo = deriveCityAndGridCell({
    sessionId: 's2',
    startedAt: 't0',
    capturedAt: 't1',
    reason: 'feedback',
    kind: 'feedback',
    meta: { localRealm: 'Tokyo', bay: true },
    feedback: { message: 'feature' },
    keyframes: [{ pose: [250, 5, 500] }],
  })
  assert.deepEqual(tokyo, { city_id: 'tokyo', grid_cell: '10_20' })
})

test('gzipJsonBytes and encodeFeedbackUpload produce gzipped trace and binary screenshot in FormData', async () => {
  const { bytes, gzipped } = await gzipJsonBytes({ hello: 'voxelwright', arr: Array(200).fill(42) })
  assert.equal(gzipped, true)
  assert.equal(bytes[0], 0x1f)
  assert.equal(bytes[1], 0x8b)
  assert.deepEqual(JSON.parse(gunzipSync(bytes).toString('utf8')).hello, 'voxelwright')

  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const { record, city_id, grid_cell } = await encodeFeedbackUpload({
    sessionId: 's-enc',
    startedAt: 't0',
    capturedAt: 't1',
    reason: 'feedback',
    kind: 'feedback',
    meta: { localRealm: 'sf', bay: true },
    feedback: { message: 'This spot looks wrong', category: 'spot', pin: [0.3, 0.4] },
    pick: { cell: [2500, 10, 5000] },
    screenshot: tinyPng,
  }, '/api/feedback')

  assert.equal(city_id, 'sf')
  assert.equal(grid_cell, '10_20')
  assert.equal(record.traceType, 'application/gzip')
  assert.equal(record.shotType, 'image/png')
  assert.ok(record.shotBytes && record.shotBytes.byteLength > 32)
  assert.doesNotMatch(record.metaJson, /data:image/)

  const form = buildFeedbackFormData(record)
  assert.equal(JSON.parse(form.get('meta')).city_id, 'sf')
  const traceField = form.get('trace')
  assert.ok(traceField instanceof Blob)
  const decompressed = JSON.parse(gunzipSync(Buffer.from(await traceField.arrayBuffer())).toString('utf8'))
  assert.equal(decompressed.screenshot, undefined)
  assert.equal(decompressed.feedback.category, 'spot')

  // When a long session exceeds 20 anomalies, compactMeta retains the 20 most recent (not oldest).
  const many = Array.from({ length: 25 }, (_, i) => ({ id: `a-${i + 1}`, kind: 'frame_stall', summary: `stall ${i + 1}` }))
  const { record: recentRec } = await encodeFeedbackUpload({
    sessionId: 's-recent',
    startedAt: 't0',
    capturedAt: 't1',
    reason: 'feedback',
    kind: 'feedback',
    meta: { localRealm: 'sf', bay: true, build: 'city-4@84578993fd23' },
    feedback: { message: 'stutter', category: 'bug' },
    anomalies: many,
  }, '/api/feedback')
  const recentMeta = JSON.parse(recentRec.metaJson)
  assert.equal(recentMeta.anomalies.length, 20)
  assert.equal(recentMeta.anomalies[0].id, 'a-6')
  assert.equal(recentMeta.anomalies[19].id, 'a-25')
})

test('feedbackQueue caps stored items, preserves order, and drains on flush', async () => {
  const store = []
  const queue = createFeedbackQueue({ memoryStore: store })
  for (let i = 0; i < FEEDBACK_QUEUE_MAX_ITEMS + 3; i++) {
    await queue.enqueue({
      queueId: `q-${i}`,
      endpoint: '/api/feedback',
      createdAt: 1000 + i,
      attempts: 0,
      metaJson: '{}',
      traceBytes: new ArrayBuffer(8),
      traceType: 'application/gzip',
      traceFilename: 't.json.gz',
      shotBytes: null,
      shotType: null,
      shotFilename: null,
    })
  }
  assert.equal(await queue.count(), FEEDBACK_QUEUE_MAX_ITEMS)
  const items = await queue.list()
  assert.equal(items[0].queueId, 'q-3', 'oldest items evicted past max capacity')

  let calls = 0
  const firstFlush = await queue.flush(async () => {
    calls++
    if (calls === 1) return { sent: true }
    if (calls === 2) return { sent: false, permanent: true }
    return { sent: false }
  })
  assert.equal(firstFlush.sent, 1)
  assert.equal(firstFlush.remaining, FEEDBACK_QUEUE_MAX_ITEMS - 2)

  const secondFlush = await queue.flush(async () => ({ sent: true }))
  assert.equal(secondFlush.sent, FEEDBACK_QUEUE_MAX_ITEMS - 2)
  assert.equal(secondFlush.remaining, 0)
})

test('createRecorder allows prod feedbackEndpoint while keeping endpointBase null, queues offline, and flushes online', async () => {
  const realFetch = globalThis.fetch
  const store = []
  const queue = createFeedbackQueue({ memoryStore: store })
  const calls = []
  let online = false

  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init })
      if (!online) throw new Error('offline')
      return Response.json({ ok: true, accepted: true, id: 'fb-prod-1' }, { status: 202 })
    }

    const rec = createRecorder(makeRecorderDeps({
      endpointBase: null,
      feedbackEndpoint: '/api/feedback',
      feedbackQueue: queue,
    }))
    assert.equal(rec.endpointBase, null)
    assert.equal(rec.feedbackEndpoint, '/api/feedback')

    // Automatic session flush remains disabled when endpointBase === null
    assert.equal(await rec.flush('manual', false), false)
    assert.equal(calls.length, 0)

    // Synchronous snapshot works without awaiting pickAt
    const syncSnap = rec.snapshotSync({ reason: 'feedback', voxelBox: false })
    assert.equal(syncSnap.reason, 'feedback')
    assert.equal(syncSnap.meta.localRealm, 'sf')

    // Offline feedback submission queues in store instead of dropping
    const offlineRes = await rec.report('', { category: 'spot', pin: [0.5, 0.5], screenshot: false, submit: true })
    assert.equal(offlineRes.sent, false)
    assert.equal(offlineRes.queued, true)
    assert.equal(await rec.pendingFeedbackCount(), 1)

    // Back online -> flush drains queued multipart upload
    online = true
    const drained = await rec.flushFeedbackQueue()
    assert.equal(drained.sent, 1)
    assert.equal(drained.remaining, 0)
    assert.ok(calls.at(-1).init.body instanceof FormData)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('inbox.mjs accepts multipart/form-data + gzipped trace and 1-click pin+chip reports', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-inbox-mp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const routes = createInboxRoutes(dir, {
    send(res, code, body, type = 'text/plain') {
      res.writeHead(code, { 'Content-Type': type })
      res.end(body)
    },
    foreign: () => false,
  })
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (!routes(req, res, u)) { res.writeHead(404); res.end() }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const port = server.address().port

  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const { record } = await encodeFeedbackUpload({
    sessionId: 's-mp',
    startedAt: 't0',
    capturedAt: 't1',
    reason: 'feedback',
    kind: 'feedback',
    meta: { localRealm: 'sf', bay: true },
    feedback: { message: '', category: 'spot', pin: [0.4, 0.6] },
    pick: { cell: [516500, 120, 664000], geo: { cell: [516500, 120, 664000], tile: '0/206_265', street: 'Hyde St' } },
    keyframes: [{ pose: [51650, 12, 66400] }],
    screenshot: tinyPng,
  }, `http://127.0.0.1:${port}/api/feedback`)

  const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
    method: 'POST',
    body: buildFeedbackFormData(record),
  })
  assert.equal(res.status, 201)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.ok(existsSync(join(dir, body.file)))
  assert.ok(body.screenshot && existsSync(join(dir, body.screenshot)))
  const saved = JSON.parse(readFileSync(join(dir, body.file), 'utf8'))
  assert.equal(saved.feedback.category, 'spot')
  assert.equal(saved.feedback.message, 'This spot looks wrong')
  assert.equal(saved.keyframes.length, 1)

  // A body names no file: only the picture field of a form is one, and the server gives it its name.
  for (const [type, sent] of [['application/json', (said) => said], ['form', (said) => { const form = new FormData(); form.set('meta', said); return form }]]) {
    const outside = `escaped-${type === 'form' ? 'form' : 'json'}.txt`
    const said = JSON.stringify({ message: 'hello', _binaryShot: { ext: `/../../${outside}`, bytes: 'hello' } })
    const reply = await fetch(`http://127.0.0.1:${port}/api/feedback`, { method: 'POST', body: sent(said), ...(type === 'form' ? {} : { headers: { 'Content-Type': type } }) })
    const answer = await reply.json()
    assert.equal(reply.status, 201)
    assert.equal(answer.screenshot, null, `a picture named in the ${type} body is not taken`)
    assert.ok(!readdirSync(dir, { recursive: true }).some((name) => name.endsWith(outside)) && !existsSync(join(dir, outside)), `a ${type} body wrote outside the feedback folder`)
    assert.ok(!('_binaryShot' in JSON.parse(readFileSync(join(dir, answer.file), 'utf8'))))
  }
})

test('encodeFeedbackUpload retains critical/high anomalies ahead of medium repeats under the 20-item cap (#1282)', async () => {
  const anomalies = [
    { id: 'a-crash', kind: 'unclean_exit', severity: 'critical', summary: 'Unclean exit' },
    { id: 'a-worker', kind: 'worker_lost', severity: 'critical', summary: 'Worker lost' },
    { id: 'a-mem', kind: 'memory_pressure', severity: 'high', summary: 'Memory pressure' },
    ...Array.from({ length: 30 }, (_, i) => ({
      id: `a-stall-${i}`,
      kind: 'frame_stall',
      severity: 'medium',
      summary: `Frame stall ${i}`,
    })),
  ]
  const { record } = await encodeFeedbackUpload({
    sessionId: 's-prio',
    startedAt: 't0',
    capturedAt: 't1',
    reason: 'feedback',
    kind: 'feedback',
    meta: { localRealm: 'sf', bay: true },
    feedback: { message: 'Severe stutter', category: 'bug' },
    anomalies,
  }, '/api/feedback')
  const meta = JSON.parse(record.metaJson)
  assert.equal(meta.anomalies.length, 20)
  const ids = meta.anomalies.map((a) => a.id)
  assert.equal(ids[0], 'a-crash')
  assert.equal(ids[1], 'a-worker')
  assert.equal(ids[2], 'a-mem')
  assert.equal(ids[19], 'a-stall-29')
})
