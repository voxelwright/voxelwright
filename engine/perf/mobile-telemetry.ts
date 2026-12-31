#!/usr/bin/env node
// Offline only. Both halves of a saved report, including the "sanitized" half, are untrusted.
import { accessSync, constants, existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { buildSanitizedTraceSummary, DEFAULT_STATE_DIR, KNOWN_GRAPHICS, KNOWN_MEMORY_REASONS } from '../../scripts/report-triage.ts'

// webkit-footprint.mjs is an executable drive, so importing it would launch WebKit.
export const BUDGET_MB = 1640
export const LIMIT_MB = 2048
const MiB = 1 << 20
const reasons = new Set([...KNOWN_MEMORY_REASONS, 'wasm_gpu_budget', 'wasm_gpu_reset_leak', 'wasm_gpu_growth', 'heap_limit', 'reset_leak'])
// Private v3 lap and BusyKind lists in report-triage. Never accept a free-form frame label.
const blameIds = new Set([
  'compile', 'async-compile', 'shader', 'upload', 'worker', 'wasm-grow', 'longtask', 'edit', 'gpu-queue', 'frame',
  'steer', 'fallOn', 'street', 'update', 'spoil', 'step', 'tend', 'draw', 'present', 'ui', 'overlay', 'tail',
  'simulation', 'loading', 'paused', 'error', 'steer.record', 'steer.input', 'steer.ahead', 'steer.living',
  'steer.carEntry', 'steer.me', 'steer.walk', 'steer.hud', 'steer.governor', 'steer.spells', 'steer.features',
  'steer.view', 'steer.fit', 'steer.room', 'steer.staff', 'steer.ears', 'steer.hands', 'draw.scene', 'draw.overlays',
  'draw.spells', 'draw.taa', 'draw.blit', 'draw.afterSubmit', 'overlay.playHud', 'overlay.hud', 'overlay.interiors',
  'overlay.social', 'overlay.gpuTimes', 'overlay.status', 'overlay.readiness', 'overlay.features',
])

// Only literal diagnostics are safe to print. Native errors may quote untrusted JSON or paths.
class InputError extends Error {}

type Fields = Record<string, unknown>
function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
const obj = (value: unknown): Fields => isObject(value) ? value : {}
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const records = (value: unknown) => list(value).filter(isObject)
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
const word = (v: unknown) => typeof v === 'string' ? v.toLowerCase() : ''
const sha = (v: unknown) => /^[a-f0-9]{7,40}$/.test(word(v)) ? word(v) : undefined
function utc(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?)?$/.test(value)) return
  const ms = Date.parse(value.length > 10 && !/(Z|[+-]\d\d:\d\d)$/.test(value) ? value.replace(' ', 'T') + 'Z' : value)
  if (Number.isFinite(ms)) return new Date(ms).toISOString()
}

function deviceClass(trace: Fields, client: Fields) {
  const viewport = trace.viewport ?? client.viewport
  const w = num(list(viewport)[0] ?? obj(viewport).width)
  const h = num(list(viewport)[1] ?? obj(viewport).height)
  const dpr = num(trace.dpr ?? client.dpr)
  const tier = word(trace.tier ?? client.tier)
  // compactClient drops the UA but retains GPU identity. Apple alone also matches Macs.
  const gpu = obj(client.gpu)
  const apple = word(gpu.vendor) === 'apple' || [gpu.architecture, gpu.description].some(v => /\bapple\b/.test(word(v)))
  const os = word(trace.os ?? client.os ?? client.platform)
  const browser = word(trace.browserFamily ?? client.browserFamily ?? client.browser)
  const ua = word(client.userAgent ?? client.ua ?? obj(client.env).userAgent ?? trace.userAgent)
  const ios = ['ios', 'ipados', 'iphone', 'ipad'].includes(os) || /\b(iphone|ipad|ipod)\b/.test(ua)
  const android = os === 'android' || /\bandroid\b/.test(ua)
  const phone = tier === 'phone' || tier === 'mobile' ||
    (w && h && Math.min(w, h) < 600 && tier !== 'desktop' && (w < h || !dpr || dpr > 1))
  const webkit = ['safari', 'webkit', 'mobile safari'].includes(browser)
  if (ios || (phone && !android && (apple || webkit))) return 'phone-ios-webkit'
  if (phone || android) return 'phone-other'
  if (tier === 'ultrawide' || (w && h && w / h >= 2.2)) return 'desktop-ultrawide'
  return tier === 'desktop' || (w && h) ? 'desktop' : 'unknown'
}

type Count = { id: string; count: number }
type Blame = Count & { ms: number }
function normalize(report: Fields, trace: Fields) {
  const client = obj(report.client ?? report.meta ?? report)
  const summary = obj(trace.summary)
  const fallback = obj(report.summary)
  const perf = obj(trace.perf ?? report.perf)
  const governor = obj(trace.governor ?? report.governor ?? client.governor)
  const readiness = obj(trace.readiness ?? report.readiness)
  const previous = obj(trace.previousCrash ?? report.previousCrash)
  const memory = obj(previous.memory)
  const components = [{ wasmMb: num(memory.wasmMb), jsUsedMb: num(memory.jsUsedMb), gpuMb: num(memory.gpuMb) }]
  const graphics = word(trace.graphics ?? report.graphics ?? obj(client.settings).graphics)
  const events = records(trace.anomalies)
  const extras = records(report.anomalies)
  // The report and its trace describe the same events. Prefer the v3 details per kind.
  const detailed = new Set(events.map(e => e.kind))
  const anomalies = events.concat(extras.filter(a => !detailed.has(a.kind)))
  const has = (kind: string) => anomalies.some(a => a.kind === kind)
    || [trace, report, summary, fallback].some(source => (num(obj(source.anomaliesByKind)[kind]) ?? 0) > 0)
  const unclean = has('unclean_exit')
  // Loss flags can survive on just one side of a compacted report/trace pair.
  const faults = events.concat(extras)
  const deviceLost = has('device_lost') || faults.some(a => a.kind === 'gpu_fault' && obj(a.detail).deviceLost === true)
  const exits = faults.filter(a => a.kind === 'unclean_exit').map(a => obj(a.detail))
  const hidden = previous.hidden === true || previous.phase === 'hidden'
    || exits.some(d => d.hidden === true || obj(d.breadcrumb).hidden === true)
  const previousDeviceLost = previous.deviceLost === true || isObject(previous.lost)
    || exits.some(d => d.deviceLost === true || isObject(d.lost) || isObject(obj(d.breadcrumb).lost))
  const pressure: Count[] = []
  const blame: Blame[] = []
  const usedMb: number[] = [], growthMb: number[] = []
  for (const anomaly of anomalies) {
    let d = obj(anomaly.detail)
    if (anomaly.kind === 'frame_stall' && !d.topBlame && !d.culpritKind) {
      // A report without a trace can still carry raw laps and busy spans.
      const projected = buildSanitizedTraceSummary({ anomalies: [anomaly] })
      d = obj(projected?.anomalies[0]?.detail)
    }
    const n = num(anomaly.occurrences)
    const count = n && Number.isSafeInteger(n) ? n : 1
    if (anomaly.kind === 'memory_pressure') {
      if (typeof d.reason === 'string' && reasons.has(d.reason)) pressure.push({ id: d.reason, count })
      components.push({ wasmMb: num(d.wasmMb), gpuMb: num(d.gpuMb), jsUsedMb: num(d.jsHeapMb) })
      const used = num(d.usedMb), growth = num(d.growthMb) ?? num(d.netMb) ?? num(d.deltaMb)
      if (used !== undefined) usedMb.push(used)
      if (growth !== undefined) growthMb.push(growth)
    }
    if (anomaly.kind === 'frame_stall' && anomaly.behindLoader !== true) {
      const seen = new Set<string>()
      for (const entry of records(d.topBlame)) {
        const { id } = entry
        const ms = num(entry.ms)
        if (typeof id !== 'string' || !blameIds.has(id) || !ms || seen.has(id)) continue
        seen.add(id)
        blame.push({ id, count, ms })
      }
      if (typeof d.culpritKind === 'string' && blameIds.has(d.culpritKind) && !seen.has(d.culpritKind))
        blame.push({ id: d.culpritKind, count, ms: 0 })
    }
  }
  const at = utc(report.created_at ?? trace.created_at)
  const buildCommit = /^sf@([a-f0-9]{7,40})$/.exec(word(report.build))?.[1].slice(0, 12)
  const gpu = obj(perf.gpuMs), cpu = obj(perf.workCpuMs)
  return {
    commit: sha(report.commit) ?? sha(trace.commit) ?? buildCommit ?? 'unknown', at, day: at?.slice(0, 10) ?? 'unknown',
    graphics: KNOWN_GRAPHICS.has(graphics) ? graphics : 'unknown', device: deviceClass(trace, client),
    deviceLost, gpuFault: has('gpu_fault'), unclean, hidden, previousDeviceLost,
    coldDraws: num(readiness.coldDraws) ?? num(fallback.coldDraws) ?? 0,
    latePipelineCompiles: num(readiness.latePipelineCompiles) ?? num(client.latePipelineCompileCount) ?? 0,
    memoryPressure: has('memory_pressure'), pressure, usedMb, growthMb, blame,
    components,
    fpsP50: num(summary.fpsP50) ?? num(fallback.fpsP50), worstGapMs: num(summary.worstGapMs) ?? num(fallback.worstGapMs),
    gpuMs: num(gpu.p50) ?? num(perf.gpuMs), gpuMax: num(gpu.max),
    workCpuMs: num(cpu.p50) ?? num(perf.workCpuMs), cpuMax: num(cpu.max),
    presentWaitMs: num(obj(perf.presentWaitMs).max) ?? num(perf.presentWaitMs),
    minScale: num(perf.minScale) ?? num(governor.minScale) ?? num(governor.scale),
    shed: num(governor.shed) ?? num(obj(client.governor).shed) ?? (num(governor.scale) !== undefined ? 0 : undefined),
  }
}
type Sample = ReturnType<typeof normalize>

function readJson(path: string, output?: Stats): unknown {
  const input = statSync(path)
  if (output && input.dev === output.dev && input.ino === output.ino) throw new InputError('--out would overwrite an input')
  if (!input.isFile()) throw new InputError('Expected a file')
  const json = readFileSync(path, 'utf8')
  try { return JSON.parse(json) }
  catch { throw new InputError('Invalid JSON input') }
}

function load(path: string, output?: Stats): Fields {
  const data = readJson(path, output)
  if (!isObject(data)) throw new InputError('Invalid report')
  return data
}

export function readReports(inputs: string[], output?: Stats) {
  const cache = join(homedir(), '.cache', 'voxelwright-report-triage')
  const paths = new Set<string>()
  function collect(path: string) {
    const file = realpathSync(path)
    if (statSync(file).isDirectory()) {
      const blobs = join(file, 'blobs')
      const root = statSync(blobs, { throwIfNoEntry: false })?.isDirectory() ? blobs : file
      for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
        if (entry.isFile() && (entry.name === 'report.json' || entry.name.endsWith('.trace-summary.json')))
          paths.add(join(entry.parentPath, entry.name))
      }
    } else if (basename(file) === 'report.json' || file.endsWith('.trace-summary.json')) paths.add(file)
    else throw new InputError('Unsupported file')
  }
  for (const input of inputs.length ? inputs : [existsSync(cache) ? cache : DEFAULT_STATE_DIR]) collect(input)
  const samples: Sample[] = []
  // A direct input can name either half. A loose directory can also contain several standalone summaries.
  const byDir = new Map<string, Set<string>>()
  for (const file of paths) {
    const dir = dirname(file)
    const names = byDir.get(dir) ?? new Set<string>()
    names.add(basename(file))
    byDir.set(dir, names)
  }
  for (const [dir, names] of byDir) {
    const files = readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile()).map(f => f.name)
    if (files.includes('report.json')) {
      const summaries = files.filter(name => name.endsWith('.trace-summary.json'))
      // For a direct summary only the synced <id>/<id>.trace-summary.json layout
      // identifies a sibling report. A loose report can use its sole summary.
      const includeReport = names.delete('report.json')
      const match = summaries.find(name => name === basename(dir) + '.trace-summary.json')
        ?? (includeReport && summaries.length === 1 ? summaries[0] : undefined)
      if (includeReport || (match && names.has(match))) {
        const report = load(join(dir, 'report.json'), output)
        const trace = match ? load(join(dir, match), output) : {}
        samples.push(normalize(report, trace))
        if (match) names.delete(match)
      }
    }
    for (const name of names) samples.push(normalize({}, load(join(dir, name), output)))
  }
  return samples
}

function stats(values: (number | undefined)[], peaks: (number | undefined)[] = []) {
  const sorted = values.filter((n): n is number => n !== undefined).sort((a, b) => a - b)
  const n = sorted.length
  const p50 = n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2 : null
  let max = sorted.at(-1) ?? null
  for (const peak of peaks) if (peak !== undefined && (max === null || peak > max)) max = peak
  return { n, min: sorted[0] ?? null, p50, p95: sorted[Math.ceil(n * .95) - 1] ?? null, max }
}

function rank(entries: (Count | Blame)[], top: number) {
  const totals = new Map<string, Blame>()
  for (const entry of entries) {
    const row = totals.get(entry.id) ?? { id: entry.id, count: 0, ms: 0 }
    row.count += entry.count
    // v3 keeps only the worst representative of repeated stalls. Don't multiply its time.
    if ('ms' in entry) row.ms += entry.ms
    totals.set(row.id, row)
  }
  return [...totals.values()].sort((a, b) => b.count - a.count || b.ms - a.ms || a.id.localeCompare(b.id)).slice(0, top)
}

function memoryHealth(peakMb: number | null) {
  const verdict = peakMb === null ? 'WARN' : peakMb >= LIMIT_MB ? 'FAIL' : peakMb > BUDGET_MB ? 'WARN' : 'PASS'
  return { peakMb, budgetMb: BUDGET_MB, limitMb: LIMIT_MB, verdict }
}

function summarize(key: string, rows: Sample[], top: number) {
  const dates = rows.flatMap(r => r.at ? [r.at] : []).sort()
  const rate = (test: (r: Sample) => boolean) => rows.filter(test).length / rows.length
  const usedMb = stats(rows.flatMap(r => r.usedMb))
  // Sum only simultaneous readings, even if a report covers several pressure events.
  const components = rows.flatMap(r => r.components)
  const counted = stats(components.map(r => {
    if (r.wasmMb === undefined && r.gpuMb === undefined && r.jsUsedMb === undefined) return
    return (r.wasmMb ?? 0) + (r.gpuMb ?? 0) + (r.jsUsedMb ?? 0)
  }))
  const peak = stats([usedMb.max ?? undefined, counted.max ?? undefined]).max
  return {
    key, samples: rows.length, firstAt: dates[0] ?? null, latestAt: dates.at(-1) ?? null,
    rates: {
      device_lost: rate(r => r.deviceLost), gpu_fault: rate(r => r.gpuFault),
      unclean_exit: rate(r => r.unclean), foreground: rate(r => r.unclean && !r.hidden), hidden: rate(r => r.unclean && r.hidden),
      previousDeviceLost: rate(r => r.previousDeviceLost), memory_pressure: rate(r => r.memoryPressure),
      coldDraws: rate(r => r.coldDraws > 0), latePipelineCompiles: rate(r => r.latePipelineCompiles > 0),
    },
    memory: {
      ...memoryHealth(peak), wasmMb: stats(components.map(r => r.wasmMb)), jsUsedMb: stats(components.map(r => r.jsUsedMb)),
      gpuMb: stats(components.map(r => r.gpuMb)), usedMb, growthMb: stats(rows.flatMap(r => r.growthMb)),
      reasons: rank(rows.flatMap(r => r.pressure), top).map(({ id, count }) => ({ reason: id, count })),
    },
    fpsP50: stats(rows.map(r => r.fpsP50)), worstGapMs: stats(rows.map(r => r.worstGapMs)),
    gpuMs: stats(rows.map(r => r.gpuMs), rows.map(r => r.gpuMax)),
    workCpuMs: stats(rows.map(r => r.workCpuMs), rows.map(r => r.cpuMax)),
    presentWaitMs: stats(rows.map(r => r.presentWaitMs)),
    governor: { minScale: stats(rows.map(r => r.minScale)), shed: stats(rows.map(r => r.shed)) },
    topBlame: rank(rows.flatMap(r => r.blame), top),
  }
}

type Group = 'commit' | 'device' | 'graphics' | 'day'
export function aggregate(samples: Sample[], groupBy: Group = 'commit', top = 5) {
  const groups = new Map<string, Sample[]>()
  for (const sample of samples) {
    const key = sample[groupBy]
    const rows = groups.get(key) ?? []
    rows.push(sample)
    groups.set(key, rows)
  }
  return [...groups].map(([key, rows]) => summarize(key, rows, top)).sort((a, b) =>
    (a.firstAt ?? '').localeCompare(b.firstAt ?? '') || (a.latestAt ?? '').localeCompare(b.latestAt ?? '') || a.key.localeCompare(b.key))
}

type Cohort = ReturnType<typeof summarize>
interface Comparison { baseCommit?: string; candCommit?: string; minSamples?: number }

export function detectRegressions(cohorts: Cohort[], opts: Comparison = {}) {
  const min = opts.minSamples ?? 3
  const known = cohorts.filter(c => c.key !== 'unknown')
  const dated = known.filter(c => c.firstAt)
  function select(commit: string) {
    const ref = commit.toLowerCase()
    // feedback-store truncates full commits to 12 hex digits.
    const matches = known.filter(c => c.key.startsWith(ref) || ref.startsWith(c.key))
    if (matches.length !== 1) throw new InputError('Commit missing or ambiguous')
    return matches[0]
  }
  const cand = opts.candCommit ? select(opts.candCommit) : dated.at(-1)
  const base = opts.baseCommit ? select(opts.baseCommit) : cand ? dated[dated.indexOf(cand) - 1] : undefined
  const regressions: { metric: string; base: number; candidate: number }[] = []
  const result = { base: base?.key ?? null, candidate: cand?.key ?? null, minSamples: min, regressions }
  if (base && base === cand) throw new InputError('Choose distinct commits')
  if (!base || !cand || base.samples < min || cand.samples < min) return { ...result, verdict: 'insufficient-samples' }
  // Screen for worsening rates with a one-sided pooled score. These are triage signals,
  // not incidence estimates for all sessions (only submitted reports enter the sample).
  for (const metric of ['unclean_exit', 'memory_pressure', 'device_lost', 'coldDraws'] as const) {
    const a = base.rates[metric], b = cand.rates[metric]
    const pooled = (a * base.samples + b * cand.samples) / (base.samples + cand.samples)
    const se = Math.sqrt(Math.max(0, pooled * (1 - pooled)) * (1 / base.samples + 1 / cand.samples))
    if (b - a > 1.645 * se) regressions.push({ metric, base: a, candidate: b })
  }
  // Apply sample floors per metric too. Missing keyframes must never look like zero FPS.
  function compare(metric: string, a: ReturnType<typeof stats>, b: ReturnType<typeof stats>, factor: number, percentile: 'p50' | 'p95') {
    const before = a[percentile], after = b[percentile]
    if (a.n < min || b.n < min || before === null || after === null) return
    if (factor > 1 ? after > before * factor : after < before * factor)
      regressions.push({ metric, base: before, candidate: after })
  }
  compare('governor.minScale', base.governor.minScale, cand.governor.minScale, .9, 'p50')
  compare('fpsP50', base.fpsP50, cand.fpsP50, .9, 'p50')
  compare('worstGapMs', base.worstGapMs, cand.worstGapMs, 1.2, 'p95')
  return { ...result, verdict: regressions.length ? 'REGRESSION' : 'OK' }
}

// A Web Inspector recording has records of several kinds. Only memory records have
// additive category sizes (bytes). Never add asynchronous peaks from different samples.
function capturePeaks(data: unknown) {
  let footprint = 0, estimate = 0
  const seen = new WeakSet<object>()
  const pending = [data]
  while (pending.length) {
    const value = pending.pop()
    if (typeof value !== 'object' || value === null || seen.has(value)) continue
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) pending.push(item)
      continue
    }
    if (!isObject(value)) continue
    const r = value
    for (const key of ['recording', 'timeline', 'timelines', 'records', 'samples', 'children', 'memory', 'keyframes', 'summary'])
      if (r[key] !== undefined) pending.push(r[key])
    for (const mb of [r.footprintMB, r.footprintMb, r.peakMB, r.peakMb, r.physFootprintMb]) {
      footprint = Math.max(footprint, num(mb) ?? 0)
    }
    for (const bytes of [r.phys_footprint, r.physFootprint, r.physicalFootprint, r.footprint, r.footprintBytes]) {
      footprint = Math.max(footprint, (num(bytes) ?? 0) / MiB)
    }
    const payload = obj(r.data)
    if (word(r.type).includes('memory') || Array.isArray(r.categories) || Array.isArray(payload.categories)) {
      const categories = records(r.categories ?? payload.categories)
      const bytes = num(r.totalSize) ?? num(payload.totalSize) ?? categories.reduce((n, c) => n + (num(c.size) ?? 0), 0)
      estimate = Math.max(estimate, bytes / MiB)
    }
    const gpu = obj(obj(r.diagnostics).gpu)
    estimate = Math.max(estimate, (num(gpu.peakBytes) ?? 0) / MiB, (num(gpu.totalBytes) ?? 0) / MiB)
    const used = num(r.usedMb) ?? num(r.totalMb)
    const bytes = (num(r.totalWasm) ?? 0) + (num(obj(r.gpu).totalBytes) ?? 0) + (num(obj(r.jsHeap).used) ?? 0)
    const components = (num(r.wasmMb) ?? 0) + (num(r.gpuMb) ?? 0) + (num(r.jsUsedMb) ?? 0)
    estimate = Math.max(estimate, used ?? 0, bytes / MiB, components)
  }
  return { footprint: footprint || null, estimate: estimate || null }
}

export function inspectIos(data: unknown, top = 5) {
  const raw = obj(data)
  const trace = raw.version === 3 && !raw.meta && !raw.keyframes ? raw : obj(buildSanitizedTraceSummary({
    meta: obj(raw.meta), summary: obj(raw.summary), previousCrash: isObject(raw.previousCrash) ? raw.previousCrash : null,
    keyframes: raw.keyframes, anomalies: raw.anomalies,
  }))
  const report = summarize('phone-ios-webkit', [normalize(raw, trace)], top)
  const { footprint, estimate } = capturePeaks(data)
  const peak = footprint ?? stats([estimate ?? undefined, report.memory.peakMb ?? undefined]).max
  if (peak === null && !Array.isArray(raw.keyframes) && !Array.isArray(raw.anomalies)) throw new InputError('No capture data')
  return {
    ...report, memory: { ...report.memory, ...memoryHealth(peak) }, ...memoryHealth(peak),
    source: footprint !== null ? 'WebContent footprint' : peak !== null ? 'estimated from counters' : 'no memory readings',
  }
}

export const playbook = [
  'On a real iPhone enable Settings > Apps > Safari > Advanced > Web Inspector. Unlock, connect by USB and trust the capture host.',
  'On Mac enable developer features in Safari, then Develop > iPhone > the game tab. Record Timelines > Memory through cold boot, a drive, settings and a background/foreground cycle. Export the recording as JSON.',
  'For a USB bridge, check pairing with idevice_id -l or pymobiledevice3 usbmux list. Use ios_webkit_debug_proxy (ios-webkit-debug-proxy) or pymobiledevice3 webinspector --help to locate the tab. Keep the bridge local.',
  'Save engine.recorder.snapshotSync() as JSON where the engine is available. Run node engine/perf/mobile-telemetry.ts inspect-ios capture.json --json. Keep raw captures private.',
  'Compare the same route on macOS with node engine/test/webkit-footprint.mjs --guard --out /tmp/phone and inspect its summary.json. Inspector and recorder counters only estimate WebContent footprint.',
  'Check Settings > Privacy & Security > Analytics & Improvements > Analytics Data for a matching JetsamEvent. Verify com.apple.WebKit.WebContent, per-process-limit and page count times page size. Separate hidden exits. Check device loss and cold draws around 15 s compile stalls.',
  'Target at most 1640 MiB. WARN above budget, FAIL at 2048 MiB or higher. Confirm on the phone before attributing an unclean exit to jetsam.',
]

export function probeDevice(path = process.env.PATH ?? '') {
  const tools = ['ios_webkit_debug_proxy', 'idevice_id', 'pymobiledevice3', 'xcrun', 'webkit', 'webkit-inspector']
  const available = tools.filter(name => path.split(delimiter).filter(Boolean).some(dir => {
    const file = join(dir, name)
    try {
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch { return false }
  }))
  return { available, missing: tools.filter(t => !available.includes(t)), next: 'Run playbook for USB setup and Safari capture. Tool presence does not verify pairing.' }
}

const help = `Usage: node engine/perf/mobile-telemetry.ts <command> [options]
  aggregate [--dir <path> ...] [--group-by commit|device|graphics|day] [--mobile-only] [--top <N>]
  regress   [--dir <path> ...] [--mobile-only] [--base-commit <sha>] [--cand-commit <sha>] [--min-samples <N>]
  inspect-ios <file> [--top <N>]  (alias inspect-ios-json)
  probe-device | playbook
  --json  --out <file>  --help, -h

Inputs can also be positional report.json or *.trace-summary.json files.
Default: ~/.cache/voxelwright-report-triage, falling back to report-triage's state directory.
Rates are fractions of reports. Regress compares the two latest dated commits (minimum 3 reports each).
Exit 1 for REGRESSION or FAIL, 2 for invalid arguments or data, otherwise 0.`

function positive(value: string) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new InputError('Expected a positive integer')
  return Number(value)
}

function print(output: string) {
  return new Promise<void>((resolve, reject) => process.stdout.write(output, err => err ? reject(err) : resolve()))
}

export async function runMobileTelemetry(args: string[], emit = print) {
  const { values: v, positionals: [command, ...files] } = parseArgs({
    args, allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, out: { type: 'string' },
      dir: { type: 'string', multiple: true }, 'group-by': { type: 'string' },
      'mobile-only': { type: 'boolean' }, 'base-commit': { type: 'string' }, 'cand-commit': { type: 'string' },
      'min-samples': { type: 'string' }, top: { type: 'string' },
    },
  })
  if (v.help || !args.length) { await emit(help + '\n'); return 0 }
  const inspect = command === 'inspect-ios' || command === 'inspect-ios-json'
  const allowed = new Set(['json', 'out'])
  if (command === 'aggregate' || command === 'regress') allowed.add('dir').add('mobile-only')
  if (command === 'aggregate') allowed.add('group-by')
  if (command === 'aggregate' || inspect) allowed.add('top')
  if (command === 'regress') allowed.add('min-samples').add('base-commit').add('cand-commit')
  if (Object.keys(v).some(key => !allowed.has(key))) throw new InputError('Option does not apply to this command')
  const group = v['group-by'] ?? 'commit'
  if (group !== 'commit' && group !== 'graphics' && group !== 'device' && group !== 'day') throw new InputError('Invalid group')
  const minSamples = positive(v['min-samples'] ?? '3'), top = positive(v.top ?? '5')
  const baseCommit = sha(v['base-commit']), candCommit = sha(v['cand-commit'])
  if ((v['base-commit'] !== undefined && !baseCommit) || (v['cand-commit'] !== undefined && !candCommit)) throw new InputError('Invalid SHA')
  const destination = v.out && existsSync(v.out) ? statSync(v.out) : undefined
  if (v.out !== undefined) {
    const parent = dirname(v.out)
    if (!v.out.trim() || v.out.endsWith('/') || !statSync(parent).isDirectory() || (destination && !destination.isFile())) throw new InputError('Invalid output')
    accessSync(destination ? v.out : parent, constants.W_OK)
  }
  let result: object, text: string
  let status = 0
  if (command === 'aggregate' || command === 'regress') {
    const samples = readReports([...(v.dir ?? []), ...files], destination).filter(s => !v['mobile-only'] || s.device.startsWith('phone-'))
    const cohorts = aggregate(samples, group, top)
    if (command === 'regress') {
      const diff = detectRegressions(cohorts, { minSamples, baseCommit, candCommit })
      result = diff
      status = diff.verdict === 'REGRESSION' ? 1 : 0
      text = [`${diff.verdict}  ${diff.base ?? '?'} -> ${diff.candidate ?? '?'}`, ...diff.regressions.map(r => `${r.metric}  ${r.base} -> ${r.candidate}`)].join('\n')
    } else {
      result = { groupBy: group, samples: samples.length, cohorts }
      text = [`${samples.length} reports by ${group}`, ...cohorts.map(c =>
        `${c.key}  n=${c.samples}  FPS p50=${c.fpsP50.p50 ?? '-'}  gap p95=${c.worstGapMs.p95 ?? '-'} ms  peak counters=${c.memory.peakMb ?? '-'} MiB  ${c.memory.verdict}\n  ` +
        Object.entries(c.rates).map(([k, rate]) => `${k}=${(100 * rate).toFixed(1)}%`).join(' ') +
        `\n  stalls ${c.topBlame.map(b => b.id + '×' + b.count).join(', ') || '-'}  pressure ${c.memory.reasons.map(r => r.reason + '×' + r.count).join(', ') || '-'}`
      )].join('\n')
    }
  } else if (inspect) {
    if (files.length !== 1) throw new InputError('Expected one capture')
    const report = inspectIos(readJson(files[0], destination), top)
    result = report
    status = report.verdict === 'FAIL' ? 1 : 0
    text = `${report.verdict}  ${report.source}  ${report.peakMb ?? '-'} MiB  budget ${BUDGET_MB} MiB  limit ${LIMIT_MB} MiB`
  } else if (command === 'probe-device' && !files.length) {
    const probe = probeDevice()
    result = probe
    text = `Available: ${probe.available.join(', ') || 'none'}\nMissing: ${probe.missing.join(', ')}\n${probe.next}`
  } else if (command === 'playbook' && !files.length) {
    result = { steps: playbook }
    text = playbook.map((s, i) => `${i + 1}. ${s}`).join('\n')
  } else throw new InputError('Invalid command')
  const output = (v.json ? JSON.stringify(result, null, 2) : text) + '\n'
  await emit(output)
  if (v.out) writeFileSync(v.out, output)
  return status
}

if (import.meta.main) {
  try { process.exitCode = await runMobileTelemetry(process.argv.slice(2)) }
  catch (error) {
    const message = error instanceof InputError ? error.message : 'Check options, readable inputs and writable output'
    console.error('mobile-telemetry: ' + message + '. See --help.')
    process.exitCode = 2
  }
}
