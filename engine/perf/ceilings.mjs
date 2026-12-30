#!/usr/bin/env node
// Automated Counterfactual Pareto Ceiling Scanner CLI & reusable ESM library (#2862).
//
// Offline fuse mode:
//   node engine/perf/ceilings.mjs fuse [--isa file] [--frame file ...] [--autopsy file]
//                                      [--mem file] [--tape file] [--targets jsonOrFile]
//                                      [--out dir] [--json]
//
// Active live scan mode:
//   node engine/perf/ceilings.mjs scan [--isa] [--isa-pass all|marchVis|marchShade|taa|puffs]
//                                      [--frame-vis] [--frame-shade] [--view clay-wide] [--iters 32]
//                                      [--autopsy <traceDir>] [--symbols <file>]
//                                      [--mem <timelineJson>] [--tape <tape> --wasm <wasm>]
//                                      [--targets jsonOrFile] [--out dir] [--json]

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DEFAULT_TARGETS, formatCeilings, fuseCeilings } from './ceilings-lib.mjs'

export { DEFAULT_TARGETS, formatCeilings, fuseCeilings }

const USAGE = `Usage:
  node engine/perf/ceilings.mjs fuse [--isa <file>] [--frame <file> ...] [--autopsy <file>]
                                     [--mem <file>] [--tape <file>] [--targets <json|file>]
                                     [--out <dir>] [--json]

  node engine/perf/ceilings.mjs scan [--isa] [--isa-pass <all|marchVis|marchShade|taa|puffs>]
                                     [--frame-vis] [--frame-shade] [--view <clay-wide|clay-calm|tower>] [--iters <32>]
                                     [--autopsy <traceDirOrCaptureJson>] [--symbols <file>]
                                     [--mem <timelineOrReportJson>]
                                     [--tape <tape> --wasm <core.wasm>]
                                     [--targets <json|file>] [--out <dir>] [--json]

Examples:
  node engine/perf/ceilings.mjs scan --isa --json
  node engine/perf/ceilings.mjs scan --isa --frame-vis --frame-shade --view clay-wide --out /tmp/ceilings
  node engine/perf/ceilings.mjs fuse --isa isa.json --frame vis.json --frame shade.json --autopsy autopsy.json --mem mem.json --tape tape.json`

function readJsonFile(filePath, label) {
  const abs = resolve(filePath)
  if (!existsSync(abs)) {
    throw new Error(`${label} file not found: ${abs}`)
  }
  let text
  try {
    text = readFileSync(abs, 'utf8')
  } catch (err) {
    throw new Error(`cannot read ${label} file ${abs}: ${err.message}`)
  }
  try {
    return JSON.parse(text)
  } catch (err) {
    throw new Error(`${label} file ${abs} is not valid JSON: ${err.message}`)
  }
}

function parseTargetsArg(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'object') return raw
  const trimmed = String(raw).trim()
  if (!trimmed) throw new Error('--targets cannot be empty (pass a JSON object or path to a .json file)')
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed)
    } catch (err) {
      throw new Error(`invalid --targets JSON: ${err.message}`)
    }
  }
  return readJsonFile(trimmed, '--targets')
}

function writeOutDir(outDir, report) {
  const absOut = resolve(outDir)
  mkdirSync(absOut, { recursive: true })
  writeFileSync(join(absOut, 'ceilings.json'), JSON.stringify(report, null, 2) + '\n')
  writeFileSync(join(absOut, 'ceilings.md'), formatCeilings(report) + '\n')
  return absOut
}

function runFrameLabAblate({ pass, preset, view = 'clay-wide', iters = 32 }) {
  const script = fileURLToPath(new URL('./frame-lab.mjs', import.meta.url))
  const args = [script, 'ablate', '--pass', pass, '--preset', preset, '--view', view, '--iters', String(iters), '--json']
  const res = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  if (res.error) throw new Error(`failed to run frame-lab.mjs for ${pass}: ${res.error.message}`)
  if (res.status !== 0) {
    throw new Error(`frame-lab.mjs ablate --pass ${pass} failed (exit ${res.status ?? 'signal'})`)
  }
  try {
    return JSON.parse(res.stdout)
  } catch (err) {
    throw new Error(`frame-lab.mjs --pass ${pass} returned non-JSON stdout: ${err.message}`)
  }
}

/**
 * Active scan runner: executes selected Wave 1 Perf Lab tools, fuses their artifacts into
 * a unified counterfactual Pareto frontier, and optionally writes `ceilings.json` + `ceilings.md`.
 */
export async function scanCeilings(options = {}) {
  const hasAny = Boolean(
    options.isa ||
    options.frameVis ||
    options.frameShade ||
    options.autopsy ||
    options.mem ||
    options.tape,
  )
  if (!hasAny) {
    throw new Error(
      'scanCeilings requires at least one source (--isa, --frame-vis, --frame-shade, --autopsy <dir>, --mem <json>, or --tape <tape> --wasm <wasm>).',
    )
  }
  if (options.tape && !options.wasm) {
    throw new Error('scanCeilings --tape requires --wasm <core.wasm>')
  }

  const t0 = performance.now()
  const targets = parseTargetsArg(options.targets)
  const view = options.view ?? 'clay-wide'
  const iters = options.iters !== undefined ? Number(options.iters) : 32
  if (!Number.isInteger(iters) || iters < 2 || iters % 2 !== 0) {
    throw new Error(`--iters must be an even integer >= 2, got ${JSON.stringify(options.iters)}`)
  }

  const collected = {}
  const sources = []

  if (options.isa) {
    const passName = options.isaPass ?? 'all'
    const { inspectEnginePass } = await import('./shader-isa.mjs')
    collected.isa = await inspectEnginePass(passName)
    sources.push(`isa:${passName}`)
  }

  const frameAblations = []
  if (options.frameVis) {
    frameAblations.push(runFrameLabAblate({ pass: 'march-vis', preset: 'vis-lobes', view, iters }))
    sources.push(`frame:march-vis(${view})`)
  }
  if (options.frameShade) {
    frameAblations.push(runFrameLabAblate({ pass: 'march-shade', preset: 'shade-flags', view, iters }))
    sources.push(`frame:march-shade(${view})`)
  }
  if (frameAblations.length) collected.frameAblations = frameAblations

  if (options.autopsy) {
    const { runAutopsy } = await import('./autopsy.mjs')
    collected.autopsy = runAutopsy({
      input: options.autopsy,
      symbols: options.symbols ?? null,
      wasm: options.autopsyWasm ?? null,
    })
    sources.push(`autopsy:${options.autopsy}`)
  }

  if (options.mem) {
    const parsed = readJsonFile(options.mem, '--mem')
    if (parsed?.schema === 'vw-mem-ledger/v1' || parsed?.analysis?.schema === 'vw-mem-ledger/v1') {
      collected.memLedger = parsed
    } else {
      const { analyzeTimeline } = await import('./mem-ledger.mjs')
      collected.memLedger = analyzeTimeline(parsed)
    }
    sources.push(`mem:${options.mem}`)
  }

  if (options.tape) {
    const { readTape, runTape } = await import('./tape-lib.mjs')
    const tape = await readTape(options.tape)
    collected.tape = await runTape(tape, {
      wasm: resolve(options.wasm),
      reps: options.reps ?? 1,
      warmup: options.warmup ?? 1,
    })
    sources.push(`tape:${options.tape}`)
  }

  const report = fuseCeilings({ ...collected, targets, thresholds: options.thresholds })
  const durationMs = Math.round((performance.now() - t0) * 10) / 10
  const absOut = options.out ? resolve(options.out) : null
  const result = {
    ...report,
    scanMeta: { durationMs, sources, outDir: absOut },
  }
  if (absOut) writeOutDir(absOut, result)
  return result
}

/** Parses CLI arguments for `ceilings.mjs`. */
export function parseCliArgs(argv) {
  const [cmd, ...rest] = argv
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    return { command: 'help' }
  }
  if (cmd !== 'fuse' && cmd !== 'scan') {
    const err = new Error(`unknown command ${JSON.stringify(cmd)}; expected "fuse", "scan", or "help"`)
    err.exitCode = 2
    throw err
  }

  if (cmd === 'fuse') {
    let parsed
    try {
      parsed = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: false,
        options: {
          isa: { type: 'string' },
          frame: { type: 'string', multiple: true, default: [] },
          autopsy: { type: 'string' },
          mem: { type: 'string' },
          tape: { type: 'string' },
          targets: { type: 'string' },
          out: { type: 'string' },
          json: { type: 'boolean', default: false },
          help: { type: 'boolean', short: 'h', default: false },
        },
      })
    } catch (err) {
      err.exitCode = 2
      throw err
    }
    if (parsed.values.help) return { command: 'help' }
    return { command: 'fuse', opts: parsed.values }
  }

  let parsed
  try {
    parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        isa: { type: 'boolean', default: false },
        'isa-pass': { type: 'string' },
        'frame-vis': { type: 'boolean', default: false },
        'frame-shade': { type: 'boolean', default: false },
        view: { type: 'string' },
        iters: { type: 'string' },
        autopsy: { type: 'string' },
        symbols: { type: 'string' },
        mem: { type: 'string' },
        tape: { type: 'string' },
        wasm: { type: 'string' },
        targets: { type: 'string' },
        out: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })
  } catch (err) {
    err.exitCode = 2
    throw err
  }
  if (parsed.values.help) return { command: 'help' }
  return { command: 'scan', opts: parsed.values }
}

async function main() {
  const { command, opts } = parseCliArgs(process.argv.slice(2))
  if (command === 'help') {
    process.stdout.write(USAGE + '\n')
    return
  }

  let report
  if (command === 'fuse') {
    const input = {
      targets: parseTargetsArg(opts.targets),
    }
    if (opts.isa) input.isa = readJsonFile(opts.isa, '--isa')
    if (opts.frame.length) input.frameAblations = opts.frame.map((f, i) => readJsonFile(f, `--frame[${i}]`))
    if (opts.autopsy) input.autopsy = readJsonFile(opts.autopsy, '--autopsy')
    if (opts.mem) input.memLedger = readJsonFile(opts.mem, '--mem')
    if (opts.tape) input.tape = readJsonFile(opts.tape, '--tape')
    report = fuseCeilings(input)
    if (opts.out) writeOutDir(opts.out, report)
  } else {
    report = await scanCeilings({
      isa: opts.isa,
      isaPass: opts['isa-pass'],
      frameVis: opts['frame-vis'],
      frameShade: opts['frame-shade'],
      view: opts.view,
      iters: opts.iters !== undefined ? Number(opts.iters) : undefined,
      autopsy: opts.autopsy,
      symbols: opts.symbols,
      mem: opts.mem,
      tape: opts.tape,
      wasm: opts.wasm,
      targets: opts.targets,
      out: opts.out,
    })
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else {
    process.stdout.write(formatCeilings(report) + '\n')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`ceilings: ${err.message}\n`)
    process.exit(err.exitCode ?? 1)
  })
}
