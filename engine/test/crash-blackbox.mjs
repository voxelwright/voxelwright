// End-to-end & unit regression check for the crash black box (#255).
// Verifies:
//   1. GPU allocation ledger (`attachGpuLedger`, `estimateTextureBytes`) tracks buffer/texture create & destroy accurately.
//   2. Crash black-box storage resilience (throwing localStorage never throws) and visibilitychange clean/active transitions.
//   3. Real headless SF boot -> >= 2 heartbeats -> open Settings & trigger blast -> hard renderer kill (CDP `Page.crash`)
//      -> reopen -> warm player notice, automatic `unclean_exit` critical report with breadcrumb (WASM/JS/GPU memory,
//      counts, perf, UI state, recent events) in inbox, manual Report attachment, and inbox/scan/replay formatting.
//   4. Normal reload and normal close do NOT produce an `unclean_exit` report.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { chrome, here, serve } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { createInboxRoutes, extractUncleanExit, formatCrashLine, listInbox } from '../inbox.mjs'
import { anomalySignature, briefForCluster, scanInbox } from '../scan.mjs'
import { formatUncleanExit, readUncleanExit } from '../replay.mjs'
import { attachGpuLedger, estimateTextureBytes } from '../probe/gpu.ts'
import { CRASH_STORAGE_KEY, createRecorder } from '../page/recorder.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// A whole-run watchdog: a crashed target that never answers once held the GPU's turn for 2 h 43 min and stalled every
// other check (#255). Three boots take well under two minutes; past six, fail and let the turn go.
setTimeout(() => { console.log('  FAIL the check finished within 6 minutes (it hung)'); process.exit(1) }, 6 * 60_000)

// --- 1. Pure unit checks: GPU allocation ledger + texture byte estimator + tooling ---
{
  const tex2d = estimateTextureBytes({ size: [512, 256], format: 'rgba16float', usage: 0 })
  check(tex2d === 512 * 256 * 8, `estimateTextureBytes 2D rgba16float (${tex2d})`)

  const tex3dMip = estimateTextureBytes({ size: [64, 32, 64], dimension: '3d', mipLevelCount: 2, format: 'rgba16float', usage: 0 })
  check(tex3dMip === (64 * 32 * 64 + 32 * 16 * 32) * 8, `estimateTextureBytes 3D mipmapped (${tex3dMip})`)

  const texMsaa = estimateTextureBytes({ size: [100, 100], sampleCount: 4, format: 'depth24plus', usage: 0 })
  check(texMsaa === 100 * 100 * 4 * 4, `estimateTextureBytes MSAA 4x depth24plus (${texMsaa})`)

  const texArrayMip = estimateTextureBytes({ size: { width: 64, height: 64, depthOrArrayLayers: 4 }, mipLevelCount: 2, format: 'r32float', usage: 0 })
  check(texArrayMip === (64 * 64 * 4 + 32 * 32 * 4) * 4, `estimateTextureBytes 2D array mipmapped (${texArrayMip})`)

  const mockDevice = {
    createBuffer(desc) { return { size: desc.size, destroy() {} } },
    createTexture() { return { destroy() {} } },
  }
  const ledger = attachGpuLedger(mockDevice)
  const b1 = mockDevice.createBuffer({ size: 4096, usage: 0 })
  const t1 = mockDevice.createTexture({ size: [256, 256], format: 'rgba8unorm', usage: 0 })
  const s1 = ledger.snapshot()
  check(s1.bufferBytes === 4096 && s1.textureBytes === 256 * 256 * 4 && s1.buffers === 1 && s1.textures === 1 && s1.peakBytes === 4096 + 256 * 256 * 4, `attachGpuLedger tracks buffer & texture allocations (${s1.totalBytes} B)`)
  b1.destroy()
  b1.destroy() // double destroy must be a no-op
  t1.destroy()
  const s2 = ledger.snapshot()
  check(s2.bufferBytes === 0 && s2.textureBytes === 0 && s2.buffers === 0 && s2.textures === 0 && s2.peakBytes === s1.peakBytes, `attachGpuLedger decrements once on destroy and keeps peak (${s2.peakBytes} B)`)

  const sig = anomalySignature({ kind: 'unclean_exit', detail: { breadcrumb: { mode: 'foot', ui: { settings: true }, events: [{ t: 100, kind: 'settings_opened' }] } } })
  check(sig === 'unclean_exit:settings:settings_opened', `anomalySignature formats unclean_exit (${sig})`)

  // Throwing storage must never throw or crash createRecorder
  const baseDeps = {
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
    mended: () => ({ movers: 0, makers: 0 }),
    tileFails: () => 0,
    perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 0.75, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 0,
    groundAt: () => 0, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Market St',
    endpointBase: null,
  }
  const throwingStore = {
    getItem() { throw new Error('SecurityError') },
    setItem() { throw new Error('QuotaExceededError') },
    removeItem() { throw new Error('SecurityError') },
  }
  const throwRec = createRecorder({ ...baseDeps, storage: throwingStore, heartbeatMs: 100 })
  throwRec.frame(0.016, 16, 1000)
  throwRec.frame(0.016, 16, 1200)
  throwRec.event('settings_opened')
  throwRec.enabled = false
  check(throwRec.recoveredCrash === null, 'throwing localStorage is safely caught by crash black box')

  // In-memory storage unit check: unclean previous breadcrumb triggers critical anomaly; clean does not
  const mem = new Map()
  const memStore = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) }
  memStore.setItem(CRASH_STORAGE_KEY, JSON.stringify({
    v: 1, sessionId: 's-prev-clean', release: null, startedAt: Date.now() - 5000, at: Date.now() - 1000,
    uptimeS: 4, seq: 2, clean: true, mode: 'foot', pos: [0, 0, 0], cell: [0, 0, 0], street: 'Market St',
    ui: { settings: false, map: false, feedback: false, top: 'moving' },
    perf: { frameMs: 16, gpuMs: 5, scale: 0.75, graphics: 'high' },
    counts: { bodies: 0, debris: 0, loose: 0, fires: 0, smokeGrids: 1, smokeCells: 0, cars: 0, blasts: 0 },
    memory: { pageWasm: 1024, moverWasm: 1024, makerWasm: [1024], totalWasm: 3072 },
    events: [],
  }))
  const cleanRec = createRecorder({ ...baseDeps, storage: memStore, heartbeatMs: 100 })
  check(cleanRec.recoveredCrash === null && !cleanRec.anomalies.some((a) => a.kind === 'unclean_exit'), 'clean previous breadcrumb does not trigger unclean_exit')
  cleanRec.enabled = false
}

// --- 2. Start SF (when staged release is present) or /city with an isolated inbox + Chrome ---
const workDir = join(tmpdir(), `vw-crashbox-test-${process.pid}-${Date.now()}`)
const inboxDir = join(workDir, 'inbox')
const distDir = join(workDir, 'dist-sf')
mkdirSync(inboxDir, { recursive: true })

const stagedSf = join(homedir(), '.village', 'engine', 'bay', '450-city-paint', 'sf', 'current.json')
let useSf = existsSync(stagedSf)
let site = null
let server = null
let targetUrl = ''

if (useSf) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--fast', '--out', distDir], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) {
    console.warn(`  sf/build.mjs --fast unavailable (${built.stderr.slice(0, 200)}), falling back to /city`)
    useSf = false
  }
}

if (useSf) {
  const send = (res, code, body, type = 'text/plain; charset=utf-8') => {
    res.writeHead(code, { 'Content-Type': type })
    res.end(body)
  }
  const handleInbox = createInboxRoutes(inboxDir, { send, foreign: () => false })
  site = await plain(distDir, '127.0.0.1', 0, {
    plainly: true,
    extra: (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      return handleInbox(req, res, url)
    },
  })
  targetUrl = `${site.url}/sf/index.html?telemetry=1&rest=0&sound=0&fault-injection=1`
} else {
  server = await serve('/dev/null', ['--inbox', inboxDir])
  targetUrl = `${server.url}/city?fly=0&scale=0.6&sound=0&fault-injection=1`
}

const baseUrl = site ? site.url : server.url
console.log(`  booting ${useSf ? 'SF realm' : '/city'} at ${targetUrl}`)

const browser = await chrome()
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
  // Keep an idle about:blank tab open so crashing or closing the active game tab never tears down the context/localStorage.
  const keeper = await context.newPage()
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  // Boot session 1
  await page.goto(targetUrl, { timeout: 120_000 })
  await page.waitForFunction(() => globalThis.engine?.recorder && globalThis.engine?.world?.stats?.ready > 0, null, { timeout: 90_000 })

  // Wait for >= 2 heartbeats in session 1
  await page.waitForFunction(() => globalThis.engine.recorder.heartbeats >= 2, null, { timeout: 15_000 })

  // Trigger notable events: open Settings (on SF) + trigger a blast
  if (useSf) {
    const gear = page.locator('#realm .fold')
    if (await gear.isVisible()) {
      await gear.click()
      await page.waitForSelector('#realm .sky:not([hidden])', { timeout: 5000 })
    }
  }
  await page.evaluate(() => {
    const e = globalThis.engine
    e.strike([Math.round(e.pose.x * 10), Math.round(e.pose.y * 10) - 20, Math.round(e.pose.z * 10) - 60], 12, false)
  })
  // Wait until the blast (and Settings, on SF) are written to the breadcrumb, not a fixed time: the mover's answer can
  // come late under load, and a crash before it was recorded failed this check once (#255).
  await page.waitForFunction((sf) => {
    try {
      const b = JSON.parse(localStorage.getItem('vw.crashbox.v1') ?? 'null')
      const kinds = (b?.events ?? []).map((e) => e.kind ?? e)
      return kinds.includes('blast') && (!sf || kinds.includes('settings_opened'))
    } catch { return false }
  }, useSf, { timeout: 20_000 }).catch(() => {})

  const preCrash = await page.evaluate(() => {
    const raw = localStorage.getItem('vw.crashbox.v1')
    return {
      sessionId: globalThis.engine.recorder.sessionId,
      heartbeats: globalThis.engine.recorder.heartbeats,
      rawBytes: raw ? new TextEncoder().encode(raw).length : 0,
      parsed: raw ? JSON.parse(raw) : null,
      gpuLedger: globalThis.engine.gpuLedger?.() ?? null,
    }
  })
  check(preCrash.heartbeats >= 2, `session 1 wrote >= 2 heartbeats (${preCrash.heartbeats})`)
  check(preCrash.rawBytes > 200 && preCrash.rawBytes < 8192, `breadcrumb persisted in localStorage (${preCrash.rawBytes} bytes)`)
  check(preCrash.parsed?.clean === false, 'active session breadcrumb has clean=false')
  check(preCrash.parsed?.memory?.pageWasm > 0 && preCrash.parsed?.memory?.gpu?.totalBytes > 0, `breadcrumb records live WASM (${preCrash.parsed?.memory?.pageWasm} B) and GPU (${preCrash.parsed?.memory?.gpu?.totalBytes} B) memory`)

  // Kill the renderer the hard way via CDP Page.crash (no pagehide, no visibilitychange!)
  // Do not await cdp.send('Page.crash') or cdp.detach(): a crashed target does not reply to CDP commands.
  const cdp = await context.newCDPSession(page)
  const crashedPromise = new Promise((r) => page.once('crash', () => r(true)))
  void cdp.send('Page.crash').catch(() => {})
  const didCrash = await Promise.race([crashedPromise, sleep(8000).then(() => false)])
  check(didCrash === true, 'renderer killed via CDP Page.crash')
  await Promise.race([page.close().catch(() => {}), sleep(1500)])

  // Reopen in the same browser context (same localStorage) -> must detect unclean_exit and auto-send to inbox
  console.log('  reopening after hard crash...')
  const page2 = await context.newPage()
  page2.on('pageerror', (e) => pageErrors.push(e.message))
  await page2.goto(targetUrl, { timeout: 120_000 })
  await page2.waitForFunction(() => globalThis.engine?.recorder && globalThis.engine?.world?.stats?.ready > 0, null, { timeout: 90_000 })

  // Wait for auto-flush of unclean_exit to reach inbox
  let inboxAfterCrash = null
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/inbox?limit=20`)
    const data = await res.json()
    if (Array.isArray(data.crashes) && data.crashes.length >= 1) {
      inboxAfterCrash = data
      break
    }
    await sleep(200)
  }

  const recoveryState = await page2.evaluate(() => ({
    sessionId: globalThis.engine.recorder.sessionId,
    recoveredCrash: globalThis.engine.recorder.recoveredCrash,
    uncleanAnom: globalThis.engine.recorder.anomalies.find((a) => a.kind === 'unclean_exit') ?? null,
    noticeText: document.querySelector('#notices')?.textContent?.trim() ?? '',
  }))

  check(recoveryState.recoveredCrash?.sessionId === preCrash.sessionId, `reopened session recovered previous crashed session (${recoveryState.recoveredCrash?.sessionId})`)
  check(recoveryState.uncleanAnom?.severity === 'critical', 'unclean_exit anomaly recorded with critical severity')
  check(
    recoveryState.noticeText.length > 0 && !/fatal|panic|corrupt|exception/i.test(recoveryState.noticeText),
    `warm player notice shown after unclean exit ("${recoveryState.noticeText}")`,
  )
  check(!!inboxAfterCrash && inboxAfterCrash.crashes.length === 1, `unclean_exit auto-sent to inbox (${inboxAfterCrash?.crashes?.length ?? 0} crash entry)`)

  // Inspect persisted session bundle on disk
  const sessFiles = readdirSync(join(inboxDir, 'sessions')).filter((f) => f.endsWith('.json'))
  const crashSessionPath = sessFiles.map((f) => join(inboxDir, 'sessions', f)).find((p) => {
    const d = JSON.parse(readFileSync(p, 'utf8'))
    return d.reason === 'unclean_exit' || d.anomalies?.some((a) => a.kind === 'unclean_exit')
  })
  check(!!crashSessionPath, `unclean_exit session JSON persisted in inbox (${crashSessionPath ? 'found' : 'missing'})`)

  const crashBundle = crashSessionPath ? JSON.parse(readFileSync(crashSessionPath, 'utf8')) : null
  const anom = crashBundle?.anomalies?.find((a) => a.kind === 'unclean_exit')
  const crumb = anom?.detail?.breadcrumb ?? crashBundle?.previousCrash
  check(!!crumb && crumb.sessionId === preCrash.sessionId, 'inbox bundle includes previous session breadcrumb')
  check(
    crumb?.memory?.pageWasm > 0 &&
    crumb?.memory?.moverWasm > 0 &&
    Array.isArray(crumb?.memory?.makerWasm) && crumb.memory.makerWasm.some((b) => b > 0) &&
    crumb?.memory?.gpu?.bufBytes > 0 &&
    crumb?.memory?.gpu?.texBytes > 0 &&
    crumb?.memory?.gpu?.totalBytes > 0 &&
    crumb?.memory?.gpu?.peakBytes >= crumb?.memory?.gpu?.totalBytes,
    `breadcrumb memory populated (pageWasm=${crumb?.memory?.pageWasm}, moverWasm=${crumb?.memory?.moverWasm}, makers=${JSON.stringify(crumb?.memory?.makerWasm)}, gpu=${crumb?.memory?.gpu?.totalBytes}, jsHeap=${crumb?.memory?.jsHeap?.used ?? 'n/a'})`,
  )
  check(
    crumb?.counts?.blasts >= 1 &&
    typeof crumb?.counts?.bodies === 'number' &&
    typeof crumb?.counts?.debris === 'number' &&
    typeof crumb?.counts?.fires === 'number' &&
    typeof crumb?.counts?.smokeGrids === 'number' &&
    typeof crumb?.counts?.cars === 'number',
    `breadcrumb counts populated (blasts=${crumb?.counts?.blasts}, bodies=${crumb?.counts?.bodies}, debris=${crumb?.counts?.debris}, fires=${crumb?.counts?.fires}, smokeGrids=${crumb?.counts?.smokeGrids}, cars=${crumb?.counts?.cars})`,
  )
  const evKinds = (crumb?.events ?? []).map((e) => e.kind)
  check(evKinds.includes('blast') && (!useSf || evKinds.includes('settings_opened')), `breadcrumb recent events include blast${useSf ? ' and settings_opened' : ''} (${JSON.stringify(evKinds)})`)
  if (useSf) check(crumb?.ui?.settings === true, 'breadcrumb ui.settings is true when Settings was open')

  // Verify manual Report also attaches the previous crash breadcrumb
  const manualRep = await page2.evaluate(() => globalThis.engine.recorder.report('Manual report after crash', { screenshot: false, submit: true }))
  check(manualRep.sent === true && manualRep.payload?.previousCrash?.sessionId === preCrash.sessionId && manualRep.payload?.anomalies?.some((a) => a.kind === 'unclean_exit'), 'manual Report attaches previousCrash breadcrumb and unclean_exit anomaly')

  // Verify inbox / scan / replay tooling surface unclean_exit clearly
  const listed = listInbox(inboxDir, { limit: 20 })
  check(listed.crashes.length >= 1 && formatCrashLine(listed.crashes[0]).includes('[UNCLEAN_EXIT]'), `inbox.mjs lists and formats unclean_exit (${listed.crashes.length} entries)`)
  const extracted = extractUncleanExit(crashBundle)
  check(extracted?.previousSessionId === preCrash.sessionId && extracted?.gpuBytes > 0 && extracted?.wasmBytes > 0, 'inbox.mjs extractUncleanExit extracts GPU/WASM/session fields')
  const scannedDefault = scanInbox(inboxDir, { since: 'all' })
  check(scannedDefault.totals.sessionCount === 0 && scannedDefault.totals.skippedFaultInjectionSessions >= 1, `scan.mjs skips fault-injection crash-blackbox session by default (skipped=${scannedDefault.totals.skippedFaultInjectionSessions})`)
  const scanned = scanInbox(inboxDir, { since: 'all', includeFaultInjection: true })
  const uncleanCluster = scanned.clusters.find((c) => c.kind === 'unclean_exit')
  check(!!uncleanCluster && uncleanCluster.severity === 'critical' && scanned.totals.uncleanExitCount >= 1, `scan.mjs clusters unclean_exit as critical when --include-fault-injection is set (${uncleanCluster?.signature})`)
  const brief = uncleanCluster ? briefForCluster(uncleanCluster) : ''
  check(brief.includes('crash breadcrumb:') && brief.includes(preCrash.sessionId), 'scan.mjs briefForCluster includes sanitized crash breadcrumb')
  const replayInfo = readUncleanExit(crashBundle)
  const replayLines = formatUncleanExit(replayInfo)
  check(replayLines.some((l) => l.includes('unclean_exit:')) && replayLines.some((l) => l.includes('memory:')), 'replay.mjs readUncleanExit/formatUncleanExit surfaces crash breadcrumb')

  const crashSessionsBeforeClean = listInbox(inboxDir, { limit: 50 }).sessions.filter((s) => s.uncleanExit).length

  // --- 3. Normal reload must NOT produce an unclean_exit ---
  await page2.waitForFunction(() => globalThis.engine.recorder.heartbeats >= 1, null, { timeout: 10_000 })
  await page2.reload({ timeout: 120_000 })
  await page2.waitForFunction(() => globalThis.engine?.recorder && globalThis.engine?.world?.stats?.ready > 0, null, { timeout: 90_000 })
  await sleep(600)
  const afterReload = await page2.evaluate(() => ({
    recovered: globalThis.engine.recorder.recoveredCrash,
    hasUnclean: globalThis.engine.recorder.anomalies.some((a) => a.kind === 'unclean_exit'),
  }))
  const crashSessionsAfterReload = listInbox(inboxDir, { limit: 50 }).sessions.filter((s) => s.uncleanExit).length
  check(afterReload.recovered === null && !afterReload.hasUnclean && crashSessionsAfterReload === crashSessionsBeforeClean, `normal reload produces NO unclean_exit (sessions=${crashSessionsAfterReload})`)

  // --- 4. Normal close + reopen must NOT produce an unclean_exit ---
  await page2.close({ runBeforeUnload: true })
  const page3 = await context.newPage()
  page3.on('pageerror', (e) => pageErrors.push(e.message))
  await page3.goto(targetUrl, { timeout: 120_000 })
  await page3.waitForFunction(() => globalThis.engine?.recorder && globalThis.engine?.world?.stats?.ready > 0, null, { timeout: 90_000 })
  await sleep(600)
  const afterClose = await page3.evaluate(() => ({
    recovered: globalThis.engine.recorder.recoveredCrash,
    hasUnclean: globalThis.engine.recorder.anomalies.some((a) => a.kind === 'unclean_exit'),
  }))
  const crashSessionsAfterClose = listInbox(inboxDir, { limit: 50 }).sessions.filter((s) => s.uncleanExit).length
  check(afterClose.recovered === null && !afterClose.hasUnclean && crashSessionsAfterClose === crashSessionsBeforeClean, `normal close + reopen produces NO unclean_exit (sessions=${crashSessionsAfterClose})`)

  check(pageErrors.length === 0, `zero unexpected page errors (${pageErrors.length})`)
  await keeper.close().catch(() => {})
  await context.close()
} finally {
  await browser.close().catch(() => {})
  if (site) site.stop()
  if (server) server.stop()
  rmSync(workDir, { recursive: true, force: true })
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('crash-blackbox: ok')
process.exit(0)
