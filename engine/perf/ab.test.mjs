// The A/B gate's rules and command line (#2862), on made captures: no GPU, no browser.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  PRESETS, buildPairs, buildScoreboard, captureArgs, evaluatePair, evaluateRunValidity, extractMetrics, getPreset, judgePairedSeries, renderScoreboard, schedule, signP,
} from './ab-lib.mjs'
import { runSeries } from './ab.mjs'

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'ab.mjs')
const tmp = mkdtempSync(join(tmpdir(), 'vw-ab-test-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const ab = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, VW_HEAVY_JOB: '' } })

/** A capture as play-gate.mjs writes one, for the clay-fire preset unless told otherwise. */
function capture({ over = 100, worst = 50, late = 0, cold = 2, gpu = 10, dist = 276, blockedS = 0, reversals = 0, fired = 50, blasts = 50, scale = 1, shed = 0, contended = [], p95 = 16.8, profile = 'desktop', ok = false, duration = 23 } = {}) {
  return {
    profile, site: 'the built folder, commit abc123, release 1', device: { canvas: [1920, 1080] }, contended, pageErrors: [], traced: false,
    verdict: { ok, failures: [], ...(contended.length ? { void: 'other checks drew' } : {}) },
    summary: { durationS: duration, worstGapMs: worst, gapP95Ms: p95, gapP99Ms: p95 },
    pace: { refreshMs: 16.7, gapsInRefreshes: { 1: 1200, 2: over } },
    pipelines: { latePipelineCompiles: late }, recorder: { coldDraws: cold },
    demolition: { limitMs: 25, over, fired, blasts },
    chase: { distM: dist, blockedS, reversals, unsticks: 0, leftCar: false, error: null, arrivedAtS: 22.9 },
    samples: [{ scale, governor: { scale, shed }, passes: { totalGpuMs: gpu } }], governor: { scale, shed },
  }
}
const FIRE = getPreset('clay-fire')
const rowsOf = (bases, cands) => bases.map((b, i) => ({ pair: i + 1, order: i % 2 ? 'BA' : 'AB', base: { capture: capture(b) }, cand: { capture: capture(cands[i]) } }))
const judged = (bases, cands, preset = FIRE, options) => judgePairedSeries(buildPairs(rowsOf(bases, cands), preset), preset, options)
const three = (o) => [o, o, o]

test('every preset declares its harness args, metric, target and validity bounds', () => {
  assert.deepEqual(Object.keys(PRESETS), ['clay-calm', 'clay-fire', 'clay-fire-fixed', 'owner-82', 'wide-calm', 'wide-fire', 'tower-fire', 'shops-fire', 'phone-tower'])
  const args = (n) => PRESETS[n].args.join(' ')
  assert.equal(args('clay-calm'), '--profile desktop --prefs ultra --route clay --hour 13 --seconds 45 --seed 1')
  assert.equal(args('clay-fire'), `${args('clay-calm')} --demolition drive`)
  assert.equal(args('clay-fire-fixed'), `${args('clay-fire')} --query scale=1`)
  assert.equal(args('owner-82'), '--profile owner --prefs ultra --route clay --hour 13 --seconds 45 --limit 90 --seed 1')
  assert.equal(args('wide-calm'), '--profile desktop-ultrawide --prefs ultra --route clay --hour 13 --seconds 45 --seed 1')
  assert.equal(args('wide-fire'), `${args('wide-calm')} --demolition drive`)
  for (const scene of ['tower', 'shops']) assert.equal(args(`${scene}-fire`), `--profile desktop --prefs ultra --demolition ${scene} --hour 13 --seconds 45 --seed 1`)
  assert.equal(PRESETS['phone-tower'].script, 'test/demolition-memory.mjs')
  assert.deepEqual(PRESETS['phone-tower'].target, { value: 1640, text: '<1640 MiB (project budget <1200 MiB)', budget: 1200 })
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

test('metrics are read from the histogram, the owner screen and the memory harness', () => {
  const calm = { ...capture({ over: 7 }), demolition: undefined }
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
  const run = (gpu) => judged(three({ gpu: 16, profile: 'desktop-ultrawide' }), three({ gpu, profile: 'desktop-ultrawide' }), wide).verdict
  assert.equal(run(15.7), 'REJECT')
  assert.equal(run(15.6), 'SHIP')
  assert.equal(run(15.4), 'SHIP')
})

test('the owner preset also shows frame rate and whether 82 held', () => {
  const owner = getPreset('owner-82')
  const run = (late, steady) => ({ capture: { ...capture({ profile: 'owner' }), demolition: undefined, screen: { steady, locks: [{ refreshes: 2, late }], facts: { frames: 2000, fps: 80 } } } })
  const pairs = buildPairs([1, 2, 3].map((pair) => ({ pair, order: 'AB', base: run(0.05, null), cand: run(0.01, 82) })), owner)
  const judgement = judgePairedSeries(pairs, owner)
  assert.equal(judgement.verdict, 'SHIP')
  assert.match(buildScoreboard({ preset: owner, pairs, judgement }).md, /owner-82, frames a second \| — \| 80 \(80–80\) \| 80 \(80–80\) \| steady 82 \| 0 of 3 runs not steady \|/)
})

test('peak memory is judged from the memory harness', () => {
  const phone = getPreset('phone-tower')
  const memory = (mib, fired = 50) => ({ capture: { rows: { totalBytes: { most: mib * 1048576 } }, volley: { fired, blasts: fired }, verdict: { ok: false, failures: ['total over budget'] } } })
  const rows = [1, 2, 3].map((pair) => ({ pair, order: 'AB', base: memory(1700), cand: memory(1600) }))
  const pairs = buildPairs(rows, phone), r = judgePairedSeries(pairs, phone)
  assert.equal(r.verdict, 'SHIP')
  assert.match(buildScoreboard({ preset: phone, pairs, judgement: r }).md, /40 headroom at worst/)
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
    process.execPath, 'engine/heavy.mjs', 'gpu', '--alone', '--label', 'ab-clay-fire', '--',
    process.execPath, 'engine/test/play-gate.mjs', '--profile', 'desktop', '--prefs', 'ultra', '--route', 'clay', '--hour', '13', '--seconds', '45', '--seed', '1', '--demolition', 'drive',
    '--built', '--dist', '/tmp/a', '--json', file,
  ])
})

test('presets lists as JSON and bad usage exits 64', () => {
  assert.equal(JSON.parse(ab('presets', '--json').stdout).length, 9)
  for (const bad of [['run'], ['run', '--preset', 'clay-fire'], ['nope'], ['presets', '--x'], ['run', '--base', '/no', '--cand', '/no', '--preset', 'clay-calm']]) {
    assert.equal(ab(...bad).status, 64, bad.join(' '))
  }
})
