// Unit tests for fault-injection tagging, scan.mjs filtering, and inbox session anomaly recording (#304).
// Fast, zero-GPU Node check.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { here } from './kit.mjs'
import { listInbox, saveFeedback, saveSession } from '../inbox.mjs'
import { isFaultInjectionSession, scanInbox } from '../scan.mjs'
import { createRecorder } from '../page/recorder.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// 1. Pure isFaultInjectionSession matcher
check(isFaultInjectionSession({ tags: ['fault-injection'] }) === true, 'detects top-level tags:["fault-injection"]')
check(isFaultInjectionSession({ tags: ['soak', 'FAULT_INJECTION'] }) === true, 'detects case-insensitive fault_injection tag')
check(isFaultInjectionSession({ meta: { tags: ['faultInjection'] } }) === true, 'detects meta.tags faultInjection')
check(isFaultInjectionSession({ faultInjection: true }) === true, 'detects boolean faultInjection flag')
check(isFaultInjectionSession({ meta: { faultInjection: true } }) === true, 'detects meta.faultInjection flag')
check(isFaultInjectionSession({ tags: ['soak', 'drive-soak'] }) === false, 'does not treat soak sessions as fault injection')
check(isFaultInjectionSession({}) === false, 'does not treat untagged sessions as fault injection')

// 2. Recorder tag() persistence across clear() and monotonic anomaly IDs
{
  let fakeMovers = 0, fakeMakers = 0
  const rec = createRecorder({
    build: 'unit', localRealm: null, bay: false,
    env: () => ({}), release: async () => null, gpuFaults: () => [],
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
    pose: { x: 10, y: 12, z: 10, yaw: 0, pitch: 0 },
    fov: () => 70,
    view: () => ({ eye: [100, 120, 100], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pick: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [] },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 10, poolWords: 100, full: 0, crashed: 0 }),
    mended: () => ({ movers: fakeMovers, makers: fakeMakers }),
    tileFails: () => 0,
    perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 0.75, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 0,
    groundAt: () => 0, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Market St',
    endpointBase: null,
    storage: null,
  })
  rec.tag('fault-injection')
  rec.clear()
  const snap = await rec.snapshot({ reason: 'unit' })
  check(Array.isArray(snap.tags) && snap.tags.includes('fault-injection'), 'recorder.tag("fault-injection") persists across clear() into snapshot()')
  fakeMovers = 1
  rec.frame(0.016, 16, 1000)
  const firstId = rec.anomalies[0]?.id
  fakeMakers = 1
  rec.frame(0.016, 16, 1500)
  const secondId = rec.anomalies[1]?.id
  check(Boolean(firstId && secondId && firstId !== secondId && /^a-1-/.test(firstId) && /^a-2-/.test(secondId)), `recorder emits monotonic unique anomaly IDs (${firstId}, ${secondId})`)
  rec.enabled = false
}

// 3. saveSession + scanInbox default skip vs includeFaultInjection + CLI flag + anomaly screenshot extraction
const inboxDir = mkdtempSync(join(tmpdir(), 'vw-scan-filter-'))
try {
  const tinyPng = 'data:image/png;base64,' + Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000020501025a3492290000000049454e44ae426082',
    'hex',
  ).toString('base64')
  const nowIso = new Date().toISOString()

  // Normal soak session (must be included by default)
  const savedSoak = await saveSession(inboxDir, {
    version: 1,
    kind: 'session',
    sessionId: 'soak-normal-1',
    startedAt: nowIso,
    capturedAt: nowIso,
    reason: 'soak:drive',
    tags: ['soak', 'drive-soak'],
    summary: { frames: 600, durationS: 20, fpsP50: 30, blasts: 2, crashes: 3, anomalyCount: 1, criticalCount: 0, highCount: 1 },
    anomalies: [
      {
        id: 'a-1-10',
        t: 5000,
        at: nowIso,
        kind: 'vehicle_overlap',
        severity: 'high',
        summary: 'Vehicles overlapping (coupe & saloon, depth 0.90 m)',
        where: { cell: [526450, 120, 667850], tile: '0/210_267', street: 'Montgomery St' },
        detail: { penetrationCells: 9, a: { model: 'coupe', road: 'Montgomery St' }, b: { model: 'saloon', road: 'Montgomery St' } },
        screenshot: tinyPng,
      },
    ],
  })
  const storedSoak = JSON.parse(readFileSync(savedSoak.path, 'utf8'))
  const storedShot = storedSoak.anomalies[0]?.screenshotFile
  check(Boolean(storedShot && !storedSoak.anomalies[0]?.screenshot && existsSync(join(inboxDir, 'sessions', storedShot))), `saveSession extracts anomaly screenshot to sibling file (${storedShot})`)

  // Fault-injection session (must be skipped by default, included with --include-fault-injection)
  const savedFi = await saveSession(inboxDir, {
    version: 1,
    kind: 'session',
    sessionId: 'fi-test-1',
    startedAt: nowIso,
    capturedAt: nowIso,
    reason: 'test-end',
    tags: ['fault-injection'],
    summary: { frames: 120, durationS: 4, fpsP50: 30, blasts: 0, crashes: 0, anomalyCount: 2, criticalCount: 1, highCount: 1 },
    anomalies: [
      { id: 'a-1-5', t: 1000, at: nowIso, kind: 'worker_lost', severity: 'high', summary: 'Mover physics worker crashed (1)', detail: { which: 'mover', count: 1 } },
      { id: 'a-2-8', t: 2000, at: nowIso, kind: 'unclean_exit', severity: 'critical', summary: 'Injected CDP Page.crash', detail: { breadcrumb: { mode: 'foot', ui: { settings: false }, events: [{ t: 10, kind: 'blast' }] } } },
    ],
  })
  check(Array.isArray(savedFi.indexEntry.tags) && savedFi.indexEntry.tags.includes('fault-injection'), 'saveSession indexes fault-injection tags')

  // Fault-injection feedback (also skipped by default)
  await saveFeedback(inboxDir, {
    version: 1,
    kind: 'feedback',
    sessionId: 'fi-test-1',
    capturedAt: nowIso,
    tags: ['fault-injection'],
    feedback: { message: 'injected crash feedback', category: 'other' },
    anomalies: [],
  })

  const listed = listInbox(inboxDir, { limit: 10 })
  check(listed.sessions.length === 2, `listInbox preserves both sessions on disk (${listed.sessions.length})`)

  // Default scan skips fault-injection
  const scanDefault = scanInbox(inboxDir, { since: 'all' })
  check(
    scanDefault.totals.sessionCount === 1 &&
    scanDefault.totals.feedbackCount === 0 &&
    scanDefault.totals.skippedFaultInjectionSessions === 1 &&
    scanDefault.totals.skippedFaultInjectionFeedback === 1 &&
    scanDefault.clusters.length === 1 &&
    scanDefault.clusters[0].kind === 'vehicle_overlap' &&
    Boolean(scanDefault.clusters[0].screenshot && existsSync(scanDefault.clusters[0].screenshot)),
    `default scanInbox skips fault-injection and keeps soak cluster with screenshot (clusters=${scanDefault.clusters.map((c) => c.kind).join(',')})`,
  )

  // Opt-in scan includes fault-injection
  const scanIncluded = scanInbox(inboxDir, { since: 'all', includeFaultInjection: true })
  check(
    scanIncluded.totals.sessionCount === 2 &&
    scanIncluded.totals.feedbackCount === 1 &&
    scanIncluded.totals.skippedFaultInjectionSessions === 0 &&
    scanIncluded.clusters.some((c) => c.kind === 'worker_lost') &&
    scanIncluded.clusters.some((c) => c.kind === 'unclean_exit') &&
    scanIncluded.clusters.some((c) => c.kind === 'vehicle_overlap'),
    `scanInbox({ includeFaultInjection: true }) includes tagged fault-injection clusters (${scanIncluded.clusters.map((c) => c.kind).join(',')})`,
  )

  // CLI default vs --include-fault-injection
  const cliDefault = spawnSync(process.execPath, [join(here, 'scan.mjs'), '--inbox', inboxDir, '--since', 'all', '--json'], { encoding: 'utf8' })
  const cliDefaultJson = JSON.parse(cliDefault.stdout || '{}')
  check(cliDefault.status === 0 && cliDefaultJson.totals?.sessionCount === 1 && cliDefaultJson.totals?.skippedFaultInjectionSessions === 1, 'CLI scan.mjs skips fault-injection by default')

  const cliIncluded = spawnSync(process.execPath, [join(here, 'scan.mjs'), '--inbox', inboxDir, '--since', 'all', '--include-fault-injection', '--json'], { encoding: 'utf8' })
  const cliIncludedJson = JSON.parse(cliIncluded.stdout || '{}')
  check(cliIncluded.status === 0 && cliIncludedJson.totals?.sessionCount === 2 && cliIncludedJson.totals?.skippedFaultInjectionSessions === 0, 'CLI scan.mjs --include-fault-injection includes tagged sessions')
} finally {
  rmSync(inboxDir, { recursive: true, force: true })
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('scan-filter: ok')
