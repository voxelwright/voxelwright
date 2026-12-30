#!/usr/bin/env node
// One command for a statistically judged A/B on the GPU (#2862). Each capture is its own `heavy.mjs gpu --alone` job
// running the unmodified play gate; the rules and the verdict are ab-lib.mjs. Do not wrap this file in heavy.mjs or a
// lock: its captures would then wait for the job that is waiting for them.
//
//   node engine/perf/ab.mjs run --base <dist|url> --cand <dist|url> --preset <name> [--pairs 3] [--max-attempts 6]
//                               [--metric <name>] [--original <scoreboard.json>] [--out <dir>] [--dry-run] [--json]
//   node engine/perf/ab.mjs judge <matched.json> [--preset <name>] [--metric <name>] [--original <scoreboard.json>]
//                               [--out <dir>] [--json]
//   node engine/perf/ab.mjs presets [--json]
//
// A dist is a built SF folder (node sf/build.mjs --fast --out <dir>), judged as it was built. Exit of run and judge:
// 0 SHIP, 1 REJECT, 2 INCONCLUSIVE, 64 bad usage.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRESETS, buildPairs, buildScoreboard, captureArgs, getMetric, getPreset, isUrl, judgePairedSeries, schedule } from './ab-lib.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const EXIT = { SHIP: 0, REJECT: 1, INCONCLUSIVE: 2 }
const USAGE_EXIT = 64
const FLAGS = { run: ['base', 'cand', 'preset', 'pairs', 'max-attempts', 'metric', 'original', 'out', 'dry-run', 'json'], judge: ['preset', 'metric', 'original', 'out', 'json'], presets: ['json'] }
const SWITCHES = ['dry-run', 'json']
const USAGE = `usage:
  node engine/perf/ab.mjs run --base <dist|url> --cand <dist|url> --preset <name> [--pairs 3] [--max-attempts 6] [--metric <name>] [--original <scoreboard.json>] [--out <dir>] [--dry-run] [--json]
  node engine/perf/ab.mjs judge <matched.json> [--preset <name>] [--metric <name>] [--original <scoreboard.json>] [--out <dir>] [--json]
  node engine/perf/ab.mjs presets [--json]
presets: ${Object.keys(PRESETS).join(', ')}`

class UsageError extends Error {}

export function parseArgs(argv) {
  const [command, ...rest] = argv
  if (!Object.hasOwn(FLAGS, command ?? '')) throw new UsageError(command ? `unknown command "${command}"` : 'no command')
  const opts = {}, args = []
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) { args.push(rest[i]); continue }
    const name = rest[i].slice(2)
    if (!FLAGS[command].includes(name)) throw new UsageError(`${command} has no flag --${name}`)
    if (SWITCHES.includes(name)) { opts[name] = true; continue }
    const value = rest[++i]
    if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} needs a value`)
    opts[name] = value
  }
  return { command, opts, args }
}

const count = (value, fallback, name) => {
  const n = Number(value ?? fallback)
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`--${name} is a whole number from 1, not "${value}"`)
  return n
}

/** The exact command of one capture: the queue runs it with nothing else on the machine's heavy queue. */
export function heavyCommand(preset, source, jsonFile) {
  const [script, ...args] = captureArgs(preset, source, jsonFile)
  return [process.execPath, 'engine/heavy.mjs', 'gpu', '--alone', '--label', `ab-${preset.name}`, '--', process.execPath, `engine/${script}`, ...args]
}

export function plan({ preset, base, cand, out, attempts }) {
  return schedule(attempts).map(({ attempt, order, sides }) => ({
    attempt, order,
    runs: sides.map((side) => {
      const file = join(out, `${String(attempt).padStart(2, '0')}-${side}.json`)
      return { side, file, command: heavyCommand(preset, side === 'base' ? base : cand, file) }
    }),
  }))
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
/** A capture cut short is no capture. */
const readCapture = (file) => { try { return readJson(file) } catch { return null } }
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`)

/** A matched.json's runs, judged again from their captures where those are still there. */
function loadRows(matched, folder) {
  return matched.pairs.map((row) => {
    const load = (run) => {
      if (!run) return run
      if (run.capture !== undefined || !run.file) return run
      const file = resolve(folder, run.file), capture = existsSync(file) ? readCapture(file) : null
      return capture ? { ...run, capture } : run
    }
    return { pair: row.pair, order: row.order, base: load(row.base), cand: load(row.cand) }
  })
}

function score({ preset, rows, base, cand, metric, original, out }) {
  const pairs = buildPairs(rows, preset, { metric })
  const judgement = judgePairedSeries(pairs, preset, { metric })
  const board = buildScoreboard({ preset, pairs, judgement, base, cand, original: original ? readJson(resolve(original)) : null })
  if (out) {
    mkdirSync(out, { recursive: true })
    writeJson(join(out, 'scoreboard.json'), board.json)
    writeFileSync(join(out, 'scoreboard.md'), board.md)
  }
  return { pairs, judgement, board }
}

/** Runs captures until `pairs` of them count or `maxAttempts` are spent, keeping matched.json current after each. */
export function runSeries({ preset, base, cand, metric = preset.metric, pairs, maxAttempts, out, run }) {
  mkdirSync(out, { recursive: true })
  const rows = []
  const matched = { preset: preset.name, metric, base, cand, pairs: [] }
  for (const attempt of plan({ preset, base, cand, out, attempts: maxAttempts })) {
    const row = { pair: attempt.attempt, order: attempt.order }
    for (const { side, file, command } of attempt.runs) {
      rmSync(file, { force: true })
      const exitCode = run(command, { attempt: attempt.attempt, side, file })
      row[side] = { file: relative(out, file), exitCode, capture: existsSync(file) ? readCapture(file) : null }
    }
    rows.push(row)
    const judged = buildPairs(rows, preset, { metric })
    matched.pairs = judged.map((x) => ({ pair: x.pair, order: x.order, base: x.base, cand: x.cand, valid: x.valid, exclusionReasons: x.exclusionReasons }))
    writeJson(join(out, 'matched.json'), matched)
    if (judged.filter((x) => x.valid).length >= pairs) break
  }
  return { rows, matched }
}

function printResult(result, json) {
  if (json) { console.log(JSON.stringify(result, null, 2)); return }
  console.log(`${result.verdict}: ${result.reasons.join('; ')}`)
  console.log(`next: ${result.recommendedNextAction}`)
  console.log(`${result.validPairs} valid pairs, ${result.excludedPairs.length} excluded${result.out ? `; scoreboard in ${result.out}` : ''}`)
}

const summaryOf = ({ judgement, board }, out) => ({ preset: board.json.preset, verdict: judgement.verdict, metric: judgement.metric, reasons: judgement.reasons, recommendedNextAction: judgement.recommendedNextAction, validPairs: judgement.validPairs, excludedPairs: board.json.excludedPairs, rows: board.json.rows, out: out ?? null })

export function main(argv) {
  if (!argv.length || argv[0] === '--help' || argv[0] === 'help') { console.log(USAGE); return 0 }
  const { command, opts, args } = parseArgs(argv)
  if (command === 'presets') {
    if (opts.json) console.log(JSON.stringify(Object.values(PRESETS), null, 2))
    else for (const p of Object.values(PRESETS)) console.log(`${p.name.padEnd(16)} ${p.description}\n${' '.repeat(17)}engine/${p.script} ${p.args.join(' ')}\n${' '.repeat(17)}${p.metric}, target ${p.target.text}`)
    return 0
  }
  if (opts.metric) getMetric(opts.metric)

  if (command === 'judge') {
    if (args.length !== 1) throw new UsageError('judge takes one matched.json')
    const file = resolve(args[0]), matched = readJson(file)
    const preset = getPreset(opts.preset ?? matched.preset)
    const out = opts.out ? resolve(opts.out) : null
    const scored = score({ preset, rows: loadRows(matched, dirname(file)), base: matched.base, cand: matched.cand, metric: opts.metric ?? matched.metric ?? preset.metric, original: opts.original, out })
    printResult(summaryOf(scored, out), opts.json)
    return EXIT[scored.judgement.verdict]
  }

  for (const name of ['base', 'cand', 'preset']) if (!opts[name]) throw new UsageError(`run needs --${name}`)
  if (args.length) throw new UsageError(`run takes no "${args[0]}"`)
  const preset = getPreset(opts.preset), metric = opts.metric ?? preset.metric
  const pairs = count(opts.pairs, 3, 'pairs'), maxAttempts = count(opts['max-attempts'], Math.max(6, pairs), 'max-attempts')
  if (maxAttempts < pairs) throw new UsageError(`--max-attempts ${maxAttempts} cannot give --pairs ${pairs}`)
  const [base, cand] = [opts.base, opts.cand].map((s) => (isUrl(s) ? s : resolve(s)))
  const out = resolve(opts.out ?? join(homedir(), '.cache', 'vw-ab', `${preset.name}-${new Date().toISOString().replace(/[:.]/g, '-')}`))

  if (opts['dry-run']) {
    const dry = { dryRun: true, preset: preset.name, metric, base, cand, pairs, maxAttempts, out, attempts: plan({ preset, base, cand, out, attempts: maxAttempts }) }
    if (opts.json) console.log(JSON.stringify(dry, null, 2))
    else for (const a of dry.attempts) for (const r of a.runs) console.log(`${a.attempt} ${a.order} ${r.side}: ${r.command.join(' ')}`)
    return 0
  }

  if (process.env.VW_HEAVY_JOB) throw new UsageError('do not run ab.mjs inside heavy.mjs: it queues each capture itself')
  for (const source of [base, cand]) if (!isUrl(source) && !existsSync(join(source, 'sf', 'index.html'))) throw new UsageError(`${source} is no built SF folder (no sf/index.html)`)
  if (opts.original && !existsSync(resolve(opts.original))) throw new UsageError(`--original ${opts.original} is not there`)
  if (existsSync(join(out, 'matched.json'))) throw new UsageError(`${out} already holds a series: give a new --out, or judge its matched.json`)

  // The captures' own output goes to stderr, so stdout is the result alone.
  const run = (command, { attempt, side }) => {
    console.error(`ab: attempt ${attempt}, ${side}: ${command.slice(1).join(' ')}`)
    const done = spawnSync(command[0], command.slice(1), { cwd: ROOT, stdio: ['ignore', 2, 2] })
    return done.status ?? 1
  }
  const { rows } = runSeries({ preset, base, cand, metric, pairs, maxAttempts, out, run })
  const scored = score({ preset, rows, base, cand, metric, original: opts.original, out })
  printResult(summaryOf(scored, out), opts.json)
  return EXIT[scored.judgement.verdict]
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) } catch (error) {
    console.error(`ab: ${error.message}`)
    if (error instanceof UsageError) console.error(USAGE)
    process.exitCode = USAGE_EXIT
  }
}
