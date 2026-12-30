#!/usr/bin/env node
// Unified Tagged Allocation Ledger CLI, Playwright harness & analyzer (#2862).
//
// Usage:
//   node engine/perf/mem-ledger.mjs run --profile phone|desktop [--route clay|tower|shops]
//                                       [--seconds 25] [--recovery 15] [--threshold 65536]
//                                       [--dist <dir>] [--url <url>] [--built] [--headed]
//                                       [--out <dir>] [--json]
//   node engine/perf/mem-ledger.mjs analyze <timeline.json> [--json]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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
  probeInitScript,
  summarizeTimeline,
} from './mem-ledger-probe.mjs'

export const PHONE_BUDGET_MIB = BUDGET.total
export const IOS_HARD_LIMIT_MIB = BUDGET.iphoneHardLimit
export { CAMPAIGN_TARGET_MIB, CATEGORIES, DEFAULT_THRESHOLD_BYTES, computePeakDropAttribution, probeInitScript, summarizeTimeline }

const DESKTOP_CONTEXT = Object.freeze({
  viewport: { width: 1280, height: 720 },
  deviceScaleFactor: 1,
})

const VALID_PROFILES = new Set(['phone', 'desktop'])
const VALID_ROUTES = new Set(['clay', 'tower', 'shops'])

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fmtMiB = (v) => (typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(1)} MiB` : '-')

/**
 * Pure analyzer over a recorded 1 Hz timeline (either a raw array of samples or a saved
 * `{ meta, samples }` ledger timeline JSON object).
 */
export function analyzeTimeline(input, options = {}) {
  const isObj = input && !Array.isArray(input) && typeof input === 'object'
  const samples = Array.isArray(input) ? input : (Array.isArray(input?.samples) ? input.samples : [])
  const meta = isObj && input.meta && typeof input.meta === 'object' ? input.meta : {}

  const summary = summarizeTimeline(samples, {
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

/** Formats an analysis object into a concise human-readable report. */
export function formatReport(analysis) {
  const lines = []
  const meta = analysis.meta ?? {}
  const headerParts = []
  if (meta.profile) headerParts.push(`profile=${meta.profile}`)
  if (meta.route) headerParts.push(`route=${meta.route}`)
  if (meta.thresholdBytes) headerParts.push(`threshold=${Math.round(meta.thresholdBytes / 1024)}KiB`)
  lines.push(`=== Unified Memory Ledger Report${headerParts.length ? ` (${headerParts.join(', ')})` : ''} ===`)
  lines.push(
    `Samples: ${analysis.sampleCount} (${analysis.durationS}s) | ` +
    `Peak: ${fmtMiB(analysis.peak.totalMiB)} @ ${analysis.peak.tS}s | ` +
    `Following Trough: ${fmtMiB(analysis.trough.totalMiB)} @ ${analysis.trough.tS}s | ` +
    `Transient Drop: ${fmtMiB(analysis.dropMiB)}`
  )

  const b = analysis.budget
  lines.push('')
  lines.push('Budget Verdict:')
  lines.push(
    `  [${b.campaignTarget.pass ? 'PASS' : 'FAIL'}] Campaign target (${b.campaignTarget.limitMiB} MiB): ` +
    `peak ${fmtMiB(b.campaignTarget.peakMiB)} (${b.campaignTarget.headroomMiB >= 0 ? '+' : ''}${b.campaignTarget.headroomMiB.toFixed(1)} MiB headroom)`
  )
  lines.push(
    `  [${b.phoneBudget.pass ? 'PASS' : 'FAIL'}] Phone-memory budget (${b.phoneBudget.limitMiB} MiB, phone-memory.mjs BUDGET.total): ` +
    `peak ${fmtMiB(b.phoneBudget.peakMiB)} (${b.phoneBudget.headroomMiB >= 0 ? '+' : ''}${b.phoneBudget.headroomMiB.toFixed(1)} MiB headroom)`
  )
  lines.push(
    `  [${b.iosHardLimit.pass ? 'PASS' : 'FAIL'}] iOS WebContent jetsam ceiling (${b.iosHardLimit.limitMiB} MiB): ` +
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
  lines.push('Peak-vs-Trough Transient Drop Attribution (Top 10):')
  if (!analysis.transientAttribution?.length) {
    lines.push('  (no transient drop detected after peak)')
  } else {
    lines.push(`  ${'tag'.padEnd(36)} ${'cat'.padEnd(11)} ${'peak'.padStart(8)} ${'trough'.padStart(8)} ${'drop'.padStart(8)} ${'hold(s)'.padStart(8)} ${'cumul'.padStart(9)}`)
    for (const row of analysis.transientAttribution.slice(0, 10)) {
      lines.push(
        `  ${row.tag.slice(0, 36).padEnd(36)} ${row.category.slice(0, 11).padEnd(11)} ` +
        `${row.peakMiB.toFixed(1).padStart(8)} ${row.troughMiB.toFixed(1).padStart(8)} ` +
        `${row.transientMiB.toFixed(1).padStart(8)} ${row.retentionDurationS.toFixed(1).padStart(8)} ` +
        `${row.cumulativeAllocMiB.toFixed(1).padStart(9)}`
      )
    }
  }

  lines.push('')
  lines.push('Steady-State Leak Candidates (Top 10):')
  if (!analysis.steadyStateLeaks?.length) {
    lines.push('  (none above slope threshold)')
  } else {
    lines.push(`  ${'tag'.padEnd(36)} ${'cat'.padEnd(11)} ${'start'.padStart(8)} ${'end'.padStart(8)} ${'slope/m'.padStart(9)} ${'R2'.padStart(6)} ${'mono'.padStart(5)}`)
    for (const row of analysis.steadyStateLeaks.slice(0, 10)) {
      lines.push(
        `  ${row.tag.slice(0, 36).padEnd(36)} ${row.category.slice(0, 11).padEnd(11)} ` +
        `${row.startMiB.toFixed(1).padStart(8)} ${row.endMiB.toFixed(1).padStart(8)} ` +
        `${('+' + row.slopeMiBPerMin.toFixed(1)).padStart(9)} ${row.r2.toFixed(2).padStart(6)} ` +
        `${(row.monotonic ? 'yes' : 'no').padStart(5)}`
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

function combineSampleBytes(ledger, cdp) {
  const cats = ledger?.categories ?? {}
  const ledgerWasm = Number(cats.wasm?.liveBytes) || 0
  const ledgerJsBacking = Number(cats.jsBacking?.liveBytes) || 0
  const ledgerBlob = Number(cats.blob?.liveBytes) || 0
  const ledgerGpu = (Number(cats.gpuBuffer?.liveBytes) || 0) + (Number(cats.gpuTexture?.liveBytes) || 0)
  const ledgerTotalBytes = Number(ledger?.totalLiveBytes) || (ledgerWasm + ledgerJsBacking + ledgerBlob + ledgerGpu)

  if (!cdp) {
    return { totalBytes: ledgerTotalBytes, ledgerTotalBytes }
  }
  const cdpJsUsed = (Number(cdp.jsUsedBytes) || 0) + (Number(cdp.workerJsUsedBytes) || 0)
  const cdpJsBacking = (Number(cdp.jsBackingBytes) || 0) + (Number(cdp.workerJsBackingBytes) || 0)
  const cdpWorkerWasm = Number(cdp.workerWasmBytes) || 0
  // Avoid double counting main-thread ArrayBuffer backing between V8 backingStorageSize and ledger jsBacking.
  const effectiveJsBacking = Math.max(ledgerJsBacking, cdpJsBacking)
  const effectiveWasm = ledgerWasm + cdpWorkerWasm
  const totalBytes = effectiveWasm + cdpJsUsed + effectiveJsBacking + ledgerBlob + ledgerGpu
  return { totalBytes, ledgerTotalBytes }
}

/**
 * Runs a live Playwright capture with the injected tagged allocation ledger probe,
 * sampling at 1 Hz during active + recovery phases and returning `{ timeline, analysis, errors, consoleErrors }`.
 */
export async function runLedgerCapture(options = {}) {
  const profile = options.profile ?? 'desktop'
  if (!VALID_PROFILES.has(profile)) {
    throw new Error(`invalid profile "${profile}": expected "phone" or "desktop"`)
  }
  const route = options.route ?? null
  if (route && !VALID_ROUTES.has(route)) {
    throw new Error(`invalid route "${route}": expected one of clay, tower, shops`)
  }
  const seconds = Math.max(1, Number(options.seconds ?? 25))
  const recovery = Math.max(0, Number(options.recovery ?? 15))
  const thresholdBytes = Math.max(0, Math.floor(Number(options.thresholdBytes ?? DEFAULT_THRESHOLD_BYTES)))
  const sampleIntervalMs = Math.max(250, Number(options.sampleIntervalMs ?? 1000))
  const distDir = options.dist ? resolve(here, options.dist) : resolve(here, 'dist-sf')
  const outDir = options.out ? resolve(options.out) : null
  if (outDir) mkdirSync(outDir, { recursive: true })

  // Ensure Playwright is importable before taking a GPU turn.
  await loadPlaywright()

  let site = null
  let targetUrl = ''
  if (options.url) {
    site = { url: options.url, stop: () => {} }
    targetUrl = options.url
  } else if (existsSync(join(distDir, 'sf', 'index.html'))) {
    const codeDir = resolve(options.code ?? here)
    const canOverlay = !options.built && existsSync(join(codeDir, 'page', 'core.wasm'))
    site = canOverlay
      ? await overlay(distDir, codeDir)
      : await plain(distDir, '127.0.0.1', 0)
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
    targetUrl = `${site.url}/city?fly=0${profile === 'desktop' ? '&tier=desktop' : ''}`
  }

  const releaseTurn = await turn({ maxMs: options.maxTurnMs ?? 600_000 })
  let browser = null
  let context = null
  let browserCdp = null
  let pageCdp = null
  const errors = []
  const consoleErrors = []
  const samples = []

  try {
    browser = await launchChrome({
      ...CHROME,
      ...(options.headed ? { headless: false } : {}),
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

    pageCdp = await context.newCDPSession(page)
    if (profile === 'phone') {
      await pageCdp.send('Emulation.setSafeAreaInsetsOverride', { insets: PHONE_SAFE_INSETS }).catch(() => {})
    }
    await pageCdp.send('Runtime.enable').catch(() => {})

    // Track worker sessions over browser-level CDP when supported so worker JS/Wasm are visible too.
    const workerSessions = new Map()
    try {
      browserCdp = await browser.newBrowserCDPSession()
      const { targetInfos } = await browserCdp.send('Target.getTargets')
      const pageTarget = targetInfos.filter((t) => t.type === 'page').at(-1)
      if (pageTarget) {
        const { sessionId: pageTargetSession } = await browserCdp.send('Target.attachToTarget', {
          targetId: pageTarget.targetId,
          flatten: true,
        })
        browserCdp.on('Target.attachedToTarget', (params) => {
          if (params?.targetInfo?.type === 'worker' && params.sessionId) {
            workerSessions.set(params.sessionId, {
              url: String(params.targetInfo.url || '').split('/').pop().split('?')[0] || 'worker',
              queriedAt: 0,
            })
          }
        })
        browserCdp.on('Target.detachedFromTarget', (params) => {
          if (params?.sessionId) workerSessions.delete(params.sessionId)
        })
        await browserCdp.send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        }, pageTargetSession).catch(() => {})
      }
    } catch {
      browserCdp = null
    }

    const t0 = Date.now()
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 120_000 })

    // Wait for SF or city engine to come up cleanly.
    const booted = await page.waitForFunction(() => {
      if (document.documentElement?.dataset?.failed === '1') return true
      const e = globalThis.engine
      if (!e) return false
      if (e.world?.stats?.ready > 0) return true
      if (e.seen?.whole > 0 && e.explore) return true
      return false
    }, null, { timeout: 180_000 }).then(() => true, () => false)

    if (!booted) {
      throw new Error(`engine did not boot within 180s at ${targetUrl}`)
    }
    if (await page.evaluate(() => document.documentElement?.dataset?.failed === '1')) {
      const msg = await page.evaluate(() => document.body?.innerText?.trim().replace(/\s+/g, ' ').slice(0, 300) ?? '')
      throw new Error(`engine failed during boot: ${msg}`)
    }

    // Enter city / prepare route before active window.
    if (route === 'tower' || route === 'shops') {
      const shots = demolitionShots(route)
      await prepareDemolition(page, shots).catch(() => {})
    } else if (!route) {
      await page.evaluate(() => {
        const e = globalThis.engine
        if (e?.explore?.go && e.explore.state !== 'in') void e.explore.go()
      }).catch(() => {})
      await page.waitForFunction(() => {
        const e = globalThis.engine
        return !e?.explore || e.explore.state === 'in' || e.world?.stats?.ready > 0
      }, null, { timeout: 60_000 }).catch(() => {})
    } else if (route === 'clay') {
      await page.evaluate(() => {
        globalThis.engine?.realmControls?.fold?.(true)
      }).catch(() => {})
    }

    const sampleCdp = async () => {
      const heap = await pageCdp.send('Runtime.getHeapUsage').catch(() => null)
      let workerJsUsedBytes = 0
      let workerJsBackingBytes = 0
      let workerWasmBytes = 0
      let workerCount = 0
      if (browserCdp && workerSessions.size) {
        for (const [sid, w] of [...workerSessions]) {
          try {
            const h = await browserCdp.send('Runtime.getHeapUsage', {}, sid)
            workerJsUsedBytes += Number(h?.usedSize) || 0
            workerJsBackingBytes += Number(h?.backingStorageSize) || 0
            workerCount++
            if (Date.now() - w.queriedAt > 15_000) {
              w.queriedAt = Date.now()
              const proto = await browserCdp.send('Runtime.evaluate', { expression: 'WebAssembly.Memory.prototype' }, sid)
              if (proto?.result?.objectId) {
                const all = await browserCdp.send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId }, sid)
                await browserCdp.send('Runtime.callFunctionOn', {
                  objectId: all.objects.objectId,
                  functionDeclaration: 'function () { globalThis.__vwWorkerMemories = [...this] }',
                }, sid)
                await browserCdp.send('Runtime.releaseObject', { objectId: all.objects.objectId }, sid).catch(() => {})
              }
            }
            const memRes = await browserCdp.send('Runtime.evaluate', {
              expression: '(globalThis.__vwWorkerMemories ?? []).reduce((a, m) => a + (m?.buffer?.byteLength || 0), 0)',
              returnByValue: true,
            }, sid)
            workerWasmBytes += Number(memRes?.result?.value) || 0
          } catch {
            // Worker exited mid-sample.
          }
        }
      }
      return {
        jsUsedBytes: Number(heap?.usedSize) || 0,
        jsTotalBytes: Number(heap?.totalSize) || 0,
        jsBackingBytes: Number(heap?.backingStorageSize) || 0,
        workerCount,
        workerJsUsedBytes,
        workerJsBackingBytes,
        workerWasmBytes,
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

    const takeSample = async (phase, withUa = false) => {
      const tS = Math.round(((Date.now() - t0) / 1000) * 100) / 100
      const ledger = await page.evaluate(() => globalThis.__vwMemLedger?.snapshot?.() ?? null).catch(() => null)
      if (!ledger) return null
      const cdp = await sampleCdp()
      const uaMemory = withUa ? await sampleUaMemory() : null
      const { totalBytes, ledgerTotalBytes } = combineSampleBytes(ledger, cdp)
      const s = {
        tS,
        phase,
        totalBytes,
        ledgerTotalBytes,
        cdp,
        ...(uaMemory ? { uaMemory } : {}),
        ledger,
      }
      samples.push(s)
      return s
    }

    // Active window: gentle route activity so real streaming/gpu/wasm/js allocations occur.
    const activeStart = Date.now()
    const activeEnd = activeStart + seconds * 1000
    let routeStep = 0
    const shots = (route === 'tower' || route === 'shops') ? demolitionShots(route) : null

    if (route === 'clay') {
      await page.evaluate(() => globalThis.engine?.input?.hold?.('KeyW', true)).catch(() => {})
    }

    await takeSample('active', true)
    while (Date.now() < activeEnd) {
      const tickStart = Date.now()
      if (shots && routeStep < Math.min(shots.length, 15)) {
        const shot = shots[routeStep]
        await page.evaluate((s) => {
          const e = globalThis.engine
          if (!e?.combat || !e?.pose) return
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
        }, shot).catch(() => {})
      } else if (!route) {
        await page.evaluate((step) => {
          const e = globalThis.engine
          if (e?.pose) e.pose.yaw = (e.pose.yaw ?? 0) + (step % 2 === 0 ? 0.08 : -0.05)
        }, routeStep).catch(() => {})
      }
      routeStep++
      const waitMs = Math.max(50, sampleIntervalMs - (Date.now() - tickStart))
      await sleep(waitMs)
      await takeSample('active', false)
    }

    if (route === 'clay') {
      await page.evaluate(() => globalThis.engine?.input?.hold?.('KeyW', false)).catch(() => {})
    }

    // Recovery window: let transient buffers drain and GC settle.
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
      seconds,
      recovery,
      thresholdBytes,
      targetUrl: targetUrl.replace(/\?.*$/, ''),
      capturedAt: new Date().toISOString(),
      errorsCount: errors.length,
      consoleErrorsCount: consoleErrors.length,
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

    return { timeline, analysis, errors, consoleErrors }
  } finally {
    await pageCdp?.detach().catch(() => {})
    await browserCdp?.detach().catch(() => {})
    await context?.close().catch(() => {})
    await browser?.close().catch(() => {})
    site?.stop?.()
    releaseTurn()
  }
}

// ── CLI ─────────────────────────────────────────────────────────────────────────────────────────────────────

function printUsage(stream = console.log) {
  stream([
    'Usage:',
    '  node engine/perf/mem-ledger.mjs run --profile phone|desktop [--route clay|tower|shops]',
    '                                      [--seconds 25] [--recovery 15] [--threshold 65536]',
    '                                      [--dist <dir>] [--url <url>] [--built] [--headed]',
    '                                      [--out <dir>] [--json]',
    '  node engine/perf/mem-ledger.mjs analyze <timeline.json> [--json]',
  ].join('\n'))
}

function parseCliArgs(argv) {
  const cmd = argv[0]
  const flags = {}
  const positionals = []
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') { flags.help = true; continue }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1)
      } else {
        const key = a.slice(2)
        const next = argv[i + 1]
        if (next === undefined || next.startsWith('--')) flags[key] = true
        else { flags[key] = next; i++ }
      }
    } else {
      positionals.push(a)
    }
  }
  return { cmd, flags, positionals }
}

async function main() {
  const { cmd, flags, positionals } = parseCliArgs(process.argv.slice(2))
  if (!cmd || cmd === '--help' || cmd === '-h' || flags.help) {
    printUsage(console.log)
    process.exit(cmd ? 0 : 2)
  }

  if (cmd === 'analyze') {
    const file = positionals[0]
    if (!file) {
      console.error('analyze requires a <timeline.json> path. Example: node engine/perf/mem-ledger.mjs analyze timeline.json --json')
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
    const analysis = analyzeTimeline(parsed)
    if (flags.json) console.log(JSON.stringify(analysis, null, 2))
    else console.log(formatReport(analysis))
    return
  }

  if (cmd === 'run') {
    const profile = typeof flags.profile === 'string' ? flags.profile : 'desktop'
    if (!VALID_PROFILES.has(profile)) {
      console.error(`invalid --profile "${profile}": expected "phone" or "desktop".`)
      process.exit(2)
    }
    const route = typeof flags.route === 'string' ? flags.route : null
    if (route && !VALID_ROUTES.has(route)) {
      console.error(`invalid --route "${route}": expected one of clay, tower, shops.`)
      process.exit(2)
    }
    const seconds = flags.seconds !== undefined ? Number(flags.seconds) : 25
    const recovery = flags.recovery !== undefined ? Number(flags.recovery) : 15
    const thresholdBytes = flags.threshold !== undefined ? Number(flags.threshold) : DEFAULT_THRESHOLD_BYTES
    if (!Number.isFinite(seconds) || seconds < 1 || !Number.isFinite(recovery) || recovery < 0) {
      console.error(`invalid duration: --seconds=${flags.seconds}, --recovery=${flags.recovery} (expected seconds >= 1, recovery >= 0).`)
      process.exit(2)
    }

    const result = await runLedgerCapture({
      profile,
      route,
      seconds,
      recovery,
      thresholdBytes,
      dist: typeof flags.dist === 'string' ? flags.dist : undefined,
      url: typeof flags.url === 'string' ? flags.url : undefined,
      built: Boolean(flags.built),
      headed: Boolean(flags.headed),
      out: typeof flags.out === 'string' ? flags.out : undefined,
    })

    if (flags.json) {
      console.log(JSON.stringify({ analysis: result.analysis, errors: result.errors, consoleErrors: result.consoleErrors }, null, 2))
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
