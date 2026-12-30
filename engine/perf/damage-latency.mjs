// node engine/perf/damage-latency.mjs run --scene drive --recovery 30 --out raw.json --report analysis.json
// node engine/perf/damage-latency.mjs analyze raw.json --json
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { STEP_STATS_FIELDS } from '../page/step-stats.ts'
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
  const entryOf = (s) => ({
    dtMs: Math.max(0, roundMs(s.atMs - lastImpactMs)),
    supportDepth: s.supportDepth,
    owedSimMs: s.owedSimMs != null ? roundMs(s.owedSimMs) : null,
    forcedFlushes: s.forcedFlushes ?? 0,
    action: s.action ?? null,
  })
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
  }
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
  const stages = { impactToFirstPresentedMs: [], impactToConfirmedPresentedMs: [],
    impactToWorkerPostMs: [], workerTurnMs: [], returnToPageMs: [] }
  const seen = new Set()
  let last = -Infinity, ready = -Infinity
  for (const row of impacts) {
    const { impactMs, workerPostMs, workerStartMs, workerDoneMs, replyMs, predictedPresentedMs, confirmedPresentedMs } = row
    if (!valid(impactMs)) { missing.push('invalid impact timestamp'); continue }
    if (row.intent != null) {
      if (seen.has(row.intent)) missing.push('duplicate intent ' + row.intent)
      seen.add(row.intent)
    }
    last = Math.max(last, impactMs)
    ready = Math.max(ready, row.appliedMs ?? impactMs)
    const delta = (key, from, to, slack = 0) => {
      if (valid(from) && valid(to) && to >= from - slack) stages[key].push(Math.max(0, to - from))
    }
    const first = [predictedPresentedMs, confirmedPresentedMs].filter(valid)
    delta('impactToFirstPresentedMs', impactMs, Math.min(...first))
    delta('impactToConfirmedPresentedMs', impactMs, confirmedPresentedMs)
    delta('impactToWorkerPostMs', impactMs, workerPostMs)
    delta('workerTurnMs', workerStartMs, workerDoneMs)
    delta('returnToPageMs', workerDoneMs, replyMs, crossClockSlackMs)
    if (workerStartMs < workerPostMs - crossClockSlackMs || confirmedPresentedMs < replyMs ||
        (row.appliedMs != null && (!valid(row.appliedMs) || row.appliedMs < replyMs || row.appliedMs > confirmedPresentedMs)) ||
        (predictedPresentedMs != null && (!valid(predictedPresentedMs) || predictedPresentedMs < impactMs))) {
      missing.push('inconsistent stage timestamps for intent ' + row.intent)
    }
  }
  const metrics = {}
  for (const [key, list] of Object.entries(stages)) {
    if (list.length !== impacts.length) missing.push(key + ': missing ' + (impacts.length - list.length))
    const { count, p50Ms, p95Ms, maxMs } = stats(list)
    metrics[key] = { count, p50Ms, p95Ms, maxMs }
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
  return { verdict: raw.errors?.length ? 'INCOMPLETE' : failures.length ? 'FAIL' : missing.length ? 'INCOMPLETE' : 'PASS',
    reasons: [...new Set([...failures, ...missing])], presentationSource,
    impacts: impacts.length, ...metrics, firstDrainMs, recoveryMs, forcedFlushes, peakSupportDepth, unresolvedAtEnd, recoveryBreakdown }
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
  let started, core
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
    if (exports.bodies_step_stats) core = exports
    return exports
  } })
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
      }
    }
    return post.call(this, message, ...rest)
  }
}

function installDamage(probe, fields) {
  let active = false, debt, shock
  const impacts = [], samples = [], intents = new Map()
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
          for (const { intent, perfTurn } of data.reactions) {
            const row = intents.get(intent)
            if (!row || !perfTurn) continue
            const [origin, start, end] = perfTurn, offset = origin - performance.timeOrigin
            Object.assign(row, { workerStartMs: start + offset, workerDoneMs: end + offset, replyMs: atMs })
          }
        }
        if (data.perfStep && !data.step) {
          const [supportDepth, forcedFlushes] = data.perfStep
          samples.push({ atMs, action: data.timing.kind, supportDepth, forcedFlushes })
        }
        if (data.step && this.tick) {
          const [supportDepth, forcedFlushes] = data.perfStep ?? []
          samples.push({ ...this.tick, atMs, supportDepth, forcedFlushes })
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

  globalThis.__damage = { impacts, samples, begin() {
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

export function damageInitScript() {
  const fields = { length: STEP_STATS_FIELDS.length, support: STEP_STATS_FIELDS.indexOf('supportLeft'),
    forced: STEP_STATS_FIELDS.indexOf('forcedJobs') }
  return '(' + watchFrames + ')(); (' + installDamage + ')(' + workerProbe + ',' + JSON.stringify(fields) + ')'
}

async function run({ scene = 'drive', dist, recovery = '30' }) {
  if (!Number.isFinite(+recovery) || +recovery <= 0) throw Error('--recovery must be positive')
  return withSF({ scene, dist, init: { content: damageInitScript() } }, async ({ page, drive, fire, errors }) => {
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
    const raw = await page.evaluate(() => {
      const { fired, blasts, inFlight, alerts } = globalThis.__stopDemolition()
      const { impacts, samples } = globalThis.__damage
      return { demolition: { fired, blasts, inFlight, alerts }, impacts, samples }
    })
    return { ...raw, scene, route, errors, presentationSource: 'post-submit-rAF' }
  })
}

// The terminal view of a report. --json and --report keep every field.
export function formatDamageReport(r) {
  const ms = n => Number.isFinite(n) ? Number(n.toFixed(1)) + ' ms' : 'n/a'
  const drain = n => n == null ? 'not drained' : ms(n)
  const latency = (name, m, limit) => `  ${name.padEnd(10)} ${m.count
    ? `p95 ${ms(m.p95Ms)}, max ${ms(m.maxMs)}` : 'no samples'} (limits ${limit.p95Ms} / ${limit.maxMs} ms)`
  const drained = r.recoveryMs != null ? ms(r.recoveryMs) : r.unresolvedAtEnd ? 'not drained at end' : 'n/a'
  const rb = r.recoveryBreakdown
  const reopen = rb?.supportReopenings > 0 ? `, reopenings ${rb.supportReopenings}` : ''
  const breakdown = rb && (rb.postImpactNonZeroSamples > 0 || rb.forcedFlushesPostImpact > 0)
    ? [`  ${'breakdown'.padEnd(10)} dominant ${rb.dominantChannel}, support ${drain(rb.supportDrainMs)} (peak ${rb.supportPeakPostImpact}), owedSim ${drain(rb.owedSimDrainMs)} (peak ${ms(rb.owedSimPeakPostImpact)}), forcedFlushes ${rb.forcedFlushesPostImpact}${reopen}`]
    : []
  return [
    `${r.verdict}: ${r.impacts} impacts`,
    latency('first', r.impactToFirstPresentedMs, limits.firstPresented),
    latency('confirmed', r.impactToConfirmedPresentedMs, limits.confirmedPresented),
    `  ${'recovery'.padEnd(10)} ${drained} (limit ${limits.recoveryMs} ms)`,
    ...breakdown,
    ...r.reasons.map(reason => '  - ' + reason),
  ].join('\n')
}

async function save(path, value, indent) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, indent) + '\n')
}

const usage = `node engine/perf/damage-latency.mjs <command> [--json]
  run [--scene drive|tower|shops] [--dist DIR] [--recovery 30] [--out raw.json] [--report report.json]
  analyze raw.json [--report report.json]
--out saves the raw events and --report the analyzed report, so one run can
save both. run --out raw.json --json > analysis.json does the same by redirect.
The drive follows Clay St. Recovery is the minimum observation time in
seconds after the last impact. The first rAF after canvas submission is
a presentation estimate. Both latencies must meet p95 <= 50 and max <= 100 ms.
Support and simulation debt must drain within 2000 ms and remain clear.
Exit 1 for FAIL, 2 for INCOMPLETE.`
async function main() {
  const str = { type: 'string' }
  const { values: opts, positionals: args } = parseArgs({ allowPositionals: true, options: {
    dist: str, out: str, report: str, scene: str, recovery: str, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (opts.help) return console.log(usage)
  const [command, path] = args
  // Check paths before a run spends minutes on the GPU.
  if (opts.report !== undefined) {
    if (!opts.report.trim()) throw Error('--report needs a file path')
    const events = command === 'run' ? opts.out : path
    if (events && resolve(events) === resolve(opts.report)) throw Error('--report would overwrite the raw events in ' + events)
  }
  let raw
  if (command === 'run' && args.length === 1) {
    raw = await run(opts)
    if (opts.out) await save(opts.out, raw)
  } else if (command === 'analyze' && args.length === 2) raw = JSON.parse(await readFile(path, 'utf8'))
  else throw Error(usage)
  const report = analyzeDamageRun(raw)
  if (opts.report) await save(opts.report, report, 2)
  if (opts.json) console.log(JSON.stringify(report))
  else console.log(formatDamageReport(report))
  process.exitCode = report.verdict === 'PASS' ? 0 : report.verdict === 'FAIL' ? 1 : 2
}

if (import.meta.main) main().catch(error => {
  if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: error.message }))
  else console.error(error.message)
  process.exitCode = 2
})
