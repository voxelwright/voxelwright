// The heavy queue (engine/heavy.ts, #584), with no GPU and none of this machine's real queue, lock or turns: each
// case runs with a home of its own (HOME is a fresh folder), so its tickets, heavy.lock and GPU turns are its own.
//
//   node test/heavy-queue.mjs
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

// What the shell or the heavy job this check runs in may have set for the queue, GPU turns or the workbench (#3004): none
// of it reaches a case, whose own values are in `clean`, nor this process, where some cases call heavy.ts themselves. It
// is dropped before heavy.ts is loaded, which reads VW_DATA_ROOT once, as it loads.
const OUTER = /^(?:VW_DATA_ROOT$|VW_HEAVY_|VW_WORKBENCH_|ENGINE_TURN|ENGINE_QUIET|ENGINE_GPU$|ENGINE_IGPU_TURNS$)/
const scrub = () => { for (const k of Object.keys(process.env)) if (OUTER.test(k)) delete process.env[k] }
scrub()
const { DATA_ROOT, blockedReadyBehind, classifyGpuTurns, cleanJobTmp, explainWait, findJobOverlaps, findWindowOverlaps, formatOutsideGpu, formatOutsideQueue, formatWhere, mayStart, outsideGpuNote, outsideGpuProcs, outsideNoiseNote, outsideQueueProcs, parseDurationMs, parseTimeMs, ramBudget, ramCommandKey, ramHistoryMb, ramOverReserveAdvice, readLoad1m, readProcSnapshot, submitBudgetAdvice, submitRamAdvice, submitVramAdvice, summarizeQueueStats, treeRamMb } = await import('../heavy.ts')

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), '..')
const HEAVY = join(ENGINE, 'heavy.ts')
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
// Under ~/.cache like the queue's own temp files, never /tmp.
const ROOT = join(homedir(), '.cache', 'vw-heavy-test')
mkdirSync(ROOT, { recursive: true })
const clean = { ENGINE_TURNS: '2', VW_HEAVY_VRAM_FREE_MB: '20000', VW_HEAVY_RAM_FREE_MB: '64000' }
const fresh = () => {
  const home = mkdtempSync(join(ROOT, 'home-'))
  mkdirSync(join(home, '.village'), { recursive: true })
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !OUTER.test(k)))
  return { home, env: { ...inherited, ...clean, HOME: home } }
}
const heavy = (env, args, script = HEAVY) => {
  const r = spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout, stderr: r.stderr }
}
const submit = (env, args, script) => {
  const r = heavy(env, ['submit', ...args], script)
  if (r.code !== 0) throw new Error(`submit failed: ${r.out}`)
  return JSON.parse(r.stdout.trim().split('\n').at(-1)) // (Advice is on stderr.)
}
const log = (home) => { try { return readFileSync(join(home, '.village', 'heavy', 'log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }
/** Waits until `n` jobs are logged (or `ms` pass). */
const logged = async (home, n, ms = 30_000) => { const until = Date.now() + ms; while (log(home).length < n && Date.now() < until) await sleep(100); return log(home) }
/** A job that writes `<name> start|end <ms>` to `file` around a sleep of `ms`. */
const marker = (file, name, ms) => ['--', process.execPath, '-e', `const f=require('fs');f.appendFileSync(${JSON.stringify(file)},'${name} start '+Date.now()+'\\n');setTimeout(()=>f.appendFileSync(${JSON.stringify(file)},'${name} end '+Date.now()+'\\n'),${ms})`]
/** Waits until a marker says it has begun. */
const begun = async (file, name, ms = 20_000) => { const until = Date.now() + ms; while (Date.now() < until) { if (existsSync(file) && readFileSync(file, 'utf8').includes(`${name} start`)) return; await sleep(25) } throw new Error(`${name} never began`) }
const spans = (file) => {
  const s = {}
  for (const line of readFileSync(file, 'utf8').trim().split('\n')) { const [n, what, at] = line.split(' '); (s[n] ??= {})[what] = Number(at) }
  return s
}
const homes = []

try {
  // ── Run inside a heavy job, a case still has nothing of that job (#3004) ──
  {
    // Every name heavy.ts reads, so one added there later is asked about here too, and those it or a job only passes on.
    const read = [...readFileSync(HEAVY, 'utf8').matchAll(/process\.env\.(\w+)/g)].map((m) => m[1]).filter((k) => k !== 'PATH')
    const names = [...new Set([...read, 'VW_HEAVY_CLASS', 'VW_WORKBENCH_STATE', 'VW_WORKBENCH_START_MS', 'ENGINE_TURN', 'ENGINE_QUIET', 'ENGINE_QUIET_REF', 'ENGINE_GPU', 'ENGINE_IGPU_TURNS'])]
    const here = () => names.filter((k) => process.env[k] !== undefined), atStart = here()
    check(!atStart.length && DATA_ROOT === join(homedir(), '.village'), `this process has no variable of an outer job, nor had one as heavy.ts loaded (${atStart.join() || 'none'}, ${DATA_ROOT})`)
    const before = names.map((k) => [k, process.env[k]])
    try {
      for (const k of names) process.env[k] = 'outer'
      const { home, env } = fresh(); homes.push(home)
      const leaked = names.filter((k) => env[k] !== clean[k])
      check(['VW_HEAVY_JOB', 'VW_HEAVY_TURN_LENT', 'ENGINE_TURN_MAX'].every((k) => read.includes(k)) && !leaked.length, `none of the ${names.length} variables of an outer job reach a case (${leaked.join() || 'none'})`)
      scrub()
      check(!here().length, `and all are dropped from this process (${here().join() || 'none'} left)`)
    } finally {
      for (const [k, v] of before) if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
  }

  // ── Queue stats use wall time for occupancy, whole jobs for percentiles ──
  {
    for (const [raw, ms] of [['all', null], ['2s', 2000], ['30m', 1_800_000], ['1h', 3_600_000], ['2.5h', 9_000_000], ['24h', 86_400_000], ['7d', 604_800_000]]) {
      check(parseDurationMs(raw) === ms, `--since ${raw} gives ${ms} ms`)
    }
    for (const raw of ['', '0h', '-2m', '1', '10ms', '1w', '1h30m', '1..5m', 'NaNs', 'Infinityd']) {
      let rejected = false
      try { parseDurationMs(raw) } catch (err) { rejected = /--since/.test(err.message) }
      check(rejected, `rejects --since "${raw}"`)
    }

    const empty = summarizeQueueStats([], [], { now: 110, sinceMs: null })
    const noSamples = { count: 0, median: null, p90: null, max: null }
    check(empty.windowStart === 110 && isDeepStrictEqual(empty.gpu.waitMs, noSamples) && isDeepStrictEqual(empty.cpu.runMs, noSamples), 'empty history starts now and has no timing samples')
    check(Object.values(empty.timeline).every(v => v === 0) && !empty.longestWaits.length && !empty.longestRuns.length, 'empty queue has no occupancy or rankings')

    const job = (id, cls, submitted, started, ended, more) => ({
      id, cls, label: id, submitted, started, ended, code: 0,
      waitMs: started == null ? null : started - submitted, runMs: started == null ? null : ended - started, ...more,
    })
    const slices = [{ submitted: 10, lockAsked: 11, started: 12, ended: 20 }]
    const demand = job('waiting', 'gpu', 1, null, 60)
    const resumed = job('resumed', 'cpu', 10, 35, 50, { slices, waitMs: 17, runMs: 23 })
    const paused = { id: 'paused', cls: 'cpu', submitted: 20, state: 'waiting', slices }
    const occupied = (done, live) => summarizeQueueStats([demand, ...done], live, { now: 60 }).timeline.gpuIdleWhileCpuBusyMs
    check(occupied([resumed], []) === 23 && occupied([], [paused]) === 8, 'GPU wait overlaps only active CPU slices, including the part before a live pause')
    const entries = [
      job('old', 'gpu', 0, 1, 9, { ramMb: 999, peakRamMb: 1 }),
      job('legacy', 'gpu', 0, 20, 35, { peakRamMb: 12 }),
      job('pair', 'gpu', 15, 22, 40, { turnAt: 30, waitMs: 15, runMs: 10, ramMb: 800, peakRamMb: 600 }),
      job('bench', 'gpu', 45, 65, 70, { alone: true, exclusive: true, ramMb: 700, peakRamMb: 100, code: 1 }),
      job('lost', 'gpu', 80, null, 99, { code: null, ramMb: 800, peakRamMb: 0 }),
      job('first', 'cpu', 5, 12, 55, { ramMb: 300, peakRamMb: 500 }),
      job('second', 'cpu', 50, 60, 95, { exclusive: true, ramMb: 0, peakRamMb: 500 }),
    ]
    const live = [
      { id: 'waiting', cls: 'gpu', state: 'waiting', submitted: 40, started: 41 },
      { id: 'running', cls: 'cpu', state: 'running', submitted: 75, started: 90, alone: true, ramMb: 400 },
    ]
    const s = summarizeQueueStats(entries, live, { now: 110, sinceMs: 100 })
    // GPU running [20,40), [65,70). Idle with demand [10,20), [40,65), [70,110).
    // CPU running [12,55), [60,110). Alone waiting [45,65), [75,90).
    check(isDeepStrictEqual(s.timeline, {
      gpuBusyMs: 25, gpuSharedMs: 5, gpuWaitingMs: 90, gpuIdleWhileWaitingMs: 75, gpuIdleWhileCpuBusyMs: 68,
      gpuIdleWhileAloneWaitingMs: 35, longestGpuIdleGapMs: 40,
    }), `overlapping jobs count once, with exact idle overlaps and uninterrupted gaps (${JSON.stringify(s.timeline)})`)
    check(s.windowStart === 10 && s.gpu.completed === 4 && s.gpu.failed === 2 && s.gpu.aloneCount === 1 && s.gpu.exclusiveCount === 1, 'completion window includes failed and lost jobs and tolerates old logs')
    check(s.cpu.completed === 2 && s.cpu.failed === 0 && s.cpu.exclusiveCount === 1 && s.cpu.aloneCount === 0, 'only completed jobs count towards the class totals')
    check(s.gpu.waitingNow === 1 && s.gpu.longestWaitingNowMs === 70 && s.cpu.runningNow === 1 && !s.cpu.waitingNow && !s.gpu.runningNow, 'current counts and longest live wait come from tickets')
    check(isDeepStrictEqual(s.gpu.waitMs, { count: 3, median: 20, p90: 20, max: 20 }) && isDeepStrictEqual(s.gpu.runMs, { count: 3, median: 10, p90: 15, max: 15 }), 'whole-job timings include pre-window waits and exclude unstarted jobs')
    check(s.longestWaits[0].id === 'waiting' && s.longestWaits[0].waitMs === 70 && s.longestWaits[0].state === 'waiting' && s.longestWaits[1].alone === false, 'top waits include live demand and legacy flags default to false')
    check(s.longestRuns.map(e => e.id).join() === 'first,second,running,legacy,pair' && s.longestRuns[2].runMs === 20 && s.longestRuns[2].ramMb === 400, 'top five runs include running jobs and reservations')
    const sliced = summarizeQueueStats([], [{ id: 'sliced', cls: 'cpu', state: 'running', submitted: 25, started: 35, slices }, { ...paused, started: 35 }], { now: 50 })
    check(sliced.longestRuns.map(e => `${e.id} ${e.runMs}`).join() === 'sliced 23', `a running job in slices counts those before, as its log line will, and a paused one is not running (${JSON.stringify(sliced.longestRuns)})`)
    const odd = (more) => summarizeQueueStats([], [{ id: 'odd', cls: 'gpu', state: 'running', submitted: 5, ...more }], { now: 50 }).longestRuns.map((e) => e.runMs)
    for (const [what, more] of Object.entries({
      'a start after now': { started: 51 }, 'a turn after now': { started: 20, turnAt: 51 }, 'a start after now, with slices': { started: 51, slices },
      'a start of NaN': { started: NaN }, 'an endless start': { started: -Infinity }, 'a start that is text': { started: 'soon' }, 'a turn of NaN': { started: 20, turnAt: NaN }, 'no start': { started: null },
    })) check(!odd(more).length, `a running job with ${what} has no run time, not one of 0 (${odd(more)})`)
    check(isDeepStrictEqual([{ started: 50 }, { started: 20 }, { started: 20, turnAt: 30 }, { started: 50, slices }].map(odd), [[0], [30], [20], [8]]), 'one that began just now has run 0 ms, and others from their turn, with their slices')
    check(s.ram.measuredCount === 3 && s.ram.totalReservedMb === 1800 && s.ram.totalPeakMb === 1200 && s.ram.topOverReserved.map(e => e.overReservedMb).join() === '600,200', 'only positive measured pairs count and only excess reservations rank')
    const waits = [0, 9, 2, 7, 4, 3, 6, 5, 8, 1, -1, NaN, Infinity]
    const sample = summarizeQueueStats(waits.map((n, i) => job(String(i), 'cpu', 10, 20, 30, { waitMs: n, runMs: n, ramMb: i + 1, peakRamMb: 1 })), [], { now: 30 })
    check(isDeepStrictEqual(sample.cpu.waitMs, { count: 10, median: 4.5, p90: 8, max: 9 }) && isDeepStrictEqual(sample.cpu.waitMs, sample.cpu.runMs), 'even median, nearest-rank p90 and max ignore negative and non-finite times')
    check(sample.longestWaits.map(e => e.waitMs).join() === '9,8,7,6,5' && sample.ram.topOverReserved.map(e => e.overReservedMb).join() === '12,11,10,9,8', 'wait and RAM rankings are sorted and capped')
    const clipped = summarizeQueueStats([job('later', 'gpu', 30, 45, 70), job('bad', 'gpu', 39, 21, 20)], [
      { cls: 'gpu', state: 'running', submitted: 0, started: 10, turnAt: 20 },
    ], { now: 40, sinceMs: null })
    check(clipped.windowStart === 0 && clipped.gpu.completed === 1 && clipped.timeline.gpuBusyMs === 20 && clipped.timeline.gpuWaitingMs === 30 && clipped.timeline.gpuIdleWhileWaitingMs === 20, 'all starts at the earliest ticket, ignores inverted intervals and clips future completions at now')
    const adjacent = summarizeQueueStats([job('a', 'gpu', 0, null, 10), job('b', 'gpu', 10, null, 20)], [], { now: 20 })
    check(adjacent.timeline.longestGpuIdleGapMs === 20, 'waiters that change at the same instant leave one continuous idle gap')
  }

  // ── Read-only CLI, including a legacy entry and a dead ticket that status would reap ──
  {
    const { home, env } = fresh(); homes.push(home)
    const dir = join(home, '.village', 'heavy'), now = Date.now()
    mkdirSync(join(dir, 'tickets'), { recursive: true })
    const record = { id: 'one', label: 'legacy', cls: 'gpu', submitted: now - 20_000, started: now - 5000, ended: now - 1000, waitMs: 15_000, runMs: 4000, code: 0 }
    writeFileSync(join(dir, 'log.jsonl'), JSON.stringify(record) + '\n')
    const dead = join(dir, 'tickets', 'dead.json')
    writeFileSync(dead, JSON.stringify({ id: 'dead', state: 'waiting', cls: 'gpu', submitted: now - 100_000 }))
    writeFileSync(join(dir, 'tickets', 'live.json'), JSON.stringify({ id: 'live', state: 'waiting', cls: 'cpu', submitted: now - 5000, runner: { pid: process.pid } }))
    const human = heavy(env, ['stats', '--since', '1h'])
    check(human.out.includes('lack scheduling flags'), 'stats warns that older logs can undercount [alone] and [exclusive]')
    check(human.code === 0 && /GPU +1 completed/.test(human.out) && /median \/ p90 \/ max/.test(human.out) && /idle while waiting 15 s/.test(human.out) && /Longest waits/.test(human.out) && /legacy/.test(human.out), 'stats reports completions, timings, idle time and top waits')
    for (const args of [[], ['--since', '1h'], ['--since=all']]) {
      const result = heavy(env, ['stats', '--json', ...args]), report = JSON.parse(result.out)
      check(result.code === 0 && report.gpu.completed === 1 && report.cpu.waitingNow === 1 && report.timeline.gpuBusyMs === 4000 && report.windowStart === (args[0] === '--since=all' ? record.submitted : report.now - 3_600_000), `stats --json ${args.join(' ')} gives a clean snapshot`)
    }
    check(existsSync(dead) && log(home).length === 1, 'stats neither reaps tickets nor appends to the log')
    for (const arg of [[], ['0m'], ['oops']]) {
      const result = heavy(env, ['stats', '--since', ...arg])
      check(result.code === 2 && /--since/.test(result.stderr), `invalid --since ${arg} exits 2 with a diagnostic on stderr`)
    }
  }

  // ── The longest runs are in the text too (#3004): a job that held a CPU slot for 26 minutes showed only in --json ──
  {
    const { home, env } = fresh(); homes.push(home)
    const dir = join(home, '.village', 'heavy'), now = Date.now(), MIN = 60_000
    const empty = heavy(env, ['stats', '--since', 'all'])
    check(empty.code === 0 && /^Heavy queue/.test(empty.out) && !/Longest/.test(empty.out), 'an empty queue has no Longest runs')
    mkdirSync(join(dir, 'tickets'), { recursive: true })
    const ran = (id, cls, minutes, more) => ({ id, cls, label: id, submitted: now - 50 * MIN, started: now - 50 * MIN, ended: now - (50 - minutes) * MIN, waitMs: 0, runMs: minutes * MIN, code: 0, ...more })
    writeFileSync(join(dir, 'log.jsonl'), [
      ran('short', 'cpu', 5, { peakRamMb: 0 }), ran('bench', 'gpu', 30, { alone: true, exclusive: true, peakRamMb: 4321 }), ran('nameless', 'cpu', 10, { label: '', exclusive: true, peakRamMb: null }),
    ].map((e) => `${JSON.stringify(e)}\n`).join(''))
    const ticket = (id, more) => writeFileSync(join(dir, 'tickets', `${id}.json`), JSON.stringify({ id, label: id, cls: 'cpu', state: 'running', submitted: now - 50 * MIN, runner: { pid: process.pid }, ...more }))
    ticket('dev', { started: now - 20 * MIN })
    ticket('scan', { started: now - 5 * MIN, exclusive: true, peakRamMb: 700, slices: [{ submitted: now - 50 * MIN, lockAsked: now - 50 * MIN, started: now - 50 * MIN, ended: now - 40 * MIN }] })
    ticket('queued', { state: 'waiting' })
    const text = heavy(env, ['stats', '--since', '1h']), lines = text.stdout.trimEnd().split('\n'), at = lines.indexOf('Longest runs')
    // (Live runs go on while the command starts: to the minute is enough.)
    const got = lines.slice(at + 1, at + 6).map((l) => l.replace(/^ +([\d.]+) min/, (_, n) => `${Math.floor(Number(n))} min`))
    check(text.code === 0 && at > lines.indexOf('Longest waits') && isDeepStrictEqual(got, [
      '30 min  gpu bench [alone]  (completed, 4321 MB peak)', '20 min  cpu dev  (running)', '15 min  cpu scan [exclusive]  (running, 700 MB peak)',
      '10 min  cpu nameless [exclusive]  (completed)', '5 min  cpu short  (completed)',
    ]), `stats lists the longest runs, done and still going, with flags and a measured peak (${JSON.stringify(got)})`)
  }

  // ── What ran beside a job (#3004): 27 of an hour's 46 GPU jobs shared the card, and nothing said so ──
  {
    const job = (id, cls, started, ended, more) => ({ id, cls, kind: cls, label: `${id}-label`, submitted: 0, started, ended, code: 0, ...more })
    const beside = (o) => [o.sharedMs, o.sameClass.map((p) => `${p.id}:${p.overlapMs}`).join(), o.otherClass.map((p) => `${p.id}:${p.overlapMs}`).join()].join(' | ')
    const is = (got, want, what) => check(got === want, `${what} (${got})`)
    const a = job('a', 'gpu', 100, 200)
    is(beside(findJobOverlaps(a, [a, job('b', 'gpu', 300, 400), job('c', 'cpu', 0, 50)])), '0 |  | ', 'jobs apart do not overlap')
    is(beside(findJobOverlaps(a, [a, job('b', 'gpu', 200, 300), job('c', 'gpu', 50, 100), job('d', 'cpu', 200, 300)])), '0 |  | ', 'nor do jobs that only touch')
    const pair = [a, job('b', 'gpu', 150, 300, { exclusive: true }), job('c', 'cpu', 190, 195, { alone: true })]
    check(isDeepStrictEqual(findJobOverlaps(a, pair), {
      id: 'a', cls: 'gpu', kind: 'gpu', label: 'a-label', state: 'completed', alone: false, exclusive: false, sharedMs: 50,
      sameClass: [{ id: 'b', cls: 'gpu', kind: 'gpu', label: 'b-label', state: 'completed', alone: false, exclusive: true, overlapMs: 50 }],
      otherClass: [{ id: 'c', cls: 'cpu', kind: 'cpu', label: 'c-label', state: 'completed', alone: true, exclusive: false, overlapMs: 5 }],
    }), 'a partial overlap is exact, its peers split by class, with what is known of each')
    is(beside(findJobOverlaps(a, [job('d', 'gpu', 180, 250), job('c', 'gpu', 120, 160), job('b', 'gpu', 140, 180), job('e', 'gpu', 110, 115), a])), '85 | b:40,c:40,d:20,e:5 | ', 'time beside several at once counts once, and peers go by length, then id')
    is(beside(findJobOverlaps(a, [a, job('b', 'gpu', 0, 900), job('c', 'gpu', 50, 950)])), '100 | b:100,c:100 | ', 'so what is shared is never more than the run')
    is(beside(findJobOverlaps(job('late', 'gpu', 0, 200, { turnAt: 150 }), [job('b', 'gpu', 100, 160)])), '10 | b:10 | ', 'a GPU job runs from when it had its turn')
    const scan = job('scan', 'cpu', 80, 100, { slices: [{ started: 0, ended: 20 }, { started: 40, ended: 60 }, { started: 70, ended: 70 }, { started: null, ended: 75 }] })
    is(beside(findJobOverlaps(scan, [job('g', 'gpu', 10, 50), job('gap', 'gpu', 20, 40), job('c', 'cpu', 55, 90)])), '15 | c:15 | g:20', 'a job in slices ran in each of them and not between')
    is(beside(findJobOverlaps(job('g', 'gpu', 10, 90), [scan])), '0 |  | scan:40', 'as a peer too')
    const ticket = (id, state, started, more) => ({ id, cls: 'gpu', kind: 'gpu', label: id, state, submitted: 0, started, ...more })
    const running = findJobOverlaps(a, [a], [ticket('r', 'running', 170), ticket('w', 'waiting', 100), ticket('new', 'running', null)], 180)
    is(beside(running), '10 | r:10 | ', 'a running job counts up to now, one that waits or has not begun not at all')
    check(running.sameClass[0].state === 'running', 'and is said to run')
    const both = findJobOverlaps(a, [a, job('r', 'gpu', 170, 175)], [ticket('r', 'running', 170), ticket('a', 'running', 100)], 500)
    is(beside(both), '5 | r:5 | ', 'a log line goes before a ticket of the same job')
    check(both.sameClass[0].state === 'completed', 'and says that it has ended')
    is(beside(findJobOverlaps(a, [job('b', 'gpu', 150, 160), job('b', 'gpu', 150, 170), job('a', 'gpu', 100, 190)])), '20 | b:20 | ', 'of two log lines of a job the later counts, and a job is not its own peer')
    is(beside(findJobOverlaps(ticket('w', 'waiting', null, { slices: [{ started: 0, ended: 30 }] }), [a, job('b', 'gpu', 20, 90)], [], 500)), '10 | b:10 | ', 'a paused job has only its slices')
    is(beside(findJobOverlaps(ticket('w', 'waiting', 100), [a], [], 500)), '0 |  | ', 'and one that waits has no run to share')

    // Counted in the window by completion, against every job: `before` ended ahead of it, `on` still runs.
    const entries = [job('before', 'gpu', 0, 95), job('one', 'gpu', 90, 120), job('two', 'gpu', 130, 140), job('three', 'gpu', 150, 170), job('cpu', 'cpu', 130, 200)]
    const s = summarizeQueueStats(entries, [ticket('on', 'running', 160)], { now: 200, sinceMs: 100 })
    check(s.gpu.sharedCount === 2 && s.gpu.completed === 3 && s.timeline.gpuSharedMs === 10, `GPU jobs that shared the card are counted, also beside a job outside the window (${s.gpu.sharedCount}/${s.gpu.completed}, ${s.timeline.gpuSharedMs} ms)`)
    check(!('sharedCount' in s.cpu), 'CPU jobs are not')
    const lost = summarizeQueueStats([job('x', 'gpu', 0, 50), job('x', 'gpu', 0, 60)], [], { now: 100 })
    check(lost.timeline.gpuSharedMs === 0 && lost.gpu.sharedCount === 0 && lost.timeline.gpuBusyMs === 60, 'a job logged twice does not share the card with itself')
    const agree = (jobs, on, o) => { const s = summarizeQueueStats(jobs, on, o); return `${s.gpu.sharedCount}/${s.gpu.completed} ${s.timeline.gpuSharedMs} ms, ${s.gpu.runningNow} running` }
    is(agree([job('x', 'gpu', 100, 200)], [ticket('x', 'running', 100)], { now: 250 }), '0/1 0 ms, 0 running', 'nor does one that has both a log line and a ticket')
    const redone = [job('x', 'gpu', 100, 200), job('x', 'gpu', 100, 140), job('y', 'gpu', 150, 250)]
    is(agree(redone, [], { now: 300 }), '0/2 0 ms, 0 running', 'a log line that a later one replaces counts nowhere')
    is(beside(findJobOverlaps(redone[2], redone)), '0 |  | ', 'and its peer is told the same')
    is(agree([job(undefined, 'gpu', 100, 200), job(undefined, 'gpu', 150, 250)], [{ cls: 'gpu', state: 'running', submitted: 0, started: 240 }], { now: 300 }), '2/2 60 ms, 1 running', 'records with no id are jobs of their own')
    is(agree([job('p', 'gpu', 0, 10), job('q', 'gpu', 10, 20), job('r', 'gpu', 20, 30)], [], { now: 30 }), '0/3 0 ms, 0 running', 'jobs that only touch do not share the card')
    const skewed = job('skewed', 'gpu', 40, 100, { slices: [{ started: 0, ended: 60 }, { started: 30, ended: 50 }] })
    is(beside(findJobOverlaps(skewed, [job('b', 'gpu', 0, 100)])), '100 | b:100 | ', 'slices that overlap count once, for a peer as for all')
    is(agree([skewed], [], { now: 100 }), '0/1 0 ms, 0 running', 'and are not two jobs')

    let seed = 3004
    const n = (max) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return Math.floor(seed / 2 ** 31 * max) }
    const many = Array.from({ length: 300 }, (_, i) => { const at = n(20_000); return job(`j${n(280)}`, i % 3 ? 'gpu' : 'cpu', at, at + n(120)) })
    const on = [ticket('on1', 'running', 19_900), ticket('on2', 'waiting', 100)], all = summarizeQueueStats(many, on, { now: 20_000, sinceMs: 15_000 })
    const byHand = [...new Map(many.map((e) => [e.id, e])).values()].filter((e) => e.cls === 'gpu' && e.ended >= 5000 && e.ended <= 20_000 && findJobOverlaps(e, many, on, 20_000).sameClass.length).length
    check(all.gpu.sharedCount === byHand && byHand > 20 && byHand < all.gpu.completed, `the count is that of findJobOverlaps, job by job (${all.gpu.sharedCount} and ${byHand} of ${all.gpu.completed})`)
    let wrong = 0, some = 0, none = 0
    for (let i = 0; i < 300; i++) {
      // Short times, so that many jobs touch or start at once, some of them logged twice, in slices or still with a ticket.
      const span = () => { const at = n(60); return [at, at + n(12)] }
      const jobs = Array.from({ length: 1 + n(14) }, () => { const [from, to] = span(), [a, b] = span(); return job(`j${n(12)}`, n(4) ? 'gpu' : 'cpu', from, to, n(4) ? {} : { slices: [{ started: a, ended: b }] }) })
      const live = Array.from({ length: n(4) }, () => ticket(`j${n(16)}`, n(3) ? 'running' : 'waiting', n(70)))
      const latest = [...new Map(jobs.map((e) => [e.id, e])).values()].filter((e) => e.cls === 'gpu')
      const want = latest.filter((e) => findJobOverlaps(e, jobs, live, 80).sameClass.length).length
      if (summarizeQueueStats(jobs, live, { now: 80 }).gpu.sharedCount !== want) wrong++
      some += want; none += latest.length - want
    }
    check(wrong === 0 && some > 200 && none > 200, `also with ties, slices, tickets and jobs logged twice, in 300 queues (${some} shared, ${none} not; ${wrong} wrong)`)
    // One job after another is the worst case for a look at every pair (over a second). The best of three, as the machine may be busy.
    const long = Array.from({ length: 10_000 }, (_, i) => job(`l${i}`, 'gpu', i * 10, i * 10 + (i % 100 ? 10 : 15)))
    const took = Math.min(...[1, 2, 3].map(() => { const from = performance.now(); summarizeQueueStats(long, [], { now: 100_010 }); return performance.now() - from }))
    const history = summarizeQueueStats(long, [], { now: 100_010 })
    check(took < 200 && history.gpu.sharedCount === 200 && history.timeline.gpuSharedMs === 500, `a history of 10,000 GPU jobs is summed up at once (${took.toFixed(0)} ms, ${history.gpu.sharedCount} shared)`)
  }

  // ── overlap, wait and stats say it, from a queue written by hand, and change nothing in it ──
  {
    const { home, env } = fresh(); homes.push(home)
    const dir = join(home, '.village', 'heavy'), t0 = Date.now() - 1_000_000, logFile = join(dir, 'log.jsonl')
    mkdirSync(join(dir, 'tickets'), { recursive: true })
    const job = (id, cls, from, to, more) => ({ id, cls, kind: cls, label: id, submitted: t0, started: t0 + from * 1000, ended: t0 + to * 1000, waitMs: from * 1000, runMs: (to - from) * 1000, code: 0, how: 'ok', ...more })
    writeFileSync(logFile, [
      job('film', 'gpu', 0, 100), job('beam', 'gpu', 40, 70), job('', 'gpu', 60, 80, { id: 'unnamed' }), job('bake', 'cpu', 90, 110), job('bake2', 'cpu', 100, 120),
      job('solo', 'gpu', 200, 230), job('crowd', 'gpu', 300, 400, { code: 3, how: 'failed' }), ...[1, 2, 3, 4, 5, 6, 7].map((i) => job(`p${i}`, 'gpu', 300, 300 + i)),
    ].map((e) => `${JSON.stringify(e)}\n`).join(''))
    const put = (id, more) => writeFileSync(join(dir, 'tickets', `${id}.json`), JSON.stringify({ id, kind: 'gpu', cls: 'gpu', label: id, prio: 0, submitted: t0, state: 'running', started: t0 + 900_000, runner: { pid: process.pid, start: null }, ...more }))
    put('live'); put('live2', { started: t0 + 950_000 }); put('queued', { state: 'waiting', started: null }); put('dead', { runner: { pid: 2 ** 30, start: null } })
    const files = () => JSON.stringify([readFileSync(logFile, 'utf8'), readdirSync(join(dir, 'tickets')).sort().map((f) => [f, readFileSync(join(dir, 'tickets', f), 'utf8')])])
    const before = files()

    const film = heavy(env, ['overlap', 'film'])
    check(film.code === 0 && film.stdout === [
      'GPU job film  film  (completed)', '     ran 100 s, 40 s of it beside other GPU jobs',
      'Same-class overlaps (GPU)', '       30 s  beam  beam  (completed)', '       20 s  gpu  unnamed  (completed)',
      'Other-class overlaps (CPU)', '       10 s  bake  bake  (completed)', '',
    ].join('\n'), `overlap says which jobs ran beside one (${JSON.stringify(film.out)})`)
    for (const args of [['film', '--json'], ['--json', 'film']]) {
      const r = heavy(env, ['overlap', ...args]), o = JSON.parse(r.stdout)
      check(r.code === 0 && o.id === 'film' && o.sharedMs === 40_000 && o.sameClass.map((p) => p.overlapMs).join() === '30000,20000' && o.otherClass[0]?.id === 'bake', `overlap ${args.join(' ')} gives the same as data`)
    }
    const solo = heavy(env, ['overlap', 'solo']), soloJson = JSON.parse(heavy(env, ['overlap', 'solo', '--json']).stdout)
    check(solo.code === 0 && /ran 30 s, 0 s of it/.test(solo.out) && (solo.out.match(/^ {2}none$/gm) ?? []).length === 2 && soloJson.sharedMs === 0 && !soloJson.sameClass.length && !soloJson.otherClass.length, 'a job that ran by itself has none')
    const live = JSON.parse(heavy(env, ['overlap', 'live', '--json']).stdout)
    check(live.state === 'running' && live.sameClass.length === 1 && live.sameClass[0].id === 'live2' && live.sameClass[0].state === 'running' && live.sharedMs >= 50_000 && live.sharedMs < 100_000, `a running job is compared up to now, and not with a dead or a waiting one (${JSON.stringify(live)})`)
    check(/\(running\)/.test(heavy(env, ['overlap', 'live']).out) && /ran 0 s/.test(heavy(env, ['overlap', 'queued']).out), 'and a running and a queued job can be asked after')
    for (const id of ['nobody', 'dead']) {
      const r = heavy(env, ['overlap', id])
      check(r.code === 1 && r.stdout === '' && r.stderr === `heavy overlap: no job ${id} queued, running or logged\n`, `overlap of a job that is not there (${id}) exits 1`)
    }
    for (const args of [[], ['--json'], ['film', '--jsn'], ['--since', 'film'], ['film', 'beam']]) {
      const r = heavy(env, ['overlap', ...args])
      check(r.code === 2 && r.stdout === '' && r.stderr.startsWith('heavy overlap: '), `overlap ${args.join(' ') || 'with no job'} exits 2 (${r.stderr.trim()})`)
    }

    const wait = (id) => { const r = heavy(env, ['wait', id]); return { code: r.code, lines: r.stdout.trim().split('\n') } }
    const line = (id, how, waited, ran) => `heavy: ${id} ${how}: waited ${waited}, ran ${ran}; log ${join(home, '.cache', 'vw-heavy', id, 'out.log')}`
    const w = wait('film')
    check(w.code === 0 && isDeepStrictEqual(w.lines, [line('film', 'ok (exit 0)', '0 s', '100 s'), 'heavy: note: overlapped 2 GPU job(s) (40 s shared): beam (30 s), unnamed (20 s) (use --exclusive if timing-sensitive)']), `wait notes the GPU jobs that ran beside one, after the line it always had (${JSON.stringify(w.lines)})`)
    const many = wait('crowd')
    check(many.code === 3 && many.lines[1] === 'heavy: note: overlapped 7 GPU job(s) (7 s shared): p7 (7 s), p6 (6 s), p5 (5 s), p4 (4 s), p3 (3 s), +2 more (use --exclusive if timing-sensitive)', `it names five, and the exit code is the job's (${many.lines[1]})`)
    check(isDeepStrictEqual(wait('solo').lines, [line('solo', 'ok (exit 0)', '3.3 min', '30 s')]), 'a GPU job that had the card to itself gets no note')
    check(isDeepStrictEqual(wait('bake').lines, [line('bake', 'ok (exit 0)', '90 s', '20 s')]), 'nor does a CPU job, whatever ran beside it')

    const json = JSON.parse(heavy(env, ['stats', '--json']).stdout), text = heavy(env, ['stats']).out
    check(json.gpu.sharedCount === 11 && json.gpu.completed === 12 && json.timeline.gpuSharedMs >= 97_000 && json.timeline.gpuSharedMs < 150_000, `stats --json has the shared time and count (${json.gpu.sharedCount}/${json.gpu.completed}, ${json.timeline.gpuSharedMs} ms)`)
    check(/\nGPU queue .*\n.*\n {5}shared (9\d|1[01]\d) s \(11\/12 GPU jobs\)\n/.test(text), `and stats a line for them (${text.split('\n').find((l) => l.includes('shared'))?.trim()})`)
    check(files() === before, 'none of them changed the log or took a dead ticket away')

    // A job that ends loses its ticket and is then logged. Here a peer does so while `wait` reads the tickets: its
    // ticket is a pipe, which opens for writing only once `wait` reads it.
    {
      const ticket = join(dir, 'tickets', 'ending.json')
      appendFileSync(logFile, `${JSON.stringify(job('raced', 'gpu', 500, 600))}\n`)
      spawnSync('mkfifo', [ticket])
      const waiting = spawn(process.execPath, [HEAVY, 'wait', 'raced'], { env, stdio: ['ignore', 'pipe', 'inherit'] })
      let said = '', pipe = null
      waiting.stdout.on('data', (d) => { said += d })
      const over = new Promise((done) => waiting.once('close', done))
      for (const until = Date.now() + 20_000; pipe === null && Date.now() < until && waiting.exitCode === null;) {
        try { pipe = openSync(ticket, constants.O_WRONLY | constants.O_NONBLOCK) } catch { await sleep(10) }
      }
      rmSync(ticket, { force: true })
      appendFileSync(logFile, `${JSON.stringify(job('ending', 'gpu', 550, 650))}\n`)
      if (pipe !== null) closeSync(pipe)
      else waiting.kill()
      await over
      check(pipe !== null && said.includes('note: overlapped 1 GPU job(s) (50 s shared): ending (50 s)'), `wait does not miss a peer that ends as it looks (${said.trim().split('\n').at(-1)})`)
    }

    // Old lines without a kind, and a job that asked for the card to itself (another queue's rules let one in beside it).
    appendFileSync(logFile, [job('own', 'gpu', 700, 750, { exclusive: true }), job('', 'gpu', 740, 760, { id: 'old', kind: undefined })].map((e) => `${JSON.stringify(e)}\n`).join(''))
    check(wait('own').lines[1] === 'heavy: note: overlapped 1 GPU job(s) (10 s shared): old (10 s)', 'a job that was [exclusive] already is not told to be')
    const old = heavy(env, ['overlap', 'old']).out, own = heavy(env, ['overlap', 'own']).out
    check(old.startsWith('GPU job old  gpu  (completed)') && /10 s {2}gpu {2}old/.test(own) && !/undefined/.test(old + own), 'a job logged without a kind goes by its class')

    const now = fresh(); homes.push(now.home)
    mkdirSync(join(now.home, '.village', 'heavy', 'tickets'), { recursive: true })
    for (const id of ['live', 'live2']) cpSync(join(dir, 'tickets', `${id}.json`), join(now.home, '.village', 'heavy', 'tickets', `${id}.json`))
    check(/\n {5}shared \d+ s\n/.test(heavy(now.env, ['stats']).out), 'with no GPU job completed the shared time stands without a count')
    const idle = fresh(); homes.push(idle.home)
    check(!heavy(idle.env, ['stats']).out.includes('shared'), 'with no GPU jobs there is no such line')
  }

  // ── What ran in a window of wall-clock time (#3004): the times of 11 saved films were matched with the log by a script of their own ──
  {
    const now = 1_798_777_300_000, utc = Date.UTC(2026, 11, 31, 18, 30, 15)
    for (const [raw, want] of [
      ['now', now], ['-5m', now - 300_000], ['-30s', now - 30_000], ['-1h', now - 3_600_000], ['-1.5h', now - 5_400_000],
      ['1798777300000', now], ['1798777300000.25', now + 0.25], ['100000000000', 1e11],
      ['2026-12-31T18:30:15Z', utc], ['2026-12-31T18:30:15z', utc], ['2026-12-31T18:30:15.250Z', utc + 250], ['2026-12-31T18:30Z', utc - 15_000],
      ['2026-12-31T20:30:15+02:00', utc], ['2026-12-31T10:30:15-08:00', utc], ['2026-12-31T20:30:15+0200', utc], ['2028-02-29T00:00:00Z', Date.UTC(2028, 1, 29)],
    ]) {
      let got
      try { got = parseTimeMs(raw, now) } catch (err) { got = err.message }
      check(got === want, `the time ${raw} is ${want} (${got})`)
    }
    for (const raw of [
      '', ' ', 'NOW', 'yesterday', 'NaN', 'Infinity', '-Infinity', '-all', 'all', '-0s', '-', '--5m', '-5', '-5w', '5m', '+5m', '0', '42', '1798777300', '99999999999', '1e12', '9e15', '9000000000000000',
      '2026-12-31', '2026-12-31Z', '2026-12-31T18:30:15', '2026-12-31 18:30:15Z', '2026-12-31T18:30:15 Z', '2026-12-31T18:30:15+02', '2026-13-01T00:00:00Z', '2026-02-30T00:00:00Z', '2026-12-31T25:00:00Z', 'Thu, 31 Dec 2026 18:30:15 GMT',
    ]) {
      let said = ''
      try { said = String(parseTimeMs(raw, now)) } catch (err) { said = err.message }
      check(['ISO-8601 with timezone', 'epoch ms', '-<duration>', 'now'].every((w) => said.includes(w)), `"${raw}" is no time, and the message says what is (${said})`)
    }
    check(Math.abs(parseTimeMs('now') - Date.now()) < 5000, 'now is the clock unless given')

    const job = (id, cls, started, ended, more) => ({ id, cls, kind: cls, label: `${id}-label`, submitted: 0, started, ended, code: 0, ...more })
    const ticket = (id, state, started, more) => ({ id, cls: 'gpu', kind: 'gpu', label: id, state, submitted: 0, started, ...more })
    const brief = (o) => [o.gpuBusyMs, o.gpuSharedMs, o.cpuBusyMs, o.jobs.map((j) => `${j.id}:${j.overlapMs}`).join()].join(' | ')
    const is = (got, want, what) => check(got === want, `${what} (${got})`)
    check(isDeepStrictEqual(findWindowOverlaps(100, 200, [job('a', 'gpu', 50, 150, { exclusive: true }), job('b', 'cpu', 190, 300, { alone: true }), job('far', 'gpu', 300, 400)], [], { now: 500 }), {
      from: 100, to: 200, durationMs: 100, cls: null, gpuBusyMs: 50, gpuSharedMs: 0, cpuBusyMs: 10,
      jobs: [
        { id: 'a', cls: 'gpu', kind: 'gpu', label: 'a-label', state: 'completed', alone: false, exclusive: true, overlapMs: 50, spans: [[100, 150]] },
        { id: 'b', cls: 'cpu', kind: 'cpu', label: 'b-label', state: 'completed', alone: true, exclusive: false, overlapMs: 10, spans: [[190, 200]] },
      ],
    }), 'jobs are cut to the window, with what is known of each')
    is(brief(findWindowOverlaps(100, 200, [job('a', 'gpu', 0, 100), job('b', 'gpu', 200, 300)])), '0 | 0 | 0 | ', 'jobs that only touch the window are not in it')
    is(brief(findWindowOverlaps(100, 200, [])), '0 | 0 | 0 | ', 'an empty queue has none')
    is(brief(findWindowOverlaps(100, 200, [job('late', 'gpu', 0, 200, { turnAt: 150 }), job('never', 'gpu', null, 180)])), '50 | 0 | 0 | late:50', 'a GPU job runs from when it had its turn, and one that never began not at all')
    const scan = job('scan', 'cpu', 80, 100, { slices: [{ started: 0, ended: 20 }, { started: 40, ended: 60 }] })
    const sliced = findWindowOverlaps(10, 90, [scan, job('c', 'cpu', 55, 85)])
    is(brief(sliced), '0 | 0 | 60 | scan:40,c:30', 'a job in slices ran in each of them, and CPU time under two jobs counts once')
    is(JSON.stringify(sliced.jobs[0].spans), '[[10,20],[40,60],[80,90]]', 'its slices are cut one by one')
    const both = findWindowOverlaps(100, 1000, [job('r', 'gpu', 170, 175)], [ticket('r', 'running', 170), ticket('on', 'running', 400), ticket('w', 'waiting', 100), ticket('new', 'running', null)], { now: 500 })
    is(brief(both), '105 | 0 | 0 | on:100,r:5', 'a log line goes before a ticket of the same job, a running job counts up to now, one that waits not at all')
    is(both.jobs.map((j) => j.state).join(), 'running,completed', 'and their states are told')
    is(brief(findWindowOverlaps(0, 100, [job('x', 'gpu', 0, 50), job('x', 'gpu', 0, 60)])), '60 | 0 | 0 | x:60', 'of two log lines of a job the later counts')
    is(brief(findWindowOverlaps(0, 100, [job('b', 'gpu', 10, 50), job('a', 'gpu', 50, 90)])), '80 | 0 | 0 | a:40,b:40', 'GPU jobs one after another share nothing, and equals go by id')
    const three = [job('a', 'gpu', 0, 60), job('b', 'gpu', 20, 80), job('c', 'gpu', 40, 100), job('d', 'gpu', 100, 120), job('e', 'gpu', 100, 110), job('p', 'cpu', 0, 30)]
    is(brief(findWindowOverlaps(0, 200, three)), '120 | 70 | 30 | a:60,b:60,c:60,p:30,d:20,e:10', 'time under three GPU jobs is shared once, and starts that meet an end are exact')
    is(brief(findWindowOverlaps(50, 105, three)), '55 | 35 | 0 | c:50,b:30,a:10,d:5,e:5', 'the shared time is cut to the window too')
    const skewed = job('skewed', 'gpu', 40, 100, { slices: [{ started: 0, ended: 60 }, { started: 30, ended: 50 }] }), alone = findWindowOverlaps(0, 200, [skewed])
    is(`${brief(alone)} ${JSON.stringify(alone.jobs[0].spans)}`, '100 | 0 | 0 | skewed:100 [[0,100]]', 'a job whose slices overlap does not share the card with itself')
    for (const [cls, ids] of [['gpu', 'a,b,c,d,e'], ['cpu', 'p']]) {
      const o = findWindowOverlaps(0, 200, three, [], { cls })
      check(o.cls === cls && o.jobs.map((j) => j.id).join() === ids && o.gpuBusyMs === 120 && o.gpuSharedMs === 70 && o.cpuBusyMs === 30, `class ${cls} picks the jobs listed, and the busy times stay those of all`)
    }
    for (const [from, to] of [[200, 100], [100, 100], [NaN, 100], [0, NaN], [-Infinity, 100], [0, Infinity]]) {
      let threw = false
      try { findWindowOverlaps(from, to, three) } catch { threw = true }
      check(threw, `a window from ${from} to ${to} is refused`)
    }
    let seed = 30045, wrong = 0, shared = 0
    const n = (max) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return Math.floor(seed / 2 ** 31 * max) }
    for (let i = 0; i < 300; i++) {
      // Against a count ms by ms, on times so short that many tie.
      const jobs = Array.from({ length: 1 + n(10) }, (_, k) => { const at = n(40), cut = n(40); return job(`j${k}`, n(4) ? 'gpu' : 'cpu', at, at + n(15), n(3) ? {} : { slices: [{ started: cut, ended: cut + n(8) }] }) })
      const from = n(25), to = from + 1 + n(25), want = { gpu: 0, shared: 0, cpu: 0 }
      for (let t = from; t < to; t++) {
        const on = jobs.filter((j) => [...(j.slices ?? []), j].some((s) => s.started <= t && t < s.ended)), gpus = on.filter((j) => j.cls === 'gpu').length
        if (gpus) want.gpu++
        if (gpus > 1) want.shared++
        if (on.length > gpus) want.cpu++
      }
      const o = findWindowOverlaps(from, to, jobs)
      if (o.gpuBusyMs !== want.gpu || o.gpuSharedMs !== want.shared || o.cpuBusyMs !== want.cpu) wrong++
      shared += want.shared
    }
    check(wrong === 0 && shared > 200, `busy and shared times are those counted ms by ms, in 300 queues (${shared} ms shared, ${wrong} wrong)`)
  }

  // ── and overlap --from says it, from a queue written by hand, and changes nothing in it ──
  {
    const { home, env } = fresh(); homes.push(home)
    const dir = join(home, '.village', 'heavy'), logFile = join(dir, 'log.jsonl'), t0 = Math.floor(Date.now() / 1000) * 1000 - 1_000_000
    const iso = (s) => new Date(t0 + s * 1000).toISOString(), ask = (...args) => heavy(env, ['overlap', ...args])
    const none = ask('--from', '-5m')
    check(none.code === 0 && /\n {5}GPU busy 0 s, shared 0 s {3}CPU busy 0 s\nOverlapping jobs\n {2}none\n$/.test(none.stdout) && !existsSync(dir), 'a window of a queue that never ran has none, and makes no queue')
    mkdirSync(join(dir, 'tickets'), { recursive: true })
    const job = (id, cls, from, to, more) => ({ id, cls, kind: cls, label: `${id}-label`, submitted: t0, started: t0 + from * 1000, ended: t0 + to * 1000, code: 0, how: 'ok', ...more })
    writeFileSync(logFile, [
      job('film', 'gpu', 0, 100), job('beam', 'gpu', 40, 70, { exclusive: true }), job('bake', 'cpu', 90, 110, { alone: true }), job('blip', 'gpu', 99.5, 99.75, { label: '' }), job('solo', 'gpu', 200, 230),
    ].map((e) => `${JSON.stringify(e)}\n`).join(''))
    const put = (id, more) => writeFileSync(join(dir, 'tickets', `${id}.json`), JSON.stringify({ id, kind: 'gpu', cls: 'gpu', label: id, prio: 0, submitted: t0, state: 'running', started: t0 + 900_000, runner: { pid: process.pid, start: null }, ...more }))
    put('live'); put('queued', { state: 'waiting', started: null }); put('dead', { runner: { pid: 2 ** 30, start: null } })
    const files = () => JSON.stringify([readFileSync(logFile, 'utf8'), readdirSync(dir).sort(), readdirSync(join(dir, 'tickets')).sort().map((f) => [f, readFileSync(join(dir, 'tickets', f), 'utf8')])])
    const before = files()

    const text = ask('--from', iso(50), '--to', iso(100))
    check(text.code === 0 && text.stderr === '' && text.stdout === [
      `Window  ${iso(50)} – ${iso(100)}  (50 s)`, '     GPU busy 50 s, shared 20 s   CPU busy 10 s', 'Overlapping jobs',
      '       50 s  gpu film-label  film  (completed)', '       20 s  gpu beam-label [exclusive]  beam  (completed)', '       10 s  cpu bake-label [alone]  bake  (completed)', '     250 ms  gpu gpu  blip  (completed)', '',
    ].join('\n'), `overlap --from --to says which jobs ran in that time (${JSON.stringify(text.out)})`)
    const o = JSON.parse(ask('--from', iso(50), '--to', iso(100), '--json').stdout)
    check(isDeepStrictEqual(Object.keys(o), ['from', 'to', 'durationMs', 'cls', 'gpuBusyMs', 'gpuSharedMs', 'cpuBusyMs', 'jobs']) && o.from === t0 + 50_000 && o.to === t0 + 100_000 && o.durationMs === 50_000 && o.cls === null && o.gpuBusyMs === 50_000 && o.gpuSharedMs === 20_250 && o.cpuBusyMs === 10_000
      && isDeepStrictEqual(o.jobs[1], { id: 'beam', cls: 'gpu', kind: 'gpu', label: 'beam-label', state: 'completed', alone: false, exclusive: true, overlapMs: 20_000, spans: [[t0 + 50_000, t0 + 70_000]] }), `--json gives the same as data (${JSON.stringify(o)})`)
    const same = ask('--json', `--to=${t0 + 100_000}`, `--from=${t0 + 50_000}`)
    check(same.code === 0 && isDeepStrictEqual(JSON.parse(same.stdout), o), 'epoch ms and --flag=value, in any order, give the same')
    for (const args of [['--class', 'gpu'], ['--class=gpu']]) {
      const gpu = JSON.parse(ask('--from', iso(50), '--to', iso(100), ...args, '--json').stdout)
      check(gpu.cls === 'gpu' && gpu.jobs.map((j) => j.id).join() === 'film,beam,blip' && gpu.cpuBusyMs === 10_000, `${args.join(' ')} lists GPU jobs alone`)
    }
    check(/\nOverlapping CPU jobs\n {7}10 s {2}cpu bake-label \[alone\] {2}bake {2}\(completed\)\n$/.test(ask('--from', iso(50), '--to', iso(100), '--class', 'cpu').stdout), 'and the text says which class it lists')
    for (const args of [['--from', '-5m'], ['--from=-5m', '--to', 'now']]) {
      const at = Date.now(), last = JSON.parse(ask(...args, '--json').stdout)
      check(last.durationMs === 300_000 && last.to >= at && last.to <= Date.now() && last.jobs.map((j) => `${j.id} ${j.state}`).join() === 'live running' && last.jobs[0].spans[0][1] === last.to, `${args.join(' ')} is the five minutes up to now, with what still runs`)
    }
    const from = ['--from', iso(50)]
    for (const [args, says] of [
      [['film', ...from], 'not both'], [[...from, 'film'], 'not both'], [['film', '--class', 'gpu'], 'not both'], [['--to', iso(100)], '--from'], [['--class', 'gpu'], '--from'],
      [['--from', iso(100), '--to', iso(50)], 'before --to'], [['--from', iso(50), '--to', iso(50)], 'before --to'], [['--from', 'now'], 'before --to'],
      [[...from, '--class', 'tpu'], 'tpu'], [[...from, '--class', 'GPU'], 'GPU'], [[...from, '--jsn'], '--jsn'], [[...from, '--json=1'], '--json=1'], [[...from, '--since', '1h'], '--since'],
      [[...from, '--from', '-5m'], 'twice'], [[...from, '--to', 'now', '--to=now'], 'twice'], [['--from'], 'needs a value'], [['--from='], 'needs a value'], [['--from', '--json'], 'needs a value'], [[...from, '--to'], 'needs a value'], [[...from, '--class'], 'needs a value'],
      [['--from', '42'], 'epoch ms'], [['--from', '2026-12-31T18:30:15'], 'timezone'], [[...from, '--to', '-all'], '--to: '],
    ]) {
      const r = ask(...args)
      check(r.code === 2 && r.stdout === '' && r.stderr.startsWith('heavy overlap: ') && r.stderr.split(' (node engine/heavy.ts')[0].includes(says) && r.stderr.endsWith('(node engine/heavy.ts overlap --from <time> [--to <time>] [--class gpu|cpu] [--json])\n'), `overlap ${args.join(' ')} exits 2 (${r.stderr.trim()})`)
    }
    const one = ask('beam'), oneJson = JSON.parse(ask('beam', '--json').stdout)
    check(one.code === 0 && one.stdout.startsWith('GPU job beam  beam-label [exclusive]  (completed)\n     ran 30 s, 30 s of it beside other GPU jobs\n') && oneJson.sharedMs === 30_000 && !('from' in oneJson), 'overlap <id> still asks after one job')
    check(heavy(env, ['help']).stdout.includes('overlap --from <time>'), 'and the usage names the window')
    // (Epoch ms may have a fraction.)
    const sliver = ['--from', '1700000000000.25', '--to', '1700000000000.5'], thin = ask(...sliver), thinJson = JSON.parse(ask(...sliver, '--json').stdout)
    check(thin.code === 0 && thin.stdout.split('\n')[0].endsWith('  (<1 ms)') && thin.stdout.includes('GPU busy 0 s, shared 0 s   CPU busy 0 s') && thinJson.durationMs === 0.25, `a window under 1 ms is not said to be 0 ms (${thin.stdout.split('\n')[0]}, ${thinJson.durationMs})`)
    check(files() === before, 'none of them changed the queue')
  }

  // ── --help of every command (#3004: `submit --help` was an unknown kind), which does nothing else; a job's own --help stays the job's ──
  {
    const { home, env } = fresh(); homes.push(home)
    // No card to ask: a command that went on to look would fail or wait.
    const dir = join(home, '.village', 'heavy'), ask = (...args) => heavy({ ...env, VW_HEAVY_VRAM_SEQ: '' }, args)
    const usage = ask('help').stdout
    check(usage.startsWith('usage:\n') && [[], ['-h'], ['--help'], ['help', '--help']].every((args) => { const r = ask(...args); return r.code === 0 && r.stdout === usage && r.stderr === '' }), 'help, -h, --help and no argument give the usage')
    const own = { submit: '--label <text>', cpu: '--alone', gpu: '--ram <mb>', bake: '--prio', status: '--last <n>', stats: '--since <dur>', overlap: '--class gpu|cpu', 'wait-vram': '--streak <n>', wait: '--max <seconds>', cancel: 'cancel <id>', config: 'gpu-slots <n>' }
    for (const [cmd, says] of Object.entries(own)) {
      const all = [['help', cmd], [cmd, '--help'], [cmd, '-h']].map((args) => ask(...args)), [{ stdout }] = all
      check(all.every((r) => r.code === 0 && r.stderr === '' && r.stdout === stdout) && stdout.startsWith(`usage: node engine/heavy.ts ${cmd} `) && stdout.includes(says) && stdout !== usage, `${cmd} --help, ${cmd} -h and help ${cmd} say how it is used (exit ${all.map((r) => r.code).join()})`)
    }
    for (const args of [
      ['submit', 'cpu', '--help'], ['submit', 'cpu', '-h'], ['submit', 'gpu', '--prio', 'high', '--help'], ['submit', '--prio', 'high', '-h'], ['submit', 'cpu', '--help', '--', 'true'], ['cpu', '--label=x', '--alone', '-h', 'true'],
      ['status', '--json', '--help'], ['status', '--last', '3', '-h'], ['stats', '--since', '2h', '--help'], ['overlap', 'some-id', '--help'], ['overlap', '--from', '-5m', '-h'], ['wait-vram', '9000', '--max', '5', '--help'],
      ['wait', 'some-id', '--help'], ['wait', 'some-id', '--max', '5', '-h'], ['cancel', 'some-id', '--help'], ['config', 'overlap', 'off', '--help'], ['config', 'gpu-slots', '1', '-h'],
    ]) {
      const r = ask(...args)
      check(r.code === 0 && r.stderr === '' && r.stdout === ask('help', args[0]).stdout, `${args.join(' ')} is only asked for help (exit ${r.code})`)
    }
    for (const topic of ['bogus', 'toString']) {
      const r = ask('help', topic)
      check(r.code === 2 && r.stdout === '' && r.stderr === `heavy help: unknown command or kind "${topic}"\n${usage}`, `help ${topic} exits 2 with the usage`)
    }
    check(!existsSync(dir), 'none of them made a queue, a job or a setting')
    for (const [args, says] of [[['stats', '--since', '--help'], '--since expects'], [['overlap', '--from', '-h'], 'is not a time'], [['overlap', '--', '--help'], 'unexpected argument']]) {
      const r = ask(...args)
      check(r.code === 2 && r.stdout === '' && r.stderr.includes(says), `${args.join(' ')} is no call for help (${r.stderr.trim()})`)
    }

    const ticket = [
      [['cpu', '--', 'echo', '--help'], ['echo', '--help'], ''], [['cpu', 'echo', '--help'], ['echo', '--help'], ''], [['cpu', '--', '-h'], ['-h'], ''],
      [['cpu', '--label', '--help', '--', 'echo', 'ok'], ['echo', 'ok'], '--help'], [['cpu', '--label', '-h', 'echo', '-h'], ['echo', '-h'], '-h'],
    ]
    // (Kept in line by a job that never ends, so their tickets can be read.)
    mkdirSync(join(dir, 'tickets'), { recursive: true })
    writeFileSync(join(dir, 'tickets', 'first.json'), JSON.stringify({ id: 'first', kind: 'cpu', cls: 'cpu', label: 'first', prio: 1, exclusive: true, alone: true, worktree: home, cwd: home, argv: ['true'], submitted: Date.now() - 1000, started: Date.now(), turnAt: Date.now(), state: 'running', runner: { pid: process.pid, start: null } }))
    for (const [args, argv, label] of ticket) {
      const { id } = submit(env, args), t = JSON.parse(readFileSync(join(dir, 'tickets', `${id}.json`), 'utf8'))
      check(isDeepStrictEqual(t.argv, argv) && t.label === label, `submit ${args.join(' ')} is a job (${JSON.stringify(t.argv)}, label "${t.label}")`)
      heavy(env, ['cancel', id])
    }
    await logged(home, ticket.length)
    rmSync(join(dir, 'tickets', 'first.json'))
    for (const args of [['cpu', '--', 'echo', '-h'], ['cpu', 'printf', '%s\\n', '--help'], ['cpu', '--label', '--help', '--', 'echo', 'ok']]) {
      const r = ask(...args), said = args.at(-1)
      check(r.code === 0 && r.stdout.includes(`\n${said}\n`) && !r.stdout.includes('usage:') && log(home).at(-1).code === 0, `${args.join(' ')} runs the job (exit ${r.code})`)
    }
  }

  // ── Order: first come first served, a high priority ahead of those waiting, never two at once (overlap off) ──
  {
    const { home, env } = fresh(); homes.push(home)
    check(heavy(env, ['config', 'overlap', 'off']).code === 0, 'overlap can be switched off for strict serial mode')
    const file = join(home, 'order.txt')
    submit(env, ['cpu', '--label', 'a', '--input', 'in.txt', '--output', file, ...marker(file, 'a', 1500)])
    await sleep(300)
    submit(env, ['cpu', '--label', 'b', ...marker(file, 'b', 200)])
    await sleep(50)
    submit(env, ['gpu', '--label', 'c', ...marker(file, 'c', 200)])
    await sleep(50)
    submit(env, ['bake', '--prio', 'high', '--label', 'd', join(home, 'no-such.glb'), '--id', 'zz'])
    // While a job runs, heavy.lock is held for it (until 2026-12-05 a bake's lock could go mid-bake): a lane still on
    // flock cannot take it.
    const midway = spawnSync('flock', ['-n', join(home, '.village', 'heavy.lock'), 'true']).status
    check(midway === 1, `heavy.lock is held for the whole of a running job (flock -n exit ${midway})`)
    await logged(home, 4)
    const done = log(home)
    const byLabel = Object.fromEntries(done.map((e) => [e.label, e]))
    // `d` is a bake of nothing (no such glb): it fails, but in its place, before b and c.
    const started = ['a', 'b', 'c', 'd'].map((l) => [l, byLabel[l]?.started ?? Infinity]).sort((x, y) => x[1] - y[1]).map(([l]) => l)
    check(started.join('') === 'adbc', `jobs ran first come first served, a high priority one ahead of those waiting (${started.join(' ')})`)
    const s = spans(file)
    const ordered = ['a', 'b', 'c'].map((n) => s[n]).sort((x, y) => x.start - y.start)
    check(ordered.every((x, i) => i === 0 || x.start >= ordered[i - 1].end), 'a cpu and a gpu job never ran at once (overlap off)')
    check(done.every((e) => Number.isFinite(e.waitMs) && Number.isFinite(e.runMs) && Number.isInteger(e.positionAtSubmit)), 'the log has each job\'s place in line, wait and run time')
    check(byLabel.a?.inputs?.[0]?.path?.endsWith('in.txt') && byLabel.a.outputs?.[0]?.path === file, 'and those named on submit (--input, --output)')
    check(byLabel.b?.positionAtSubmit === 1 && byLabel.c?.positionAtSubmit === 2, `places in line when each came (b ${byLabel.b?.positionAtSubmit}, c ${byLabel.c?.positionAtSubmit})`)
    check(byLabel.d?.argv?.includes('--offline') && byLabel.d.code !== 0, 'a bake runs in a fresh process (--offline), whatever daemon is up')
    check(byLabel.d?.host && byLabel.d.inputs?.[0]?.path === join(home, 'no-such.glb') && byLabel.d.outputs?.[0]?.path?.endsWith(join('.voxelwright', 'workbench', 'assets')) && byLabel.d.outputs[0].asset === 'zz' && byLabel.d.outputs[0].equal === 'content', 'a job record names its host and the files a bake reads and writes')
    check(byLabel.a.waitMs < 2000 && byLabel.c.waitMs >= 1500, `waits are measured (a ${byLabel.a.waitMs} ms, c ${byLabel.c.waitMs} ms)`)
  }

  // ── A lane still on `flock ~/.village/heavy.lock` excludes the queue, and the other way round ──
  {
    const { home, env } = fresh(); homes.push(home)
    heavy(env, ['config', 'overlap', 'off'])
    const lock = join(home, '.village', 'heavy.lock')
    writeFileSync(lock, '')
    const legacy = spawn('flock', [lock, 'sleep', '1.5'], { stdio: 'ignore' })
    await sleep(200)
    const t0 = Date.now()
    const file = join(home, 'legacy.txt')
    submit(env, ['cpu', ...marker(file, 'q', 200)])
    const [e] = await logged(home, 1)
    check(e?.started - t0 >= 1100, `a queue job waits for a lane holding heavy.lock (${e?.started - t0} ms)`)
    const st = heavy(env, ['status'])
    check(/one heavy job at a time/.test(st.out) && /last 1:/.test(st.out), 'status shows the mode and the last jobs')
    legacy.kill()
  }

  // ── A GPU job: one turn, lent to the job and given back; temp under ~/.cache, removed after ──
  {
    const { home, env } = fresh(); homes.push(home)
    const out = join(home, 'gpu.json')
    const probe = `const fs=require('fs');const p=process.env.HOME+'/.village/engine/turns';const places=fs.existsSync(p)?fs.readdirSync(p):[];const holder=places.map(n=>Number(fs.readFileSync(p+'/'+n+'/pid','utf8')));fs.writeFileSync(${JSON.stringify(out)},JSON.stringify({cls:process.env.VW_HEAVY_CLASS,turn:process.env.ENGINE_TURN,ref:process.env.ENGINE_TURN_LEASE_REF,tmp:process.env.TMPDIR,state:process.env.VW_WORKBENCH_STATE,places:places.length,holder,me:process.pid,ppid:process.ppid,tmpThere:fs.existsSync(process.env.TMPDIR)}))`
    const job = submit({ ...env, VW_HEAVY_CLASS: 'cpu' }, ['gpu', '--', process.execPath, '-e', probe])
    const [e] = await logged(home, 1)
    const seen = JSON.parse(readFileSync(out, 'utf8'))
    check(seen.turn === '1' && !!seen.ref && seen.places === 1 && seen.holder[0] === job.runnerPid, 'the job ran on one GPU turn, held by its runner for it (ENGINE_TURN lent)')
    check(seen.cls === 'gpu', `a GPU job is told its class, whatever the submitting shell had (VW_HEAVY_CLASS=${seen.cls})`)
    check(Number.isFinite(e.turnAt) && e.turnAt >= e.started, 'the log says when the turn was had')
    check(seen.tmpThere && seen.tmp.startsWith(join(home, '.cache', 'vw-heavy')) && !existsSync(seen.tmp), `temp files under ~/.cache (${seen.tmp.slice(home.length)}), removed after`)
    check(seen.state === join(home, '.cache', 'vw-heavy', job.id, 'daemon.json'), 'a workbench state file of the job\'s own, so it reuses no daemon')
    const places = existsSync(join(home, '.village', 'engine', 'turns')) ? readdirSync(join(home, '.village', 'engine', 'turns')) : []
    check(places.length === 0, 'and the turn was given back')
  }

  // ── A CPU job is told it has no GPU, also when a GPU job submitted it (test/all.mjs refuses to draw there, #3004) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const r = heavy({ ...env, VW_HEAVY_CLASS: 'gpu' }, ['cpu', '--', process.execPath, '-e', "console.log('class=' + process.env.VW_HEAVY_CLASS)"])
    check(r.code === 0 && /^class=cpu$/m.test(r.out), `a CPU job is told its class, whatever the submitting shell had (exit ${r.code}, ${/class=\w+/.exec(r.out)?.[0]})`)
  }

  // ── Orphans: a daemon a job leaves (detached, as workbench.ts starts one) is stopped by its recorded number ──
  {
    const { home, env } = fresh(); homes.push(home)
    const pidFile = join(home, 'daemon.pid')
    // Starts a detached "daemon" (a group of its own, like startDetachedDaemon's), records it in the job's state file
    // the way a workbench daemon does, and ends without stopping it.
    const leave = `const {spawn}=require('child_process');const fs=require('fs');const d=spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{detached:true,stdio:'ignore'});d.unref();fs.writeFileSync(process.env.VW_WORKBENCH_STATE,JSON.stringify({pid:d.pid,serverPid:d.pid}));fs.writeFileSync(${JSON.stringify(pidFile)},String(d.pid))`
    submit(env, ['gpu', '--', process.execPath, '-e', leave])
    await logged(home, 1)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await sleep(300)
    const left = alive(pid)
    if (left) process.kill(pid, 'SIGKILL')
    check(!left, 'a daemon the job left running was stopped by its process number')
  }

  // ── A GPU job takes its turn before it waits for heavy.lock (daemons outside the queue take turns without the lock) ──
  {
    const { home, env } = fresh(); homes.push(home)
    heavy(env, ['config', 'overlap', 'off'])
    const lock = join(home, '.village', 'heavy.lock')
    writeFileSync(lock, '')
    const legacy = spawn('flock', [lock, 'sleep', '2'], { stdio: 'ignore' })
    await sleep(200)
    const file = join(home, 'first.txt')
    const job = submit(env, ['gpu', ...marker(file, 'g', 100)])
    await sleep(1200)
    const turns = join(home, '.village', 'engine', 'turns')
    const held = existsSync(turns) ? readdirSync(turns).map((n) => Number(readFileSync(join(turns, n, 'pid'), 'utf8'))) : []
    check(held.length === 1 && held[0] === job.runnerPid, `while a lane on flock held heavy.lock, the GPU job already held its turn (${held.length} held, by ${held.join(',') || 'nobody'})`)
    const [e] = await logged(home, 1)
    check(e?.code === 0 && (existsSync(turns) ? readdirSync(turns).length : 0) === 0, 'it ran once the lock came, and gave the turn back')
    legacy.kill()
  }

  // ── cancel stops the job; wait --max hands back while it goes on (exit 124) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const pidFile = join(home, 'long.pid')
    const job = submit(env, ['cpu', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},60000)`])
    const w = heavy(env, ['wait', job.id, '--max', '2'])
    check(w.code === 124 && /wait again/.test(w.out), `wait --max hands back with 124 while the job goes on (${w.code})`)
    const c = heavy(env, ['cancel', job.id])
    const [e] = await logged(home, 1, 15_000)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    check(c.code === 0 && e?.how === 'cancelled' && !alive(pid), `cancel stops the job by its process number (${e?.how})`)
    const w2 = heavy(env, ['wait', job.id])
    check(w2.code !== 0 && /cancelled/.test(w2.out), 'and wait reports it')
  }

  // ── cancel --reason is told to all who ask after the job, a job already over says how it ended, and a cancelled one keeps its peaks (#3004: a 28 min job's worker took the cancel for its own time limit) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const dir = join(home, '.village', 'heavy'), of = (id, file) => join(home, '.cache', 'vw-heavy', id, file), entry = (id) => log(home).find((e) => e.id === id)
    const until = async (ok, ms = 20_000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await sleep(25); return ok() }
    const read = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }
    const stay = (...flags) => submit(env, ['cpu', ...flags, '--', process.execPath, '-e', 'setTimeout(()=>{},60000)'])
    const both = (e) => e?.peakRamMb > 0 && e.peakRssMb > 0
    const told = (id, reason, short = reason) => {
      const e = entry(id), wait = heavy(env, ['wait', id]), text = heavy(env, ['status']).stdout.split('\n').find((l) => l.includes(`  reason: ${short}`)), json = JSON.parse(heavy(env, ['status', '--json']).stdout).last.find((o) => o.id === id)
      check(e?.cancelReason === reason && json?.cancelReason === reason && !!text?.endsWith(`  reason: ${short}`), `the log and status have why ${e?.label} was cancelled (${text?.trim()})`)
      check(wait.code !== 0 && wait.stdout.includes(`\nheavy: ${id} ${e?.how} (exit ${e?.code}; reason: ${reason}): waited `) && readFileSync(of(id, 'out.log'), 'utf8').includes(`heavy: ${id} cancelled (SIGTERM): ${reason}\n`), `and so do wait and its output (exit ${wait.code})`)
      check(!existsSync(of(id, 'cancel.json')), 'and nothing is left of the request')
    }

    // One that runs, alone so that the next waits; then that one. Cancelled once its memory was looked at, after 2 s.
    const ran = stay('--alone', '--label', 'ran')
    await until(() => existsSync(of(ran.id, 'ram.json')))
    const first = read(of(ran.id, 'ram.json'))
    check(both(first) && first.nowMb > 0, `ram.json has the peaks (${JSON.stringify(first)})`)
    const waited = stay('--label', 'waited')
    const long = `\u001b[31mred\u001b[0m  two\r\nlines\tand\u0007 ${'x'.repeat(200)}`, cut = `red two lines and ${'x'.repeat(141)}…`
    const c1 = heavy(env, ['cancel', waited.id, '--reason', long])
    check(cut.length === 160 && c1.code === 0 && c1.stdout === `heavy: ${waited.id} cancelling (pid ${waited.runnerPid}): ${cut}\n`, `cancel says the reason in one line of 160 characters (${c1.stdout.trim()})`)
    await logged(home, 1)
    check(entry(waited.id)?.how === 'cancelled (SIGTERM) while waiting', 'a waiting job is cancelled with a reason')
    told(waited.id, cut, `${cut.slice(0, 59)}…`)
    const c2 = heavy(env, ['cancel', '--reason=motion lead: wrong take', ran.id])
    check(c2.code === 0 && c2.stdout === `heavy: ${ran.id} cancelling (pid ${ran.runnerPid}): motion lead: wrong take\n`, 'the reason may come before the id')
    await logged(home, 2)
    check(entry(ran.id)?.how === 'cancelled' && both(entry(ran.id)), `a running job that is cancelled keeps its peaks (${entry(ran.id)?.peakRamMb} and ${entry(ran.id)?.peakRssMb} MB)`)
    told(ran.id, 'motion lead: wrong take')

    // One that ended by itself as it was being cancelled, before the first 2 s: no reason.
    const file = join(home, 'own.txt'), own = submit(env, ['cpu', '--label', 'own', ...marker(file, 'own', 700)])
    await begun(file, 'own')
    writeFileSync(of(own.id, 'cancel.json'), JSON.stringify({ reason: 'too late' }))
    await logged(home, 3)
    await until(() => !existsSync(of(own.id, 'cancel.json')))
    const ok = entry(own.id)
    check(ok?.how === 'ok' && !('cancelReason' in ok) && !existsSync(of(own.id, 'cancel.json')), 'a job that ended by itself has no reason, and the request is removed')

    // (A log line may hold anything: it is cleaned as it is read.)
    appendFileSync(join(dir, 'log.jsonl'), `${JSON.stringify({ ...ok, id: 'odd', how: 'cancelled', code: 143, cancelReason: 'a\n\u001b[2Jb' })}\n`)
    const gone = (id) => heavy(env, ['cancel', id, '--reason', 'again'])
    for (const [id, says] of [[own.id, ' (already ended: ok, exit 0)'], [ran.id, ` (already ended: cancelled, exit ${entry(ran.id)?.code}; reason: motion lead: wrong take)`], [waited.id, ` (already ended: cancelled (SIGTERM) while waiting, exit -; reason: ${cut})`], ['odd', ' (already ended: cancelled, exit 143; reason: a b)'], ['unknown', '']]) {
      const r = gone(id)
      check(r.code === 1 && r.stdout === `heavy: no live job ${id}${says}\n` && !existsSync(of(id, 'cancel.json')), `a job that is over is not cancelled, and how it ended is said (${r.stdout.trim()})`)
    }

    // Arguments that are none, with a live job to lose; --help after --reason is the reason.
    const kept = stay('--label', 'kept')
    await until(() => existsSync(of(kept.id, 'ram.json')))
    for (const [args, says] of [
      [[], 'No <id> given'], [['--reason', 'why'], 'No <id> given'], [[''], 'No <id> given'], [[kept.id, '--bogus'], 'unexpected argument "--bogus"'], [[kept.id, 'more'], 'unexpected argument "more"'],
      [[kept.id, '--reason'], '--reason needs a value'], [[kept.id, '--reason', ''], '--reason is empty'], [[kept.id, '--reason='], '--reason is empty'], [[kept.id, '--reason', ' \n\u001b[0m '], '--reason is empty'],
      [[kept.id, '--reason', 'a', '--reason=b'], '--reason given twice'],
    ]) {
      const r = heavy(env, ['cancel', ...args])
      check(r.code === 2 && r.stdout === '' && r.stderr.startsWith('heavy cancel: ') && r.stderr.includes(says) && r.stderr.includes('cancel <id> [--reason <text>]'), `cancel ${JSON.stringify(args.slice(0, 4))} is refused (${r.stderr.trim()})`)
    }
    for (const args of [['--help'], [kept.id, '--help'], [kept.id, '--reason', 'x', '-h']]) {
      const r = heavy(env, ['cancel', ...args])
      check(r.code === 0 && r.stdout.startsWith('usage: node engine/heavy.ts cancel <id> [--reason <text>]\n'), `cancel ${args.slice(-1)} gives the help`)
    }
    await sleep(300)
    check(log(home).length === 4 && !existsSync(of(kept.id, 'cancel.json')) && existsSync(join(dir, 'tickets', `${kept.id}.json`)), 'and the job goes on')

    // flock ends before the job's own process has written the peaks: that one is stopped, so it never does.
    await until(() => read(join(dir, 'tickets', `${kept.id}.json`))?.jobPid)
    const { exec, jobPid } = read(join(dir, 'tickets', `${kept.id}.json`)), flock = Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${exec.pid}/status`, 'utf8'))[1])
    process.kill(exec.pid, 'SIGSTOP')
    try {
      writeFileSync(of(kept.id, 'ram.json'), JSON.stringify({ nowMb: 5, peakRamMb: 4321, peakRssMb: 1234 }))
      const c3 = heavy(env, ['cancel', kept.id, '--reason', '--help'])
      check(c3.code === 0 && c3.stdout.endsWith(': --help\n'), `a --help after --reason is the reason (${c3.stdout.trim()})`)
      await until(() => readFileSync(of(kept.id, 'out.log'), 'utf8').includes('cancelled (SIGTERM)'))
      process.kill(flock, 'SIGKILL')
      await logged(home, 5)
      const e = entry(kept.id)
      check(e?.how === 'cancelled' && e.cancelReason === '--help' && e.peakRamMb === 4321 && e.peakRssMb === 1234, `a cancelled job whose process did not get to write its peaks has those of ram.json (${e?.peakRamMb} and ${e?.peakRssMb} MB)`)
    } finally { for (const pid of [exec.pid, -jobPid]) try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }

    // Tickets whose runner and job are both gone.
    const dead = (id, more) => {
      mkdirSync(of(id, ''), { recursive: true })
      writeFileSync(of(id, 'ram.json'), JSON.stringify({ nowMb: 5, peakRamMb: 700, peakRssMb: 300 }))
      writeFileSync(join(dir, 'tickets', `${id}.json`), JSON.stringify({ id, kind: 'cpu', cls: 'cpu', label: id, prio: 0, exclusive: false, alone: false, worktree: home, cwd: home, argv: ['true'], submitted: Date.now() - 60_000, started: Date.now() - 50_000, state: 'running', runner: { pid: 2 ** 30, start: null }, ...more }))
    }
    dead('removed')
    const c4 = heavy(env, ['cancel', 'removed', '--reason', 'runner died'])
    check(c4.code === 0 && c4.stdout === 'heavy: removed removed: runner died\n' && entry('removed')?.cancelReason === 'runner died', `a job with no runner is removed with the reason (${c4.stdout.trim()})`)
    // (A job in slices has the peaks of those before on its ticket.)
    dead('sliced', { peakRamMb: 12, peakRssMb: 10 })
    writeFileSync(of('sliced', 'ram.json'), JSON.stringify({ nowMb: 1000, peakRamMb: 4321, peakRssMb: 3456 }))
    heavy(env, ['cancel', 'sliced'])
    check(entry('sliced')?.peakRamMb === 4321 && entry('sliced').peakRssMb === 3456, `a later slice's higher peaks are kept (${entry('sliced')?.peakRamMb} and ${entry('sliced')?.peakRssMb} MB)`)
    dead('lost')
    dead('partly', { peakRamMb: 900 })
    writeFileSync(of('lost', 'cancel.json'), JSON.stringify({ reason: 'x' }))
    heavy(env, ['status'])
    const peaks = ['removed', 'lost', 'partly'].map((id) => `${entry(id)?.how.split(':')[0]} ${entry(id)?.peakRamMb} ${entry(id)?.peakRssMb}`).join()
    check(peaks === 'cancelled 700 300,lost 700 300,lost 900 300', `and it, or one that is lost, keeps the peaks it was seen to have (${peaks})`)
    check(['removed', 'lost', 'partly'].every((id) => !existsSync(of(id, 'ram.json')) && !existsSync(of(id, 'cancel.json'))), 'with nothing left in its folder')
  }

  // ── Cancelled twice while it ends, a job has one reason everywhere: the first, or none if the first gave none ──
  for (const [label, first, second, want] of [['twice', ['--reason', 'first'], ['--reason', 'second'], 'first'], ['bare', [], ['--reason', 'second'], undefined], ['again', ['--reason', 'first'], [], 'first']]) {
    const { home, env } = fresh(); homes.push(home)
    const file = join(home, 'slow.txt'), job = submit(env, ['cpu', '--label', label, '--', process.execPath, '-e', `process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),1400));setTimeout(()=>{},60000);require('fs').writeFileSync(${JSON.stringify(file)},'slow start')`])
    await begun(file, 'slow')
    const a = heavy(env, ['cancel', job.id, ...first])
    await sleep(200)
    const going = log(home).length === 0, b = heavy(env, ['cancel', job.id, ...second]), says = want ? `: ${want}\n` : ')\n'
    const [e] = await logged(home, 1), out = readFileSync(job.log, 'utf8'), w = heavy(env, ['wait', job.id])
    check(going && a.code === 0 && b.code === 0 && a.stdout.endsWith(says) && b.stdout.endsWith(says), `${label}: both cancels say the reason that counts (${a.stdout.trim()} | ${b.stdout.trim()})`)
    check(e?.how === 'cancelled' && e.cancelReason === want && out.includes(`cancelled (SIGTERM)${want ? `: ${want}` : ''}\n`) && w.stdout.includes(`cancelled (exit ${e.code}${want ? `; reason: ${want}` : ''}): waited`) && !/second/.test(out + w.stdout), `${label}: its output, the log and wait agree (${e?.cancelReason})`)
    check(readdirSync(dirname(job.log)).every((f) => !f.startsWith('cancel.json')), `${label}: nothing is left of the requests`)
  }

  // ── The first cancel counts before its runner has come to it, or when that is gone; and one that finds the job just over leaves nothing ──
  {
    const { home, env } = fresh(); homes.push(home)
    const tickets = join(home, '.village', 'heavy', 'tickets'), of = (id) => join(home, '.cache', 'vw-heavy', id, 'cancel.json'), file = join(home, 'held.txt')
    const job = submit(env, ['cpu', '--label', 'held', ...marker(file, 'held', 60_000)])
    await begun(file, 'held')
    process.kill(job.runnerPid, 'SIGSTOP')
    let a, b, noted
    try {
      a = heavy(env, ['cancel', job.id])
      noted = existsSync(of(job.id)) && readFileSync(of(job.id), 'utf8')
      b = heavy(env, ['cancel', job.id, '--reason', 'second'])
    } finally { process.kill(job.runnerPid, 'SIGCONT') }
    const [e] = await logged(home, 1), w = heavy(env, ['wait', job.id])
    check(noted === '{}' && [a, b].every((r) => r.code === 0 && r.stdout === `heavy: ${job.id} cancelling (pid ${job.runnerPid})\n`), `a cancel without a reason is noted before the runner comes to it (${noted}, ${b.stdout.trim()})`)
    check(e?.how === 'cancelled' && !('cancelReason' in e) && !/second/.test(w.stdout) && !existsSync(of(job.id)), `so a second one's reason is not logged (${e?.cancelReason})`)

    const put = (id, pid) => {
      mkdirSync(dirname(of(id)), { recursive: true })
      writeFileSync(join(tickets, `${id}.json`), JSON.stringify({ id, kind: 'cpu', cls: 'cpu', label: id, prio: 0, exclusive: false, alone: false, worktree: home, cwd: home, argv: ['true'], submitted: Date.now() - 60_000, started: Date.now() - 50_000, state: 'running', runner: { pid, start: null } }))
    }
    for (const [id, was, want] of [['bare', {}, undefined], ['told', { reason: 'first' }, 'first']]) {
      put(id, 2 ** 30)
      writeFileSync(of(id), JSON.stringify(was))
      const r = heavy(env, ['cancel', id, '--reason', 'second']), logs = log(home).find((o) => o.id === id)
      check(r.code === 0 && r.stdout === `heavy: ${id} removed${want ? `: ${want}` : ''}\n` && logs?.how === 'cancelled' && logs.cancelReason === want && !existsSync(of(id)), `with its runner gone too the first cancel counts (${r.stdout.trim()}, ${logs?.cancelReason})`)
    }

    // The ticket goes right after the cancel is noted, or as the signal is sent: what does that is loaded before heavy.ts.
    const sleeper = spawn('sleep', ['60'], { stdio: 'ignore' })
    try {
      for (const [id, race] of [
        ['noted', "const link = fs.linkSync; fs.linkSync = (...a) => { link(...a); end() }; syncBuiltinESMExports()"],
        ['signalled', "const kill = process.kill; process.kill = (pid, sig) => { if (sig !== 'SIGTERM') return kill.call(process, pid, sig); end(); throw Object.assign(new Error('gone'), { code: 'ESRCH' }) }"],
      ]) {
        put(id, sleeper.pid)
        const hook = join(home, `${id}.mjs`), ticket = join(tickets, `${id}.json`)
        writeFileSync(hook, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'\nconst end = () => { fs.rmSync(${JSON.stringify(ticket)}, { force: true }); fs.appendFileSync(${JSON.stringify(join(home, '.village', 'heavy', 'log.jsonl'))}, ${JSON.stringify(`${JSON.stringify({ id, how: 'ok', code: 0 })}
`)}) }\n${race}\n`)
        const r = heavy({ ...env, NODE_OPTIONS: `--import=${hook}` }, ['cancel', id, '--reason', 'late'])
        check(r.code === 1 && r.stdout === `heavy: no live job ${id} (already ended: ok, exit 0)\n` && !existsSync(of(id)), `a job that ends as it is ${id} is said to be over, with nothing left (${r.out.trim()})`)
      }
    } finally { sleeper.kill() }
  }

  // ── Of all who cancel a job whose runner is gone one logs it; and a reason given is kept where the next cannot write ──
  {
    const { home, env } = fresh(); homes.push(home)
    const tickets = join(home, '.village', 'heavy', 'tickets'), of = (id) => join(home, '.cache', 'vw-heavy', id, 'cancel.json'), records = (id) => log(home).filter((e) => e.id === id)
    mkdirSync(tickets, { recursive: true })
    const put = (id) => {
      mkdirSync(dirname(of(id)), { recursive: true })
      writeFileSync(join(tickets, `${id}.json`), JSON.stringify({ id, kind: 'cpu', cls: 'cpu', label: id, prio: 0, exclusive: false, alone: false, worktree: home, cwd: home, argv: ['true'], submitted: Date.now() - 60_000, started: Date.now() - 50_000, state: 'running', runner: { pid: 2 ** 30, start: null } }))
    }
    /** `env` with `code` run before heavy.ts. In it: `fs`, whose functions it may change, `other(args, more)`, which starts another heavy.ts, and `pause(ms)`. */
    const hooked = (name, code) => {
      const hook = join(home, `${name}.mjs`)
      writeFileSync(hook, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { spawn, spawnSync } from 'node:child_process'
        const { NODE_OPTIONS, ...env } = process.env
        const other = (args, run = spawnSync, more = {}) => run(process.execPath, [${JSON.stringify(HEAVY)}, ...args], { env: { ...env, ...more }, stdio: 'ignore' })
        const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
        /** Runs \`does\` once, before \`names\` of fs are called on a path that ends in \`end\`. */
        const before = (names, end, does) => { let done = false; for (const name of names) { const was = fs[name]; fs[name] = (...a) => { if (!done && a.some((p) => String(p).endsWith(end))) { done = true; does() } return was(...a) } } }
        ${code}
        syncBuiltinESMExports()\n`)
      return { ...env, NODE_OPTIONS: `--import=${hook}` }
    }
    const slowLog = hooked('slow-log', "before(['appendFileSync'], 'log.jsonl', () => pause(400))").NODE_OPTIONS
    for (const [id, reason, want, code] of [
      // Another cancels it from start to end before this one's reason is there, or before this one takes the ticket.
      ['late-note', 'second', 'cancelled, exit -; reason: first', "before(['linkSync'], 'cancel.json', () => other(['cancel', 'late-note', '--reason', 'first']))"],
      ['late-claim', 'first', 'cancelled, exit -; reason: first', "before(['unlinkSync', 'rmSync'], 'late-claim.json', () => other(['cancel', 'late-claim', '--reason', 'second']))"],
      // Another has the ticket and is slow to log it.
      ['slow', 'first', 'cancelled, exit -; reason: first', `before(['unlinkSync', 'rmSync'], 'slow.json', () => { other(['cancel', 'slow', '--reason', 'second'], spawn, { NODE_OPTIONS: ${JSON.stringify(slowLog)} }); while (fs.existsSync(${JSON.stringify(join(tickets, 'slow.json'))})) pause(5) })`],
      // Or finds it lost.
      ['found-lost', 'first', 'lost: its runner and job ended without finishing it, exit -', "before(['unlinkSync', 'rmSync'], 'found-lost.json', () => other(['status']))"],
    ]) {
      put(id)
      const r = heavy(hooked(id, code), ['cancel', id, '--reason', reason])
      await sleep(100)
      check(records(id).length === 1 && r.code === 1 && r.stdout === `heavy: no live job ${id} (already ended: ${want})\n` && !existsSync(of(id)), `${id}: one record, and the other cancel says so (${records(id).map((e) => `${e.how.split(':')[0]} ${e.cancelReason}`).join()}; ${r.out.trim()})`)
    }
    const odd = []
    for (let i = 0; i < 8; i++) {
      const id = `race-${i}`
      put(id)
      const all = await Promise.all(['a', 'b', 'c', 'd'].map((why) => new Promise((done) => { let out = ''; const p = spawn(process.execPath, [HEAVY, 'cancel', id, '--reason', why], { env, stdio: ['ignore', 'pipe', 'inherit'] }); p.stdout.on('data', (d) => { out += d }); p.once('close', (code) => done({ code, out })) })))
      const logs = records(id), why = logs[0]?.cancelReason
      if (logs.length !== 1 || all.filter((r) => r.code === 0).length !== 1 || !all.every((r) => r.out.includes(`: ${why}`)) || existsSync(of(id))) odd.push({ logs: logs.map((e) => e.cancelReason), all })
    }
    check(!odd.length, `four cancels at once of a dead job log it once, with one reason, 8 times of 8 (${JSON.stringify(odd.slice(0, 2))})`)

    // No room for the file that a reason is written to first: on the runner's side, and as another's reason comes.
    const full = (does = '') => `const write = fs.writeFileSync; fs.writeFileSync = (file, ...a) => { if (!/cancel\\.json\\.\\d+\\.new$/.test(file)) return write(file, ...a); ${does}; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) }`
    const file = join(home, 'full.txt'), job = submit(hooked('full', full()), ['cpu', '--label', 'full', ...marker(file, 'full', 60_000)])
    await begun(file, 'full')
    heavy(env, ['cancel', job.id, '--reason', 'first'])
    for (let i = 0; i < 150 && !records(job.id).length; i++) await sleep(100)
    check(records(job.id)[0]?.cancelReason === 'first' && readFileSync(job.log, 'utf8').includes('cancelled (SIGTERM): first\n'), `a runner with no room to write keeps the reason it was given (${records(job.id)[0]?.cancelReason})`)
    put('no-room')
    const r = heavy(hooked('no-room', full(`write(${JSON.stringify(of('no-room'))}, '{"reason":"first"}')`)), ['cancel', 'no-room', '--reason', 'second'])
    check(r.code === 0 && r.out === 'heavy: no-room removed: first\n' && records('no-room')[0]?.cancelReason === 'first', `as does a cancel that could not write its own (${r.out.trim()})`)
  }

  // ── A job cancelled as it began was not measured: its label's next run has its kind's guess, not the 8 MB of a first moment ──
  {
    const { home, env } = fresh(); homes.push(home)
    const file = join(home, 'early.txt'), job = submit(env, ['cpu', '--label', 'early', ...marker(file, 'early', 60_000)])
    await begun(file, 'early')
    heavy(env, ['cancel', job.id])
    const [e] = await logged(home, 1)
    // (The same command: another one has no part in its history.)
    heavy(env, ['cancel', submit(env, ['cpu', '--label', 'early', ...marker(file, 'early', 60_000)]).id])
    const next = (await logged(home, 2))[1]
    check(e?.how === 'cancelled' && !e.peakRamMb && next?.ramMb === 3072 && next.ramSource === 'default', `a job cancelled at once does not size the next run (${e?.peakRamMb} MB, then ${next?.ramMb} MB by ${next?.ramSource})`)
  }

  // ── status --last and wait --max take numbers alone (#3004: `status --last --help` listed every job there was, as did --last 0) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const dir = join(home, '.village', 'heavy'), t0 = Date.now() - 1_000_000
    mkdirSync(join(dir, 'tickets'), { recursive: true })
    writeFileSync(join(dir, 'log.jsonl'), ['a', 'b', 'c'].map((id) => `${JSON.stringify({ id, cls: 'cpu', kind: 'cpu', label: id, submitted: t0, started: t0, ended: t0 + 1000, waitMs: 0, runMs: 1000, code: 0, how: 'ok' })}\n`).join(''))
    for (const [args, n] of [[['--last', '0'], 0], [['--last=0'], 0], [['--last', '2'], 2], [['--last', '99'], 3], [[], 3]]) {
      const text = heavy(env, ['status', ...args]), json = heavy(env, ['status', ...args, '--json']), [head, ...lines] = text.stdout.slice(text.stdout.indexOf('\nlast ') + 1).trimEnd().split('\n')
      check(text.code === 0 && json.code === 0 && head === `last ${n}:` && lines.length === n && JSON.parse(json.stdout).last.length === n, `status ${args.join(' ')} lists ${n} (${head} ${lines.length})`)
    }
    writeFileSync(join(dir, 'tickets', 'live.json'), JSON.stringify({ id: 'live', kind: 'cpu', cls: 'cpu', label: 'live', prio: 0, exclusive: false, alone: false, worktree: home, cwd: home, argv: ['true'], submitted: Date.now(), started: Date.now(), state: 'running', runner: { pid: process.pid, start: null } }))
    for (const args of [['--max', '0.1', 'live'], ['--max=.1', 'live'], ['live', '--max', '0.1'], ['live', '--max=0.1']]) {
      const r = heavy(env, ['wait', ...args])
      check(r.code === 124 && r.stdout.includes('heavy: live still running'), `wait ${args.join(' ')} hands back with 124 (${r.code})`)
    }
    const last = '--last is a whole number', max = '--max is a number of seconds above 0'
    for (const [cmd, args, says] of [
      ...['--help', 'abc', '-1', '1.5', 'Infinity', '1e309', '99999999999999999999', '', '--json'].map((n) => ['status', ['--last', n], last]), ['status', ['--last='], last], ['status', ['--last'], '--last needs a value'],
      ['status', ['--last', '1', '--last=2'], '--last given twice'], ['status', ['--bogus'], 'unexpected argument "--bogus"'], ['status', ['extra'], 'unexpected argument "extra"'],
      ...['--help', 'abc', '0', '-5', 'Infinity', '1e309', ''].map((n) => ['wait', ['live', '--max', n], max]), ['wait', ['live', '--max'], '--max needs a value'], ['wait', ['live', '--max', '1', '--max', '2'], '--max given twice'],
      ['wait', [], 'No <id> given'], ['wait', ['--max', '1'], 'No <id> given'], ['wait', ['live', '--bogus'], 'unexpected argument "--bogus"'], ['wait', ['live', 'other'], 'unexpected argument "other"'],
    ]) {
      const r = heavy(env, [cmd, ...args])
      check(r.code === 2 && r.stdout === '' && r.stderr.startsWith(`heavy ${cmd}: `) && r.stderr.includes(says) && r.stderr.includes(`(node engine/heavy.ts ${cmd} `), `${cmd} ${args.join(' ')} is refused (${r.stderr.trim()})`)
    }
  }

  // ── wait says when it shows only the end of the output, and --full prints all of it (#3004: two workers took the last 40 lines for the whole log) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const dir = join(home, '.village', 'heavy'), t0 = Date.now() - 1_000_000, of = (id) => join(home, '.cache', 'vw-heavy', id, 'out.log')
    mkdirSync(dir, { recursive: true })
    const numbered = (n, pad = '') => Array.from({ length: n }, (_, i) => `line ${i + 1}${pad}`), wide = numbered(2000, ` é${'x'.repeat(90)}`)
    const put = (id, text) => {
      appendFileSync(join(dir, 'log.jsonl'), `${JSON.stringify({ id, cls: 'cpu', kind: 'cpu', label: id, submitted: t0, started: t0, ended: t0 + 1000, waitMs: 0, runMs: 1000, code: 3, how: 'failed' })}\n`)
      if (text !== null) { mkdirSync(dirname(of(id)), { recursive: true }); writeFileSync(of(id), text) }
    }
    const foot = (id) => `\nheavy: ${id} failed (exit 3): waited 0 s, ran 1 s; log ${of(id)}\n`, hint = (id) => `; full output in ${of(id)} or pass --full to heavy.ts wait (or to heavy.ts <kind>)]\n`
    const same = (id, args, want, what) => {
      const r = heavy(env, ['wait', id, ...args])
      check(r.code === 3 && r.stderr === '' && r.stdout === want, `${what} (exit ${r.code}, ${r.stdout.length} characters for ${want.length}, begins ${JSON.stringify(r.stdout.slice(0, 60))})`)
    }
    for (const [id, text, what] of [
      ['empty', '', 'an empty log'], ['short', 'one\ntwo\n', 'two lines'], ['forty', `${numbered(40).join('\n')}\n`, '40 lines and a newline'], ['forty-open', numbered(40).join('\n'), '40 lines with no newline at the end'],
      ['edge', `${'y'.repeat(65_535)}\n`, 'a log of just 64 KB'],
    ]) {
      put(id, text)
      same(id, [], text + foot(id), `wait prints all of ${what}, and no more`)
      same(id, ['--full'], text + foot(id), `and so does wait --full`)
    }
    for (const [id, text, tail, shown] of [
      ['forty-one', `${numbered(41).join('\n')}\n`, `${numbered(41).slice(1).join('\n')}\n`, '40 of 41 lines'],
      ['long', `${numbered(120).join('\n')}\n`, `${numbered(120).slice(-40).join('\n')}\n`, '40 of 120 lines'],
      ['long-open', numbered(120).join('\n'), numbered(120).slice(-40).join('\n'), '40 of 120 lines'],
      ['big', `${wide.join('\n')}\n`, `${wide.slice(-40).join('\n')}\n`, `40 lines of ${Math.ceil(Buffer.byteLength(`${wide.join('\n')}\n`) / 1024)} KB log`],
      ['one-line', `${'z'.repeat(3 << 20)}\n`, `${'z'.repeat(65_535)}\n`, '64 KB of 3.0 MB log'],
      // The cut goes through a character of two, three or four bytes, of which one, two or three are left.
      ...['é', '€', '🚗'].map((c, i) => [`split-${i + 2}`, `${c}${'a'.repeat(65_535 - i)}`, 'a'.repeat(65_535 - i), '64 KB of 65 KB log']),
    ]) {
      put(id, text)
      same(id, [], `[heavy: showing last ${shown}${hint(id)}${tail}${foot(id)}`, `wait says it shows the last ${shown}`)
      const r = spawnSync(process.execPath, [HEAVY, 'wait', '--full', id], { env, encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 26 })
      check(r.status === 3 && r.stderr === '' && r.stdout === text + foot(id), `wait --full prints all of ${id}, with no note (exit ${r.status}, ${r.stdout.length} characters of ${text.length})`)
    }
    put('pruned', null)
    same('pruned', [], foot('pruned'), 'a job whose output is gone has its line alone')
    same('pruned', ['--full'], `[heavy: no output left at ${of('pruned')}]\n${foot('pruned')}`, 'and wait --full says it is gone')
    const head = spawnSync('bash', ['-c', '"$0" "$1" wait one-line --full | head -c 5; echo " ${PIPESTATUS[0]}"', process.execPath, HEAVY], { env, encoding: 'utf8', timeout: 60_000 })
    check(head.stdout === 'zzzzz 3\n' && head.stderr === '', `a reader that stops early does not change the exit code (${head.stdout.trim()}${head.stderr.trim()})`)
    if (existsSync('/dev/full')) for (const id of ['long', 'empty', 'pruned']) for (const args of [[id], [id, '--full']]) {
      const out = openSync('/dev/full', 'w'), r = spawnSync(process.execPath, [HEAVY, 'wait', ...args], { env, encoding: 'utf8', stdio: ['ignore', out, 'pipe'], timeout: 60_000 })
      closeSync(out)
      check(r.status === 1 && r.stderr.startsWith(`heavy: could not print all of the output of ${id} (exit 3): ENOSPC`) && r.stderr.endsWith(`; log ${of(id)}\n`), `wait ${args.join(' ')} on a full disk fails (exit ${r.status}, ${r.stderr.trim()})`)
    }
    // The log and its own line fit, and the disk is full at a note after them.
    appendFileSync(join(dir, 'log.jsonl'), `${JSON.stringify({ id: 'noted', cls: 'cpu', kind: 'cpu', label: 'noted', submitted: t0, started: t0, ended: t0 + 1000, waitMs: 0, runMs: 1000, code: 0, how: 'ok', ramMb: 9000, peakRamMb: 100, ramSource: 'flag' })}\n`)
    const noteHook = join(home, 'note-full.mjs')
    for (const [code, want] of [['ENOSPC', 1], ['EPIPE', 0]]) {
      writeFileSync(noteHook, `const write = process.stdout.write; process.stdout.write = function (part, ...a) { return String(part).startsWith('heavy: note: ') ? (a.at(-1)(Object.assign(new Error('${code}: as told'), { code: '${code}' })), false) : write.call(this, part, ...a) }\n`)
      const r = heavy({ ...env, NODE_OPTIONS: `--import=${noteHook}` }, ['wait', 'noted'])
      check(r.code === want && r.stdout.startsWith('\nheavy: noted ok (exit 0)') && (want ? r.stderr.startsWith('heavy: could not print all of the output of noted (exit 0): ENOSPC') : r.stderr === ''), `${code} at a note after the log exits ${want} (${r.code}, ${r.stderr.trim()})`)
    }

    const files = () => JSON.stringify([readdirSync(dir), readFileSync(join(dir, 'log.jsonl'), 'utf8')]), before = files(), help = heavy(env, ['help', 'wait']).stdout
    check(help.includes('[--full]') && /\n {2}--full +print all/.test(help) && heavy(env, ['help']).stdout.includes('wait <id> [--max <seconds>] [--full]'), 'help wait and the usage name --full')
    for (const args of [['--help'], ['--full', '--help'], ['long', '--full', '-h'], ['--full', 'long', '--max', '5', '--help']]) {
      const r = heavy(env, ['wait', ...args])
      check(r.code === 0 && r.stderr === '' && r.stdout === help, `wait ${args.join(' ')} is only asked for help (exit ${r.code})`)
    }
    for (const [args, says] of [[['long', '--fulll'], 'unexpected argument "--fulll"'], [['long', '--full=1'], 'unexpected argument "--full=1"'], [['long', '--full', '--full'], '--full given twice'], [['--full'], 'No <id> given']]) {
      const r = heavy(env, ['wait', ...args])
      check(r.code === 2 && r.stdout === '' && r.stderr.startsWith(`heavy wait: `) && r.stderr.includes(says), `wait ${args.join(' ')} is refused (${r.stderr.trim()})`)
    }
    check(files() === before, 'none of them changed the queue')

    // A job waited for from its start. (Its runner may add a line of its own to the log once it is logged.)
    const print = ['--', process.execPath, '-e', 'setTimeout(() => { for (let i = 1; i <= 120; i++) console.log(`line ${i}`) }, 1500)']
    const ran = heavy(env, ['cpu', ...print])
    check(ran.code === 0 && /\n\[heavy: showing last 40 of 12\d lines; full output in \S+out\.log or pass --full to heavy\.ts wait \(or to heavy\.ts <kind>\)\]\nline 8\d\n/.test(ran.stdout) && ran.stdout.includes('\nline 120\n') && !ran.stdout.includes('\nline 80\n'), 'a job submitted and waited for says so too')
    const { id } = submit(env, ['cpu', ...print]), all = heavy(env, ['wait', id, '--full'])
    check(all.code === 0 && all.stdout.includes(`${numbered(120).join('\n')}\n`) && !all.stdout.includes('showing last'), 'and wait --full prints all of one that was still going')
  }

  // ── `cpu my-label -- <cmd>`, without the --label, is refused and not queued (#3004: it ran the label as the command) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const dir = join(home, '.village', 'heavy'), bin = join(home, 'bin'), cwd = join(home, 'cwd')
    const at = (args, more = {}) => { const r = spawnSync(process.execPath, [HEAVY, ...args], { env: { ...env, ...more }, cwd, encoding: 'utf8', timeout: 60_000 }); return { code: r.status, stdout: r.stdout, stderr: r.stderr } }
    for (const d of [bin, cwd, join(cwd, 'a-folder'), join(bin, 'bin-folder')]) mkdirSync(d, { recursive: true })
    const echo = '#!/bin/sh\necho "ran $*"\n', PATH = `${bin}:${process.env.PATH}`
    writeFileSync(join(bin, 'my-tool'), echo, { mode: 0o755 })
    writeFileSync(join(bin, 'not-executable'), echo, { mode: 0o644 })
    writeFileSync(join(cwd, 'here-only'), echo, { mode: 0o755 })
    writeFileSync(join(cwd, 'my-file'), echo, { mode: 0o644 })
    const hint = (name) => `heavy: "${name}" before "--" is not an executable — did you mean --label ${name} -- <cmd>?\n`
    for (const args of [
      ...['cpu', 'gpu', 'ml', 'split'].map((kind) => [kind, 'my-label', '--', 'echo', 'hi']), ['cpu', '--ram', '100', 'my-label', '--', 'echo', 'hi'],
      ...['a-folder', 'bin-folder', 'not-executable', 'my-file', './my-file', './a-folder', bin, './nothing'].map((name) => ['cpu', name, '--', 'echo', 'hi']), ['cpu', 'my-label', '--'], ['cpu', './a-folder', '--'],
    ]) for (const way of [args, ['submit', ...args]]) {
      const r = at(way, { PATH }), name = args[args.indexOf('--') - 1]
      check(r.code === 2 && r.stdout === '' && r.stderr === hint(name), `${way.join(' ')} is refused with the hint (exit ${r.code}, ${r.stderr.trim()})`)
    }
    // The same with more before the --, or none at all; an option that is none is not taken for a label.
    const noDashes = (name) => hint(name).replace(' before "--"', ''), unknown = (name, kind = 'cpu') => `heavy: unknown option "${name}" for heavy.ts ${kind} (see its --help)\n`
    for (const [args, says] of [
      [['cpu', 'my-label', '--ram', '600', '--', 'echo', 'hi'], hint('my-label')], [['gpu', 'my-label', 'echo', '--', 'hi'], hint('my-label')],
      [['cpu', '3215-review', 'node', '-e', '1'], noDashes('3215-review')], [['ml', '--ram', '600', 'my-label', 'my-tool'], noDashes('my-label')],
      [['cpu', '--bogus', '--', 'echo', 'hi'], unknown('--bogus')], [['cpu', '--bogus', '--label', 'x', '--', 'echo', 'hi'], unknown('--bogus')], [['cpu', '--bogus', 'echo', 'hi'], unknown('--bogus')],
      [['gpu', '--label', 'x', '--bogus'], unknown('--bogus', 'gpu')], [['cpu', '--full=1', '--', 'echo', 'hi'], unknown('--full=1')],
      ...[['cpu'], ['cpu', '--'], ['cpu', '--label', 'x'], ['cpu', '--ram', '600', '--']].map((args) => [args, 'heavy: cpu needs a command after --\n']),
    ]) for (const way of [args, ['submit', ...args]]) {
      const r = at(way, { PATH })
      check(r.code === 2 && r.stdout === '' && r.stderr === says, `${way.join(' ')} is refused (exit ${r.code}, ${r.stderr.trim()})`)
    }
    check(!existsSync(dir) && !existsSync(join(home, '.cache', 'vw-heavy')), 'none of them made a ticket, a log or a job folder')

    for (const [args, says] of [
      [['env', '--', 'echo', 'hi'], 'hi'], [['my-tool', '--', 'hi'], 'ran -- hi'], [['./here-only', '--', 'hi'], 'ran -- hi'], [[join(cwd, 'here-only'), '--', 'hi'], 'ran -- hi'], [['my-tool', '--'], 'ran --'], [['--label', 'my-label', '--', 'echo', 'hi'], 'hi'], [['echo', 'my-label', '--', 'hi'], 'my-label -- hi'],
      [['--', 'my-tool', '--', 'hi'], 'ran -- hi'],
    ]) {
      const r = at(['cpu', ...args], { PATH })
      check(r.code === 0 && r.stdout.includes(`\n${says}\n`) && r.stderr === '', `cpu ${args.join(' ')} runs (exit ${r.code}, ${r.stderr.trim()})`)
    }
    const sent = at(['submit', 'cpu', 'env', '--', 'true'])
    check(sent.code === 0 && (await logged(home, 9)).at(-1)?.code === 0, 'and submit takes such a command too')
    // (A file here with no ./ is not what runs, and a command after heavy.ts's own -- is as it was written: the job says so itself.)
    for (const args of [['here-only', '--', 'hi'], ['--', 'my-label', '--', 'hi']]) { const r = at(['cpu', ...args]); check(r.code === 127 && r.stdout.includes('could not start'), `cpu ${args.join(' ')} is left to the job (exit ${r.code})`) }
    for (const args of [['no-such-tool', '--version'], ['./nothing', 'echo'], ['--', '--weird-exe', 'x']]) { const r = at(['cpu', ...args]); check(r.code === 127 && r.stdout.includes('could not start'), `and so is cpu ${args.join(' ')} (exit ${r.code})`) }
    // A kind that runs a script of ours hands it an option heavy.ts does not know.
    for (const [kind, args] of [['bake', ['--bogus', '--id', 'x']], ['capture', ['--bogus', '--', 'x']], ['fair', ['--no-fair', 'echo']]]) {
      const r = at(['submit', kind, ...args]), id = r.code === 0 ? JSON.parse(r.stdout).id : null
      if (id) heavy(env, ['cancel', id])
      let e
      for (const until = Date.now() + 30_000; id && !(e = log(home).find((o) => o.id === id)) && Date.now() < until;) await sleep(100)
      check(r.stderr === '' && isDeepStrictEqual(e?.argv.filter((a) => args.includes(a)), args), `${kind} ${args.join(' ')} goes to its script as it is (exit ${r.code}, ${JSON.stringify(e?.argv.slice(1))})`)
    }
  }

  // ── `heavy.ts <kind>` waits with --full and --max as `wait` does, and `submit`, which does not wait, refuses them (#3004: two workers' `cpu --full --label …` ran --full as the command) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const dir = join(home, '.village', 'heavy'), numbers = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join('\n')
    const print = [process.execPath, '-e', 'for (let i = 1; i <= 120; i++) console.log(`line ${i}`)']
    const max = '--max is a number of seconds above 0', wait = 'is for waiting, and submit does not wait: give it to heavy.ts <kind> or heavy.ts wait <id>'
    for (const [args, says] of [
      ...['0', '-5', 'abc', '', 'Infinity', 'NaN', '1e309', '--help', '--'].map((n) => [['cpu', '--max', n, '--', 'echo', 'hi'], `heavy cpu: ${max}, not "${n}"`]), [['cpu', '--max=0', 'echo', 'hi'], `heavy cpu: ${max}, not "0"`], [['fair', '--max'], 'heavy fair: --max needs a value'],
      [['submit', 'cpu', '--full', '--', 'echo', 'hi'], `heavy submit: --full ${wait}`], [['submit', 'cpu', '--max', '5', '--', 'echo', 'hi'], `heavy submit: --max ${wait}`], [['submit', 'gpu', '--label', 'x', '--max=5', '--full', 'echo'], `heavy submit: --full ${wait}`], [['submit', 'fair', '--max'], `heavy submit: --max ${wait}`],
      ...[['cpu'], ['submit', 'cpu'], ['bake']].map((cmd) => [[...cmd, '--last', '5', '--', 'echo', 'hi'], `heavy ${cmd[0]}: --last is for heavy.ts status (an option of the job itself goes after --)`]),
    ]) {
      const r = heavy(env, args)
      check(r.code === 2 && r.stdout === '' && r.stderr === `${says}\n`, `${args.join(' ')} is refused (exit ${r.code}, ${r.stderr.trim()})`)
    }
    const help = (topic) => heavy(env, ['help', topic]).stdout, cpu = help('cpu'), sub = help('submit')
    for (const args of [['cpu', '--full', '--help', '--', 'echo', 'hi'], ['cpu', '--max', '5', '-h', 'echo']]) {
      const r = heavy(env, args)
      check(r.code === 0 && r.stderr === '' && r.stdout === cpu, `${args.join(' ')} is only asked for help (exit ${r.code})`)
    }
    check(/^usage: .* \[--max <seconds>\] \[--full\] \[--\] <args\.\.\.>\n/.test(cpu) && /\n {2}--max <seconds> /.test(cpu) && /\n {2}--full /.test(cpu) && !/--full|--max/.test(sub), 'help cpu has --full and --max, help submit does not')
    check(heavy(env, ['help']).stdout.includes('<kind> [the options of submit] [--max <seconds>] [--full] [--] <args...>'), 'and the usage has them for a kind')
    check(!existsSync(dir) && !existsSync(join(home, '.cache', 'vw-heavy')), 'none of them made a ticket, a log or a job folder')

    const ran = heavy(env, ['cpu', '--full', '--label', 'whole', '--ram', '600', '--', ...print]), e = log(home).at(-1)
    check(ran.code === 0 && ran.stderr === '' && ran.stdout.includes(`\n${numbers}\n`) && !ran.stdout.includes('showing last'), `cpu --full prints all 120 lines of its job (exit ${ran.code})`)
    check(isDeepStrictEqual(e?.argv, print) && e.label === 'whole' && e.ramMb === 600, `and the job is the command alone (${JSON.stringify(e?.argv)}, label "${e?.label}", ${e?.ramMb} MB)`)
    const own = heavy(env, ['cpu', '--', 'echo', '--full', '--help'])
    check(own.code === 0 && own.stdout.includes('\n--full --help\n') && isDeepStrictEqual(log(home).at(-1).argv, ['echo', '--full', '--help']), `a --full after the -- is the job's own (exit ${own.code})`)
    const json = submit(env, ['cpu', '--json', '--', 'true'])
    check(typeof json.id === 'string' && (await logged(home, 3)).at(-1).code === 0, 'submit --json, which it prints anyway, is still taken')

    const slow = heavy(env, ['cpu', '--max', '0.5', '--full', '--', process.execPath, '-e', 'setTimeout(() => console.log("slept"), 6000)'])
    const id = slow.stdout.startsWith('{') ? JSON.parse(slow.stdout.split('\n')[0]).id : ''
    check(slow.code === 124 && /wait again/.test(slow.stdout) && existsSync(join(dir, 'tickets', `${id}.json`)), `cpu --max hands back with 124 while the job goes on (exit ${slow.code})`)
    const later = heavy(env, ['wait', id])
    check(later.code === 0 && later.stdout.includes('\nslept\n'), `and it can be waited for by its id (exit ${later.code})`)
  }

  // ── A failed job's *.log files stay in its temp folder, and nothing else does (#3004: a 20-minute check run printed where a failed check's output was, and it was deleted) ──
  {
    const { home } = fresh(); homes.push(home)
    const filled = (name, files) => { const tmp = join(home, name); mkdirSync(tmp); for (const [file, text] of Object.entries(files)) writeFileSync(join(tmp, file), text); return tmp }
    // (A heavy.ts without it fails these and not the whole run.)
    const cleaned = (tmp, keep) => { try { return cleanJobTmp(tmp, keep) } catch (e) { return e.message } }
    const left = (tmp) => { try { return readdirSync(tmp).sort() } catch { return null } }

    const done = filled('done', { 'a.log': 'a' })
    check(isDeepStrictEqual(cleaned(done, false), []) && !existsSync(done), 'without keepLogs the whole folder goes, its logs too')

    const outside = filled('outside', { 'target.log': 'mine', 'scratch': 'mine' })
    const mixed = filled('mixed', { 'b.log': 'b', 'a.log': 'a', 'empty.log': '', 'x.tmp': 'x', 'a.log.gz': 'x' })
    for (const dir of ['profile', 'dir.log']) { mkdirSync(join(mixed, dir)); writeFileSync(join(mixed, dir, 'nested.log'), 'nested') }
    symlinkSync(join(outside, 'target.log'), join(mixed, 'evil.log')); symlinkSync(outside, join(mixed, 'evil-dir.log')); symlinkSync(join(home, 'nowhere'), join(mixed, 'dangling.log'))
    spawnSync('mkfifo', [join(mixed, 'pipe.log')])
    const names = cleaned(mixed, true)
    check(isDeepStrictEqual(names, ['a.log', 'b.log']) && isDeepStrictEqual(left(mixed), names) && readFileSync(join(mixed, 'a.log'), 'utf8') === 'a', `with it, the plain *.log files that say something stay as they are, and folders, links, pipes, empty logs and other files go (${JSON.stringify(left(mixed))})`)
    check(isDeepStrictEqual(left(outside), ['scratch', 'target.log']) && readFileSync(join(outside, 'target.log'), 'utf8') === 'mine', 'and what the links led to is untouched')

    const linked = join(home, 'linked'); symlinkSync(outside, linked)
    check(isDeepStrictEqual(cleaned(linked, true), []) && !lstatSync(linked, { throwIfNoEntry: false }) && left(outside)?.length === 2, 'a link in the place of the folder goes, not what is in the folder it leads to')

    const MB = 1024 * 1024, long = filled('long', { 'long.log': `first${'x'.repeat(9 * MB)}last`, 'whole.log': 'y'.repeat(8 * MB) })
    cleaned(long, true)
    const cut = existsSync(join(long, 'long.log')) ? readFileSync(join(long, 'long.log'), 'utf8') : ''
    check(cut.startsWith('firstx') && cut.endsWith('xlast') && cut.includes('bytes of output cut here]') && cut.length > 4 * MB && cut.length < 4 * MB + 200, `a log over 8 MB keeps its first and last 2 MB (${cut.length} bytes)`)
    check(existsSync(join(long, 'whole.log')) && statSync(join(long, 'whole.log')).size === 8 * MB, 'and one of 8 MB is whole')

    // (The newest is n00; 19 to 22 are of one time, so their names decide.)
    const nth = (i) => `n${String(i).padStart(2, '0')}.log`, many = filled('many', Object.fromEntries(Array.from({ length: 25 }, (_, i) => [nth(i), 'x'])))
    for (let i = 0; i < 25; i++) { const at = 1_700_000_000 - (i >= 19 && i <= 22 ? 19 : i); utimesSync(join(many, nth(i)), at, at) }
    const newest = [...Array.from({ length: 19 }, (_, i) => nth(i)), nth(22)]
    check(isDeepStrictEqual(cleaned(many, true), newest) && isDeepStrictEqual(left(many), newest), `of 25 logs the 20 newest stay, and of those of one time the last by name (${left(many)?.length}, ${left(many)?.at(-1)})`)

    const none = filled('none', { 'empty.log': '', 'x.tmp': 'x' })
    check(isDeepStrictEqual(cleaned(none, true), []) && !existsSync(none), 'with no log to keep the folder goes')
    check(isDeepStrictEqual(cleaned(join(home, 'never'), true), []) && !existsSync(join(home, 'never')), 'and one that is not there is no error')
  }
  {
    const { home, env } = fresh(); homes.push(home)
    const text = 'FAIL core: what went wrong\n', tmpOf = (id) => join(home, '.cache', 'vw-heavy', id, 'tmp')
    const job = (ends) => ['cpu', '--', process.execPath, '-e', `const f = require('fs'), t = process.env.TMPDIR; f.writeFileSync(t + '/engine-check-core-123.log', ${JSON.stringify(text)}); f.mkdirSync(t + '/profile'); f.writeFileSync(t + '/profile/nested.log', 'x'); f.writeFileSync(t + '/scratch.tmp', 'x'); console.log('all of it: ' + t + '/engine-check-core-123.log'); ${ends}`]
    const only = (id) => { try { return isDeepStrictEqual(readdirSync(tmpOf(id)), ['engine-check-core-123.log']) && readFileSync(join(tmpOf(id), 'engine-check-core-123.log'), 'utf8') === text } catch { return false } }
    const failed = heavy(env, job('process.exitCode = 3')), id = JSON.parse(failed.stdout.split('\n')[0]).id
    check(failed.code === 3 && failed.stdout.includes(`all of it: ${join(tmpOf(id), 'engine-check-core-123.log')}\n`) && only(id), `a failed job's log is where the job said, whole, and its folder and scratch file are gone (exit ${failed.code})`)
    const fine = heavy(env, job('')), fineId = JSON.parse(fine.stdout.split('\n')[0]).id
    check(fine.code === 0 && existsSync(dirname(tmpOf(fineId))) && !existsSync(tmpOf(fineId)), `of one that succeeded nothing stays (exit ${fine.code})`)
    const going = submit(env, job('setTimeout(() => {}, 60000)'))
    for (const until = Date.now() + 20_000; !(existsSync(going.log) && readFileSync(going.log, 'utf8').includes('all of it')) && Date.now() < until;) await sleep(25)
    heavy(env, ['cancel', going.id])
    const ended = (await logged(home, 3)).at(-1)
    check(ended?.how === 'cancelled' && only(going.id), `a cancelled one's log stays as a failed one's does (${ended?.how})`)
    const yields = heavy(env, ['cpu', '--', process.execPath, '-e', `const f = require('fs'), { join, dirname } = require('path'), t = process.env.TMPDIR, d = dirname(t); if (f.existsSync(join(d, 'resume.json'))) { console.log('back to ' + f.readdirSync(t).length + ' files'); process.exit(0) } f.writeFileSync(join(t, 'part.log'), 'x'); f.writeFileSync(join(d, 'yield.json'), '{}'); process.exit(76)`])
    check(yields.code === 0 && yields.stdout.includes('\nback to 0 files\n'), `a scan that yields comes back to an empty temp folder (exit ${yields.code})`)
  }

  // ── --cwd: the folder a job runs in, without a `cd` around heavy.ts (#3004) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const dir = join(home, '.village', 'heavy'), here = join(home, 'here'), repo = join(home, 'repo'), plain = join(home, 'plain')
    for (const d of [here, repo, plain]) mkdirSync(d)
    const at = (args, cwd = here) => { const r = spawnSync(process.execPath, [HEAVY, ...args], { env, cwd, encoding: 'utf8', timeout: 60_000 }); return { code: r.status, stdout: r.stdout, stderr: r.stderr } }
    writeFileSync(join(repo, 'script.sh'), '#!/bin/sh\necho "ran in $(pwd)"\n', { mode: 0o755 })
    writeFileSync(join(home, 'a-file'), '')
    const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env, encoding: 'utf8' })
    git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'x')
    const head = git('rev-parse', 'HEAD').stdout.trim(), ours = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ENGINE, encoding: 'utf8' }).stdout.trim()

    const needs = 'heavy: --cwd requires an existing directory'
    for (const [args, says] of [
      [['submit', 'cpu', '--cwd'], needs], [['cpu', '--cwd'], needs], [['cpu', '--cwd='], needs], [['cpu', '--cwd=', '--', 'echo', 'hi'], needs], [['submit', 'cpu', '--cwd', '', '--', 'echo', 'hi'], needs],
      [['submit', 'cpu', '--cwd', '--', 'echo', 'hi'], needs], [['cpu', '--cwd', '--', 'echo', 'hi'], needs], [['cpu', '--cwd', '--help', '--', 'echo', 'hi'], `${needs}, not "--help"`], [['cpu', '--cwd', '--label', 'x', '--', 'echo', 'hi'], `${needs}, not "--label"`],
      ...['/no/such/dir', join(home, 'a-file'), 'no-such'].flatMap((d) => [['submit', 'cpu', '--cwd', d, '--', 'echo', 'hi'], ['cpu', `--cwd=${d}`, 'echo', 'hi'], ['submit', 'bake', '--cwd', d, 'x.glb']].map((args) => [args, `${needs}, not "${d}"`])),
      [['cpu', '--cwd', plain, './script.sh', '--', 'x'], 'heavy: "./script.sh" before "--" is not an executable — did you mean --label ./script.sh -- <cmd>?'],
    ]) {
      const r = at(args)
      check(r.code === 2 && r.stdout === '' && r.stderr === `${says}\n`, `${args.join(' ')} is refused (exit ${r.code}, ${r.stderr.trim()})`)
    }
    for (const args of [['--help'], ['submit', '--help'], ['cpu', '--help']]) check(at(args).stdout.includes('[--cwd <dir>]'), `${args.join(' ')} has --cwd`)
    for (const args of [['cpu', '--cwd', '/no/such/dir', '--help'], ['cpu', '--cwd=/tmp', '-h'], ['submit', '--cwd', '/tmp', '--help'], ['submit', 'cpu', '--cwd', '/tmp', '--help']]) {
      const r = at(args)
      check(r.code === 0 && r.stderr === '' && r.stdout === at(['help', args[0]]).stdout, `${args.join(' ')} is only asked for help (exit ${r.code})`)
    }
    check(!existsSync(dir) && !existsSync(join(home, '.cache', 'vw-heavy')), 'none of them made a ticket, a log or a job folder')

    const where = ['--', process.execPath, '-e', 'console.log("in " + process.cwd())']
    let n = 0
    for (const [args, cwd, says, gitHead] of [
      [['cpu', `--cwd=${repo}`, ...where], repo, `in ${repo}`, head], [['cpu', '--cwd', '../repo', ...where], repo, `in ${repo}`, head], [['cpu', '--cwd', repo, './script.sh', '--', 'x'], repo, `ran in ${repo}`, head],
      [['cpu', '--cwd', plain, ...where], plain, `in ${plain}`, null], [['cpu', '--cwd', ENGINE, ...where], ENGINE, `in ${ENGINE}`, ours], [['cpu', '--cwd', plain, '--', 'echo', '--cwd', '--help'], plain, '--cwd --help', null], [['cpu', ...where], here, `in ${here}`, null],
    ]) {
      const r = at(args), e = log(home).at(-1)
      n++
      check(r.code === 0 && r.stdout.includes(`\n${says}\n`) && e?.cwd === cwd && e.gitHead === gitHead && log(home).length === n, `${args.slice(0, 3).join(' ')} runs in ${cwd}, and its record has that folder and its commit (exit ${r.code}, ${e?.cwd}, ${e?.gitHead})`)
    }

    // (Kept in line by a job that never ends, so the tickets can be read.)
    writeFileSync(join(dir, 'tickets', 'first.json'), JSON.stringify({ id: 'first', kind: 'cpu', cls: 'cpu', label: 'first', prio: 1, exclusive: true, alone: true, worktree: home, cwd: home, argv: ['true'], submitted: Date.now() - 1000, started: Date.now(), turnAt: Date.now(), state: 'running', runner: { pid: process.pid, start: null } }))
    const ticket = (args) => { const r = at(['submit', ...args]), id = r.code === 0 ? JSON.parse(r.stdout).id : null, t = id && JSON.parse(readFileSync(join(dir, 'tickets', `${id}.json`), 'utf8')); if (id) heavy(env, ['cancel', id]); return t }
    const t = ticket(['cpu', '--cwd', repo, '--input', 'script.sh', './script.sh', '--', 'x'])
    check(t?.cwd === repo && t.gitHead === head && isDeepStrictEqual(t.argv, ['./script.sh', '--', 'x']) && t.inputs[0].path === join(repo, 'script.sh'), `submit --cwd too, and a relative --input is from there (${t?.cwd}, ${t?.inputs?.[0]?.path})`)
    const bake = ticket(['bake', '--cwd', repo, 'x.glb', '--id', 'zz'])
    check(bake?.cwd === repo && bake.gitHead === ours, `a bake in another repository still runs this checkout's code, and its record says so (${bake?.gitHead})`)
    rmSync(join(dir, 'tickets', 'first.json'))
  }

  // ── cancel looks for the end of a job that lost its ticket for 2 s by the clock, however long the log takes to read (#3004: 40 looks took 2.6 s) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const dir = join(home, '.village', 'heavy'), file = join(dir, 'log.jsonl'), record = (id) => `${JSON.stringify({ id, cls: 'cpu', kind: 'cpu', label: id, how: 'ok', code: 0, submitted: 1, argv: ['x'.repeat(300)] })}\n`
    mkdirSync(dir, { recursive: true })
    for (const id of ['stale', 'late']) mkdirSync(join(home, '.cache', 'vw-heavy', id), { recursive: true })
    writeFileSync(file, Array.from({ length: 10_000 }, (_, i) => record(`job-${i}`)).join(''))
    // Each read takes SLOW ms more (100), and when each began is said at the end, from the first.
    const hook = join(home, 'slow-read.mjs'), seen = join(home, 'reads.json')
    writeFileSync(hook, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'
      const read = fs.readFileSync; let from = 0; const at = []
      fs.readFileSync = (path, ...a) => { if (path !== ${JSON.stringify(file)}) return read(path, ...a); from ||= Date.now(); if (at.push(Date.now() - from) === 4 && process.env.ENDS) fs.appendFileSync(path, process.env.ENDS); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.SLOW ?? 100)); return read(path, ...a) }
      process.on('exit', () => fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ at, reads: at.length, ms: Date.now() - from })))
      syncBuiltinESMExports()\n`)
    const ask = (id, more = {}) => { const r = heavy({ ...env, NODE_OPTIONS: `--import=${hook}`, ...more }, ['cancel', id]); return { ...r, ...JSON.parse(readFileSync(seen, 'utf8')) } }
    const stale = ask('stale')
    check(stale.code === 1 && stale.stdout === 'heavy: no live job stale\n' && stale.ms >= 1900 && stale.ms < 4000 && stale.reads > 1 && stale.reads <= 15, `a folder with no end to its job is given 2 s (${stale.ms} ms, ${stale.reads} looks)`)
    // (The first look counts too: at 900 ms each there was a fourth, begun at 2.9 s.)
    for (const slow of [900, 2100]) {
      const r = ask('stale', { SLOW: String(slow) })
      check(r.code === 1 && r.stdout === 'heavy: no live job stale\n' && r.at.every((ms) => ms < 2000) && (slow < 2000 ? r.reads >= 2 && r.reads <= 3 : r.reads === 1), `no look is begun after 2 s where each takes ${slow} ms (at ${r.at.join(', ')} ms, over at ${r.ms})`)
    }
    const late = ask('late', { ENDS: record('late') })
    check(late.code === 1 && late.stdout === 'heavy: no live job late (already ended: ok, exit 0)\n' && late.reads === 4, `one logged meanwhile is found at once (${late.ms} ms, ${late.reads} looks)`)
    const never = ask('never')
    check(never.code === 1 && never.stdout === 'heavy: no live job never\n' && never.reads === 1, `and one that never was is not waited for (${never.ms} ms)`)
  }

  // ── No GPU turn to be had: the job gives the lock back to others and tries again ──
  {
    const { home, env } = fresh(); homes.push(home)
    const kit = new URL('./kit.mjs', import.meta.url).href
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `import { quiet } from ${JSON.stringify(kit)}; await quiet(); console.log('ready'); setTimeout(() => process.exit(0), 4000)`], { env, stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise((done) => { let s = ''; holder.stdout.on('data', (d) => { s += d; if (s.includes('ready')) done() }) })
    const file = join(home, 'retry.txt')
    submit({ ...env, ENGINE_TURN_WAIT: '1' }, ['gpu', '--label', 'g', ...marker(file, 'g', 100)])
    await sleep(100)
    submit(env, ['cpu', '--label', 'c', ...marker(file, 'c', 100)])
    // While the turns are held elsewhere, a lane on flock still gets the lock between tries.
    const lock = join(home, '.village', 'heavy.lock')
    await sleep(500)
    const t0 = Date.now()
    const got = spawnSync('flock', ['-w', '12', lock, 'true'])
    check(got.status === 0, `a lane on flock got heavy.lock while the queued GPU job waited for a turn (${Date.now() - t0} ms)`)
    const done = await logged(home, 2, 30_000)
    const g = done.find((x) => x.label === 'g'), c = done.find((x) => x.label === 'c')
    check(g?.code === 0 && Number.isFinite(g.turnAt), `the GPU job ran once a turn was free (${g?.attempts} tries)`)
    const s = spans(file)
    check(s.c?.end < s.g?.start, 'a cpu job behind it was not held up while every turn was held elsewhere')
  }

  // ── Overlap on (1 cpu + 1 gpu): one cpu and one gpu job at once, never two of a class, and a lane on flock still excluded ──
  {
    const { home, env } = fresh(); homes.push(home)
    check(heavy(env, ['config', 'overlap', 'on']).code === 0, 'overlap can be switched on')
    check(heavy(env, ['config', 'cpu-slots', '1']).code === 0 && heavy(env, ['config', 'gpu-slots', '1']).code === 0, 'cpu-slots and gpu-slots can be configured')
    const lock = join(home, '.village', 'heavy.lock')
    writeFileSync(lock, '')
    const legacy = spawn('flock', [lock, 'sleep', '1'], { stdio: 'ignore' })
    await sleep(200)
    const t0 = Date.now()
    const file = join(home, 'overlap.txt')
    submit(env, ['cpu', '--label', 'c1', ...marker(file, 'c1', 1000)])
    await sleep(50)
    submit(env, ['cpu', '--label', 'c2', ...marker(file, 'c2', 200)])
    await sleep(50)
    submit(env, ['gpu', '--label', 'g', ...marker(file, 'g', 1000)])
    await logged(home, 3)
    const s = spans(file)
    check(Math.min(s.c1.start, s.g.start) - t0 >= 700, `a lane on flock still holds them all off (${Math.min(s.c1.start, s.g.start) - t0} ms)`)
    check(s.g.start < s.c1.end && s.c1.start < s.g.end, 'a cpu and a gpu job ran at once')
    check(s.c2.start >= s.c1.end, 'but never two cpu jobs')
    legacy.kill()
  }

  // ── A job that prints a lot (a bake prints its whole result, about 160 MB) leaves a small log ──
  {
    const { home, env } = fresh(); homes.push(home)
    const job = submit(env, ['cpu', '--', process.execPath, '-e', "const s='x'.repeat(1<<20)+'\\n';for(let i=0;i<24;i++)process.stdout.write(s);console.log('the end')"])
    await logged(home, 1)
    const size = statSync(job.log).size
    const w = heavy(env, ['wait', job.id])
    check(size < 5 * 1024 * 1024 && w.code === 0 && /the end/.test(w.out), `a job's 24 MB of output is kept as ${(size / 1048576).toFixed(1)} MB, its end still shown`)
  }

  // ── A job whose runner and job end with no exit record is lost, never done ──
  {
    const { home, env } = fresh(); homes.push(home)
    const file = join(home, 'lost.txt'), job = submit(env, ['cpu', ...marker(file, 'lost', 60_000)])
    await begun(file, 'lost')
    const { exec, jobPid } = JSON.parse(readFileSync(join(home, '.village', 'heavy', 'tickets', `${job.id}.json`), 'utf8'))
    for (const pid of [job.runnerPid, exec.pid, -jobPid]) process.kill(pid, 'SIGKILL')
    const w = heavy(env, ['wait', job.id, '--max', '20'])
    const [e] = log(home)
    check(e?.how?.startsWith('lost') && e.code === null && w.code !== 0 && w.code !== 124, `a job killed with its runner is logged lost, and wait fails (${e?.how}, exit ${w.code})`)
  }

  // ── A runner that is killed (out of memory) leaves no flock that starts its job later, with no runner and on a GPU turn that is anyone's (#3004) ──
  {
    const until = async (ok, ms = 20_000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await sleep(25); return ok() }
    const ticketOf = (home, id) => join(home, '.village', 'heavy', 'tickets', `${id}.json`)
    const read = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }
    const records = (home, id) => log(home).filter((e) => e.id === id)
    /** Everything in the queue's folder, as it is. */
    const files = (home) => { const dir = join(home, '.village', 'heavy'); return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => { const at = join(f.parentPath, f.name); return `${at} ${statSync(at).mtimeMs} ${readFileSync(at, 'utf8')}` }).sort() }
    /** A job that waits for heavy.lock, which another has, and whose runner is then killed. */
    const orphan = async (cls) => {
      const { home, env } = fresh(); homes.push(home)
      const lock = join(home, '.village', 'heavy.lock'), ran = join(home, 'ran.txt')
      writeFileSync(lock, '')
      // (In a group of its own: what flock runs has the lock too.)
      const holder = spawn('flock', [lock, 'sleep', '60'], { stdio: 'ignore', detached: true })
      const release = () => { try { process.kill(-holder.pid, 'SIGKILL') } catch { /* gone */ } }
      try {
        await until(() => spawnSync('flock', ['-n', lock, 'true']).status === 1)
        const job = submit(env, [cls, '--label', 'orphan', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(ran)}, 'ran')`])
        // (Asked of the system and not of the ticket, so that a heavy.ts that does not note it is tested too.)
        let flock = 0
        await until(() => (flock = Number(spawnSync('pgrep', ['-P', String(job.runnerPid), '-x', 'flock'], { encoding: 'utf8' }).stdout)) > 0)
        await until(() => read(ticketOf(home, job.id))?.locker, 2000)
        const ticket = read(ticketOf(home, job.id)), told = readFileSync(`/proc/${flock}/environ`, 'utf8').split('\0')
        check(ticket?.lockAsked > 0 && !ticket.exec && flock > 0 && ticket.locker?.pid === flock && !!ticket.locker.start, `${cls}: the ticket of a job that waits for heavy.lock names its flock (${JSON.stringify(ticket?.locker)}, pid ${flock})`)
        check(told.includes(`VW_HEAVY_JOB=${job.id}`) && told.includes(`VW_HEAVY_CLASS=${cls}`), `${cls}: and that flock names its job`)
        process.kill(job.runnerPid, 'SIGKILL')
        check(await until(() => !alive(job.runnerPid)) && alive(flock), `${cls}: it outlives its killed runner`)
        return { home, env, job, flock, ran, release, held: () => alive(holder.pid) }
      } catch (e) { release(); throw e }
    }

    // The lock comes free before anyone looks at the queue: only files are read until the end.
    for (const cls of ['cpu', 'gpu']) {
      const { home, job, flock, ran, release } = await orphan(cls)
      release()
      const gone = await until(() => !alive(flock), 15_000)
      await sleep(300)
      const found = records(home, job.id)
      check(gone && !existsSync(ran), `${cls}: with its runner gone the job does not start as the lock comes free`)
      check(!existsSync(ticketOf(home, job.id)) && found.length === 1 && found[0].how === 'lost: its runner ended before the job started' && found[0].code === null && found[0].started === null, `${cls}: and is logged lost once, its ticket gone (${found.map((e) => `${e.how}, exit ${e.code}`).join()})`)
      check(readFileSync(job.log, 'utf8').includes(`heavy: ${job.id} runner is gone; not starting job\n`), `${cls}: its output says why`)
    }

    // Or someone does, while another still has the lock.
    for (const [what, args, how] of [['cancel', (id) => ['cancel', id, '--reason', 'runner died'], 'cancelled'], ['a look at the queue', () => ['status'], 'lost: its runner and job ended without finishing it']]) {
      const { home, env, job, flock, ran, release, held } = await orphan('cpu')
      try {
        const before = files(home)
        const live = spawnSync(process.execPath, ['--input-type=module', '-e', `import { liveTickets } from ${JSON.stringify(HEAVY)}; console.log(liveTickets({ readOnly: true }).length)`], { env, encoding: 'utf8' })
        await sleep(200)
        check(live.stdout === '0\n' && isDeepStrictEqual(files(home), before) && alive(flock), `a read-only look passes over the dead job, and changes and stops nothing (${live.stdout.trim()} live)`)
        const r = heavy(env, args(job.id)), gone = await until(() => !alive(flock), 5000), found = records(home, job.id)
        check(r.code === 0 && gone && held(), `${what} stops the flock of a dead runner while another has the lock`)
        check(found.length === 1 && found[0].how === how && !existsSync(ticketOf(home, job.id)) && !existsSync(ran), `${what} takes the job out, logged once (${found.map((e) => e.how).join()})`)
      } finally { release() }
    }

    // The number is another process's by now, or may be: that one is left alone.
    {
      const { home, env } = fresh(); homes.push(home)
      const other = spawn('sleep', ['60'], { stdio: 'ignore', detached: true })
      try {
        mkdirSync(dirname(ticketOf(home, 'x')), { recursive: true })
        for (const [id, start, args] of [['reused', '1', ['cancel', 'reused']], ['unsure', null, ['cancel', 'unsure']], ['reused-lost', '1', ['status']]]) {
          writeFileSync(ticketOf(home, id), JSON.stringify({ id, kind: 'cpu', cls: 'cpu', label: id, prio: 0, exclusive: false, alone: false, worktree: home, cwd: home, argv: ['true'], submitted: Date.now() - 60_000, state: 'running', runner: { pid: 2 ** 30, start: null }, locker: { pid: other.pid, start } }))
          heavy(env, args)
          await sleep(100)
          check(records(home, id).length === 1 && other.exitCode === null && other.signalCode === null, `${id}: a process that is not known to be the job's flock is not stopped`)
        }
      } finally { other.kill('SIGKILL') }
    }

    // Nor process 1, whose group by number would be every process of the user's: what would be sent to it is noted and goes nowhere.
    {
      const { home, env } = fresh(); homes.push(home)
      const sent = join(home, 'sent.txt'), hook = join(home, 'kills.mjs'), start = readFileSync('/proc/1/stat', 'utf8').split(') ').pop().split(' ')[19]
      writeFileSync(hook, `import fs from 'node:fs'
        const kill = process.kill
        process.kill = (pid, sig) => { if (sig === 0) return kill.call(process, pid, 0); fs.appendFileSync(${JSON.stringify(sent)}, pid + ' ' + sig + '\\n'); return Math.abs(pid) === 1 ? true : kill.call(process, pid, sig) }\n`)
      const safe = { ...env, NODE_OPTIONS: `--import=${hook}` }, said = () => (existsSync(sent) ? readFileSync(sent, 'utf8') : '')
      mkdirSync(dirname(ticketOf(home, 'x')), { recursive: true })
      for (const [id, args] of [['one-cancelled', ['cancel', 'one-cancelled']], ['one-lost', ['status']]]) {
        writeFileSync(ticketOf(home, id), JSON.stringify({ id, kind: 'cpu', cls: 'cpu', label: id, prio: 0, exclusive: false, alone: false, worktree: home, cwd: home, argv: ['true'], submitted: Date.now() - 60_000, state: 'running', runner: { pid: 2 ** 30, start: null }, locker: { pid: 1, start } }))
        const r = heavy(safe, args)
        check(r.code === 0 && said() === '' && records(home, id).length === 1 && !existsSync(ticketOf(home, id)), `${id}: a dead job whose flock is said to be process 1 is taken out, and no signal is sent (${JSON.stringify(said())})`)
      }
      const job = submit(safe, ['cpu', '--label', 'daemon-one', '--', process.execPath, '-e', `require('fs').writeFileSync(process.env.VW_WORKBENCH_STATE, '{"pid":1}')`])
      await until(() => records(home, job.id).length)
      check(records(home, job.id)[0]?.how === 'ok' && !/^-?1 /m.test(said()), `nor one where a job's state file says that its daemon is process 1 (${JSON.stringify(said())})`)
    }

    // Killed while the job runs: the job goes on, and its own process logs how it ended.
    for (const [label, ends, args, want] of [
      ['ok', 'process.exit(0)', null, { how: 'ok', code: 0 }],
      ['fails', 'process.exit(3)', null, { how: 'failed', code: 3 }],
      ['cancelled', '', (id) => ['cancel', id, '--reason', 'enough'], { how: 'cancelled', code: 143, cancelReason: 'enough' }],
      // (A scan that stepped aside: see `cpuScan`.)
      ['yields', `require('fs').writeFileSync(require('path').join(process.env.TMPDIR, '..', 'yield.json'), '{}'); process.exit(76)`, null, { how: 'lost: its runner ended before its scan was over', code: null }],
    ]) {
      const { home, env } = fresh(); homes.push(home)
      const go = join(home, 'go'), job = submit(env, ['cpu', '--label', label, '--', process.execPath, '-e', `setInterval(() => { if (require('fs').existsSync(${JSON.stringify(go)})) { ${ends} } }, 25)`])
      await until(() => { const t = read(ticketOf(home, job.id)); return t?.exec && t.jobPid && alive(t.exec.pid) && alive(t.jobPid) })
      const { exec } = read(ticketOf(home, job.id))
      process.kill(job.runnerPid, 'SIGKILL')
      await until(() => !alive(job.runnerPid))
      if (args) heavy(env, args(job.id))
      else writeFileSync(go, '')
      await until(() => !alive(exec.pid))
      const found = records(home, job.id), { how, code, cancelReason } = found[0] ?? {}
      check(found.length === 1 && isDeepStrictEqual({ how, code, ...(cancelReason && { cancelReason }) }, want) && !existsSync(ticketOf(home, job.id)), `${label}: a job whose runner was killed as it ran is logged once, as it ended, its ticket gone (${found.map((e) => `${e.how}, exit ${e.code}`).join()})`)
    }

    // The runner is slow to note its flock, which has the lock at once: what the job's own process writes is not lost.
    {
      const { home, env } = fresh(); homes.push(home)
      const hook = join(home, 'slow-note.mjs'), file = join(home, 'slow-note.txt')
      writeFileSync(hook, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'
        const rename = fs.renameSync
        fs.renameSync = (from, to) => { if (process.argv[2] === '_run' && JSON.parse(fs.readFileSync(from, 'utf8')).locker) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); rename(from, to) }
        syncBuiltinESMExports()\n`)
      const job = submit({ ...env, NODE_OPTIONS: `--import=${hook}` }, ['cpu', ...marker(file, 'noted', 3000)])
      await begun(file, 'noted')
      await sleep(1200)
      const t = read(ticketOf(home, job.id)), [e] = await logged(home, 1)
      check(t?.locker?.pid > 0 && t.exec?.pid > 0 && t.jobPid > 0 && t.started > 0 && e?.how === 'ok' && e.started === t.started, `runner and job do not overwrite each other's part of the ticket (${JSON.stringify({ locker: t?.locker?.pid, exec: t?.exec?.pid, jobPid: t?.jobPid })})`)
    }

    // The runner is stopped before it can note it: the job does not keep the lock waiting for that for ever.
    {
      const { home, env } = fresh(); homes.push(home)
      const hook = join(home, 'stopped.mjs'), file = join(home, 'stopped.txt')
      writeFileSync(hook, `import child from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module'
        const spawn = child.spawn
        child.spawn = (cmd, ...a) => { const p = spawn(cmd, ...a); if (cmd === 'flock') process.kill(process.pid, 'SIGSTOP'); return p }
        syncBuiltinESMExports()\n`)
      const job = submit({ ...env, NODE_OPTIONS: `--import=${hook}` }, ['cpu', ...marker(file, 'stopped', 3000)])
      let t
      try { await begun(file, 'stopped'); t = read(ticketOf(home, job.id)) } finally { process.kill(job.runnerPid, 'SIGCONT') }
      const [e] = await logged(home, 1), waited = spans(file).stopped.start - t.lockAsked
      check(!t.locker && waited >= 5000 && e?.how === 'ok' && e.started === t.started && records(home, job.id).length === 1, `a job whose runner is stopped starts after 5 s, and is logged once that goes on (${waited} ms, ${e?.how})`)
    }
  }

  // ── The record: host, data root, requirements, inputs and outputs with sha256 and how they compare, times apart ──
  {
    const { home, env } = fresh(); homes.push(home)
    const out = join(home, 'out.txt'), input = join(home, 'in.txt')
    writeFileSync(input, 'abc')
    submit(env, ['gpu', '--alone', '--ram', '4567', '--vram', '1234', '--input', input, '--output', out, '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(out)}, 'xyz')`])
    const [e] = await logged(home, 1)
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ENGINE, encoding: 'utf8' })
    check(head.status === 0 && e?.gitHead === head.stdout.trim(), 'the log records the submitting checkout HEAD')
    check(e?.alone === true && e.exclusive === true && e.ramMb === 4567 && e.vramMb === 1234, 'the log records both scheduling flags and the reservations')
    const sha = (t) => createHash('sha256').update(t).digest('hex')
    check(e?.host && e.dataRoot === join(home, '.village') && e.requires?.node === '>=24' && e.requires.webgpu === true, `host, data root and requirements (${JSON.stringify(e?.requires)})`)
    check(e?.inputs?.[0]?.sha256 === sha('abc') && e.inputs[0].equal === 'byte' && e.outputs?.[0]?.sha256 === sha('xyz'), 'inputs hashed as the job started, outputs as it ended')
    check(Number.isFinite(e?.queueWaitMs) && Number.isFinite(e?.lockWaitMs) && Number.isFinite(e?.runMs), `wait in line, wait for the lock and run time apart (${e?.queueWaitMs}/${e?.lockWaitMs}/${e?.runMs} ms)`)
  }

  // ── Freshness: a job runs the submitting worktree's own code ──
  {
    const { home, env } = fresh(); homes.push(home)
    const wts = ['one', 'two'].map((n) => {
      const wt = join(home, `wt-${n}`)
      mkdirSync(join(wt, 'engine', 'sf'), { recursive: true })
      cpSync(HEAVY, join(wt, 'engine', 'heavy.ts'))
      writeFileSync(join(wt, 'engine', 'sf', 'workbench.ts'), `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(join(home, 'ran.txt'))}, '${n} ' + process.argv.slice(2).join(' ') + '\\n')\n`)
      return wt
    })
    for (const wt of wts) submit(env, ['bake', 'car.glb', '--id', 'x'], join(wt, 'engine', 'heavy.ts'))
    const entries = await logged(home, 2)
    check(entries.length === 2 && entries.every(e => e.gitHead === null && e.alone === false && e.exclusive === false && e.ramMb === 3072 && e.vramMb === 0), 'non-git checkouts log a null HEAD and the default reservations')
    const ran = readFileSync(join(home, 'ran.txt'), 'utf8').trim().split('\n').sort()
    check(ran[0] === 'one bake car.glb --id x --offline' && ran[1] === 'two bake car.glb --id x --offline', `each bake ran its own worktree's workbench.ts (${ran.join('; ')})`)
  }

  // ── Default multi-slot GPU concurrency (3 GPU slots, 4 turns): 3 GPU jobs run at once, 4th waits ──
  {
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const env = { ...baseEnv, ENGINE_TURNS: '4', VW_HEAVY_VRAM_FREE_MB: '18000' }
    const file = join(home, 'multi-gpu.txt')
    for (const name of ['g1', 'g2', 'g3', 'g4']) {
      submit(env, ['gpu', '--label', name, ...marker(file, name, 1200)])
      await sleep(40)
    }
    await logged(home, 4)
    const s = spans(file)
    const firstThreeOverlap = Math.max(s.g1.start, s.g2.start, s.g3.start) < Math.min(s.g1.end, s.g2.end, s.g3.end)
    const fourthWaited = s.g4.start >= Math.min(s.g1.end, s.g2.end, s.g3.end)
    check(firstThreeOverlap, '3 GPU jobs ran concurrently under default gpuSlots=3')
    check(fourthWaited, '4th GPU job waited until one of the 3 GPU slots freed')
  }

  // ── VRAM headroom gating & backfill: big ml job fits alone, small gpu job backfills when headroom allows ──
  {
    const { home, env: baseEnv } = fresh(); homes.push(home)
    // 11000 MB free, 2048 MB headroom: ml1 (6144 MB) starts -> 4856 MB left -> ml2 (6144 MB) cannot fit (needs 8192),
    // but small gpu (1536 MB, needs 3584) CAN backfill!
    const env = { ...baseEnv, ENGINE_TURNS: '4', VW_HEAVY_VRAM_FREE_MB: '11000' }
    const file = join(home, 'vram.txt')
    submit(env, ['ml', '--label', 'ml1', ...marker(file, 'ml1', 1500)])
    await sleep(150)
    submit(env, ['ml', '--label', 'ml2', ...marker(file, 'ml2', 300)])
    await sleep(150)
    submit(env, ['gpu', '--label', 'small', ...marker(file, 'small', 300)])
    await logged(home, 3)
    const s = spans(file)
    check(s.ml2.start >= s.ml1.end, 'second ml job waited for VRAM headroom instead of overcommitting')
    check(s.small.start < s.ml1.end, 'small WebGPU job backfilled alongside ml1 while VRAM headroom allowed')
  }

  // ── --exclusive GPU job drains running GPU jobs and blocks jobs behind it ──
  {
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const env = { ...baseEnv, ENGINE_TURNS: '4', VW_HEAVY_VRAM_FREE_MB: '20000' }
    const file = join(home, 'exclusive.txt')
    submit(env, ['gpu', '--label', 'before', ...marker(file, 'before', 900)])
    await sleep(150)
    submit(env, ['gpu', '--exclusive', '--label', 'solo', ...marker(file, 'solo', 900)])
    await sleep(150)
    submit(env, ['gpu', '--label', 'after', ...marker(file, 'after', 200)])
    await logged(home, 3)
    const s = spans(file)
    check(s.solo.start >= s.before.end, '--exclusive GPU job waited for running GPU job to drain')
    check(s.after.start >= s.solo.end, 'GPU job behind --exclusive waited until solo finished')
  }

  // A CPU scan may step aside between records. The benchmark must run in the gap, with the
  // same ticket still waitable, and resume must neither repeat nor omit a record.
  {
    const { home, env } = fresh(); homes.push(home)
    const file = join(home, 'scan.txt'), ready = join(home, 'ready')
    const scan = `
      import * as heavy from ${JSON.stringify(HEAVY)}
      import { appendFileSync, existsSync } from 'node:fs'
      import { setTimeout as sleep } from 'node:timers/promises'
      const progress = heavy.cpuScan('pinned-input')
      const mark = name => appendFileSync(${JSON.stringify(file)}, name+' start '+Date.now()+'\\n')
      if (!progress?.resume) {
        mark('first')
        const end = Date.now() + 10000
        while (!existsSync(${JSON.stringify(ready)}) && Date.now() < end) await sleep(20)
        progress.yieldIfNeeded({ next: 1 })
      } else if (progress.resume.next !== 1) throw Error('bad scan position')
      mark('second')
    `
    const job = submit(env, ['cpu', '--', process.execPath, '--input-type=module', '-e', scan])
    await begun(file, 'first')
    submit(env, ['gpu', '--alone', ...marker(file, 'timed', 400)])
    writeFileSync(ready, 'go')
    const entries = await logged(home, 2), s = spans(file)
    const entry = entries.find(e => e.id === job.id)
    check(s.first.start < s.timed.start && s.timed.end <= s.second.start, 'timed job between CPU scan slices')
    check(entry?.code === 0 && entry.attempts === 2 && entries.length === 2 && readFileSync(file, 'utf8').trim().split('\n').length === 4, 'one completion covers both slices with no repeat')
    check(entry.waitMs >= 400 && entry.waitMs + entry.runMs === entry.ended - entry.submitted, 'time spent yielding is waiting, not running')
    const failed = submit(env, ['cpu', '--', process.execPath, '-e', 'process.exit(76)'])
    check((await logged(home, 3)).find(e => e.id === failed.id)?.code === 76, 'a bare exit code cannot resume a failed command')
  }

  // Changing inputs between slices is an error. A lone exit code, a wrapper or an
  // exclusive run cannot cause a command to be replayed.
  {
    const { home, env } = fresh(); homes.push(home)
    const file = join(home, 'changed.txt')
    const scan = `
      import { cpuScan } from ${JSON.stringify(HEAVY)}
      import { appendFileSync, existsSync } from 'node:fs'
      import { setTimeout as sleep } from 'node:timers/promises'
      const file = ${JSON.stringify(file)}
      const progress = cpuScan(existsSync(file) ? 'new' : 'old')
      appendFileSync(file, 'first start '+Date.now()+'\\n')
      const end = Date.now() + 10000
      while (Date.now() < end) { progress.yieldIfNeeded(1); await sleep(20) }
    `
    const changed = submit(env, ['cpu', '--', process.execPath, '--input-type=module', '-e', scan])
    await begun(file, 'first')
    submit(env, ['gpu', '--alone', ...marker(file, 'timed', 100)])
    const entry = (await logged(home, 2)).find(e => e.id === changed.id)
    check(entry?.code === 1 && entry.attempts === 2 && readFileSync(changed.log, 'utf8').includes('inputs changed'), 'changed input fails closed on resume')
    const probe = `import { cpuScan } from ${JSON.stringify(HEAVY)}; if (cpuScan('test')) process.exit(1)`
    const args = [process.execPath, '--input-type=module', '-e', probe]
    const wrapped = ['sh', '-c', 'exec "$@"', 'wrapper', ...args]
    check(heavy(env, ['cpu', '--', ...wrapped]).code === 0, 'a child inside a shell wrapper cannot yield its parent')
    check(heavy(env, ['cpu', '--exclusive', '--', ...args]).code === 0, 'exclusive CPU scans do not yield')
    const parent = `const r = require('node:child_process').spawnSync(process.execPath, ${JSON.stringify(args.slice(1))}); process.exit(r.status ?? 2)`
    check(heavy(env, ['cpu', '--', process.execPath, '-e', parent]).code === 0, 'a nested node process cannot replay its parent')
  }

  // Probe the real checkpoint path without sleeping for the one-minute CPU quantum.
  {
    const { home, env } = fresh(); homes.push(home)
    const queue = join(home, '.village', 'heavy', 'tickets')
    mkdirSync(queue, { recursive: true })
    const ticket = (id, more) => writeFileSync(join(queue, id+'.json'), JSON.stringify({
      id, kind: 'cpu', cls: 'cpu', prio: 0, state: 'waiting', submitted: Date.now() - 65000,
      runner: { pid: process.pid }, ...more,
    }))
    ticket('scan', { state: 'running', started: Date.now() - 61000, exec: { pid: process.pid } })
    const probe = `import { cpuScan } from ${JSON.stringify(HEAVY)}; cpuScan('same').yieldIfNeeded(1)`
    const run = (turns = '2') => spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
      env: { ...env, VW_HEAVY_JOB: 'scan', VW_HEAVY_SCAN: 'scan', ENGINE_TURNS: turns },
    }).status
    ticket('other', { ramMb: 99999 })
    check(run() === 0, 'an ordinary CPU waiter with a spare CPU slot cannot churn the scan')
    ticket('other', { cls: 'gpu', alone: true, exclusive: true })
    check(run('0') === 0, 'no checkpoint for a whole-machine GPU job with no available turn')
    ticket('other', {})
    ticket('full', { state: 'running' })
    check(run() === 76, 'a full CPU queue rotates at the next checkpoint after a minute')
  }

  // Pin an imported file, including edits made without changing the checkout HEAD.
  {
    const { home, env } = fresh(); homes.push(home)
    const root = join(home, 'checkout'), script = join(root, 'engine', 'heavy.ts')
    mkdirSync(dirname(script), { recursive: true })
    cpSync(HEAVY, script)
    const source = join(root, 'input.ts'), ready = join(home, 'ready')
    const git = (...args) => {
      const r = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' })
      if (r.status !== 0) throw Error(r.stderr)
    }
    git('init', '-q')
    writeFileSync(source, 'export const value = 1')
    git('add', 'input.ts', 'engine/heavy.ts')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
    const scan = `
      import { cpuScan } from ${JSON.stringify(script)}
      import { value } from ${JSON.stringify(source)}
      import { writeFileSync } from 'node:fs'
      import { setTimeout as sleep } from 'node:timers/promises'
      const progress = cpuScan('same')
      if (!progress.resume) {
        writeFileSync(${JSON.stringify(ready)}, 'ready start ' + Date.now())
        const end = Date.now() + 10000
        while (Date.now() < end) { progress.yieldIfNeeded(value); await sleep(20) }
      }
    `
    const job = submit(env, ['cpu', '--', process.execPath, '--input-type=module', '-e', scan], script)
    await begun(ready, 'ready')
    submit(env, ['cpu', '--alone', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(source)}, 'export const value = 2')`], script)
    const entry = (await logged(home, 2)).find(e => e.id === job.id)
    check(entry?.attempts === 2 && entry.code === 1 && readFileSync(job.log, 'utf8').includes('inputs changed'), 'a changed import with the same HEAD invalidates the checkpoint')
  }

  // ── A timed job and one before it in line that has not begun: the one before goes first, or both would start at once ──
  {
    const job = (id, cls, state, more) => ({ id, cls, state, submitted: 0, ...more }), cfg = { overlap: true, gpuSlots: 3, cpuSlots: 2 }
    const line = [job('a', 'cpu', 'waiting'), job('timed', 'gpu', 'waiting', { alone: true, exclusive: true }), job('b', 'cpu', 'waiting')]
    const may = (gpuFree = true, live = line) => live.filter((t) => mayStart(t, live, cfg, gpuFree)).map((t) => t.id).join()
    check(may() === 'a', `first the job before it alone (${may()})`)
    check(may(true, line.slice(1)) === 'timed', 'then the timed job alone')
    check(may(false, line.slice(1)) === 'b', 'and while no GPU turn is to be had, it holds no CPU job back')
  }

  // ── Main memory: jobs of both classes share it, so what does not fit waits, whatever the card has free ──
  {
    const at = 1_000_000, job = (id, cls, state, ramMb, more) => ({ id, cls, kind: cls, state, ramMb, vramMb: 1536, submitted: at - 1000, ...more })
    const cfg = { overlap: true, gpuSlots: 3, cpuSlots: 2, ramHeadroomMb: 2000 }
    const may = (live, freeMb) => live.filter((t) => mayStart(t, live, cfg, true, { freeMb: 20_000 }, at, { freeMb })).map((t) => t.id).join()
    const rig = job('rig', 'gpu', 'running', 12_000), three = ['a', 'b', 'c'].map((id) => job(id, 'gpu', 'waiting', 5000))
    check(may(three, 13_000) === 'a,b', `of three pages at once, two start in 13 GB (${may(three, 13_000)})`)
    check(may(three, 1000) === 'a', 'the first job starts whatever is free, or nothing ever would')
    check(may([rig, three[0]], 18_000) === '', 'a job that has only begun keeps the memory it is still to take')
    check(may([rig, three[0]], 19_000) === 'a', 'and another starts beside it where there is room for both')
    check(may([{ ...rig, started: at - 61_000 }, three[0]], 8000) === 'a', 'one that nobody measures holds no memory back after a minute: it has what it wanted')
    check(may([rig, job('py', 'cpu', 'waiting', 15_000)], 20_000) === '', 'a CPU job counts against the same memory')
    const big = (submitted) => [job('one', 'gpu', 'running', 0), job('big', 'cpu', 'waiting', 15_000, { submitted }), job('small', 'gpu', 'waiting', 3000)]
    check(may(big(at - 1000), 10_000) === 'small', 'a small job goes past one that waits for memory')
    check(may(big(at - 121_000), 10_000) === '', 'but not for ever: after two minutes memory is left to drain')
    const full = [...three.map((t) => ({ ...t, state: 'running', ramMb: 0 })), job('d', 'gpu', 'waiting', 9000), job('py', 'cpu', 'waiting', 3000)]
    check(may(full, 6000) === 'py', 'a job that waits for a slot holds no memory')
  }

  // ── Why a job waits (#3004): ten jobs stood 19 minutes beside 15.8 GB free and nothing said what for ──
  {
    const at = 1_000_000_000, cfg = { overlap: true, gpuSlots: 3, cpuSlots: 2, vramHeadroomMb: 2048, ramHeadroomMb: 2048 }
    const job = (id, cls, state, more) => ({ id, cls, kind: cls, label: id, state, ramMb: 0, vramMb: 0, submitted: at - 1000, ...more })
    const why = (id, live, ctx = {}, c = cfg) => explainWait(live.find((t) => t.id === id), live, c, { now: at, ...ctx })
    const says = (got, want, what) => check(got === want, `${what} (${got})`)

    const rigs = [job('rig1', 'gpu', 'running', { ramMb: 9400 }), job('rig2', 'gpu', 'running', { ramMb: 8500 })]
    const held = ramBudget(rigs, cfg, { freeMb: 15_797 }, at)
    check(JSON.stringify(held) === JSON.stringify({ freeMb: 15_797, headroomMb: 2048, reservedToComeMb: 17_900, availableForNewMb: -4151 }), `the memory running jobs are still to take is counted (${JSON.stringify(held)})`)
    check(ramBudget(rigs, cfg, null, at) === null, 'no budget without a reading of main memory')
    check(ramBudget([{ ...rigs[0], started: at - 61_000 }], cfg, { freeMb: 9000 }, at).reservedToComeMb === 0, 'one that nobody measures reserves nothing after a minute, as the queue has it')
    const ram = { freeMb: 15_797 }, next = job('next', 'gpu', 'waiting', { ramMb: 5120 })
    says(why('next', [...rigs, next], { ram }), 'main memory (-4151 MB budget after 17900 MB reserved, needs 5120 MB)', 'free memory that running jobs have reserved is said to be reserved')
    says(why('b', [job('a', 'gpu', 'waiting', { ramMb: 9000 }), job('b', 'gpu', 'waiting', { ramMb: 5000 })], { ram: { freeMb: 13_048 } }), 'main memory (2000 MB budget after 0 MB reserved and 9000 MB for gpu a ahead, needs 5000 MB)', 'and so is what a job ahead is about to take')
    const starved = [job('one', 'gpu', 'running'), job('big', 'cpu', 'waiting', { ramMb: 15_000, submitted: at - 121_000 }), job('small', 'gpu', 'waiting', { ramMb: 3000 })]
    says(why('small', starved, { ram: { freeMb: 10_000 } }), 'main memory (queued behind starved waiter big)', 'one held back for a starved job is told so, though it would fit')
    says(why('big', starved, { ram: { freeMb: 10_000 } }), 'main memory (7952 MB budget after 0 MB reserved, needs 15000 MB)', 'and the starved one what it lacks')

    const timed = (state) => job('timed', 'cpu', state, { alone: true, exclusive: true })
    says(why('timed', [job('a', 'gpu', 'running'), timed('waiting')]), 'running jobs to finish ([alone]): gpu a', 'an [alone] job waits for what runs')
    says(why('b', [timed('running'), job('b', 'gpu', 'waiting')]), 'running [alone] job (cpu timed)', 'a job beside a running [alone] one')
    says(why('b', [job('a', 'gpu', 'running'), timed('waiting'), job('b', 'gpu', 'waiting')]), 'an [alone] job ahead (cpu timed)', 'a job behind a waiting [alone] one')
    says(why('timed', [job('a', 'gpu', 'waiting'), timed('waiting')]), 'jobs ahead to finish ([alone]): gpu a', 'an [alone] job behind another')

    const solo = (state) => job('solo', 'gpu', state, { exclusive: true })
    says(why('b', [solo('running'), job('b', 'gpu', 'waiting')]), 'an [exclusive] job (gpu solo, running)', 'a job beside a running [exclusive] one')
    says(why('b', [job('a', 'gpu', 'running'), solo('waiting'), job('b', 'gpu', 'waiting')]), 'an [exclusive] job (gpu solo, ahead)', 'a job behind a waiting [exclusive] one')
    says(why('solo', [job('a', 'gpu', 'running'), solo('waiting')]), 'running gpu jobs to finish ([exclusive]): gpu a', 'an [exclusive] job waits for its class')

    says(why('d', [...['a', 'b', 'c'].map((id) => job(id, 'gpu', 'running')), job('d', 'gpu', 'waiting')]), 'gpu slot (3/3 busy: gpu a, gpu b, gpu c)', 'every GPU slot taken')
    says(why('c', [...['a', 'b'].map((id) => job(id, 'cpu', 'running')), job('c', 'cpu', 'waiting')]), 'cpu slot (2/2 busy: cpu a, cpu b)', 'every CPU slot taken')
    says(why('c', [job('a', 'cpu', 'running'), job('b', 'cpu', 'waiting'), job('c', 'cpu', 'waiting')]), 'ahead in cpu queue (cpu b)', 'the last free slot is that of the job ahead')

    const vram = { freeMb: 11_000, totalMb: 24_000, usedMb: 13_000 }, ml = (id, state, more) => job(id, 'gpu', state, { vramMb: 6144, ...more })
    says(why('ml2', [ml('ml1', 'running'), ml('ml2', 'waiting')], { vram }), 'GPU VRAM (4856 MB free after reserve, needs 8192 MB)', 'too little memory on the card')
    says(why('c', [ml('ml1', 'running'), ml('ml2', 'waiting', { submitted: at - 121_000 }), job('c', 'gpu', 'waiting')], { vram }), 'GPU VRAM (queued behind starved waiter ml2)', 'one held back for a job starved of it')
    says(why('a', [job('a', 'gpu', 'waiting')], { gpuFree: false, gpuTurns: [{ pid: 7, what: 'a daemon' }] }), 'a free GPU turn (held by pid 7 a daemon)', 'no GPU turn to be had')

    const pair = [job('a', 'cpu', 'running'), job('b', 'cpu', 'waiting')]
    says(why('b', pair, { legacyWaits: true }), 'a lane on flock', 'a lane on flock goes first')
    says(why('b', pair), null, 'nothing, when the job is ready to start')
    says(why('a', pair), null, 'nor for a job that runs')
    check(explainWait(job('gone', 'gpu', 'waiting', { ramMb: 5000 }), pair, cfg, { now: at, vram: { freeMb: 0 }, ram: { freeMb: 0 } }) === null, 'nor for one that is not in the line')
    says(why('b', pair, {}, { ...cfg, overlap: false }), 'the running job (cpu a; one at a time)', 'and with overlap off, whatever runs')

    // The short form of the settings (overlap or not) counts main memory as the whole form does.
    const short = [job('a', 'cpu', 'running', { ramMb: 1000 }), job('g', 'gpu', 'waiting', { ramMb: 5000 })]
    const least = [8047, 8048].map((freeMb) => [mayStart(short[1], short, true, true, null, at, { freeMb }), ramBudget(short, true, { freeMb }, at).availableForNewMb])
    check(JSON.stringify(least) === '[[false,4999],[true,5000]]', `a job starts by the budget that is shown, settings in short form too (${JSON.stringify(least)})`)

    // Whatever the line, a reason is given exactly when the job may not start, and by a rule's name.
    let seed = 3004, wrong = 0, vague = 0, waits = 0, ready = 0
    const pick = (list) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return list[Math.floor(seed / 2 ** 31 * list.length)] }
    for (let i = 0; i < 20_000; i++) {
      const live = Array.from({ length: pick([1, 2, 3, 4, 5, 6]) }, (_, n) => {
        const alone = pick([false, false, false, false, false, false, true])
        return job(`j${n}`, pick(['cpu', 'gpu']), pick(['running', 'waiting', 'waiting']), { alone, exclusive: alone || pick([false, false, false, true]), ramMb: pick([0, 3000, 9000]), vramMb: pick([0, 1536, 6144]), submitted: at - pick([1000, 121_000]), started: pick([undefined, at - 1000, at - 61_000]) })
      })
      const c = { ...cfg, overlap: pick([true, true, true, false]), gpuSlots: pick([1, 3]), cpuSlots: pick([1, 2]) }
      const ctx = { gpuFree: pick([true, true, false]), vram: pick([null, { freeMb: 4000 }, { freeMb: 11_000 }]), ram: pick([null, { freeMb: 6000 }, { freeMb: 16_000 }]), legacyWaits: pick([false, false, false, true]), now: at }
      for (const t of live.filter((o) => o.state === 'waiting')) {
        const may = mayStart(t, live, c, ctx.gpuFree, ctx.vram, at, ctx.ram) && !ctx.legacyWaits, said = explainWait(t, live, c, ctx)
        if (may) ready++; else waits++
        if ((said === null) !== may) wrong++
        if (said !== null && (/its place in line|\(\)|\(;|: $|NaN|undefined|Infinity/.test(said))) vague++
      }
    }
    check(wrong === 0 && vague === 0 && waits > 1000 && ready > 1000, `a reason exactly when a job may not start, in 20,000 lines (${waits} waited, ${ready} ready; ${wrong} wrong, ${vague} without a rule)`)
  }

  // ── status and wait say it: a line written by hand, so that nothing runs ──
  {
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const env = { ...baseEnv, VW_HEAVY_RAM_FREE_MB: '15797' }, now = Date.now()
    const put = (id, more) => {
      mkdirSync(join(home, '.village', 'heavy', 'tickets'), { recursive: true })
      writeFileSync(join(home, '.village', 'heavy', 'tickets', `${id}.json`), JSON.stringify({ id, kind: 'gpu', cls: 'gpu', label: id, prio: 0, vramMb: 0, exclusive: false, alone: false, worktree: home, cwd: home, argv: ['true'], submitted: now - 60_000, state: 'waiting', runner: { pid: process.pid, start: null }, ...more }))
    }
    const measured = (id, nowMb) => { mkdirSync(join(home, '.cache', 'vw-heavy', id), { recursive: true }); writeFileSync(join(home, '.cache', 'vw-heavy', id, 'ram.json'), JSON.stringify({ nowMb })) }
    const running = { state: 'running', started: now - 50_000, turnAt: now - 50_000 }
    put('rig1', { ...running, ramMb: 9400, submitted: now - 90_000 }); measured('rig1', 1900)
    put('rig2', { ...running, ramMb: 8500, submitted: now - 80_000 })
    put('page', { ramMb: 5120 })
    // 15797 - 2048 - (9400 - 1900) - 8500
    const reason = 'main memory (-2251 MB budget after 16000 MB reserved, needs 5120 MB)'
    const st = heavy(env, ['status']), row = (id) => st.out.split('\n').find((l) => l.includes(`  gpu ${id}  `)) ?? ''
    check(st.out.includes('RAM: 15797 MB free (headroom 2048 MB, reserved 16000 MB -> -2251 MB budget)'), `status says what is reserved (${st.out.split('\n')[0]})`)
    check(row('rig1').endsWith('ram 1900/9400 MB') && row('rig2').endsWith('ram ?/8500 MB'), `and what each running job holds of its need (${row('rig1').trim()})`)
    check(row('page').endsWith(`— ${reason}`), `and why each waiting job waits (${row('page').trim()})`)
    const js = JSON.parse(heavy(env, ['status', '--json']).out), rig1 = js.running.find((t) => t.id === 'rig1'), rig2 = js.running.find((t) => t.id === 'rig2')
    check(js.ramBudget?.reservedToComeMb === 16_000 && js.ramBudget.availableForNewMb === -2251 && js.ram.freeMb === 15_797, `status --json has the budget (${JSON.stringify(js.ramBudget)})`)
    check(rig1?.nowRamMb === 1900 && rig1.ramToComeMb === 7500 && rig2?.nowRamMb === null && rig2.ramToComeMb === 8500 && js.waiting[0]?.waitReason === reason && js.waiting[0].ramMb === 5120, 'and each job\'s memory and reason beside its ticket')
    const w = heavy(env, ['wait', 'page', '--max', '1'])
    check(w.code === 124 && w.out.includes(`heavy: page waiting, 2 ahead (${reason})`), `wait says why as it waits (${w.out.split('\n')[0]})`)
    check(w.out.includes(`heavy: page still waiting (${reason}); wait again: node engine/heavy.ts wait page`), 'and as it hands back')
    const r = heavy(env, ['wait', 'rig1', '--max', '1'])
    check(r.code === 124 && r.out.includes('heavy: rig1 still running; wait again'), 'of a running job there is no reason to give')
    const roomy = heavy({ ...env, VW_HEAVY_RAM_FREE_MB: '64000' }, ['status']).out.split('\n').find((l) => l.includes('  gpu page  ')) ?? ''
    check(roomy.endsWith('— ready'), `with room for it, the job is ready (${roomy.trim()})`)
    const small = fresh(); homes.push(small.home)
    check(/RAM: 64000 MB free \(headroom 2048 MB\)/.test(heavy(small.env, ['status']).out), 'and with nothing reserved the head of status is as short as it was')
  }

  // ── A GPU turn whose holder is gone is not held (#3004): status gave a dead pid as a holder for 15 minutes, and a protected playtest missed its window ──
  {
    const is = (got, want, what) => check(isDeepStrictEqual(got, want), `${what} (${JSON.stringify(got)})`)
    const now = Date.now(), gone = spawnSync('true').pid, mine = process.pid, LIVE = 'node the-holder.mjs', STRANGER = 'somebody-elses --secret'
    const lease = (pid, more) => ({ pid, token: 't', since: now - 5000, renewed: now - 1000, leaseMs: 120_000, maxMs: 3_600_000, what: 'node leased.mjs', ...more })
    const entry = (turn, pid, more) => ({ turn, pid, pidMtimeMs: now - 5000, dirMtimeMs: now - 5000, lease: lease(pid), ...more })
    const short = ({ active, stale }) => [active.map((t) => t.turn).join(), stale.map((t) => `${t.turn} ${t.reason}`).join()]

    // The rules, with processes made up: 7 is alive since before its turn, 8 began long after, 9 cannot be asked, 6 is gone.
    const asked = []
    const probe = { isAlive: (pid) => pid !== 6, startedAt: (pid) => ({ 7: now - 9_000_000, 8: now - 2000 })[pid] ?? null, command: (pid) => { asked.push(pid); return pid === 8 ? STRANGER : LIVE } }
    const sort = (entries) => classifyGpuTurns(entries, now, probe)
    const old = (age, more) => entry('0', 7, { lease: null, pidMtimeMs: now - age, ...more })
    is(sort([entry('0', 7)]), { active: [{ turn: '0', pid: 7, since: now - 5000, what: LIVE }], stale: [] }, 'a live holder that renews its lease holds its turn')
    is(sort([entry('0', 6)]).stale, [{ turn: '0', pid: 6, since: now - 5000, what: 'node leased.mjs', renewed: now - 1000, leaseMs: 120_000, maxMs: 3_600_000, reason: 'dead' }], 'a dead one does not, and its lease names it')
    asked.length = 0
    const reused = sort([entry('0', 8)])
    check(short(reused)[1] === '0 pid-reused' && reused.stale[0].what === 'node leased.mjs' && !asked.length, 'nor one whose number another process has since, whose command is not asked for')
    is(short(sort([entry('0', 8, { lease: lease(8, { since: now - 3000 }) })])), ['0', ''], 'a start within a second of the turn is the holder itself')
    is(short(sort([entry('0', 9)])), ['0', ''], 'a live process whose start cannot be read is never taken for another')
    asked.length = 0
    check(sort([entry('0', 9)]).active[0].what === 'node leased.mjs' && sort([old(5000, { pid: 9 })]).active[0].what === '?' && !asked.length, 'nor is it named by a command that may be a stranger\'s')
    is(short(sort([entry('0', 7, { lease: lease(7, { renewed: now - 120_001 }) }), entry('1', 7, { lease: lease(7, { renewed: now - 120_000 }) })])), ['1', '0 expired'], 'a lease ends when it was not renewed for longer than it says')
    is(short(sort([entry('0', 7, { lease: lease(7, { since: now - 130_000, renewed: undefined }) })])), ['', '0 expired'], 'one never renewed counts from its start')
    const long = sort([entry('0', 7, { lease: lease(7, { since: now - 60_001, maxMs: 60_000 }) }), entry('1', 7, { lease: lease(7, { since: now - 60_000, maxMs: 60_000 }) })])
    check(isDeepStrictEqual(short(long), ['1', '0 max-hold']) && long.stale[0].what === 'node leased.mjs', 'a turn ends past its longest hold however fresh its heartbeat, and its lease names it')
    is(short(sort([entry('0', 7, { lease: lease(7, { leaseMs: 0, maxMs: 'x', since: now - 3_500_000, renewed: now - 119_000 }) }), entry('1', 7, { lease: lease(7, { leaseMs: -1, renewed: now - 121_000 }) }), entry('2', 7, { lease: lease(7, { maxMs: 0, since: now - 3_600_001 }) })])), ['0', '1 expired,2 max-hold'], 'lengths that make no sense are the usual 120 s and an hour')
    for (const pid of [null, NaN, 0, -3, 1.5]) {
      const nobody = (age) => sort([entry('0', pid, { dirMtimeMs: now - age, pidMtimeMs: null, lease: null })])
      is([nobody(10_000), nobody(10_001)], [{ active: [{ turn: '0', pid: null, since: now - 10_000, what: '?' }], stale: [] }, { active: [], stale: [{ turn: '0', pid: null, since: now - 10_001, what: '?', renewed: null, leaseMs: null, maxMs: null, reason: 'abandoned' }] }], `a turn nobody claims (pid ${pid}) is held for 10 s and then abandoned`)
    }
    is([old(3_600_000), old(3_600_001), old(5000, { pidMtimeMs: null })].map((e) => short(sort([e]))), [['0', ''], ['', '0 max-hold'], ['0', '']], 'a turn with a pid file alone is held for an hour at the most')
    is(sort([old(3_600_001)]).stale[0], { turn: '0', pid: 7, since: now - 3_600_001, what: '?', renewed: null, leaseMs: null, maxMs: 3_600_000, reason: 'max-hold' }, 'and has no lease to tell of')
    const others = (more) => entry('0', 7, { lease: lease(6, more) })
    is([others({ since: now - 3_600_001 }), others({ since: now - 9_000_001 - 1000 }), others({ renewed: now - 9e6, leaseMs: 1, maxMs: 1 }), { ...others({}), pidMtimeMs: now - 9e6 }].map((e) => short(sort([e]))), [['', '0 max-hold'], ['', '0 pid-reused'], ['0', ''], ['0', '']], "another process's lease says when the turn began, and nothing of its heartbeat or length")
    check(sort([others({ since: now - 9_000_001 - 1000 })]).stale[0].what === '?', 'nor does it name its holder')
    const unsigned = (more) => entry('0', 7, { lease: lease(undefined, more) })
    is([unsigned({ since: now, renewed: now - 130_000 }), unsigned({ since: now - 3_600_000, maxMs: 1 }), unsigned({ since: now - 3_600_001, maxMs: 1e9 })].map((e) => short(sort([e]))), [['0', ''], ['0', ''], ['', '0 max-hold']], 'a lease without a pid has no heartbeat to miss: its turn is held for an hour at the most')
    const bad = { toString: 0 }, junk = { since: bad, renewed: bad, leaseMs: bad, maxMs: bad, what: bad }
    is([6, 7].map((pid) => short(sort([entry('0', pid, { lease: lease(pid, junk) })]))), [['', '0 dead'], ['0', '']], 'a lease of things that are no numbers is as one that says nothing')
    is(short(sort(['10', '2', '0', '11', '1'].map((n) => entry(n, Number(n) > 9 ? 6 : 7)))), ['0,1,2', '10 dead,11 dead'], 'turns come in the order of their numbers')

    // And the real thing, over turns written by hand. Nothing in them may change.
    const world = (turns, more = {}) => {
      const { home, env: base } = fresh(); homes.push(home)
      const dir = join(home, '.village', 'engine', 'turns'), env = { ...base, ENGINE_TURNS: '4', ...more }
      delete env.ENGINE_TURN_LEASE; if (!more.ENGINE_TURN_MAX) delete env.ENGINE_TURN_MAX
      for (const [n, { pid, lease: l, pidAge = 0, age = 0 }] of Object.entries(turns)) {
        const place = join(dir, n)
        mkdirSync(place, { recursive: true })
        if (l) writeFileSync(join(place, 'lease'), JSON.stringify(l))
        if (pid) { writeFileSync(join(place, 'pid'), String(pid)); utimesSync(join(place, 'pid'), new Date(now - pidAge), new Date(now - pidAge)) }
        utimesSync(place, new Date(now - age), new Date(now - age))
      }
      const disk = () => readdirSync(dir, { recursive: true }).sort().map((f) => { const s = statSync(join(dir, f)); return [f, s.mtimeMs, s.ino, s.isFile() ? readFileSync(join(dir, f), 'utf8') : ''] })
      const before = disk()
      const r = heavy(env, ['status', '--json']), text = heavy(env, ['status']).stdout
      const free = spawnSync(process.execPath, ['--input-type=module', '-e', `import { gpuTurnFree } from ${JSON.stringify(HEAVY)}; console.log(gpuTurnFree())`], { env, encoding: 'utf8' }).stdout.trim()
      check(isDeepStrictEqual(disk(), before), 'status leaves the turns on disk as they were')
      const json = JSON.parse(r.stdout)
      return { home, env, json, text, free, short: short({ active: json.turns, stale: json.staleTurns }) }
    }
    // A process of our own that began before these turns did, and is not this one.
    const held = { pid: mine, lease: lease(mine, { since: now, renewed: now }) }, dead = { pid: gone, lease: lease(gone, { since: now - 900_000, renewed: now - 890_000, what: 'node scratch.mjs' }), pidAge: 900_000, age: 900_000 }

    const qa = world({ 3: dead })
    check(qa.json.turns.length === 0 && qa.short[1] === '3 dead' && qa.json.staleTurns[0].pid === gone, `a dead holder is in staleTurns alone (${JSON.stringify(qa.json.staleTurns)})`)
    check(/\nGPU turns \(0\/4\): none held\nstale GPU turns \(reclaimable, 1\):\n {2}turn 3: pid \d+ \(dead, since 15\.\d min ago\): node scratch\.mjs\nlast /.test(qa.text), `and status says so (${qa.text.slice(qa.text.indexOf('\nGPU turns') + 1, qa.text.indexOf('\nlast '))})`)
    check(qa.free === 'true', 'its turn is free')

    const one = world({ 0: held }, { ENGINE_TURNS: '1' })
    check(isDeepStrictEqual(one.short, ['0', '']) && isDeepStrictEqual(one.json.staleTurns, []) && isDeepStrictEqual(Object.keys(one.json.turns[0]), ['turn', 'pid', 'since', 'what']) && one.free === 'false', `a live holder's turn is held, and recorded as it was (${JSON.stringify(one.json.turns)})`)
    check(one.text.includes('\nGPU turns (1/1): \n') && !one.text.includes('stale GPU turns'), 'without a stale turn status says nothing of them')
    for (const [what, turn, reason, more] of [
      ['a stopped heartbeat', { pid: mine, lease: lease(mine, { since: now, renewed: now - 130_000 }) }, 'expired'],
      ['too long a hold', { pid: mine, lease: lease(mine, { since: now - 2, renewed: now, maxMs: 1 }) }, 'max-hold'],
      ['the start of a turn from before its holder was, in a lease of another', { pid: mine, lease: lease(gone, { since: now - 9_000_000 }) }, 'pid-reused'],
      ['a dead holder with a lease of things that are no numbers', { pid: gone, lease: { pid: gone, leaseMs: { toString: 0 }, maxMs: { toString: 0 } } }, 'dead'],
      ['a number used again', { pid: mine, lease: lease(mine, { since: now - 9_000_000, renewed: now, maxMs: 1e9 }) }, 'pid-reused'],
      ['a folder nobody claimed', { age: 11_000 }, 'abandoned'],
      ['a pid file alone, past ENGINE_TURN_MAX', { pid: mine }, 'max-hold', { ENGINE_TURN_MAX: '0.001' }],
    ]) {
      const w = world({ 0: turn }, { ENGINE_TURNS: '1', ...more })
      check(isDeepStrictEqual(w.short, ['', `0 ${reason}`]) && w.free === 'true' && w.text.includes(` (${reason}, since `), `${what} frees the turn (${JSON.stringify(w.json.staleTurns)})`)
      check(!w.json.staleTurns[0].what.includes('heavy-queue') && !w.text.slice(w.text.indexOf('stale GPU turns')).split('\nlast ')[0].includes('heavy-queue'), 'and the process that has the number now is not named for it')
    }
    const plain = world({ 0: { pid: mine } }, { ENGINE_TURNS: '1' })
    check(isDeepStrictEqual(plain.short, ['0', '']) && plain.free === 'false', 'a pid file alone holds the turn before that')
    // (Its own clock: the cases before this one may have taken longer than the 10 s.)
    const claiming = world({ 0: { age: now - Date.now() - 60_000 } }, { ENGINE_TURNS: '1' })
    check(claiming.json.turns[0]?.pid === null && claiming.free === 'false' && claiming.text.includes('  turn 0: pid ? since '), 'one being claimed is held, by nobody known yet')

    const mixed = world({ 0: held, 1: held, 2: dead, 3: held })
    check(isDeepStrictEqual(mixed.short, ['0,1,3', '2 dead']) && mixed.free === 'true' && mixed.text.includes('\nGPU turns (3/4): \n'), `three live and one dead are 3 of 4 (${JSON.stringify(mixed.short)})`)

    // A start that is no count of ticks is no start, and the command under that number is then not read.
    {
      const { home, env } = fresh(); homes.push(home)
      const probe = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'
        const read = fs.readFileSync, stat = '/proc/${mine}/stat', now = Date.now(), got = []
        let ticks, commands = 0
        fs.readFileSync = (p, ...more) => {
          if (p === '/proc/${mine}/cmdline') commands++
          const text = read(p, ...more)
          if (p !== stat || ticks === null) return text
          const at = text.lastIndexOf(') ') + 2, fields = text.slice(at).split(' ')
          fields[19] = ticks
          return text.slice(0, at) + fields.join(' ')
        }
        syncBuiltinESMExports()
        const { classifyGpuTurns } = await import(${JSON.stringify(HEAVY)})
        for (ticks of [null, '-1', '', '1.5', 'x']) {
          commands = 0
          const { active } = classifyGpuTurns([{ turn: '0', pid: ${mine}, pidMtimeMs: now, dirMtimeMs: now, lease: { pid: ${mine}, since: now, renewed: now, leaseMs: 120000, maxMs: 3600000, what: 'node leased.mjs' } }], now)
          got.push([active.length, commands, active[0]?.what === 'node leased.mjs'])
        }
        console.log(JSON.stringify(got))`
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { env, encoding: 'utf8' })
      const got = r.status === 0 ? JSON.parse(r.stdout) : r.stderr
      is(got, [[1, 1, false], [1, 0, true], [1, 0, true], [1, 0, true], [1, 0, true]], 'a holder whose start reads as -1, nothing, 1.5 or x holds its turn, and its lease names it')
    }

    // kit.mjs is the one that takes a turn back: each case is put to both, in one process, and they must agree.
    const sleeper = spawn('sleep', ['600'], { stdio: 'ignore' })
    try {
      const both = (more, cases) => new Promise((done) => {
        const { home, env } = fresh(); homes.push(home)
        const script = `
          import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
          import { spawnSync } from 'node:child_process'
          import { gpuTurnFree, readGpuTurns } from ${JSON.stringify(HEAVY)}
          const { turn } = await import(${JSON.stringify(new URL('./kit.mjs', import.meta.url).href)})
          const live = ${sleeper.pid}, place = process.env.HOME + '/.village/engine/turns/0', got = {}
          const S = Date.parse(spawnSync('ps', ['-o', 'lstart=', '-p', String(live)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).stdout.trim())
          // A turn of 1.5 s ago is the holder's own only if it was there by then, whatever part of a second it began in.
          await new Promise((r) => setTimeout(r, Math.max(0, S + 3000 - Date.now())))
          for (const [name, text, pidAge] of ${JSON.stringify(cases)}) {
            const now = Date.now(), put = (s) => s.replace(/LIVE|S([+-]\\d+)|NOW([+-]\\d+)/g, (m, s, n) => m === 'LIVE' ? live : s ? S + Number(s) : now + Number(n))
            rmSync(place, { recursive: true, force: true }); mkdirSync(place, { recursive: true })
            if (text) writeFileSync(place + '/lease', put(text))
            writeFileSync(place + '/pid', String(live)); utimesSync(place + '/pid', new Date(now - pidAge), new Date(now - pidAge))
            const reason = readGpuTurns().stale[0]?.reason ?? 'held', free = gpuTurnFree()
            // (It clears a place away in one look and takes it in the next, for which this does not wait.)
            let kit = false
            try { (await turn({ mine: false, waitMs: 1 }))(); kit = true } catch (e) { if (!/turn/.test(e.message)) throw e; kit = !existsSync(place) }
            got[name] = [reason, free, kit]
          }
          console.log('\\n' + JSON.stringify(got))`
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...env, ENGINE_TURNS: '1', ENGINE_TURN_KILL_BROWSER: '0', ENGINE_TURN_LEASE: undefined, ENGINE_TURN_MAX: undefined, ...more }, stdio: ['ignore', 'pipe', 'inherit'] })
        let out = ''
        child.stdout.on('data', (d) => { out += d })
        child.on('close', () => { let got = null; try { got = JSON.parse(out.trim().split('\n').at(-1)) } catch { /* said below */ } done({ got, out }) })
      })
      const json = (more) => `{"pid":LIVE,"since":NOW-1500,"renewed":NOW-1500,"leaseMs":120000,"maxMs":3600000${more ? `,${more}` : ''}}`
      const usual = [
        ['fresh', json(), 0, 'held'], ['stopped', json('"renewed":NOW-130000'), 0, 'expired'], ['too long', json('"maxMs":1000'), 0, 'max-hold'],
        ['pid file alone', '', 1500, 'held'], ['not JSON', '{', 1500, 'held'], ['no object', '5', 1500, 'held'],
        ["another's, old", '{"pid":1,"since":NOW-9000000}', 0, 'pid-reused'], ["another's, new", '{"pid":1,"since":NOW-1500,"renewed":NOW-130000,"leaseMs":1}', 9_000_000, 'held'],
        ['unsigned', '{"since":NOW-1500,"renewed":NOW-130000,"leaseMs":120000}', 0, 'held'],
        ['starts 1000 ms after', json('"since":S-1000'), 0, 'held'], ['starts 1001 ms after', json('"since":S-1001'), 0, 'pid-reused'],
        ['endless lease', json('"renewed":NOW-130000,"leaseMs":1e999'), 0, 'held'], ['endless hold', json('"maxMs":1e999'), 0, 'held'],
        ['start 1e999', json('"since":1e999'), 1500, 'held'], ['heartbeat 1e999', json('"renewed":1e999'), 0, 'held'], ['lengths null', json('"renewed":NOW-130000,"leaseMs":null,"maxMs":null'), 0, 'expired'],
      ]
      const limits = (lease, longLease, max) => [['lease 0, 1.5 s', json('"leaseMs":0'), 0, lease], ['lease -5, 130 s', json('"leaseMs":-5,"renewed":NOW-130000'), 0, longLease], ['hold 0', json('"maxMs":0'), 0, max], ['pid file alone', '', 1500, max]]
      const runs = [[{}, usual], [{}, limits('held', 'expired', 'held')],
        ...['0', '-1', ''].flatMap((v) => [[{ ENGINE_TURN_LEASE: v }, limits('expired', 'expired', 'held')], [{ ENGINE_TURN_MAX: v }, limits('held', 'expired', 'max-hold')]]),
        ...['NaN', 'Infinity'].flatMap((v) => [[{ ENGINE_TURN_LEASE: v }, limits('held', 'held', 'held')], [{ ENGINE_TURN_MAX: v }, limits('held', 'expired', 'held')]])]
      const answers = []
      for (let i = 0; i < runs.length; i += 4) answers.push(...await Promise.all(runs.slice(i, i + 4).map(([more, cases]) => both(more, cases))))
      runs.forEach(([more, cases], i) => {
        const { got, out } = answers[i], wrong = cases.filter(([name, , , want]) => !isDeepStrictEqual(got?.[name], [want, want !== 'held', want !== 'held'])).map(([name, , , want]) => `${name}: ${want}, got ${got?.[name]}`)
        check(!wrong.length, `heavy.ts and kit.mjs agree on ${cases.length} turns with ${JSON.stringify(more)}${wrong.length ? ` (${wrong.join('; ')}) ${got ? '' : out}` : ''}`)
      })
    } finally { sleeper.kill() }

    // A job that waits for a turn is told of those that hold one.
    const full = world({ 0: held, 1: dead }, { ENGINE_TURNS: '1' })
    mkdirSync(join(full.home, '.village', 'heavy', 'tickets'), { recursive: true })
    writeFileSync(join(full.home, '.village', 'heavy', 'tickets', 'shot.json'), JSON.stringify({ id: 'shot', kind: 'gpu', cls: 'gpu', label: 'shot', prio: 0, vramMb: 0, exclusive: false, alone: false, worktree: full.home, cwd: full.home, argv: ['true'], submitted: now, state: 'waiting', runner: { pid: mine, start: null } }))
    const why = JSON.parse(heavy(full.env, ['status', '--json']).stdout).waiting[0]?.waitReason ?? '', waited = heavy(full.env, ['wait', 'shot', '--max', '1']).out
    check([why, waited].every((s) => s.includes(`a free GPU turn (held by pid ${mine} `) && !s.includes(`pid ${gone} `) && !s.includes('scratch.mjs')), `status and wait blame the live holder alone (${why})`)

    // One look at the turns for all that status says: here the folder is 10 s old by any second look.
    const brief = world({ 0: { age: now - Date.now() - 60_000 } }, { ENGINE_TURNS: '1' }), looks = join(brief.home, 'looks')
    cpSync(join(full.home, '.village', 'heavy', 'tickets'), join(brief.home, '.village', 'heavy', 'tickets'), { recursive: true })
    const ageing = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'
      const read = fs.readdirSync, dir = ${JSON.stringify(join(brief.home, '.village', 'engine', 'turns'))}
      fs.readdirSync = (p, ...more) => { if (p === dir) { fs.appendFileSync(${JSON.stringify(looks)}, 'x'); if (fs.readFileSync(${JSON.stringify(looks)}, 'utf8').length === 2) fs.utimesSync(dir + '/0', new Date(0), new Date(0)) } return read(p, ...more) }
      syncBuiltinESMExports()`
    const once = JSON.parse(heavy({ ...brief.env, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(ageing)}` }, ['status', '--json']).stdout)
    check(readFileSync(looks, 'utf8') === 'x' && isDeepStrictEqual(short({ active: once.turns, stale: once.staleTurns }), ['0', '']) && once.waiting[0]?.waitReason.includes('a free GPU turn (held by pid ? '), `status reads the turns once, so that they and the reason agree (${readFileSync(looks, 'utf8').length}, ${once.waiting[0]?.waitReason})`)
  }

  // ── What holds memory outside the queue (#3004): 14 GB of unqueued runs held jobs back and status did not say so ──
  {
    const REPO = '/home/me/.t3/worktrees/voxelwright/t3-1'
    const proc = (pid, rssMb, cmd, more) => ({ pid, ppid: 1, pgrp: pid, rssMb, comm: cmd.split(' ')[0].split('/').at(-1).slice(0, 15), cmd, cwd: REPO, ...more })
    const node = (pid, rssMb, args, more) => proc(pid, rssMb, `node ${args}`, { comm: 'node-MainThread', ...more })
    const seen = (procs, live = [], more) => outsideQueueProcs(live, { procs, selfPid: 999_999, ...more })
    const pids = (...a) => seen(...a).procs.map((p) => p.pid).join()
    const PW = '/home/me/.cache/ms-playwright/chromium-1200/chrome-linux/chrome'
    const job = (more) => ({ id: 'synthetic-outside-queue', state: 'running', runner: { pid: 100, start: null }, exec: { pid: 101, start: null }, jobPid: 102, ...more })

    const queued = [
      node(100, 300, 'engine/heavy.ts _run x'), node(101, 300, 'engine/heavy.ts _exec x', { ppid: 100, pgrp: 100 }),
      node(102, 900, 'engine/test/all.mjs', { ppid: 101 }), node(103, 900, 'engine/test/a.mjs', { ppid: 1, pgrp: 102 }),
      proc(104, 2000, `${PW} --headless`, { ppid: 102 }), proc(105, 2000, `${PW} --type=renderer`, { ppid: 104, pgrp: 104 }),
    ]
    const mine = node(200, 700, 'engine/test/mine.mjs')
    check(pids([...queued, mine], [job()]) === '200', 'a job\'s processes are not outside the queue, by group (its parent gone) or by parent (a browser in a group of its own)')
    const unread = queued.filter((p) => p.pid !== 102)
    check(pids([...unread, mine], [job()]) === '200', 'nor are its group, its child or its grandchild when the record of the job itself could not be read')
    check(pids([...unread.map((p) => (p.pid === 104 ? { ...p, ppid: 1 } : p)), mine], [job()]) === '104,105,200', 'but when it is gone, a browser that went to another parent is outside')
    check(pids(queued, []) === '104,105,102,103', 'with no ticket they are, but for heavy.ts itself')

    const self = [node(300, 900, 'engine/a.ts'), node(301, 900, 'engine/b.ts', { ppid: 300 }), node(302, 900, 'engine/c.ts', { ppid: 301 })]
    check(pids([...self, mine], [], { selfPid: 300 }) === '200', 'nor is who asks, or what is under it')
    check(pids([node(400, 600, 'engine/a.ts', { ppid: 401 }), node(401, 500, 'engine/b.ts', { ppid: 400 }), proc(402, 900, '/opt/google/chrome/chrome', { ppid: 403 }), proc(403, 900, '/opt/google/chrome/chrome', { ppid: 402 })], [job()]) === '400,401', 'parents that go round in a circle end')

    const daemons = [
      '/tmp/.mount_T3/t3code --type=renderer --user-data-dir=/home/me/voxelwright', '/usr/lib/claude-code/claude --add-dir /home/me/voxelwright', '/usr/lib/openai-codex/bin/codex app-server', '/opt/antigravity/antigravity',
      '/opt/x/language_server_linux_x64 --dir voxelwright/engine/', '/opt/google/chrome/chrome --no-startup-window', '/opt/google/chrome/chrome --type=renderer', '/usr/lib/chromium/chromium', '/opt/microsoft/msedge/msedge',
      'Hyprland --watchdog-fd 4', 'quickshell -n -p /usr/share', '/usr/lib/electron/electron app', '/usr/lib/systemd/systemd --user', 'pipewire', '/usr/lib/xdg-desktop-portal', '/usr/lib/firefox/firefox', 'obsidian', 'slack', 'discord', 'python3 train.py',
      'node engine/studio/mcp.ts', 'node /home/me/.npm/_npx/9/node_modules/.bin/xcodebuildmcp mcp voxelwright', 'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js --cwd /home/me/voxelwright', 'node /usr/lib/node_modules/@openai/codex/bin/codex.js scripts/x',
      'node /home/me/voxelwright/node_modules/typescript/lib/tsserver.js', 'node engine/heavy.ts cpu --label x -- node engine/test/all.mjs',
    ]
    const flagged = daemons.filter((cmd, i) => seen([proc(500 + i, 3000, cmd)]).count)
    check(!flagged.length, `agents, editors, the desktop, its browser and the queue's own waiting are not it, at 3000 MB (${flagged.join('; ') || 'none'})`)

    const dev = [
      node(1, 385, '/home/me/.cache/vw-3038/motion3/replay.ts dry /tmp/claude-1000/n-dry-3.json 0 0.4'), node(2, 4700, '--expose-gc --import /tmp/claude-1000/s/scratchpad/hook.mjs /tmp/claude-1000/s/scratchpad/depth.ts'),
      node(3, 673, '../kits/test/character-turns.mjs', { cwd: `${REPO}/engine` }), proc(4, 800, '/home/me/.cargo/bin/cargo +nightly --locked test --release'), proc(5, 1500, '/home/me/.rustup/toolchains/stable/bin/rustc --crate-name core'),
      proc(6, 900, `${PW} --headless`), proc(7, 1200, '/opt/google/chrome/chrome --headless=new'), proc(8, 1100, '/opt/google/chrome/chrome --type=renderer', { ppid: 9 }), proc(9, 20, '/opt/google/chrome/chrome --type=zygote', { ppid: 7 }),
      node(10, 256, '--test a.test.mjs'), node(11, 300, '-e import("./engine/a.ts")\nmore()'), node(12, 255, 'engine/test/small.mjs'), proc(13, 385, 'rust-lld -o x'),
    ]
    const all = seen(dev, [], { maxEntries: 99 })
    const want = '2:depth.ts,5:rustc,7:chrome,8:chrome,6:chromium,4:cargo test,3:character-turns.mjs,1:replay.ts,13:rust-lld,11:node -e,10:a.test.mjs'
    check(all.procs.map((p) => `${p.pid}:${p.label}`).join() === want, `unqueued runs, builds and test browsers from 256 MB up are, the largest first, by a short name (${all.procs.map((p) => `${p.pid}:${p.label}`).join()})`)
    check(all.count === 11 && all.totalMb === 12_199 && all.procs.every((p) => !p.cmd.includes('\n')), `with their number and sum (${all.count}, ${all.totalMb} MB)`)
    const capped = seen([...dev.slice(1), node(1, 385, `engine/${'x'.repeat(400)}/replay.ts`)])
    check(capped.procs.length === 8 && capped.count === 11 && capped.totalMb === 12_199 && capped.procs.find((p) => p.pid === 1)?.cmd.length === 160, 'eight are listed of all that are counted, each command cut to 160 characters')
    check(isDeepStrictEqual(seen([]), { totalMb: 0, count: 0, procs: [] }), 'and none of none')

    // Whose it is comes from its program, its script and its folder (#3171): engine/ is where npm runs the checks.
    const named = (...procs) => seen(procs).procs.map((p) => p.label).join()
    const ENGINE_DIR = { cwd: `${REPO}/engine` }
    const fromEngine = named(node(1, 900, 'test/all.mjs --only types', ENGINE_DIR), node(2, 800, 'perf/cli.mjs', ENGINE_DIR), node(3, 700, 'serve.ts --studio', ENGINE_DIR), node(4, 600, '--env-file /x/.env --test', ENGINE_DIR))
    check(fromEngine === 'all.mjs,cli.mjs,serve.ts,node --test', `scripts run from engine/ are ours (${fromEngine})`)
    const byPath = named(node(1, 900, '/home/me/voxelwright/engine/a.ts', { cwd: '/' }), node(2, 800, '/home/me/.cache/vw-3038/b.ts', { cwd: undefined }), node(3, 700, '/tmp/claude-1000/-home-me-voxelwright/s/c.ts', { cwd: '/' }), node(4, 600, 'd.ts', { cwd: '/home/me/.cache/vw-3038' }))
    check(byPath === 'a.ts,b.ts,c.ts,d.ts', `and so are those in our folders, run from anywhere (${byPath})`)
    const other = [
      node(1, 3000, '--test', { cwd: '/tmp/other-project' }), node(2, 3000, '/other-project/scripts/run.mjs', { cwd: '/other-project' }), node(3, 3000, '/opt/other-app/cli.js --repo voxelwright --token secret123', { cwd: '/opt/other-app' }),
      node(4, 3000, 'engine/a.ts', { cwd: '/other-project' }), node(5, 3000, 'cli.js /home/me/voxelwright/engine/a.ts', { cwd: '/opt/other-app' }), node(6, 3000, '--import /home/me/voxelwright/hook.mjs /opt/other-app/cli.js', { cwd: '/' }), node(7, 3000, 'engine/a.ts', { cwd: undefined }),
      node(8, 3000, '/home/me/.claude/plugins/x/server.js'), proc(9, 3000, '/opt/google/chrome/chrome file:///home/me/voxelwright/guide/playwright.html'),
      proc(10, 3000, '/other-rust/target/release/deps/app-123', { cwd: '/other-rust' }), proc(11, 3000, '/usr/bin/cargo test', { cwd: '/other-rust' }), proc(12, 3000, '/usr/bin/rustc --crate-name voxelwright', { cwd: '/other-rust', ppid: 11 }), proc(13, 3000, '/other/node_modules/esbuild/bin/esbuild --service', { cwd: '/other' }),
    ]
    check(seen(other).count === 0, `work of other projects is not, whatever its arguments name (${pids(other) || 'none'})`)

    const CRATE = { cwd: '/home/me/.cargo/registry/src/x', ppid: 1 }
    const rust = named(
      proc(1, 90, '/usr/bin/cargo test'), proc(2, 1200, '/home/me/out/target/release/deps/village_core-abc123', CRATE), proc(3, 1100, 'target/debug/deps/village_core-0123456789abcdef --nocapture', { cwd: `${REPO}/engine/core` }),
      proc(4, 1000, '/usr/bin/rustc --crate-name serde', CRATE), proc(5, 950, '/usr/bin/ld -o x', { ...CRATE, ppid: 4 }), proc(6, 900, `${REPO}/engine/node_modules/@esbuild/linux-x64/bin/esbuild --service`, { cwd: '/' }),
    )
    check(rust === 'village_core-abc123,village_core,rustc,ld,esbuild', `the tests cargo built, all it builds in other folders, and esbuild (${rust})`)

    const shownCmd = (args, more) => seen([node(1, 900, args, more)]).procs[0]?.cmd
    const said = [
      shownCmd('--expose-gc engine/a.ts --token secret123 --password=secret123 API_KEY=abc'), shownCmd('-e fetch("secret123")'), shownCmd('--eval=secret123 abc'), shownCmd('- secret123'), shownCmd('--title secret123 engine/a.ts'), shownCmd('--test -- a.test.mjs secret123'),
      ...seen([proc(1, 900, '/usr/bin/cargo --config registry.token=secret123 test secret123'), proc(2, 800, '/opt/google/chrome/chrome --headless=new --proxy-server=secret123 https://x/?k=abc'), proc(3, 700, 'target/debug/deps/t-1 secret123')]).procs.map((p) => p.cmd),
    ]
    check(isDeepStrictEqual(said, ['node engine/a.ts', 'node -e', 'node --eval', 'node -', 'node engine/a.ts', 'node --test a.test.mjs', '/usr/bin/cargo test', '/opt/google/chrome/chrome --headless', 'target/debug/deps/t-1']), `a command is shown without its arguments, which may hold a secret (${said.join('; ')})`)

    const line = (...mbs) => formatOutsideQueue(seen(mbs.map((mb, i) => node(i + 1, mb, `engine/r${i + 1}.ts`))))
    check(line() === null && line(511) === null, 'status has no line for it below 512 MB')
    check(line(512) === 'outside queue (1 process, 0.5 GB): 512 MB pid 1 r1.ts', `one process (${line(512)})`)
    check(line(1000, 900, 800, 700, 600) === 'outside queue (5 processes, 3.9 GB): 1000 MB pid 1 r1.ts, 900 MB pid 2 r2.ts, 800 MB pid 3 r3.ts, 700 MB pid 4 r4.ts, 600 MB pid 5 r5.ts', 'five, all named')
    check(line(...Array(10).fill(1024)).endsWith('1024 MB pid 5 r5.ts, +5 more') && line(...Array(10).fill(1024)).startsWith('outside queue (10 processes, 10.0 GB): '), 'of ten, five and how many more')

    const { home, env } = fresh(); homes.push(home)
    const r = heavy(env, ['status', '--json']), got = JSON.parse(r.stdout).outsideQueue
    check(r.code === 0 && Number.isInteger(got?.totalMb) && Number.isInteger(got.count) && Array.isArray(got.procs) && got.procs.length === Math.min(8, got.count) && got.procs.every((p) => p.pid > 0 && p.rssMb >= 256 && p.label && typeof p.cmd === 'string'), 'status --json has it')
  }

  // ── An argument with a space in it is one argument: split, the end of an option's value was shown as the script (#3171) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const root = join(home, 'proc'), cwd = join(home, 'voxelwright', 'engine'), SECRET = /CANARY|secret|token=|API_KEY/i
    mkdirSync(join(cwd, 'test'), { recursive: true })
    const DEV = 'dev API_KEY=CANARY_VALUE', PRELOAD = 'data:text/javascript,void "CANARY_PRELOAD"'
    const put = (pid, comm, argv, { ppid = 1, mb = 1024 } = {}) => {
      const dir = join(root, String(pid))
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'stat'), `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1`)
      writeFileSync(join(dir, 'status'), `Name:\t${comm}\nVmRSS:\t${mb * 1024} kB\n`)
      writeFileSync(join(dir, 'cmdline'), argv.map((a) => `${a}\0`).join(''))
      symlinkSync(cwd, join(dir, 'cwd'))
    }
    put(11, 'node-MainThread', ['node', '--conditions', DEV, 'test/all.mjs', '--only', 'CANARY'], { mb: 1400 })
    put(12, 'node-MainThread', ['node', '--import', PRELOAD, 'engine/test/all.mjs', '--token', 'CANARY'], { mb: 1300 })
    put(13, 'node-MainThread', ['node', '-e', 'run("CANARY a/b.ts")', 'CANARY'], { mb: 1200 })
    put(14, 'node (x) y', ['/usr/bin/node', `--conditions=${DEV}`, '--expose-gc', '--', 'my tests/a b.ts', 'CANARY'], { mb: 1100 })
    put(15, 'node-MainThread', ['CANARY job --token CANARY/x.ts'], { mb: 1000 })
    put(16, 'node-MainThread', ['node', PRELOAD], { mb: 900 })
    put(17, 'chrome', ['/opt/google/chrome/chrome --headless=new --proxy-server=CANARY https://x/?k=CANARY'], { mb: 800 })
    put(18, 'cargo', ['cargo', '--config', 'env.KEY="CANARY test"', 'build'], { mb: 700 })
    put(19, 'node-MainThread', ['node', '--entry-url', './test.mjs?token=CANARY_URL'], { mb: 690 })
    put(20, 'node-MainThread', ['node', '--test_name_pattern', 'dev API_KEY=CANARY_FLAG', 'test.mjs'], { mb: 680 })
    put(21, 'node-MainThread', ['node', '--entry_url', './test.mjs#CANARY_FRAG/b.mjs'], { mb: 670 })
    put(22, 'node-MainThread', ['node', '--env_file', 'CANARY.mjs', '--experimental_loader', 'CANARY.mjs', '--expose_gc', 'test/my_test.ts'], { mb: 660 })
    put(23, 'node-MainThread', ['node', '--not-known-yet', 'sk-CANARY'], { mb: 650 })
    put(24, 'node-MainThread', ['node', '--not-known-yet', 'KEY=CANARY/a.mjs'], { mb: 640 })
    put(25, 'node-MainThread', ['node', 'node_modules/.bin/tsx', 'CANARY'], { mb: 630 })
    put(26, 'rustc', ['CANARY=1', 'x'], { mb: 620 })
    put(27, 'node-MainThread', ['node', '--eval_CANARY', '--eval=CANARY'], { mb: 610 })
    const want = ['11 all.mjs: node test/all.mjs', '12 all.mjs: node engine/test/all.mjs', '13 node -e: node -e', '14 node: /usr/bin/node', '15 node: node', '16 node: node', '17 chrome: /opt/google/chrome/chrome --headless', '18 cargo build: cargo build',
      '19 test.mjs: node ./test.mjs', '20 test.mjs: node test.mjs', '21 test.mjs: node ./test.mjs', '22 my_test.ts: node test/my_test.ts', '23 node: node', '24 node: node', '25 tsx: node node_modules/.bin/tsx', '26 rustc: rustc', '27 node --eval: node --eval']
    const say = (q) => q.procs.map((p) => `${p.pid} ${p.label}: ${p.cmd}`)
    const procs = readProcSnapshot(root), got = say(outsideQueueProcs([], { procs, selfPid: 999_999, maxEntries: 99 }))
    check(procs.length === 17 && isDeepStrictEqual(procs.find((p) => p.pid === 11)?.argv, ['node', '--conditions', DEV, 'test/all.mjs', '--only', 'CANARY']) && procs.find((p) => p.pid === 14)?.comm === 'node (x) y', 'arguments are read as they were given')
    check(isDeepStrictEqual(got, want), `and no part of an option's value is taken for a script (${got.join('; ')})`)
    const there = { ...env, VW_HEAVY_PROC: root }, text = heavy(there, ['status']), json = heavy(there, ['status', '--json'])
    check(text.code === 0 && /^outside queue \(17 processes, 13\.9 GB\): 1400 MB pid 11 all\.mjs, 1300 MB pid 12 all\.mjs, .*, \+12 more$/m.test(text.out) && !SECRET.test(text.out), 'status says nothing of it')
    check(json.code === 0 && isDeepStrictEqual(say(JSON.parse(json.stdout).outsideQueue), want.slice(0, 8)) && !SECRET.test(json.out), 'nor does status --json')
    // status names the largest few: the others alone, a few at a time.
    for (const some of [[19, 20, 21, 22, 23], [24, 25, 26, 27]]) {
      const few = join(home, `proc-${some[0]}`)
      for (const pid of some) cpSync(join(root, String(pid)), join(few, String(pid)), { recursive: true })
      const t = heavy({ ...env, VW_HEAVY_PROC: few }, ['status']), j = heavy({ ...env, VW_HEAVY_PROC: few }, ['status', '--json']), wanted = want.filter((w) => some.includes(Number(w.split(' ')[0])))
      check(t.code === 0 && wanted.every((w) => t.out.includes(` MB pid ${w.split(': ')[0]}`)) && !SECRET.test(t.out) && isDeepStrictEqual(say(JSON.parse(j.stdout).outsideQueue), wanted) && !SECRET.test(j.out), `nor of a query, a fragment, a flag spelt with _ or one not known (${some.join()})`)
    }
    check(isDeepStrictEqual(readProcSnapshot(join(home, 'none')), []), 'and a host without /proc has no processes')

    if (existsSync('/proc/self/cmdline')) {
      const script = join(cwd, 'test', 'all.mjs')
      writeFileSync(script, 'console.log("up"); setInterval(() => {}, 1000)')
      writeFileSync(join(cwd, 'test.mjs'), readFileSync(script))
      for (const [given, path] of [[['--conditions', DEV, 'test/all.mjs'], 'test/all.mjs'], [['--import', PRELOAD, 'test/all.mjs'], 'test/all.mjs'], [['--entry-url', './test.mjs?token=CANARY_URL'], './test.mjs'], [['--entry-url', './test.mjs#CANARY_FRAG'], './test.mjs'], [['--test_name_pattern', 'dev API_KEY=CANARY_FLAG', 'test.mjs'], 'test.mjs']]) {
        const child = spawn(process.execPath, given, { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] })
        try {
          await new Promise((done) => { child.stdout.once('data', done); child.once('exit', done) })
          const p = outsideQueueProcs([], { selfPid: 999_999_999, minMb: 1, maxEntries: 10_000 }).procs.find((q) => q.pid === child.pid)
          check(p?.label === path.split('/').at(-1) && p.cmd === `${process.execPath} ${path}`.slice(0, 160), `nor of a real process with ${given[0]} (${p?.cmd})`)
        } finally { child.kill('SIGKILL') }
      }
    }
  }

  // ── What ran outside the queue beside a timed job (#3004): leads polled top and /proc/loadavg around each to know ──
  {
    const { home } = fresh(); homes.push(home)
    const loads = [['14.23 9.10 4.00 3/1200 4242\n', 14.23], ['0.00 0.01 0.05 1/90 7\n', 0], [' 3.5\n', 3.5], ['', null], ['\n', null], ['busy 1.0 1.0\n', null], ['1.2x 1.0\n', null], ['-1.00 1.0\n', null], ['Infinity 1.0\n', null]]
    const got = loads.map(([text]) => { writeFileSync(join(home, 'loadavg'), text); return readLoad1m(home) })
    check(isDeepStrictEqual(got, loads.map(([, want]) => want)) && readLoad1m(join(home, 'none')) === null, `the load is the first number of loadavg, or null where it is missing or is none (${JSON.stringify(got)})`)

    const is = (entry, want, what) => { const note = outsideNoiseNote(entry); check(note === want, `${what} (${note})`) }
    const said = (flag, what) => `heavy: note: unqueued Voxelwright work ran during this --${flag} job (peak ${what}) — timing may be noisy`
    const one = { alone: true, exclusive: false, outsidePeakMb: 380, outsidePeakCount: 1, outsideLabels: ['probe.ts'], loadMax: 14.2 }
    is(one, said('alone', '0.4 GB, 1 proc: probe.ts; max load 14.2'), 'one process beside an --alone job')
    is({ ...one, alone: false, exclusive: true }, said('exclusive', '0.4 GB, 1 proc: probe.ts; max load 14.2'), 'and beside an --exclusive one')
    is({ ...one, outsidePeakMb: 6144, outsidePeakCount: 9, outsideLabels: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts'], loadMax: 0 }, said('alone', '6.0 GB, 9 procs: a.ts, b.ts, c.ts, d.ts, e.ts, +2 more; max load 0'), 'of seven names, five and how many more')
    is({ ...one, loadMax: undefined }, said('alone', '0.4 GB, 1 proc: probe.ts'), 'with no load read there is none in it')
    is({ ...one, outsidePeakCount: 2, outsideLabels: [], loadMax: undefined }, said('alone', '0.4 GB, 2 procs'), 'nor names without any')
    is({ ...one, outsidePeakMb: 256 }, said('alone', '0.3 GB, 1 proc: probe.ts; max load 14.2'), '256 MB is enough')
    is({ ...one, outsidePeakMb: 255 }, null, 'and 255 MB is not')
    is({ ...one, alone: false }, null, 'nothing is said of a job that did not ask to be by itself')
    for (const bad of [NaN, Infinity, -Infinity, null]) {
      is({ ...one, outsidePeakMb: bad }, null, `a peak of ${bad} is none`)
      is({ ...one, loadMax: bad }, said('alone', '0.4 GB, 1 proc: probe.ts'), `a load of ${bad} is left out`)
      is({ ...one, outsidePeakCount: bad }, said('alone', '0.4 GB: probe.ts; max load 14.2'), `and so is a count of ${bad}`)
    }
    is({ id: 'old', alone: true, exclusive: false }, null, 'nor of a line from before this')
    is({ id: 'older', cls: 'gpu' }, null, 'or from before the flags')
  }
  {
    const SECRET = /CANARY|API_KEY/
    /** A queue with a /proc of its own, and how to put a process of this repo in that. */
    const rig = () => {
      const { home, env } = fresh(); homes.push(home)
      const root = join(home, 'proc'), cwd = join(home, 'voxelwright', 'engine')
      mkdirSync(root); mkdirSync(cwd, { recursive: true })
      writeFileSync(join(root, 'loadavg'), '14.23 9.10 4.00 3/1200 4242\n')
      const put = `(pid, ppid, mb, argv) => {
        const fs = require('node:fs'), dir = ${JSON.stringify(root)} + '/' + pid, tmp = dir + '.new'
        fs.mkdirSync(tmp)
        fs.writeFileSync(tmp + '/stat', pid + ' (node-MainThread) S ' + ppid + ' ' + pid + ' ' + pid + ' 0 -1')
        fs.writeFileSync(tmp + '/status', 'VmRSS:\\t' + mb * 1024 + ' kB\\n')
        fs.writeFileSync(tmp + '/cmdline', argv.map((a) => a + '\\0').join(''))
        fs.symlinkSync(${JSON.stringify(cwd)}, tmp + '/cwd')
        fs.renameSync(tmp, dir)
      }`
      return { home, root, env: { ...env, VW_HEAVY_PROC: root }, put }
    }
    // (Above any number Linux gives a process.)
    const PROBE = 5_000_001, place = (put, ...proc) => spawnSync(process.execPath, ['-e', `(${put})(...${JSON.stringify(proc)})`], { stdio: 'inherit' })
    const probe = (put) => place(put, PROBE, 1, 380, ['node', '--conditions', 'dev API_KEY=CANARY_NOISE', 'perf/probe.ts', '--token', 'CANARY_NOISE'])
    const quick = ['--', process.execPath, '-e', '0'], fields = ['outsidePeakMb', 'outsidePeakCount', 'outsideLabels', 'loadMax']
    const noise = (e) => Object.fromEntries(fields.filter((f) => f in (e ?? {})).map((f) => [f, e[f]]))
    const asked = (env, id) => ({ wait: heavy(env, ['wait', id]), text: heavy(env, ['overlap', id]), json: heavy(env, ['overlap', id, '--json']) })

    {
      const { home, env, put } = rig()
      probe(put)
      for (const flag of ['alone', 'exclusive']) {
        const { id } = submit(env, ['cpu', `--${flag}`, '--label', flag, ...quick])
        const e = (await logged(home, flag === 'alone' ? 1 : 2)).find((o) => o.id === id), { wait, text, json } = asked(env, id)
        const note = `note: unqueued Voxelwright work ran during this --${flag} job (peak 0.4 GB, 1 proc: probe.ts; max load 14.2) — timing may be noisy`
        check(isDeepStrictEqual(noise(e), { outsidePeakMb: 380, outsidePeakCount: 1, outsideLabels: ['probe.ts'], loadMax: 14.2 }), `a run beside an --${flag} job is in its log line, however short the job (${JSON.stringify(noise(e))})`)
        check(wait.code === 0 && wait.stdout.split('\n').includes(`heavy: ${note}`), `wait says so (${wait.stdout.trim().split('\n').at(-1)})`)
        check(text.code === 0 && text.stdout.endsWith(`\n${note}\n`), 'and overlap, as its last line')
        check(isDeepStrictEqual(JSON.parse(json.stdout).outsideNoise, { peakMb: 380, peakCount: 1, labels: ['probe.ts'], loadMax: 14.2 }), 'and overlap --json')
        check(![JSON.stringify(e), wait.out, text.out, json.out].some((s) => SECRET.test(s)), 'none of them with an argument of it, which may hold a secret')
      }
      const { id } = submit(env, ['cpu', '--label', 'plain', ...quick]), e = (await logged(home, 3)).find((o) => o.id === id), { wait, text, json } = asked(env, id)
      check(e?.code === 0 && isDeepStrictEqual(noise(e), {}) && ![wait.out, text.out].some((s) => s.includes('unqueued')) && JSON.parse(json.stdout).outsideNoise === null, `a job that is neither is not looked at, nor told of it (${JSON.stringify(noise(e))})`)
    }

    // The job is a script of this repo with a child in a group of its own, and puts both in that /proc: the look 2 s in sees them.
    {
      const { home, env, root, put } = rig(), seen = join(home, 'seen.txt')
      const body = `const put = ${put}; put(process.pid, process.ppid, 900, ['node', 'test/timed.mjs']); put(5000002, process.pid, 700, ['node', 'test/child.mjs'])
        setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(seen)}, String(process.pid)), 3000)`
      const { id } = submit(env, ['cpu', '--alone', '--label', 'self', '--', process.execPath, '-e', body])
      const [e] = await logged(home, 1), { wait, text, json } = asked(env, id), pid = Number(readFileSync(seen, 'utf8'))
      const unqueued = outsideQueueProcs([], { procs: readProcSnapshot(root), selfPid: 999_999_999 }).procs.map((p) => p.label).join()
      check(pid > 0 && unqueued === 'timed.mjs,child.mjs', `a job that is a script of this repo would be taken for one outside the queue without its ticket (${unqueued})`)
      check(e?.code === 0 && isDeepStrictEqual(noise(e), { loadMax: 14.2 }), `and is not with it, nor is its child: only the load is logged (${JSON.stringify(noise(e))})`)
      check(wait.code === 0 && ![wait.out, text.out].some((s) => s.includes('unqueued')) && isDeepStrictEqual(JSON.parse(json.stdout).outsideNoise, { peakMb: 0, peakCount: 0, labels: [], loadMax: 14.2 }), 'so neither wait nor overlap has a note, and overlap --json has the load')
    }

    // The job's own record could not be read, and its child and grandchild lead groups of their own. One beside them has another parent.
    {
      const { home, env, put } = rig()
      const body = `const put = ${put}; put(5000002, process.pid, 380, ['node', 'test/child.mjs']); put(5000003, 5000002, 340, ['node', 'test/grandchild.mjs']); put(5000004, 1, 300, ['node', 'test/orphan.mjs'])
        setTimeout(() => {}, 3000)`
      submit(env, ['cpu', '--alone', '--label', 'unread', '--', process.execPath, '-e', body])
      const [e] = await logged(home, 1)
      check(isDeepStrictEqual(noise(e), { outsidePeakMb: 300, outsidePeakCount: 1, outsideLabels: ['orphan.mjs'], loadMax: 14.2 }), `what is under a job whose record was not read is its own, and only the other is outside (${JSON.stringify(noise(e))})`)
    }

    // Another job of the queue runs beside an --exclusive one: its processes are not outside it either.
    {
      const { home, env, put } = rig(), tickets = join(home, '.village', 'heavy', 'tickets')
      mkdirSync(tickets, { recursive: true })
      writeFileSync(join(tickets, 'peer.json'), JSON.stringify({ id: 'peer', kind: 'gpu', cls: 'gpu', label: 'peer', prio: 0, vramMb: 0, ramMb: 0, exclusive: false, alone: false, worktree: home, cwd: home, argv: ['true'], submitted: Date.now() - 100_000, state: 'running', started: Date.now() - 90_000, runner: { pid: process.pid, start: null }, jobPid: 5_100_000 }))
      place(put, 5_100_000, 1, 900, ['node', 'test/peer.mjs'])
      place(put, 5_100_001, 5_100_000, 800, ['node', 'test/peer-child.mjs'])
      place(put, 5_100_002, 5_100_001, 700, ['node', 'test/peer-grandchild.mjs'])
      probe(put)
      submit(env, ['cpu', '--exclusive', '--label', 'beside', ...quick])
      const [e] = await logged(home, 1)
      check(isDeepStrictEqual(noise(e), { outsidePeakMb: 380, outsidePeakCount: 1, outsideLabels: ['probe.ts'], loadMax: 14.2 }), `nor is what another job of the queue started, in groups of its own (${JSON.stringify(noise(e))})`)
    }

    // A file's name may be of any length.
    {
      const { home, env, put } = rig()
      place(put, PROBE, 1, 380, ['node', `perf/${'x'.repeat(12_000)}.ts`])
      const { id } = submit(env, ['cpu', '--alone', '--label', 'long', ...quick]), [e] = await logged(home, 1), { wait, json } = asked(env, id), short = `${'x'.repeat(79)}…`
      check(isDeepStrictEqual(e?.outsideLabels, [short]) && wait.stdout.includes(`1 proc: ${short}; max`) && isDeepStrictEqual(JSON.parse(json.stdout).outsideNoise.labels, [short]), `a long name is cut to 80 characters (${e?.outsideLabels?.[0].length})`)
    }

    // The most of each is kept, whenever it was: here one goes, others come and the load falls.
    {
      const { home, env, root, put } = rig()
      probe(put)
      const body = `const put = ${put}, fs = require('node:fs')
        fs.rmSync(${JSON.stringify(join(root, String(PROBE)))}, { recursive: true }); fs.writeFileSync(${JSON.stringify(join(root, 'loadavg'))}, '2.00 1.00 1.00 1/1 1')
        for (let i = 0; i < 9; i++) put(5000010 + i, 1, i === 8 ? 300 : 257, ['node', 'test/r' + i + '.mjs'])
        setTimeout(() => {}, 3000)`
      // (Held until the first look is over: it is before the job is waited for, and node takes longer to start than that look.)
      submit(env, ['cpu', '--alone', '--label', 'many', '--', process.execPath, '-e', `setTimeout(() => { ${body} }, 800)`])
      const [e] = await logged(home, 1)
      check(isDeepStrictEqual(noise(e), { outsidePeakMb: 2356, outsidePeakCount: 9, outsideLabels: ['probe.ts', 'r8.mjs', 'r0.mjs', 'r1.mjs', 'r2.mjs', 'r3.mjs', 'r4.mjs', 'r5.mjs'], loadMax: 14.2 }), `the peaks are of all looks, and eight names the largest first (${JSON.stringify(noise(e))})`)
    }
  }

  // ── GPU memory held outside the queue (#3004): a film died at the start on a card another program had filled ──
  {
    const is = (got, want, what) => check(isDeepStrictEqual(got, want), `${what} (${JSON.stringify(got)})`)
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const ask = (env, body) => {
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import * as h from ${JSON.stringify(new URL('../heavy.ts', import.meta.url).href)}; console.log(JSON.stringify(${body}))`], { env, encoding: 'utf8', timeout: 60_000 })
      return r.status === 0 ? JSON.parse(r.stdout) : r.stderr
    }
    // A card of its own: what it says is in two files, and each question it is asked in a third.
    const bin = join(home, 'bin'), card = join(home, 'card.txt'), apps = join(home, 'apps.txt'), asked = join(home, 'asked.txt')
    mkdirSync(bin)
    writeFileSync(join(bin, 'nvidia-smi'), `#!/bin/sh\necho "$1" >> '${asked}'\ncase "$1" in --query-gpu=*) cat '${card}';; *) cat '${apps}';; esac\n`, { mode: 0o755 })
    const env = { ...baseEnv, PATH: `${bin}:${process.env.PATH}` }, times = () => (existsSync(asked) ? readFileSync(asked, 'utf8').trim().split('\n').length : 0)
    delete env.VW_HEAVY_VRAM_FREE_MB
    writeFileSync(apps, '')
    for (const [line, want] of [
      ['600, 24564, 23964, 99', { freeMb: 600, totalMb: 24564, usedMb: 23964, utilPct: 99 }], ['600, 24564, 23964, 0', { freeMb: 600, totalMb: 24564, usedMb: 23964, utilPct: 0 }],
      ...['[N/A]', '101', '-1', ''].map((u) => [`600, 24564, 23964, ${u}`, { freeMb: 600, totalMb: 24564, usedMb: 23964, utilPct: null }]),
      ['600, 24564, 23964', { freeMb: 600, totalMb: 24564, usedMb: 23964, utilPct: null }], ['[N/A], 24564, 23964, 9', null],
    ]) { writeFileSync(card, `${line}\n`); is(ask(env, 'h.probeGpuVram()'), want, `the card's "${line}"`) }
    rmSync(asked)
    is(ask(env, '[h.probeGpuVram(), h.probeGpuVram(), h.readGpuApps(), h.readGpuApps()].length') === 4 && times(), 2, 'each question is asked once in 1.5 s')
    rmSync(asked)
    is(ask(env, '[h.probeGpuVram(), h.probeGpuVram({ fresh: true }), h.readGpuApps(), h.readGpuApps({ fresh: true })].length') === 4 && times(), 4, 'and again when it must be fresh')
    writeFileSync(apps, `7, 20000\n8, [N/A]\n[N/A], 5\n\nNo running processes found\n9, 300, 1\n 10 ,  447 \n0, 9\n11, ${'9'.repeat(400)}\n${'9'.repeat(20)}, 600\n`)
    is(ask(env, 'h.readGpuApps()'), [{ pid: 7, vramMb: 20000 }, { pid: 10, vramMb: 447 }], 'rows of apps without two numbers, or with one too large to be one, are left out')
    is(ask({ ...env, PATH: home }, '[h.probeGpuVram(), h.readGpuApps(), h.outsideGpuProcs([])]'), [null, null, null], 'without nvidia-smi nothing is known')
    rmSync(asked)
    const said = { ...env, VW_HEAVY_VRAM_FREE_MB: '4000', VW_HEAVY_GPU_UTIL: '42' }
    is(ask(said, '[h.probeGpuVram({ fresh: true }), h.readGpuApps({ fresh: true })]'), [{ freeMb: 4000, totalMb: 24564, usedMb: 20564, utilPct: 42 }, []], 'a test says what there is')
    is(ask({ ...said, VW_HEAVY_VRAM_FREE_MB: 'x', VW_HEAVY_GPU_APPS: 'null' }, '[h.probeGpuVram(), h.readGpuApps()]'), [null, null], 'or that nothing is known')
    is(ask({ ...said, VW_HEAVY_GPU_APPS: '[{"pid":5,"vramMb":900.4,"cmd":"CANARY"},{"pid":-1,"vramMb":1},{"pid":6},null]' }, 'h.readGpuApps()'), [{ pid: 5, vramMb: 900 }], 'with its rows checked')
    is(times(), 0, 'and the real card is not asked')
  }
  {
    const is = (got, want, what) => check(isDeepStrictEqual(got, want), `${what} (${JSON.stringify(got)})`)
    const { home, env } = fresh(); homes.push(home)
    const p = (pid, ppid, pgrp = pid, comm = 'app') => ({ pid, ppid, pgrp, comm }), app = (pid, vramMb = 1000) => ({ pid, vramMb })
    const live = [{ id: 'synthetic-outside-gpu', state: 'running', runner: { pid: 100, start: null }, exec: { pid: 101, start: null }, jobPid: 102 }]
    const procs = [p(100, 1), p(101, 100, 100), p(102, 101), p(103, 1, 102), p(104, 102), p(105, 104), p(200, 1), p(300, 1), p(301, 300)]
    const pids = (list, more) => outsideGpuProcs(live, { apps: list.map((n) => app(n)), procs, selfPid: 300, procDir: home, ...more }).procs.map((q) => q.pid).join()
    const everyone = [100, 101, 102, 103, 104, 105, 200, 300, 301]
    is(pids(everyone), '200', 'what a job started is its own, by group or by parent, and so is who asks')
    is(pids(everyone, { procs: procs.filter((q) => q.pid !== 102) }), '200', 'also when the record of the job itself could not be read')
    is(pids([102, 999], { procs: [] }), '999', 'or none could')
    // The workbench daemon of a job outlives its parent: only the job's state file names it. HOME is where that is.
    const dir = join(home, '.cache', 'vw-heavy', 'daemonic')
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'daemon.json'), JSON.stringify({ pid: 400, serverPid: 401 }))
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { outsideGpuProcs } from ${JSON.stringify(new URL('../heavy.ts', import.meta.url).href)}
      const procs = [400, 401, 402, 500].map((pid) => ({ pid, ppid: pid === 402 ? 400 : 1, pgrp: pid, comm: 'x' }))
      console.log(outsideGpuProcs([{ id: 'daemonic' }], { procs, apps: procs.map(({ pid }) => ({ pid, vramMb: 900 })) }).procs.map((q) => q.pid).join())`], { env, encoding: 'utf8' })
    is(r.stdout.trim(), '500', 'a job\'s daemon and what is under it are its own')

    is(outsideGpuProcs([], { apps: null }), null, 'nothing known is not none')
    is(outsideGpuProcs([], { apps: [] }), { totalMb: 0, count: 0, procs: [] }, 'and none is none')
    is(outsideGpuProcs([], { apps: [app(9, 200), app(9, 100), app(8, 300), app(7, 255), app(6, 256)], procs: [p(9, 1), p(8, 1), p(7, 1), p(6, 1)], maxEntries: 2 }), { totalMb: 856, count: 3, procs: [{ pid: 8, vramMb: 300, label: 'app' }, { pid: 9, vramMb: 300, label: 'app' }] }, 'a process listed twice is added up, from 256 MB, the largest first and then by number')

    // Someone's own programs: a name alone, and only of plain characters. There is no cmdline here to read, and a canary in its place.
    const root = join(home, 'proc'), names = { 1: 'blender', 2: 'my secret app', 3: '/opt/CANARY', 4: 'KEY=CANARY', 5: 'x'.repeat(60), 6: '', 7: 'CANARY\nblender', 8: 'a.b_c-D9', 9: 'héllo' }
    for (const [pid, comm] of Object.entries(names)) {
      mkdirSync(join(root, pid), { recursive: true })
      writeFileSync(join(root, pid, 'comm'), `${comm}\n`); writeFileSync(join(root, pid, 'stat'), `${pid} (${comm}) S 0 ${pid} ${pid} 0 -1`); writeFileSync(join(root, pid, 'cmdline'), '/home/me/CANARY\0--token\0CANARY\0')
    }
    const seen = outsideGpuProcs([], { apps: [...Object.keys(names), 10].map((n) => app(Number(n))), procDir: root, maxEntries: 99 })
    is(seen.procs.map((q) => q.label), ['blender', ...Array(3).fill('process'), 'x'.repeat(40), 'process', 'process', 'a.b_c-D9', 'process', 'process'], 'a name with a space, a path or a secret is not shown, nor that of a process gone')
    check(!JSON.stringify(seen).includes('CANARY'), 'and no part of a command line')

    const sum = (...mb) => ({ totalMb: mb.reduce((a, b) => a + b, 0), count: mb.length, procs: mb.slice(0, 8).map((vramMb, i) => ({ pid: i + 1, vramMb, label: 'blender' })) })
    is([formatOutsideGpu(null), formatOutsideGpu(sum(511))], [null, null], 'under 512 MB there is no line')
    is(formatOutsideGpu(sum(20480)), 'outside GPU (1 process, 20.0 GB VRAM): 20480 MB pid 1 blender', 'one process')
    is(formatOutsideGpu(sum(512, 512)), 'outside GPU (2 processes, 1.0 GB VRAM): 512 MB pid 1 blender, 512 MB pid 2 blender', 'two')
    check(formatOutsideGpu(sum(...Array(10).fill(600))).endsWith('600 MB pid 5 blender, +5 more'), 'of ten, five and how many more')

    const one = { outsideVramPeakMb: 20480, outsideGpuCount: 1, outsideGpuLabels: ['blender'] }
    const note = (what) => `heavy: note: GPU work outside the queue ran during this job (peak ${what}) — it may have run short of VRAM, and timing may be noisy`
    is(outsideGpuNote(one), note('20.0 GB VRAM, 1 proc: blender'), 'a job\'s note')
    is(outsideGpuNote({ outsideVramPeakMb: 512, outsideGpuCount: 7, outsideGpuLabels: ['a', 'b', 'c d', 'd', 'e', 'f', 'g'] }), note('0.5 GB VRAM, 7 procs: a, b, process, d, e, +2 more'), 'of seven names five, each checked again')
    is([511, NaN, Infinity, null, undefined].map((mb) => outsideGpuNote({ ...one, outsideVramPeakMb: mb })), Array(5).fill(null), 'and none for less, or an old line')

    const vram = (freeMb) => ({ freeMb, totalMb: 24564, usedMb: 24564 - freeMb, utilPct: 99 }), advice = (...more) => submitVramAdvice('gpu', 5000, 2048, ...more)
    is(advice([], vram(600), sum(20480)), 'heavy: note: only 600 MB VRAM is free now — outside GPU (1 process, 20.0 GB VRAM): 20480 MB pid 1 blender; the first GPU job does not wait on VRAM: to wait for it, run node engine/heavy.ts wait-vram 7048 before submitting', 'a full card is told of')
    is(advice([{ cls: 'gpu', state: 'waiting' }, { cls: 'cpu', state: 'running' }], vram(7047), null), 'heavy: note: only 7047 MB VRAM is free now; the first GPU job does not wait on VRAM: to wait for it, run node engine/heavy.ts wait-vram 7048 before submitting', 'also with no program to name')
    is([advice([], vram(7048), null), advice([], null, null), advice([{ cls: 'gpu', state: 'running' }], vram(600), null), submitVramAdvice('cpu', 5000, 2048, [], vram(600), null), submitVramAdvice('gpu', NaN, 2048, [], vram(600), null)], Array(5).fill(null), 'not where it fits, is not known, a GPU job runs already, or for a CPU job')
    check(/want 25048 MB, more than the card's 24564 MB$/.test(submitVramAdvice('gpu', 23000, 2048, [], vram(600), null)), 'and a wait that could never end is not advised')

    is([formatWhere('/w/tree', '/w/tree'), formatWhere('/w/tree', '/w/tree/engine/sf'), formatWhere('/w/queue-checkout', '/home/me/.t3/worktrees/voxelwright/t3-aaa'), formatWhere('/w/tree', '/w/tree-2'), formatWhere('/w/tree', '/w'), formatWhere('/a/foo', '/a/foo/..cache/sub')], ['tree', 'tree/engine/sf', 't3-aaa', 'tree-2', 'w', 'foo/..cache/sub'], 'where a job is from is short, whichever checkout\'s heavy.ts took it')
  }
  {
    const is = (got, want, what) => check(isDeepStrictEqual(got, want), `${what} (${JSON.stringify(got)})`)
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const root = join(home, 'proc'), dir = join(home, '.village', 'heavy'), now = Date.now()
    const put = (pid, ppid, comm) => { mkdirSync(join(root, String(pid)), { recursive: true }); writeFileSync(join(root, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1`); writeFileSync(join(root, String(pid), 'comm'), `${comm}\n`) }
    put(5_000_001, 1, 'blender'); put(5_000_002, 1, 'CANARY app'); put(5_100_000, 1, 'peer'); put(5_100_001, 5_100_000, 'peer-page')
    mkdirSync(join(dir, 'tickets'), { recursive: true })
    const at = (worktree, cwd) => ({ worktree, cwd })
    writeFileSync(join(dir, 'tickets', 'peer.json'), JSON.stringify({ id: 'peer', kind: 'gpu', cls: 'gpu', label: 'peer', prio: 0, vramMb: 0, ramMb: 0, exclusive: false, alone: false, ...at('/w/queue-checkout', '/home/me/.t3/t3-aaa'), argv: ['true'], submitted: now - 100_000, state: 'running', started: now - 90_000, runner: { pid: process.pid, start: null }, jobPid: 5_100_000 }))
    const old = { kind: 'cpu', cls: 'cpu', ended: now, how: 'ok', code: 0, waitMs: 0, runMs: 1 }
    writeFileSync(join(dir, 'log.jsonl'), [{ id: 'a', label: 'away', ...at('/w/queue-checkout', '/x/t3-bbb') }, { id: 'b', label: 'in', ...at('/w/tree', '/w/tree/engine') }, { id: 'c', label: 'legacy', worktree: '/w/old' }, { id: 'd', label: 'older' }].map((e) => `${JSON.stringify({ ...old, ...e })}\n`).join(''))
    const apps = [5_000_001, 5_000_002, 5_100_000, 5_100_001].map((pid, i) => ({ pid, vramMb: 20_000 - i * 1000 }))
    const env = { ...baseEnv, VW_HEAVY_PROC: root, VW_HEAVY_VRAM_FREE_MB: '600', VW_HEAVY_GPU_UTIL: '99', VW_HEAVY_GPU_APPS: JSON.stringify(apps) }
    const text = heavy(env, ['status']), json = heavy(env, ['status', '--json']), lines = text.stdout.split('\n')
    check(lines.includes('outside GPU (2 processes, 38.1 GB VRAM): 20000 MB pid 5000001 blender, 19000 MB pid 5000002 process') && lines[0].includes('MB used (600 MB free), 99% util  RAM:') && text.stdout.split('% util').length === 2, `status names who outside the queue fills the card, and only of the whole card how busy it is (${lines.find((l) => l.startsWith('outside GPU'))})`)
    is(JSON.parse(json.stdout).outsideGpu, { totalMb: 39_000, count: 2, procs: [{ pid: 5_000_001, vramMb: 20_000, label: 'blender' }, { pid: 5_000_002, vramMb: 19_000, label: 'process' }] }, 'and status --json')
    check(!/CANARY/.test(text.out + json.out), 'neither with a name that is not plain')
    check(lines.some((l) => l.includes('  gpu peer  t3-aaa  ')) && !text.stdout.includes('../'), 'a job from another checkout has that one\'s name')
    is(['away', 'in', 'legacy', 'older'].map((n) => lines.find((l) => l.includes(`  cpu ${n}  `))?.split(`cpu ${n}  `)[1]), ['t3-bbb', 'tree', 'old', ''], 'and so have those of the log, old lines as they were')
    const none = heavy({ ...env, VW_HEAVY_GPU_APPS: 'null', VW_HEAVY_GPU_UTIL: '' }, ['status', '--json']), quiet = heavy({ ...env, VW_HEAVY_GPU_APPS: '', VW_HEAVY_GPU_UTIL: '' }, ['status'])
    check(JSON.parse(none.stdout).outsideGpu === null && !/outside GPU|% util/.test(quiet.stdout), 'with nothing known it is null, and with nobody there is no line')
  }

  // ── A GPU job's record says who else held the card. The card here is a script, so that it can change and be counted ──
  {
    const is = (got, want, what) => check(isDeepStrictEqual(got, want), `${what} (${JSON.stringify(got)})`)
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const root = join(home, 'proc'), bin = join(home, 'bin'), apps = join(home, 'apps.txt'), asked = join(home, 'asked.txt')
    mkdirSync(bin); mkdirSync(root)
    writeFileSync(join(bin, 'nvidia-smi'), `#!/bin/sh\necho "$1" >> '${asked}'\ncase "$1" in --query-gpu=*) echo '20000, 24564, 4564, 50';; *) cat '${apps}';; esac\n`, { mode: 0o755 })
    const env = { ...baseEnv, VW_HEAVY_PROC: root, PATH: `${bin}:${process.env.PATH}` }
    delete env.VW_HEAVY_VRAM_FREE_MB
    const put = `(pid, ppid, comm) => { const fs = require('node:fs'), d = ${JSON.stringify(root)} + '/' + pid; fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(d + '/comm', comm + '\\n'); fs.writeFileSync(d + '/stat', pid + ' (' + comm + ') S ' + ppid + ' ' + pid + ' ' + pid + ' 0 -1') }`
    spawnSync(process.execPath, ['-e', `const put = ${put}; put(5000001, 1, 'blender'); put(5000002, 1, 'CANARY key')`])
    writeFileSync(apps, '5000001, 9000\n')
    const fields = ['outsideVramPeakMb', 'outsideGpuCount', 'outsideGpuLabels'], gpuOf = (e) => Object.fromEntries(fields.filter((f) => f in (e ?? {})).map((f) => [f, e[f]]))
    // The job has a page in a group of its own on the card, which is not outside. Two others come after the first look.
    const body = `const put = ${put}; put(process.pid, process.ppid, 'node'); put(5000003, process.pid, 'page')
      setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(apps)}, '5000002, 20000\\n5000003, 3000\\n' + process.pid + ', 2000\\n5000001, 480\\n'), 1000); setTimeout(() => {}, 4500)`
    const { id } = submit(env, ['gpu', '--label', 'film', '--', process.execPath, '-e', body]), [e] = await logged(home, 1)
    is(gpuOf(e), { outsideVramPeakMb: 20_480, outsideGpuCount: 2, outsideGpuLabels: ['process', 'blender'] }, 'the most is kept, without what the job itself holds')
    const wait = heavy(env, ['wait', id]), text = heavy(env, ['overlap', id]), json = heavy(env, ['overlap', id, '--json'])
    const note = 'note: GPU work outside the queue ran during this job (peak 20.0 GB VRAM, 2 procs: process, blender) — it may have run short of VRAM, and timing may be noisy'
    check(wait.stdout.split('\n').includes(`heavy: ${note}`) && text.stdout.endsWith(`\n${note}\n`), `wait and overlap say so (${wait.stdout.trim().split('\n').at(-1)})`)
    const got = JSON.parse(json.stdout)
    is([got.outsideGpu, got.outsideGpuNote], [{ peakMb: 20_480, count: 2, labels: ['process', 'blender'] }, `heavy: ${note}`], 'and overlap --json')
    check(![JSON.stringify(e), wait.out, text.out, json.out].some((s) => s.includes('CANARY key')), 'none with a name that is not plain')

    writeFileSync(apps, '')
    const quiet = submit(env, ['gpu', '--label', 'quiet', '--', process.execPath, '-e', '0']), second = (await logged(home, 2)).find((o) => o.id === quiet.id), plain = JSON.parse(heavy(env, ['overlap', quiet.id, '--json']).stdout)
    is([second?.code, gpuOf(second), plain.outsideGpu, plain.outsideGpuNote], [0, {}, null, null], 'a job with the card to itself has nothing of it')
    // A page of the job that is there only while nvidia-smi answers: in /proc neither before nor after. Another program stays.
    const brief = join(home, 'brief'), page = join(root, '5000009'), was = join(home, 'was.txt')
    mkdirSync(brief)
    writeFileSync(join(brief, 'nvidia-smi'), `#!/bin/sh\ncase "$1" in --query-gpu=*) echo '20000, 24564, 4564, 50';; *) mkdir '${page}'; echo '5000009 (page) S 1 5000009 5000009 0 -1' > '${page}/stat'; cat '${page}/stat' >> '${was}'; rm -r '${page}'; printf '5000009, 1024\\n5000001, 600\\n';; esac\n`, { mode: 0o755 })
    const gone = submit({ ...env, PATH: `${brief}:${process.env.PATH}` }, ['gpu', '--label', 'brief', '--', process.execPath, '-e', '0']), passed = (await logged(home, 3)).find((o) => o.id === gone.id)
    is([existsSync(was), gpuOf(passed)], [true, { outsideVramPeakMb: 600, outsideGpuCount: 1, outsideGpuLabels: ['blender'] }], 'a process that came and went between the looks at /proc is not said to be outside, and one that stays is')
    writeFileSync(apps, '5000001, 9000\n'); rmSync(asked)
    const cpu = submit(env, ['cpu', '--label', 'cpu', '--', process.execPath, '-e', 'setTimeout(() => {}, 2500)']), third = (await logged(home, 4)).find((o) => o.id === cpu.id)
    is([third?.code, gpuOf(third), existsSync(asked)], [0, {}, false], 'and for a CPU job the card is not asked once')
  }

  // ── wait-vram: waits for GPU memory outside the queue. Two agents wrote that loop by hand in a day ──
  {
    const is = (got, want, what) => check(isDeepStrictEqual(got, want), `${what} (${JSON.stringify(got)})`)
    const { home, env } = fresh(); homes.push(home)
    const run = (seq, args, more) => heavy({ ...env, VW_HEAVY_VRAM_SEQ: seq, ...more }, ['wait-vram', ...args])
    const json = (r) => { const { waitedMs, ...rest } = JSON.parse(r.stdout); return [r.code, waitedMs >= 0, rest] }
    const none = { totalMb: 0, count: 0, procs: [] }, card = (freeMb) => ({ freeMb, totalMb: 24564, usedMb: 24564 - freeMb, utilPct: null })
    is(json(run('600,7000,7000,7000', ['6500', '--interval', '0.02', '--json'])), [0, true, { ok: true, timedOut: false, needMb: 6500, streak: 3, reached: 3, vram: card(7000), outsideGpu: none }], 'it is ready after three readings in a row')
    // (The reading it ends on tells how many it took.)
    is(json(run('7001,7002,600,7004,7005,7006,7007', ['6500', '--interval=0', '--streak=3', '--json']))[2].vram.freeMb, 7006, 'one below begins the count again')
    is(json(run('6499,6500', ['6500', '--interval', '0', '--streak', '1', '--json']))[2].vram.freeMb, 6500, 'just enough is enough')
    is(json(run('7000,x,7002,7003,7004', ['6500', '--interval', '0', '--json']))[2].vram.freeMb, 7004, 'a reading that fails begins it again too')
    is(json(run('7000,x', ['6500', '--interval', '0', '--json'])), [2, true, { ok: false, timedOut: false, needMb: 6500, streak: 3, reached: 0, vram: null, outsideGpu: null }], 'and three that fail end it')
    const apps = { VW_HEAVY_PROC: join(home, 'proc'), VW_HEAVY_GPU_APPS: '[{"pid":5000001,"vramMb":20480}]' }
    const late = run('600', ['6500', '--interval', '60', '--max', '0.3', '--json'], apps)
    is(json(late), [124, true, { ok: false, timedOut: true, needMb: 6500, streak: 3, reached: 0, vram: card(600), outsideGpu: { totalMb: 20480, count: 1, procs: [{ pid: 5_000_001, vramMb: 20480, label: 'process' }] } }], 'by --max it stops, however long the interval')
    check(late.stderr === '' && late.stdout.trim().split('\n').length === 1, 'with --json that is all it prints')
    const text = run('600', ['6500', '--interval', '0.02', '--max', '0.3'], apps), lines = text.stdout.trim().split('\n'), who = ' — outside GPU (1 process, 20.0 GB VRAM): 20480 MB pid 5000001 process'
    check(text.code === 124 && lines.length === 2 && lines[0] === `heavy: waiting for 6500 MB VRAM: 600 MB free, 0/3 readings${who}` && lines[1].startsWith('heavy: 600 MB VRAM free and not ready in time (needs 6500 MB, 0/3 readings) after ') && lines[1].endsWith(who), `in words it says who has the card, once in a while (${lines.join(' | ')})`)
    const ready = run('7000', ['6500', '--interval', '0', '--streak', '1'])
    check(ready.code === 0 && ready.stdout === 'heavy: 7000 MB VRAM free (needs 6500 MB, 1 reading) after 0 s\n', `and when it is ready (${ready.stdout.trim()})`)

    const bad = [[], ['x'], ['0'], ['-5'], [''], ['1e3'], ['Infinity'], ['5', '6'], ['5', '--streak', '0'], ['5', '--streak', '1.5'], ['5', '--streak', '-1'], ['5', '--streak'], ['5', '--interval', '-1'], ['5', '--interval', 'NaN'], ['5', '--interval='], ['5', '--max', '0'], ['5', '--max', 'Infinity'], ['5', '--max', '-1'], ['5', '--max', '1', '--max', '2'], ['5', '--nope'], ['99999']]
    const wrong = bad.filter((args) => { const r = run('7000', args); return r.code !== 2 || r.stdout !== '' || !r.stderr.startsWith('heavy wait-vram: ') })
    is(wrong, [], `${bad.length} wrong ways to ask are refused with 2, more than the card has among them`)
    const bare = { ...env, PATH: home }
    delete bare.VW_HEAVY_VRAM_FREE_MB
    const gone = heavy(bare, ['wait-vram', '5'])
    check(gone.code === 2 && gone.stdout === '' && /nvidia-smi does not say/.test(gone.stderr), `and so it is without nvidia-smi (${gone.stderr.trim()})`)
    // A card slower to answer than there is time: what it says then is too late, however much is free.
    const slow = join(home, 'slow')
    mkdirSync(slow)
    writeFileSync(join(slow, 'nvidia-smi'), `#!/bin/sh\ncase "$1" in --query-gpu=*) sleep 0.2; echo '1000, 24564, 23564, 0';; esac\n`, { mode: 0o755 })
    const tardy = heavy({ ...bare, PATH: `${slow}:${process.env.PATH}` }, ['wait-vram', '512', '--streak', '1', '--max', '.02', '--json'])
    is(json(tardy), [124, true, { ok: false, timedOut: true, needMb: 512, streak: 1, reached: 0, vram: { ...card(1000), utilPct: 0 }, outsideGpu: none }], 'a reading that came after --max does not make it ready')
    is(readdirSync(join(home, '.village')), [], 'nothing of the queue is made or touched by any of it')
  }

  // ── Who a stalled job holds back (#3004): a job that fit stood 18 minutes behind an [exclusive] one short of memory, the card idle ──
  {
    const at = 1_000_000_000, cfg = { overlap: true, gpuSlots: 3, cpuSlots: 2, vramHeadroomMb: 2048, ramHeadroomMb: 2048 }
    const job = (id, cls, state, more) => ({ id, cls, kind: cls, label: id, prio: 0, state, ramMb: 0, vramMb: 1536, exclusive: false, alone: false, submitted: at - 1000, ...(state === 'running' ? { started: at - 90_000 } : {}), ...more })
    const held = (id, live, ctx = {}, c = cfg) => blockedReadyBehind(live.find((t) => t.id === id), live, c, { now: at, heldRam: new Map(), ...ctx }).map((t) => t.id)
    const is = (got, want, what) => check(isDeepStrictEqual(got, want), `${what} (${JSON.stringify(got)})`)
    const free = (mb) => ({ ram: { freeMb: mb + 2048 } }), card = (freeMb) => ({ vram: { freeMb, totalMb: 24_564, usedMb: 24_564 - freeMb } })

    const puffs = job('3196-puffs-off', 'gpu', 'waiting', { exclusive: true, prio: -1, ramMb: 11_500 }), retest = job('3106-retest', 'gpu', 'waiting', { prio: -1, ramMb: 8500 })
    const field = [job('cpu1', 'cpu', 'running'), job('cpu2', 'cpu', 'running'), puffs, retest]
    check(ramBudget(field, cfg, free(9154).ram, at, new Map()).availableForNewMb === 9154, 'the line of that day has a budget of 9154 MB')
    is(held(puffs.id, field, { ...free(9154), ...card(20_000) }), ['3106-retest'], 'the [exclusive] job that does not fit holds back the one behind it that does')
    is(held(puffs.id, field, { ...free(4000), ...card(20_000) }), [], 'not one that has no main memory either')
    is(held(puffs.id, field, { ...free(12_000), ...card(20_000) }), [], 'nor does a job that is ready hold anybody back')
    is(held(puffs.id, field, { ...free(9154), ...card(20_000), legacyWaits: true }), [], 'nor one while a lane on flock goes first')
    is(held(puffs.id, field, { ...free(9154), ...card(20_000), gpuFree: false }), [], 'nor one with no GPU turn to be had')
    is([held('cpu1', field, free(9154)), held(retest.id, field, free(9154)), blockedReadyBehind(job('gone', 'gpu', 'waiting'), field, cfg, { now: at, ...free(9154) })], [[], [], []], 'nor one that runs, is last, or is not in the line')
    const beside = [job('gpu1', 'gpu', 'running'), puffs, retest]
    is([500, 20_000].map((mb) => held(puffs.id, beside, { ...free(9154), ...card(mb) })), [[], ['3106-retest']], 'with another on the card, one behind is ready only if the card has room')
    is(held(puffs.id, [...field, job('small', 'gpu', 'waiting', { ramMb: 600 }), job('big', 'gpu', 'waiting', { ramMb: 600 })], { ...free(9154), ...card(20_000) }), ['3106-retest', 'small'], 'of several, those that could start now together, in the order of the line')

    const timed = job('timed', 'cpu', 'waiting', { alone: true, exclusive: true })
    const quiet = [job('gpu1', 'gpu', 'running'), timed, job('page', 'gpu', 'waiting'), job('build', 'cpu', 'waiting')]
    is(held('timed', quiet, card(20_000)), ['page', 'build'], 'an [alone] CPU job holds back jobs of both classes')
    is(held('timed', quiet, card(500)), ['build'], 'but not a GPU job the card has no room for')

    const starved = (waited) => [job('gpu1', 'gpu', 'running'), job('big', 'cpu', 'waiting', { ramMb: 15_000, submitted: at - waited }), job('small', 'gpu', 'waiting', { ramMb: 3000 })]
    is([1000, 120_000, 120_001].map((ms) => held('big', starved(ms), { ...free(8000), ...card(20_000) })), [[], [], ['small']], 'one that waits for main memory lets others past for two minutes, then holds them back')
    const onCard = [job('gpu1', 'gpu', 'running'), job('ml', 'gpu', 'waiting', { vramMb: 9000, submitted: at - 121_000 }), job('small', 'gpu', 'waiting')]
    is(held('ml', onCard, card(5000)), ['small'], 'and so does one that waits for GPU memory')
  }

  // ── What submit says of a --ram on a label nobody has run ──
  {
    const at = 1_000_000_000, cfg = { overlap: true, gpuSlots: 3, cpuSlots: 2, vramHeadroomMb: 2048, ramHeadroomMb: 2048 }
    const is = (got, want, what) => check(got === want, `${what} (${got})`)
    const busy = [{ id: 'a', kind: 'cpu', cls: 'cpu', state: 'running', ramMb: 3000, submitted: at, started: at }], heldRam = new Map([['a', 1000]])
    // 11202 - 2048 - (3000 - 1000)
    const say = (mb, flags = {}, live = busy, kind = 'gpu', label = 'new', measured) => submitBudgetAdvice(kind, label, mb, flags, live, cfg, { freeMb: 11_202 }, at, heldRam, measured)
    const short = 'heavy: note: --ram 11500 MB exceeds current RAM budget (7154 MB available; gpu default is 5120 MB) — '
    is(say(11_500), `${short}this job will wait on main memory until running jobs finish or release RAM`, 'more than there is to give is told of')
    is(say(11_500, { exclusive: true }), `${short}this --exclusive job will wait on main memory and hold back later gpu jobs until it runs`, 'and whom an --exclusive job will hold back')
    is(say(11_500, { alone: true, exclusive: true }), `${short}this --alone job waits for running jobs to finish anyway and will hold back later jobs until it runs`, 'and that an --alone one waits for more than memory')
    is(say(11_500, {}, busy, 'gpu', 'new', true), `${short}this job will wait on main memory until running jobs finish or release RAM`, 'also of a label that was measured')
    is(say(7155)?.includes('exceeds'), true, 'one MB over the budget is over it')
    is(say(7154), null, 'all of the budget is not')
    const large = (mb, times, name = 'gpu new', fix = 'and auto-size from runs') => `heavy: note: --ram ${mb} MB for ${name} has no prior label history and is ${times}x the gpu default (5120 MB) — omit --ram to use the default ${fix}`
    is(say(11_500, {}, []), large(11_500, '2.2'), 'with nothing running it starts, and is only told that it asks for a lot')
    is(say(11_500, {}, [{ ...busy[0], state: 'waiting' }], 'gpu', ''), large(11_500, '2.2', 'gpu', '(add --label to auto-size from runs)'), 'so too where jobs only wait; without a label there are no runs to size it from')
    is(say(10_240, {}, []), large(10_240, '2.0'), 'twice the default is a lot')
    is(say(10_239, {}, []), null, 'less is not')
    is(say(11_500, {}, [], 'gpu', 'new', true), null, 'nor is anything once its label was measured')
    is(say(6144, {}, busy, 'cpu')?.includes('is 2.0x the cpu default (3072 MB)'), true, 'beside a running job, one that fits but asks for a lot is told that')
    is(submitBudgetAdvice('gpu', 'new', 11_500, {}, busy, cfg, null, at), large(11_500, '2.2'), 'and where main memory cannot be read')
    check([NaN, Infinity, 0, -1].every((mb) => say(mb) === null) && ['nope', 'toString'].every((kind) => say(11_500, {}, busy, kind) === null), 'nothing is said of no number or no kind')
  }

  // ── and status, wait and submit say both, over a line written by hand ──
  {
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const env = { ...baseEnv, VW_DATA_ROOT: join(home, '.village'), VW_HEAVY_RAM_FREE_MB: '11202' }, dir = join(home, '.village', 'heavy'), now = Date.now()
    mkdirSync(join(dir, 'tickets'), { recursive: true })
    const put = (id, cls, more) => writeFileSync(join(dir, 'tickets', `${id}.json`), JSON.stringify({ id, kind: cls, cls, label: id, prio: 0, vramMb: 0, ramMb: 0, exclusive: false, alone: false, worktree: home, cwd: home, argv: ['true'], submitted: now - 60_000, state: 'waiting', runner: { pid: process.pid, start: null }, ...more }))
    const running = { state: 'running', started: now - 50_000, turnAt: now - 50_000 }
    put('cpu-high', 'cpu', { ...running, prio: 1 }); put('cpu-low', 'cpu', { ...running, prio: -1 }); put('gpu-normal', 'gpu', running)
    put('puffs', 'gpu', { exclusive: true, prio: -1, ramMb: 11_500, submitted: now - 40_000 }); put('retest', 'gpu', { prio: -1, ramMb: 8500, submitted: now - 30_000 })
    const rows = (e) => heavy(e, ['status']).stdout.split('\n'), row = (list, id) => list.find((l) => new RegExp(`  (?:cpu|gpu) ${id}(?: \\[|  )`).test(l)) ?? ''
    const text = rows(env)
    check(row(text, 'cpu-high').endsWith('  prio high') && row(text, 'cpu-low').endsWith('  prio low') && row(text, 'gpu-normal') && !row(text, 'gpu-normal').includes('prio'), `status says the priority of a running job, unless it is normal (${row(text, 'cpu-low').trim()})`)
    check(row(text, 'puffs').endsWith('prio low — running gpu jobs to finish ([exclusive]): gpu gpu-normal; holding back ready: gpu retest') && !row(text, 'retest').includes('holding back'), `and whom a stalled job holds back (${row(text, 'puffs').trim()})`)
    const waiting = (e) => JSON.parse(heavy(e, ['status', '--json']).stdout).waiting.map((t) => [t.id, t.blockingReady])
    const list = waiting(env), none = waiting({ ...env, VW_HEAVY_RAM_FREE_MB: '6000' })
    check(isDeepStrictEqual(list, [['puffs', [{ id: 'retest', kind: 'gpu', label: 'retest', prio: -1 }]], ['retest', []]]), `status --json lists them (${JSON.stringify(list)})`)
    check(isDeepStrictEqual(none, [['puffs', []], ['retest', []]]), `and an empty list where nobody could start (${JSON.stringify(none)})`)
    const w = heavy(env, ['wait', 'puffs', '--max', '0.001'])
    check(w.code === 124 && w.out.includes('heavy: puffs still waiting (running gpu jobs to finish ([exclusive]): gpu gpu-normal; holding back ready: gpu retest); wait again'), `wait says it as it hands back (${w.out.trim()})`)

    // A waiting CPU job looks at the card only for the GPU jobs behind it. The card here is a script, to count that.
    for (const id of ['puffs', 'retest']) rmSync(join(dir, 'tickets', `${id}.json`))
    put('timed', 'cpu', { alone: true, exclusive: true, submitted: now - 40_000 })
    const bin = join(home, 'bin'), asked = join(home, 'asked.txt'), freeMb = join(home, 'free.txt')
    mkdirSync(bin)
    writeFileSync(join(bin, 'nvidia-smi'), `#!/bin/sh\necho asked >> '${asked}'\necho "$(cat '${freeMb}'), 24000, 1000"\n`, { mode: 0o755 })
    const real = { ...env, PATH: `${bin}:${process.env.PATH}` }
    delete real.VW_HEAVY_VRAM_FREE_MB
    const look = (mb) => {
      rmSync(asked, { force: true }); writeFileSync(freeMb, String(mb))
      const r = heavy(real, ['wait', 'timed', '--max', '0.001'])
      return { times: existsSync(asked) ? readFileSync(asked, 'utf8').trim().split('\n').length : 0, held: /holding back ready: ([^)]*)\)/.exec(r.out)?.[1] ?? null, ok: r.code === 124 && r.out.includes('running jobs to finish ([alone])') }
    }
    const alone = look(20_000)
    put('page', 'gpu', { vramMb: 1536, submitted: now - 30_000 })
    const seen = [alone, look(20_000), look(500)]
    check(isDeepStrictEqual(seen, [{ times: 0, held: null, ok: true }, { times: 1, held: 'gpu page', ok: true }, { times: 1, held: null, ok: true }]), `a CPU job's wait asks the card once if a GPU job waits behind it, else never, and believes it (${JSON.stringify(seen)})`)

    // (These wait behind the [alone] job and never run: each is cancelled.)
    const past = (label, peakRamMb) => JSON.stringify({ id: label, cls: 'cpu', kind: 'cpu', label, submitted: now, started: now, ended: now, waitMs: 0, runMs: 1, code: 0, how: 'ok', ramMb: 9000, peakRamMb }) + '\n'
    writeFileSync(join(dir, 'log.jsonl'), past('probe', 4200) + past('tight', 11_000))
    const say = (e, ...flags) => {
      const r = heavy(e, ['submit', 'cpu', ...flags, '--', 'true'])
      const job = JSON.parse(r.stdout)
      heavy(e, ['cancel', job.id])
      return { pure: isDeepStrictEqual(Object.keys(job), ['id', 'runnerPid', 'position', 'log']), err: r.stderr }
    }
    const roomy = { ...env, VW_HEAVY_RAM_FREE_MB: '64000' }
    const over = say(env, '--ram', '11500', '--exclusive', '--label', 'new'), lot = say(roomy, '--ram', '11500', '--label', 'new')
    check(over.pure && over.err === 'heavy: note: --ram 11500 MB exceeds current RAM budget (9154 MB available; cpu default is 3072 MB) — this --exclusive job will wait on main memory and hold back later cpu jobs until it runs\n', `submit says on stderr that there is not that much, and prints its job alone (${over.err.trim()})`)
    check(lot.pure && lot.err === 'heavy: note: --ram 11500 MB for cpu new has no prior label history and is 3.7x the cpu default (3072 MB) — omit --ram to use the default and auto-size from runs\n', `or that it is a lot for a new label (${lot.err.trim()})`)
    const known = say(env, '--ram', '11500', '--label', 'probe')
    check(known.pure && /^heavy: note: --ram 11500 MB for cpu probe is 2\.7x its recent peak \(4200 MB\);[^\n]*\n$/.test(known.err), `one note and no second where the label's runs already say it (${known.err.trim()})`)
    const silent = [say(roomy, '--ram', '11500', '--label', 'tight'), say(env, '--label', 'new')]
    check(silent.every((r) => r.pure && r.err === ''), 'and none where its runs took that much, or without --ram')
    const ended = await logged(home, 7)
    check(ended.length === 7 && ended.slice(2).every((e) => e.how.startsWith('cancelled')), `none of them ran (${ended.slice(2).map((e) => e.how).join()})`)
  }

  // ── A GPU job submitted to a full card starts all the same: submit says so, on stderr ──
  {
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const env = { ...baseEnv, VW_HEAVY_PROC: join(home, 'proc'), VW_HEAVY_VRAM_FREE_MB: '600', VW_HEAVY_GPU_UTIL: '99', VW_HEAVY_GPU_APPS: '[{"pid":5000001,"vramMb":20480}]' }, quick = ['--', process.execPath, '-e', '0']
    const told = heavy(env, ['submit', 'gpu', '--vram', '5000', ...quick])
    check(told.code === 0 && isDeepStrictEqual(Object.keys(JSON.parse(told.stdout)), ['id', 'runnerPid', 'position', 'log']), 'stdout is the job alone')
    check(told.stderr === 'heavy: note: only 600 MB VRAM is free now — outside GPU (1 process, 20.0 GB VRAM): 20480 MB pid 5000001 process; the first GPU job does not wait on VRAM: to wait for it, run node engine/heavy.ts wait-vram 7048 before submitting\n', `and the note on stderr (${told.stderr.trim()})`)
    await logged(home, 1)
    const own = heavy(env, ['submit', 'gpu', ...quick])
    check(own.stderr.includes('wait-vram 3584 '), 'without --vram it is what the kind takes')
    await logged(home, 2)
    const quiet = [heavy(env, ['submit', 'cpu', ...quick]), heavy({ ...env, VW_HEAVY_VRAM_FREE_MB: '7048' }, ['submit', 'gpu', '--vram', '5000', ...quick])]
    check(quiet.every((r) => r.code === 0 && r.stderr === '' && JSON.parse(r.stdout).id), 'nothing is said of a CPU job or where there is room')
    const done = await logged(home, 4)
    check(done.length === 4 && done.every((e) => e.code === 0), 'and all of them ran')
  }

  // ── ram.json as it is read: one reading for a decision and its numbers, and a null in it is not a missing one ──
  {
    const { home, env } = fresh(); homes.push(home)
    // In a process with a home of its own, as the files are found from it. Whoever asks what `rig` needs changes what it is seen to hold.
    const probe = `import { mkdirSync, writeFileSync } from 'node:fs'
      import { explainWait, mayStart, ramBudget } from ${JSON.stringify(new URL('../heavy.ts', import.meta.url).href)}
      const at = 1e9, cfg = { overlap: true, gpuSlots: 3, cpuSlots: 2, vramHeadroomMb: 2048, ramHeadroomMb: 2048 }, dir = process.env.HOME + '/.cache/vw-heavy/rig'
      mkdirSync(dir, { recursive: true })
      const say = (nowMb) => writeFileSync(dir + '/ram.json', JSON.stringify({ nowMb }))
      const job = (id, state, more) => ({ id, kind: 'gpu', cls: 'gpu', label: id, state, vramMb: 0, submitted: at - 1000, ...more })
      const next = job('next', 'waiting', { ramMb: 1000 }), ram = { freeMb: 6000 }
      say(null)
      const old = [job('rig', 'running', { ramMb: 9000, started: at - 61000 }), next]
      const nulled = { may: mayStart(next, old, cfg, true, null, at, ram), toCome: ramBudget(old, cfg, ram, at).reservedToComeMb }
      say(0)
      const moving = [Object.defineProperty(job('rig', 'running', { started: at - 1000 }), 'ramMb', { enumerable: true, get() { say(9000); return 9000 } }), next]
      const why = explainWait(next, moving, cfg, { now: at, ram })
      const given = explainWait(next, old, cfg, { now: at, ram, heldRam: new Map([['rig', 4000]]) })
      console.log(JSON.stringify({ nulled, why, given }))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { env, encoding: 'utf8', timeout: 60_000 })
    const got = r.status === 0 ? JSON.parse(r.stdout) : { nulled: r.stderr }
    check(got.nulled?.may === false && got.nulled.toCome === 9000, `a null reading keeps a job's memory reserved past the first minute (${JSON.stringify(got.nulled)})`)
    check(got.why === 'main memory (-5048 MB budget after 9000 MB reserved, needs 1000 MB)', `a reading that changes meanwhile does not contradict the reason (${got.why})`)
    check(got.given === 'main memory (-1048 MB budget after 5000 MB reserved, needs 1000 MB)', `and a reading given is the one used (${got.given})`)
  }

  // ── wait asks the card once, however slow it is to answer, and for a CPU job with no GPU job behind it never ──
  {
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const bin = join(home, 'bin'), asked = join(home, 'asked.txt'), tickets = join(home, '.village', 'heavy', 'tickets')
    mkdirSync(bin, { recursive: true }); mkdirSync(tickets, { recursive: true })
    writeFileSync(join(bin, 'nvidia-smi'), `#!/bin/sh\necho asked >> '${asked}'\nsleep 1\necho '1000, 24000, 23000'\n`, { mode: 0o755 })
    const env = { ...baseEnv, PATH: `${bin}:${process.env.PATH}` }
    delete env.VW_HEAVY_VRAM_FREE_MB
    for (const cls of ['gpu', 'cpu']) for (const [id, state] of [[`${cls}1`, 'running'], [`${cls}2`, 'waiting']]) {
      writeFileSync(join(tickets, `${id}.json`), JSON.stringify({ id, kind: cls, cls, label: id, prio: 0, vramMb: 1536, ramMb: cls === 'cpu' ? 99_000 : 0, exclusive: false, alone: false, worktree: home, cwd: home, argv: ['true'], submitted: Date.now() - (cls === 'gpu' ? 101_000 : 100_000) + Number(id.at(-1)), state, ...(state === 'running' ? { started: Date.now() - 90_000 } : {}), runner: { pid: process.pid, start: null } }))
    }
    const times = () => (existsSync(asked) ? readFileSync(asked, 'utf8').trim().split('\n').length : 0)
    const g = heavy(env, ['wait', 'gpu2', '--max', '1'])
    check(g.code === 124 && times() === 1 && (g.out.match(/GPU VRAM \(1000 MB free after reserve, needs 3584 MB\)/g) ?? []).length === 2, `the card was asked once for both lines of a GPU job's wait (${times()} times)`)
    rmSync(asked, { force: true })
    const c = heavy(env, ['wait', 'cpu2', '--max', '1'])
    check(c.code === 124 && times() === 0 && /still waiting \(main memory/.test(c.out), `and not at all for a CPU job (${times()} times)`)
  }

  // ── What a job took is measured with everything under it, whatever group that is in, and is its need the next time ──
  {
    const { home, env } = fresh(); homes.push(home)
    // As a browser is started: in a group of its own.
    const page = `const b=Buffer.alloc(300<<20,1);setTimeout(()=>b.length,5000)`
    const run = ['cpu', '--label', 'page', '--', process.execPath, '-e', `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(page)}],{detached:true,stdio:'ignore'}).on('exit',()=>process.exit(0))`]
    submit(env, run)
    const [e] = await logged(home, 1)
    check(e?.peakRamMb > 300 && e.peakRssMb < 300, `a child in a group of its own is counted (${e?.peakRamMb} MB, its own group alone ${e?.peakRssMb} MB)`)
    const again = submit(env, run), need = JSON.parse(readFileSync(join(home, '.village', 'heavy', 'tickets', `${again.id}.json`), 'utf8')).ramMb
    check(need === e?.peakRamMb, `and the next run of that label asks for it (${need} MB)`)
    await logged(home, 2)
    check(treeRamMb([process.pid]) > 10, 'this test counts itself')
  }

  // ── Two jobs that do not fit together run one after the other, with two slots free ──
  {
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const env = { ...baseEnv, ENGINE_TURNS: '4', VW_HEAVY_RAM_FREE_MB: '14000' }, file = join(home, 'ram.txt')
    submit(env, ['gpu', '--ram', '9000', '--label', 'rig', ...marker(file, 'rig', 1200)])
    await begun(file, 'rig')
    submit(env, ['gpu', '--ram', '9000', '--label', 'rig2', ...marker(file, 'rig2', 200)])
    submit(env, ['gpu', '--ram', '2000', '--label', 'small', ...marker(file, 'small', 200)])
    await logged(home, 3)
    const s = spans(file)
    check(s.rig2.start >= s.rig.end && s.small.start < s.rig.end, 'the second big job waited for memory and a small one ran beside the first')
  }

  // ── Memory reserved and never taken (#3004): 9000 MB for jobs of 4.2–4.7 GB kept the card idle, and nothing told who asked ──
  {
    const is = (got, want, what) => check(isDeepStrictEqual(got, want), `${what} (${JSON.stringify(got)})`)
    is(ramOverReserveAdvice(3047, 1000), null, '2047 MB unused is not worth a note')
    is(ramOverReserveAdvice(3048, 1000), { reservedMb: 3048, peakMb: 1000, unusedMb: 2048, suggestedMb: 1200, ramSource: null }, '2048 MB is')
    is(ramOverReserveAdvice(6228, 4180), null, 'but not where it is 1.49 times the peak')
    is(ramOverReserveAdvice(6144, 4096)?.unusedMb, 2048, 'and at 1.5 times it is')
    is(ramOverReserveAdvice(9000, 4390, 'flag'), { reservedMb: 9000, peakMb: 4390, unusedMb: 4610, suggestedMb: 5300, ramSource: 'flag' }, '9000 MB for a 4390 MB job is told 5300')
    is(ramOverReserveAdvice(6000, 1555, 'history'), { reservedMb: 6000, peakMb: 1555, unusedMb: 4445, suggestedMb: 1900, ramSource: 'history' }, '6000 MB for a 1555 MB job is told 1900')
    is([ramOverReserveAdvice(9900, 8947), ramOverReserveAdvice(9900, 7402)], [null, null], 'a real city run keeps its 9900 MB without a word')
    const none = [null, undefined, 0, -1, NaN, Infinity]
    check(none.every((n) => ramOverReserveAdvice(n, 1000) === null && ramOverReserveAdvice(9000, n) === null), 'nothing is said without both numbers')

    const run = (id, peakRamMb, more) => ({ id, kind: 'gpu', label: 'page', code: 0, how: 'ok', peakRamMb, ...more })
    const four = [run('a', 8000), run('b', 3000), run('c', 4200), run('d', 4000)]
    is(submitRamAdvice('gpu', 'page', 9000, four), { reservedMb: 9000, peakMb: 4200, unusedMb: 4800, suggestedMb: 5100, ramSource: 'flag', recentPeakMb: 4200, samples: 3 }, 'a --ram is held against the most of the last three runs')
    is(submitRamAdvice('gpu', 'page', 9000, four.slice(0, 3)), null, 'so one big run among them is enough to say nothing')
    const bad = [run('e', 100, { code: 1, how: 'failed' }), run('f', 100, { code: null, how: 'cancelled' }), run('g', 100, { code: 1 }), run('h', 100, { how: 'lost' }), run('i', null), run('j', 0)]
    is(submitRamAdvice('gpu', 'page', 9000, [...four, ...bad])?.recentPeakMb, 4200, 'failed, cancelled, lost and unmeasured runs do not count')
    is(submitRamAdvice('gpu', 'page', 9000, bad), null, 'nor do they alone make a history')
    is(submitRamAdvice('gpu', 'page', 9000, [run('a', 8000), run('b', 3000), run('c', 3000), run('c', 3000), run('c', 3000)]), null, 'a job logged three times is one of the three runs')
    is([submitRamAdvice('gpu', '', 9000, four.map((e) => ({ ...e, label: '' }))), submitRamAdvice('cpu', 'page', 9000, four), submitRamAdvice('gpu', 'pag', 9000, four)], [null, null, null], 'no label, another kind or another label has no history')
    check(none.every((n) => submitRamAdvice('gpu', 'page', n, four) === null), 'and no --ram, or none that is a number, gets no advice')
  }
  {
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const env = { ...baseEnv, VW_DATA_ROOT: join(home, '.village') }, dir = join(home, '.village', 'heavy'), logFile = join(dir, 'log.jsonl'), t0 = Date.now() - 1_000_000
    mkdirSync(dir, { recursive: true })
    const past = (id, ramMb, peakRamMb, more) => ({ id, cls: 'cpu', kind: 'cpu', label: id, submitted: t0, started: t0, ended: t0 + 1000, waitMs: 0, runMs: 1000, code: 0, how: 'ok', ramMb, peakRamMb, ...more })
    const write = (...jobs) => appendFileSync(logFile, jobs.map((e) => `${JSON.stringify(e)}\n`).join(''))
    // (`plain` is apart from `probe`, whose run just below may be logged, and so be its command's history, before the next is submitted.)
    write(past('probe', 9000, 4200), past('tight', 9900, 8947), past('plain', 9000, 4200))

    const quick = ['--', process.execPath, '-e', '0'], told = heavy(env, ['submit', 'cpu', '--ram', '9000', '--label', 'probe', ...quick])
    let job = null
    try { job = JSON.parse(told.stdout) } catch { /* said below */ }
    check(isDeepStrictEqual(Object.keys(job ?? {}), ['id', 'runnerPid', 'position', 'log']), `submit still prints its job alone on stdout (${told.stdout.trim()})`)
    check(told.stderr === 'heavy: note: --ram 9000 MB for cpu probe is 2.1x its recent peak (4200 MB); omit --ram to auto-size or pass --ram 5100\n', `and the note on stderr (${told.stderr.trim()})`)
    const quiet = [['--label', 'plain'], ['--label', 'new'], ['--ram', '9900', '--label', 'tight'], ['--ram', '6000', '--label', 'first']].map((flags) => heavy(env, ['submit', 'cpu', ...flags, ...quick]))
    check(quiet.every((r) => r.code === 0 && r.stderr === '' && JSON.parse(r.stdout).id), 'without --ram, near the peak (also far over the default), or under twice the default with no history, there is no note')
    await logged(home, 8)
    // (A ticket may go just after its log line: only a new one counts.)
    const files = () => [join(dir, 'tickets'), join(home, '.cache', 'vw-heavy')].flatMap((d) => readdirSync(d)), before = new Set(files())
    for (const mb of ['Infinity', '-Infinity', 'NaN', '-1', 'abc']) {
      const r = heavy(env, ['submit', 'cpu', `--ram=${mb}`, '--label', 'bad', ...quick])
      check(r.code === 1 && r.stdout === '' && /^heavy: --ram must be a non-negative number of MB, not "[^"]+"\n$/.test(r.stderr) && files().every((f) => before.has(f)) && log(home).length === 8, `--ram ${mb} is refused and queues nothing (${r.stderr.trim()})`)
    }
    const source = (r) => { const e = log(home).find((o) => o.id === JSON.parse(r.stdout).id); return `${e?.ramSource} ${e?.ramMb}` }
    const sources = [told, ...quiet].map(source).join()
    check(sources === 'flag 9000,history 4200,default 3072,flag 9900,flag 6000', `the log says where each reservation came from (${sources})`)
  }
  {
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const env = { ...baseEnv, VW_DATA_ROOT: join(home, '.village') }, dir = join(home, '.village', 'heavy'), t0 = Date.now() - 1_000_000
    mkdirSync(dir, { recursive: true })
    const past = (id, ramMb, peakRamMb, more) => ({ id, cls: 'cpu', kind: 'cpu', label: id, submitted: t0, started: t0, ended: t0 + 1000, waitMs: 0, runMs: 1000, code: 0, how: 'ok', ramMb, peakRamMb, ...more })
    const write = (jobs) => writeFileSync(join(dir, 'log.jsonl'), jobs.map((e) => `${JSON.stringify(e)}\n`).join(''))
    const legacy = past('legacy', 6000, 1555), tight = past('tight', 9900, 8947, { ramSource: 'flag' })
    write([
      past('flag', 9000, 4390, { ramSource: 'flag' }), past('bare', 9000, 4390, { ramSource: 'flag', label: '' }), past('history', 8000, 4000, { ramSource: 'history' }), past('unnamed', 8000, 4000, { ramSource: 'history', label: '' }),
      past('default', 3072, 700, { ramSource: 'default' }), past('guess', 3072, 700, { ramSource: 'default', label: '' }), legacy, tight, past('over', 1000, 1500, { ramSource: 'flag' }),
      past('failed', 9000, 100, { ramSource: 'flag', code: 3, how: 'failed' }), past('odd', 9000, 100, { ramSource: 'flag', how: 'cancelled' }),
    ])
    const note = (id) => heavy(env, ['wait', id]).stdout.trim().split('\n').slice(1).join('\n')
    for (const [id, want] of [
      ['flag', '9000 MB RAM (--ram), peaked at 4390 MB (4610 MB unused; omit --ram to auto-size or pass --ram 5300)'],
      ['bare', '9000 MB RAM (--ram), peaked at 4390 MB (4610 MB unused; pass --ram 5300)'],
      ['history', '8000 MB RAM (history), peaked at 4000 MB (4000 MB unused; from recent peaks of --label history; pass --ram 4800 or use a distinct --label if the workload changed)'],
      ['unnamed', '8000 MB RAM (history), peaked at 4000 MB (4000 MB unused; pass --ram 4800 or use a distinct --label if the workload changed)'],
      ['default', '3072 MB RAM, peaked at 700 MB (2372 MB unused; future runs with --label default auto-size from recent peaks, or pass --ram 900)'],
      ['guess', '3072 MB RAM, peaked at 700 MB (2372 MB unused; pass --ram 900 or a --label to auto-size)'],
      ['legacy', '6000 MB RAM, peaked at 1555 MB (4445 MB unused; future runs with --label legacy auto-size from recent peaks, or pass --ram 1900)'],
    ]) { const got = note(id); check(got === `heavy: note: reserved ${want}`, `wait says what ${id} reserved and did not take (${got})`) }
    check(['tight', 'over', 'failed', 'odd'].every((id) => note(id) === ''), 'and nothing of a job near or over its reservation, or one that failed or was cancelled')

    const stats = () => ({ json: JSON.parse(heavy(env, ['stats', '--json']).stdout).ram, text: heavy(env, ['stats']).stdout })
    write([past('flag', 9000, 4390, { ramSource: 'flag' }), past('history', 8000, 4000, { ramSource: 'history' }), past('default', 3072, 700, { ramSource: 'default' }), legacy, past('over', 1000, 1500, { ramSource: 'flag' })])
    const { json, text } = stats()
    check(json.overReservedTotalMb === 15_427 && json.explicitFlagOverReservedMb === 4610 && json.missingRamSource === 1, `stats adds up what was not taken, and what of it was asked for by --ram (${json.overReservedTotalMb}, ${json.explicitFlagOverReservedMb}, ${json.missingRamSource} without a source)`)
    check(json.topOverReserved.map((e) => `${e.id}:${e.ramSource}`).join() === 'flag:flag,legacy:null,history:history,default:default', 'with the source of each')
    check(text.includes('27072 MB reserved, 12145 MB summed peaks (4610 MB over-reserved via --ram)\n'), 'and says so in its text')
    const ends = ['flag', 'history', 'default', 'legacy'].map((id) => text.split('\n').find((l) => l.includes(` cpu ${id}  (`) && l.includes(' MB reserved, '))?.split('peak)')[1])
    check(isDeepStrictEqual(ends, [' [--ram]', ' [history]', ' [default]', '']), `each line has its tag, and an old record none (${JSON.stringify(ends)})`)
    write([legacy])
    const old = stats()
    check(old.json.explicitFlagOverReservedMb === 0 && old.json.missingRamSource === 1 && old.text.includes('6000 MB reserved, 1555 MB summed peaks\n') && old.text.trimEnd().endsWith('(6000 MB reserved, 1555 MB peak)'), 'the text for old logs is as it was')
  }

  // ── A label is often a ticket's, over many commands (#3004): a job is sized by runs of its own command, never another's ──
  {
    const is = (got, want, what) => check(isDeepStrictEqual(got, want), `${what} (${JSON.stringify(got)})`)
    for (const [want, ...commands] of [
      ['node engine/test/sf-map.mjs', ['node', 'engine/test/sf-map.mjs', '--dist', '/tmp/a'], [process.execPath, 'engine/test/sf-map.mjs', '--dist', '/tmp/b'], ['/usr/bin/node', '--import', './hook.mjs', '--max-old-space-size=4096', 'engine/test/sf-map.mjs', '-e', 'x'],
        ['node', '-r', './a.cjs', '--env_file', '.env', '--max-old-space-size', '4096', '--', 'engine/test/sf-map.mjs'], ['node', '--test', '--test-name-pattern', 'map', 'engine/test/sf-map.mjs'],
        ['env', '-i', '-u', 'HOME', '--chdir=/tmp', 'A=1', 'B=x=y', 'node', 'engine/test/sf-map.mjs'], ['env', '-C', '/tmp', '--', 'A=1', 'timeout', '-k', '15s', '--signal=TERM', '-v', '200s', 'nice', '-n', '10', 'nohup', 'node', 'engine/test/sf-map.mjs'],
        ['env', '-S', 'FOO=1 node engine/test/sf-map.mjs'], ['env', '--split-string=FOO=1 node engine/test/sf-map.mjs'], ['env', '-S', 'node engine/test/sf-map.mjs', '--dist', '/tmp/a'], ['env', '-i', '-Snode --test', 'engine/test/sf-map.mjs'], ['env', '--split-string', '-u HOME timeout 9 node', 'engine/test/sf-map.mjs', '--dist', '/tmp/b'],
        ['timeout', '--foreground', '--', '9', 'nice', '-19', 'nice', '--adjustment=5', '/usr/bin/env', 'node', 'engine/test/sf-map.mjs']],
      ['node /x/ferry.ts', ['node', '/x/ferry.ts'], ['env', '-S', 'FOO=1 node /x/ferry.ts']], ["env -S node -e 'a b'", ['env', '-S', "node -e 'a b'", '/tmp/a'], ['env', "--split-string=node -e 'a b'"]],
      ['node -e a()', ['node', '-e', 'a()'], ['node', '--input-type=module', '--eval=a()'], ['node', '--eval', 'a()', 'engine/test/sf-map.mjs']],
      ['node -e b()', ['node', '-e', 'b()']],
      ['node -p a()', ['node', '-p', 'a()'], ['node', '--print', 'a()'], ['node', '-pe', 'a()']],
      ['node --test', ['node', '--test']], ['node --run build', ['node', '--run', 'build']], ['node', ['node'], ['node', '--import']],
      ['npm --prefix engine run core', ['npm', '--prefix', 'engine', 'run', 'core'], ['npm', '--prefix=engine', '-s', 'run', '--silent', 'core', '--', '--lib'], ['npm', 'run', 'core', '--prefix', 'engine'], ['npm', '-C', 'engine', '--loglevel', 'warn', 'run', 'core']],
      ['npm --prefix engine run check', ['npm', '--prefix', 'engine', 'run', 'check', '--', '--changed']], ['npm --prefix services/site run check', ['npm', '--prefix', 'services/site', 'run', 'check']],
      ['npm run check', ['npm', 'run', 'check', '--', '--prefix', 'engine'], ['npm', '--no-audit', '--loglevel=warn', 'run', 'check']],
      ['npm --prefix services/deploy test', ['npm', '--prefix', 'services/deploy', 'test', 'one.mjs']], ['npm ci', ['npm', 'ci']], ['npm', ['npm'], ['npm', '--prefix']],
      ['pnpm --prefix kits run-script build', ['pnpm', '--dir', 'kits', 'run-script', 'build', '--dir', 'theirs']], ['pnpm run check', ['pnpm', '-w', 'run', 'check']], ['npm --workspace site run check', ['npm', '-w', 'site', 'run', 'check']], ['yarn --workspace site test', ['yarn', '--workspace', 'site', 'test']],
      ['cargo test', ['cargo', 'test', '--lib'], ['cargo', '+1.96', 'test', 'sky'], ['cargo', '-q', '--color', 'never', '--manifest-path', 'engine/core/Cargo.toml', '--config=x', 'test']], ['cargo clippy', ['cargo', 'clippy']], ['cargo', ['cargo'], ['cargo', '+1.96'], ['cargo', '--color']],
      ['bash script.sh', ['bash', 'script.sh', '-c'], ['/bin/bash', '-eu', '-o', 'pipefail', '+o', 'posix', '--', 'script.sh'], ['bash', '-euo', 'pipefail', '--norc', 'script.sh']],
      ['bash -c make a', ['bash', '-c', 'make a'], ['bash', '-lc', 'make a', '_', 'x'], ['bash', '-euo', 'pipefail', '-c', 'make a'], ['bash', '-c', '-e', 'make a']], ['bash -c make b', ['bash', '-ec', 'make b']], ['sh -c make a', ['sh', '-c', 'make a']], ['bash', ['bash', '-o']],
      ['python3 -m pytest', ['python3', '-m', 'pytest', '-q'], ['python3', '-um', 'pytest'], ['python3', '-mpytest']], ['python3 -c f()', ['python3', '-u', '-c', 'f()']], ['python a.py', ['python', '-W', 'ignore', '-X', 'dev', '-u', 'a.py', '-m', 'x']], ['python3', ['python3']],
      ['blender a.blend', ['/opt/blender', '-b', 'a.blend', '-P', 'x.py']], ['blender', ['blender', '-b']], ['run.sh', ['./run.sh']],
      [null, null, undefined, [], [''], ['env'], ['env', 'A=1'], ['env', '-u'], ['timeout'], ['timeout', '-k', '5'], ['timeout', '10'], ['nice', '-n'], ['nohup', '--'], ['env', '-S'], ['env', '-S', 'A=1'], [123], ['node', null], ['env', null, 'node', 'a.js'], ['npm', {}], 'node a.js'],
    ]) { const got = commands.map((c) => { try { return ramCommandKey(c) } catch (err) { return `${err}` } }); check(got.length > 0 && got.every((k) => k === want), `${want} is the key of its ${commands.length} command(s) (${JSON.stringify([...new Set(got)])})`) }

    let n = 0
    const ran = (argv, peakRamMb, more) => ({ id: `r${n++}`, kind: 'cpu', label: 'shared', code: 0, how: 'ok', peakRamMb, argv, ...more })
    const ferry = ['node', '/x/ferry.ts'], map = ['node', 'engine/test/sf-map.mjs', '--dist', '/tmp/a'], map2 = [...map.slice(0, 3), '/tmp/b'], cargo = ['cargo', 'test', '--lib'], core = ['npm', '--prefix', 'engine', 'run', 'core']
    const past = (log, argv, label = 'shared', kind = 'cpu') => ramHistoryMb(kind, label, log, argv)
    is([past([ran(ferry, 9000)], map), past([ran(ferry, 9000), ran(map, 450)], map2), past([ran(ferry, 9000), ran(map, 450)], ferry)], [null, 450, 9000], 'a small check is not sized by a big job of its label, nor the big job by it')
    const flushed = [ran(cargo, 6400), ran(core, 1800), ran(core, 1810), ran(core, 1790)]
    is([past(flushed, cargo), past(flushed, core)], [6400, 1810], 'three small runs do not push a big one of another command out')
    is(past([ran(map, 9000), ran(map, 1), ran(map, 2), ran(map, 3)], map2), 3, 'of its own only the last three count')
    const twice = ran(map, 500)
    is([past([ran(map, 2000), twice, twice, twice], map), past([ran(map, 2000), twice, twice, twice])], [2000, 2000], 'a job logged three times is one of the three runs')
    const old = [ran(undefined, 4200), ran(undefined, 100), ran(null, 200), ran([], 300)]
    is([past(old, map), past([...old, ran(ferry, 9000)], map), past([...old, ran(map, 450)], map)], [300, null, 450], 'lines with no command are asked only where no line has one')
    is([past(flushed), past(flushed, null), past(flushed, [])], [1810, 1810, 1810], 'without a command all runs of the label count, as before')
    is([past(flushed, ['env', 'A=1']), past(old, ['env', 'A=1']), submitRamAdvice('cpu', 'shared', 9000, flushed, ['env', 'A=1'])], [null, null, null], 'a command that cannot be told has no history, rather than that of the whole label')
    const viaS = (script) => ['env', '-S', `FOO=1 node ${script}`]
    is([past([ran(viaS('ferry.ts'), 9000)], viaS('sf-map.mjs')), past([ran(viaS('ferry.ts'), 9000), ran(viaS('sf-map.mjs'), 450)], viaS('sf-map.mjs'))], [null, 450], 'two commands in env -S are two')
    const broken = [ran([123], 9000), ran(['node', null], 9000), ran(['env', null, 'node', 'a.js'], 9000)], safe = (f) => { try { return f() } catch (err) { return `${err}` } }
    is([safe(() => past([ran(map, 450), ...broken], map)), safe(() => past([...old, ...broken], map)), safe(() => submitRamAdvice('cpu', 'shared', 9000, [ran(map, 450), ...broken], map)?.recentPeakMb)], [450, 300, 450], 'a broken line of the log is passed over')
    const mixed = [ran(undefined, 300), ran(ferry, 9000, { code: 1, how: 'failed' })]
    is([past(mixed, map), submitRamAdvice('cpu', 'shared', 9000, mixed, map)], [null, null], 'a failed run with a command also says that the label has commands, to both')
    is([past(flushed, cargo, ''), past(flushed.map((e) => ({ ...e, label: '' })), cargo, ''), past(flushed, cargo, 'other'), past(flushed, cargo, 'shared', 'gpu'), past([ran(map, null), ran(map, 0), ran(map, undefined)], map)], [null, null, null, null, null], 'no label, another label or kind, or unmeasured runs have no history')
    is(past([ran(map, 700, { code: 1, how: 'failed' })], map), 700, 'a failed run that was measured still sizes the next, as before')

    const small = [ran(map, 450), ran(map, 440)]
    is([submitRamAdvice('cpu', 'shared', 9000, small, ferry), submitRamAdvice('cpu', 'shared', 9000, small, map2)?.recentPeakMb, submitRamAdvice('cpu', 'shared', 9000, small)?.recentPeakMb], [null, 450, 450], 'a --ram is held against runs of its own command, and without one against all')
    is(submitRamAdvice('cpu', 'shared', 9000, [...small, ran(ferry, 10, { code: 1, how: 'failed' }), ran(ferry, 4000)], ferry)?.recentPeakMb, 4000, 'and only the good ones')
    is(submitRamAdvice('cpu', 'shared', 9000, old, map)?.recentPeakMb, 300, 'or, where no line has a command, against those')
  }
  {
    // The same through `submit`, by what the log says each job reserved. The history is written, the jobs do nothing.
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const env = { ...baseEnv, VW_DATA_ROOT: join(home, '.village'), PATH: `${join(home, 'bin')}:${process.env.PATH}` }, dir = join(home, '.village', 'heavy'), t0 = Date.now() - 1_000_000
    for (const d of [dir, join(home, 'bin')]) mkdirSync(d, { recursive: true })
    for (const tool of ['cargo', 'npm']) writeFileSync(join(home, 'bin', tool), '#!/bin/sh\n', { mode: 0o755 })
    const ferry = join(home, 'ferry.ts'), map = join(home, 'sf-map.mjs')
    for (const f of [ferry, map]) writeFileSync(f, '')
    let n = 0
    const write = (kind, argv, ...peaks) => { for (const peakRamMb of peaks) appendFileSync(join(dir, 'log.jsonl'), `${JSON.stringify({ id: `past-${n++}`, cls: kind, kind, label: 'shared', argv, submitted: t0, started: t0, ended: t0 + 1000, waitMs: 0, runMs: 1000, code: 0, how: 'ok', ramMb: 5120, peakRamMb })}\n`) }
    const reserved = async (kind, argv, flags = []) => {
      const r = heavy(env, ['submit', kind, '--label', 'shared', ...flags, '--', ...argv]), { id } = JSON.parse(r.stdout)
      const e = (await logged(home, n + 1)).find((o) => o.id === id)
      n++
      return { got: `${e?.ramSource} ${e?.ramMb}`, err: r.stderr }
    }
    const expect = async (want, what, ...job) => { const { got } = await reserved(...job); check(got === want, `${what} (${got})`) }
    write('gpu', [process.execPath, ferry], 9000)
    await expect('default 5120', 'a small check after a 9000 MB job of its label has its kind\'s guess', 'gpu', [process.execPath, map, '--dist', '/tmp/a'])
    write('gpu', ['node', map, '--dist', '/tmp/a'], 450)
    // (The job above may itself have been measured, at the few MB of an empty script: 450 is the most either way.)
    await expect('history 450', 'and then its own peak, whatever its options', 'gpu', [process.execPath, map, '--dist', '/tmp/b'])
    write('cpu', ['cargo', 'test', '--lib'], 6400)
    write('cpu', ['npm', '--prefix', 'engine', 'run', 'core'], 1800, 1800, 1800)
    await expect('history 6400', 'a build keeps its 6400 MB after three small runs of another command', 'cpu', ['cargo', 'test', '--lib'])

    write('cpu', ['node', map], 450)
    const big = await reserved('cpu', [process.execPath, ferry], ['--ram', '9000'])
    check(big.got === 'flag 9000' && big.err === 'heavy: note: --ram 9000 MB for cpu shared has no prior label history and is 2.9x the cpu default (3072 MB) — omit --ram to use the default and auto-size from runs\n', `a --ram for a command not seen yet is a lot for its kind, not for another command's peak (${big.err.trim()})`)
    const again = await reserved('cpu', [process.execPath, map], ['--ram', '9000'])
    check(again.err === 'heavy: note: --ram 9000 MB for cpu shared is 20.0x its recent peak (450 MB); omit --ram to auto-size or pass --ram 600\n', `and for one seen before it is held against its own (${again.err.trim()})`)
  }

  // ── --exclusive is of its own class; --alone is of the whole queue, for what is timed (#2017: a build ran beside one) ──
  for (const [flag, cls] of [['--exclusive', 'gpu'], ['--alone', 'gpu'], ['--alone', 'cpu']]) {
    const { home, env: baseEnv } = fresh(); homes.push(home)
    const env = { ...baseEnv, ENGINE_TURNS: '4', VW_HEAVY_VRAM_FREE_MB: '20000' }, other = cls === 'gpu' ? 'cpu' : 'gpu'
    const file = join(home, 'alone.txt')
    submit(env, [other, '--label', 'before', ...marker(file, 'before', 1500)])
    await begun(file, 'before')
    submit(env, [cls, flag, '--label', 'timed', ...marker(file, 'timed', 1500)])
    if (flag === '--exclusive') await begun(file, 'timed')
    submit(env, [other, '--label', 'after', ...marker(file, 'after', 200)])
    // Every job takes the lock to run, whatever it thinks of the line: that of a timed one is not to be shared.
    await begun(file, 'timed')
    const shared = spawnSync('flock', ['-s', '-n', join(home, '.village', 'heavy.lock'), 'true']).status === 0
    check(shared === (flag === '--exclusive'), `the lock of an ${flag} ${cls} job ${flag === '--alone' ? 'keeps out a job that decided to start all the same' : 'is shared'}`)
    await logged(home, 3)
    const s = spans(file)
    if (flag === '--exclusive') check(s.timed.start < s.before.end && s.after.start < s.timed.end, 'an --exclusive GPU job does not hold CPU jobs back')
    else check(s.timed.start >= s.before.end && s.after.start >= s.timed.end, `an --alone ${cls} job has no ${other} job beside it, before or after it in line`)
  }
} finally {
  for (const h of homes) rmSync(h, { recursive: true, force: true })
}

if (failures.length) { console.error(`heavy-queue: ${failures.length} failed`); process.exit(1) }
console.log('heavy-queue: all passed')
