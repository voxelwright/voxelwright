// Whether a play session was smooth, as the person playing would say it (#940). One rule set, read from what the
// flight recorder already reports (page/recorder.ts `summary()`: fpsP50, fpsP95, stalls, worstGapMs) and from what
// the page says of its own frame (gpuMs, the governor, `engine.laps`), so the same verdict judges a scripted session
// (test/play-gate.mjs, test/scenarios.mjs `--smooth-guard`) and a report a player sent (`--report`).
//
// Every bound is taken from the frame rate the session aimed at, never from the run's own numbers and never from the
// machine it ran on: a slow GPU is the page's to adapt to (its tier, its governor), so a session that sits at 16 fps
// with the governor at its floor fails here whatever drew it. The six sessions in test/fixtures/play-reports are the
// owner's own of 2026-12-08, each of which he reported by hand before any check said a word: all six must fail.
//
//   node test/play-verdict.mjs                       the fixtures: every reported session fails, a smooth one passes
//   node test/play-verdict.mjs --report <file.json>  judge a report's context (or an array of them); exit 1 on a fail
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarizeKeys } from './lib/key-to-screen.mjs'

/** Why a run's timings say nothing of the game as it is played, whatever they read: null when they do. */
export function provesNothing({ shots = false, heldOut = [], contended = [], driverMs = 0, driverMostMs = Infinity, onRefresh = 1 } = {}) {
  if (shots) return 'pictures were taken during the run (--shots): reading them back held the page, so the timings prove nothing either way. Run it again without --shots for a verdict.'
  if (heldOut.length) return `parts of the game were left out (--off ${heldOut.join(',')}): what is smooth without them is not the game. Run it again without --off for a verdict.`
  if (contended.length) return `other checks drew on this GPU during the run (${contended.join('; ')}): the timings prove nothing either way. Run it again alone.`
  if (driverMs > driverMostMs) return `the check's own driver held the page's thread for ${driverMs} ms in one tick (over ${driverMostMs} ms): the timings include the check. Fix the driver (scenarios.mjs runHighSpeedDriveBeat).`
  if (onRefresh < ON_REFRESH_LEAST) return `only ${r1(onRefresh * 100)}% of the frames began on a refresh of the display (${ON_REFRESH_LEAST * 100}% on a real one): the private display said when it had drawn, not when it showed (test/lib/screen165-present.c), and the gaps are its own.`
  return null
}

/** A verdict on a run that proves nothing, for `why`: never ok, and it says so wherever it is printed or kept. */
export const voided = (verdict, why) => (why ? { ...verdict, ok: false, void: why } : verdict)

/**
 * Builds the SF launch URL for play-gate. Always sets `intro=0` so chase, standing, and destruction runs
 * enter gameplay directly rather than hanging in Act 0 intro, unless the caller explicitly sets `intro=` in `query`.
 * It is here and not in play-gate.mjs so that this file imports nothing of the gate's: the two imported each other, and
 * the gate's chase waited for itself to load and hung for ever (#1878).
 */
export function buildPlayGateUrl(baseUrl, { stand = false, hour = '21.5', query = '' } = {}) {
  const address = new URL(baseUrl)
  if (stand) address.searchParams.set('hour', hour)
  address.searchParams.set('intro', '0')
  // `--query "fardetail=1.5&farthest=3000"`: the page's own switches, to try one against the same chase.
  for (const [key, value] of new URLSearchParams(query)) address.searchParams.set(key, value)
  return address
}

/**
 * What smooth means, each as a share of the target or in milliseconds a person sees:
 *   rateShare        the median frame rate, as a share of the target (54 of 60, 27 of a locked 30)
 *   slowShare        the frame rate of the slowest frame in twenty, as a share of the target (two frame times)
 *   stallMs          a gap this long is a stall (the recorder's own STALL_MS)
 *   stallsPerMinute  stalls allowed for each whole minute played (so none in a session under a minute)
 *   freezeMs         no gap may be longer than this
 *   gpuOverShare     samples whose GPU time is over the frame's budget, as a share of all samples. The frame is the
 *                    target's, or the longer one the governor held drawing to when the sample was taken
 *                    (`governor.lockMs`, #941): a GPU that fills the frame it is given is not over it, and `rate`
 *                    says apart that the frame was not the one aimed at
 *   lapMs            one part of the page's thread in one frame (`engine.laps`: draw, street, steer, ...)
 *   evenShare        the share of gaps within half a refresh of the usual gap of the second around them, where the
 *                    session kept its gaps (`pace.evenShareByItsSecond`, `evenShares` below). Frames of one and two
 *                    refreshes mixed are judder on a display that cannot vary its refresh, at 50 a second as at 35:
 *                    one frame in ten off the beat is seen by anyone (the lead's bound, #941; the ROG Ally's smooth
 *                    Medium chases are at 93 to 95% with a crash in them). It is judged whatever rate the frames came
 *                    at, and against the beat of their own second: 20 s at 60 and then 10 s at an even 30 is even on
 *                    both sides of the change (one usual gap for the whole run called a third of it uneven), and
 *                    `rate` says apart whether 30 was what the session aimed at.
 *   minFrames, minSeconds   less than this is not a session to judge: it fails as no evidence, it never passes
 */
export const PLAY_BOUNDS = Object.freeze({
  rateShare: 0.9,
  slowShare: 0.5,
  stallMs: 150,
  stallsPerMinute: 1,
  freezeMs: 250,
  gpuOverShare: 0.2,
  lapMs: 50,
  evenShare: 0.9,
  minFrames: 120,
  minSeconds: 10,
})

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const r1 = (n) => Math.round(n * 10) / 10
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null }

/**
 * How even a run's frames were (#941), from its gaps (ms) and the display's refresh: the usual gap of the whole run
 * and the share of gaps within half a refresh of it (`evenShare`: said, not judged), and the share within half a
 * refresh of the usual gap of the second around each (`evenShareByItsSecond`: the gaps that began within half a second
 * either side, which the `even` rule judges). `fromMs` leaves out the gaps that began before it. Under 60 gaps the
 * shares are null: too few to say.
 */
export function evenShares(gaps, refreshMs, fromMs = 0) {
  const half = refreshMs * 0.5, usual = median(gaps) ?? 0, starts = new Array(gaps.length)
  let t = 0
  for (let i = 0; i < gaps.length; i++) { starts[i] = t; t += gaps[i] }
  let lo = 0, hi = 0, n = 0, evenRun = 0, evenNear = 0
  for (let i = 0; i < gaps.length; i++) {
    while (starts[lo] < starts[i] - 500) lo++
    while (hi < gaps.length && starts[hi] <= starts[i] + 500) hi++
    if (starts[i] < fromMs) continue
    n++
    if (Math.abs(gaps[i] - usual) <= half) evenRun++
    if (Math.abs(gaps[i] - median(gaps.slice(lo, hi))) <= half) evenNear++
  }
  const enough = n >= 60
  return { usualGapMs: usual, frames: n, evenShare: enough ? evenRun / n : null, evenShareByItsSecond: enough ? evenNear / n : null }
}

/** The governor's part in a GPU-bound frame, in words: it has nothing left to give, or it is not giving. */
function governorSays(g, scale) {
  if (!g || typeof g !== 'object') return scale !== null ? `scale ${scale}, governor not reported` : 'governor not reported'
  const atFloor = num(g.scale) !== null && num(g.floor) !== null && g.scale <= g.floor + 0.035
  if (g.role === 'off') return `resolution pinned at ${g.scale} (governor off)`
  if (atFloor && num(g.shed) !== null && g.shed >= 7) return `governor exhausted: scale ${g.scale} at its floor ${g.floor}, all ${g.shed} quality steps shed`
  if (atFloor) return `governor at its floor: scale ${g.scale} of ${g.floor}, ${g.shed ?? 0} quality steps shed`
  return `governor not holding: role ${g.role}, scale ${g.scale} above its floor ${g.floor}, ${g.shed ?? 0} quality steps shed`
}

/**
 * Judges one session.
 *   summary    `{ durationS, frames, fpsP50, fpsP95, worstGapMs, stalls }` (recorder.ts `summary()`)
 *   targetFps  the frame rate the session aimed at (`engine.graphics.resolution.target`); 60 when not said
 *   samples    `[{ gpuMs, scale, governor: { role, scale, floor, shed }, laps: { draw, street, ... } }]`, one a second or so
 *   stalls     `frame_stall` anomaly details (`{ gapMs, gpuMs, rawCpuMs, laps, scale }`): what a report carries of its frames
 *   pipelines  Live gate registry snapshot. Historical reports may omit it.
 *   pace       `{ evenShareByItsSecond, evenShare, usualGapMs, refreshMs }` (`evenShares`, play-gate.mjs `paceOf`),
 *              where the session kept its gaps: a report a player sent does not, and `even` is then not judged. (A
 *              run kept before the share by its second was is judged on `evenShare`, the whole run's.)
 * Returns `{ ok, failures: [{ rule, message }], facts }`; `failures` is empty only when every rule held.
 */
export function judgePlay({ summary, targetFps = 60, samples = [], stalls = [], pace = null, pipelines, bounds = PLAY_BOUNDS } = {}) {
  const failures = []
  const fail = (rule, message) => failures.push({ rule, message })
  const target = num(targetFps) && targetFps > 0 ? targetFps : 60
  const budgetMs = 1000 / target
  const s = summary && typeof summary === 'object' ? summary : {}
  const frames = num(s.frames) ?? 0, durationS = num(s.durationS) ?? 0
  const facts = { targetFps: target, budgetMs: r1(budgetMs), frames, durationS, fpsP50: num(s.fpsP50), fpsP95: num(s.fpsP95), worstGapMs: num(s.worstGapMs), stalls: num(s.stalls) }

  if (pipelines !== undefined) {
    const message = judgePlayCompiles(pipelines)
    if (message) fail('pipeline-compile', message)
  }
  if (frames < bounds.minFrames || durationS < bounds.minSeconds) {
    fail('evidence', `only ${frames} frames over ${durationS} s: not a session to judge (needs ${bounds.minFrames} frames and ${bounds.minSeconds} s), and a run that measured nothing is not a pass`)
    return { ok: false, failures, facts }
  }

  // Why the frames were slow, for the messages below: the GPU (and what the governor did about it), or the thread.
  const gpuSeen = [...samples.map((x) => num(x?.gpuMs)), ...stalls.map((x) => num(x?.gpuMs))].filter((v) => v !== null && v > 0)
  const gpuMid = median(gpuSeen)
  const lastGov = [...samples].reverse().find((x) => x?.governor)?.governor ?? null
  const scales = [...samples.map((x) => num(x?.scale)), ...stalls.map((x) => num(x?.scale))].filter((v) => v !== null)
  const scaleMid = median(scales)
  const gpuBound = gpuMid !== null && gpuMid > budgetMs
  const why = gpuBound ? ` GPU-bound: ${r1(gpuMid)} ms of GPU work against a ${r1(budgetMs)} ms frame (${governorSays(lastGov, scaleMid)}).` : ''
  if (gpuMid !== null) facts.gpuMs = r1(gpuMid)
  if (scaleMid !== null) facts.scale = scaleMid
  if (lastGov) facts.governor = { role: lastGov.role, scale: lastGov.scale, floor: lastGov.floor, shed: lastGov.shed }

  if (facts.fpsP50 === null) fail('rate', 'the session reports no median frame rate (summary.fpsP50)')
  else if (facts.fpsP50 < bounds.rateShare * target) fail('rate', `median ${facts.fpsP50} fps, under ${r1(bounds.rateShare * target)} (${Math.round(bounds.rateShare * 100)}% of the ${target} it aims at).${why}`)

  if (facts.fpsP95 === null) fail('slow-frames', 'the session reports no slow-frame rate (summary.fpsP95)')
  else if (facts.fpsP95 < bounds.slowShare * target) fail('slow-frames', `one frame in twenty runs at ${facts.fpsP95} fps or worse, under ${r1(bounds.slowShare * target)} (two frame times at ${target})`)

  const allowed = Math.floor((durationS / 60) * bounds.stallsPerMinute)
  if (facts.stalls === null) fail('stalls', 'the session reports no stall count (summary.stalls)')
  else if (facts.stalls > allowed) fail('stalls', `${facts.stalls} stalls over ${bounds.stallMs} ms in ${durationS} s (${r1(facts.stalls / (durationS / 60))} a minute), more than the ${allowed} allowed`)

  if (facts.worstGapMs === null) fail('freeze', 'the session reports no worst gap (summary.worstGapMs)')
  else if (facts.worstGapMs > bounds.freezeMs) fail('freeze', `a ${r1(facts.worstGapMs)} ms freeze, over ${bounds.freezeMs} ms`)

  // Frames off the beat: judder, whatever the rate. Said with the beat it was judged against.
  const bySecond = num(pace?.evenShareByItsSecond), even = bySecond ?? num(pace?.evenShare)
  if (even !== null) {
    facts.evenShare = Math.round(even * 1000) / 1000
    const against = bySecond !== null ? 'the usual gap of the second around them' : `the usual ${num(pace.usualGapMs) ?? '-'} ms`
    if (even < bounds.evenShare) fail('even', `${r1(even * 100)}% of the gaps are within half a refresh of ${against}, under ${Math.round(bounds.evenShare * 100)}%: frames of different lengths mixed (judder)${num(pace.heldFps) ? `, with drawing held to ${pace.heldFps} fps at the end` : ''}`)
  }

  // The GPU over its budget through the session, said apart from the frame rate: this names the governor's state.
  const timed = samples.filter((x) => num(x?.gpuMs) !== null && x.gpuMs > 0)
  if (timed.length >= 5) {
    const over = timed.filter((x) => x.gpuMs > Math.max(budgetMs, num(x.governor?.lockMs) ?? 0)).length / timed.length
    facts.gpuOverShare = r1(over)
    if (over > bounds.gpuOverShare) fail('gpu-bound', `${Math.round(over * 100)}% of ${timed.length} samples had GPU work over the ${r1(budgetMs)} ms frame (median ${r1(median(timed.map((x) => x.gpuMs)))} ms): ${governorSays(lastGov, scaleMid)}`)
  }

  // One part of the page's thread holding a frame: the worst lap seen, by name.
  let worst = null
  for (const x of [...samples, ...stalls]) {
    for (const [name, ms] of Object.entries(x?.laps ?? {})) {
      if (num(ms) !== null && (!worst || ms > worst.ms)) worst = { name, ms }
    }
  }
  if (worst) facts.worstLap = { name: worst.name, ms: r1(worst.ms) }
  if (worst && worst.ms > bounds.lapMs) fail('thread', `the page's thread spent ${r1(worst.ms)} ms in \`${worst.name}\` in one frame, over ${bounds.lapMs} ms`)

  return { ok: failures.length === 0, failures, facts }
}

/**
 * Judges a report as the feedback store keeps it (`context_json`: `{ summary, anomalies, client: { settings } }`) or a
 * fixture of the same fields. A report says its target only since #940 (`client.targetFps`); before that, 60.
 */
export function judgeReport(context) {
  const c = context && typeof context === 'object' ? context : {}
  const stalls = (Array.isArray(c.anomalies) ? c.anomalies : []).filter((a) => a?.kind === 'frame_stall' && a.detail).map((a) => a.detail)
  const client = c.client ?? {}
  const governor = client.governor ?? c.governor ?? null
  const samples = governor ? [{ governor, scale: num(governor.scale) }] : []
  return judgePlay({ summary: c.summary, targetFps: num(client.targetFps) ?? num(c.targetFps) ?? 60, samples, stalls })
}

/** How much longer than the run's slow frames a frame of the mesh car's load may be (ms, #961). */
export const HUSK_LOAD_OVER_MS = 8

/**
 * The mesh car's load (#961, `?huskCar=<name>&huskHold=1` or `?huskCars=...&huskHold=1` in test/play-gate.mjs),
 * judged from the window's gaps (ms) and the time each ended (`gapAt`, the page's clock) beside the load's stamps
 * (`load.startedAt`, `load.readyAt`: fetch began and every loaded model's last level was on the GPU) and what the
 * street pass said at the end. Four rules:
 *   `drawn`  every car of the model (intact AND damaged — zero voxel pop-back, #961, #1141) is drawn as its mesh (`drawn === cars`) once loaded;
 *   `load`   no frame overlapping `[startedAt, readyAt)` ran more than `HUSK_LOAD_OVER_MS` over the 95th percentile
 *            of the frames outside it (skipped only when the GPU holds every frame past 2.5 refreshes);
 *   `thread` neither any single husk upload call nor the sum of husk calls inside one frame exceeded `overMs` (catches
 *            part-1's back-to-back whole-pack `writeBuffer`s even when each call alone is under 8 ms and even on a
 *            GPU-bound iGPU);
 *   `sliced` at most one slow (>= 2 ms) husk upload call (`writeBuffer`, `writeTexture`, `copyExternalImageToTexture`)
 *            lands in any single frame (sliced upload executes <= 1 slice per frame across all models).
 */
export function judgeHuskLoad({ gaps = [], gapAt = [], preChaseAt = [], coverDismissedAt = null, calls = [], load = null, cars = null, drawn = null, damaged = null, decodes = null, overMs = HUSK_LOAD_OVER_MS, budgetMs = 1000 / 60 } = {}) {
  const failures = []
  const fail = (rule, message) => failures.push({ rule, message })
  const dmg = num(damaged) ?? num(load?.damaged) ?? 0
  const facts = {
    cars: num(cars), drawn: num(drawn), damaged: dmg,
    loadMs: null, loadFrames: 0, loadWorstMs: null, p95Ms: null,
    callWorstMs: null, callWorst: null, frameWorstMs: null, frameWorstCalls: 0,
    gapRule: null, overMs, decodes: decodes && typeof decodes === 'object' ? { worker: num(decodes.worker) ?? 0, thread: num(decodes.thread) ?? 0, fellBack: num(decodes.fellBack) ?? 0 } : null,
  }
  if (typeof load?.error === 'string' && load.error) {
    fail('load', `husk pack load/upload failed: ${load.error}`)
    return { ok: false, failures, facts }
  }
  const t0 = num(load?.startedAt), t1 = num(load?.readyAt)
  if (t0 === null || t1 === null) {
    fail('load', t0 === null ? 'the load never began (no `huskCar`, or `huskHold` never released)' : 'the pack did not finish loading in the window')
    return { ok: false, failures, facts }
  }
  facts.loadMs = r1(t1 - t0)
  // Only overlapping pre-chase gaps belong here. Boot and profiler setup
  // must never inflate the comparison p95. Keep the frame ends in order for
  // upload bucketing, without modifying the chase arrays used by judgePlay.
  const earlyGaps = [], earlyAt = []
  for (let i = 1; i < preChaseAt.length; i++) {
    const start = preChaseAt[i - 1], end = preChaseAt[i]
    if (end > start && end > t0 && start < t1) {
      earlyGaps.push(end - start)
      earlyAt.push(end)
    }
  }
  gaps = earlyGaps.concat(gaps)
  gapAt = earlyAt.concat(gapAt)
  const inside = [], outside = []
  for (let i = 0; i < gaps.length; i++) {
    // A frame spans [gapAt[i] - gaps[i], gapAt[i]]: include any frame that overlaps [t0, t1), so a stalled frame
    // finishing right after `readyAt` is never misclassified as outside the load window.
    const end = gapAt[i], start = end - gaps[i]
    ;(end > t0 && start < t1 ? inside : outside).push(gaps[i])
  }
  // Only visible draws are sampled. A completed preload can have no
  // overlapping frames, but still needs the chase baseline and fleet checks.
  const covered = inside.length === 0 && num(coverDismissedAt) !== null && t1 <= coverDismissedAt
  if (outside.length < 60 || (!covered && inside.length < 1)) {
    fail('evidence', `${outside.length} frames outside the load and ${inside.length} in it: not a load to judge (needs 60 and ${covered ? 0 : 1})`)
    return { ok: false, failures, facts }
  }
  outside.sort((a, b) => a - b)
  const p95 = outside[Math.min(outside.length - 1, Math.floor(outside.length * 0.95))]
  const worst = covered ? null : Math.max(...inside)
  Object.assign(facts, { loadFrames: inside.length, loadWorstMs: covered ? null : r1(worst), p95Ms: r1(p95) })
  // On a GPU-bound page (usual frame over 2.5 refreshes) the frames are quantised by the GPU and a slow one is noise: the
  // thread and slicing rules below are then the verdict, and the gap rule is said as skipped.
  const usual = outside[Math.floor(outside.length / 2)]
  facts.gapRule = covered ? 'loaded behind cover' : usual > 2.5 * budgetMs ? 'skipped: the GPU holds every frame' : 'judged'
  if (facts.gapRule === 'judged' && worst > p95 + overMs) fail('load', `a ${r1(worst)} ms frame in the ${facts.loadMs} ms load (${inside.length} frames), over the run's slow frames (${r1(p95)} ms) by more than ${overMs} ms`)
  // The page's thread, where the GPU hides the frame it held (a GPU-bound page's frames are long whatever the thread did):
  // judge both single calls and per-frame bursts of the pack's upload calls (resources labelled `husk-...`).
  const mine = calls.filter((c) => /husk/.test(c.on ?? '') && c.at >= t0 && c.at <= t1 + 50)
  const heavy = mine.reduce((a, c) => (c.ms > (a?.ms ?? 0) ? c : a), null)
  if (heavy) { facts.callWorstMs = r1(heavy.ms); facts.callWorst = `${heavy.call} on ${heavy.on}` }

  // Bucket each husk call into the frame `(gapAt[i - 1], gapAt[i]]` it ran in (or a 16 ms cluster outside `gapAt`).
  const isUpload = (c) => /writeBuffer|writeTexture|copyExternalImageToTexture/.test(c.call ?? '')
  const buckets = new Map()
  const bucketKey = (at) => {
    if (gapAt.length) {
      let lo = 0, hi = gapAt.length - 1
      while (lo < hi) { const mid = (lo + hi) >> 1; if (gapAt[mid] < at) lo = mid + 1; else hi = mid }
      if (gapAt[lo] >= at && at >= gapAt[lo] - gaps[lo] - 1) return `f:${lo}`
    }
    return `t:${Math.floor((at - t0) / Math.max(16, budgetMs))}`
  }
  for (const c of mine) {
    const k = bucketKey(c.at)
    let b = buckets.get(k)
    if (!b) { b = { totalMs: 0, uploadCalls: 0, names: [], calls: [] }; buckets.set(k, b) }
    b.totalMs += c.ms
    b.calls.push(`${c.call}(${c.on} ${r1(c.ms)}ms)`)
    if (isUpload(c)) { b.uploadCalls++; b.names.push(`${c.call}(${c.on} ${r1(c.ms)}ms)`) }
  }
  let worstBurst = null, worstUploads = null
  for (const b of buckets.values()) {
    if (!worstBurst || b.totalMs > worstBurst.totalMs) worstBurst = b
    if (!worstUploads || b.uploadCalls > worstUploads.uploadCalls) worstUploads = b
  }
  if (worstBurst) facts.frameWorstMs = r1(worstBurst.totalMs)
  if (worstUploads) facts.frameWorstCalls = worstUploads.uploadCalls

  if (heavy && heavy.ms > overMs) {
    fail('thread', `${heavy.call} on ${heavy.on} held the page's thread for ${r1(heavy.ms)} ms in the load, over ${overMs} ms`)
  } else if (worstBurst && worstBurst.totalMs > overMs) {
    fail('thread', `husk calls held one frame for ${r1(worstBurst.totalMs)} ms (${worstBurst.calls.join(' + ')}), over ${overMs} ms`)
  }
  if (worstUploads && worstUploads.uploadCalls > 1) {
    fail('sliced', `${worstUploads.uploadCalls} slow husk upload calls ran in a single frame (${worstUploads.names.join(', ')}): un-sliced upload (budget is at most 1 slice per frame)`)
  }

  if (!(num(cars) > 0)) fail('evidence', 'no car of the model stood in the street: nothing was drawn to judge')
  else if (num(drawn) !== num(cars)) fail('drawn', `${drawn} of ${cars} cars of the model${dmg > 0 ? ` (${dmg} damaged)` : ''} are the mesh once loaded (damaged cars must stay on the mesh, never swap to voxels)`)
  return { ok: failures.length === 0, failures, facts }
}

export function sayHuskLoad(v) {
  const f = v.facts
  return [`husk load: ${v.ok ? 'ok' : 'FAILED'} · ${f.loadMs ?? '-'} ms over ${f.loadFrames} frames · worst ${f.loadWorstMs ?? '-'} ms against the run's p95 ${f.p95Ms ?? '-'} ms + ${f.overMs} (${f.gapRule ?? '-'}) · drawn ${f.drawn ?? '-'} of ${f.cars ?? '-'} cars · longest husk upload call ${f.callWorstMs ?? '-'} ms${f.callWorst ? ` (${f.callWorst})` : ''} · worst frame burst ${f.frameWorstMs ?? '-'} ms (${f.frameWorstCalls} calls)${f.decodes ? ` · textures decoded ${f.decodes.worker} in the worker, ${f.decodes.thread} on the page's thread${f.decodes.fellBack ? ` (${f.decodes.fellBack} after the worker failed)` : ''}` : ''}`, ...v.failures.map((x) => `  FAIL ${x.rule}: ${x.message}`)].join('\n')
}

/**
 * Every profile requires zero pipeline requests after loader handoff, including idle, failed
 * and unfinished work. The older late count only covers completed, non-idle compiles.
 */
export function judgePlayCompiles(pipelines) {
  const started = pipelines?.playCompilesStarted
  const late = pipelines?.latePipelineCompiles ?? 0
  if (!Number.isSafeInteger(started) || started < 0) {
    return 'no compile telemetry: the page does not report pipelineRegistry().playCompilesStarted, so compiles in play cannot be ruled out'
  }
  if (started === 0 && late === 0) return null
  const labels = new Set([...(pipelines.playCompileLabels ?? []), ...(pipelines.lateCompiles ?? []).map(c => c.label)])
  return `${Math.max(started, late)} pipeline compile(s) in play after the loader (${pipelines.playCompilesPending ?? '?'} unfinished): ${[...labels].join(', ') || 'labels unavailable'}`
}

/**
 * What a steady frame rate means on the owner's screen (play-gate `--profile owner`, #2272): a lock of one refresh a
 * frame (165) or two (82), held.
 *   onLockShare   the share of drawn frames that lasted exactly the lock's number of refreshes
 *   freezeMs      no gap may be longer than this
 *   secondShare   no two seconds in a row may draw under this share of the lock's rate
 *   minFrames, minSeconds   less than this is not a session to judge
 */
export const SCREEN_BOUNDS = Object.freeze({ onLockShare: 0.97, freezeMs: 50, secondShare: 0.95, minFrames: 300, minSeconds: 5 })

/** Of a display's own refreshes: a page's frames begin on one, so their gaps are whole refreshes, this share of them at least. */
export const ON_REFRESH_LEAST = 0.9
/** The share of drawn-frame gaps (ms) within a sixth of a refresh of a whole number of refreshes. */
export const onRefreshShare = (gaps, refreshMs = 1000 / 164.9) => (gaps.length ? gaps.filter((g) => Math.abs(g - Math.round(g / refreshMs) * refreshMs) < refreshMs / 6).length / gaps.length : 1)

/** Frames drawn in each whole second of the run, counted by when each gap ended. */
function framesBySecond(gaps) {
  const seconds = []
  let t = 0
  for (const g of gaps) {
    t += g
    const s = Math.floor(t / 1000)
    while (seconds.length <= s) seconds.push(0)
    seconds[s]++
  }
  // (The last second is not whole.)
  return seconds.slice(0, Math.floor(t / 1000))
}

/**
 * Judges a run's drawn-frame gaps (ms) on a display of `refreshMs`: `steady` is 165, 82 (the display's rate, or half
 * of it, as the owner says them) or null. `locks` says of each what it read and why it did not hold;
 * the one reported in `failures` is the lock the run came nearer to.
 */
export function judgeScreen({ gaps = [], refreshMs = 1000 / 164.9, bounds = SCREEN_BOUNDS } = {}) {
  const hz = 1000 / refreshMs, total = gaps.reduce((a, b) => a + b, 0), sorted = [...gaps].sort((a, b) => a - b)
  const pct = (p) => (sorted.length ? r1(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]) : null)
  const facts = { frames: gaps.length, durationS: r1(total / 1000), refreshHz: r1(hz), fps: total > 0 ? r1(gaps.length * 1000 / total) : null, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), worstGapMs: pct(1) }
  if (gaps.length < bounds.minFrames || total < bounds.minSeconds * 1000) {
    return { ok: false, steady: null, locks: [], facts, failures: [{ rule: 'evidence', message: `only ${gaps.length} frames over ${facts.durationS} s: not a session to judge (needs ${bounds.minFrames} frames and ${bounds.minSeconds} s)` }] }
  }
  const seconds = framesBySecond(gaps)
  const locks = [1, 2].map((refreshes) => {
    const fps = hz / refreshes, name = Math.round(fps), why = []
    const of = gaps.map((g) => Math.max(1, Math.round(g / refreshMs)))
    const onLock = of.filter((n) => n === refreshes).length / gaps.length
    const late = of.filter((n) => n > refreshes).length / gaps.length
    if (onLock < bounds.onLockShare) why.push(`${r1(onLock * 100)}% of frames lasted ${refreshes} refresh${refreshes > 1 ? 'es' : ''}, under ${Math.round(bounds.onLockShare * 100)}% (${r1(late * 100)}% late)`)
    if (facts.worstGapMs > bounds.freezeMs) why.push(`a ${facts.worstGapMs} ms gap, over ${bounds.freezeMs} ms`)
    const slow = seconds.findIndex((n, i) => i > 0 && n < bounds.secondShare * fps && seconds[i - 1] < bounds.secondShare * fps)
    if (slow >= 0) why.push(`seconds ${slow - 1} and ${slow} drew ${seconds[slow - 1]} and ${seconds[slow]} frames, both under ${r1(bounds.secondShare * fps)}`)
    return { name, refreshes, onLock, late, why }
  })
  const held = locks.find((l) => !l.why.length) ?? null
  const near = held ?? (locks[0].onLock > locks[1].onLock ? locks[0] : locks[1])
  return { ok: Boolean(held), steady: held?.name ?? null, lateShare: near.late, lock: near.name, locks, facts, failures: held ? [] : [{ rule: 'steady', message: `not a steady ${near.name}: ${near.why.join('; ')}` }] }
}

/** `judgeScreen`'s verdict in words, with what the run's frames and the page said beside it. */
export function sayScreen(v, { mainP50, mainP95, gpuP50, gpuP95, queuedP50, queuedP95, pageRefreshHz, pageLockFps, heldFps } = {}) {
  const f = v.facts, n = (x) => x ?? '-'
  return [
    `owner's screen (${f.refreshHz} Hz): ${v.void ? 'VOID' : v.steady ? `steady ${v.steady}` : 'neither a steady 165 nor a steady 82'}`,
    `  ${n(f.fps)} frames a second over ${f.durationS} s, ${f.frames} frames · late against ${n(v.lock)}: ${v.lateShare === undefined ? '-' : `${r1(v.lateShare * 100)}%`} · gap p50 ${n(f.p50)} · p95 ${n(f.p95)} · p99 ${n(f.p99)} · worst ${n(f.worstGapMs)} ms`,
    `  main thread p50 ${n(mainP50)} · p95 ${n(mainP95)} ms · GPU p50 ${n(gpuP50)} · p95 ${n(gpuP95)} ms · frames queued p50 ${n(queuedP50)} · p95 ${n(queuedP95)}`,
    `  the page measured ${n(pageRefreshHz)} Hz and locks to ${n(pageLockFps)} fps${heldFps ? `, its governor holding ${heldFps}` : ''}`,
    ...v.failures.map((x) => `  FAIL ${x.rule}: ${x.message}`),
  ].join('\n')
}

export function sayVerdict(verdict, label = 'play') {
  const f = verdict.facts
  const head = `${label}: ${verdict.void ? 'VOID' : verdict.ok ? 'smooth' : 'NOT SMOOTH'} · median ${f.fpsP50 ?? '-'} fps · slow frames ${f.fpsP95 ?? '-'} fps · ${f.stalls ?? '-'} stalls · worst ${f.worstGapMs ?? '-'} ms · target ${f.targetFps}${f.evenShare !== undefined ? ` · even ${r1(f.evenShare * 100)}%` : ''}${f.gpuMs !== undefined ? ` · gpu ${f.gpuMs} ms` : ''}`
  return [head, ...verdict.failures.map((x) => `  FAIL ${x.rule}: ${x.message}`)].join('\n')
}

// ── The check itself, and the `--report` reader ──
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const at = process.argv.indexOf('--report')
  if (at >= 0) {
    const read = JSON.parse(readFileSync(process.argv[at + 1], 'utf8'))
    let bad = 0
    for (const [i, one] of (Array.isArray(read) ? read : [read]).entries()) {
      const context = typeof one?.context_json === 'string' ? JSON.parse(one.context_json) : one
      const v = judgeReport(context)
      if (!v.ok) bad++
      console.log(sayVerdict(v, one?.name ?? one?.id ?? `report ${i + 1}`))
    }
    process.exit(bad ? 1 : 0)
  }

  const failures = []
  const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
  const rules = (v) => v.failures.map((x) => x.rule).join(',')
  const here = dirname(fileURLToPath(import.meta.url))

  // Every session the owner reported by hand on 2026-12-08 fails, and for the reason he gave.
  const reported = JSON.parse(readFileSync(join(here, 'fixtures/play-reports/2026-12-08.json'), 'utf8'))
  check(reported.length === 6, `six reported sessions are read (${reported.length})`)
  for (const one of reported) {
    const v = judgeReport(one)
    check(!v.ok, `"${one.said}" (${one.name}, ${one.settings.graphics}, ${one.viewport.join('x')}) fails: ${rules(v)}`)
  }
  const by = Object.fromEntries(reported.map((one) => [one.name, judgeReport(one)]))

  // A compile in play on a phone fails the run, counted from its request: idle, failed and unfinished ones too (#1736).
  check(judgePlayCompiles({ latePipelineCompiles: 0, playCompilesStarted: 2, playCompilesPending: 1, playCompileLabels: ['hw-ui-cover-blend', 'gtao-horizon-vis'] })?.includes('hw-ui-cover-blend'),
    'a phone run with an idle or unfinished compile in play fails, though latePipelineCompiles is 0')
  check(/no compile telemetry/.test(judgePlayCompiles({ latePipelineCompiles: 0 }) ?? ''), 'a phone run without compile telemetry fails instead of passing')
  check(/no compile telemetry/.test(judgePlayCompiles(null) ?? ''), 'a phone run with no pipeline registry fails')
  check(judgePlayCompiles({ playCompilesStarted: 0, playCompilesPending: 0, playCompileLabels: [] }) === null, 'a phone run with no compile in play passes this rule')
  check(by['desktop-ultra-night-16fps'].failures.some((x) => x.rule === 'rate' && /GPU-bound: 54\.7 ms/.test(x.message)), 'the 16 fps desktop session is named GPU-bound, with its GPU time')
  check(by['desktop-ultra-night-16fps'].failures.some((x) => x.rule === 'thread' && /`draw`/.test(x.message)), 'its 211 ms `draw` lap is named')
  check(rules(by['phone-min-59fps-with-freezes']).includes('freeze') && !rules(by['phone-min-59fps-with-freezes']).includes('rate'), 'a session at 59 fps with a 3.8 s freeze fails on the freeze, not on its rate')

  // A smooth session passes: 60 s at 60 fps, a GPU inside its budget, no lap of note.
  const smoothSamples = Array.from({ length: 60 }, () => ({ gpuMs: 9.5, scale: 0.85, governor: { role: 'drive', scale: 0.85, floor: 0.5, shed: 0 }, laps: { draw: 2.1, street: 1.4 } }))
  const smooth = { summary: { durationS: 60, frames: 3590, fpsP50: 60, fpsP95: 58, worstGapMs: 41, stalls: 0 }, targetFps: 60, samples: smoothSamples }
  const desktop = pipelines => judgePlay({ ...smooth, pipelines })
  check(rules(desktop(null)) === 'pipeline-compile', 'a desktop run needs compile telemetry')
  check(desktop({ playCompilesStarted: 0 }).ok, 'a desktop run without compiles passes')
  const late = desktop({ playCompilesStarted: 2, latePipelineCompiles: 1, playCompileLabels: ['dust', 'pieces'] })
  check(rules(late) === 'pipeline-compile' && late.failures[0].message.includes('dust, pieces'),
    'the desktop gate names completed and unfinished pipelines even on a smooth run')
  check(rules(desktop({ playCompilesStarted: 0, latePipelineCompiles: 1 })) === 'pipeline-compile',
    'a contradictory zero request count cannot hide a late compile')
  check(judgePlay(smooth).ok, 'a smooth minute at 60 fps passes')
  check(provesNothing() === null && /left out \(--off puffs\)/.test(provesNothing({ heldOut: ['puffs'] }) ?? '') && /pid 7/.test(provesNothing({ contended: ['pid 7'] }) ?? ''), 'a run with parts held out, or another check beside it, is void and not a pass')
  const unproven = voided(judgePlay(smooth), provesNothing({ heldOut: ['puffs'] }))
  check(unproven.ok === false && /: VOID /.test(sayVerdict(unproven)) && !/smooth/i.test(sayVerdict(unproven)) && voided(judgePlay(smooth), provesNothing()).ok, 'what is printed and kept of a void run does not call it smooth, however smooth it read')
  check(/7 ms in one tick/.test(provesNothing({ driverMs: 7, driverMostMs: 6 }) ?? '') && provesNothing({ driverMs: 5, driverMostMs: 6 }) === null, 'nor does a chase whose driver held the page')
  check(judgePlay({ summary: { durationS: 60, frames: 1795, fpsP50: 30, fpsP95: 29, worstGapMs: 52, stalls: 0 }, targetFps: 30 }).ok, 'a locked 30 that holds passes against its own target')
  check(!judgePlay({ summary: { durationS: 60, frames: 1795, fpsP50: 30, fpsP95: 29, worstGapMs: 52, stalls: 0 }, targetFps: 60 }).ok, 'the same 30 fps fails a session that aimed at 60')

  // Each rule alone.
  const one = (change, samples = smoothSamples) => judgePlay({ ...smooth, summary: { ...smooth.summary, ...change }, samples })
  check(rules(one({ fpsP50: 53 })) === 'rate', 'median 53 of 60 fails `rate` alone')
  check(rules(one({ fpsP95: 29 })) === 'slow-frames', 'slow frames at 29 of 60 fail `slow-frames` alone')
  check(rules(one({ stalls: 2 })) === 'stalls', 'two stalls in a minute fail `stalls` alone')
  check(one({ stalls: 1 }).ok, 'one stall in a minute is allowed')
  check(rules(one({ worstGapMs: 251 })) === 'freeze', 'a 251 ms gap fails `freeze` alone')
  check(rules(one({}, smoothSamples.map((x, i) => (i % 3 === 0 ? { ...x, gpuMs: 30 } : x)))) === 'gpu-bound', 'a third of samples over the GPU budget fail `gpu-bound` alone')
  check(rules(one({}, [...smoothSamples, { laps: { draw: 210.9 } }])) === 'thread', 'a 211 ms lap fails `thread` alone')

  // Judder (#941). The owner's MacBook (M1 Pro) on main 7c7694a3, three chases of 2026-12-08, as the frames drawn in
  // each second of them (`mac-main9b`): frames of one and two refreshes mixed in every second, two of them called
  // smooth before this rule. Each fails `even`.
  const R60 = 1000 / 60
  /** A run's summary and pace from its gaps, as play-gate.mjs makes them. */
  const paced = (gaps, targetFps = 60, refreshMs = R60) => {
    const sorted = [...gaps].sort((a, b) => a - b), pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
    return { summary: { durationS: r1(gaps.reduce((a, b) => a + b, 0) / 1000), frames: gaps.length, fpsP50: Math.round(1000 / pct(0.5)), fpsP95: Math.round(1000 / pct(0.95)), worstGapMs: r1(sorted.at(-1)), stalls: gaps.filter((g) => g > 150).length }, targetFps, pace: { ...evenShares(gaps, refreshMs), refreshMs } }
  }
  /** Gaps of `counts[k]` frames `k` refreshes long, the longer ones spread evenly among the rest. */
  const spread = (counts, refreshMs = R60) => {
    const kinds = Object.entries(counts).map(([k, n]) => ({ k: Number(k), n, owed: 0 })), total = kinds.reduce((a, x) => a + x.n, 0), gaps = []
    for (let i = 0; i < total; i++) { let pick = kinds[0]; for (const x of kinds) { x.owed += x.n / total; if (x.owed > pick.owed) pick = x } pick.owed -= 1; gaps.push(pick.k * refreshMs) }
    return gaps
  }
  /** Gaps of a 60 Hz run that drew `fps[i]` frames in its second `i`, in frames of one and two refreshes. */
  const bySecond = (fps) => fps.flatMap((n) => spread({ 1: Math.max(0, 2 * n - 60), 2: Math.min(n, 60 - n) }))
  /** Stretches of `[seconds, refreshes a frame, Hz]`, each perfectly even. */
  const stretches = (...parts) => parts.flatMap(([seconds, refreshes, hz]) => Array.from({ length: Math.round(seconds * hz / refreshes) }, () => refreshes * 1000 / hz))
  const mac = {
    'ultrawide, first visit (Min)': paced(bySecond([41, 39, 45, 55, 46, 43, 47, 52, 52, 53, 55, 54, 52, 42, 42, 47, 41, 35, 31, 30, 30, 30, 31, 33, 42, 40, 37, 37, 36])),
    'ultrawide, Medium': paced(bySecond([38, 42, 37, 33, 29, 27, 38, 36, 32, 30, 31, 33, 40, 37, 36, 32, 35, 32, 31, 34, 39, 45, 42, 38, 34, 35, 35, 35, 32])),
    '1920 x 1080, Medium': paced(bySecond([39, 43, 41, 37, 39, 39, 36, 35, 39, 43, 42, 43, 42, 39, 32, 37, 36, 37, 41, 38, 36, 37, 54, 55, 49, 55, 54, 54, 47])),
  }
  for (const [name, run] of Object.entries(mac)) check(rules(judgePlay(run)).split(',').includes('even'), `the MacBook's chase on main (${name}: ${Math.round(run.pace.evenShareByItsSecond * 100)}% even by its second) fails \`even\`: ${rules(judgePlay(run))}`)
  check(rules(judgePlay(mac['ultrawide, first visit (Min)'])) === 'even' && rules(judgePlay(mac['1920 x 1080, Medium'])) === 'even', 'the two of them called smooth before fail on `even` alone')
  // The ROG Ally's on the same day (main 0939e218 and after, `main8-*`): 92.6 to 95% even with a crash in each, and pass it.
  const ally = [
    paced(spread({ 1: 1571, 2: 112, 3: 8, 4: 4, 5: 1, 6: 1 })),
    paced(spread({ 1: 1640, 2: 90, 3: 4, 5: 1 })),
    paced(spread({ 1: 1623, 2: 100, 3: 5, 4: 1 })),
    paced(spread({ 1: 1646, 2: 74, 3: 10, 4: 1, 5: 1 })),
  ]
  check(ally.every((run) => judgePlay(run).ok), `the Ally's four smooth chases on main pass (${ally.map((run) => Math.round(run.pace.evenShareByItsSecond * 1000) / 10).join(', ')}% even)`)
  // An even 30 where the governor holds drawing to it passes `even`; whether 30 is the rate is `rate`'s to say.
  const held30 = paced(spread({ 2: 893, 3: 12 }))
  check(rules(judgePlay(held30)) === 'rate', `an even 30 held under a 60 it cannot reach passes \`even\` (${Math.round(held30.pace.evenShareByItsSecond * 1000) / 10}%) and fails \`rate\` as before`)
  check(judgePlay({ ...held30, targetFps: 30 }).ok, 'the same frames in a session that aims at 30 pass')
  // Held to 30, the picture is fitted to 33 ms: 20 ms of GPU work is inside the frame it was given, and is not `gpu-bound`.
  const heldSamples = Array.from({ length: 30 }, () => ({ gpuMs: 20, scale: 0.9, governor: { role: 'drive', scale: 0.9, floor: 0.5, shed: 0, lockMs: 33.3 } }))
  check(rules(judgePlay({ ...held30, samples: heldSamples })) === 'rate', '20 ms of GPU work in frames held to 33 ms is not `gpu-bound`')
  check(rules(judgePlay({ ...held30, samples: heldSamples.map((x) => ({ ...x, governor: { ...x.governor, lockMs: 0 } })) })).split(',').includes('gpu-bound'), 'the same 20 ms with nothing held is')
  check(rules(one({}, smoothSamples)) === '' && judgePlay(smooth).facts.evenShare === undefined, 'a session that kept no gaps (a report) is not judged on `even`')
  check(rules(judgePlay({ ...smooth, pace: { evenShareByItsSecond: 0.89, evenShare: 0.95, usualGapMs: 16.7 } })) === 'even', '89% even by its second fails `even` alone')
  check(judgePlay({ ...smooth, pace: { evenShareByItsSecond: 0.9, evenShare: 0.7, usualGapMs: 16.7 } }).ok, '90% even by its second passes, whatever the whole run\'s usual gap says')
  check(rules(judgePlay({ ...smooth, pace: { evenShare: 0.89, usualGapMs: 16.7 } })) === 'even', 'a run kept before the share by its second was is judged on the whole run\'s')
  // A rate that changes once is two even stretches, not judder (the review of #1014: one usual gap for the whole run
  // called these 80, 62, 75 and 73% even): `even` passes each, and `rate` still says where the rate was not the aim.
  const changed = [
    ['60 Hz: 20 s at 60, then 10 s at an even 30', stretches([20, 1, 60], [10, 2, 60]), R60, ''],
    ['60 Hz: 7 s at 60, then 23 s at an even 30', stretches([7, 1, 60], [23, 2, 60]), R60, 'rate'],
    ['60 Hz: 12 s at 30, then 18 s at 60', stretches([12, 2, 60], [18, 1, 60]), R60, ''],
    ['120 Hz: 20 s at 60, then 10 s at an even 40', stretches([20, 2, 120], [10, 3, 120]), 1000 / 120, ''],
    ['165 Hz: 20 s at 55, then 10 s at an even 41.25', stretches([20, 3, 165], [10, 4, 165]), 1000 / 165, ''],
  ]
  for (const [name, gaps, refreshMs, want] of changed) {
    const run = paced(gaps, 60, refreshMs), v = judgePlay(run)
    check(rules(v) === want && run.pace.evenShareByItsSecond >= 0.98 && run.pace.evenShare < 0.9, `${name}: ${r1(run.pace.evenShareByItsSecond * 100)}% even by its second (${r1(run.pace.evenShare * 100)}% against one usual gap), ${want ? `fails \`${want}\` alone` : 'passes'}: ${rules(v) || 'ok'}`)
  }
  // Judder is still judder by its second: one frame in ten off the beat passes at the bound, one in eight does not;
  // and a rate that flips every half second is no two even stretches.
  check(judgePlay(paced(Array.from({ length: 1650 }, (_, i) => (i % 10 === 9 ? 2 : 1) * R60))).ok, '60 Hz, nine frames of one refresh and one of two, repeating: 90%, at the bound')
  check(rules(judgePlay(paced(Array.from({ length: 1650 }, (_, i) => (i % 8 === 7 ? 2 : 1) * R60)))) === 'even', '60 Hz, one frame in eight of two refreshes fails `even` alone')
  const flip = paced(Array.from({ length: 60 }, () => stretches([0.5, 1, 60], [0.5, 2, 60])).flat())
  check(rules(judgePlay(flip)).split(',').includes('even'), `a rate that flips every half second fails \`even\` (${r1(flip.pace.evenShareByItsSecond * 100)}%)`)

  // The governor's state is said as it is.
  const exhausted = Array.from({ length: 20 }, () => ({ gpuMs: 115, scale: 0.67, governor: { role: 'drive', scale: 0.67, floor: 0.67, shed: 7 } }))
  const stuck = Array.from({ length: 20 }, () => ({ gpuMs: 55, scale: 1, governor: { role: 'guard', scale: 1, floor: 0.5, shed: 0 } }))
  const pinned = Array.from({ length: 20 }, () => ({ gpuMs: 55, scale: 1, governor: { role: 'off', scale: 1, floor: 0.5, shed: 0 } }))
  const slow = { durationS: 30, frames: 300, fpsP50: 10, fpsP95: 3, worstGapMs: 430, stalls: 100 }
  check(/governor exhausted: scale 0\.67 at its floor 0\.67, all 7/.test(judgePlay({ summary: slow, samples: exhausted }).failures.find((x) => x.rule === 'gpu-bound')?.message ?? ''), 'a governor at its floor with every step shed is called exhausted')
  check(/governor not holding: role guard, scale 1 above its floor 0\.5/.test(judgePlay({ summary: slow, samples: stuck }).failures.find((x) => x.rule === 'gpu-bound')?.message ?? ''), 'a governor above its floor on an over-budget GPU is called not holding')
  check(/resolution pinned at 1/.test(judgePlay({ summary: slow, samples: pinned }).failures.find((x) => x.rule === 'gpu-bound')?.message ?? ''), 'a pinned resolution is called pinned')

  // No evidence is a failure, never a pass.
  check(rules(judgePlay({ summary: { durationS: 4, frames: 60, fpsP50: 60, fpsP95: 60, worstGapMs: 17, stalls: 0 } })) === 'evidence', 'four seconds of frames is no evidence, and fails')
  check(rules(judgePlay({})) === 'evidence', 'nothing at all fails')
  check(rules(judgePlay({ summary: { durationS: 60, frames: 3600 } })) === 'rate,slow-frames,stalls,freeze', 'a summary without its numbers fails each rule it cannot read')


  // The mesh car's load (#961): a sliced load is even with the frames about it; a whole-buffer one holds a frame.
  {
    const frames = (n, ms) => Array.from({ length: n }, () => ms)
    const at = (gs, from) => { let t = from; return gs.map((g) => (t += g)) }
    // The street pack can finish before the chase starts (#2017). Only the chase
    // supplies the comparison frames, even if boot itself had long gaps.
    const chase = { gaps: frames(120, 16), gapAt: at(frames(120, 16), 2000),
      load: { startedAt: 1000, readyAt: 1040 }, cars: 13, drawn: 13 }
    const preChaseAt = [100, 500, 992, 1008, 1024, 1040, 1056]
    const early = judgeHuskLoad({ ...chase, preChaseAt })
    check(early.ok && early.facts.loadFrames === 3 && early.facts.p95Ms === 16, 'smooth pre-chase mesh frames count against chase pacing')
    const stalled = judgeHuskLoad({ ...chase, preChaseAt: [992, 1008, 1056],
      calls: [{ call: 'queue.writeBuffer', ms: 24, at: 1036, on: 'husk-vertex' }] })
    check(rules(stalled) === 'load,thread' && stalled.facts.loadWorstMs === 48, 'a pre-chase upload holding a frame past ready fails both rules')
    check(rules(judgeHuskLoad(chase)) === 'evidence', 'chase frames alone cannot prove an earlier mesh load')
    const covered = { ...chase, gaps: chase.gaps.slice(0, 60), gapAt: chase.gapAt.slice(0, 60), coverDismissedAt: 1040 }
    const preload = judgeHuskLoad(covered)
    check(preload.ok && preload.facts.loadFrames === 0 && sayHuskLoad(preload).includes('loaded behind cover'),
      'a fleet ready at handoff needs only 60 outside frames')
    check(judgeHuskLoad({ ...covered, coverDismissedAt: 1050 }).ok, 'a fleet ready before handoff passes')
    check(rules(judgeHuskLoad({ ...covered, gaps: covered.gaps.slice(1), gapAt: covered.gapAt.slice(1) })) === 'evidence',
      'a covered preload still needs 60 outside frames')
    check(rules(judgeHuskLoad({ ...covered, drawn: 12 })) === 'drawn', 'covered cars must all stay on mesh')
    check(rules(judgeHuskLoad({ ...covered, cars: 0, drawn: 0 })) === 'evidence', 'covered preload needs cars')
    check(rules(judgeHuskLoad({ ...covered, load: { ...covered.load, error: 'upload failed' } })) === 'load',
      'handoff cannot excuse an upload error')
    for (const coverDismissedAt of [null, 1039]) {
      check(rules(judgeHuskLoad({ ...covered, coverDismissedAt })) === 'evidence',
        'missing or earlier handoff requires in-load frames')
    }
    const visible = judgeHuskLoad({ ...covered, coverDismissedAt: 1000, preChaseAt: [1000, 1048],
      calls: [1005, 1020].map(at => ({ call: 'queue.writeBuffer', ms: 12, at, on: 'husk-vertex' })) })
    check(rules(visible) === 'load,thread,sliced', 'visible stalls and upload bursts after handoff fail all three rules')
    check(rules(judgeHuskLoad({ ...covered, preChaseAt: [1000, 1048] })) === 'load',
      'measured overlapping frames are judged even with a later dismissal timestamp')
    const run = (mid, o = {}) => { const gaps = [...frames(200, 16.7), ...mid, ...frames(200, 16.7)]; const gapAt = at(gaps, 0); return judgeHuskLoad({ gaps, gapAt, load: { startedAt: gapAt[199], readyAt: gapAt[199 + mid.length] }, cars: 60, drawn: 60, ...o }) }
    check(run(frames(30, 17.5)).ok, 'a sliced load whose frames stay near the run\'s own passes')
    check(run([...frames(10, 16.7), 41, ...frames(19, 16.7)]).failures.map((x) => x.rule).join() === 'load', 'a load that holds one frame for 41 ms fails `load`')
    check(judgeHuskLoad({ gaps: [...frames(200, 133), 233, ...frames(100, 133)], gapAt: at([...frames(200, 133), 233, ...frames(100, 133)], 0), load: { startedAt: 200 * 133, readyAt: 300 * 133 }, cars: 5, drawn: 5 }).ok, 'on a GPU-bound page one slower frame is noise, not a failure')
    check(run(frames(30, 16.7), { drawn: 59 }).failures.map((x) => x.rule).join() === 'drawn', 'a car of the model left as voxels fails `drawn`')
    check(!judgeHuskLoad({ gaps: frames(300, 16.7), gapAt: at(frames(300, 16.7), 0), load: { startedAt: 3000, readyAt: null }, cars: 60, drawn: 60 }).ok, 'a load that never finished fails')
    const heldByCall = run(frames(30, 16.7), { calls: [{ call: 'queue.writeBuffer', ms: 24, at: 200 * 16.7 + 100, on: 'husk-vertex' }, { call: 'queue.writeBuffer', ms: 90, at: 200 * 16.7 + 150, on: 'trees' }] })
    check(heldByCall.failures.map((x) => x.rule).join() === 'thread', 'a 24 ms writeBuffer of the pack in a GPU-bound load fails `thread` (another resource\'s call is not the pack\'s)')
    check(run(frames(30, 16.7), { cars: 0, drawn: 0 }).failures.map((x) => x.rule).join() === 'evidence', 'no cars is no evidence')
    // The pack's textures decoded on the page's thread (#961): Chrome makes a resized ImageBitmap on the thread that asks,
    // so a 2K map's mips held it ~10 ms each. play-gate names such a call by the husk file on its stack.
    const decodeHeld = run(frames(30, 16.7), { calls: [{ call: 'page.createImageBitmap', ms: 11.5, at: 200 * 16.7 + 100, on: 'husk-view' }] })
    check(decodeHeld.failures.map((x) => x.rule).join() === 'thread', 'an 11.5 ms createImageBitmap from husk-view on the page\'s thread fails `thread`')
    const decodeOff = run(frames(30, 16.7), { calls: [{ call: 'page.createImageBitmap', ms: 11.5, at: 200 * 16.7 + 100, on: '' }], decodes: { worker: 9, thread: 0, fellBack: 0 } })
    check(decodeOff.ok && decodeOff.facts.decodes?.worker === 9, 'another page file\'s slow createImageBitmap is not the pack\'s, and the decode counts are kept')
    // Hardened detector c (#961): catches part-1 un-sliced uploads even on a GPU-bound iGPU where every single call is < 8 ms.
    const igpuGaps = [...frames(200, 133), ...frames(30, 133), ...frames(100, 133)]
    const igpuAt = at(igpuGaps, 0)
    const part1Burst = judgeHuskLoad({
      gaps: igpuGaps, gapAt: igpuAt,
      load: { startedAt: igpuAt[199], readyAt: igpuAt[205] },
      calls: [
        { call: 'queue.writeBuffer', ms: 4.9, at: igpuAt[200] - 80, on: 'husk-vertex' },
        { call: 'queue.writeBuffer', ms: 4.8, at: igpuAt[200] - 75, on: 'husk-frame' },
        { call: 'queue.writeBuffer', ms: 2.1, at: igpuAt[200] - 72, on: 'husk-index' },
      ],
      cars: 60, drawn: 60,
    })
    check(!part1Burst.ok && part1Burst.failures.map((x) => x.rule).join(',') === 'thread,sliced', 'part-1 back-to-back whole-pack writeBuffers in one frame (< 8 ms each) fail both `thread` and `sliced` even on a GPU-bound iGPU')
    const part1FastCpu = judgeHuskLoad({
      gaps: igpuGaps, gapAt: igpuAt,
      load: { startedAt: igpuAt[199], readyAt: igpuAt[205] },
      calls: [
        { call: 'queue.writeBuffer', ms: 3.1, at: igpuAt[201] - 50, on: 'husk-vertex' },
        { call: 'queue.writeBuffer', ms: 3.0, at: igpuAt[201] - 46, on: 'husk-frame' },
      ],
      cars: 60, drawn: 60,
    })
    check(!part1FastCpu.ok && part1FastCpu.failures.map((x) => x.rule).join(',') === 'sliced', 'two slow husk upload calls in one frame (< 8 ms total) still fail `sliced`')
    const part2Sliced = judgeHuskLoad({
      gaps: igpuGaps, gapAt: igpuAt,
      load: { startedAt: igpuAt[199], readyAt: igpuAt[229] },
      calls: Array.from({ length: 12 }, (_, i) => ({ call: i < 6 ? 'queue.writeBuffer' : 'queue.copyExternalImageToTexture', ms: 4.9, at: igpuAt[200 + i] - 20, on: i < 6 ? 'husk-vertex' : 'husk-colour-outside' })),
      cars: 60, drawn: 60,
    })
    check(part2Sliced.ok, 'part-2 sliced upload (at most one 4.9 ms call per frame across 12 frames on an iGPU) passes')
    // A stalled frame that began before readyAt and finished after readyAt is caught as inside the load window.
    const trailGaps = [...frames(200, 16.7), 16.7, 45, ...frames(200, 16.7)]
    const trailAt = at(trailGaps, 0)
    const trailingStall = judgeHuskLoad({ gaps: trailGaps, gapAt: trailAt, load: { startedAt: trailAt[199], readyAt: trailAt[200] + 10 }, cars: 60, drawn: 60 })
    check(!trailingStall.ok && trailingStall.failures.map((x) => x.rule).join(',') === 'load', 'a frame stalled past readyAt is included in the load window and fails `load`')
    // Unified mesh damage (#961, #1141): damaged cars MUST stay on the mesh (`drawn === cars`), never swap back to voxels.
    check(run(frames(30, 16.7), { cars: 60, drawn: 60, damaged: 2 }).ok, 'damaged cars staying on their poly mesh pass `drawn`')
    check(run(frames(30, 16.7), { cars: 60, drawn: 58, damaged: 2 }).failures.map((x) => x.rule).join(',') === 'drawn', 'damaged cars falling back to voxels fail `drawn`')
    const viaLoadDamaged = judgeHuskLoad({ gaps: [...frames(200, 16.7), ...frames(30, 16.7), ...frames(200, 16.7)], gapAt: at([...frames(200, 16.7), ...frames(30, 16.7), ...frames(200, 16.7)], 0), load: { startedAt: 200 * 16.7, readyAt: 230 * 16.7, damaged: 3 }, cars: 60, drawn: 60 })
    check(viaLoadDamaged.ok && viaLoadDamaged.facts.damaged === 3, 'damaged count forwarded on `load.damaged` reaches `judgeHuskLoad` while all cars stay on mesh')
    const uploadErr = judgeHuskLoad({ gaps: frames(300, 16.7), gapAt: at(frames(300, 16.7), 0), load: { startedAt: 3000, readyAt: null, error: 'rove: GPU validation failed' }, cars: 60, drawn: 0 })
    check(!uploadErr.ok && /rove: GPU validation failed/.test(uploadErr.failures[0]?.message ?? ''), 'upload error on `load.error` is surfaced directly instead of generic timeout')
  }

  // The owner's screen (#2272): a lock of one or two refreshes, held.
  {
    const P = 1000 / 164.9, run = (n, ms) => Array.from({ length: n }, () => ms)
    const two = judgeScreen({ gaps: run(2000, 2 * P), refreshMs: P }), one = judgeScreen({ gaps: run(4000, P * 1.03), refreshMs: P })
    check(two.steady === 82 && two.ok && one.steady === 165, 'two refreshes a frame is a steady 82, one a steady 165')
    const three = judgeScreen({ gaps: run(1500, 3 * P), refreshMs: P })
    check(three.steady === null && rules(three) === 'steady' && /2 refreshes/.test(three.failures[0].message) && three.lateShare === 1, 'the 55 fps lock (three refreshes) is neither')
    const mixed = (every) => run(2000, 2 * P).map((g, i) => (i % every === 0 ? 3 * P : g))
    check(judgeScreen({ gaps: mixed(50), refreshMs: P }).steady === 82 && judgeScreen({ gaps: mixed(25), refreshMs: P }).steady === null, '98% of frames on the lock is steady, 96% is not')
    const hitch = [...run(1000, 2 * P), 60, ...run(1000, 2 * P)]
    check(/60 ms gap/.test(judgeScreen({ gaps: hitch, refreshMs: P }).failures[0]?.message ?? ''), 'one 60 ms gap is not steady')
    const dip = (n) => [...run(825, 2 * P), ...run(n, 3 * P), ...run(825 * 8, 2 * P)]
    check(/both under/.test(judgeScreen({ gaps: dip(120), refreshMs: P }).failures[0]?.message ?? '') && judgeScreen({ gaps: dip(30), refreshMs: P }).steady === 82, 'two slow seconds in a row are not steady, however few the late frames')
    check(rules(judgeScreen({ gaps: run(100, P), refreshMs: P })) === 'evidence', 'too few frames on the owner\'s screen are no pass')
    // Sixty gaps of a run at 82 on the private display while it told Chrome when a frame was drawn, not when it was shown (#2590).
    const drawnAt = [9.1, 14.5, 11.3, 12.9, 9, 12.2, 16.5, 13.7, 6.1, 12.2, 12.1, 15.3, 10.1, 13.2, 12.9, 14.6, 10.8, 10.2, 13.3, 14.1, 10.7, 12.3, 11.5, 14.8, 12.1, 9.8, 13.1, 13.5, 11.7, 10.1, 13.1, 14.8, 11.3, 11.9, 11.2, 13.7, 13.4, 8.7, 12.1, 11.6, 16.1, 10.2, 13.1, 12.2, 14.2, 8.5, 14.1, 10.5, 13.6, 14.3, 12.1, 8.6, 11.9, 15, 10.1, 12.1, 11.4, 16.2, 10.1, 9.6]
    check(/on a refresh of the display/.test(provesNothing({ onRefresh: onRefreshShare(drawnAt, P) }) ?? '') && provesNothing({ onRefresh: onRefreshShare(mixed(3), P) }) === null, 'frames that did not begin on the display\'s refreshes prove nothing, late ones do')
    check(/neither/.test(sayScreen(three)) && /steady 82/.test(sayScreen(two)) && /VOID/.test(sayScreen(voided(two, 'x'))), 'the screen verdict is said as it is')
    const keys = summarizeKeys([{ type: 'keydown', at: 1000, frameAt: 1002, doneAt: 1015 }, { type: 'mousemove', at: 2000, frameAt: 2001, doneAt: 2005 }], 6, 2)
    check(keys.key.p50 === 20 && keys.mouse.p50 === 7 && keys.n === 2, 'a press is timed to the refresh after its frame was finished')
  }

  // play-gate URL construction (#1873): always bypass Act 0 intro with intro=0 unless caller passes intro= in --query.
  {
    const chaseDefault = buildPlayGateUrl('http://127.0.0.1:4321/sf/index.html')
    check(chaseDefault.searchParams.get('intro') === '0' && chaseDefault.searchParams.size === 1, 'default chase URL sets intro=0 so startOpening does not hang on !query.size')

    const standDefault = buildPlayGateUrl('http://127.0.0.1:4321/sf/index.html', { stand: true })
    check(standDefault.searchParams.get('hour') === '21.5' && standDefault.searchParams.get('intro') === '0', 'standing URL sets both hour=21.5 and intro=0')

    const withExtraQuery = buildPlayGateUrl('http://127.0.0.1:4321/sf/index.html', { stand: false, query: 'fardetail=1.5&farthest=3000' })
    check(withExtraQuery.searchParams.get('intro') === '0' && withExtraQuery.searchParams.get('fardetail') === '1.5' && withExtraQuery.searchParams.get('farthest') === '3000', 'extra --query switches keep intro=0')

    const explicitIntro = buildPlayGateUrl('http://127.0.0.1:4321/sf/index.html', { stand: true, query: 'hour=14&intro=1' })
    check(explicitIntro.searchParams.get('intro') === '1' && explicitIntro.searchParams.get('hour') === '14', 'explicit intro=1 and hour=14 in --query are not clobbered')
  }

  if (failures.length) { console.error(`\nFAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
  execFileSync(process.execPath, ['--test', join(here, '../../games/voxels-world/test/unit/play-gate-crash.mjs')], { stdio: 'inherit' })
  console.log('\nplay-verdict: ok')
}
