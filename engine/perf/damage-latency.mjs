// node engine/perf/damage-latency.mjs run --scene drive --recovery 30 --out raw.json --report analysis.json
// node engine/perf/damage-latency.mjs analyze raw.json --json
// node engine/perf/damage-latency.mjs analyze raw.json --impacts --top 8
// node engine/perf/damage-latency.mjs analyze raw.json --timeline timeline.json --top 5
// node engine/perf/damage-latency.mjs analyze raw.json --transitions
// node engine/perf/damage-latency.mjs analyze raw.json --causes
// node engine/perf/damage-latency.mjs compare base.json cand.json --labels base,trial
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ANOMALY_RECORD_FIELDS } from '../page/anomalies.ts'
import { coreBuildOf } from '../page/core-meta.ts'
import { STEP_STATS_FIELDS } from '../page/step-stats.ts'
import { formatCauses, groupAnomalies } from './causes.ts'
import { stats } from './tape-lib.mjs'
import { watchFrames, withSF } from './readiness.mjs'

const limits = {
  firstPresented: { p95Ms: 50, maxMs: 100 },
  confirmedPresented: { p95Ms: 50, maxMs: 100 },
  recoveryMs: 2000,
}
// Chromium rounds the page and worker clocks separately. Allow two
// 100 µs ticks plus rounding of the epoch offset only across threads.
const crossClockSlackMs = .201
const valid = n => Number.isFinite(n) && n >= 0
const count = n => Number.isSafeInteger(n) && n >= 0
const roundMs = n => Math.round(n * 1000) / 1000
const MAX_SUPPORT_TRANSITIONS = 24
const HEAD_SUPPORT_TRANSITIONS = 12
const TAIL_SUPPORT_TRANSITIONS = MAX_SUPPORT_TRANSITIONS - HEAD_SUPPORT_TRANSITIONS
const MAX_ASLEEP_EVENTS = 32
// Records of the core's ring of causes a run keeps. The rest are counted as dropped.
const MAX_CAUSAL_ANOMALIES = 20_000
const DEFAULT_TOP = 10
const DEFAULT_TIMELINE_TOP = 5
const DEFAULT_WINDOW_PAD_MS = 5
const DEFAULT_TIMELINE_MAX_EVENTS = 25
const STEP_STATS_LABELS = [
  ['supportJobs', 'jobs'],
  ['supportDone', 'done'],
  ['solveCells', 'cells'],
  ['born', 'born'],
  ['fractures', 'frac'],
  ['farLeft', 'far'],
  ['farReleases', 'farRel'],
  ['breakBuilds', 'brk'],
]
const CAUSAL_STEP_STATS = STEP_STATS_LABELS.map(([key]) => key)

function sanitizeStepStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  let has = false
  for (const key of CAUSAL_STEP_STATS) {
    if (Object.hasOwn(raw, key) && count(raw[key])) {
      out[key] = raw[key]
      has = true
    }
  }
  return has ? out : null
}

// The hops between a hit and its confirmed frame, in order. Hops across
// threads tolerate clock rounding. `optional` hops never make a run incomplete:
// older raw files can lack their timestamps, and the hops around `qWait` already
// report a missing worker clock.
const hops = [
  { key: 'impactToWorkerPostMs', label: 'post', from: 'impactMs', to: 'workerPostMs' },
  { key: 'workerQueueWaitMs', label: 'qWait', from: 'workerPostMs', to: 'workerStartMs', slack: crossClockSlackMs, optional: true },
  { key: 'workerTurnMs', label: 'wTurn', from: 'workerStartMs', to: 'workerDoneMs' },
  { key: 'returnToPageMs', label: 'ret', from: 'workerDoneMs', to: 'replyMs', slack: crossClockSlackMs },
  { key: 'pageApplyMs', label: 'apply', from: 'replyMs', to: 'appliedMs', optional: true },
  { key: 'applyToSubmitMs', label: 'toSub', from: 'appliedMs', to: 'confirmedSubmitMs', optional: true },
  { key: 'submitToPresentMs', label: 'raf', from: 'confirmedSubmitMs', to: 'confirmedPresentedMs', optional: true },
]
const optionalStages = new Set(hops.filter(h => h.optional).map(h => h.key))

const elapsed = (from, to, slack = 0) => valid(from) && valid(to) && to >= from - slack ? Math.max(0, to - from) : null

// Every stage of one impact in ms, null where a timestamp is absent or out of order.
function stagesOf(row) {
  const first = [row.predictedPresentedMs, row.confirmedPresentedMs].filter(valid)
  return {
    impactToFirstPresentedMs: elapsed(row.impactMs, Math.min(...first)),
    impactToConfirmedPresentedMs: elapsed(row.impactMs, row.confirmedPresentedMs),
    ...Object.fromEntries(hops.map(h => [h.key, elapsed(row[h.from], row[h.to], h.slack)])),
  }
}

const phasesOf = work => Object.entries(work ?? {}).filter(([, ms]) => valid(ms))

/** One compact row per impact of a raw run. `idx` is its place in `raw.impacts`. */
export function buildImpactRows({ impacts = [] }) {
  const rounded = entries => Object.fromEntries(entries.map(([key, ms]) => [key, ms == null ? null : roundMs(ms)]))
  return impacts.map((row, idx) => {
    const work = phasesOf(row.work)
    return {
      idx,
      intent: row.intent ?? null,
      impactMs: valid(row.impactMs) ? roundMs(row.impactMs) : null,
      ...rounded(Object.entries(stagesOf(row))),
      ...(work.length ? { work: rounded(work) } : {}),
      ...(count(row.rooms) ? { rooms: row.rooms } : {}),
      ...(count(row.patchLen) ? { patchLen: row.patchLen } : {}),
    }
  })
}

/** The `top` slowest rows by confirmed latency. A hit that was never confirmed is worse than any. */
export function worstImpacts(rows, top = DEFAULT_TOP) {
  const latency = row => row.impactToConfirmedPresentedMs ?? Number.MAX_VALUE
  return rows.toSorted((a, b) => latency(b) - latency(a) || a.idx - b.idx).slice(0, top)
}

function cleanText(value) {
  return String(value ?? '').replace(/\r\n?|\n/g, ' ')
}

function summarizeArgValue(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return Number.isInteger(value) ? String(value) : String(roundMs(value))
  }
  if (typeof value === 'boolean') return String(value)
  if (typeof value === 'string') {
    const s = cleanText(value)
    return s.length > 40 ? s.slice(0, 37) + '...' : s
  }
  if (Array.isArray(value)) {
    if (!value.length) return null
    const items = value.slice(0, 4).map(v => summarizeArgValue(v) ?? 'null')
    return `[${items.join(',')}${value.length > 4 ? ',...' : ''}]`
  }
  if (typeof value === 'object') {
    const parts = []
    for (const [k, v] of Object.entries(value)) {
      const rendered = summarizeArgValue(v)
      if (rendered !== null) parts.push(`${cleanText(k)}=${rendered}`)
    }
    return parts.length ? `{${parts.join(' ')}}` : null
  }
  return null
}

function summarizeTraceArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return ''
  const parts = []
  for (const [k, v] of Object.entries(args)) {
    const rendered = summarizeArgValue(v)
    if (rendered !== null) parts.push(`${cleanText(k)}=${rendered}`)
  }
  const text = parts.join(' ')
  return text.length > 140 ? text.slice(0, 137) + '...' : text
}

/** Validates a saved Chrome/Voxelwright timeline JSON object and extracts its clock origin and events. */
export function parseTimelineTrace(data, source = 'timeline') {
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.traceEvents)) {
    throw Error(`Invalid ${source}: expected a JSON object with a "traceEvents" array`)
  }
  if (!data.metadata || typeof data.metadata !== 'object' || Array.isArray(data.metadata)) {
    throw Error(`Invalid ${source}: missing "metadata.originUs" (required to align timeline events to the damage clock; generate the trace with engine/perf/timeline.ts)`)
  }
  if (typeof data.metadata.originUs !== 'number' || !Number.isFinite(data.metadata.originUs)) {
    throw Error(`Invalid ${source}: missing or non-finite "metadata.originUs" (required to align timeline events to the damage clock; generate the trace with engine/perf/timeline.ts)`)
  }
  return { originUs: data.metadata.originUs, traceEvents: data.traceEvents }
}

/** Parses repeatable or comma-separated `--impact` intent IDs into a deduplicated integer list. */
export function parseImpactFilter(values) {
  const list = Array.isArray(values) ? values : [values]
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) {
      throw Error('--impact must be a non-negative integer intent ID (or comma-separated list), got ' + JSON.stringify(item))
    }
    for (const rawToken of item.split(',')) {
      const token = rawToken.trim()
      const n = Number(token)
      if (!/^\d+$/.test(token) || !Number.isSafeInteger(n)) {
        throw Error('--impact must be a non-negative integer intent ID (or comma-separated list), got ' + JSON.stringify(item))
      }
      if (!seen.has(n)) {
        seen.add(n)
        out.push(n)
      }
    }
  }
  return out
}

/**
 * Joins selected damage impacts with overlapping trace events from a saved timeline JSON,
 * returning both `{ impactTimelines, warnings }`.
 * Converts trace event timestamps to the damage page clock using `metadata.originUs`.
 */
export function analyzeImpactTimelines(
  raw,
  timeline,
  { top = DEFAULT_TIMELINE_TOP, impacts: impactFilter = null, windowPadMs = DEFAULT_WINDOW_PAD_MS } = {},
) {
  const { originUs, traceEvents } = parseTimelineTrace(timeline)
  if (typeof windowPadMs !== 'number' || !Number.isFinite(windowPadMs) || windowPadMs < 0) {
    throw Error('--window-pad-ms must be a non-negative number, got ' + JSON.stringify(windowPadMs))
  }
  const warnings = []
  const processNames = new Map()
  const threadNames = new Map()
  for (const ev of traceEvents) {
    if (!ev || typeof ev !== 'object' || ev.ph !== 'M') continue
    const label = typeof ev.args?.name === 'string' && ev.args.name.trim() ? cleanText(ev.args.name.trim()) : null
    if (!label) continue
    if (ev.name === 'process_name' && ev.pid != null) processNames.set(ev.pid, label)
    if (ev.name === 'thread_name' && ev.pid != null && ev.tid != null) threadNames.set(`${ev.pid}:${ev.tid}`, label)
  }
  const multiProcess = processNames.size > 1
  const resolveThread = (pid, tid) => {
    const tName = pid != null && tid != null ? threadNames.get(`${pid}:${tid}`) : undefined
    const pName = pid != null ? processNames.get(pid) : undefined
    if (tName) return multiProcess && pName && !tName.includes(pName) ? `${pName}/${tName}` : tName
    if (pName) return tid != null ? `${pName}:${tid}` : pName
    return tid != null ? `tid:${tid}` : `pid:${pid ?? '?'}`
  }

  const timedEvents = []
  for (let seq = 0; seq < traceEvents.length; seq++) {
    const ev = traceEvents[seq]
    if (!ev || typeof ev !== 'object' || ev.ph === 'M') continue
    // Exclude untimed events pinned to capture start in engine/perf/timeline.ts.
    if (ev.cat === 'mean' || ev.args?.timed === false || (ev.cat === 'bodies::anomalies' && !ev.args?.timed)) continue
    if (typeof ev.ts !== 'number' || !Number.isFinite(ev.ts)) continue
    const startMs = (ev.ts + originUs) / 1000
    const durMs = typeof ev.dur === 'number' && Number.isFinite(ev.dur) && ev.dur >= 0 ? ev.dur / 1000 : 0
    timedEvents.push({
      seq,
      startMs,
      endMs: startMs + durMs,
      durMs,
      ph: typeof ev.ph === 'string' && ev.ph ? cleanText(ev.ph) : '?',
      thread: resolveThread(ev.pid, ev.tid),
      cat: typeof ev.cat === 'string' ? cleanText(ev.cat) : '',
      name: typeof ev.name === 'string' ? cleanText(ev.name) : '',
      args: summarizeTraceArgs(ev.args),
    })
  }

  const rawImpacts = Array.isArray(raw?.impacts) ? raw.impacts : []
  const validImpactTimes = rawImpacts.map(r => r?.impactMs).filter(valid)
  const timelineImpactMarkers = timedEvents.filter(ev => ev.cat === 'impact' && ev.name === 'impact')
  if (timelineImpactMarkers.length > 0 && validImpactTimes.length > 0) {
    const aligned = timelineImpactMarkers.some(ev => validImpactTimes.some(t => Math.abs(ev.startMs - t) <= 1))
    if (!aligned) {
      warnings.push(
        `Timeline impact markers (${timelineImpactMarkers.length}) do not align within 1 ms of any damage impact timestamp; check that the damage and timeline files are from the same run.`,
      )
    }
  }

  const impactRows = buildImpactRows(raw ?? {})
  let selected
  if (Array.isArray(impactFilter) && impactFilter.length > 0) {
    const order = new Map(impactFilter.map((id, i) => [id, i]))
    selected = impactRows
      .filter(row => row.intent != null && order.has(row.intent))
      .toSorted((a, b) => order.get(a.intent) - order.get(b.intent) || a.idx - b.idx)
    const foundIntents = new Set(selected.map(r => r.intent))
    const missingIntents = impactFilter.filter(id => !foundIntents.has(id))
    if (missingIntents.length > 0) {
      warnings.push(
        `Unknown --impact intent ${missingIntents.length === 1 ? 'ID' : 'IDs'} not found in damage run: ${missingIntents.join(', ')}`,
      )
    }
  } else {
    selected = worstImpacts(impactRows, top)
  }

  const impactTimelines = selected.map(row => {
    const src = rawImpacts[row.idx] ?? {}
    const stages = Object.fromEntries(hops.map(h => [h.label, row[h.key]]))
    if (!valid(src.impactMs)) {
      return {
        idx: row.idx,
        intent: row.intent,
        impactMs: null,
        windowStartMs: null,
        windowEndMs: null,
        confirmedMs: row.impactToConfirmedPresentedMs,
        stages,
        ...(row.work ? { work: row.work } : {}),
        ...(row.rooms != null ? { rooms: row.rooms } : {}),
        ...(row.patchLen != null ? { patchLen: row.patchLen } : {}),
        eventCount: 0,
        events: [],
      }
    }
    const impactMs = src.impactMs
    const endCandidate = [src.confirmedPresentedMs, src.appliedMs, src.workerDoneMs].find(t => valid(t) && t >= impactMs)
    const endWindowMs = endCandidate ?? (impactMs + 100)
    const windowStartMs = impactMs - windowPadMs
    const windowEndMs = endWindowMs
    const events = timedEvents
      .filter(ev => ev.endMs >= windowStartMs && ev.startMs <= windowEndMs)
      .toSorted((a, b) => a.startMs - b.startMs || a.seq - b.seq)
      .map(ev => ({
        relStartMs: roundMs(ev.startMs - impactMs),
        durMs: roundMs(ev.durMs),
        ph: ev.ph,
        thread: ev.thread,
        cat: ev.cat,
        name: ev.name,
        ...(ev.args ? { args: ev.args } : {}),
      }))
    return {
      idx: row.idx,
      intent: row.intent,
      impactMs: roundMs(impactMs),
      windowStartMs: roundMs(windowStartMs),
      windowEndMs: roundMs(windowEndMs),
      confirmedMs: row.impactToConfirmedPresentedMs,
      stages,
      ...(row.work ? { work: row.work } : {}),
      ...(row.rooms != null ? { rooms: row.rooms } : {}),
      ...(row.patchLen != null ? { patchLen: row.patchLen } : {}),
      eventCount: events.length,
      events,
    }
  })

  return { impactTimelines, warnings }
}

/** Joins selected damage impacts with overlapping trace events from a saved timeline JSON. */
export function correlateImpactTimelines(raw, timeline, options = {}) {
  return analyzeImpactTimelines(raw, timeline, options).impactTimelines
}

const summary = list => {
  const { count, p50Ms, p95Ms, maxMs } = stats(list)
  return { count, p50Ms, p95Ms, maxMs }
}

function buildRecoveryBreakdown(lastImpactMs, postSamples) {
  let forcedFlushesPostImpact = 0
  for (const s of postSamples) forcedFlushesPostImpact += s.forcedFlushes ?? 0
  // Match the recovery loop verbatim: zero-depth action samples do not judge or clear recovery.
  const judged = postSamples.filter(s => !(s.action && !s.supportDepth))
  if (lastImpactMs == null || !judged.length) {
    return {
      lastImpactMs,
      postImpactSamples: postSamples.length,
      postImpactNonZeroSamples: 0,
      supportDrainMs: null,
      owedSimDrainMs: null,
      supportPeakPostImpact: 0,
      owedSimPeakPostImpact: 0,
      forcedFlushesPostImpact,
      dominantChannel: 'none',
      supportTransitionCount: 0,
      supportTransitionsDropped: 0,
      supportReopenings: 0,
      supportTransitions: [],
    }
  }
  let postImpactNonZeroSamples = 0
  let supportPeakPostImpact = 0
  let owedSimPeakPostImpact = 0
  const burning = postSamples.map(s => s.burning).filter(valid)
  let lastSupportNonZero = -1
  let lastOwedNonZero = -1

  for (let i = 0; i < judged.length; i++) {
    const s = judged[i]
    const owed = !s.action ? s.owedSimMs : 0
    if (s.supportDepth > 0 || owed > 0) postImpactNonZeroSamples++
    if (s.supportDepth > 0) {
      lastSupportNonZero = i
      if (s.supportDepth > supportPeakPostImpact) supportPeakPostImpact = s.supportDepth
    }
    if (owed > 0) {
      lastOwedNonZero = i
      if (owed > owedSimPeakPostImpact) owedSimPeakPostImpact = owed
    }
  }

  // Only a simulation step (`!s.action`) can clear either channel, matching `recoveryMs`.
  let supportDrainMs = 0
  if (lastSupportNonZero >= 0) {
    const cleared = judged.slice(lastSupportNonZero + 1).find(s => !s.action && s.supportDepth === 0)
    supportDrainMs = cleared ? cleared.atMs - lastImpactMs : null
  }

  let owedSimDrainMs = 0
  if (lastOwedNonZero >= 0) {
    const cleared = judged.slice(lastOwedNonZero + 1).find(s => !s.action && s.owedSimMs === 0)
    owedSimDrainMs = cleared ? cleared.atMs - lastImpactMs : null
  }

  const supportHad = supportPeakPostImpact > 0
  const owedHad = owedSimPeakPostImpact > 0
  let dominantChannel = 'none'
  if (supportHad && !owedHad) dominantChannel = 'supportDepth'
  else if (!supportHad && owedHad) dominantChannel = 'owedSimMs'
  else if (supportHad && owedHad) {
    if (supportDrainMs === null && owedSimDrainMs === null) dominantChannel = 'both'
    else if (supportDrainMs === null) dominantChannel = 'supportDepth'
    else if (owedSimDrainMs === null) dominantChannel = 'owedSimMs'
    else if (supportDrainMs > owedSimDrainMs) dominantChannel = 'supportDepth'
    else if (owedSimDrainMs > supportDrainMs) dominantChannel = 'owedSimMs'
    else dominantChannel = 'both'
  }

  const allTransitions = []
  let prevSupport = 0
  let sawZeroSupport = false
  let supportReopenings = 0
  let lastRecordedIdx = -1
  const entryOf = (s) => {
    const entry = {
      dtMs: Math.max(0, roundMs(s.atMs - lastImpactMs)),
      supportDepth: s.supportDepth,
      owedSimMs: s.owedSimMs != null ? roundMs(s.owedSimMs) : null,
      forcedFlushes: s.forcedFlushes ?? 0,
      action: s.action ?? null,
    }
    if (valid(s.bodies)) entry.bodies = s.bodies
    if (valid(s.burning)) entry.burning = s.burning
    const stepStats = sanitizeStepStats(s.stepStats)
    if (stepStats) entry.stepStats = stepStats
    return entry
  }
  for (let i = 0; i < judged.length; i++) {
    const s = judged[i]
    if (s.supportDepth !== prevSupport) {
      if (sawZeroSupport && prevSupport === 0 && s.supportDepth > 0) supportReopenings++
      prevSupport = s.supportDepth
      allTransitions.push(entryOf(s))
      lastRecordedIdx = i
    }
    if (s.supportDepth === 0) sawZeroSupport = true
  }
  const lastIdx = judged.length - 1
  if (judged[lastIdx].supportDepth > 0 && lastRecordedIdx !== lastIdx) {
    allTransitions.push(entryOf(judged[lastIdx]))
  }
  const supportTransitionCount = allTransitions.length
  const supportTransitions = supportTransitionCount > MAX_SUPPORT_TRANSITIONS
    ? [...allTransitions.slice(0, HEAD_SUPPORT_TRANSITIONS), ...allTransitions.slice(-TAIL_SUPPORT_TRANSITIONS)]
    : allTransitions
  const supportTransitionsDropped = supportTransitionCount - supportTransitions.length

  return {
    lastImpactMs,
    postImpactSamples: postSamples.length,
    postImpactNonZeroSamples,
    supportDrainMs,
    owedSimDrainMs,
    supportPeakPostImpact,
    owedSimPeakPostImpact: roundMs(owedSimPeakPostImpact),
    forcedFlushesPostImpact,
    dominantChannel,
    supportTransitionCount,
    supportTransitionsDropped,
    supportReopenings,
    supportTransitions,
    ...(burning.length ? { burningPeakPostImpact: burning.reduce((a, b) => Math.max(a, b)), burningAtEnd: burning.at(-1) } : {}),
  }
}

// What opened the queues, grouped. Undefined for a run without --causes, null for one whose core has no ring.
function buildCausalBreakdown({ causalAnomalies, causalAnomaliesDropped }) {
  if (!Array.isArray(causalAnomalies)) return causalAnomalies === null ? null : undefined
  const whole = causalAnomalies.filter(row => ANOMALY_RECORD_FIELDS.every(field => count(row?.[field])))
  return groupAnomalies(whole, count(causalAnomaliesDropped) ? causalAnomaliesDropped : 0)
}

// All timestamps in the raw file are ms on the page performance clock.
// Absence of a prediction is normal. A missing confirmation, worker clock
// or post-impact queue sample can never produce a clean bill of health.
export function analyzeDamageRun(raw, budgets = {}) {
  const { impacts = [], samples = [], demolition, presentationSource } = raw
  const failures = [], missing = [...(raw.errors ?? [])]
  if (!impacts.length) missing.push('no impacts')
  if (demolition && (demolition.fired !== 50 || !(demolition.blasts >= 25) ||
      demolition.blasts !== impacts.length || demolition.inFlight !== 0)) missing.push('incomplete volley or unmatched blasts')
  for (const alert of ['worker_lost', 'paged_stall', 'asleep_unsupported']) {
    if (demolition?.alerts?.includes(alert)) failures.push('demolition reported ' + alert)
  }
  const stages = Object.fromEntries(Object.keys(stagesOf({})).map(key => [key, []])), work = new Map()
  const seen = new Set()
  let last = -Infinity, ready = -Infinity
  for (const row of impacts) {
    const { impactMs, workerPostMs, workerStartMs, replyMs, predictedPresentedMs, confirmedSubmitMs, confirmedPresentedMs } = row
    if (!valid(impactMs)) { missing.push('invalid impact timestamp'); continue }
    if (row.intent != null) {
      if (seen.has(row.intent)) missing.push('duplicate intent ' + row.intent)
      seen.add(row.intent)
    }
    last = Math.max(last, impactMs)
    ready = Math.max(ready, row.appliedMs ?? impactMs)
    for (const [key, ms] of Object.entries(stagesOf(row))) if (ms !== null) stages[key].push(ms)
    for (const [phase, ms] of phasesOf(row.work)) {
      if (!work.has(phase)) work.set(phase, [])
      work.get(phase).push(ms)
    }
    if (workerStartMs < workerPostMs - crossClockSlackMs || confirmedPresentedMs < replyMs ||
        (row.appliedMs != null && (!valid(row.appliedMs) || row.appliedMs < replyMs || row.appliedMs > confirmedPresentedMs)) ||
        (confirmedSubmitMs != null && (!valid(confirmedSubmitMs) || confirmedSubmitMs < row.appliedMs ||
          confirmedSubmitMs < replyMs || confirmedPresentedMs < confirmedSubmitMs)) ||
        (predictedPresentedMs != null && (!valid(predictedPresentedMs) || predictedPresentedMs < impactMs))) {
      missing.push('inconsistent stage timestamps for intent ' + row.intent)
    }
  }
  const metrics = {}
  for (const [key, list] of Object.entries(stages)) {
    if (list.length !== impacts.length && !optionalStages.has(key)) missing.push(key + ': missing ' + (impacts.length - list.length))
    metrics[key] = summary(list)
  }
  for (const [name, key] of [['firstPresented', 'impactToFirstPresentedMs'], ['confirmedPresented', 'impactToConfirmedPresentedMs']]) {
    const bound = { ...limits[name], ...budgets[name] }
    for (const field of ['p95Ms', 'maxMs']) {
      if (!valid(bound[field])) throw Error('invalid ' + name + ' budget')
      if (metrics[key][field] > bound[field]) failures.push(name + ' ' + field + ' exceeds ' + bound[field] + ' ms')
    }
  }
  const recoveryLimit = budgets.recoveryMs ?? limits.recoveryMs
  if (!valid(recoveryLimit)) throw Error('invalid recovery budget')
  let recoveryMs = null, firstDrainMs = null, unresolvedAtEnd = null
  let peakSupportDepth = 0, forcedFlushes = 0, previous = -Infinity
  const postImpactSamples = []
  for (const s of samples) {
    if (!valid(s.atMs) || s.atMs < previous || !count(s.supportDepth) ||
        (s.postedMs != null && (!valid(s.postedMs) || s.postedMs > s.atMs)) ||
        (!s.action && !valid(s.owedSimMs)) || !count(s.forcedFlushes ?? 0)) {
      missing.push('invalid worker sample')
      continue
    }
    previous = s.atMs
    peakSupportDepth = Math.max(peakSupportDepth, s.supportDepth)
    forcedFlushes += s.forcedFlushes ?? 0
    // Exclude a step already in flight when the last crater reached the
    // mover. Wait for both queues to stay empty through the observation.
    if (!Number.isFinite(last) || (s.postedMs ?? s.atMs) < ready) continue
    postImpactSamples.push(s)
    // A blast/release also reports forced work and can reopen the queue,
    // but only a simulation step can tell us the remaining time debt.
    if (s.action && !s.supportDepth) continue
    unresolvedAtEnd = s.supportDepth !== 0 || s.owedSimMs !== 0
    if (unresolvedAtEnd) recoveryMs = null
    else {
      firstDrainMs ??= s.atMs - last
      recoveryMs ??= s.atMs - last
    }
  }
  const recoveryBreakdown = buildRecoveryBreakdown(Number.isFinite(last) ? last : null, postImpactSamples)
  if (unresolvedAtEnd === null) missing.push('no worker sample after the last impact')
  if (unresolvedAtEnd) failures.push('support or simulation backlog unresolved at end')
  if (recoveryMs > recoveryLimit) failures.push('recovery exceeds ' + recoveryLimit + ' ms')
  const causalBreakdown = buildCausalBreakdown(raw)
  const asleepEvents = raw.asleepUnsupported ?? []
  const asleepCount = Math.max(raw.asleepUnsupportedCount ?? 0, asleepEvents.length)
  return { verdict: raw.errors?.length ? 'INCOMPLETE' : failures.length ? 'FAIL' : missing.length ? 'INCOMPLETE' : 'PASS',
    reasons: [...new Set([...failures, ...missing])], presentationSource,
    ...(coreId(raw.coreBuild) ? { coreBuild: raw.coreBuild } : {}),
    impacts: impacts.length, ...metrics, firstDrainMs, recoveryMs, forcedFlushes, peakSupportDepth, unresolvedAtEnd, recoveryBreakdown,
    ...(work.size ? { reactionWorkMs: Object.fromEntries([...work].map(([phase, list]) => [phase, summary(list)])) } : {}),
    ...(asleepCount > 0 ? { asleepUnsupported: { count: asleepCount, events: asleepEvents.slice(0, MAX_ASLEEP_EVENTS) } } : {}),
    ...(causalBreakdown !== undefined ? { causalBreakdown } : {}) }
}

// The page init script installs this module ahead of the original worker.
// Keep the original URL (including the Bay and shared-Wasm switches) for
// worker modules reading location. No server rewriting or production hooks.
function workerProbe(url, fields) {
  Object.defineProperty(self, 'location', { value: new URL(url) })
  const actions = new Set(['blast', 'release', 'cleave', 'combat', 'ball'])
  // One survey can defer an impact for several turns. Count the whole
  // wait from the command's first arrival to its eventual reaction.
  const arrived = new Map()
  let started, core, ring
  self.addEventListener('message', ({ data }) => {
    if (data?.type !== 'paged') return
    started = performance.now()
    for (const c of data.commands) {
      if (c.request?.impact && !arrived.has(c.intent)) arrived.set(c.intent, started)
    }
  })
  // mover.ts only includes step work on slow replies. Read the existing
  // counters even on fast steps, where recovery is most likely to happen.
  const proto = WebAssembly.Instance.prototype
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'exports')
  Object.defineProperty(proto, 'exports', { ...descriptor, get() {
    const exports = descriptor.get.call(this)
    if (exports.bodies_step_stats) {
      core = exports
      if (fields.anomalies && ring !== core) watchCauses()
    }
    return exports
  } })
  // --causes: the core's opt-in ring (page/anomalies.ts), read out and emptied with every message, so that it never
  // fills. A core built before it had one is left alone, and says nothing.
  function watchCauses() {
    ring?.bodies_anomalies_enable(0)
    const hasRing =
      typeof core.bodies_anomalies_enable === 'function' &&
      typeof core.bodies_anomalies_count === 'function' &&
      typeof core.bodies_anomalies_dropped === 'function' &&
      typeof core.bodies_anomalies_ptr === 'function' &&
      typeof core.bodies_anomalies_clear === 'function'
    ring = hasRing ? core : undefined
    ring?.bodies_anomalies_enable(1)
  }
  function takeCauses() {
    const rows = [], n = ring.bodies_anomalies_count()
    let dropped = ring.bodies_anomalies_dropped()
    if (n) {
      const ptr = ring.bodies_anomalies_ptr() >>> 0
      if (ptr) {
        const width = fields.anomalies.length
        const words = new Uint32Array(ring.memory.buffer, ptr, n * width)
        for (let i = 0; i < n; i++) rows.push(Object.fromEntries(fields.anomalies.map((name, k) => [name, words[i * width + k]])))
      } else {
        dropped += n
      }
      ring.bodies_anomalies_clear()
    }
    return { rows, dropped }
  }
  const post = self.postMessage
  self.postMessage = function (message, ...rest) {
    if (message.reactions?.length) {
      const done = performance.now()
      for (const reaction of message.reactions) {
        reaction.perfTurn = [performance.timeOrigin, arrived.get(reaction.intent) ?? started, done]
        arrived.delete(reaction.intent)
      }
    }
    if (core && (message.step || actions.has(message.timing?.kind))) {
      const ptr = core.bodies_step_stats()
      if (ptr) {
        const words = new Uint32Array(core.memory.buffer, ptr >>> 0, fields.length)
        message.perfStep = [words[fields.support], words[fields.forced]]
        let stepStats
        for (const [name, index] of fields.causal) {
          const value = words[index]
          if (value > 0) {
            stepStats ??= {}
            stepStats[name] = value
          }
        }
        if (stepStats) message.perfStepStats = stepStats
      }
    }
    if (ring && message && typeof message === 'object') {
      const causes = takeCauses()
      // An empty answer to a step still says that the ring is there.
      if (causes.rows.length || causes.dropped || message.step) message.perfCauses = causes
    }
    return post.call(this, message, ...rest)
  }
}

function installDamage(probe, fields, maxAsleepEvents, maxCauses) {
  let active = false, debt, shock, causes = null, causesDropped = 0
  const impacts = [], samples = [], asleepUnsupported = [], intents = new Map()
  let asleepUnsupportedCount = 0
  const now = () => performance.now()
  const blob = text => URL.createObjectURL(new Blob([text], { type: 'text/javascript' }))
  // Static imports install the probe before the worker registers listeners
  // and keep startup messages queued until both modules have executed.
  globalThis.Worker = class extends Worker {
    constructor(source, options) {
      const url = new URL(source, location.href)
      if (!/\/(paged-worker|mover)\.(js|ts)$/.test(url.pathname)) {
        super(source, options)
        return
      }
      const hook = blob('(' + probe + ')(' + JSON.stringify(url.href) + ',' + JSON.stringify(fields) + ')')
      const entry = blob('import "' + hook + '"; import ' + JSON.stringify(url.href))
      super(entry, options)
      this.addEventListener('message', ({ data }) => {
        if (!active) return
        const atMs = now()
        if (data.reactions) {
          for (const { intent, perfTurn, work, rooms, patch } of data.reactions) {
            const row = intents.get(intent)
            if (!row || !perfTurn) continue
            const [origin, start, end] = perfTurn, offset = origin - performance.timeOrigin
            Object.assign(row, { workerStartMs: start + offset, workerDoneMs: end + offset, replyMs: atMs })
            if (work && typeof work === 'object') {
              row.work = Object.fromEntries(Object.entries(work).filter(([, ms]) => Number.isFinite(ms)))
            }
            if (Array.isArray(rooms)) row.rooms = rooms.length
            if (patch?.length != null) row.patchLen = patch.length
          }
        }
        if (data.perfCauses) {
          causes ??= []
          const kept = data.perfCauses.rows.slice(0, maxCauses - causes.length)
          causes.push(...kept)
          causesDropped += data.perfCauses.dropped + data.perfCauses.rows.length - kept.length
        }
        // The mover repeats this at most twice a second for as long as a body floats.
        if (data.asleepUnsupported?.count > 0) {
          asleepUnsupportedCount++
          if (asleepUnsupported.length < maxAsleepEvents) asleepUnsupported.push({ atMs, ...data.asleepUnsupported })
        }
        const stepStats = data.perfStepStats && typeof data.perfStepStats === 'object' && !Array.isArray(data.perfStepStats) &&
          Object.keys(data.perfStepStats).length ? data.perfStepStats : null
        if (data.perfStep && !data.step) {
          const [supportDepth, forcedFlushes] = data.perfStep
          const sample = { atMs, action: data.timing.kind, supportDepth, forcedFlushes }
          if (stepStats) sample.stepStats = stepStats
          samples.push(sample)
        }
        if (data.step && this.tick) {
          const [supportDepth, forcedFlushes] = data.perfStep ?? []
          const sample = { ...this.tick, atMs, supportDepth, forcedFlushes }
          if (Number.isFinite(data.burning)) sample.burning = data.burning
          if (Number.isFinite(data.bodies)) sample.bodies = data.bodies
          if (stepStats) sample.stepStats = stepStats
          samples.push(sample)
          this.tick = null
        }
      })
    }
    postMessage(message, ...rest) {
      if (active && message) {
        if (message.combat?.op === 'shockwave') shock = now()
        if (message.type === 'paged') {
          for (const c of message.commands) {
            if (c.request?.impact && intents.has(c.intent)) intents.get(c.intent).workerPostMs = now()
          }
        }
        if (message.tick > 0 && debt !== undefined) {
          this.tick = { postedMs: now(), owedSimMs: debt }
          debt = undefined
        }
      }
      return super.postMessage(message, ...rest)
    }
  }

  globalThis.__damage = { impacts, samples, asleepUnsupported, get asleepUnsupportedCount() { return asleepUnsupportedCount },
    // Null when no worker's core had a ring to read.
    get causalAnomalies() { return causes }, get causalAnomaliesDropped() { return causesDropped }, begin() {
    const { world, me } = globalThis.engine
    const pages = world.paged, edit = world.edit, asked = me.asked
    if (!pages) throw Error('damage latency requires the paged world')
    me.asked = function (owed) {
      debt = owed * 1000
      return asked.call(this, owed)
    }
    world.edit = function (change, hooks) {
      if (!hooks?.request?.impact) return edit.call(this, change, hooks)
      // The rocket sends its shockwave immediately before the crater.
      const row = { impactMs: shock ?? now() }
      shock = undefined
      impacts.push(row)
      return edit.call(this, change, { ...hooks,
        onPredicted(intent, predicted, rolledBack) {
          row.intent = intent
          intents.set(intent, row)
          return hooks.onPredicted?.(intent, predicted, rolledBack)
        },
        receive(reply) {
          const result = hooks.receive(reply)
          if (!reply.refused) row.appliedMs = now()
          return result
        },
      })
    }
    globalThis.__perfFrame = submittedMs => {
      const visible = []
      // A prediction being accepted does not mean it reached a frame.
      if (pages.prediction.gpuApplied && !pages.prediction.dirty) {
        for (const { seq } of pages.prediction.ring) {
          const row = intents.get(seq)
          if (row && row.predictedSubmitMs === undefined) {
            row.predictedSubmitMs = submittedMs
            visible.push([row, 'predictedPresentedMs'])
          }
        }
      }
      for (const row of impacts) {
        if (row.appliedMs !== undefined && row.confirmedSubmitMs === undefined) {
          row.confirmedSubmitMs = submittedMs
          visible.push([row, 'confirmedPresentedMs'])
        }
      }
      // WebGPU does not expose per-frame scanout. Use callback entry time
      // (the rAF animation timestamp can predate submission under load).
      if (visible.length) requestAnimationFrame(() => {
        const presented = now()
        for (const [row, key] of visible) row[key] = presented
      })
    }
    active = true
  } }
}

function stepStatIndex(name) {
  const index = STEP_STATS_FIELDS.indexOf(name)
  if (index < 0) throw Error('unknown StepStats field: ' + name)
  return index
}

export function damageInitScript({ causes = false } = {}) {
  const fields = {
    length: STEP_STATS_FIELDS.length,
    support: stepStatIndex('supportLeft'),
    forced: stepStatIndex('forcedJobs'),
    causal: CAUSAL_STEP_STATS.map(name => [name, stepStatIndex(name)]),
    ...(causes ? { anomalies: ANOMALY_RECORD_FIELDS } : {}),
  }
  return '(' + watchFrames + ')(); (' + installDamage + ')(' + workerProbe + ',' + JSON.stringify(fields) + ',' + MAX_ASLEEP_EVENTS + ',' + MAX_CAUSAL_ANOMALIES + ')'
}

const coreId = build => typeof build?.sha256 === 'string' && /^[0-9a-f]{12}$/.test(build.sha256) ? build.sha256 : null

function checkCore(build, expected) {
  if (expected === undefined) return
  const id = coreId(build)
  if (!id) throw Error('No recorded core ID for --expect-core')
  if (id !== expected) throw Error(`Expected core ${expected}, got ${id}. The live overlay loads engine/page/core.wasm from the checkout. --dist selects the city assets.`)
}

// Hash the startup response before the timed volley. A build folder can
// contain a different core, and the file on disk can change after boot.
export function damageCoreProbe() {
  let pending
  return {
    observe(page, site) {
      const target = new URL('/page/core.wasm', site)
      const capture = response => {
        const url = new URL(response.url())
        if (url.origin !== target.origin || url.pathname !== target.pathname || !response.ok()) return
        page.off('response', capture)
        // The browser may fail before read() runs. Handle the rejection now.
        pending = response.body().then(coreBuildOf).catch(error => ({ error }))
      }
      page.on('response', capture)
    },
    async read(expected) {
      const build = await pending
      if (build?.error) throw build.error
      if (!coreId(build)) throw Error('No identifiable /page/core.wasm response during SF startup')
      checkCore(build, expected)
      return build
    },
  }
}

async function run({ scene = 'drive', dist, recovery = '30', causes = false, 'expect-core': expected }) {
  if (!Number.isFinite(+recovery) || +recovery <= 0) throw Error('--recovery must be positive')
  const probe = damageCoreProbe()
  return withSF({ scene, dist, observePage: probe.observe, init: { content: damageInitScript({ causes }) } }, async ({ page, drive, fire, errors }) => {
    const coreBuild = await probe.read(expected)
    await page.evaluate(() => globalThis.__damage.begin())
    await fire()
    const route = scene === 'drive' ? await drive(30) : null
    // Use the page clock. A drive may end before or well after shot 50.
    await page.waitForFunction(seconds => {
      if (globalThis.__perfGpuErrors().length) return true
      const rocket = engine.combat.state().rocket
      const last = globalThis.__damage.impacts.at(-1)
      return rocket.fired >= 50 && !rocket.inFlight && last && performance.now() - last.impactMs >= seconds * 1000
    }, +recovery, { polling: 100, timeout: (35 + Number(recovery)) * 1000 }).catch(error => {
      if (error.name !== 'TimeoutError') throw error
      errors.push('volley or recovery observation timed out')
    })
    const raw = await page.evaluate(causes => {
      const { fired, blasts, inFlight, alerts } = globalThis.__stopDemolition()
      const { impacts, samples, asleepUnsupported, asleepUnsupportedCount, causalAnomalies, causalAnomaliesDropped } = globalThis.__damage
      return { demolition: { fired, blasts, inFlight, alerts }, impacts, samples, asleepUnsupported, asleepUnsupportedCount,
        ...(causes ? { causalAnomalies, causalAnomaliesDropped } : {}) }
    }, causes)
    return { ...raw, coreBuild, scene, route, errors, presentationSource: 'post-submit-rAF' }
  })
}

const oneDecimal = n => Number.isFinite(n) ? String(Number(n.toFixed(1))) : '-'

function formatImpactTable(rows, top, total) {
  const worst = worstImpacts(rows, top)
  if (!worst.length) return ['', 'No impacts to list']
  const ms = n => n == null ? '-' : n.toFixed(1)
  const phases = [...new Set(worst.flatMap(row => Object.keys(row.work ?? {})))]
  const columns = [
    ['idx', row => row.idx],
    ['intent', row => row.intent ?? '-'],
    ['t(s)', row => row.impactMs == null ? '-' : (row.impactMs / 1000).toFixed(2)],
    ...hops.map(h => [h.label, row => ms(row[h.key])]),
    ['total', row => ms(row.impactToConfirmedPresentedMs)],
    ...phases.map(phase => [phase, row => ms(row.work?.[phase])]),
    ...[['rooms', 'rooms'], ['patch', 'patchLen']].filter(([, key]) => worst.some(row => row[key] != null))
      .map(([title, key]) => [title, row => row[key] ?? '-']),
  ].map(([title, cell]) => [title, ...worst.map(row => String(cell(row)))])
  const widths = columns.map(cells => Math.max(...cells.map(c => c.length)))
  return ['', `Worst ${worst.length} of ${total} impacts by confirmed latency (ms; t is the page clock)`,
    ...[...worst.keys(), worst.length].map(line => '  ' + columns.map((cells, i) => cells[line].padStart(widths[i])).join('  '))]
}

function formatStepStats(stepStats) {
  if (!stepStats || typeof stepStats !== 'object') return '-'
  const parts = []
  for (const [key, label] of STEP_STATS_LABELS) {
    if (Object.hasOwn(stepStats, key) && count(stepStats[key])) {
      parts.push(`${label}=${stepStats[key]}`)
    }
  }
  return parts.length ? parts.join(' ') : '-'
}

function formatTransitionsTable(rb) {
  const rows = rb?.supportTransitions ?? []
  if (!rows.length) return ['', 'No post-impact support transitions.']
  const ms = n => n == null ? '-' : n.toFixed(1)
  const hasBodies = rows.some(row => row.bodies != null)
  const hasBurning = rows.some(row => row.burning != null)
  const hasStepStats = rows.some(row => row.stepStats && Object.keys(row.stepStats).length)
  const columns = [
    { title: 'dt(ms)', cell: row => ms(row.dtMs), align: 'right' },
    { title: 'depth', cell: row => row.supportDepth, align: 'right' },
    { title: 'owed', cell: row => ms(row.owedSimMs), align: 'right' },
    { title: 'flush', cell: row => row.forcedFlushes ?? 0, align: 'right' },
    { title: 'action', cell: row => row.action ?? '-', align: 'right' },
    ...(hasBodies ? [{ title: 'bodies', cell: row => row.bodies ?? '-', align: 'right' }] : []),
    ...(hasBurning ? [{ title: 'burning', cell: row => row.burning ?? '-', align: 'right' }] : []),
    ...(hasStepStats ? [{ title: 'stepStats', cell: row => formatStepStats(row.stepStats), align: 'left' }] : []),
  ].map(col => ({ align: col.align, cells: [col.title, ...rows.map(row => String(col.cell(row)))] }))
  const widths = columns.map(col => Math.max(...col.cells.map(c => c.length)))
  const formatLine = line => '  ' + columns.map((col, i) => {
    const text = col.cells[line]
    if (col.align === 'left') return i === columns.length - 1 ? text : text.padEnd(widths[i])
    return text.padStart(widths[i])
  }).join('  ')
  const total = rb.supportTransitionCount ?? rows.length
  const dropped = rb.supportTransitionsDropped ?? 0
  const header = dropped > 0
    ? `Post-impact support transitions (showing first ${HEAD_SUPPORT_TRANSITIONS} and last ${TAIL_SUPPORT_TRANSITIONS} of ${total}; ${dropped} dropped; dt from last impact)`
    : `Post-impact support transitions (${total} total; dt from last impact)`
  const lines = ['', header, formatLine(0)]
  for (let i = 0; i < rows.length; i++) {
    if (dropped > 0 && i === HEAD_SUPPORT_TRANSITIONS) lines.push(`  ... (${dropped} transitions omitted)`)
    lines.push(formatLine(i + 1))
  }
  return lines
}

function formatCausesTable(breakdown) {
  if (breakdown) return ['', ...formatCauses(breakdown)]
  return ['', breakdown === null
    ? 'No causes: the core this run measured has no ring of causes (bodies_anomalies_*). Build it again and repeat the run.'
    : 'No causes in this raw file: record it with `damage run --causes`.']
}

function formatImpactTimelines(impactTimelines, { allEvents = false, maxEvents = DEFAULT_TIMELINE_MAX_EVENTS } = {}) {
  if (!impactTimelines.length) return ['', 'Impact timelines: no matching impacts.']
  const ms = n => n == null ? '-' : n.toFixed(1)
  const signedMs = n => n == null ? '-' : `${n >= 0 ? '+' : ''}${n.toFixed(1)}`
  const lines = ['', `Impact timeline windows (${impactTimelines.length} ${impactTimelines.length === 1 ? 'impact' : 'impacts'})`]
  for (const it of impactTimelines) {
    const tStr = it.impactMs != null ? (it.impactMs / 1000).toFixed(3) + 's' : 'n/a'
    const totalStr = it.confirmedMs != null ? it.confirmedMs.toFixed(1) + ' ms' : 'unconfirmed'
    const winStr = it.impactMs != null && it.windowStartMs != null && it.windowEndMs != null
      ? `[${signedMs(it.windowStartMs - it.impactMs)}, ${signedMs(it.windowEndMs - it.impactMs)}] ms`
      : 'n/a'
    lines.push('')
    lines.push(`Impact #${it.idx} (intent ${it.intent ?? '-'}, t=${tStr}, total=${totalStr}, window=${winStr}, ${it.eventCount} events)`)
    const stageParts = hops.map(h => `${h.label}=${ms(it.stages?.[h.label])}`)
    const extraParts = []
    if (it.work && Object.keys(it.work).length) {
      extraParts.push('work(' + Object.entries(it.work).map(([k, v]) => `${k}=${ms(v)}`).join(' ') + ')')
    }
    if (it.rooms != null) extraParts.push(`rooms=${it.rooms}`)
    if (it.patchLen != null) extraParts.push(`patch=${it.patchLen}`)
    lines.push(`  stages: ${stageParts.join(' ')}${extraParts.length ? ' | ' + extraParts.join(' ') : ''}`)
    const all = Array.isArray(it.events) ? it.events : []
    if (!all.length) {
      lines.push('  (no overlapping timeline events)')
      continue
    }
    const shown = allEvents ? all : all.slice(0, maxEvents)
    const hasArgs = shown.some(ev => ev.args)
    const columns = [
      { title: 'rel(ms)', align: 'right', cell: ev => signedMs(ev.relStartMs) },
      { title: 'dur(ms)', align: 'right', cell: ev => ev.durMs > 0 ? ev.durMs.toFixed(1) : '-' },
      { title: 'ph', align: 'left', cell: ev => ev.ph ?? '?' },
      { title: 'thread', align: 'left', cell: ev => ev.thread ?? '-' },
      { title: 'cat', align: 'left', cell: ev => ev.cat || '-' },
      { title: 'name', align: 'left', cell: ev => ev.name || '-' },
      ...(hasArgs ? [{ title: 'args', align: 'left', cell: ev => ev.args || '' }] : []),
    ].map(col => ({ align: col.align, cells: [col.title, ...shown.map(ev => String(col.cell(ev)))] }))
    const widths = columns.map(col => Math.max(...col.cells.map(c => c.length)))
    for (let rowIdx = 0; rowIdx <= shown.length; rowIdx++) {
      lines.push('  ' + columns.map((col, i) => {
        const text = col.cells[rowIdx]
        if (col.align === 'left') return i === columns.length - 1 ? text : text.padEnd(widths[i])
        return text.padStart(widths[i])
      }).join('  ').trimEnd())
    }
    if (!allEvents && all.length > shown.length) {
      const omitted = all.length - shown.length
      lines.push(`  ... (${omitted} more ${omitted === 1 ? 'event' : 'events'} omitted; pass --all-events to show all ${all.length})`)
    }
  }
  return lines
}

// The terminal view of a report. --json and --report keep every field.
// `impacts` adds the table of the `top` slowest rows in `r.impactRows`.
// `transitions` adds the post-impact `supportDepth` transitions table.
// `causes` adds the Pareto table of what opened the queues.
// `allEvents` expands per-impact timeline events beyond the default 25-event cap.
export function formatDamageReport(r, { impacts = false, top = DEFAULT_TOP, transitions = false, causes = false, allEvents = false } = {}) {
  const ms = n => Number.isFinite(n) ? Number(n.toFixed(1)) + ' ms' : 'n/a'
  const drain = n => n == null ? 'not drained' : ms(n)
  const latency = (name, m, limit) => `  ${name.padEnd(10)} ${m.count
    ? `p95 ${ms(m.p95Ms)}, max ${ms(m.maxMs)}` : 'no samples'} (limits ${limit.p95Ms} / ${limit.maxMs} ms)`
  const drained = r.recoveryMs != null ? ms(r.recoveryMs) : r.unresolvedAtEnd ? 'not drained at end' : 'n/a'
  const rb = r.recoveryBreakdown
  const reopen = rb?.supportReopenings > 0 ? `, reopenings ${rb.supportReopenings}` : ''
  const burning = rb?.burningPeakPostImpact != null ? `, burning peak ${rb.burningPeakPostImpact} / end ${rb.burningAtEnd}` : ''
  const breakdown = rb && (rb.postImpactNonZeroSamples > 0 || rb.forcedFlushesPostImpact > 0)
    ? [`  ${'breakdown'.padEnd(10)} dominant ${rb.dominantChannel}, support ${drain(rb.supportDrainMs)} (peak ${rb.supportPeakPostImpact}), owedSim ${drain(rb.owedSimDrainMs)} (peak ${ms(rb.owedSimPeakPostImpact)}), forcedFlushes ${rb.forcedFlushesPostImpact}${reopen}${burning}`]
    : []
  const p95max = entries => entries.filter(([, m]) => m?.count).map(([name, m]) => `${name} ${oneDecimal(m.p95Ms)} (${oneDecimal(m.maxMs)})`).join(', ')
  const stages = p95max(hops.map(h => [h.label, r[h.key]]))
  const work = p95max(Object.entries(r.reactionWorkMs ?? {}))
  const asleep = r.asleepUnsupported
  const { atMs, ...details } = asleep?.events[0] ?? {}
  const firstAsleep = atMs == null ? '' : `, first at t ${(atMs / 1000).toFixed(2)} s: ` +
    Object.entries(details).map(([key, value]) => key + ' ' + (Array.isArray(value) ? '[' + value.map(oneDecimal).join(', ') + ']' : value)).join(', ')
  return [
    `${r.verdict}: ${r.impacts} impacts`,
    ...(coreId(r.coreBuild) ? [`  core       ${r.coreBuild.sha256}`] : []),
    latency('first', r.impactToFirstPresentedMs, limits.firstPresented),
    latency('confirmed', r.impactToConfirmedPresentedMs, limits.confirmedPresented),
    `  ${'stages'.padEnd(10)} ${stages ? 'p95 (max) ms: ' + stages : 'no samples'}; forcedFlushes ${r.forcedFlushes}, peakSupportDepth ${r.peakSupportDepth}`,
    ...(work ? [`  ${'work'.padEnd(10)} p95 (max) ms: ${work}`] : []),
    `  ${'recovery'.padEnd(10)} ${drained} (limit ${limits.recoveryMs} ms)`,
    ...breakdown,
    ...(asleep ? [`  ${'asleep'.padEnd(10)} ${asleep.count} unsupported ${asleep.count === 1 ? 'report' : 'reports'}${firstAsleep}`] : []),
    ...r.reasons.map(reason => '  - ' + reason),
    ...(Array.isArray(r.warnings) && r.warnings.length ? ['', ...r.warnings.map(w => 'Warning: ' + w)] : []),
    ...(impacts ? formatImpactTable(r.impactRows ?? [], top, r.impacts) : []),
    ...(Array.isArray(r.impactTimelines) ? formatImpactTimelines(r.impactTimelines, { allEvents }) : []),
    ...(transitions ? formatTransitionsTable(r.recoveryBreakdown) : []),
    ...(causes ? formatCausesTable(r.causalBreakdown) : []),
  ].join('\n')
}

// Use analyze's percentiles where available. Missing measurements must not
// appear as zero-cost work or create spurious improvements against the base.
function distribution(values, metric = stats(values)) {
  if (!metric.count) return { mean: null, p50: null, p95: null, max: null }
  const mean = metric.meanMs ?? values.reduce((sum, n) => sum + n, 0) / metric.count
  return { mean, p50: metric.p50Ms, p95: metric.p95Ms, max: metric.maxMs }
}

const countAbove = (values, limit) => values.length ? values.filter(n => n > limit).length : null

function cadence(gaps) {
  return { n: gaps.length, ...distribution(gaps),
    over25ms: countAbove(gaps, 25), over50ms: countAbove(gaps, 50) }
}

function compareRun({ label, raw }) {
  const report = analyzeDamageRun(raw)
  const hits = (raw.impacts ?? []).filter(row => valid(row.impactMs))
  const stages = hits.map(stagesOf)
  const values = key => stages.map(row => row[key]).filter(valid)
  const confirmed = values('impactToConfirmedPresentedMs')
  const work = key => distribution(hits.map(row => row.work?.[key]).filter(valid), report.reactionWorkMs?.[key])
  const firstImpact = Math.min(...hits.map(row => row.impactMs))
  const lastImpact = report.recoveryBreakdown.lastImpactMs
  const ready = Math.max(...hits.map(row => row.appliedMs ?? row.impactMs))
  const steps = (raw.samples ?? []).filter(s => !s.action)
  const volley = [], post = []
  // A gap belongs to the step that ends it, including across either boundary.
  let previous = null
  for (const { atMs: end } of steps) {
    if (!valid(end) || (previous !== null && end < previous)) continue
    const gap = elapsed(previous, end)
    previous = end
    if (gap === null || end < firstImpact) continue
    if (end <= lastImpact) volley.push(gap)
    else post.push(gap)
  }
  const owed = steps.filter(s => valid(s.owedSimMs) && s.owedSimMs > 0)
  const bodies = distribution(steps.map(s => s.bodies).filter(count))
  return {
    label, verdict: report.verdict, reasons: report.reasons, impacts: report.impacts,
    ...(report.coreBuild ? { coreBuild: report.coreBuild } : {}),
    unconfirmed: report.impacts - confirmed.length, over50ms: confirmed.filter(ms => ms > 50).length,
    confirmed: distribution(confirmed, report.impactToConfirmedPresentedMs),
    first: distribution(values('impactToFirstPresentedMs'), report.impactToFirstPresentedMs),
    hops: Object.fromEntries(hops.map(h => [h.label, distribution(values(h.key), report[h.key])])),
    mutation: work('mutation'), beforeImpact: work('beforeImpact'),
    priorTurnsGt0: countAbove(hits.map(row => row.work?.priorTurns).filter(Number.isFinite), 0),
    patchLen: distribution(hits.map(row => row.patchLen).filter(count)),
    stepCadence: { volley: cadence(volley), post: cadence(post) },
    recoveryMs: report.recoveryMs, owedTotal: owed.length,
    owedPostImpact: owed.filter(s => Number.isFinite(ready) && (s.postedMs ?? s.atMs) >= ready).length,
    owedMaxMs: owed.reduce((peak, s) => Math.max(peak, s.owedSimMs), 0),
    bodiesMean: bodies.mean, bodiesMax: bodies.max,
  }
}

const difference = (value, base) => Number.isFinite(value) && Number.isFinite(base) ? value - base : null

/** Compare every candidate to the same first capture, in input order. */
export function compareDamageRuns(entries) {
  if (entries.length < 2) throw Error('compare requires at least two raw damage runs')
  const runs = entries.map(compareRun)
  const base = runs[0]
  const changes = (a, b, keys = ['p95']) => Object.fromEntries(keys.map(key => [key, difference(a[key], b[key])]))
  const deltas = runs.slice(1).map(run => ({
    label: run.label,
    confirmed: changes(run.confirmed, base.confirmed, ['p50', 'p95', 'max']),
    first: changes(run.first, base.first),
    hops: Object.fromEntries(hops.map(({ label }) => [label, changes(run.hops[label], base.hops[label])])),
    mutation: changes(run.mutation, base.mutation),
    beforeImpact: changes(run.beforeImpact, base.beforeImpact),
    priorTurnsGt0: difference(run.priorTurnsGt0, base.priorTurnsGt0),
    patchLen: changes(run.patchLen, base.patchLen),
    stepCadence: { volley: changes(run.stepCadence.volley, base.stepCadence.volley, ['p50', 'p95', 'over25ms', 'over50ms']) },
    recoveryMs: difference(run.recoveryMs, base.recoveryMs),
  }))
  return { runs, deltas }
}

function compareTable(header, rows) {
  const lines = [header, ...rows].map(row => row.map(String))
  const widths = header.map((_, i) => Math.max(...lines.map(row => row[i].length)))
  return lines.map(row => row.map((cell, i) => i ? cell.padStart(widths[i]) : cell.padEnd(widths[i])).join('  ')).join('\n')
}

export function formatDamageCompare({ runs, deltas }) {
  const showCore = runs.some(r => coreId(r.coreBuild))
  const signed = n => {
    const value = oneDecimal(n)
    return Number(value) > 0 ? '+' + value : value
  }
  const hopRow = (r, delta) => {
    const fmt = delta ? signed : oneDecimal
    return [delta ? 'Δ ' + r.label : r.label, ...hops.map(h => fmt(r.hops[h.label].p95)),
      fmt(r.mutation.p95), fmt(r.beforeImpact.p95), fmt(r.priorTurnsGt0), fmt(r.patchLen.p95)]
  }
  return [
    'Damage latency (ms) · confirmed p50/p95/max · Δ vs ' + runs[0].label,
    compareTable(['run', ...(showCore ? ['core'] : []), 'verdict', 'impacts', 'unconf', 'p50', 'p95', 'max', 'Δp95', '>50ms', 'first p95', 'recovery', 'owed post', 'bodies mean/max'],
      runs.map((r, i) => [r.label, ...(showCore ? [coreId(r.coreBuild) ?? 'unknown'] : []), r.verdict, r.impacts, r.unconfirmed, ...[r.confirmed.p50, r.confirmed.p95, r.confirmed.max].map(oneDecimal),
        signed(deltas[i - 1]?.confirmed.p95), r.over50ms, oneDecimal(r.first.p95), oneDecimal(r.recoveryMs),
        r.owedPostImpact, oneDecimal(r.bodiesMean) + '/' + oneDecimal(r.bodiesMax)])),
    '', 'Hops and worker p95 (ms) · prior>0 counts hits · patchLen in words',
    compareTable(['run', ...hops.map(h => h.label), 'mutation', 'beforeImp', 'prior>0', 'patchLen'],
      runs.flatMap((r, i) => i ? [hopRow(r, false), hopRow(deltas[i - 1], true)] : [hopRow(r, false)])),
    '', 'Step cadence (ms)',
    compareTable(['run', 'volley p50', 'p95', 'max', '>25ms', '>50ms', 'post p50', 'p95', 'max', '>25ms', '>50ms'],
      runs.map(r => [r.label, ...[r.stepCadence.volley, r.stepCadence.post].flatMap(s =>
        [s.p50, s.p95, s.max, s.over25ms, s.over50ms].map(oneDecimal))])),
  ].join('\n')
}

async function save(path, value, indent) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, indent) + '\n')
}

function captureLabels(paths, labels) {
  if (labels !== undefined) {
    const names = labels.split(',').map(s => s.trim())
    if (names.length !== paths.length || names.some(name => !name)) {
      throw Error('--labels needs one non-empty comma-separated label per file')
    }
    if (new Set(names).size !== names.length) throw Error('--labels needs a unique label for each file')
    return names
  }
  const names = paths.map(path => basename(path, '.json') || basename(path))
  const reserved = new Set(names)
  const next = new Map()
  return names.map(name => {
    if (names.indexOf(name) === names.lastIndexOf(name)) return name
    let index = next.get(name) ?? 1
    while (reserved.has(name + '#' + index)) index++
    next.set(name, index + 1)
    return name + '#' + index
  })
}

async function readCapture(path) {
  const text = await readFile(path, 'utf8')
  let raw
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw Error(`Invalid JSON in ${path}: ${err.message}`, { cause: err })
  }
  const records = (rows, key) => Array.isArray(rows) && rows.every(row => row && Object.hasOwn(row, key))
  if (!records(raw?.impacts, 'impactMs') || !records(raw?.samples, 'atMs')) {
    throw Error(`${path} is not a raw damage capture. Use the file saved by run --out.`)
  }
  return raw
}

const usage = `node engine/perf/damage-latency.mjs <command> [--json]
  run [--expect-core ID] [--scene drive|tower|shops] [--dist DIR] [--recovery 30] [--out raw.json] [--report report.json] [--impacts [--top 10]] [--transitions] [--causes]
  analyze raw.json [--expect-core ID] [--report report.json] [--impacts [--top 10]] [--transitions] [--causes]
          [--timeline <timeline.json> [--top 5] [--impact <intentId,...>] [--window-pad-ms <N>] [--all-events]]
  compare <base.json> <cand.json> [more.json...] [--labels a,b,...] [--json]
--dist provides city assets. The live overlay serves the checkout's engine/page/core.wasm.
--expect-core checks the first 12 hex digits of its SHA-256 before firing or
checks the recorded ID with analyze. Older captures have no recorded ID.
compare reads raw captures offline. The first run is the base.
Deltas are candidate - base (negative means faster or fewer).
Labels default to file names. Supply a unique label for each file with --labels.
--out saves the raw events and --report the analyzed report, so one run can
save both. run --out raw.json --json > analysis.json does the same by redirect.
--impacts lists the --top slowest impacts by confirmed latency, hop by hop, and
adds them to the JSON as impactRows. A hit that was never confirmed comes first.
--timeline joins the --top worst (default 5) or --impact filtered impacts with
overlapping events from a saved timeline JSON in [impactMs - pad, endWindowMs]
(--window-pad-ms defaults to 5). Repeat --impact or separate IDs with commas.
The JSON includes impactTimelines. The terminal shows each impact's stages
and up to 25 overlapping events unless --all-events is passed.
--transitions prints the post-impact supportDepth transitions table to the
terminal (including bodies, burning and that single step/action's sparse
StepStats when recorded; --json and --report already include
recoveryBreakdown.supportTransitions).
--causes makes run switch on the core's ring of causes, and prints what opened the
support and wide queues, forced a flush or slept unsupported, by event, cause and
material, the most frequent first (causalBreakdown in the JSON). It covers the
whole run from the first shot. analyze needs a raw file recorded with it.
Hops: post (hit to worker post), qWait (wait for the worker), wTurn (worker
turn), ret (reply to the page), apply (page applies it), toSub (to the canvas
submit), raf (to the next animation frame).
The drive follows Clay St. Recovery is the minimum observation time in
seconds after the last impact. The first rAF after canvas submission is
a presentation estimate. Both latencies must meet p95 <= 50 and max <= 100 ms.
Support and simulation debt must drain within 2000 ms and remain clear.
run and analyze exit 1 for FAIL, 2 for INCOMPLETE.
compare exits 0 regardless of verdict. Invalid input exits 2.`
async function main() {
  const str = { type: 'string' }
  const { values: opts, positionals: args } = parseArgs({ allowPositionals: true, options: {
    dist: str, out: str, report: str, scene: str, recovery: str, top: str, 'expect-core': str,
    labels: str, timeline: str, impact: { ...str, multiple: true }, 'window-pad-ms': str, 'all-events': { type: 'boolean' },
    impacts: { type: 'boolean' }, transitions: { type: 'boolean' }, causes: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (opts.help) return console.log(usage)
  const [command, path] = args
  if (command === 'compare') {
    for (const name of Object.keys(opts)) {
      if (name !== 'labels' && name !== 'json') throw Error(`--${name} is not valid with compare`)
    }
    const paths = args.slice(1)
    if (paths.length < 2) throw Error('compare requires at least two raw damage files')
    const labels = captureLabels(paths, opts.labels)
    const entries = await Promise.all(paths.map(async (path, i) => ({ label: labels[i], raw: await readCapture(path) })))
    const comparison = compareDamageRuns(entries)
    return console.log(opts.json ? JSON.stringify(comparison) : formatDamageCompare(comparison))
  }
  if (opts.labels !== undefined) throw Error('--labels is only valid with compare')
  opts.impact ??= []
  if (opts['expect-core'] !== undefined && !/^[0-9a-f]{12}$/.test(opts['expect-core'])) {
    throw Error('--expect-core needs the first 12 hex digits of the core SHA-256 in lowercase')
  }
  // Check options before a run spends minutes on the GPU. parseArgs already
  // refuses `--report --json`; this also catches `--report=--json`.
  for (const [name, kind] of [['report', 'file'], ['out', 'file'], ['dist', 'folder'], ['timeline', 'file']]) {
    const value = opts[name]
    if (value !== undefined && (!value.trim() || value.startsWith('-'))) {
      throw Error(`--${name} needs a ${kind} path, got ${JSON.stringify(value)}`)
    }
  }
  const hasTimeline = opts.timeline !== undefined
  if (hasTimeline && command !== 'analyze') {
    throw Error('--timeline is only valid with analyze')
  }
  if (!hasTimeline) {
    if (opts.impact.length) throw Error('--impact requires --timeline')
    if (opts['window-pad-ms'] !== undefined) throw Error('--window-pad-ms requires --timeline')
    if (opts['all-events']) throw Error('--all-events requires --timeline')
  }
  const top = opts.top === undefined ? DEFAULT_TOP : Number(opts.top)
  if (opts.top !== undefined && !(/^\d+$/.test(opts.top) && Number.isSafeInteger(top) && top > 0)) {
    throw Error('--top must be a positive integer, got ' + JSON.stringify(opts.top))
  }
  if (opts.top !== undefined && !opts.impacts && !hasTimeline) throw Error('--top needs --impacts or --timeline')
  const timelineTop = opts.top === undefined ? DEFAULT_TIMELINE_TOP : top
  const impactFilter = opts.impact.length ? parseImpactFilter(opts.impact) : null
  const windowPadMs = opts['window-pad-ms'] === undefined ? DEFAULT_WINDOW_PAD_MS : Number(opts['window-pad-ms'])
  if (opts['window-pad-ms'] !== undefined && (!opts['window-pad-ms'].trim() || !Number.isFinite(windowPadMs) || windowPadMs < 0)) {
    throw Error('--window-pad-ms must be a non-negative number, got ' + JSON.stringify(opts['window-pad-ms']))
  }
  if (opts.report !== undefined) {
    const events = command === 'run' ? opts.out : path
    if (events && resolve(events) === resolve(opts.report)) throw Error('--report would overwrite the raw events in ' + events)
    if (hasTimeline && resolve(opts.timeline) === resolve(opts.report)) throw Error('--report would overwrite the timeline in ' + opts.timeline)
  }
  let raw, timeline
  if (command === 'run' && args.length === 1) {
    raw = await run(opts)
    if (opts.out) await save(opts.out, raw)
  } else if (command === 'analyze' && args.length === 2) {
    raw = JSON.parse(await readFile(path, 'utf8'))
    checkCore(raw.coreBuild, opts['expect-core'])
    if (hasTimeline) {
      let timelineText
      try {
        timelineText = await readFile(opts.timeline, 'utf8')
      } catch (err) {
        throw Error(`Cannot read --timeline file ${opts.timeline}: ${err.message}`, { cause: err })
      }
      let parsedTimeline
      try {
        parsedTimeline = JSON.parse(timelineText)
      } catch (err) {
        throw Error(`Invalid JSON in --timeline file ${opts.timeline}: ${err.message}`, { cause: err })
      }
      parseTimelineTrace(parsedTimeline, `--timeline file ${opts.timeline}`)
      timeline = parsedTimeline
    }
  } else throw Error(usage)
  const report = analyzeDamageRun(raw)
  if (opts.impacts) report.impactRows = worstImpacts(buildImpactRows(raw), top)
  if (hasTimeline) {
    const correlated = analyzeImpactTimelines(raw, timeline, {
      top: timelineTop,
      impacts: impactFilter,
      windowPadMs,
    })
    report.impactTimelines = correlated.impactTimelines
    if (correlated.warnings.length) report.warnings = correlated.warnings
  }
  if (opts.report) await save(opts.report, report, 2)
  if (opts.json) console.log(JSON.stringify(report))
  else console.log(formatDamageReport(report, {
    impacts: opts.impacts,
    top,
    transitions: opts.transitions,
    causes: opts.causes,
    allEvents: Boolean(opts['all-events']),
  }))
  process.exitCode = report.verdict === 'PASS' ? 0 : report.verdict === 'FAIL' ? 1 : 2
}

if (import.meta.main) main().catch(error => {
  if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: error.message }))
  else console.error(error.message)
  process.exitCode = 2
})
