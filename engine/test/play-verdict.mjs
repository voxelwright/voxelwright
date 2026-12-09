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
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
 *   evenShare        the share of gaps within half a refresh of the session's usual gap, where the session says it
 *                    (`pace.evenShare`, test/play-gate.mjs). Frames of one and two refreshes mixed are judder on a
 *                    display that cannot vary its refresh, at 50 a second as at 35: one frame in ten off the beat is
 *                    seen by anyone (the lead's bound, #941; the ROG Ally's smooth Medium chases are at 93 to 95%
 *                    with a crash in them). It is judged whatever rate the frames came at: an even 30 passes it, and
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
 *   pace       `{ evenShare, usualGapMs, refreshMs }` (play-gate.mjs `paceOf`), where the session kept its gaps: a
 *              report a player sent does not, and `even` is then not judged
 * Returns `{ ok, failures: [{ rule, message }], facts }`; `failures` is empty only when every rule held.
 */
export function judgePlay({ summary, targetFps = 60, samples = [], stalls = [], pace = null, bounds = PLAY_BOUNDS } = {}) {
  const failures = []
  const fail = (rule, message) => failures.push({ rule, message })
  const target = num(targetFps) && targetFps > 0 ? targetFps : 60
  const budgetMs = 1000 / target
  const s = summary && typeof summary === 'object' ? summary : {}
  const frames = num(s.frames) ?? 0, durationS = num(s.durationS) ?? 0
  const facts = { targetFps: target, budgetMs: r1(budgetMs), frames, durationS, fpsP50: num(s.fpsP50), fpsP95: num(s.fpsP95), worstGapMs: num(s.worstGapMs), stalls: num(s.stalls) }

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
  const even = num(pace?.evenShare)
  if (even !== null) {
    facts.evenShare = Math.round(even * 1000) / 1000
    if (even < bounds.evenShare) fail('even', `${r1(even * 100)}% of the gaps are within half a refresh of the usual ${num(pace.usualGapMs) ?? '-'} ms, under ${Math.round(bounds.evenShare * 100)}%: frames of different lengths mixed (judder)${num(pace.heldFps) ? `, with drawing held to ${pace.heldFps} fps at the end` : ''}`)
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

/** One line a failure, for a console. */
export function sayVerdict(verdict, label = 'play') {
  const f = verdict.facts
  const head = `${label}: ${verdict.ok ? 'smooth' : 'NOT SMOOTH'} · median ${f.fpsP50 ?? '-'} fps · slow frames ${f.fpsP95 ?? '-'} fps · ${f.stalls ?? '-'} stalls · worst ${f.worstGapMs ?? '-'} ms · target ${f.targetFps}${f.evenShare !== undefined ? ` · even ${r1(f.evenShare * 100)}%` : ''}${f.gpuMs !== undefined ? ` · gpu ${f.gpuMs} ms` : ''}`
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
  check(by['desktop-ultra-night-16fps'].failures.some((x) => x.rule === 'rate' && /GPU-bound: 54\.7 ms/.test(x.message)), 'the 16 fps desktop session is named GPU-bound, with its GPU time')
  check(by['desktop-ultra-night-16fps'].failures.some((x) => x.rule === 'thread' && /`draw`/.test(x.message)), 'its 211 ms `draw` lap is named')
  check(rules(by['phone-min-59fps-with-freezes']).includes('freeze') && !rules(by['phone-min-59fps-with-freezes']).includes('rate'), 'a session at 59 fps with a 3.8 s freeze fails on the freeze, not on its rate')

  // A smooth session passes: 60 s at 60 fps, a GPU inside its budget, no lap of note.
  const smoothSamples = Array.from({ length: 60 }, () => ({ gpuMs: 9.5, scale: 0.85, governor: { role: 'drive', scale: 0.85, floor: 0.5, shed: 0 }, laps: { draw: 2.1, street: 1.4 } }))
  const smooth = { summary: { durationS: 60, frames: 3590, fpsP50: 60, fpsP95: 58, worstGapMs: 41, stalls: 0 }, targetFps: 60, samples: smoothSamples }
  check(judgePlay(smooth).ok, 'a smooth minute at 60 fps passes')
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

  // Judder (#941). The owner's MacBook (M1 Pro) on main 7c7694a3, three chases of 2026-12-08: frames of one and two
  // refreshes mixed in every second, two of them called smooth before this rule. Each fails `even`.
  const gate = (frames, fpsP50, fpsP95, worstGapMs, usualGapMs, inRefreshes) => {
    const beat = Math.round(usualGapMs / 16.7), n = Object.values(inRefreshes).reduce((a, b) => a + b, 0)
    return { summary: { durationS: 30.2, frames, fpsP50, fpsP95, worstGapMs, stalls: 0 }, targetFps: 60, pace: { evenShare: (inRefreshes[beat] ?? 0) / n, usualGapMs, refreshMs: 16.7 } }
  }
  const mac = {
    'ultrawide, first visit (Min)': gate(1244, 60, 30, 66.7, 16.7, { 1: 687, 2: 547, 3: 9, 4: 1 }),
    'ultrawide, Medium': gate(1038, 30, 30, 66.6, 33.3, { 1: 292, 2: 726, 3: 19, 4: 1 }),
    '1920 x 1080, Medium': gate(1254, 60, 30, 66.7, 16.7, { 1: 703, 2: 548, 3: 2, 4: 1 }),
  }
  for (const [name, run] of Object.entries(mac)) check(rules(judgePlay(run)).split(',').includes('even'), `the MacBook's chase on main (${name}: ${Math.round(run.pace.evenShare * 100)}% even) fails \`even\`: ${rules(judgePlay(run))}`)
  check(rules(judgePlay(mac['ultrawide, first visit (Min)'])) === 'even' && rules(judgePlay(mac['1920 x 1080, Medium'])) === 'even', 'the two of them called smooth before fail on `even` alone')
  // The ROG Ally's on the same day (main 0939e218 and after, `main8-*`): 92.6 to 95% even with a crash in each, and pass it.
  const ally = [
    gate(1697, 60, 30, 99.9, 16.7, { 1: 1571, 2: 112, 3: 8, 4: 4, 5: 1, 6: 1 }),
    gate(1735, 60, 30, 83.3, 16.7, { 1: 1640, 2: 90, 3: 4, 5: 1 }),
    gate(1729, 60, 30, 66.6, 16.7, { 1: 1623, 2: 100, 3: 5, 4: 1 }),
    gate(1732, 60, 60, 83.4, 16.7, { 1: 1646, 2: 74, 3: 10, 4: 1, 5: 1 }),
  ]
  check(ally.every((run) => judgePlay(run).ok), `the Ally's four smooth chases on main pass (${ally.map((run) => Math.round(run.pace.evenShare * 1000) / 10).join(', ')}% even)`)
  // An even 30 where the governor holds drawing to it passes `even`; whether 30 is the rate is `rate`'s to say.
  const held30 = gate(905, 30, 30, 50, 33.3, { 2: 893, 3: 12 })
  check(rules(judgePlay(held30)) === 'rate', `an even 30 held under a 60 it cannot reach passes \`even\` (${Math.round(held30.pace.evenShare * 1000) / 10}%) and fails \`rate\` as before`)
  check(judgePlay({ ...held30, targetFps: 30 }).ok, 'the same frames in a session that aims at 30 pass')
  // Held to 30, the picture is fitted to 33 ms: 20 ms of GPU work is inside the frame it was given, and is not `gpu-bound`.
  const heldSamples = Array.from({ length: 30 }, () => ({ gpuMs: 20, scale: 0.9, governor: { role: 'drive', scale: 0.9, floor: 0.5, shed: 0, lockMs: 33.3 } }))
  check(rules(judgePlay({ ...held30, samples: heldSamples })) === 'rate', '20 ms of GPU work in frames held to 33 ms is not `gpu-bound`')
  check(rules(judgePlay({ ...held30, samples: heldSamples.map((x) => ({ ...x, governor: { ...x.governor, lockMs: 0 } })) })).split(',').includes('gpu-bound'), 'the same 20 ms with nothing held is')
  check(rules(one({}, smoothSamples)) === '' && judgePlay(smooth).facts.evenShare === undefined, 'a session that kept no gaps (a report) is not judged on `even`')
  check(rules(judgePlay({ ...smooth, pace: { evenShare: 0.89, usualGapMs: 16.7 } })) === 'even', '89% even fails `even` alone')
  check(judgePlay({ ...smooth, pace: { evenShare: 0.9, usualGapMs: 16.7 } }).ok, '90% even passes')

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

  if (failures.length) { console.error(`\nFAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
  console.log('\nplay-verdict: ok')
}
