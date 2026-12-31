// The A/B gate's rules (#2862): the named presets, which captures count, the paired verdict and the scoreboard.
// Pure functions of play-gate.mjs (or demolition-memory.mjs) JSON; ab.mjs runs the captures.
//
// A capture's own timing verdict is never an exclusion reason: a slow run is a result. A run is excluded only when it
// is not a measure of the same work (car held up, rockets missing, GPU shared), and it stays in the output with why.

export const MAX_BLOCKED_S = 1.0
export const MAX_DISTANCE_DRIFT_M = 15
export const MIN_CLAY_DISTANCE_M = 240
export const MAX_DURATION_DRIFT = 0.10
export const ROCKETS = 50
/** One-sided exact sign test: three pairs of three (0.125) is the least that counts. */
export const SIGN_P_MAX = 0.125
export const WORST_GAP_REGRESSION = 0.20
/** One missed refresh (16.8 → 33.4 ms at 60 Hz) is not a freeze: the worst gap vetoes only over this. */
export const WORST_GAP_FLOOR_MS = 40

/**
 * `minImprove`: what the paired median must gain ({abs} in the metric's unit, or {rel} of the base median).
 * `noise`: how much worse a single pair may read,
 * and the least a relative gain may be. `belowThreshold`: what a small gain means: a shader change under
 * 0.4 ms is not worth keeping (#2646), while few fewer late gaps may only be too few pairs.
 */
export const METRICS = Object.freeze({
  lateGaps: { label: 'late gaps', unit: '', minImprove: { rel: 0.10 }, noise: 3, belowThreshold: 'INCONCLUSIVE' },
  excessMs: { label: 'excess over the frame budget (ms, whole refreshes)', unit: 'ms', minImprove: { rel: 0.10 }, noise: 100, belowThreshold: 'INCONCLUSIVE' },
  gpuMedianMs: { label: 'median GPU time (ms)', unit: 'ms', minImprove: { abs: 0.4 }, noise: 0.2, belowThreshold: 'REJECT' },
  peakMiB: { label: 'peak memory (MiB)', unit: 'MiB', minImprove: { abs: 25 }, noise: 50, belowThreshold: 'INCONCLUSIVE' },
})

export const GUARDRAILS = Object.freeze(['worstGapMs', 'p95GapMs', 'p99GapMs', 'lateCompiles', 'coldDraws'])
const GUARD_LABELS = { worstGapMs: 'worst gap (ms)', p95GapMs: 'p95 gap (ms)', p99GapMs: 'p99 gap (ms)', lateCompiles: 'pipeline compiles in play', coldDraws: 'cold draws' }

const PLAY = 'test/play-gate.mjs'
const MEMORY = 'test/demolition-memory.mjs'
const drive = (profile) => ['--profile', profile, '--prefs', 'ultra', '--route', 'clay', '--hour', '13', '--seconds', '45', '--seed', '1']
const stand = (scene) => ['--profile', 'desktop', '--prefs', 'ultra', '--demolition', scene, '--hour', '13', '--seconds', '45', '--seed', '1']
const FIRE = ['--demolition', 'drive']
const valueOf = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null)

function preset(name, description, { script = PLAY, args, metric = 'lateGaps', target, targetText, route = null, rockets = false, fixedScale = false, budget = null }) {
  return Object.freeze({
    name, description, script, args: Object.freeze(args), metric,
    target: Object.freeze({ value: target, text: targetText, ...(budget ? { budget } : {}) }),
    validity: Object.freeze({
      profile: valueOf(args, '--profile'), scene: valueOf(args, '--demolition') ?? valueOf(args, '--scene'),
      route, rockets: rockets ? ROCKETS : 0, fixedScale,
      maxBlockedS: route ? MAX_BLOCKED_S : null, maxDistanceDriftM: route ? MAX_DISTANCE_DRIFT_M : null,
      minDistanceM: route === 'clay' ? MIN_CLAY_DISTANCE_M : null, exclusiveGpu: true,
    }),
    minPairs: 3,
  })
}

export const PRESETS = Object.freeze(Object.fromEntries([
  preset('clay-calm', 'Clay St drive, calm', { args: drive('desktop'), route: 'clay', target: 0, targetText: '0 gaps >25 ms' }),
  preset('clay-fire', 'Clay St drive with 50 rockets', { args: [...drive('desktop'), ...FIRE], route: 'clay', rockets: true, target: 0, targetText: '0 gaps >25 ms, 50/50 shots/blasts' }),
  preset('clay-fire-fixed', 'clay-fire at render scale 1, no shedding', { args: [...drive('desktop'), ...FIRE, '--query', 'scale=1'], route: 'clay', rockets: true, fixedScale: true, target: 0, targetText: '0 gaps >25 ms, no shedding' }),
  preset('owner-82', "the owner's screen, Ultra held to 90 (82 fps)", { args: ['--profile', 'owner', '--prefs', 'ultra', '--route', 'clay', '--hour', '13', '--seconds', '45', '--limit', '90', '--seed', '1'], route: 'clay', target: 0, targetText: 'steady 82 fps / 12.20 ms' }),
  preset('wide-calm', 'Clay St on the ultrawide window, calm', { args: drive('desktop-ultrawide'), route: 'clay', metric: 'gpuMedianMs', target: 12.2, targetText: '≤12.20 ms GPU' }),
  preset('wide-fire', 'wide-calm with 50 rockets', { args: [...drive('desktop-ultrawide'), ...FIRE], route: 'clay', rockets: true, metric: 'gpuMedianMs', target: 12.2, targetText: '≤12.20 ms GPU' }),
  preset('tower-fire', 'standing, 50 rockets into the Market St tower', { args: stand('tower'), rockets: true, target: 0, targetText: '0 gaps >25 ms' }),
  preset('shops-fire', 'standing, 50 rockets into the Mission shops', { args: stand('shops'), rockets: true, target: 0, targetText: '0 gaps >25 ms' }),
  // Memory needs the worker heaps and Wasm memories, which play-gate does not sample: its companion harness does.
  preset('phone-tower', 'phone-tier memory, tower volley and 30 s after (desktop emulation)', { script: MEMORY, args: ['--scene', 'tower'], rockets: true, metric: 'peakMiB', target: 1640, budget: 1200, targetText: '<1640 MiB (project budget <1200 MiB)' }),
  preset('phone-shops', 'phone-tier memory, Mission shops volley and 30 s after (desktop emulation)', { script: MEMORY, args: ['--scene', 'shops'], rockets: true, metric: 'peakMiB', target: 1640, budget: 1200, targetText: '<1640 MiB (project budget <1200 MiB)' }),
].map((p) => [p.name, p])))

export function getPreset(name) {
  const p = Object.hasOwn(PRESETS, name) ? PRESETS[name] : null
  if (!p) throw new Error(`unknown preset "${name}": one of ${Object.keys(PRESETS).join(', ')}`)
  return p
}

export function getMetric(name) {
  if (!Object.hasOwn(METRICS, name)) throw new Error(`unknown metric "${name}": one of ${Object.keys(METRICS).join(', ')}`)
  return METRICS[name]
}

export const isUrl = (s) => /^https?:\/\//i.test(s)

/** The harness's arguments for one capture of `source` (a built dist folder, or a deployed URL). */
export function captureArgs(p, source, jsonFile) {
  if (p.script === MEMORY) {
    if (isUrl(source)) throw new Error(`${p.name} reads a built dist folder, not the URL ${source}: build one with node engine/sf/build.ts --fast --out <dir>`)
    return [p.script, ...p.args, '--dist', source, '--json', jsonFile]
  }
  return [p.script, ...p.args, ...(isUrl(source) ? ['--url', source] : ['--built', '--dist', source]), '--json', jsonFile]
}

/** Strictly alternating AB, BA, AB, ... by attempt, so warm-up and drift fall on both builds alike. */
export function schedule(attempts) {
  return Array.from({ length: attempts }, (_, i) => ({ attempt: i + 1, order: i % 2 ? 'BA' : 'AB', sides: i % 2 ? ['cand', 'base'] : ['base', 'cand'] }))
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const round = (n, places = 3) => Math.round(n * 10 ** places) / 10 ** places
export function median(xs) {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b), mid = s.length >> 1
  return s.length % 2 ? s[mid] : round((s[mid - 1] + s[mid]) / 2)
}

/** What one capture measured; a field is null where the capture does not say. */
export function extractMetrics(capture) {
  const c = capture ?? {}
  if (c.rows) {
    const peak = num(c.rows.totalBytes?.most)
    return { peakMiB: peak === null ? null : round(peak / 1048576, 2) }
  }
  const s = c.summary ?? {}, histogram = c.pace?.gapsInRefreshes, refreshMs = num(c.pace?.refreshMs)
  // At 60 Hz a gap of two refreshes or more is one over 25 ms. play-gate keeps the histogram, not every gap.
  const at60 = histogram && refreshMs >= 16 && refreshMs <= 17.5
  const bins = histogram ? Object.entries(histogram).map(([k, n]) => [Number(k), n]) : []
  // The owner preset aims at 82, two refreshes of the 165 Hz screen; the others at one.
  const budget = c.profile === 'owner' ? 2 : 1
  const lock82 = c.screen?.locks?.find((l) => l.refreshes === 2)
  let lateGaps = null
  if (c.profile === 'owner') lateGaps = lock82 ? Math.round(lock82.late * c.screen.facts.frames) : null
  else if (c.demolition?.limitMs === 25) lateGaps = num(c.demolition.over)
  else if (at60) lateGaps = bins.reduce((t, [k, n]) => t + (k >= 2 ? n : 0), 0)
  const gpu = (c.samples ?? []).map((x) => {
    const passes = num(x?.passes?.totalGpuMs)
    return passes !== null && passes > 0 ? passes : num(x?.gpuMs)
  }).filter((v) => v !== null && v > 0)
  // As play-verdict.mjs judges compiles: started counts the idle, failed and unfinished ones the late count misses.
  const late = num(c.pipelines?.latePipelineCompiles), started = num(c.pipelines?.playCompilesStarted)
  return {
    lateGaps,
    excessMs: histogram && refreshMs ? round(bins.reduce((t, [k, n]) => t + Math.max(0, k - budget) * n * refreshMs, 0), 1) : null,
    gpuMedianMs: median(gpu),
    worstGapMs: num(s.worstGapMs), p95GapMs: num(s.gapP95Ms), p99GapMs: num(s.gapP99Ms),
    lateCompiles: late === null && started === null ? null : Math.max(late ?? 0, started ?? 0),
    // The recorder leaves coldDraws out when there were none.
    coldDraws: c.recorder ? (num(c.recorder.coldDraws) ?? 0) : null,
    fps: num(c.screen?.facts?.fps),
  }
}

/** A finite reading of zero or more: a negative time, count or size is no reading. */
const reading = (v) => (num(v) !== null && v >= 0 ? v : null)
const UNSAFE_KEYS = ['__proto__', 'constructor', 'prototype']

/** What a capture says about why it was slow; shown beside the verdict and never judged. Null when it says none of it. */
export function extractDiagnostics(capture) {
  const d = capture?.demolition, impacts = d?.paged?.impacts
  const counts = new Map()
  for (const name of Array.isArray(d?.alerts) ? d.alerts : []) {
    const key = typeof name === 'string' ? name.trim() : ''
    if (key && !UNSAFE_KEYS.includes(key)) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  let peak = null
  for (const s of Array.isArray(d?.samples) ? d.samples : []) {
    const js = reading(s?.js)
    if (js !== null && (peak === null || js > peak)) peak = js
  }
  // The governor lowers the render scale and sheds quality steps to hold the frame rate, which hides GPU time.
  let minScale = null, maxShed = null
  const governed = (scale, shed) => {
    const s = reading(scale), q = reading(shed)
    if (s !== null && (minScale === null || s < minScale)) minScale = s
    if (q !== null && (maxShed === null || q > maxShed)) maxShed = q
  }
  for (const s of Array.isArray(capture?.samples) ? capture.samples : []) governed(s?.scale, s?.governor?.shed)
  governed(capture?.governor?.scale, capture?.governor?.shed)
  const wall = reading(impacts?.wall)
  const out = {
    alerts: counts.size ? Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : null,
    impactWallMs: wall === null ? null : round(wall, 1),
    impactMasks: reading(impacts?.masks),
    jsPeakMiB: peak === null ? null : round(peak / 1048576, 1),
    minScale: minScale === null ? null : round(minScale, 3),
    maxShed: maxShed === null ? null : round(maxShed, 3),
  }
  return Object.values(out).some((v) => v !== null) ? out : null
}

/** The facts two runs must share to be a pair. */
function workOf(c) {
  const volley = c.volley ?? c.demolition
  return {
    distanceM: num(c.chase?.distM), durationS: num(c.summary?.durationS), shots: num(volley?.fired), blasts: num(volley?.blasts),
    commit: /commit ([0-9a-f]+)/.exec(c.site ?? '')?.[1] ?? null, canvas: c.device?.canvas?.join('x') ?? null, steady: c.screen?.steady ?? null,
  }
}

/** Whether a capture is a measure of the preset's work at all. Judges no timing and changes nothing in the capture. */
export function evaluateRunValidity(capture, p, { metric = p.metric, sharedGpu = false, exitCode = null } = {}) {
  const reasons = []
  const add = (code, detail) => reasons.push(detail ? `${code}: ${detail}` : code)
  // play-gate writes its JSON and only then exits 3 on a refused GPU command or a gap from outside the window: the
  // exit code is the one place that says so. 0 and 1 are verdicts, 2 is a void run the capture explains.
  if (p.script === PLAY && exitCode !== null && ![0, 1, 2].includes(exitCode)) add('harness-failed', `play-gate exited ${exitCode}: GPU error or nothing judged`)
  if (!capture) return { valid: false, exclusionReasons: ['no-capture: the harness wrote no JSON', ...reasons], metrics: {}, work: {}, diagnostics: null }
  const v = p.validity, metrics = extractMetrics(capture), work = workOf(capture)
  const voided = capture.verdict?.void
  if (sharedGpu || capture.sharedGpu === true || capture.contended?.length) add('shared-gpu', capture.contended?.join('; '))
  // play-gate's fault record sets `void: true` and puts the reason in voidReason; a route's void is the reason itself.
  else if (voided) add('void', typeof voided === 'string' ? voided : capture.verdict?.voidReason)
  if (capture.pageErrors?.length) add('page-error', String(capture.pageErrors[0]).slice(0, 160))
  if (p.script === MEMORY) {
    const failed = capture.verdict?.failures?.find((f) => /page errors|kept drawing/.test(f))
    if (failed) add('page-error', failed.slice(0, 160))
  }
  if (capture.traced || capture.census || capture.ablation || capture.off || capture.recorded) add('diagnostic-run')
  if (v.profile && capture.profile !== v.profile) add('preset-mismatch', `profile ${capture.profile}, not ${v.profile}`)
  if (v.route && capture.route?.name !== v.route) add('preset-mismatch', `route ${capture.route?.name ?? 'none'}, not ${v.route}`)
  const scene = (p.script === MEMORY ? capture.scene : capture.demolition?.scene) ?? null
  if (scene !== v.scene) add('preset-mismatch', `demolition ${scene ?? 'none'}, not ${v.scene ?? 'none'}`)
  if (v.route) {
    const d = capture.chase
    if (!d) add('route-unfinished', 'no drive in the capture')
    else {
      if (d.blockedS > v.maxBlockedS) add('blocked', `${d.blockedS} s held up`)
      if (d.reversals > 0 || d.unsticks > 0) add('reversed', `${d.reversals ?? 0} reversals, ${d.unsticks ?? 0} unsticks`)
      if (d.leftCar || d.error || d.arrivedAtS === null || d.arrivedAtS === undefined) add('route-unfinished', d.error ?? (d.leftCar ? 'car lost' : 'did not arrive'))
      if (v.minDistanceM && !(d.distM >= v.minDistanceM)) add('short-distance', `${d.distM} m, under ${v.minDistanceM}`)
    }
  }
  if (v.rockets && (work.shots !== v.rockets || work.blasts !== v.rockets)) add('shot-mismatch', `${work.shots}/${work.blasts} shots/blasts, not ${v.rockets}/${v.rockets}`)
  if (v.fixedScale) {
    const seen = [...(capture.samples ?? []), { scale: capture.governor?.scale, governor: capture.governor }]
    if (seen.some((x) => num(x?.scale) !== null && x.scale < 0.9999)) add('scale-mismatch', 'the render scale left 1')
    if (seen.some((x) => x?.governor?.shed > 0)) add('shed-mismatch', 'quality steps were shed')
  }
  if (num(metrics[metric]) === null) add('missing-metric', metric)
  return { valid: !reasons.length, exclusionReasons: reasons, metrics, work, diagnostics: extractDiagnostics(capture) }
}

/** Why two individually judged runs are still not a pair, beside their own reasons. */
export function evaluatePair(base, cand, p) {
  const reasons = [...base.exclusionReasons.map((r) => `base ${r}`), ...cand.exclusionReasons.map((r) => `cand ${r}`)]
  const a = base.work ?? {}, b = cand.work ?? {}
  if (p.validity.route) {
    if (num(a.distanceM) !== null && num(b.distanceM) !== null && Math.abs(a.distanceM - b.distanceM) > p.validity.maxDistanceDriftM) reasons.push(`distance-drift: ${a.distanceM} m against ${b.distanceM} m`)
    if (a.durationS > 0 && b.durationS > 0 && Math.max(a.durationS, b.durationS) / Math.min(a.durationS, b.durationS) - 1 > MAX_DURATION_DRIFT) reasons.push(`duration-drift: ${a.durationS} s against ${b.durationS} s`)
  }
  if (p.validity.rockets && (a.shots !== b.shots || a.blasts !== b.blasts)) reasons.push(`shot-mismatch: ${a.shots}/${a.blasts} against ${b.shots}/${b.blasts}`)
  if (a.canvas && b.canvas && a.canvas !== b.canvas) reasons.push(`canvas-mismatch: ${a.canvas} against ${b.canvas}`)
  return { valid: !reasons.length, exclusionReasons: reasons }
}

/** Judges `{ pair, order, base, cand }` rows whose runs carry `capture` (or what `evaluateRunValidity` returned). */
export function buildPairs(rows, p, options = {}) {
  return rows.map((row) => {
    const judge = (run) => {
      if (!run) return { valid: false, exclusionReasons: ['no-capture: this side did not run'], metrics: {}, work: {}, diagnostics: null }
      if (run.capture !== undefined) {
        const { capture, ...rest } = run
        return { ...rest, ...evaluateRunValidity(capture, p, { ...options, sharedGpu: run.sharedGpu, exitCode: run.exitCode }) }
      }
      return { ...run, exclusionReasons: run.exclusionReasons ?? [], metrics: run.metrics ?? {}, work: run.work ?? {}, diagnostics: run.diagnostics ?? null }
    }
    const base = judge(row.base), cand = judge(row.cand)
    return { pair: row.pair, order: row.order, base, cand, ...evaluatePair(base, cand, p) }
  })
}

const choose = (n, k) => { let c = 1; for (let i = 0; i < k; i++) c = (c * (n - i)) / (i + 1); return c }
/** Exact chance of at least `wins` of `n` fair coins. */
export function signP(wins, n) {
  let p = 0
  for (let k = wins; k <= n; k++) p += choose(n, k)
  return n ? round(p / 2 ** n, 5) : 1
}

/** Lower is better for every metric here: a negative delta is a win. */
export function pairedStats(pairs, key) {
  const both = pairs.filter((x) => num(x.base.metrics[key]) !== null && num(x.cand.metrics[key]) !== null)
  const base = both.map((x) => x.base.metrics[key]), cand = both.map((x) => x.cand.metrics[key])
  const deltas = cand.map((v, i) => round(v - base[i]))
  const wins = deltas.filter((d) => d < 0).length, losses = deltas.filter((d) => d > 0).length
  const spread = (xs) => (xs.length ? { median: median(xs), min: Math.min(...xs), max: Math.max(...xs) } : null)
  return { pairs: both.length, deltas, medianDelta: median(deltas), minDelta: deltas.length ? Math.min(...deltas) : null, maxDelta: deltas.length ? Math.max(...deltas) : null, wins, ties: deltas.length - wins - losses, losses, pSign: signP(wins, wins + losses), base: spread(base), cand: spread(cand) }
}

const CRASHED = /^(no-capture|page-error|harness-failed)/

function guardrailVetoes(pairs, valid, stats) {
  const vetoes = []
  // A late compile counts even in an excluded run: it is the build's own, whatever the car did.
  const late = pairs.filter((x) => x.cand.metrics.lateCompiles > 0)
  if (late.length) vetoes.push(`lateCompiles: the candidate compiled ${Math.max(...late.map((x) => x.cand.metrics.lateCompiles))} pipelines in play (pairs ${late.map((x) => x.pair).join(', ')})`)
  if (!valid.length) return vetoes
  for (const key of ['worstGapMs', 'p95GapMs', 'p99GapMs']) {
    const s = stats[key]
    if (!s.base) continue
    // The worst gap is judged at the worst run as well as at the median, so one freeze is not averaged away.
    for (const at of key === 'worstGapMs' ? ['median', 'max'] : ['median']) {
      if (key === 'worstGapMs' && s.cand[at] <= WORST_GAP_FLOOR_MS) continue
      if (s.cand[at] > s.base[at] * (1 + WORST_GAP_REGRESSION)) vetoes.push(`${key}: ${at} ${s.base[at]} → ${s.cand[at]} ms, over ${WORST_GAP_REGRESSION * 100}% worse`)
    }
  }
  const cold = stats.coldDraws
  // A run reads 0 to 3 cold draws on the same build (#2855): one more is noise, two more at the median is not.
  if (cold.base && cold.cand.median > cold.base.median + 1) vetoes.push(`coldDraws: median ${cold.base.median} → ${cold.cand.median}`)
  return vetoes
}

const NEXT = {
  SHIP: 'Merge the candidate, and keep scoreboard.md with the change.',
  REJECT: 'Do not merge. Read the guardrails and the losing pairs, change the candidate and run the gate again.',
  INCONCLUSIVE: 'Run more pairs (--pairs 5 --max-attempts 10) on an idle GPU, or read the exclusion reasons if pairs were lost.',
}

/** The verdict over pairs from `buildPairs`: SHIP, REJECT or INCONCLUSIVE, with why. */
export function judgePairedSeries(pairs, p, { metric = p.metric, minPairs = p.minPairs } = {}) {
  const rule = getMetric(metric)
  const valid = pairs.filter((x) => x.valid)
  const stats = Object.fromEntries([...new Set([metric, ...(p.script === MEMORY ? [] : [...Object.keys(METRICS), ...GUARDRAILS])])].map((k) => [k, pairedStats(valid, k)]))
  const s = stats[metric]
  const vetoes = guardrailVetoes(pairs, valid, p.script === MEMORY ? Object.fromEntries(GUARDRAILS.map((k) => [k, pairedStats([], k)])) : stats)
  const crashes = (side) => pairs.filter((x) => x[side].exclusionReasons.some((r) => CRASHED.test(r))).length
  const extraCrashes = crashes('cand') - crashes('base')
  if (extraCrashes >= 2) vetoes.push(`crashes: the candidate failed to give a clean capture ${extraCrashes} more times than the base`)

  // A share of a small count is under one pair's noise: a gain must clear both.
  const threshold = rule.minImprove.abs ?? round(Math.max(rule.noise, rule.minImprove.rel * (s.base?.median ?? 0)))
  const improvement = s.medianDelta === null ? null : round(-s.medianDelta)
  const reasons = []
  let verdict = 'INCONCLUSIVE'
  if (vetoes.length) { verdict = 'REJECT'; reasons.push(...vetoes) }
  else if (s.pairs < minPairs) reasons.push(`only ${s.pairs} valid pairs of the ${minPairs} needed (${pairs.length - valid.length} excluded)`)
  else {
    const regressed = s.deltas.filter((d) => d > rule.noise).length
    // Worse by more than one pair's noise (and, for a share of the base, by that share): a calm drive's 0 → 2 is not.
    if (-improvement > Math.max(rule.noise, rule.minImprove.rel ? threshold : 0)) {
      verdict = 'REJECT'
      reasons.push(`${metric} got worse: paired median +${-improvement} ${rule.unit}`.trim())
    } else if (improvement > 0 && improvement >= threshold) {
      if (regressed) reasons.push(`${regressed} pair(s) worse by more than the noise (${rule.noise})`)
      else if (s.pSign > SIGN_P_MAX) reasons.push(`sign test p=${s.pSign} (${s.wins} wins, ${s.losses} losses), over ${SIGN_P_MAX}`)
      else if (extraCrashes > 0) reasons.push('the candidate crashed or threw once more often than the base')
      else { verdict = 'SHIP'; reasons.push(`${metric} paired median better by ${improvement} (needs ${threshold}), ${s.wins}/${s.pairs} pairs won, no guardrail regressed`) }
    } else {
      verdict = rule.belowThreshold
      // Only a count already at zero has nothing to gain; a time or a size under its target can still be made smaller.
      const atTarget = metric === p.metric && p.target.value === 0 && s.base.max <= 0 && s.cand.max <= 0
      if (atTarget) verdict = 'INCONCLUSIVE'
      reasons.push(atTarget ? 'both builds are at the target in every valid run: nothing to gain, and no guardrail regressed' : `${metric} paired median gain ${improvement} is under the ${threshold} needed`)
    }
  }
  return { verdict, reasons, recommendedNextAction: NEXT[verdict], metric, threshold, improvement, validPairs: valid.length, excludedPairs: pairs.length - valid.length, stats }
}

const dash = '—'
const fmt = (v) => (v === null || v === undefined ? dash : String(round(v, 2)))
/** The lowest render scale and the most quality steps shed. The scale moves in steps of 0.025, so it keeps three places. */
const governorCell = (d) => {
  const [scale, shed] = [reading(d?.minScale), reading(d?.maxShed)].map((v) => (v === null ? dash : String(round(v, 3))))
  return scale === dash && shed === dash ? dash : `${scale} / ${shed}`
}
const cell = (spread, n) => (spread ? (n < 2 ? `${fmt(spread.median)}†` : `${fmt(spread.median)} (${fmt(spread.min)}–${fmt(spread.max)})`) : dash)
/** A matched.json may hold anything under `alerts`: only a plain record of counts is listed. */
const alertList = (alerts) => (alerts && typeof alerts === 'object' && !Array.isArray(alerts)
  ? Object.entries(alerts).map(([name, n]) => (n > 1 ? `${name}×${n}` : name)).join(', ') : '') || dash

/**
 * `scoreboard.json` and `scoreboard.md`. `original` is an earlier scoreboard.json: its "Original baseline" column (or,
 * the first time, its "Previous main") is carried forward. `verbose` adds each capture's duration and diagnostics to
 * the markdown; the JSON always has them.
 */
export function buildScoreboard({ preset: p, pairs, judgement, base = '', cand = '', original = null, verbose = false }) {
  const n = judgement.validPairs
  const before = new Map((original?.rows ?? []).map((r) => [r.key, r.originalBaseline !== dash ? r.originalBaseline : r.previousMain]))
  const keys = [judgement.metric, ...(p.script === MEMORY ? [] : [...Object.keys(METRICS).filter((k) => k !== judgement.metric && k !== 'peakMiB'), ...GUARDRAILS])]
  const rows = keys.map((key) => {
    const s = judgement.stats[key], primary = key === judgement.metric
    const target = primary && key === p.metric ? p.target.value : key === 'lateCompiles' ? 0 : null
    let remaining = dash
    if (target !== null && s.cand) {
      const short = (v) => fmt(Math.max(0, v - target))
      remaining = key === 'peakMiB'
        ? (s.cand.max < target ? `${fmt(target - s.cand.max)} headroom at worst` : `+${fmt(s.cand.max - target)} at worst`)
        : `${short(s.cand.median)} median, ${short(s.cand.max)} at worst`
    }
    return {
      key, metric: `${p.name}, ${METRICS[key]?.label ?? GUARD_LABELS[key]}`,
      originalBaseline: before.get(key) ?? dash, previousMain: cell(s.base, s.pairs), candidate: cell(s.cand, s.pairs),
      target: primary && key === p.metric ? p.target.text : target === 0 ? '0' : 'track', remainingGap: remaining,
    }
  })
  // 82 is held or it is not: said beside the late frames, at the frame rate each run read.
  if (p.name === 'owner-82') {
    const valid = pairs.filter((x) => x.valid), s = pairedStats(valid, 'fps')
    rows.push({ key: 'fps', metric: `${p.name}, frames a second`, originalBaseline: before.get('fps') ?? dash, previousMain: cell(s.base, s.pairs), candidate: cell(s.cand, s.pairs), target: 'steady 82', remainingGap: `${valid.filter((x) => x.cand.work.steady !== 82 && x.cand.work.steady !== 165).length} of ${valid.length} runs not steady` })
  }
  const captures = pairs.flatMap((x) => ['base', 'cand'].map((side) => ({
    pair: x.pair, order: x.order, side, file: x[side].file ?? null, exitCode: x[side].exitCode ?? null, counted: x.valid,
    work: x[side].work, metrics: x[side].metrics, diagnostics: x[side].diagnostics ?? null, exclusionReasons: x[side].exclusionReasons,
  })))
  const excluded = pairs.filter((x) => !x.valid).map((x) => ({ pair: x.pair, order: x.order, exclusionReasons: x.exclusionReasons }))
  const json = { preset: p.name, base, cand, verdict: judgement.verdict, reasons: judgement.reasons, recommendedNextAction: judgement.recommendedNextAction, validPairs: n, excludedPairs: excluded, rows, captures, judgement }

  const line = (cells) => `| ${cells.map((c) => String(c).replaceAll('|', '\\|').replace(/\r?\n|\r/g, ' ')).join(' | ')} |`
  const s = judgement.stats[judgement.metric]
  const extraHeads = verbose ? ['Duration s', 'Scale / shed', 'Impact wall ms', 'JS peak MiB', 'Alerts'] : []
  const extraCells = ({ work, diagnostics: d }) => (verbose ? [fmt(work?.durationS), governorCell(d), fmt(d?.impactWallMs), fmt(d?.jsPeakMiB), alertList(d?.alerts)] : [])
  const md = [
    `# A/B gate · ${p.name}: ${judgement.verdict}`,
    '',
    `${p.description}. Base \`${base}\`, candidate \`${cand}\`. ${n} valid pairs, ${excluded.length} excluded. Medians with ranges over valid pairs; † marks a single pair.`,
    '',
    ...judgement.reasons.map((r) => `- ${r}`),
    `- Next: ${judgement.recommendedNextAction}`,
    '',
    line(['Metric', 'Original baseline', 'Previous main', 'Candidate', 'Target', 'Remaining gap']),
    line(Array(6).fill('---')),
    ...rows.map((r) => line([r.metric, r.originalBaseline, r.previousMain, r.candidate, r.target, r.remainingGap])),
    '',
    `Paired ${judgement.metric} deltas (candidate − base): ${s.deltas.length ? s.deltas.join(', ') : dash}. ${s.wins} wins, ${s.ties} ties, ${s.losses} losses, sign test p=${s.pSign}.`,
    '',
    '## Every capture',
    '',
    line(['Pair', 'Order', 'Side', 'Counted', judgement.metric, 'Worst gap ms', 'Late compiles', 'Exit', ...extraHeads, 'Excluded because']),
    line(Array(9 + extraHeads.length).fill('---')),
    ...captures.map((c) => line([c.pair, c.order, c.side, c.counted ? 'yes' : 'no', fmt(c.metrics[judgement.metric]), fmt(c.metrics.worstGapMs), fmt(c.metrics.lateCompiles), c.exitCode ?? dash, ...extraCells(c), c.exclusionReasons.join('; ') || (c.counted ? dash : 'its partner or the pair')])),
    '',
    ...(excluded.length ? ['## Excluded pairs', '', ...excluded.map((x) => `- Pair ${x.pair} (${x.order}): ${x.exclusionReasons.join('; ')}`), ''] : []),
  ].join('\n')
  return { json, md }
}

export const renderScoreboard = (input) => buildScoreboard(input)
