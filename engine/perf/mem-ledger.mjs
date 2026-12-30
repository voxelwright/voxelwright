#!/usr/bin/env node
// Unified Tagged Allocation Ledger CLI, Playwright harness & analyzer (#2862).
//
// Usage:
//   node engine/perf/mem-ledger.mjs run --profile phone|desktop [--route clay|tower|shops]
//                                       [--seconds 25] [--rockets 50] [--recovery 15|30] [--threshold 65536]
//                                       [--dist <dir>] [--url <url>] [--built] [--headed]
//                                       [--out <dir>] [--json]
//   node engine/perf/mem-ledger.mjs analyze <timeline.json> [--json]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { CHROME, here, launchChrome, loadPlaywright, serve, turn } from '../test/kit.mjs'
import { BUDGET, PHONE_CONTEXT, PHONE_SAFE_INSETS } from '../test/phone-memory.mjs'
import { overlay } from '../test/sf-overlay.mjs'
import { plain } from '../player/serve.mjs'
import { ROUTES, routeQuery } from '../test/play-route.mjs'
import { demolitionShots, prepareDemolition } from '../test/demolition-sites.mjs'
import {
  CAMPAIGN_TARGET_MIB,
  CATEGORIES,
  DEFAULT_THRESHOLD_BYTES,
  MB,
  computePeakDropAttribution,
  parseThresholdBytes,
  probeInitScript,
  summarizeTimeline,
} from './mem-ledger-probe.mjs'

export const PHONE_BUDGET_MIB = BUDGET.total
export const IOS_HARD_LIMIT_MIB = BUDGET.iphoneHardLimit
export {
  CAMPAIGN_TARGET_MIB,
  CATEGORIES,
  DEFAULT_THRESHOLD_BYTES,
  computePeakDropAttribution,
  parseThresholdBytes,
  probeInitScript,
  summarizeTimeline,
}

const DESKTOP_CONTEXT = Object.freeze({
  viewport: { width: 1280, height: 720 },
  deviceScaleFactor: 1,
})

const VALID_PROFILES = new Set(['phone', 'desktop'])
const VALID_ROUTES = new Set(['clay', 'tower', 'shops'])

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fmtMiB = (v) => (typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(1)} MiB` : '-')

/** Strips credentials, query string, and hash from a URL (`origin + pathname`) for logs/metadata. */
export function sanitizeUrlForMeta(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return ''
  try {
    const u = new URL(rawUrl)
    return `${u.origin}${u.pathname}`
  } catch {
    return rawUrl.replace(/[?#].*$/, '').replace(/\/\/[^/@]+@/, '//')
  }
}

const freePort = () => new Promise((done, fail) => {
  const s = createServer()
  s.once('error', fail)
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address()
    s.close(() => done(port))
  })
})

/**
 * Raw flattened WebSocket CDP client (matching `engine/test/phone-memory.mjs`) so `sessionId`
 * routes reliably to individual worker targets instead of being dropped by Playwright's CDPSession.
 */
async function connectCdp(port) {
  let version = null
  for (let i = 0; i < 100 && !version; i++) {
    version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json(), () => null) ?? (await sleep(100), null)
  }
  if (!version?.webSocketDebuggerUrl) {
    throw new Error(`Chrome did not expose CDP debugging port ${port}`)
  }
  const ws = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((ok, fail) => {
    ws.onopen = ok
    ws.onerror = () => fail(new Error('could not reach Chrome over CDP WebSocket'))
  })
  let seq = 0
  const waiting = new Map()
  const listeners = new Set()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data))
    if (msg.id) {
      const w = waiting.get(msg.id)
      waiting.delete(msg.id)
      if (w) {
        if (msg.error) w.fail(new Error(`${w.method}: ${msg.error.message}`))
        else w.ok(msg.result)
      }
    } else {
      for (const fn of listeners) fn(msg)
    }
  }
  ws.onclose = () => {
    for (const [id, w] of waiting) {
      waiting.delete(id)
      w.fail(new Error(`${w.method}: CDP WebSocket closed`))
    }
  }
  const send = (method, params = {}, sessionId, within = 10_000) => new Promise((ok, fail) => {
    const id = ++seq
    waiting.set(id, { ok, fail, method })
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    const timer = setTimeout(() => {
      if (waiting.delete(id)) fail(new Error(`${method}: timed out after ${within / 1000}s`))
    }, within)
    timer.unref?.()
  })
  return {
    send,
    on: (fn) => listeners.add(fn),
    off: (fn) => listeners.delete(fn),
    close: () => { try { ws.close() } catch {} },
  }
}

/**
 * Pure analyzer over a recorded 1 Hz timeline (either a non-empty array of samples or a saved
 * `{ meta, samples }` ledger timeline JSON object). Throws if timeline is missing/empty/invalid.
 */
export function analyzeTimeline(input, options = {}) {
  const isObj = input && !Array.isArray(input) && typeof input === 'object'
  const meta = isObj && input.meta && typeof input.meta === 'object' ? input.meta : {}

  const summary = summarizeTimeline(input, {
    campaignTargetMiB: options.campaignTargetMiB ?? CAMPAIGN_TARGET_MIB,
    phoneBudgetMiB: options.phoneBudgetMiB ?? PHONE_BUDGET_MIB,
    iosHardLimitMiB: options.iosHardLimitMiB ?? IOS_HARD_LIMIT_MIB,
    minLeakSlopeMiBPerMin: options.minLeakSlopeMiBPerMin ?? 0.5,
    topN: options.topN ?? 20,
  })

  return {
    schema: 'vw-mem-ledger/v1',
    meta,
    ...summary,
  }
}

function verdictBadge(v) {
  if (v.incomplete || v.pass === null) return 'INCOMPLETE'
  return v.pass ? 'PASS' : 'FAIL'
}

/** Formats an analysis object into a concise human-readable report. */
export function formatReport(analysis) {
  const lines = []
  const meta = analysis.meta ?? {}
  const headerParts = []
  if (meta.profile) headerParts.push(`profile=${meta.profile}`)
  if (meta.route) headerParts.push(`route=${meta.route}`)
  if (meta.code) headerParts.push(`code=${meta.code}`)
  if (meta.rocketsFired !== undefined && meta.rocketsFired > 0) headerParts.push(`rockets=${meta.rocketsFired}`)
  if (meta.recoverySeconds !== undefined) headerParts.push(`recovery=${meta.recoverySeconds}s`)
  if (meta.thresholdBytes !== undefined) headerParts.push(`threshold=${Math.round(meta.thresholdBytes / 1024)}KiB`)
  lines.push(`=== Unified Memory Ledger Report${headerParts.length ? ` (${headerParts.join(', ')})` : ''} ===`)
  lines.push(
    `Samples: ${analysis.sampleCount} (${analysis.durationS}s) | ` +
    `Peak: ${fmtMiB(analysis.peak.totalMiB)} @ ${analysis.peak.tS}s | ` +
    `In-Page HWM: ${fmtMiB(analysis.inPagePeakMiB)} | ` +
    `Following Trough: ${fmtMiB(analysis.trough.totalMiB)} @ ${analysis.trough.tS}s | ` +
    `Transient Drop: ${fmtMiB(analysis.dropMiB)}`
  )
  lines.push(
    `Canvas Peak: ${fmtMiB(analysis.canvasPeakMiB)} | ` +
    `Blob (separate from BUDGET.total): peak ${fmtMiB(analysis.blobSeparate?.peakMiB)}, end ${fmtMiB(analysis.blobSeparate?.endMiB)}`
  )
  if (meta.codeFallbackWarning) {
    lines.push(`WARNING: ${meta.codeFallbackWarning}`)
  }
  if (analysis.budget?.incompleteTotals) {
    lines.push('WARNING: Worker CDP coverage was incomplete on one or more samples; totals marked INCOMPLETE.')
  }

  const b = analysis.budget
  lines.push('')
  lines.push('Budget Verdict (wasm + js + gpuBytes + canvasBytes):')
  lines.push(
    `  [${verdictBadge(b.campaignTarget)}] Campaign target (${b.campaignTarget.limitMiB} MiB): ` +
    `peak ${fmtMiB(b.campaignTarget.peakMiB)} (${b.campaignTarget.headroomMiB >= 0 ? '+' : ''}${b.campaignTarget.headroomMiB.toFixed(1)} MiB headroom)`
  )
  lines.push(
    `  [${verdictBadge(b.phoneBudget)}] Phone-memory budget (${b.phoneBudget.limitMiB} MiB, phone-memory.mjs BUDGET.total): ` +
    `peak ${fmtMiB(b.phoneBudget.peakMiB)} (${b.phoneBudget.headroomMiB >= 0 ? '+' : ''}${b.phoneBudget.headroomMiB.toFixed(1)} MiB headroom)`
  )
  lines.push(
    `  [${verdictBadge(b.iosHardLimit)}] iOS WebContent jetsam ceiling (${b.iosHardLimit.limitMiB} MiB): ` +
    `peak ${fmtMiB(b.iosHardLimit.peakMiB)} (${b.iosHardLimit.headroomMiB >= 0 ? '+' : ''}${b.iosHardLimit.headroomMiB.toFixed(1)} MiB headroom)`
  )

  lines.push('')
  lines.push('Category Breakdown (MiB):')
  lines.push(`  ${'category'.padEnd(16)} ${'start'.padStart(8)} ${'peak'.padStart(8)} ${'trough'.padStart(8)} ${'end'.padStart(8)} ${'cumul'.padStart(10)}`)
  for (const cat of CATEGORIES) {
    const c = analysis.categories?.[cat]
    if (!c) continue
    lines.push(
      `  ${cat.padEnd(16)} ${c.startMiB.toFixed(1).padStart(8)} ${c.peakMiB.toFixed(1).padStart(8)} ` +
      `${c.troughMiB.toFixed(1).padStart(8)} ${c.endMiB.toFixed(1).padStart(8)} ${c.cumulativeMiB.toFixed(1).padStart(10)}`
    )
  }

  lines.push('')
  lines.push('Peak-vs-Trough Transient Drop Attribution (Top 10 + unattributed):')
  if (!analysis.transientAttribution?.length) {
    lines.push('  (no transient drop detected after peak)')
  } else {
    lines.push(`  ${'tag'.padEnd(36)} ${'cat'.padEnd(12)} ${'peak'.padStart(8)} ${'trough'.padStart(8)} ${'drop'.padStart(8)} ${'hold(s)'.padStart(8)} ${'cumul'.padStart(9)}`)
    for (const row of analysis.transientAttribution.slice(0, 11)) {
      lines.push(
        `  ${row.tag.slice(0, 36).padEnd(36)} ${row.category.slice(0, 12).padEnd(12)} ` +
        `${row.peakMiB.toFixed(1).padStart(8)} ${row.troughMiB.toFixed(1).padStart(8)} ` +
        `${row.transientMiB.toFixed(1).padStart(8)} ${row.retentionDurationS.toFixed(1).padStart(8)} ` +
        `${row.cumulativeAllocMiB.toFixed(1).padStart(9)}`
      )
    }
  }

  lines.push('')
  const lfw = analysis.leakFitWindow
  lines.push(`Steady-State Leak Candidates (phase=${lfw?.phase ?? 'none'}, samples=${lfw?.sampleCount ?? 0}, warmupDropped=${lfw?.warmupDropped ?? 0}):`)
  if (!analysis.steadyStateLeaks?.length) {
    lines.push('  (none above slope threshold)')
  } else {
    lines.push(`  ${'tag'.padEnd(36)} ${'cat'.padEnd(11)} ${'start'.padStart(8)} ${'end'.padStart(8)} ${'slope/m'.padStart(9)} ${'R2'.padStart(6)} ${'kind'.padStart(9)}`)
    for (const row of analysis.steadyStateLeaks.slice(0, 10)) {
      lines.push(
        `  ${row.tag.slice(0, 36).padEnd(36)} ${row.category.slice(0, 11).padEnd(11)} ` +
        `${row.startMiB.toFixed(1).padStart(8)} ${row.endMiB.toFixed(1).padStart(8)} ` +
        `${('+' + row.slopeMiBPerMin.toFixed(1)).padStart(9)} ${row.r2.toFixed(2).padStart(6)} ` +
        `${String(row.growthKind || (row.monotonic ? 'monotonic' : 'noisy')).padStart(9)}`
      )
    }
  }

  if (analysis.stepGrowthTags?.length) {
    lines.push('')
    lines.push('One-Off Step Growth (separated from steady-state leaks):')
    lines.push(`  ${'tag'.padEnd(36)} ${'cat'.padEnd(11)} ${'start'.padStart(8)} ${'end'.padStart(8)} ${'delta'.padStart(9)} ${'steps'.padStart(6)}`)
    for (const row of analysis.stepGrowthTags.slice(0, 5)) {
      lines.push(
        `  ${row.tag.slice(0, 36).padEnd(36)} ${row.category.slice(0, 11).padEnd(11)} ` +
        `${row.startMiB.toFixed(1).padStart(8)} ${row.endMiB.toFixed(1).padStart(8)} ` +
        `${('+' + row.deltaMiB.toFixed(1)).padStart(9)} ${String(row.positiveSteps).padStart(6)}`
      )
    }
  }

  lines.push('')
  lines.push('Top-10 Owner Tags (by Peak MiB):')
  if (!analysis.topTagsByPeak?.length) {
    lines.push('  (no tagged allocations >= threshold)')
  } else {
    lines.push(`  ${'tag'.padEnd(38)} ${'cat'.padEnd(11)} ${'peak'.padStart(8)} ${'live'.padStart(8)} ${'cumul'.padStart(10)} ${'cnt'.padStart(6)}`)
    for (const row of analysis.topTagsByPeak.slice(0, 10)) {
      lines.push(
        `  ${row.tag.slice(0, 38).padEnd(38)} ${row.category.slice(0, 11).padEnd(11)} ` +
        `${row.peakMiB.toFixed(1).padStart(8)} ${row.liveMiB.toFixed(1).padStart(8)} ` +
        `${row.cumulativeMiB.toFixed(1).padStart(10)} ${String(row.activeCount).padStart(6)}`
      )
    }
  }

  return lines.join('\n')
}

/**
 * Combines in-page ledger and raw CDP page/worker counters to match `phone-memory.mjs` `BUDGET.total`:
 * `wasm + js + gpuBytes + canvasBytes` (with Blobs kept separate).
 * Avoids double-counting main-thread backing buffers while always adding worker backing bytes.
 */
export function combineSampleBytes(ledger, cdp) {
  const cats = ledger?.categories ?? {}
  const ledgerWasm = Number(cats.wasm?.liveBytes) || 0
  const ledgerJsBacking = Number(cats.jsBacking?.liveBytes) || 0
  const ledgerGpu = (Number(cats.gpuBuffer?.liveBytes) || 0) + (Number(cats.gpuTexture?.liveBytes) || 0)
  const canvasBytes = Number(ledger?.canvasBytes) || 0
  const blobBytes = Number(ledger?.blobLiveBytes ?? cats.blob?.liveBytes) || 0
  const ledgerTotalBytes = Number(ledger?.totalLiveBytes) || (ledgerWasm + ledgerJsBacking + ledgerGpu + canvasBytes)

  if (!cdp) {
    return { totalBytes: ledgerTotalBytes, ledgerTotalBytes, blobBytes, canvasBytes }
  }
  const cdpJsUsed = (Number(cdp.jsUsedBytes) || 0) + (Number(cdp.workerJsUsedBytes) || 0)
  const cdpPageBacking = Number(cdp.jsBackingBytes) || 0
  const cdpWorkerBacking = Number(cdp.workerJsBackingBytes) || 0
  const cdpWorkerWasm = Number(cdp.workerWasmBytes) || 0

  // Main-thread backing: max(pageLedger, pageCdp) avoids double-counting V8 backingStorageSize;
  // worker backing is strictly disjoint from main-thread ledger and always added.
  const effectiveJsBacking = Math.max(ledgerJsBacking, cdpPageBacking) + cdpWorkerBacking
  const effectiveWasm = ledgerWasm + cdpWorkerWasm
  const totalBytes = effectiveWasm + cdpJsUsed + effectiveJsBacking + ledgerGpu + canvasBytes
  return { totalBytes, ledgerTotalBytes, blobBytes, canvasBytes }
}

/**
 * Resolves capture defaults and validates options. Demolition routes (`tower`, `shops`) default to
 * the full 50-rocket volley and 30 s recovery window matching the phone acceptance workload.
 */
export function resolveCaptureOptions(options = {}) {
  const profile = options.profile ?? 'desktop'
  if (!VALID_PROFILES.has(profile)) {
    throw new Error(`invalid profile "${profile}": expected "phone" or "desktop"`)
  }
  const route = options.route ?? null
  if (route && !VALID_ROUTES.has(route)) {
    throw new Error(`invalid route "${route}": expected one of clay, tower, shops`)
  }
  const isDemolition = route === 'tower' || route === 'shops'
  const seconds = Number(options.seconds ?? 25)
  if (!Number.isFinite(seconds) || seconds < 1) {
    throw new RangeError(`invalid seconds ${String(options.seconds)}: expected a finite number >= 1`)
  }
  const recovery = Number(options.recovery ?? (isDemolition ? 30 : 15))
  if (!Number.isFinite(recovery) || recovery < 0) {
    throw new RangeError(`invalid recovery ${String(options.recovery)}: expected a finite number >= 0`)
  }
  const rockets = Number(options.rockets ?? (isDemolition ? 50 : 0))
  if (!Number.isInteger(rockets) || rockets < 0) {
    throw new RangeError(`invalid rockets ${String(options.rockets)}: expected a non-negative integer`)
  }
  const thresholdBytes = parseThresholdBytes(options.thresholdBytes, DEFAULT_THRESHOLD_BYTES)
  return { profile, route, seconds, recovery, rockets, thresholdBytes }
}

/**
 * Runs a live Playwright capture with the injected tagged allocation ledger probe and a raw
 * flattened WebSocket CDP client (capturing both main-thread and Web Worker JS/Wasm memory),
 * sampling at 1 Hz from before `goto` (`boot`) through `active`, `recovery`, and `settled`.
 */
export async function runLedgerCapture(options = {}) {
  const { profile, route, seconds, recovery, rockets, thresholdBytes } = resolveCaptureOptions(options)
  const sampleIntervalMs = Math.max(200, Number(options.sampleIntervalMs ?? 1000))
  const distDir = options.dist ? resolve(here, options.dist) : resolve(here, 'dist-sf')
  const outDir = options.out ? resolve(options.out) : null
  if (outDir) mkdirSync(outDir, { recursive: true })

  // Ensure Playwright is importable before allocating any server or GPU turn.
  await loadPlaywright()

  let site = null
  let releaseTurn = null
  let browser = null
  let context = null
  let pageCdp = null
  let chromeCdp = null
  let samplerRunning = false
  let samplerPromise = null

  const errors = []
  const consoleErrors = []
  const cdpErrors = []
  const samples = []

  try {
    let targetUrl = ''
    let codeMode = 'source'
    let codeFallbackWarning = null

    if (options.url) {
      site = { url: options.url, stop: () => {} }
      targetUrl = options.url
      codeMode = 'remote'
    } else if (existsSync(join(distDir, 'sf', 'index.html'))) {
      const codeDir = resolve(options.code ?? here)
      const hasCoreWasm = existsSync(join(codeDir, 'page', 'core.wasm'))
      if (!options.built && hasCoreWasm) {
        site = await overlay(distDir, codeDir)
        codeMode = 'source'
      } else {
        site = await plain(distDir, '127.0.0.1', 0)
        codeMode = 'built'
        if (!options.built && !hasCoreWasm) {
          codeFallbackWarning = 'falling back to minified dist-sf (missing engine/page/core.wasm); build core.wasm for source-mapped owner tags'
          if (!options.quiet) console.warn(`warn: ${codeFallbackWarning}`)
        }
      }
      let qs = ''
      if (route === 'clay') {
        qs = `?${routeQuery(ROUTES.clay, { hour: 15, rain: 0, query: profile === 'desktop' ? 'tier=desktop' : '' })}`
      } else if (route === 'tower' || route === 'shops') {
        const shots = demolitionShots(route)
        const [ex, ey, ez] = shots[0].eye
        const params = new URLSearchParams({
          at: `${(ex / 10).toFixed(1)},${(ey / 10).toFixed(1)},${(ez / 10).toFixed(1)}`,
          first: '0',
          arrival: '0',
        })
        if (profile === 'desktop') params.set('tier', 'desktop')
        qs = `?${params.toString()}`
      } else if (profile === 'desktop') {
        qs = '?tier=desktop'
      }
      targetUrl = `${site.url}/sf/index.html${qs}`
    } else {
      site = await serve('/dev/null')
      codeMode = 'source'
      targetUrl = `${site.url}/city?fly=0${profile === 'desktop' ? '&tier=desktop' : ''}`
    }

    const safeTargetUrl = sanitizeUrlForMeta(targetUrl)

    releaseTurn = await turn({ maxMs: options.maxTurnMs ?? 600_000 })
    const cdpPort = await freePort()
    browser = await launchChrome({
      ...CHROME,
      ...(options.headed ? { headless: false } : {}),
      args: [...CHROME.args, `--remote-debugging-port=${cdpPort}`],
    })

    const ctxOpts = profile === 'phone' ? PHONE_CONTEXT : DESKTOP_CONTEXT
    context = await browser.newContext(ctxOpts)
    await context.addInitScript(probeInitScript({ thresholdBytes, emulatePhone: profile === 'phone' }))

    const page = await context.newPage()
    page.on('pageerror', (err) => {
      errors.push(err?.message || String(err))
    })
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('crash', () => {
      errors.push('the page crashed')
    })

    if (profile === 'phone') {
      pageCdp = await context.newCDPSession(page)
      await pageCdp.send('Emulation.setSafeAreaInsetsOverride', { insets: PHONE_SAFE_INSETS }).catch((err) => {
        cdpErrors.push(`Emulation.setSafeAreaInsetsOverride: ${err.message}`)
      })
    }

    // Connect raw flattened WebSocket CDP client (identical pattern to phone-memory.mjs)
    // so every worker target's Runtime.getHeapUsage + WebAssembly.Memory is queried accurately.
    chromeCdp = await connectCdp(cdpPort)
    const { targetInfos } = await chromeCdp.send('Target.getTargets')
    const pageTarget = targetInfos.filter((t) => t.type === 'page').at(-1)
    if (!pageTarget) throw new Error('CDP could not find the Playwright page target')
    const { sessionId: pageSession } = await chromeCdp.send('Target.attachToTarget', {
      targetId: pageTarget.targetId,
      flatten: true,
    })

    const workerSessions = new Map()
    chromeCdp.on((msg) => {
      if (msg.method === 'Target.attachedToTarget' && msg.params?.targetInfo?.type === 'worker' && msg.params.sessionId) {
        workerSessions.set(msg.params.sessionId, {
          url: sanitizeUrlForMeta(msg.params.targetInfo.url || '').split('/').pop() || 'worker',
          queriedAt: 0,
          foundMemories: 0,
        })
      }
      if (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId) {
        workerSessions.delete(msg.params.sessionId)
      }
    })
    await chromeCdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }, pageSession)
    await chromeCdp.send('Runtime.enable', {}, pageSession)

    const lookWorkerWasm = async (sid, w) => {
      const cooldown = w.foundMemories > 0 ? 15_000 : 1_000
      if (Date.now() - w.queriedAt < cooldown) return
      w.queriedAt = Date.now()
      const proto = await chromeCdp.send('Runtime.evaluate', { expression: 'WebAssembly.Memory.prototype' }, sid)
      if (!proto?.result?.objectId) return
      const all = await chromeCdp.send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId }, sid)
      if (!all?.objects?.objectId) return
      const countRes = await chromeCdp.send('Runtime.callFunctionOn', {
        objectId: all.objects.objectId,
        functionDeclaration: 'function () { globalThis.__vwWorkerMemories = [...this]; return globalThis.__vwWorkerMemories.length; }',
        returnByValue: true,
      }, sid)
      w.foundMemories = Number(countRes?.result?.value) || 0
      await chromeCdp.send('Runtime.releaseObject', { objectId: all.objects.objectId }, sid).catch(() => {})
    }

    const sampleCdp = async () => {
      let heap = null
      try {
        heap = await chromeCdp.send('Runtime.getHeapUsage', {}, pageSession)
      } catch (err) {
        cdpErrors.push(`page Runtime.getHeapUsage: ${err.message}`)
      }
      let workerJsUsedBytes = 0
      let workerJsBackingBytes = 0
      let workerWasmBytes = 0
      let workerCount = 0
      const perWorker = []

      for (const [sid, w] of [...workerSessions]) {
        try {
          await lookWorkerWasm(sid, w)
          const h = await chromeCdp.send('Runtime.getHeapUsage', {}, sid)
          const m = await chromeCdp.send('Runtime.evaluate', {
            expression: '(globalThis.__vwWorkerMemories ?? []).reduce((a, m) => a + (m?.buffer?.byteLength || 0), 0)',
            returnByValue: true,
          }, sid)
          const jsUsed = Number(h?.usedSize) || 0
          const jsBacking = Number(h?.backingStorageSize) || 0
          const wasmB = Number(m?.result?.value) || 0
          workerJsUsedBytes += jsUsed
          workerJsBackingBytes += jsBacking
          workerWasmBytes += wasmB
          workerCount++
          perWorker.push({ url: w.url, jsUsedBytes: jsUsed, jsBackingBytes: jsBacking, wasmBytes: wasmB })
        } catch (err) {
          // Only silently drop if the worker target detached concurrently; record all other CDP failures.
          if (workerSessions.has(sid) && !/Session with given id not found|Target closed/i.test(err.message)) {
            cdpErrors.push(`worker(${w.url}) CDP sample: ${err.message}`)
          }
        }
      }

      const pageWorkerCount = page.workers().length
      const incomplete = pageWorkerCount > workerCount
      return {
        jsUsedBytes: Number(heap?.usedSize) || 0,
        jsTotalBytes: Number(heap?.totalSize) || 0,
        jsBackingBytes: Number(heap?.backingStorageSize) || 0,
        workerCount,
        pageWorkerCount,
        incomplete,
        workerJsUsedBytes,
        workerJsBackingBytes,
        workerWasmBytes,
        perWorker,
      }
    }

    const sampleUaMemory = async () => {
      return page.evaluate(async () => {
        if (typeof performance?.measureUserAgentSpecificMemory !== 'function') return null
        if (!globalThis.crossOriginIsolated) return null
        try {
          const res = await Promise.race([
            performance.measureUserAgentSpecificMemory(),
            new Promise((r) => setTimeout(() => r(null), 1500)),
          ])
          if (!res || typeof res.bytes !== 'number') return null
          return { bytes: res.bytes, breakdownCount: Array.isArray(res.breakdown) ? res.breakdown.length : 0 }
        } catch {
          return null
        }
      }).catch(() => null)
    }

    const t0 = Date.now()
    let currentPhase = 'boot'
    let incompleteTotals = false

    const takeSample = async (phase = currentPhase, withUa = false) => {
      const tS = Math.round(((Date.now() - t0) / 1000) * 100) / 100
      const ledger = await page.evaluate(() => globalThis.__vwMemLedger?.snapshot?.() ?? null).catch(() => null)
      if (!ledger) return null
      const cdp = await sampleCdp()
      if (cdp.incomplete) incompleteTotals = true
      const uaMemory = withUa ? await sampleUaMemory() : null
      const { totalBytes, ledgerTotalBytes, blobBytes, canvasBytes } = combineSampleBytes(ledger, cdp)
      const s = {
        tS,
        phase,
        totalBytes,
        ledgerTotalBytes,
        blobBytes,
        canvasBytes,
        ...(cdp.incomplete ? { incomplete: true } : {}),
        cdp,
        ...(uaMemory ? { uaMemory } : {}),
        ledger,
      }
      samples.push(s)
      return s
    }

    // Start 1 Hz sampling BEFORE `goto` so boot ramp spikes are captured (`phase: 'boot'`).
    const startBootSampler = () => {
      if (samplerRunning) return
      samplerRunning = true
      samplerPromise = (async () => {
        while (samplerRunning) {
          const began = Date.now()
          await takeSample(currentPhase, false).catch(() => {})
          await sleep(Math.max(100, sampleIntervalMs - (Date.now() - began)))
        }
      })()
    }
    const stopBootSampler = async () => {
      samplerRunning = false
      if (samplerPromise) {
        await samplerPromise
        samplerPromise = null
      }
    }

    startBootSampler()
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 120_000 })

    // Wait for engine (unless custom non-engine page URL opted out via `waitForEngine: false`).
    const waitForEngine = options.waitForEngine ?? !options.url
    if (waitForEngine) {
      const booted = await page.waitForFunction(() => {
        if (document.documentElement?.dataset?.failed === '1') return true
        const e = globalThis.engine
        if (!e) return false
        if (e.world?.stats?.ready > 0) return true
        if (e.seen?.whole > 0 && e.explore) return true
        return false
      }, null, { timeout: 180_000 }).then(() => true, () => false)

      if (!booted) {
        throw new Error(`engine did not boot within 180s at ${safeTargetUrl}`)
      }
      if (await page.evaluate(() => document.documentElement?.dataset?.failed === '1')) {
        const msg = await page.evaluate(() => document.body?.innerText?.trim().replace(/\s+/g, ' ').slice(0, 300) ?? '')
        throw new Error(`engine failed during boot at ${safeTargetUrl}: ${msg}`)
      }

      // Route setup fails loudly so a broken scenario never masquerades as a valid run.
      if (route === 'tower' || route === 'shops') {
        const shots = demolitionShots(route)
        await prepareDemolition(page, shots)
      } else if (!route) {
        await page.evaluate(() => {
          const e = globalThis.engine
          if (e?.explore?.go && e.explore.state !== 'in') void e.explore.go()
        })
        const entered = await page.waitForFunction(() => {
          const e = globalThis.engine
          return !e?.explore || e.explore.state === 'in' || e.world?.stats?.ready > 0
        }, null, { timeout: 60_000 }).then(() => true, () => false)
        if (!entered) throw new Error('engine did not enter city within 60s')
      } else if (route === 'clay') {
        await page.evaluate(() => {
          globalThis.engine?.realmControls?.fold?.(true)
        })
      }
    }

    await stopBootSampler()

    // Active window.
    currentPhase = 'active'
    const activeStart = Date.now()
    const activeEnd = activeStart + seconds * 1000
    let routeStep = 0
    let rocketsFired = 0
    const shots = (waitForEngine && (route === 'tower' || route === 'shops')) ? demolitionShots(route) : null
    const targetRockets = shots ? rockets : 0
    const shotIntervalMs = targetRockets > 0
      ? Math.min(350, Math.max(100, Math.floor((seconds * 1000) / targetRockets)))
      : 350
    const activeHardEnd = activeStart + Math.max(seconds * 1000, targetRockets * 1000) + 15_000

    if (waitForEngine && route === 'clay') {
      await page.evaluate(() => {
        const hold = globalThis.engine?.input?.hold
        if (typeof hold !== 'function') throw new Error('clay route requires engine.input.hold')
        hold('KeyW', true)
      })
    }

    await takeSample('active', true)
    let nextShotAt = Date.now()
    let nextSampleAt = Date.now() + sampleIntervalMs
    while ((Date.now() < activeEnd || rocketsFired < targetRockets) && Date.now() < activeHardEnd) {
      const now = Date.now()
      if (shots && rocketsFired < targetRockets && now >= nextShotAt) {
        const shot = shots[rocketsFired % shots.length]
        await page.evaluate((s) => {
          const e = globalThis.engine
          if (!e?.combat || !e?.pose) throw new Error('demolition route requires engine.combat and engine.pose')
          e.combat.select?.('rocket')
          const [ex, ey, ez] = s.eye
          const [tx, ty, tz] = s.target
          e.pose.x = ex / 10
          e.pose.y = ey / 10
          e.pose.z = ez / 10
          const dx = tx - ex, dz = tz - ez
          e.pose.yaw = Math.atan2(dx, -dz)
          e.pose.pitch = Math.atan2(ty - ey, Math.hypot(dx, dz))
          const v = e.view?.()
          if (v) e.combat.fireRocket?.(v.eye, v.forward)
        }, shot)
        rocketsFired++
        nextShotAt = Date.now() + shotIntervalMs
      }

      if (Date.now() >= nextSampleAt) {
        if (waitForEngine && !route) {
          await page.evaluate((step) => {
            const e = globalThis.engine
            if (e?.pose) e.pose.yaw = (e.pose.yaw ?? 0) + (step % 2 === 0 ? 0.08 : -0.05)
          }, routeStep)
        }
        routeStep++
        await takeSample('active', false)
        nextSampleAt = Date.now() + sampleIntervalMs
      }

      const nextDue = shots && rocketsFired < targetRockets
        ? Math.min(nextShotAt, nextSampleAt)
        : nextSampleAt
      const waitMs = Math.max(25, Math.min(250, nextDue - Date.now()))
      await sleep(waitMs)
    }

    if (waitForEngine && route === 'clay') {
      await page.evaluate(() => globalThis.engine?.input?.hold?.('KeyW', false))
    }

    // Recovery window: let transient buffers drain and GC settle.
    currentPhase = 'recovery'
    const recoveryEnd = Date.now() + recovery * 1000
    while (Date.now() < recoveryEnd) {
      const tickStart = Date.now()
      const waitMs = Math.max(50, sampleIntervalMs - (Date.now() - tickStart))
      await sleep(waitMs)
      await takeSample('recovery', false)
    }
    if (recovery > 0) {
      await takeSample('settled', true)
    }

    const meta = {
      profile,
      route: route ?? 'default',
      code: codeMode,
      ...(codeFallbackWarning ? { codeFallbackWarning } : {}),
      seconds,
      recovery,
      recoverySeconds: recovery,
      rockets: targetRockets,
      rocketsFired,
      thresholdBytes,
      targetUrl: safeTargetUrl,
      capturedAt: new Date().toISOString(),
      errorsCount: errors.length,
      consoleErrorsCount: consoleErrors.length,
      cdpErrorsCount: cdpErrors.length,
      ...(cdpErrors.length ? { cdpErrors: cdpErrors.slice(0, 20) } : {}),
      incompleteTotals,
    }
    const timeline = { schema: 'vw-mem-ledger-timeline/v1', meta, samples }
    const analysis = analyzeTimeline(timeline, {
      campaignTargetMiB: options.campaignTargetMiB ?? CAMPAIGN_TARGET_MIB,
      phoneBudgetMiB: options.phoneBudgetMiB ?? PHONE_BUDGET_MIB,
      iosHardLimitMiB: options.iosHardLimitMiB ?? IOS_HARD_LIMIT_MIB,
    })

    if (outDir) {
      writeFileSync(join(outDir, 'timeline.json'), JSON.stringify(timeline, null, 2))
      writeFileSync(join(outDir, 'report.json'), JSON.stringify(analysis, null, 2))
      writeFileSync(join(outDir, 'report.txt'), formatReport(analysis) + '\n')
    }

    return { timeline, analysis, errors, consoleErrors, cdpErrors }
  } finally {
    samplerRunning = false
    if (samplerPromise) await samplerPromise.catch(() => {})
    await pageCdp?.detach().catch(() => {})
    chromeCdp?.close()
    await context?.close().catch(() => {})
    await browser?.close().catch(() => {})
    site?.stop?.()
    releaseTurn?.()
  }
}

// ── CLI ─────────────────────────────────────────────────────────────────────────────────────────────────────

function printUsage(stream = console.log) {
  stream([
    'Usage:',
    '  node engine/perf/mem-ledger.mjs run --profile phone|desktop [--route clay|tower|shops]',
    '                                      [--seconds 25] [--rockets 50] [--recovery 15|30] [--threshold 65536]',
    '                                      [--dist <dir>] [--url <url>] [--built] [--headed]',
    '                                      [--out <dir>] [--json]',
    '  node engine/perf/mem-ledger.mjs analyze <timeline.json> [--json]',
    '  (tower/shops default to --rockets 50 --recovery 30; other routes default to --recovery 15)',
  ].join('\n'))
}

async function main() {
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  if (!cmd || cmd === '--help' || cmd === '-h') {
    printUsage(console.log)
    process.exit(cmd ? 0 : 2)
  }

  if (cmd === 'analyze') {
    let parsedArgs
    try {
      parsedArgs = parseArgs({
        args: argv.slice(1),
        strict: true,
        allowPositionals: true,
        options: {
          json: { type: 'boolean', default: false },
          help: { type: 'boolean', short: 'h', default: false },
        },
      })
    } catch (err) {
      console.error(`invalid analyze arguments: ${err.message}`)
      printUsage(console.error)
      process.exit(2)
    }
    if (parsedArgs.values.help) {
      printUsage(console.log)
      process.exit(0)
    }
    const file = parsedArgs.positionals[0]
    if (!file || parsedArgs.positionals.length > 1) {
      console.error('analyze requires exactly one <timeline.json> path. Example: node engine/perf/mem-ledger.mjs analyze timeline.json --json')
      process.exit(2)
    }
    const abs = resolve(file)
    if (!existsSync(abs)) {
      console.error(`timeline file not found: ${abs}`)
      process.exit(2)
    }
    let parsed
    try {
      parsed = JSON.parse(readFileSync(abs, 'utf8'))
    } catch (err) {
      console.error(`failed to parse JSON from ${abs}: ${err.message}`)
      process.exit(2)
    }
    let analysis
    try {
      analysis = analyzeTimeline(parsed)
    } catch (err) {
      console.error(`cannot analyze ${abs}: ${err.message}`)
      process.exit(2)
    }
    if (parsedArgs.values.json) console.log(JSON.stringify(analysis, null, 2))
    else console.log(formatReport(analysis))
    return
  }

  if (cmd === 'run') {
    let parsedArgs
    try {
      parsedArgs = parseArgs({
        args: argv.slice(1),
        strict: true,
        allowPositionals: false,
        options: {
          profile: { type: 'string', default: 'desktop' },
          route: { type: 'string' },
          seconds: { type: 'string', default: '25' },
          recovery: { type: 'string' },
          rockets: { type: 'string' },
          threshold: { type: 'string', default: String(DEFAULT_THRESHOLD_BYTES) },
          dist: { type: 'string' },
          url: { type: 'string' },
          out: { type: 'string' },
          built: { type: 'boolean', default: false },
          headed: { type: 'boolean', default: false },
          json: { type: 'boolean', default: false },
          help: { type: 'boolean', short: 'h', default: false },
        },
      })
    } catch (err) {
      console.error(`invalid run arguments: ${err.message}`)
      printUsage(console.error)
      process.exit(2)
    }
    const v = parsedArgs.values
    if (v.help) {
      printUsage(console.log)
      process.exit(0)
    }
    let resolved
    try {
      resolved = resolveCaptureOptions({
        profile: v.profile,
        route: v.route ?? null,
        seconds: Number(v.seconds),
        ...(v.recovery !== undefined ? { recovery: Number(v.recovery) } : {}),
        ...(v.rockets !== undefined ? { rockets: Number(v.rockets) } : {}),
        thresholdBytes: v.threshold,
      })
    } catch (err) {
      console.error(err.message)
      process.exit(2)
    }

    const result = await runLedgerCapture({
      profile: resolved.profile,
      route: resolved.route,
      seconds: resolved.seconds,
      recovery: resolved.recovery,
      rockets: resolved.rockets,
      thresholdBytes: resolved.thresholdBytes,
      dist: v.dist,
      url: v.url,
      built: v.built,
      headed: v.headed,
      out: v.out,
      quiet: v.json,
    })

    if (v.json) {
      console.log(JSON.stringify({ analysis: result.analysis, errors: result.errors, consoleErrors: result.consoleErrors, cdpErrors: result.cdpErrors }, null, 2))
    } else {
      console.log(formatReport(result.analysis))
      if (result.errors.length) {
        console.error(`\nPage errors (${result.errors.length}):\n  ${result.errors.join('\n  ')}`)
      }
    }
    if (result.errors.length) process.exit(1)
    return
  }

  console.error(`unknown subcommand "${cmd}": expected "run" or "analyze".`)
  printUsage(console.error)
  process.exit(2)
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(`mem-ledger failed: ${err?.stack || err}`)
    process.exit(1)
  })
}
