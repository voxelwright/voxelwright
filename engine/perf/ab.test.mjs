// The A/B gate's rules and command line (#2862), on made captures: no GPU, no browser.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  PRESETS, buildPairs, buildScoreboard, captureArgs, evaluatePair, evaluateRunValidity, extractDiagnostics, extractMetrics, getPreset, judgePairedSeries, renderScoreboard, schedule, signP,
} from './ab-lib.mjs'
import { parseArgs, runSeries } from './ab.mjs'

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'ab.mjs')
const tmp = mkdtempSync(join(tmpdir(), 'vw-ab-test-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const ab = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, VW_HEAVY_JOB: '' } })

/** A capture as play-gate.mjs writes one, for the clay-fire preset unless told otherwise. */
function capture({ over = 100, worst = 50, late = 0, cold = 2, gpu = 10, dist = 276, blockedS = 0, reversals = 0, fired = 50, blasts = 50, scale = 1, shed = 0, contended = [], p95 = 16.8, profile = 'desktop', ok = false, duration = 23, scene = 'drive', route = 'clay', recorder, pipelines, passes } = {}) {
  return {
    profile, site: 'the built folder, commit abc123, release 1', device: { canvas: [1920, 1080] }, contended, pageErrors: [], traced: false,
    verdict: { ok, failures: [], ...(contended.length ? { void: 'other checks drew' } : {}) },
    summary: { durationS: duration, worstGapMs: worst, gapP95Ms: p95, gapP99Ms: p95 },
    pace: { refreshMs: 16.7, gapsInRefreshes: { 1: 1200, 2: over } },
    pipelines: pipelines ?? { latePipelineCompiles: late, playCompilesStarted: 0 }, recorder: recorder ?? { coldDraws: cold },
    ...(scene ? { demolition: { scene, limitMs: 25, over, fired, blasts } } : {}),
    ...(route ? { route: { name: route } } : {}),
    chase: { distM: dist, blockedS, reversals, unsticks: 0, leftCar: false, error: null, arrivedAtS: 22.9 },
    samples: [{ scale, governor: { scale, shed }, gpuMs: gpu, passes: passes ?? { totalGpuMs: gpu } }], governor: { scale, shed },
  }
}
const FIRE = getPreset('clay-fire')
/** The capture a preset's own run would give, with `o` changed. */
const shot = (preset, o = {}) => capture({ profile: preset.validity.profile, scene: preset.validity.scene, route: preset.validity.route, ...o })
const rowsOf = (bases, cands, preset = FIRE) => bases.map((b, i) => ({ pair: i + 1, order: i % 2 ? 'BA' : 'AB', base: { capture: shot(preset, b) }, cand: { capture: shot(preset, cands[i]) } }))
const judged = (bases, cands, preset = FIRE, options) => judgePairedSeries(buildPairs(rowsOf(bases, cands, preset), preset, options), preset, options)
const three = (o) => [o, o, o]

test('every preset declares its harness args, metric, target and validity bounds', () => {
  assert.deepEqual(Object.keys(PRESETS), ['clay-calm', 'clay-fire', 'clay-fire-fixed', 'owner-82', 'wide-calm', 'wide-fire', 'tower-fire', 'shops-fire', 'phone-tower', 'phone-shops'])
  const args = (n) => PRESETS[n].args.join(' ')
  assert.equal(args('clay-calm'), '--profile desktop --prefs ultra --route clay --hour 13 --seconds 45 --seed 1')
  assert.equal(args('clay-fire'), `${args('clay-calm')} --demolition drive`)
  assert.equal(args('clay-fire-fixed'), `${args('clay-fire')} --query scale=1`)
  assert.equal(args('owner-82'), '--profile owner --prefs ultra --route clay --hour 13 --seconds 45 --limit 90 --seed 1')
  assert.equal(args('wide-calm'), '--profile desktop-ultrawide --prefs ultra --route clay --hour 13 --seconds 45 --seed 1')
  assert.equal(args('wide-fire'), `${args('wide-calm')} --demolition drive`)
  for (const scene of ['tower', 'shops']) assert.equal(args(`${scene}-fire`), `--profile desktop --prefs ultra --demolition ${scene} --hour 13 --seconds 45 --seed 1`)
  for (const scene of ['tower', 'shops']) {
    const p = PRESETS[`phone-${scene}`]
    assert.equal(p.script, 'test/demolition-memory.mjs')
    assert.equal(p.args.join(' '), `--scene ${scene}`)
    assert.equal(p.metric, 'peakMiB')
    assert.equal(p.validity.scene, scene)
    assert.deepEqual(p.target, { value: 1640, text: '<1640 MiB (project budget <1200 MiB)', budget: 1200 })
  }
  for (const p of Object.values(PRESETS)) {
    assert.ok(p.metric && Number.isFinite(p.target.value) && p.validity.exclusiveGpu && p.minPairs === 3, p.name)
    assert.equal(p.validity.rockets, /--demolition|--scene/.test(p.args.join(' ')) ? 50 : 0, p.name)
  }
  assert.throws(() => getPreset('nope'), /unknown preset/)
  assert.throws(() => getPreset('toString'), /unknown preset/)
})

test('a folder is judged as built, a URL as deployed', () => {
  assert.deepEqual(captureArgs(FIRE, '/d', '/o.json').slice(-5), ['--built', '--dist', '/d', '--json', '/o.json'])
  assert.deepEqual(captureArgs(FIRE, 'https://voxels.world/', '/o.json').slice(-4, -2), ['--url', 'https://voxels.world/'])
  assert.throws(() => captureArgs(getPreset('phone-tower'), 'https://voxels.world/', '/o.json'), /dist folder/)
  assert.throws(() => captureArgs(getPreset('phone-shops'), 'https://voxels.world/', '/o.json'), /dist folder/)
  assert.deepEqual(captureArgs(getPreset('phone-shops'), '/d', '/o.json'), ['test/demolition-memory.mjs', '--scene', 'shops', '--dist', '/d', '--json', '/o.json'])
})

test('the order alternates AB, BA', () => {
  assert.deepEqual(schedule(5).map((a) => a.order), ['AB', 'BA', 'AB', 'BA', 'AB'])
  assert.deepEqual(schedule(2).map((a) => a.sides), [['base', 'cand'], ['cand', 'base']])
})

test('a slow run is a result; every exclusion rule says why and changes nothing', () => {
  const slow = capture({ over: 900, worst: 400, ok: false })
  assert.equal(evaluateRunValidity(slow, FIRE).valid, true)
  const cases = [
    [{ blockedS: 1.2 }, /^blocked/], [{ reversals: 1 }, /^reversed/], [{ dist: 200 }, /^short-distance/],
    [{ fired: 49 }, /^shot-mismatch/], [{ blasts: 48 }, /^shot-mismatch/], [{ contended: ['pid 1 (bake)'] }, /^shared-gpu/],
  ]
  for (const [change, why] of cases) {
    const c = capture(change), before = JSON.stringify(c), r = evaluateRunValidity(c, FIRE)
    assert.equal(r.valid, false, JSON.stringify(change))
    assert.match(r.exclusionReasons.join('\n'), why)
    assert.equal(JSON.stringify(c), before)
  }
  assert.equal(evaluateRunValidity(capture({ blockedS: 1.0 }), FIRE).valid, true)
  assert.match(evaluateRunValidity(capture(), FIRE, { sharedGpu: true }).exclusionReasons[0], /^shared-gpu/)
  assert.match(evaluateRunValidity({ ...capture(), sharedGpu: true }, FIRE).exclusionReasons[0], /^shared-gpu/)
  const fixed = getPreset('clay-fire-fixed')
  assert.match(evaluateRunValidity(capture({ scale: 0.9 }), fixed).exclusionReasons.join(), /scale-mismatch/)
  assert.match(evaluateRunValidity(capture({ shed: 3 }), fixed).exclusionReasons.join(), /shed-mismatch/)
  assert.equal(evaluateRunValidity(capture({ scale: 0.9, shed: 3 }), FIRE).valid, true)
  assert.match(evaluateRunValidity(null, FIRE).exclusionReasons[0], /^no-capture/)
  const pair = (b, c) => evaluatePair(evaluateRunValidity(capture(b), FIRE), evaluateRunValidity(capture(c), FIRE), FIRE).exclusionReasons.join()
  assert.equal(pair({ dist: 260 }, { dist: 275 }), '')
  assert.match(pair({ dist: 260 }, { dist: 276 }), /distance-drift/)
})

test('a void run names its reason, whether play-gate kept a string or a fault flag', () => {
  const reasons = (verdict) => evaluateRunValidity({ ...capture(), verdict }, FIRE).exclusionReasons
  assert.deepEqual(reasons({ ok: false, void: true, voidReason: 'gpu-error' }), ['void: gpu-error'])
  assert.deepEqual(reasons({ ok: false, void: true, voidReason: 'outside-window' }), ['void: outside-window'])
  assert.deepEqual(reasons({ ok: false, void: 'other checks drew', voidReason: 'gpu-error' }), ['void: other checks drew'])
  assert.deepEqual(reasons({ ok: false, void: true }), ['void'])
})

test('metrics are read from the histogram, the owner screen and the memory harness', () => {
  const calm = capture({ over: 7, scene: null })
  assert.equal(extractMetrics(calm).lateGaps, 7)
  assert.equal(extractMetrics({ profile: 'owner', screen: { locks: [{ refreshes: 2, late: 0.05 }], facts: { frames: 2000, fps: 80 } } }).lateGaps, 100)
  assert.equal(extractMetrics({ rows: { totalBytes: { most: 1600 * 1048576 } } }).peakMiB, 1600)
})

test('SHIP needs the gain, every pair and no guardrail regression', () => {
  const r = judged(three({ over: 100 }), [{ over: 70 }, { over: 75 }, { over: 60 }])
  assert.equal(r.verdict, 'SHIP')
  assert.equal(r.stats.lateGaps.medianDelta, -30)
  assert.deepEqual([r.stats.lateGaps.wins, r.stats.lateGaps.losses, r.stats.lateGaps.minDelta, r.stats.lateGaps.maxDelta], [3, 0, -40, -25])
  assert.equal(signP(3, 3), 0.125)
  assert.equal(judged(three({ over: 100 }), three({ over: 90 })).verdict, 'SHIP')
  assert.equal(judged(three({ over: 100 }), three({ over: 91 })).verdict, 'INCONCLUSIVE')
})

test('REJECT on a regression or a guardrail, whatever the gain', () => {
  const base = three({ over: 100 })
  assert.equal(judged(base, three({ over: 120 })).verdict, 'REJECT')
  const late = judged(base, [{ over: 50, late: 1 }, { over: 50 }, { over: 50 }])
  assert.equal(late.verdict, 'REJECT')
  assert.match(late.reasons[0], /lateCompiles/)
  // A late compile in a run that does not count still vetoes.
  assert.equal(judged([...base, { over: 100 }], [{ over: 50, late: 2, blockedS: 5 }, ...three({ over: 50 })]).verdict, 'REJECT')
  assert.match(judged(base, [{ over: 50 }, { over: 50 }, { over: 50, worst: 200 }]).reasons.join(), /worstGapMs: max/)
  assert.equal(judged(base, three({ over: 50, worst: 59 })).verdict, 'SHIP')
  assert.equal(judged(base, three({ over: 50, p95: 33.3 })).verdict, 'REJECT')
  assert.equal(judged(base, three({ over: 50, cold: 3 })).verdict, 'SHIP')
  assert.match(judged(base, three({ over: 50, cold: 4 })).reasons.join(), /coldDraws/)
  const crashed = buildPairs(rowsOf([...base, ...base], [...base, ...base]).map((row, i) => (i < 2 ? { ...row, cand: { capture: null } } : row)), FIRE)
  assert.equal(judgePairedSeries(crashed, FIRE).verdict, 'REJECT')
})

test('a few late gaps on a calm drive are noise, not a regression', () => {
  const calm = getPreset('clay-calm')
  assert.equal(judged(three({ over: 0 }), three({ over: 2 }), calm).verdict, 'INCONCLUSIVE')
  assert.equal(judged(three({ over: 0 }), three({ over: 5 }), calm).verdict, 'REJECT')
})

test('INCONCLUSIVE on too few pairs, one losing pair, or nothing to gain', () => {
  const few = judged(three({ over: 100 }), [{ over: 50 }, { over: 50 }, { over: 50, dist: 250 }])
  assert.equal(few.verdict, 'INCONCLUSIVE')
  assert.equal(few.validPairs, 2)
  assert.equal(judged(three({ over: 100 }), [{ over: 50 }, { over: 50 }, { over: 104 }]).verdict, 'INCONCLUSIVE')
  const calm = judged(three({ over: 0 }), three({ over: 0 }), getPreset('clay-calm'))
  assert.equal(calm.verdict, 'INCONCLUSIVE')
  assert.match(calm.reasons[0], /target/)
})

test('a shader gain under 0.4 ms is rejected', () => {
  const wide = getPreset('wide-calm')
  const run = (gpu) => judged(three({ gpu: 16 }), three({ gpu }), wide).verdict
  assert.equal(run(15.7), 'REJECT')
  assert.equal(run(15.6), 'SHIP')
  assert.equal(run(15.4), 'SHIP')
})

test('the owner preset also shows frame rate and whether 82 held', () => {
  const owner = getPreset('owner-82')
  const run = (late, steady) => ({ capture: { ...shot(owner), screen: { steady, locks: [{ refreshes: 2, late }], facts: { frames: 2000, fps: 80 } } } })
  const pairs = buildPairs([1, 2, 3].map((pair) => ({ pair, order: 'AB', base: run(0.05, null), cand: run(0.01, 82) })), owner)
  const judgement = judgePairedSeries(pairs, owner)
  assert.equal(judgement.verdict, 'SHIP')
  assert.match(buildScoreboard({ preset: owner, pairs, judgement }).md, /owner-82, frames a second \| — \| 80 \(80–80\) \| 80 \(80–80\) \| steady 82 \| 0 of 3 runs not steady \|/)
})

test('peak memory is judged from the memory harness for phone-tower and phone-shops', () => {
  for (const scene of ['tower', 'shops']) {
    const phone = getPreset(`phone-${scene}`)
    const memory = (mib, fired = 50) => ({ capture: { scene, rows: { totalBytes: { most: mib * 1048576 } }, volley: { fired, blasts: fired }, verdict: { ok: false, failures: ['total over budget'] } } })
    const rows = [1, 2, 3].map((pair) => ({ pair, order: 'AB', base: memory(1700), cand: memory(1600) }))
    const pairs = buildPairs(rows, phone), r = judgePairedSeries(pairs, phone)
    assert.equal(r.verdict, 'SHIP')
    assert.match(buildScoreboard({ preset: phone, pairs, judgement: r }).md, /40 headroom at worst/)
  }
})

test('the scoreboard keeps the campaign columns, the worst run and every excluded run', () => {
  const pairs = buildPairs(rowsOf([{ over: 100 }, { over: 110 }, { over: 120 }, { over: 100 }], [{ over: 60 }, { over: 70 }, { over: 90 }, { over: 1, blockedS: 4 }]), FIRE)
  const judgement = judgePairedSeries(pairs, FIRE)
  const { json, md } = renderScoreboard({ preset: FIRE, pairs, judgement, base: '/a', cand: '/b' })
  assert.match(md, /\| Metric \| Original baseline \| Previous main \| Candidate \| Target \| Remaining gap \|/)
  assert.match(md, /\| clay-fire, late gaps \| — \| 110 \(100–120\) \| 70 \(60–90\) \| 0 gaps >25 ms, 50\/50 shots\/blasts \| 70 median, 90 at worst \|/)
  assert.match(md, /## Excluded pairs\n\n- Pair 4 \(BA\): cand blocked/)
  assert.equal(json.captures.length, 8)
  assert.equal(json.excludedPairs.length, 1)
  const next = buildScoreboard({ preset: FIRE, pairs, judgement, original: json })
  assert.equal(next.json.rows[0].originalBaseline, '110 (100–120)')
})

test('a series stops once enough pairs count, keeps the lost ones, and judge reads it back', () => {
  const out = join(tmp, 'series'), calls = []
  const run = (command, { attempt, side, file }) => {
    calls.push(side)
    if (attempt === 1 && side === 'cand') return 3
    writeFileSync(file, JSON.stringify(capture({ over: side === 'base' ? 100 : 60 })))
    return 1
  }
  const { matched } = runSeries({ preset: FIRE, base: '/a', cand: '/b', pairs: 3, maxAttempts: 6, out, run })
  assert.deepEqual(calls, ['base', 'cand', 'cand', 'base', 'base', 'cand', 'cand', 'base'])
  assert.match(matched.pairs[0].exclusionReasons[0], /cand no-capture/)
  assert.equal(JSON.parse(readFileSync(join(out, 'matched.json'), 'utf8')).pairs.length, 4)
  const r = ab('judge', join(out, 'matched.json'), '--out', join(tmp, 'judged'), '--json')
  // Three clean wins, but the candidate failed to capture once and the base never did.
  assert.equal(r.status, 2, r.stderr)
  assert.equal(JSON.parse(r.stdout).validPairs, 3)
  assert.match(readFileSync(join(tmp, 'judged', 'scoreboard.md'), 'utf8'), /no-capture/)
})

test('--dry-run prints the exact queue and gate commands as clean JSON', () => {
  const r = ab('run', '--base', '/tmp/a', '--cand', '/tmp/b', '--preset', 'clay-fire', '--pairs', '3', '--out', join(tmp, 'dry'), '--dry-run', '--json')
  assert.equal(r.status, 0, r.stderr)
  const dry = JSON.parse(r.stdout)
  assert.equal(dry.attempts.length, 6)
  assert.deepEqual(dry.attempts.slice(0, 3).map((a) => a.runs.map((x) => x.side).join()), ['base,cand', 'cand,base', 'base,cand'])
  const file = join(tmp, 'dry', '01-base.json')
  assert.deepEqual(dry.attempts[0].runs[0].command, [
    process.execPath, 'engine/heavy.ts', 'gpu', '--alone', '--label', 'ab-clay-fire', '--',
    process.execPath, 'engine/test/play-gate.mjs', '--profile', 'desktop', '--prefs', 'ultra', '--route', 'clay', '--hour', '13', '--seconds', '45', '--seed', '1', '--demolition', 'drive',
    '--built', '--dist', '/tmp/a', '--json', file,
  ])
  const rShops = ab('run', '--base', '/tmp/a', '--cand', '/tmp/b', '--preset', 'phone-shops', '--pairs', '3', '--out', join(tmp, 'dry-shops'), '--dry-run', '--json')
  assert.equal(rShops.status, 0, rShops.stderr)
  const dryShops = JSON.parse(rShops.stdout)
  assert.deepEqual(dryShops.attempts[0].runs[0].command, [
    process.execPath, 'engine/heavy.ts', 'gpu', '--alone', '--label', 'ab-phone-shops', '--',
    process.execPath, 'engine/test/demolition-memory.mjs', '--scene', 'shops', '--dist', '/tmp/a', '--json', join(tmp, 'dry-shops', '01-base.json'),
  ])
})

test('presets lists as JSON and bad usage exits 64', () => {
  assert.equal(JSON.parse(ab('presets', '--json').stdout).length, 10)
  for (const bad of [['run'], ['run', '--preset', 'clay-fire'], ['nope'], ['presets', '--x'], ['run', '--base', '/no', '--cand', '/no', '--preset', 'clay-calm']]) {
    assert.equal(ab(...bad).status, 64, bad.join(' '))
  }
})

test('no cold draws is zero, so a candidate that starts making them is caught', () => {
  assert.equal(extractMetrics({ recorder: {} }).coldDraws, 0)
  assert.equal(extractMetrics({}).coldDraws, null)
  const r = judged(three({ over: 100, recorder: {} }), three({ over: 50, recorder: { coldDraws: 2 } }))
  assert.equal(r.verdict, 'REJECT')
  assert.match(r.reasons.join(), /coldDraws: median 0 → 2/)
})

test('a harness exit of 3 excludes the run, and repeated ones reject the candidate', () => {
  for (const exitCode of [3, 137, 143]) assert.match(evaluateRunValidity(capture(), FIRE, { exitCode }).exclusionReasons.join(), /^harness-failed: play-gate exited/)
  for (const exitCode of [0, 1]) assert.equal(evaluateRunValidity(capture(), FIRE, { exitCode }).valid, true)
  assert.match(evaluateRunValidity(null, FIRE, { exitCode: 3 }).exclusionReasons.join(), /no-capture.*harness-failed/)
  const series = (broken) => {
    const rows = rowsOf(Array(5).fill({ over: 100 }), Array(5).fill({ over: 50 }))
    rows.forEach((row, i) => { row.base.exitCode = 1; row.cand.exitCode = i < broken ? 3 : 1 })
    return judgePairedSeries(buildPairs(rows, FIRE), FIRE)
  }
  assert.equal(series(0).verdict, 'SHIP')
  assert.equal(series(1).verdict, 'INCONCLUSIVE')
  assert.equal(series(2).verdict, 'REJECT')
  assert.match(series(2).reasons.join(), /crashes/)
})

test('a compile started in play counts even when none ended late', () => {
  const pipelines = { latePipelineCompiles: 0, playCompilesStarted: 2 }
  assert.equal(extractMetrics({ pipelines }).lateCompiles, 2)
  assert.equal(extractMetrics({ pipelines: { latePipelineCompiles: 1 } }).lateCompiles, 1)
  assert.equal(extractMetrics({}).lateCompiles, null)
  const r = judged(three({ over: 100 }), three({ over: 50, pipelines }))
  assert.equal(r.verdict, 'REJECT')
  assert.match(r.reasons.join(), /lateCompiles/)
})

test('the worst gap vetoes only over 40 ms; p95 and p99 keep the plain 20%', () => {
  const run = (worst, p95 = 16.8) => judged(three({ over: 100, worst: 16.8 }), three({ over: 50, worst, p95 }))
  assert.equal(run(33.4).verdict, 'SHIP')
  assert.equal(run(40).verdict, 'SHIP')
  assert.equal(run(50).verdict, 'REJECT')
  assert.equal(run(33.4, 33.4).verdict, 'REJECT')
})

test('a time under its target can still be judged: a shader gain under 0.4 ms is rejected there too', () => {
  const wide = getPreset('wide-calm')
  assert.equal(judged(three({ gpu: 10 }), three({ gpu: 9.8 }), wide).verdict, 'REJECT')
  assert.equal(judged(three({ over: 0, gpu: 10 }), three({ over: 0, gpu: 9.8 }), FIRE, { metric: 'gpuMedianMs' }).verdict, 'REJECT')
  assert.equal(judged(three({ over: 0 }), three({ over: 0 }), FIRE).verdict, 'INCONCLUSIVE')
})

test('GPU time falls back to the march time when the pass total reads zero', () => {
  assert.equal(extractMetrics({ samples: [{ gpuMs: 8, passes: { totalGpuMs: 0 } }] }).gpuMedianMs, 8)
  assert.equal(extractMetrics({ samples: [{ gpuMs: 8, passes: { totalGpuMs: 11 } }] }).gpuMedianMs, 11)
})

test('a capture of another route or scene is not the preset\'s', () => {
  const why = (c, p) => evaluateRunValidity(c, p).exclusionReasons.join()
  assert.match(why(capture({ route: 'columbus' }), FIRE), /preset-mismatch: route columbus/)
  assert.match(why(capture({ scene: 'tower' }), FIRE), /preset-mismatch: demolition tower, not drive/)
  assert.match(why(capture(), getPreset('clay-calm')), /preset-mismatch: demolition drive, not none/)
  const phoneShops = { scene: 'shops', rows: { totalBytes: { most: 1 } }, volley: { fired: 50, blasts: 50 } }
  assert.match(why(phoneShops, getPreset('phone-tower')), /preset-mismatch: demolition shops, not tower/)
  assert.equal(evaluateRunValidity(phoneShops, getPreset('phone-shops')).valid, true)
  const phoneTower = { scene: 'tower', rows: { totalBytes: { most: 1 } }, volley: { fired: 50, blasts: 50 } }
  assert.match(why(phoneTower, getPreset('phone-shops')), /preset-mismatch: demolition tower, not shops/)
})

test('excess is counted over the preset\'s frame budget', () => {
  const pace = { refreshMs: 6.1, gapsInRefreshes: { 1: 10, 2: 100, 3: 5, 5: 1 } }
  assert.equal(extractMetrics({ profile: 'owner', pace }).excessMs, 48.8)
  assert.equal(extractMetrics({ profile: 'desktop', pace }).excessMs, 695.4)
})

test('duration drift reads the same from either side', () => {
  const drift = (a, b) => evaluatePair(evaluateRunValidity(capture({ duration: a }), FIRE), evaluateRunValidity(capture({ duration: b }), FIRE), FIRE).exclusionReasons.join()
  assert.match(drift(23, 25.4), /duration-drift/)
  assert.match(drift(25.4, 23), /duration-drift/)
  assert.equal(drift(23, 25.2), '')
})

test('a gain inside the noise of a small count does not ship', () => {
  assert.equal(judged(three({ over: 5 }), three({ over: 4 })).verdict, 'INCONCLUSIVE')
  assert.equal(judged(three({ over: 8 }), three({ over: 5 })).verdict, 'SHIP')
})

test('bad input says what was given, what was expected and what to run', () => {
  const out = join(tmp, 'bad')
  const no = (args, ...want) => {
    const r = ab(...args)
    assert.equal(r.status, 64, `${args.join(' ')}\n${r.stdout}${r.stderr}`)
    for (const w of want) assert.match(r.stderr, w, args.join(' '))
  }
  const run = (...more) => ['run', '--base', '/no/base', '--cand', '/no/cand', '--preset', 'clay-calm', '--out', out, ...more]
  no(run(), /--base "\/no\/base"/, /\/no\/base\/sf\/index\.html/, /node engine\/sf\/build\.ts --fast --out <dir>/)
  no(['run', '--base', 'http://', '--cand', '/b', '--preset', 'clay-calm'], /"http:\/\/" is not a URL/)
  no(['run', '--base', 'https://voxels.world/', '--cand', '/b', '--preset', 'phone-tower'], /reads a built folder/)
  no(run('--pairs', '2'), /needs --pairs 3 or more/)
  no(run('--metric', 'peakMiB'), /does not measure peakMiB/)
  no(run('--metric', 'nope'), /unknown metric "nope"/, /usage:/)
  no(['run', '--base=/a', '--cand=/b', '--preset=nope'], /unknown preset "nope"/, /ab\.mjs presets/)
  no(['judge', join(tmp, 'none.json')], /is not there/, /ab\.mjs run/)
  const bad = join(tmp, 'bad.json')
  writeFileSync(bad, '{"preset":"clay-fire"}')
  no(['judge', bad], /not an array/)
  writeFileSync(bad, '{')
  no(['judge', bad], /is not JSON/)
  writeFileSync(bad, JSON.stringify({ preset: 'clay-fire', pairs: [] }))
  no(['judge', bad, '--original', join(tmp, 'none.json')], /--original .* is not there/)
})

test('--flag=value and <command> --help work', () => {
  const r = ab('run', '--base=/tmp/a', '--cand=/tmp/b', '--preset=clay-fire', '--pairs=3', '--dry-run', '--json')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(JSON.parse(r.stdout).preset, 'clay-fire')
  for (const command of ['run', 'judge', 'presets']) {
    const help = ab(command, '--help')
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /usage:/)
  }
})

test('presets --verbose / -v prints full runner flags and validity, plain presets stays concise, and run --pairs 1 still exits 64 (#2883)', () => {
  const plain = ab('presets')
  assert.equal(plain.status, 0, plain.stderr)
  assert.doesNotMatch(plain.stdout, /runner:/)
  assert.doesNotMatch(plain.stdout, /validity:/)
  assert.doesNotMatch(plain.stdout, /--built --dist <dist>/)

  const verbose = ab('presets', '--verbose')
  assert.equal(verbose.status, 0, verbose.stderr)
  const shortVerbose = ab('presets', '-v')
  assert.equal(shortVerbose.status, 0, shortVerbose.stderr)
  assert.equal(shortVerbose.stdout, verbose.stdout)
  assert.ok(verbose.stdout.trim().split('\n').length > plain.stdout.trim().split('\n').length)
  assert.match(verbose.stdout, /runner:\s+node engine\/test\/play-gate\.mjs --profile desktop --prefs ultra --route clay --hour 13 --seconds 45 --seed 1 --demolition drive --built --dist <dist> --json <out\.json>/)
  assert.match(verbose.stdout, /runner:\s+node engine\/test\/demolition-memory\.mjs --scene tower --dist <dist> --json <out\.json>/)
  assert.match(verbose.stdout, /validity:\s+minPairs 3/)

  // Optional preset name filter works with --verbose, -v, plain, and --json.
  const oneVerbose = ab('presets', '--verbose', 'clay-fire')
  assert.equal(oneVerbose.status, 0, oneVerbose.stderr)
  assert.match(oneVerbose.stdout, /^clay-fire\s+Clay St drive with 50 rockets/m)
  assert.match(oneVerbose.stdout, /engine\/test\/play-gate\.mjs .*--demolition drive --built --dist <dist> --json <out\.json>/)
  assert.doesNotMatch(oneVerbose.stdout, /phone-tower/)

  const oneJson = ab('presets', '--json', 'phone-shops')
  assert.equal(oneJson.status, 0, oneJson.stderr)
  assert.deepEqual(JSON.parse(oneJson.stdout).map((p) => p.name), ['phone-shops'])

  // Parity across ALL 10 presets: `presets --verbose` runner line must match the exact command
  // after `--` in `ab.mjs run --dry-run --json` (normalizing execPath, --dist, and --json).
  for (const p of Object.values(PRESETS)) {
    const vRes = ab('presets', '--verbose', p.name)
    assert.equal(vRes.status, 0, `${p.name}: ${vRes.stderr}`)
    const runnerLine = vRes.stdout.split('\n').find((line) => /^\s*runner:\s+/.test(line))
    assert.ok(runnerLine, `missing runner line for ${p.name}:\n${vRes.stdout}`)
    const runnerCmd = runnerLine.replace(/^\s*runner:\s+/, '').trim()

    const dryRes = ab('run', '--base', '/tmp/a', '--cand', '/tmp/b', '--preset', p.name, '--pairs', '3', '--out', join(tmp, `parity-${p.name}`), '--dry-run', '--json')
    assert.equal(dryRes.status, 0, `${p.name}: ${dryRes.stderr}`)
    const dryRun = JSON.parse(dryRes.stdout).attempts[0].runs[0]
    const sep = dryRun.command.indexOf('--')
    assert.ok(sep >= 0, `expected -- separator in heavyCommand for ${p.name}`)
    const afterSep = dryRun.command.slice(sep + 1).map((tok, i) => {
      if (i === 0 && tok === process.execPath) return 'node'
      if (tok === '/tmp/a') return '<dist>'
      if (tok === dryRun.file) return '<out.json>'
      return tok
    })
    assert.equal(runnerCmd, afterSep.join(' '), `runner parity mismatch for ${p.name}`)
  }

  // Bad preset name, unknown short flag, --verbose value, run/judge given nothing but -v, and run --pairs 1 all exit 64.
  assert.equal(ab('presets', 'nope').status, 64)
  const badShort = ab('presets', '-x')
  assert.equal(badShort.status, 64)
  assert.match(badShort.stderr, /unknown flag "-x"/)
  assert.equal(ab('presets', '--verbose=yes').status, 64)
  assert.equal(ab('run', '-v').status, 64)
  assert.equal(ab('judge', '-v').status, 64)
  const pairsOne = ab('run', '--base', '/tmp/a', '--cand', '/tmp/b', '--preset', 'clay-fire', '--pairs', '1', '--dry-run')
  assert.equal(pairsOne.status, 64)
  assert.match(pairsOne.stderr, /--pairs 1 can never give a verdict: clay-fire needs --pairs 3 or more/)
})

const MIB = 1048576
/** A capture with the demolition record play-gate.mjs keeps beside the volley's counts. */
const diagnosed = (demolition, o = {}) => { const c = capture(o); return { ...c, demolition: { ...c.demolition, ...demolition } } }
const LOUD = {
  alerts: ['vehicle_overlap', 'asleep_unsupported', 'asleep_unsupported'], paged: { impacts: { count: 50, masks: 50, wall: 36.07 } },
  samples: [{ js: 700 * MIB }, { js: 844.46 * MIB }, { js: null }, {}],
}
const LOUD_DIAGNOSTICS = { alerts: { asleep_unsupported: 2, vehicle_overlap: 1 }, impactWallMs: 36.1, impactMasks: 50, jsPeakMiB: 844.5, minScale: 1, maxShed: 0 }
/** What a capture without a demolition record says: only where the governor held it. */
const calmDiagnostics = (minScale, maxShed) => ({ alerts: null, impactWallMs: null, impactMasks: null, jsPeakMiB: null, minScale, maxShed })
/** The lines of the `## Every capture` table: header, rule, rows. */
const captureTable = (text) => { const lines = text.split('\n'), at = lines.indexOf('## Every capture') + 2; return lines.slice(at, lines.indexOf('', at)) }

test('extractDiagnostics reads alerts, impact wall time and the JS peak, or null (#2883)', () => {
  const c = diagnosed(LOUD), before = JSON.stringify(c)
  assert.deepEqual(extractDiagnostics(c), LOUD_DIAGNOSTICS)
  assert.deepEqual(Object.keys(extractDiagnostics(c).alerts), ['asleep_unsupported', 'vehicle_overlap'])
  assert.equal(JSON.stringify(c), before)
  const memory = { scene: 'tower', rows: { totalBytes: { most: MIB } }, volley: { fired: 50, blasts: 50 } }
  const silent = { demolition: { alerts: [], samples: [], paged: { impacts: { wall: NaN, masks: '50' } } } }
  for (const none of [null, undefined, {}, memory, silent, { demolition: { alerts: 'x', samples: {}, paged: null } }]) assert.equal(extractDiagnostics(none), null)
  assert.deepEqual(extractDiagnostics({ demolition: { paged: { impacts: { wall: 0, masks: 0 } } } }), { alerts: null, impactWallMs: 0, impactMasks: 0, jsPeakMiB: null, minScale: null, maxShed: null })
})

test('extractDiagnostics reads the lowest scale and the most steps shed, with or without a demolition (#2883)', () => {
  const at = (scale, shed) => ({ scale, governor: { shed } })
  const calm = { ...capture({ scene: null }), samples: [at(1, 0), at(0.875, 4), at(0.925, 10)], governor: { scale: 0.9, shed: 8 } }
  assert.equal(calm.demolition, undefined)
  assert.deepEqual(extractDiagnostics(calm), calmDiagnostics(0.875, 10))
  // The run's last state counts too, and a sample's own scale is the one read.
  assert.deepEqual(extractDiagnostics({ ...calm, governor: { scale: 0.85, shed: 12 } }), calmDiagnostics(0.85, 12))
  assert.deepEqual(extractDiagnostics({ samples: [{ scale: 0.9, governor: { scale: 0.5, shed: 1 } }] }), calmDiagnostics(0.9, 1))
  assert.deepEqual(extractDiagnostics({ governor: { scale: 0.87654, shed: 0 } }), calmDiagnostics(0.877, 0))
  assert.deepEqual(extractDiagnostics({ samples: [{ scale: 0.7 }] }), calmDiagnostics(0.7, null))
  assert.deepEqual(extractDiagnostics({ samples: [{ governor: { shed: 3 } }] }), calmDiagnostics(null, 3))
  // No reading: negative, not finite, not a number, or no sample at all.
  assert.deepEqual(extractDiagnostics({ samples: [null, at(-1, -2), at(NaN, Infinity), at('0.1', '99'), {}, at(0.95, 2)], governor: { scale: -Infinity, shed: NaN } }), calmDiagnostics(0.95, 2))
  for (const samples of [undefined, null, 'x', {}, [], [null, at(-1, -1), at(NaN, NaN)]]) assert.equal(extractDiagnostics({ samples, governor: null }), null)
  // More samples than a call takes arguments.
  assert.deepEqual(extractDiagnostics({ samples: Array.from({ length: 300_000 }, (_, i) => (i === 150_000 ? at(0.7, 9) : at(1, 0))) }), calmDiagnostics(0.7, 9))
})

test('an alert name cannot reach a prototype, and one named like a method still counts (#2883)', () => {
  const { alerts } = extractDiagnostics({ demolition: { alerts: ['__proto__', 'constructor', 'prototype', '', null, 7, { a: 1 }, 'toString', 'toString', 'late'] } })
  assert.deepEqual(alerts, { late: 1, toString: 2 })
  assert.equal(Object.getPrototypeOf(alerts), Object.prototype)
  assert.equal(extractDiagnostics({ demolition: { alerts: ['__proto__', 'constructor'] } }), null)
  assert.equal({}.late, undefined)
})

test('extractDiagnostics takes a long recording, trims names and refuses negative readings (#2883)', () => {
  // More samples than a call takes arguments: a spread into Math.max throws here.
  const samples = Array.from({ length: 300_000 }, (_, i) => ({ js: i === 150_000 ? 900 * MIB : 800 * MIB }))
  assert.equal(extractDiagnostics({ demolition: { samples } }).jsPeakMiB, 900)
  const read = (demolition) => extractDiagnostics({ demolition })
  assert.deepEqual(read({ alerts: [' late ', 'late', 'late\r\n', '  ', '\t\n', ' __proto__ ', 'a'] }).alerts, { a: 1, late: 3 })
  assert.equal(read({ alerts: ['   '], samples: [{ js: -1 }, null], paged: { impacts: { wall: -0.01, masks: -1 } } }), null)
  assert.deepEqual(read({ samples: [{ js: -5 * MIB }, { js: 0 }, { js: Infinity }], paged: { impacts: { wall: 0, masks: 0 } } }), { alerts: null, impactWallMs: 0, impactMasks: 0, jsPeakMiB: 0, minScale: null, maxShed: null })
})

test('a verbose table survives malformed stored runs and carriage returns (#2883)', () => {
  const pairs = buildPairs(rowsOf(three({ over: 100 }), three({ over: 60 })), FIRE), judgement = judgePairedSeries(pairs, FIRE)
  const rowWith = (cand) => captureTable(buildScoreboard({ preset: FIRE, pairs: [{ ...pairs[0], cand: { ...pairs[0].cand, ...cand } }], judgement, verbose: true }).md).at(-1)
  for (const alerts of [['late', 'late'], 'late', 7, true, null, {}]) {
    assert.equal(rowWith({ diagnostics: { ...LOUD_DIAGNOSTICS, alerts } }), '| 1 | AB | cand | yes | 60 | 50 | 0 | — | 23 | 1 / 0 | 36.1 | 844.5 | — | — |', JSON.stringify(alerts))
  }
  assert.equal(rowWith({ work: undefined }), '| 1 | AB | cand | yes | 60 | 50 | 0 | — | — | 1 / 0 | — | — | — | — |')
  assert.equal(rowWith({ exclusionReasons: ['a\r\nb\rc\nd|e'] }), '| 1 | AB | cand | yes | 60 | 50 | 0 | — | 23 | 1 / 0 | — | — | — | a b c d\\|e |')
  // An older matched.json has no scale or shed, and a stored one may hold anything there.
  const governed = (minScale, maxShed) => rowWith({ diagnostics: { ...LOUD_DIAGNOSTICS, minScale, maxShed } }).split(' | ')[9]
  for (const [scale, shed, text] of [[0.875, 10, '0.875 / 10'], [1, 2, '1 / 2'], [0, 0, '0 / 0'], [0.9, null, '0.9 / —'], [undefined, 4, '— / 4'], [undefined, undefined, '—'], [-1, NaN, '—'], ['1', {}, '—']]) assert.equal(governed(scale, shed), text)
  assert.equal(rowWith({ diagnostics: null }).split(' | ')[9], '—')
})

test('diagnostics follow a run into the pairs and scoreboard.json, and judge nothing (#2883)', () => {
  const rows = (demolition) => rowsOf(three({ over: 100 }), three({ over: 60 })).map((row) => ({ ...row, cand: { capture: diagnosed(demolition, { over: 60 }) } }))
  const pairs = buildPairs(rows(LOUD), FIRE), judgement = judgePairedSeries(pairs, FIRE)
  assert.deepEqual(judgement, judgePairedSeries(buildPairs(rows({}), FIRE), FIRE))
  assert.deepEqual(pairs[0].base.diagnostics, calmDiagnostics(1, 0))
  assert.deepEqual(pairs[0].cand.diagnostics, LOUD_DIAGNOSTICS)
  // A run read back from matched.json has no capture: it keeps what it had, and an older one has none.
  assert.deepEqual(buildPairs(pairs, FIRE)[0].cand.diagnostics, LOUD_DIAGNOSTICS)
  assert.equal(buildPairs([{ pair: 1, order: 'AB', base: { metrics: {} } }], FIRE)[0].base.diagnostics, null)
  const { captures } = buildScoreboard({ preset: FIRE, pairs, judgement }).json
  assert.deepEqual(captures.map((c) => c.diagnostics), [0, 1, 2].flatMap(() => [calmDiagnostics(1, 0), LOUD_DIAGNOSTICS]))
})

test('the default scoreboard is unchanged, and verbose adds five columns to its captures (#2883)', () => {
  const rows = rowsOf(three({ over: 100 }), three({ over: 60 }))
  rows[0].cand.capture = diagnosed(LOUD, { over: 60, duration: 24.06, scale: 0.875, shed: 10 })
  rows[1].cand.capture = diagnosed({ alerts: ['a|b\nc'] }, { over: 60 })
  rows[2].cand.capture = null
  const pairs = buildPairs(rows, FIRE), judgement = judgePairedSeries(pairs, FIRE)
  const board = (more) => buildScoreboard({ preset: FIRE, pairs, judgement, base: '/a', cand: '/b', ...more })
  const plain = board({}).md
  assert.equal(board({ verbose: false }).md, plain)
  assert.equal(plain, `# A/B gate · clay-fire: INCONCLUSIVE

Clay St drive with 50 rockets. Base \`/a\`, candidate \`/b\`. 2 valid pairs, 1 excluded. Medians with ranges over valid pairs; † marks a single pair.

- only 2 valid pairs of the 3 needed (1 excluded)
- Next: Run more pairs (--pairs 5 --max-attempts 10) on an idle GPU, or read the exclusion reasons if pairs were lost.

| Metric | Original baseline | Previous main | Candidate | Target | Remaining gap |
| --- | --- | --- | --- | --- | --- |
| clay-fire, late gaps | — | 100 (100–100) | 60 (60–60) | 0 gaps >25 ms, 50/50 shots/blasts | 60 median, 60 at worst |
| clay-fire, excess over the frame budget (ms, whole refreshes) | — | 1670 (1670–1670) | 1002 (1002–1002) | track | — |
| clay-fire, median GPU time (ms) | — | 10 (10–10) | 10 (10–10) | track | — |
| clay-fire, worst gap (ms) | — | 50 (50–50) | 50 (50–50) | track | — |
| clay-fire, p95 gap (ms) | — | 16.8 (16.8–16.8) | 16.8 (16.8–16.8) | track | — |
| clay-fire, p99 gap (ms) | — | 16.8 (16.8–16.8) | 16.8 (16.8–16.8) | track | — |
| clay-fire, pipeline compiles in play | — | 0 (0–0) | 0 (0–0) | 0 | 0 median, 0 at worst |
| clay-fire, cold draws | — | 2 (2–2) | 2 (2–2) | track | — |

Paired lateGaps deltas (candidate − base): -40, -40. 2 wins, 0 ties, 0 losses, sign test p=0.25.

## Every capture

| Pair | Order | Side | Counted | lateGaps | Worst gap ms | Late compiles | Exit | Excluded because |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | AB | base | yes | 100 | 50 | 0 | — | — |
| 1 | AB | cand | yes | 60 | 50 | 0 | — | — |
| 2 | BA | base | yes | 100 | 50 | 0 | — | — |
| 2 | BA | cand | yes | 60 | 50 | 0 | — | — |
| 3 | AB | base | no | 100 | 50 | 0 | — | its partner or the pair |
| 3 | AB | cand | no | — | — | — | — | no-capture: the harness wrote no JSON |

## Excluded pairs

- Pair 3 (AB): cand no-capture: the harness wrote no JSON; shot-mismatch: 50/50 against undefined/undefined
`)

  const verbose = board({ verbose: true })
  assert.deepEqual(verbose.json, board({}).json)
  assert.deepEqual(captureTable(verbose.md), [
    '| Pair | Order | Side | Counted | lateGaps | Worst gap ms | Late compiles | Exit | Duration s | Scale / shed | Impact wall ms | JS peak MiB | Alerts | Excluded because |',
    `|${' --- |'.repeat(14)}`,
    '| 1 | AB | base | yes | 100 | 50 | 0 | — | 23 | 1 / 0 | — | — | — | — |',
    '| 1 | AB | cand | yes | 60 | 50 | 0 | — | 24.06 | 0.875 / 10 | 36.1 | 844.5 | asleep_unsupported×2, vehicle_overlap | — |',
    '| 2 | BA | base | yes | 100 | 50 | 0 | — | 23 | 1 / 0 | — | — | — | — |',
    '| 2 | BA | cand | yes | 60 | 50 | 0 | — | 23 | 1 / 0 | — | — | a\\|b c | — |',
    '| 3 | AB | base | no | 100 | 50 | 0 | — | 23 | 1 / 0 | — | — | — | its partner or the pair |',
    '| 3 | AB | cand | no | — | — | — | — | — | — | — | — | — | no-capture: the harness wrote no JSON |',
  ])
  // Nothing but that table moves.
  assert.equal(verbose.md.replace(captureTable(verbose.md).join('\n'), captureTable(plain).join('\n')), plain)
})

test('--verbose and -v are switches of run, judge and presets (#2883)', () => {
  for (const command of ['run', 'judge', 'presets']) {
    for (const flag of ['--verbose', '-v']) {
      assert.deepEqual(parseArgs([command, flag, 'x']), { command, opts: { verbose: true }, args: ['x'] })
      assert.throws(() => parseArgs([command, `${flag}=1`]), new RegExp(`^Error: ${flag} takes no value, not "1"$`))
      assert.equal(ab(command, `${flag}=1`).status, 64)
    }
  }
  const dry = ab('run', '--base', '/tmp/a', '--cand', '/tmp/b', '--preset', 'clay-fire', '--out', join(tmp, 'dry-verbose'), '--dry-run', '-v')
  assert.equal(dry.status, 0, dry.stderr)
  assert.equal(dry.stdout.trim().split('\n').length, 12)
})

test('judge takes a series folder, and --verbose prints the scoreboard without writing one (#2883)', () => {
  const dir = join(tmp, 'folder'), file = join(dir, 'matched.json')
  const run = (command, { side, file: to }) => { writeFileSync(to, JSON.stringify(side === 'base' ? capture({ over: 100 }) : diagnosed(LOUD, { over: 60 }))); return 1 }
  runSeries({ preset: FIRE, base: '/a', cand: '/b', pairs: 3, maxAttempts: 3, out: dir, run })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).pairs[0].cand.diagnostics, LOUD_DIAGNOSTICS)
  const held = readdirSync(dir)

  const plain = ab('judge', file)
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stdout, /^SHIP: .*\nnext: .*\n3 valid pairs, 0 excluded\n$/)
  assert.equal(ab('judge', dir).stdout, plain.stdout)

  const verbose = ab('judge', dir, '--verbose')
  assert.equal(verbose.status, 0, verbose.stderr)
  assert.ok(verbose.stdout.startsWith(`${plain.stdout}\n# A/B gate · clay-fire: SHIP\n`), verbose.stdout)
  assert.match(verbose.stdout, /\| 1 \| AB \| cand \| yes \| 60 \| 50 \| 0 \| 1 \| 23 \| 1 \/ 0 \| 36\.1 \| 844\.5 \| asleep_unsupported×2, vehicle_overlap \| — \|/)
  const short = ab('judge', file, '-v')
  assert.equal(short.status, 0, short.stderr)
  assert.equal(short.stdout, verbose.stdout)

  const { captures, ...summary } = JSON.parse(ab('judge', dir, '-v', '--json').stdout)
  assert.deepEqual(captures[1].diagnostics, LOUD_DIAGNOSTICS)
  assert.deepEqual(summary, JSON.parse(ab('judge', dir, '--json').stdout))
  assert.deepEqual(readdirSync(dir), held)

  const out = join(tmp, 'folder-judged'), md = () => readFileSync(join(out, 'scoreboard.md'), 'utf8')
  assert.equal(ab('judge', dir, '--out', out).status, 0)
  assert.doesNotMatch(md(), /Duration s/)
  assert.equal(ab('judge', dir, '--out', out, '--verbose').status, 0)
  assert.match(md(), /\| Exit \| Duration s \| Scale \/ shed \| Impact wall ms \| JS peak MiB \| Alerts \| Excluded because \|/)

  const empty = join(tmp, 'empty')
  mkdirSync(empty)
  const missing = ab('judge', empty, '--verbose')
  assert.equal(missing.status, 64)
  assert.ok(missing.stderr.includes(`matched.json ${join(empty, 'matched.json')} is not there: give the matched.json of a series`), missing.stderr)
  assert.equal(existsSync(join(empty, 'scoreboard.md')), false)
})
