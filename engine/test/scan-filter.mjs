// Unit tests for fault-injection tagging, scan.ts filtering, and inbox session anomaly recording (#304).
// Fast, zero-GPU Node check.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { here } from './kit.mjs'
import { mirrorPage } from './lib/mirror.ts'
import { listInbox, saveFeedback, saveSession } from '../inbox.ts'
import { anomalySignature, briefForCluster, classifyFeedback, feedbackSignature, isFaultInjectionSession, parseSince, scanInbox } from '../scan.ts'
import { createRecorder, detectPedestrianGlitches, fitBeaconPayload, formatConsoleArg, isExplosionJump, CRASH_STORAGE_KEY } from '../page/recorder.ts'
import {
  PHYSICS_REPRO_KINDS,
  TRAFFIC_REPRO_KINDS,
  evaluateReplayVerdict,
  captureReplayShot,
  replayBundle,
  replayKeyframes,
  replayUncleanExit,
  splitReplayEdits,
  trafficWaitMsForBundle,
} from '../replay.ts'
import { pushGpuFault } from '../probe/gpu.ts'
import { fineCoreStatus, useFineCore } from '../page/fine-core.ts'
import { ground as bayGround, hold as bayHold, tally as bayTally, tile as bayTile } from '../page/bay.ts'
import { World } from '../page/world.ts'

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
    march: { pickDrawn: async () => null },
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
  const cliDefault = spawnSync(process.execPath, [join(here, 'scan.ts'), '--inbox', inboxDir, '--since', 'all', '--json'], { encoding: 'utf8' })
  const cliDefaultJson = JSON.parse(cliDefault.stdout || '{}')
  check(cliDefault.status === 0 && cliDefaultJson.totals?.sessionCount === 1 && cliDefaultJson.totals?.skippedFaultInjectionSessions === 1, 'CLI scan.ts skips fault-injection by default')

  const cliIncluded = spawnSync(process.execPath, [join(here, 'scan.ts'), '--inbox', inboxDir, '--since', 'all', '--include-fault-injection', '--json'], { encoding: 'utf8' })
  const cliIncludedJson = JSON.parse(cliIncluded.stdout || '{}')
  check(cliIncluded.status === 0 && cliIncludedJson.totals?.sessionCount === 2 && cliIncludedJson.totals?.skippedFaultInjectionSessions === 0, 'CLI scan.ts --include-fault-injection includes tagged sessions')
} finally {
  rmSync(inboxDir, { recursive: true, force: true })
}

// 4. Trace failure reporting regressions (#392)
{
  const memStore = new Map()
  const storage = {
    getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
    setItem: (k, v) => { memStore.set(k, String(v)) },
    removeItem: (k) => { memStore.delete(k) },
  }
  const gpuFaults = []
  const gpuCounts = new Map()
  const mendState = {
    movers: 0,
    makers: 0,
    shadows: 0,
    smoothers: 0,
    makerFailure: null,
    moverFailure: null,
    shadowReason: '',
    smootherReason: '',
  }
  let fakeTileFails = 0
  let fakeTileErr = ''
  const baseDeps = () => ({
    build: 'unit', localRealm: null, bay: false,
    env: () => ({}), release: async () => null, gpuFaults: () => gpuFaults,
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
    pose: { x: 10, y: 12, z: 10, yaw: 0, pitch: 0 },
    fov: () => 70,
    view: () => ({ eye: [100, 120, 100], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [] },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 10, poolWords: 100, full: 0, crashed: mendState.makers }),
    mended: () => ({ ...mendState }),
    tileFails: () => fakeTileFails,
    tileLastError: () => fakeTileErr,
    perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 0.75, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 0,
    groundAt: () => 0, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Market St',
    endpointBase: null,
    storage,
    crashBlackbox: true,
  })

  const rec = createRecorder(baseDeps())

  // 4a. Per-frame GPU error deduplication & cooldown prevents event-ring flooding (#392)
  for (let i = 0; i < 400; i++) pushGpuFault(gpuFaults, gpuCounts, 'error: bad bindGroup')
  rec.frame(0.016, 16, 1000)
  const gpuEvents = rec.events.filter((e) => e.kind === 'gpu_fault')
  const gpuAnoms = rec.anomalies.filter((a) => a.kind === 'gpu_fault')
  check(gpuFaults.length === 1 && gpuFaults[0] === 'error: bad bindGroup (x400)' && gpuEvents.length === 1 && gpuAnoms.length === 1, `per-frame GPU errors collapse to 1 fault with repeat count and 1 event (${gpuFaults[0]}, events=${gpuEvents.length})`)

  // 4b. Frame errors preserve stacks and record every distinct message (#392)
  const err1 = new Error('first frame trap')
  const err2 = new Error('second frame trap')
  rec.error(err1, 'frame')
  rec.error(err1, 'frame') // duplicate within cooldown must not flood
  rec.error(err2, 'frame')
  const rtAnoms = rec.anomalies.filter((a) => a.kind === 'runtime_error')
  check(
    rtAnoms.length === 2 &&
    rtAnoms[0].detail.message === 'first frame trap' && typeof rtAnoms[0].detail.stack === 'string' && rtAnoms[0].detail.stack.includes('first frame trap') &&
    rtAnoms[1].detail.message === 'second frame trap' && typeof rtAnoms[1].detail.stack === 'string' && rtAnoms[1].detail.stack.includes('second frame trap'),
    `recorder.error records each distinct frame error with stack and throttles repeats (count=${rtAnoms.length})`,
  )
  const formattedErr = formatConsoleArg(new Error('console stack check'))
  check(formattedErr.includes('console stack check') && formattedErr.includes('\n'), 'formatConsoleArg preserves Error stack frames')

  // 4c. Maker, mover, shadow, and smoother losses reach worker_lost with structured detail (#392)
  mendState.makers = 1
  mendState.makerFailure = { cause: 'failed', message: 'RuntimeError: unreachable', stack: 'RuntimeError: unreachable\n  at wasm://core:1:2', level: 0, sx: 12, sz: -4 }
  mendState.movers = 1
  mendState.moverFailure = { cause: 'failed', message: 'OOM in mover', stack: 'Error: OOM in mover\n  at bodies_advance' }
  mendState.shadows = 1
  mendState.shadowReason = 'shadow silent (11000 ms)'
  mendState.smoothers = 1
  mendState.smootherReason = 'streetfaces worker error: crash'
  fakeTileFails = 1
  fakeTileErr = '/tiles/0/1_2.bay: size mismatch (got 10, expected 64)'
  rec.frame(0.016, 16, 1500)
  const workerAnoms = rec.anomalies.filter((a) => a.kind === 'worker_lost')
  const makerAnom = workerAnoms.find((a) => a.detail.which === 'maker')
  const moverAnom = workerAnoms.find((a) => a.detail.which === 'mover')
  const shadowAnom = workerAnoms.find((a) => a.detail.which === 'shadow')
  const smootherAnom = workerAnoms.find((a) => a.detail.which === 'smoother')
  const tileAnom = rec.anomalies.find((a) => a.kind === 'tile_load_failure')
  check(
    makerAnom?.detail?.cause === 'failed' && makerAnom?.detail?.sx === 12 && makerAnom?.detail?.sz === -4 && String(makerAnom?.detail?.stack || '').includes('wasm://core'),
    'maker worker_lost carries cause, column (level/sx/sz), message and stack',
  )
  check(
    moverAnom?.detail?.cause === 'failed' && String(moverAnom?.detail?.stack || '').includes('bodies_advance') &&
    shadowAnom?.detail?.reason === 'shadow silent (11000 ms)' &&
    smootherAnom?.detail?.reason === 'streetfaces worker error: crash' &&
    tileAnom?.detail?.lastError === fakeTileErr,
    'mover stack, shadow/smoother losses, and tile lastError reach trace anomalies',
  )

  // 4d. Device loss pushes critical gpu_fault, keeps breadcrumb clean:false + lost, and next boot reports unclean_exit (#392)
  rec.deviceLost({ reason: 'unknown', message: 'Metal device reset' })
  const lostAnom = rec.anomalies.find((a) => a.kind === 'gpu_fault' && a.detail.deviceLost === true)
  const storedCrumb = JSON.parse(storage.getItem(CRASH_STORAGE_KEY) || 'null')
  check(
    lostAnom?.severity === 'critical' && lostAnom?.detail?.reason === 'unknown' &&
    storedCrumb?.clean === false && storedCrumb?.lost?.reason === 'unknown',
    'deviceLost records critical gpu_fault anomaly and marks crash breadcrumb lost/unclean',
  )
  rec.enabled = false
  await new Promise((r) => setTimeout(r, 10))
  const nextBoot = createRecorder(baseDeps())
  await new Promise((r) => setTimeout(r, 20))
  const recovered = nextBoot.anomalies.find((a) => a.kind === 'unclean_exit')
  check(
    Boolean(recovered && recovered.detail?.lost?.reason === 'unknown' && recovered.summary.includes('device lost: unknown')),
    `next boot recovers deviceLost session as unclean_exit (${recovered?.summary})`,
  )
  nextBoot.enabled = false

  // 4e. fineCoreStatus exposes wasm vs ts mode and error (#392)
  useFineCore({})
  const fcStatus = fineCoreStatus()
  check(fcStatus.mode === 'ts' && typeof fcStatus.error === 'string' && fcStatus.error.includes('missing'), `fineCoreStatus reports ts fallback and reason (${JSON.stringify(fcStatus)})`)

  // 4f. bay.ts names size/sha mismatch instead of "200" and tallies wasm bay_load failures (#392)
  const manifest = {
    version: 1,
    frame: '10n4250',
    credits: [],
    levels: [
      { level: 0, size: 1280, gstep: 1, sea: [], tiles: { '0_0': { path: 'tiles/0/0_0.bay', bytes: 64, sha256: 'a'.repeat(64) }, '1_0': { path: 'tiles/0/1_0.bay', bytes: 4, sha256: '' } } },
      { level: 1, size: 2560, gstep: 2, sea: [], tiles: {} },
      { level: 2, size: 5120, gstep: 4, sea: [], tiles: {} },
    ],
    names: {},
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifest))
  const pointer = { version: 1, release: '0'.repeat(64), manifest: 'manifest.json' }
  const { createHash } = await import('node:crypto')
  pointer.release = createHash('sha256').update(manifestBytes).digest('hex')
  const pointerBytes = Buffer.from(JSON.stringify(pointer))
  const tile1Bytes = Buffer.from([1, 2, 3, 4])
  manifest.levels[0].tiles['1_0'].sha256 = createHash('sha256').update(tile1Bytes).digest('hex')
  const manifestBytes2 = Buffer.from(JSON.stringify(manifest))
  pointer.release = createHash('sha256').update(manifestBytes2).digest('hex')
  const pointerBytes2 = Buffer.from(JSON.stringify(pointer))

  await bayHold({
    pointer: 'https://example.test/release/current.json',
    heroes: [],
    squares: null,
    read: async (rawUrl) => {
      const url = String(rawUrl)
      if (url.endsWith('current.json')) return new Response(pointerBytes2, { status: 200 })
      if (url.endsWith('manifest.json')) return new Response(manifestBytes2, { status: 200 })
      if (url.endsWith('0_0.bay')) return new Response(Buffer.from([1, 2, 3]), { status: 200 }) // size mismatch: 3 vs 64
      if (url.endsWith('1_0.bay')) return new Response(tile1Bytes, { status: 200 }) // valid fetch, will fail bay_load
      return new Response(null, { status: 404 })
    },
  })
  let mismatchMsg = ''
  try { await bayTile(0, '0_0') } catch (e) { mismatchMsg = e instanceof Error ? e.message : String(e) }
  check(mismatchMsg.includes('size mismatch') && !mismatchMsg.endsWith(': 200'), `bay.ts fetchTile names size mismatch instead of 200 (${mismatchMsg})`)

  const failsBeforeTake = bayTally.failed
  const fakeCore = {
    memory: new WebAssembly.Memory({ initial: 1 }),
    bay_begin() {},
    bay_landmarks() {},
    bay_hero() {},
    bay_marks() { return 0 },
    bay_room() { return 0 },
    bay_load() { return -1 },
    bay_drop() {},
  }
  const groundRes = await bayGround(fakeCore, 1500, 200, 1510, 210, 1)
  check(
    groundRes === 'failed' && bayTally.failed === failsBeforeTake + 1 && bayTally.lastError.includes('a tile this core does not read'),
    `bay.ts ground catch tallies wasm take failure (${bayTally.lastError})`,
  )

  // 4g. World records structured lastFailure across {failed, stack}, onerror, and stalled watchdog (#392, #456)
  {
    const prevWorker = globalThis.Worker
    const prevGpuUsage = globalThis.GPUBufferUsage
    const prevPerfNow = performance.now.bind(performance)
    let nowOffset = 0
    const hiredWorkers = []
    class FakeWorker {
      constructor() {
        this.posted = []
        this.onmessage = null
        this.onerror = null
        this.terminated = false
        hiredWorkers.push(this)
      }
      postMessage(msg, transfer) {
        this.posted.push(msg)
        if (transfer) {
          for (const t of transfer) {
            if (t && typeof t.close === 'function') t.close()
          }
        }
      }
      terminate() { this.terminated = true }
    }
    globalThis.Worker = FakeWorker
    globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2 }
    performance.now = () => prevPerfNow() + nowOffset
    try {
      const fakeDevice = {
        createBuffer: () => ({ destroy() {} }),
        queue: { writeBuffer() {} },
      }
      const world = new World(fakeDevice, {
        grid: [4, 4, 4],
        levels: 1,
        poolWords: 1024,
        workers: 1,
        merge: () => ({ kind: 'rows', words: new Int32Array(0), minY: 0, maxY: 0 }),
      })
      // Drive initial ask dispatch so asked/askedAt/askedInfo are populated
      world.update([0, 0, 0])
      const w1 = hiredWorkers[0]
      const ask1 = w1.posted.find((m) => m && typeof m.id === 'number')
      check(Boolean(ask1), 'World dispatches initial column ask to worker')
      w1.onmessage({
        data: {
          id: ask1.id, level: ask1.level, sx: ask1.sx, sz: ask1.sz, y0: ask1.y0,
          sizes: new Uint32Array(0), words: new Uint32Array(0), ms: 2, refused: 0,
          failed: 'RuntimeError: unreachable',
          stack: 'RuntimeError: unreachable\n' + 'z'.repeat(3000),
        },
      })
      check(
        world.stats.crashed === 1
          && world.stats.lastFailure?.cause === 'failed'
          && world.stats.lastFailure?.message === 'RuntimeError: unreachable'
          && world.stats.lastFailure?.stack?.length === 2048
          && world.stats.lastFailure?.level === ask1.level
          && world.stats.lastFailure?.sx === ask1.sx
          && world.stats.lastFailure?.sz === ask1.sz,
        `World captures {failed, stack} into stats.lastFailure with 2 KB stack cap and column coords (${JSON.stringify({ cause: world.stats.lastFailure?.cause, stackLen: world.stats.lastFailure?.stack?.length })})`,
      )

      // Second worker: onerror path
      world.update([0, 0, 0])
      const w2 = hiredWorkers[1]
      w2.onerror({ preventDefault() {}, message: 'worker script boom' })
      check(
        world.stats.crashed === 2
          && world.stats.lastFailure?.cause === 'error'
          && world.stats.lastFailure?.message === 'worker script boom'
          && typeof world.stats.lastFailure?.sx === 'number',
        `World captures worker onerror into stats.lastFailure (${JSON.stringify(world.stats.lastFailure)})`,
      )

      // Third worker: stalled column watchdog path
      world.update([0, 0, 0])
      nowOffset += 25_000
      world.update([0, 0, 0])
      check(
        world.stats.crashed === 3
          && world.stats.lastFailure?.cause === 'stalled'
          && String(world.stats.lastFailure?.message || '').includes('stalled')
          && typeof world.stats.lastFailure?.sx === 'number',
        `World captures stalled ask watchdog into stats.lastFailure (${JSON.stringify(world.stats.lastFailure)})`,
      )
    } finally {
      for (const w of hiredWorkers) { try { w.terminate() } catch { /* ignore */ } }
      performance.now = prevPerfNow
      if (prevWorker === undefined) delete globalThis.Worker; else globalThis.Worker = prevWorker
      if (prevGpuUsage === undefined) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = prevGpuUsage
    }
  }

  // 4h. worker.ts and mover.ts actual catch paths populate truncated error stack (<= 2048 chars) (#392, #456)
  {
    const prevSelf = globalThis.self
    const prevFetch = globalThis.fetch
    const makeBigErr = (label) => {
      const e = new Error(label)
      e.stack = `Error: ${label}\n` + 'at wasm_core_frame (core.wasm:1:2)\n'.repeat(100)
      return e
    }
    try {
      // worker.ts catch path
      const workerPosted = []
      let rejectWorkerFetch
      const workerFetchPromise = new Promise((_res, rej) => { rejectWorkerFetch = rej })
      globalThis.fetch = () => workerFetchPromise
      globalThis.self = {
        onmessage: null,
        addEventListener() {},
        postMessage(msg) { workerPosted.push(msg) },
      }
      await import('../page/worker.ts')
      const workerMsgPromise = globalThis.self.onmessage({
        data: { id: 99, level: 0, sx: 1, sz: 2, y0: 0, y1: 0, edits: new Int32Array(0), heights: new Int32Array(0) },
      })
      rejectWorkerFetch(makeBigErr('worker core load failed'))
      await workerMsgPromise
      const wAns = workerPosted[0]
      check(
        Boolean(wAns?.failed?.includes('worker core load failed') && typeof wAns?.stack === 'string' && wAns.stack.length === 2048 && wAns.stack.includes('wasm_core_frame')),
        `worker.ts catch posts failed + stack capped at 2048 chars (len=${wAns?.stack?.length})`,
      )

      // mover.ts catch path
      const moverPosted = []
      let rejectMoverFetch
      const moverFetchPromise = new Promise((_res, rej) => { rejectMoverFetch = rej })
      let resolveMoverDone
      const moverDone = new Promise((res) => { resolveMoverDone = res })
      globalThis.fetch = () => moverFetchPromise
      globalThis.self = {
        onmessage: null,
        addEventListener() {},
        postMessage(msg) { moverPosted.push(msg); resolveMoverDone() },
      }
      await import('../page/mover.ts')
      globalThis.self.onmessage({ data: { tick: 0.016, age: 3 } })
      rejectMoverFetch(makeBigErr('mover core load failed'))
      await moverDone
      const mAns = moverPosted[0]
      check(
        Boolean(mAns?.failed?.includes('mover core load failed') && mAns?.age === 3 && typeof mAns?.stack === 'string' && mAns.stack.length === 2048 && mAns.stack.includes('wasm_core_frame')),
        `mover.ts catch posts failed + stack capped at 2048 chars (len=${mAns?.stack?.length})`,
      )
    } finally {
      if (prevSelf === undefined) delete globalThis.self; else globalThis.self = prevSelf
      globalThis.fetch = prevFetch
    }
  }
}

// 5. Replayer truth & accuracy (#393)
{
  // 5a. viewRestored is separate from reproduced; briefForCluster drops "deterministic"
  const vPickOnly = evaluateReplayVerdict({ viewRestored: true, physicsRepro: null, trafficRepro: null })
  const vPhys = evaluateReplayVerdict({ viewRestored: false, physicsRepro: { reproduced: true }, trafficRepro: null })
  check(
    vPickOnly.viewRestored === true && vPickOnly.reproduced === false
      && vPhys.viewRestored === false && vPhys.reproduced === true,
    'evaluateReplayVerdict keeps viewRestored separate from reproduced',
  )
  const sampleBrief = briefForCluster({
    id: 'abc1234567',
    severity: 'high',
    source: 'feedback',
    kind: 'feedback:building',
    signature: 'feedback:building:1_2',
    count: 1,
    sessions: 1,
    sampleFile: '/tmp/sample.json',
    sampleId: 's1',
    replayCmd: 'node engine/replay.ts /tmp/sample.json',
    messages: [],
    samples: [],
  })
  check(!/deterministic/i.test(sampleBrief), 'scan.ts briefForCluster does not call replayer deterministic')

  // 5b. Traffic wait exceeds vehicle_stuck detector thresholds and includes vehicle_flipped & vehicle_ground_glitch
  check(
    trafficWaitMsForBundle([{ kind: 'vehicle_stuck', detail: {} }]) === 13_500
      && trafficWaitMsForBundle([{ kind: 'vehicle_stuck', detail: { waitReason: 'obstruction-no-bypass' } }]) === 46_500
      && trafficWaitMsForBundle([{ kind: 'vehicle_overlap', detail: {} }]) === 3500
      && TRAFFIC_REPRO_KINDS.includes('vehicle_flipped')
      && TRAFFIC_REPRO_KINDS.includes('vehicle_ground_glitch')
      && PHYSICS_REPRO_KINDS.includes('vehicle_flipped'),
    'trafficWaitMsForBundle exceeds 12s/45s vehicle_stuck thresholds and targets include vehicle_flipped & vehicle_ground_glitch',
  )

  // 5c. splitReplayEdits prunes before pre-window reset while preserving in-window reset at its timestamp
  const split = splitReplayEdits([
    { op: 'strike', t: 100 },
    { op: 'reset', t: 200 },
    { op: 'place', t: 300 },
    { op: 'reset', t: 600 },
    { op: 'strike', t: 700 },
  ], 500, true)
  check(
    split.preEdits.length === 1 && split.preEdits[0].op === 'place'
      && split.timedEdits.length === 2 && split.timedEdits[0].op === 'reset' && split.timedEdits[0].t === 600
      && split.timedEdits[1].op === 'strike' && split.timedEdits[1].t === 700,
    'splitReplayEdits prunes pre-window resets and preserves in-window resets at their timestamp',
  )

  // 5d. replayKeyframes drives touch stick + riding mode and surfaces failedSteps/firstError on failure
  const heldLog = []
  const goodPage = {
    evaluate: async (fn, arg) => {
      if (arg && Array.isArray(arg.toPress)) heldLog.push(...arg.toPress)
      return undefined
    },
  }
  const drivingBundle = {
    meta: { settings: { hour: 12 } },
    keyframes: [
      { t: 1000, mode: 'riding', pose: [0, 10, 0, 0, 0], input: { held: [], stick: [0.5, -0.8] }, ride: { at: [0, 100, 0], kmh: 120 } },
      { t: 1050, mode: 'riding', pose: [1, 10, 0, 0, 0], input: { held: [], stick: [0.5, -0.8] }, ride: { at: [10, 100, 0], kmh: 120 } },
    ],
    edits: [],
    events: [],
  }
  const driveRun = await replayKeyframes(goodPage, drivingBundle, { speed: 4 })
  check(
    driveRun.replayedFrames === 2 && driveRun.modeCounts.riding === 2 && driveRun.failedSteps === 0 && driveRun.firstError === null
      && heldLog.includes('KeyW') && heldLog.includes('KeyD') && heldLog.includes('ShiftLeft'),
    `replayKeyframes drives riding + touch stick inputs cleanly (modes=${JSON.stringify(driveRun.modeCounts)}, keys=${heldLog.join(',')})`,
  )

  const badPage = { evaluate: async () => { throw new Error('eval boom') } }
  const badKf = await replayKeyframes(badPage, {
    meta: { settings: {} },
    keyframes: [{ t: 1000, mode: 'foot', pose: [0, 1, 0, 0, 0], input: { held: ['KeyW'] } }],
    edits: [{ op: 'strike', t: 1000, at: [0, 0, 0] }],
    events: [],
  }, { speed: 4 })
  const badUnclean = await replayUncleanExit(badPage, {
    breadcrumb: { pos: [0, 10, 0], mode: 'foot', events: [{ kind: 'mount', t: 100 }] },
  })
  check(
    badKf.failedSteps > 0 && String(badKf.firstError || '').includes('eval boom') && badKf.editsReplayed === 0
      && badUnclean.failedSteps > 0 && String(badUnclean.firstError || '').includes('eval boom') && badUnclean.eventsReplayed === 0,
    `replayKeyframes & replayUncleanExit count failedSteps, surface firstError, and do not count failed edits/events (kf=${badKf.failedSteps}, unclean=${badUnclean.failedSteps})`,
  )

  // 5e. isExplosionJump enforces speed (> 720 km/h = 2000 cells/s) as well as distance (> 200 cells)
  check(
    isExplosionJump(210, 0.24) === false
      && isExplosionJump(210, 0.10) === true
      && isExplosionJump(150, 0.05) === false
      && isExplosionJump(250, 0.0) === false,
    'isExplosionJump rejects 315 km/h over 0.24s and fires at 756 km/h over 0.10s',
  )

  // 5f. recorder.noteUnreplayableEdit counts lay/echo/carveCells in summary and resets on clear()
  const editRec = createRecorder({
    build: 'unit', localRealm: null, bay: false,
    env: () => ({}), release: async () => null, gpuFaults: () => [],
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
    pose: { x: 0, y: 1, z: 0, yaw: 0, pitch: 0 },
    fov: () => 70, view: () => ({ eye: [0, 10, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [] },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 10, poolWords: 100, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }), tileFails: () => 0,
    perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 0.75, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 0, groundAt: () => 0, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Market St',
    endpointBase: null,
  })
  editRec.noteUnreplayableEdit('lay')
  editRec.noteUnreplayableEdit('lay')
  editRec.noteUnreplayableEdit('carveCells')
  editRec.noteUnreplayableEdit('echo')
  const ue = editRec.summary().unreplayableEdits
  editRec.clear()
  const ueAfter = editRec.summary().unreplayableEdits
  check(
    ue?.lay === 2 && ue?.carveCells === 1 && ue?.echo === 1 && ueAfter === undefined,
    `noteUnreplayableEdit tracks lay/carveCells/echo in summary and clears on clear() (${JSON.stringify(ue)})`,
  )
}

// 5. Recorder, scan & inbox regressions (#395)
{
  // 5a. parseSince rejects unknown units (#395 item 13)
  let badSinceThrew = false
  try { parseSince('2w') } catch { badSinceThrew = true }
  check(badSinceThrew && parseSince('30m') === 1_800_000 && parseSince('all') === Infinity, 'parseSince throws on invalid units ("2w") and parses valid durations')

  // 5b. classifyFeedback files crash/crashed under perf unless vehicle noun present (#395 item 5)
  check(
    classifyFeedback('the game crash when I open settings') === 'perf' &&
    classifyFeedback('game crashed') === 'perf' &&
    classifyFeedback('car crashed into a bus') === 'vehicle',
    'classifyFeedback files crash/crashed as perf unless a vehicle noun is present',
  )

  // 5c. System faults cluster globally by cause, not by tile (#395 item 4)
  const wMover = anomalySignature({ kind: 'worker_lost', detail: { which: 'mover', cause: 'failed' }, where: { tile: '0/1_1' } })
  const wMaker = anomalySignature({ kind: 'worker_lost', detail: { which: 'maker', cause: 'failed' }, where: { tile: '0/1_1' } })
  const wMakerOtherTile = anomalySignature({ kind: 'worker_lost', detail: { which: 'maker', cause: 'failed' }, where: { tile: '0/9_9' } })
  const stallA = anomalySignature({ kind: 'frame_stall', where: { tile: '0/1_1' } })
  const stallB = anomalySignature({ kind: 'frame_stall', where: { tile: '0/9_9' } })
  const poolA = anomalySignature({ kind: 'pool_exhausted', where: { tile: '0/1_1' } })
  const tileA = anomalySignature({ kind: 'tile_load_failure', detail: { lastError: 'size mismatch' }, where: { tile: '0/1_1' } })
  const tileB = anomalySignature({ kind: 'tile_load_failure', detail: { lastError: 'size mismatch' }, where: { tile: '0/9_9' } })
  check(
    wMover !== wMaker && wMaker === wMakerOtherTile && !wMaker.includes('0/1_1') &&
    stallA === stallB && poolA === 'pool_exhausted:global' && tileA === tileB,
    `system faults cluster by cause without tile (${wMover}, ${wMaker}, ${stallA}, ${tileA})`,
  )

  // 5d. feedbackSignature falls back to ride.at then pose*10 (#395 item 11)
  const rideSig = feedbackSignature({ feedback: { message: 'car wobble' }, keyframes: [{ ride: { at: [1500, 100, -300] }, pose: [0, 0, 0, 0, 0, 70] }] })
  const flySig = feedbackSignature({ feedback: { message: 'building roof off' }, keyframes: [{ pose: [150, 20, -30, 0, 0, 70] }] })
  check(!rideSig.endsWith(':unknown') && !flySig.endsWith(':unknown'), `feedbackSignature uses ride.at and pose*10 fallbacks (${rideSig}, ${flySig})`)

  // 5e. Multi-flush dedupe, crash dedupe, no feedback screenshot bleed, and coherent cluster updates (#395 items 1 & 12)
  const dedupeInbox = mkdtempSync(join(tmpdir(), 'vw-scan-dedupe-'))
  try {
    const tinyPng = 'data:image/png;base64,' + Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000020501025a3492290000000049454e44ae426082',
      'hex',
    ).toString('base64')
    const sharedAnom = { id: 'a-1-10', t: 1000, at: '2026-12-02T01:00:00.000Z', kind: 'frame_stall', severity: 'medium', summary: 'Old stall title', where: { tile: '0/1_1', street: 'Old St' }, detail: { gapMs: 200 } }
    const newerAnom = { id: 'a-2-20', t: 2000, at: '2026-12-02T02:00:00.000Z', kind: 'frame_stall', severity: 'medium', summary: 'New stall title', where: { tile: '0/2_2', street: 'New St' }, detail: { gapMs: 420 } }
    const crashAnom = { id: 'a-0-0', t: 0, at: '2026-12-02T00:50:00.000Z', kind: 'unclean_exit', severity: 'critical', summary: 'Crash from s-prev-1', detail: { previousSessionId: 's-prev-1', breadcrumb: { sessionId: 's-prev-1', mode: 'foot', events: [] } } }
    // Same session flushed twice + feedback with same anomalies
    await saveSession(dedupeInbox, { version: 1, kind: 'session', sessionId: 's-dup', capturedAt: '2026-12-02T01:00:00.000Z', summary: { frames: 100, durationS: 5, blasts: 1, crashes: 0 }, anomalies: [crashAnom, sharedAnom] })
    await saveSession(dedupeInbox, { version: 1, kind: 'session', sessionId: 's-dup', capturedAt: '2026-12-02T02:00:00.000Z', summary: { frames: 200, durationS: 10, blasts: 2, crashes: 0 }, anomalies: [crashAnom, sharedAnom, newerAnom] })
    await saveFeedback(dedupeInbox, { version: 1, kind: 'feedback', sessionId: 's-dup', capturedAt: '2026-12-02T02:01:00.000Z', feedback: { message: 'wall glitch', category: 'building' }, screenshot: tinyPng, anomalies: [crashAnom, sharedAnom] })
    const listed = listInbox(dedupeInbox, { limit: 20 })
    const scanned = scanInbox(dedupeInbox, { since: 'all' })
    const stallCluster = scanned.clusters.find((c) => c.kind === 'frame_stall')
    const crashCluster = scanned.clusters.find((c) => c.kind === 'unclean_exit')
    check(
      listed.crashes.length === 1 &&
      scanned.totals.sessionCount === 1 &&
      scanned.totals.uncleanExitCount === 1 &&
      crashCluster?.count === 1 &&
      stallCluster?.count === 2 &&
      stallCluster?.screenshot === null &&
      stallCluster?.title === 'New stall title' &&
      stallCluster?.where?.street === 'New St',
      `scan & inbox dedupe flushes/crashes, avoid feedback screenshot bleed, and update cluster fields coherently (crashes=${listed.crashes.length}, sess=${scanned.totals.sessionCount}, stalls=${stallCluster?.count})`,
    )
  } finally {
    rmSync(dedupeInbox, { recursive: true, force: true })
  }

  // 5f. WATER=5 vs LEAVES=13, pinned first critical + lifetime counters, clear(), Safari WASM+GPU budget, two-tab lock, hidden jetsam, beacon UTF-8 fit (#395 items 2,3,6,7,8,9,10)
  const pedWater = detectPedestrianGlitches([{ seed: 7, at: [0, 50, 0] }], new Map(), new Map(), 1000, () => 100, () => 5)
  check(pedWater.length === 0, 'detectPedestrianGlitches excuses WATER (5) from sunk check')

  const memStore2 = new Map()
  const storage2 = {
    getItem: (k) => (memStore2.has(k) ? memStore2.get(k) : null),
    setItem: (k, v) => { memStore2.set(k, String(v)) },
    removeItem: (k) => { memStore2.delete(k) },
  }
  let fakeWasm = 170 * 1048576
  let fakeGpu = 270 * 1048576 // 440 MiB normal phone peak must NOT trigger default budget
  const rec395 = createRecorder({
    build: 'unit', localRealm: null, bay: false,
    env: () => ({}), release: async () => null, gpuFaults: () => [],
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
    pose: { x: 0, y: 1, z: 0, yaw: 0, pitch: 0 },
    fov: () => 70,
    view: () => ({ eye: [0, 10, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pickDrawn: async () => null },
    me: { on: true, feet: { at: [0, 20, 0], yaw: 0, speed: 0 }, aloft: false, canopy: false },
    alive: { riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [] },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 10, poolWords: 100, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }),
    tileFails: () => 0,
    perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 0.75, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 0,
    groundAt: () => 100, // ground at y=100, player feet at y=20, topMat=5 (WATER)
    topAt: () => 5,
    worldKind: () => 5, // underwater (WATER=5)
    whereLabel: () => 'Bay',
    memory: () => null, // Safari/iPhone has no performance.memory
    memoryBudgetBytes: 1200 * 1048576, // phone BUDGET.total (1200 MiB)
    crashState: () => ({ settingsOpen: false, feedbackOpen: false, debris: 0, smokeGrids: 0, smokeCells: 0, pageWasm: fakeWasm, moverWasm: 0, makerWasm: [], gpu: { bufferBytes: fakeGpu, textureBytes: 0, totalBytes: fakeGpu, buffers: 1, textures: 0, peakBytes: fakeGpu } }),
    endpointBase: null,
    storage: storage2,
    crashBlackbox: true,
    locks: null,
  })
  // Normal 440 MiB underwater must NOT fire inside_solid, fell_under_ground, or memory_pressure
  for (let i = 0; i < 3; i++) rec395.frame(0.2, 16, 1000 + i * 1000)
  const calmOk = !rec395.anomalies.some((a) => a.kind === 'inside_solid' || a.kind === 'fell_under_ground' || a.kind === 'memory_pressure')
  // Crossing 85% of 1200 MiB (1050 MiB) MUST fire wasm_gpu_budget memory_pressure
  fakeWasm = 500 * 1048576
  fakeGpu = 550 * 1048576
  rec395.frame(0.2, 16, 10_000)
  check(
    calmOk &&
    !rec395.anomalies.some((a) => a.kind === 'inside_solid' || a.kind === 'fell_under_ground') &&
    rec395.anomalies.some((a) => a.kind === 'memory_pressure' && a.detail?.reason === 'wasm_gpu_budget'),
    'WATER(5) never triggers inside_solid/fell_under_ground, normal 440 MiB stays quiet, and Safari/iPhone >=85% of 1200 MiB fires memory_pressure',
  )

  // Pin first critical across > 120 anomalies & track lifetime counts (#395 item 3)
  rec395.error(new Error('first critical must survive eviction'), 'frame')
  for (let i = 0; i < 140; i++) rec395.error(new Error(`flood-${i}`), 'frame')
  const sumAfterFlood = rec395.summary()
  check(
    rec395.anomalies.length === 120 &&
    rec395.anomalies.some((a) => a.detail?.message === 'first critical must survive eviction') &&
    sumAfterFlood.criticalCount >= 141 &&
    sumAfterFlood.anomalyCount >= 141,
    `ring pins first critical across eviction and summary tracks lifetime counts (ring=${rec395.anomalies.length}, lifetimeCrit=${sumAfterFlood.criticalCount})`,
  )

  // fitBeaconPayload enforces UTF-8 byte cap <= 60_000 even with huge multi-byte stacks (#395 item 7)
  const hugeSnap = await rec395.snapshot({ reason: 'pagehide' })
  hugeSnap.anomalies = Array.from({ length: 120 }, (_, i) => ({
    id: `a-${i}`, t: i * 10, at: new Date().toISOString(), kind: 'runtime_error', severity: 'critical',
    summary: `Error ${i} 🔥`, detail: { message: 'boom', stack: '🔥'.repeat(800) },
  }))
  const fitted = fitBeaconPayload(hugeSnap, 60_000)
  const fittedBytes = new TextEncoder().encode(fitted.body).byteLength
  check(fitted.trimmed === true && fittedBytes <= 60_000, `fitBeaconPayload trims UTF-8 payload under 60 KB (${fittedBytes} bytes)`)
  // A recovered crash must never push the last-resort envelope back over the cap (#1280 review).
  const heavyCrash = { ...hugeSnap, anomalies: [], summary: hugeSnap.summary, keyframes: [], events: [], edits: [], previousCrash: { street: 'x'.repeat(5000), events: [] } }
  const squeezed = fitBeaconPayload(heavyCrash, 4000)
  check(squeezed.bytes <= 4000 && !JSON.parse(squeezed.body).previousCrash, `fitBeaconPayload drops previousCrash rather than overflow (${squeezed.bytes} bytes)`)

  // clear() drops recoveredCrashAnomaly and resets lifetime counters (#395 item 10)
  rec395.clear()
  const clearedSnap = await rec395.snapshot({ reason: 'after-clear' })
  check(clearedSnap.anomalies.length === 0 && clearedSnap.summary.anomalyCount === 0 && clearedSnap.summary.criticalCount === 0, 'clear() resets lifetime counters and drops pinned anomalies')
  rec395.enabled = false

  // Hidden-then-gone breadcrumb recovers as unclean_exit; live Web Lock prevents false second-tab crash (#395 items 6 & 9)
  const hiddenCrumb = {
    v: 1, sessionId: 's-tab-live', release: null, startedAt: Date.now() - 5000, at: Date.now() - 500,
    uptimeS: 4.5, seq: 3, clean: false, hidden: true, mode: 'foot', pos: [0, 0, 0], cell: [0, 0, 0], street: 'Market St',
    ui: { settings: false, map: false, feedback: false, top: 'moving' },
    perf: { frameMs: 16, gpuMs: 5, scale: 0.75, graphics: 'high' },
    counts: { bodies: 0, debris: 0, loose: 0, fires: 0, smokeGrids: 0, smokeCells: 0, cars: 0, blasts: 0 },
    memory: { pageWasm: 1024, moverWasm: 0, makerWasm: [], totalWasm: 1024 },
    events: [{ t: 4000, kind: 'visibility', data: { state: 'hidden' } }],
  }
  storage2.setItem(CRASH_STORAGE_KEY, JSON.stringify(hiddenCrumb))
  const secondTab = createRecorder({
    build: 'unit', localRealm: null, bay: false,
    env: () => ({}), release: async () => null, gpuFaults: () => [],
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
    pose: { x: 0, y: 1, z: 0, yaw: 0, pitch: 0 },
    fov: () => 70, view: () => ({ eye: [0, 10, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [] },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 10, poolWords: 100, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }), tileFails: () => 0,
    perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 0.75, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 0, groundAt: () => 0, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Market St',
    endpointBase: null, storage: storage2, crashBlackbox: true,
    locks: { query: async () => ({ held: [{ name: 'vw.tab.s-tab-live' }] }), request: async () => {} },
  })
  await new Promise((r) => setTimeout(r, 20))
  check(secondTab.recoveredCrash === null && !secondTab.anomalies.some((a) => a.kind === 'unclean_exit'), 'live second tab holding Web Lock does NOT trigger false unclean_exit')
  secondTab.enabled = false

  // Now simulate tab 1 killed while hidden (Web Lock released) -> must report unclean_exit with hidden=true
  storage2.setItem(CRASH_STORAGE_KEY, JSON.stringify(hiddenCrumb))
  const afterHiddenJetsam = createRecorder({
    build: 'unit', localRealm: null, bay: false,
    env: () => ({}), release: async () => null, gpuFaults: () => [],
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
    pose: { x: 0, y: 1, z: 0, yaw: 0, pitch: 0 },
    fov: () => 70, view: () => ({ eye: [0, 10, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [] },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 10, poolWords: 100, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }), tileFails: () => 0,
    perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 0.75, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 0, groundAt: () => 0, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Market St',
    endpointBase: null, storage: storage2, crashBlackbox: true,
    locks: { query: async () => ({ held: [] }), request: async () => {} },
  })
  await new Promise((r) => setTimeout(r, 20))
  const hiddenUnclean = afterHiddenJetsam.anomalies.find((a) => a.kind === 'unclean_exit')
  const hiddenSnap = await afterHiddenJetsam.snapshot({ reason: 'hidden-check' })
  check(
    Boolean(
      hiddenUnclean
      && hiddenUnclean.severity === 'low'
      && hiddenSnap.summary.criticalCount === 0
      && hiddenUnclean.detail?.hidden === true
      && typeof hiddenUnclean.detail?.hiddenDurationS === 'number'
      && hiddenUnclean.detail.hiddenDurationS >= 0
      && /while hidden \d/.test(hiddenUnclean.summary),
    ),
    `hidden-then-killed session recovers as low-severity unclean_exit with criticalCount=0 and hiddenDurationS (${hiddenUnclean?.severity}: ${hiddenUnclean?.summary})`,
  )
  afterHiddenJetsam.clear()
  const afterClearSnap = await afterHiddenJetsam.snapshot({ reason: 'clear-check' })
  check(!afterClearSnap.anomalies.some((a) => a.kind === 'unclean_exit'), 'clear() removes recoveredCrashAnomaly from subsequent snapshots')
  // Synchronous enabled false -> true toggle (as in replay.ts) must re-acquire and hold the tab Web Lock (#395)
  let lockRequests = 0
  let lockHeld = 0
  let lockChain = Promise.resolve()
  const toggleRec = createRecorder({
    build: 'unit', localRealm: null, bay: false,
    env: () => ({}), release: async () => null, gpuFaults: () => [],
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
    pose: { x: 0, y: 1, z: 0, yaw: 0, pitch: 0 },
    fov: () => 70, view: () => ({ eye: [0, 10, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [] },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 10, poolWords: 100, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }), tileFails: () => 0,
    perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 0.75, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 0, groundAt: () => 0, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Market St',
    endpointBase: null, storage: storage2, crashBlackbox: true,
    locks: {
      query: async () => ({ held: lockHeld ? [{ name: 'vw.tab.toggle' }] : [] }),
      request: (_name, cb) => {
        lockRequests++
        const run = lockChain.then(async () => {
          lockHeld++
          try { await cb() } finally { lockHeld-- }
        })
        lockChain = run.catch(() => {})
        return run
      },
    },
  })
  await new Promise((r) => setTimeout(r, 10))
  // Synchronous toggle in one turn (no await between false and true)
  toggleRec.enabled = false
  toggleRec.enabled = true
  await new Promise((r) => setTimeout(r, 10))
  const heldAfterToggle = lockHeld
  toggleRec.enabled = false
  await new Promise((r) => setTimeout(r, 10))
  check(
    lockRequests === 2 && heldAfterToggle === 1 && lockHeld === 0,
    `synchronous enabled false->true toggle re-acquires and holds Web Lock (requests=${lockRequests}, heldAfterToggle=${heldAfterToggle}, heldAfterDisable=${lockHeld})`,
  )
  afterHiddenJetsam.enabled = false

  // Chrome fires visibilitychange(hidden=true) AFTER pagehide during reload/close: must NOT overwrite clean=true (#395)
  {
    const prevWindow = globalThis.window
    const prevDocument = globalThis.document
    const winListeners = new Map()
    const docListeners = new Map()
    const fakeDoc = {
      hidden: false,
      visibilityState: 'visible',
      addEventListener: (ev, fn) => { (docListeners.get(ev) ?? docListeners.set(ev, []).get(ev)).push(fn) },
      querySelectorAll: () => [],
    }
    const fakeWin = {
      innerWidth: 1280,
      innerHeight: 720,
      addEventListener: (ev, fn) => { (winListeners.get(ev) ?? winListeners.set(ev, []).get(ev)).push(fn) },
    }
    globalThis.window = fakeWin
    globalThis.document = fakeDoc
    const storageUnload = new Map()
    const stUnload = {
      getItem: (k) => storageUnload.get(k) ?? null,
      setItem: (k, v) => { storageUnload.set(k, String(v)) },
      removeItem: (k) => { storageUnload.delete(k) },
    }
    try {
      const unloadRec = createRecorder({
        build: 'unit', localRealm: null, bay: false,
        env: () => ({}), release: async () => null, gpuFaults: () => [],
        input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
        pose: { x: 0, y: 1, z: 0, yaw: 0, pitch: 0 },
        fov: () => 70, view: () => ({ eye: [0, 10, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
        march: { pickDrawn: async () => null },
        me: { on: false, feet: null, aloft: false, canopy: false },
        alive: { riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [] },
        street: () => null,
        worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 10, poolWords: 100, full: 0, crashed: 0 }),
        mended: () => ({ movers: 0, makers: 0 }), tileFails: () => 0,
        perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 0.75, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
        settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
        clock: () => 0, groundAt: () => 0, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Market St',
        endpointBase: null, storage: stUnload, crashBlackbox: true,
        locks: { query: async () => ({ held: [] }), request: async () => {} },
      })
      for (const fn of winListeners.get('pagehide') ?? []) fn()
      fakeDoc.hidden = true
      fakeDoc.visibilityState = 'hidden'
      for (const fn of docListeners.get('visibilitychange') ?? []) fn()
      const saved = JSON.parse(stUnload.getItem(CRASH_STORAGE_KEY) || 'null')
      check(saved?.clean === true, `visibilitychange(hidden) after pagehide preserves clean=true (clean=${saved?.clean})`)
      unloadRec.enabled = false
    } finally {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow
      if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument
    }
  }
}

/** Runs `run` with mirrorPage's page script live over a stand-in GPU: canvases to draw on, and readbacks that end when told (#3004). */
const onMirror = async (run) => {
  const names = ['GPUCanvasContext', 'GPUQueue', 'GPUTextureUsage', 'GPUBufferUsage', 'GPUMapMode', 'HTMLCanvasElement', 'VideoFrame', 'document', 'getComputedStyle', 'requestAnimationFrame', 'engine', '__vwMirrorFlush']
  const before = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  const put = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  try {
    class Canvas {
      isConnected = true
      width = 4
      height = 4
      dataset = {}
      style = {}
      nextSibling = null
      constructor(parentElement) { this.parentElement = parentElement }
      after(copy) { this.nextSibling = copy }
      getContext() { return { clearRect() {}, drawImage() {} } }
    }
    class Context {
      constructor(canvas) { this.canvas = canvas }
      configure() {}
      getCurrentTexture() { return { width: 4, height: 4 } }
    }
    class Queue { submit() {} }
    /** The readbacks on their way: each is finished by calling it. */
    const readbacks = []
    const queue = new Queue()
    const device = {
      queue,
      createBuffer: ({ size }) => ({ size, destroy() {}, unmap() {}, getMappedRange: () => new ArrayBuffer(size), mapAsync: () => new Promise((done) => readbacks.push(done)) }),
      createCommandEncoder: () => ({ copyTextureToBuffer() {}, finish: () => ({}) }),
    }
    const body = {}
    put('GPUCanvasContext', Context)
    put('GPUQueue', Queue)
    put('GPUTextureUsage', { RENDER_ATTACHMENT: 16, COPY_SRC: 1 })
    put('GPUBufferUsage', { COPY_DST: 8, MAP_READ: 1 })
    put('GPUMapMode', { READ: 1 })
    put('HTMLCanvasElement', Canvas)
    put('VideoFrame', class { close() {} })
    put('document', { body, createElement: () => new Canvas(null), querySelector: () => world.canvas, querySelectorAll: () => [] })
    put('requestAnimationFrame', (fn) => setTimeout(fn, 1))
    put('getComputedStyle', () => ({}))
    put('engine', { resting: false })
    await mirrorPage({ addInitScript: async (fn) => fn() })
    const world = new Context(new Canvas(body)), hud = new Context(new Canvas({}))
    for (const c of [world, hud]) c.configure({ device, format: 'bgra8unorm' })

    const settle = () => new Promise((done) => setTimeout(done, 5))
    const draw = async (context) => { context.getCurrentTexture(); queue.submit([]); await settle() }
    const finishAll = async () => { for (const done of readbacks.splice(0)) done(); await settle() }
    const flush = (ms) => { const f = { came: null }; f.done = globalThis.__vwMirrorFlush(ms).then((came) => { f.came = came }); return f }

    await run({ world, hud, readbacks, settle, draw, finishAll, flush })
  } finally {
    for (const [name, d] of before) { if (d) Object.defineProperty(globalThis, name, d); else delete globalThis[name] }
  }
}

// mirrorPage's flush waits for a new world frame while the engine draws, and only for the last one once it rests (#3004)
await onMirror(async ({ world, hud, readbacks, settle, draw, finishAll, flush }) => {
  globalThis.engine.resting = true
  const unpainted = flush(20)
  await unpainted.done
  check(unpainted.came === false, 'mirror flush: a resting engine that never painted the world does not claim a picture')

  await draw(world)
  const first = flush(200)
  await settle()
  const firstEarly = first.came
  await finishAll()
  await first.done
  check(firstEarly === null && first.came === true, 'mirror flush: a resting engine waits for its very first world frame still being read')

  globalThis.engine.resting = false
  const active = flush(5000)
  await settle()
  const early = active.came
  await draw(world)
  const unread = active.came
  await finishAll()
  check(early === null && unread === null && active.came === true, 'mirror flush: a drawing engine waits for a new world frame and its readback')

  // The HUD's frame comes after the world's last one and is still being read.
  await draw(hud)
  globalThis.engine.resting = true
  const t0 = performance.now(), rested = flush(5000)
  await rested.done
  const took = performance.now() - t0
  check(rested.came === true && took < 100, `mirror flush: a resting engine answers at once, whatever the HUD drew since (${took.toFixed(1)} ms)`)
  await finishAll()

  globalThis.engine.resting = false
  await draw(world)
  globalThis.engine.resting = true
  const inFlight = flush(5000)
  await settle()
  const beforeRead = inFlight.came
  await finishAll()
  check(beforeRead === null && inFlight.came === true, 'mirror flush: a resting engine waits for its last world frame still being read')

  // Four buffers a canvas: the fifth frame is not read, so what is laid down is older than what the engine drew last.
  globalThis.engine.resting = false
  for (let i = 0; i < 5; i++) await draw(world)
  const read = readbacks.length
  globalThis.engine.resting = true
  await finishAll()
  const dropped = flush(20)
  await dropped.done
  await draw(world)
  await finishAll()
  const restored = flush(20)
  await restored.done
  check(read === 4 && dropped.came === false && restored.came === true, `mirror flush: a last world frame that went unread is not called painted, and the next one read is (read ${read} of 5)`)
})

// replayBundle takes all three pictures through the mirror, and keeps its report when the world cannot be read (#3004)
{
  const dir = mkdtempSync(join(tmpdir(), 'vw-replay-shots-'))
  const warn = console.warn
  try {
    const bundlePath = join(dir, 'bundle.json')
    const keyframe = (t) => ({ t, mode: 'foot', pose: [0, 1, 0, 0, 0], foot: { at: [0, 0, 0] }, input: { held: [], stick: [0, 0] }, streetRng: 1 })
    writeFileSync(bundlePath, JSON.stringify({
      id: 'fb-shots', meta: { settings: {}, camera: [0, 1, 0, 0, 0, 70] },
      keyframes: [keyframe(1000), keyframe(1050)], anomalies: [{ kind: 'vehicle_flipped' }],
    }))
    const shots = ['replay-view.png', 'replay-physics-end.png', 'replay-traffic-end.png']
    /** What reading the world's canvas comes to: a picture, or a throw. */
    const reads = async () => {}, black = async () => { throw new Error('the world came out black') }
    const replay = async (out, read, noPicture = false) => {
      const calls = [], captures = [], raw = [], warned = []
      const page = {
        on() {},
        goto: async () => { calls.push('goto') },
        waitForFunction: async () => {},
        // What the page would answer, by what it is asked.
        evaluate: async (fn) => {
          const src = String(fn)
          if (src.includes('beginHold')) return 1
          if (src.includes('pickAt')) return { cell: [0, 0, 0] }
          if (src.includes('summary()')) return { pose: { x: 0, y: 1, z: 0 }, foot: null, ride: null, anomalies: [], summary: {} }
          if (src.includes('street.reset()')) return true
          if (src.includes('cars:')) return { anomalies: [{ kind: 'vehicle_flipped' }], cars: 1 }
          return null
        },
        // Only shotBuffer asks for a handle: it is where the world's canvas is read.
        evaluateHandle: async (fn, args) => {
          captures.push(args)
          await read(fn, args)
          return { evaluate: async () => {}, dispose: async () => {} }
        },
        screenshot: async (options) => {
          if (!options?.path) return Buffer.from('with the world')
          raw.push(options.path)
          if (noPicture) throw new Error('screenshot timed out')
          writeFileSync(options.path, 'plain')
        },
      }
      const context = { addInitScript: async () => { calls.push('mirror') }, newPage: async () => page, close: async () => {} }
      console.warn = (...words) => warned.push(words.join(' '))
      try {
        const { report, reportPath } = await replayBundle(bundlePath, { out: join(dir, out), url: 'http://replay.invalid', browser: { newContext: async () => context } })
        const pictures = shots.map((name) => { const path = join(dir, out, name); return existsSync(path) ? readFileSync(path, 'utf8') : null })
        return { calls, captures, raw, warned, report, saved: JSON.parse(readFileSync(reportPath, 'utf8')), pictures }
      } finally {
        console.warn = warn
      }
    }

    const live = await replay('live', reads)
    check(live.calls.join() === 'mirror,goto', `replayBundle mirrors the page before it is opened (${live.calls.join()})`)
    check(
      live.captures.length === 3 && live.captures.every(([requireCanvas, within]) => requireCanvas === true && within === 15_000)
        && live.raw.length === 0 && live.pictures.every((p) => p === 'with the world') && live.saved.screenshotWarnings?.length === 0,
      `replayBundle takes all three pictures with the world canvas required (captures=${live.captures.length}, plain=${live.raw.length})`,
    )
    const dead = await replay('dead', black)
    check(
      dead.captures.length === 3 && dead.raw.length === 3 && dead.pictures.every((p) => p === 'plain')
        && dead.saved.screenshotWarnings?.length === 3 && shots.every((name, i) => dead.saved.screenshotWarnings[i].startsWith(name) && dead.saved.screenshotWarnings[i].includes('came out black'))
        && dead.warned.length === 3 && dead.saved.pageErrors.length === 0 && dead.saved.physicsRepro && dead.saved.trafficRepro?.reproduced === true,
      `replayBundle falls back to plain screenshots, says so and still writes its report when the world cannot be read (warnings=${dead.saved.screenshotWarnings?.length}, plain=${dead.raw.length})`,
    )
    const blind = await replay('blind', black, true)
    const said = blind.saved.screenshotWarnings ?? []
    check(
      said.length === 6 && shots.every((name, i) => said[2 * i].startsWith(name) && said[2 * i].includes('came out black') && said[2 * i + 1].startsWith(name) && said[2 * i + 1].includes('screenshot timed out'))
        && blind.pictures.every((p) => p === null) && blind.saved.pageErrors.length === 0 && blind.saved.trafficRepro?.reproduced === true,
      `replayBundle still writes its report when the plain screenshots fail too (warnings=${said.length})`,
    )

    // The real shotBuffer over the real mirror, with the engine at rest and its last frame dropped.
    await onMirror(async ({ world, draw, finishAll }) => {
      for (let i = 0; i < 5; i++) await draw(world)
      globalThis.engine.resting = true
      await finishAll()
      const page = {
        evaluate: async () => null,
        evaluateHandle: async (fn, args) => { await fn(args); return { evaluate: async () => {}, dispose: async () => {} } },
        screenshot: async () => Buffer.from('with the world'),
      }
      const stalePath = join(dir, 'stale.png'), freshPath = join(dir, 'fresh.png')
      const refused = await captureReplayShot(page, stalePath, 50).then(() => null, (e) => e.message)
      check(/drew no new frame/.test(refused ?? '') && !existsSync(stalePath), `captureReplayShot refuses an older picture when a resting engine's last frame was dropped (${refused})`)
      // (The same reading, not waited for as long.)
      const stale = await replay('stale', (fn, [requireCanvas]) => fn([requireCanvas, 50]))
      const told = stale.saved.screenshotWarnings ?? []
      check(
        told.length === 3 && shots.every((name, i) => told[i].startsWith(name) && told[i].includes('drew no new frame')) && stale.pictures.every((p) => p === 'plain') && stale.saved.pageErrors.length === 0,
        `replayBundle warns of a dropped last frame and falls back to plain screenshots (warnings=${told.length}, plain=${stale.raw.length})`,
      )
      await draw(world)
      await finishAll()
      await captureReplayShot(page, freshPath, 50)
      check(readFileSync(freshPath, 'utf8') === 'with the world', 'captureReplayShot takes a resting engine whose last frame is laid down')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('scan-filter: ok')
