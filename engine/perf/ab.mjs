#!/usr/bin/env node
// One command for a statistically judged A/B on the GPU (#2862). Each capture is its own `heavy.mjs gpu --alone` job
// running the unmodified play gate; the rules and the verdict are ab-lib.mjs. Do not wrap this file in heavy.mjs or a
// lock: its captures would then wait for the job that is waiting for them.
//
//   node engine/perf/ab.mjs run --base <dist|url> --cand <dist|url> --preset <name> [--pairs 3] [--max-attempts 6]
//                               [--metric <name>] [--original <scoreboard.json>] [--out <dir>] [--dry-run] [--allow-dev-wasm]
//                               [--verbose|-v] [--json]
//   node engine/perf/ab.mjs judge <dir|matched.json> [--preset <name>] [--metric <name>] [--original <scoreboard.json>]
//                               [--out <dir>] [--verbose|-v] [--json]
//   node engine/perf/ab.mjs presets [name...] [--verbose|-v] [--json]
//
// A dist is a built SF folder (node engine/sf/build.ts --fast --out <dir>), judged as it was built. Its core must be a
// release build (dist-guard.mjs): `run` refuses any other unless `--allow-dev-wasm` is given. Exit of run and judge:
// 0 SHIP, 1 REJECT, 2 INCONCLUSIVE, 64 bad usage.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RELEASE_BUILD, devCoreProblem } from './dist-guard.mjs'
import { METRICS, PRESETS, buildPairs, buildScoreboard, captureArgs, getMetric, getPreset, isUrl, judgePairedSeries, schedule } from './ab-lib.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const EXIT = { SHIP: 0, REJECT: 1, INCONCLUSIVE: 2 }
const USAGE_EXIT = 64
const FLAGS = { run: ['base', 'cand', 'preset', 'pairs', 'max-attempts', 'metric', 'original', 'out', 'dry-run', 'allow-dev-wasm', 'json', 'verbose'], judge: ['preset', 'metric', 'original', 'out', 'json', 'verbose'], presets: ['json', 'verbose'] }
const SWITCHES = ['dry-run', 'allow-dev-wasm', 'json', 'verbose']
const USAGE = `usage:
  node engine/perf/ab.mjs run --base <dist|url> --cand <dist|url> --preset <name> [--pairs 3] [--max-attempts 6] [--metric <name>] [--original <scoreboard.json>] [--out <dir>] [--dry-run] [--allow-dev-wasm] [--verbose|-v] [--json]
  node engine/perf/ab.mjs judge <dir|matched.json> [--preset <name>] [--metric <name>] [--original <scoreboard.json>] [--out <dir>] [--verbose|-v] [--json]
  node engine/perf/ab.mjs presets [name...] [--verbose|-v] [--json]
<dir> is a series folder: judge reads its matched.json. --verbose on run and judge prints the scoreboard with each
capture's duration, impact wall time, peak JS heap and alerts.
presets: ${Object.keys(PRESETS).join(', ')}
metrics: ${Object.keys(METRICS).join(', ')}
A --base or --cand is an http(s) URL or a built SF folder: node engine/sf/build.ts --fast --out <dir>
A folder's core.wasm must be a release build: ${RELEASE_BUILD}
--allow-dev-wasm measures another build anyway; its timings are not the game's.`
const BUILD = 'node engine/sf/build.ts --fast --out <dir>'

class UsageError extends Error {}

export function parseArgs(argv) {
  const [command, ...rest] = argv
  if (!Object.hasOwn(FLAGS, command ?? '')) throw new UsageError(command ? `unknown command "${command}"` : 'no command')
  const opts = {}, args = []
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '-h') { opts.help = true; continue }
    if (rest[i] === '-v' || rest[i].startsWith('-v=')) {
      if (!FLAGS[command].includes('verbose')) throw new UsageError(`${command} has no flag -v`)
      if (rest[i] !== '-v') throw new UsageError(`-v takes no value, not "${rest[i].slice(3)}"`)
      opts.verbose = true
      continue
    }
    if (!rest[i].startsWith('--')) { args.push(rest[i]); continue }
    const [, name, given] = /^--([^=]*)(?:=([\s\S]*))?$/.exec(rest[i])
    if (name === 'help') { opts.help = true; continue }
    if (!FLAGS[command].includes(name)) throw new UsageError(`${command} has no flag --${name}`)
    if (SWITCHES.includes(name)) {
      if (given !== undefined) throw new UsageError(`--${name} takes no value, not "${given}"`)
      opts[name] = true
      continue
    }
    const value = given ?? rest[++i]
    if (!value || (given === undefined && value.startsWith('--'))) throw new UsageError(`--${name} needs a value: --${name} <value> or --${name}=<value>`)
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
/** A file the command line names: missing or not JSON is the caller's to fix. */
function readGiven(file, what, next) {
  if (!existsSync(file)) throw new UsageError(`${what} ${file} is not there: ${next}`)
  try { return readJson(file) } catch (error) { throw new UsageError(`${what} ${file} is not JSON (${error.message}): ${next}`) }
}
function readMatched(file) {
  const next = 'give the matched.json of a series: node engine/perf/ab.mjs run --base <dist> --cand <dist> --preset <name> --out <dir>'
  const matched = readGiven(file, 'matched.json', next)
  if (!Array.isArray(matched?.pairs)) throw new UsageError(`matched.json ${file} has pairs of type ${typeof matched?.pairs}, not an array: ${next}`)
  return matched
}
const readOriginal = (file) => {
  if (!file) return null
  const next = 'give an earlier scoreboard.json, with its rows array'
  const original = readGiven(resolve(file), '--original', next)
  if (!Array.isArray(original?.rows)) throw new UsageError(`--original ${resolve(file)} has rows of type ${typeof original?.rows}, not an array: ${next}`)
  return original
}
/** The preset and metric asked for, checked before anything is queued. */
function choose(presetName, metricName, fallback) {
  let preset, metric
  try {
    preset = getPreset(presetName)
    metric = metricName ?? fallback ?? preset.metric
    getMetric(metric)
  } catch (error) { throw new UsageError(`${error.message}\nlist the presets: node engine/perf/ab.mjs presets`) }
  const memory = preset.script.endsWith('demolition-memory.mjs')
  if (memory !== (metric === 'peakMiB')) throw new UsageError(`${preset.name} does not measure ${metric}: ${memory ? 'its metric is peakMiB' : 'peakMiB is measured by --preset phone-tower'}`)
  return { preset, metric }
}
/** A --base or --cand: a URL as given, or a built folder's absolute path. */
function source(flag, given, preset, mustExist) {
  if (isUrl(given)) {
    if (!URL.canParse(given)) throw new UsageError(`${flag} "${given}" is not a URL: give http(s)://<host>/, or a built folder: ${BUILD}`)
    if (preset.script.endsWith('demolition-memory.mjs')) throw new UsageError(`${flag} "${given}": ${preset.name} reads a built folder, not a URL: ${BUILD}`)
    return given
  }
  const dir = resolve(given)
  if (mustExist && !existsSync(join(dir, 'sf', 'index.html'))) throw new UsageError(`${flag} "${given}" is not a built SF folder (expected ${join(dir, 'sf', 'index.html')}, or an http(s) URL): build one: ${BUILD}`)
  return dir
}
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

function score({ preset, rows, base, cand, metric, original = null, out, verbose = false }) {
  const pairs = buildPairs(rows, preset, { metric })
  const judgement = judgePairedSeries(pairs, preset, { metric })
  const board = buildScoreboard({ preset, pairs, judgement, base, cand, original, verbose })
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

/** `board` is given for --verbose: its table goes after the summary, or its captures into the JSON. */
function printResult(summary, json, board = null) {
  const result = board && json ? { ...summary, captures: board.json.captures } : summary
  if (json) { console.log(JSON.stringify(result, null, 2)); return }
  console.log(`${result.verdict}: ${result.reasons.join('; ')}`)
  console.log(`next: ${result.recommendedNextAction}`)
  console.log(`${result.validPairs} valid pairs, ${result.excludedPairs.length} excluded${result.out ? `; scoreboard in ${result.out}` : ''}`)
  if (board) console.log(`\n${board.md.trimEnd()}`)
}

const summaryOf = ({ judgement, board }, out) => ({ preset: board.json.preset, verdict: judgement.verdict, metric: judgement.metric, reasons: judgement.reasons, recommendedNextAction: judgement.recommendedNextAction, validPairs: judgement.validPairs, excludedPairs: board.json.excludedPairs, rows: board.json.rows, out: out ?? null })

function formatPresetValidity(p) {
  const v = p.validity, parts = [`minPairs ${p.minPairs}`]
  if (v.profile) parts.push(`profile ${v.profile}`)
  if (v.route) {
    const bounds = []
    if (v.minDistanceM !== null) bounds.push(`min ${v.minDistanceM} m`)
    if (v.maxDistanceDriftM !== null) bounds.push(`drift <=${v.maxDistanceDriftM} m`)
    if (v.maxBlockedS !== null) bounds.push(`blocked <=${v.maxBlockedS} s`)
    parts.push(`route ${v.route}${bounds.length ? ` (${bounds.join(', ')})` : ''}`)
  }
  if (v.scene) parts.push(`scene ${v.scene}`)
  if (v.rockets) parts.push(`${v.rockets} rockets`)
  if (v.fixedScale) parts.push('fixed scale 1 (no shedding)')
  if (v.exclusiveGpu) parts.push('exclusive GPU')
  return parts.join(', ')
}

function formatPresetVerbose(p) {
  const pad = ' '.repeat(17)
  const [script, ...captureRest] = captureArgs(p, '<dist>', '<out.json>')
  return [
    `${p.name.padEnd(16)} ${p.description}`,
    `${pad}metric:   ${p.metric}, target ${p.target.text}`,
    `${pad}runner:   node engine/${script} ${captureRest.join(' ')}`,
    `${pad}validity: ${formatPresetValidity(p)}`,
  ].join('\n')
}

export function main(argv) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') { console.log(USAGE); return 0 }
  const { command, opts, args } = parseArgs(argv)
  if (opts.help) { console.log(USAGE); return 0 }
  if (command === 'presets') {
    const selected = args.length
      ? args.map((name) => {
          if (name.startsWith('-')) throw new UsageError(`unknown flag "${name}"`)
          try { return getPreset(name) } catch (error) { throw new UsageError(error.message) }
        })
      : Object.values(PRESETS)
    if (opts.json) console.log(JSON.stringify(selected, null, 2))
    else if (opts.verbose) for (const p of selected) console.log(formatPresetVerbose(p))
    else for (const p of selected) console.log(`${p.name.padEnd(16)} ${p.description}\n${' '.repeat(17)}engine/${p.script} ${p.args.join(' ')}\n${' '.repeat(17)}${p.metric}, target ${p.target.text}`)
    return 0
  }

  if (command === 'judge') {
    if (args.length !== 1) throw new UsageError(`judge takes one series folder or matched.json, not ${args.length} arguments`)
    const given = resolve(args[0]), file = statSync(given, { throwIfNoEntry: false })?.isDirectory() ? join(given, 'matched.json') : given
    const matched = readMatched(file)
    // The series' own metric holds for its own preset; under another preset that preset's is judged.
    const { preset, metric } = choose(opts.preset ?? matched.preset, opts.metric, opts.preset && opts.preset !== matched.preset ? null : matched.metric)
    const out = opts.out ? resolve(opts.out) : null
    const scored = score({ preset, rows: loadRows(matched, dirname(file)), base: matched.base, cand: matched.cand, metric, original: readOriginal(opts.original), out, verbose: opts.verbose })
    printResult(summaryOf(scored, out), opts.json, opts.verbose ? scored.board : null)
    return EXIT[scored.judgement.verdict]
  }

  for (const name of ['base', 'cand', 'preset']) if (!opts[name]) throw new UsageError(`run needs --${name}`)
  if (args.length) throw new UsageError(`run takes no "${args[0]}"`)
  const { preset, metric } = choose(opts.preset, opts.metric)
  const pairs = count(opts.pairs, 3, 'pairs'), maxAttempts = count(opts['max-attempts'], Math.max(6, pairs), 'max-attempts')
  if (pairs < preset.minPairs) throw new UsageError(`--pairs ${pairs} can never give a verdict: ${preset.name} needs --pairs ${preset.minPairs} or more`)
  if (maxAttempts < pairs) throw new UsageError(`--max-attempts ${maxAttempts} cannot give --pairs ${pairs}`)
  const [base, cand] = ['base', 'cand'].map((side) => source(`--${side}`, opts[side], preset, !opts['dry-run']))
  const out = resolve(opts.out ?? join(homedir(), '.cache', 'vw-ab', `${preset.name}-${new Date().toISOString().replace(/[:.]/g, '-')}`))

  if (opts['dry-run']) {
    const dry = { dryRun: true, preset: preset.name, metric, base, cand, pairs, maxAttempts, out, attempts: plan({ preset, base, cand, out, attempts: maxAttempts }) }
    if (opts.json) console.log(JSON.stringify(dry, null, 2))
    else for (const a of dry.attempts) for (const r of a.runs) console.log(`${a.attempt} ${a.order} ${r.side}: ${r.command.join(' ')}`)
    return 0
  }

  if (process.env.VW_HEAVY_JOB) throw new UsageError('do not run ab.mjs inside heavy.mjs: it queues each capture itself')
  const devCores = [['--base', base], ['--cand', cand]].flatMap(([flag, dist]) => {
    const problem = isUrl(dist) ? null : devCoreProblem(dist)
    return problem ? [`${flag} ${problem}`] : []
  })
  if (devCores.length && !opts['allow-dev-wasm']) throw new UsageError(`${devCores.join('\n')}\n(--allow-dev-wasm measures it anyway)`)
  for (const problem of devCores) console.error(`ab: warning: ${problem}`)
  const original = readOriginal(opts.original)
  if (existsSync(join(out, 'matched.json'))) throw new UsageError(`${out} already holds a series: give a new --out, or judge its matched.json`)

  // The captures' own output goes to stderr, so stdout is the result alone.
  const run = (command, { attempt, side }) => {
    console.error(`ab: attempt ${attempt}, ${side}: ${command.slice(1).join(' ')}`)
    const done = spawnSync(command[0], command.slice(1), { cwd: ROOT, stdio: ['ignore', 2, 2] })
    return done.status ?? 1
  }
  const { rows } = runSeries({ preset, base, cand, metric, pairs, maxAttempts, out, run })
  const scored = score({ preset, rows, base, cand, metric, original, out, verbose: opts.verbose })
  printResult(summaryOf(scored, out), opts.json, opts.verbose ? scored.board : null)
  return EXIT[scored.judgement.verdict]
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) } catch (error) {
    console.error(`ab: ${error.message}`)
    if (error instanceof UsageError) console.error(USAGE)
    process.exitCode = USAGE_EXIT
  }
}
