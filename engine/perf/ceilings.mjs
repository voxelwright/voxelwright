#!/usr/bin/env node
// Automated Counterfactual Pareto Ceiling Scanner CLI & reusable ESM library (#2862).
//
// Offline fuse mode:
//   node engine/perf/ceilings.mjs fuse [--isa file] [--frame file ...] [--autopsy file]
//                                      [--mem file] [--tape file] [--targets jsonOrFile]
//                                      [--out dir] [--json]
//
// Active live scan mode:
//   node engine/perf/ceilings.mjs scan [--isa] [--isa-pass all|<pass of shader-isa.mjs>]
//                                      [--frame-vis] [--frame-shade] [--view clay-wide] [--size <WxH>] [--dist <dir>] [--iters 32]
//                                      [--autopsy <traceDir>] [--symbols <file>]
//                                      [--mem <timelineJson>] [--tape <tape> --wasm <wasm>]
//                                      [--targets jsonOrFile] [--out dir] [--json]

import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DEFAULT_TARGETS, formatCeilings, fuseCeilings, mergeTargets, mergeThresholds } from './ceilings-lib.mjs'
import { CORE_ENGINE_PASSES, ENGINE_PASSES } from './shader-isa.mjs'

export { DEFAULT_TARGETS, formatCeilings, fuseCeilings }

const VALID_VIEWS = new Set(['clay-calm', 'clay-wide', 'tower'])
const VALID_ISA_PASSES = new Set(['all', ...ENGINE_PASSES])

const USAGE = `Usage:
  node engine/perf/ceilings.mjs fuse [--isa <file>] [--frame <file> ...] [--autopsy <file>]
                                     [--mem <file>] [--tape <file>] [--targets <json|file>]
                                     [--out <dir>] [--json]

  node engine/perf/ceilings.mjs scan [--isa] [--isa-pass <all|PASS>]
                                     [--frame-vis] [--frame-shade] [--view <clay-wide|clay-calm|tower>] [--size <WxH>] [--dist <dir>] [--iters <32>]
                                     [--autopsy <traceDirOrCaptureJson>] [--symbols <file>]
                                     [--mem <timelineOrReportJson>]
                                     [--tape <tape> --wasm <core.wasm>]
                                     [--targets <json|file>] [--out <dir>] [--json]

Examples:
  node engine/perf/ceilings.mjs scan --isa --json
  node engine/perf/ceilings.mjs scan --isa --frame-vis --frame-shade --view clay-wide --out /tmp/ceilings
  node engine/perf/ceilings.mjs fuse --isa isa.json --frame vis.json --frame shade.json --autopsy autopsy.json --mem mem.json --tape tape.json

--isa-pass PASS is one of ${ENGINE_PASSES.join(', ')}.
The default, all, is ${CORE_ENGINE_PASSES.join(', ')}.

Note: --out expects a directory (writes ceilings.json, ceilings.md, and raw-*.json inside it), not a file path.`

const OUT_FILE_EXT_RE = /\.(json|md|txt)$/i
const TRAILING_OUT_FILE_EXTS_RE = /(?:\.(?:json|md|txt))+$/i

/**
 * Validates that `--out` is a directory path before any GPU work runs or directories are created.
 * Rejects empty/whitespace paths, existing non-directories, and non-existent paths with file
 * extensions (`.json`, `.md`, `.txt`). Existing directories (even legacy ones ending in `.json`)
 * are allowed. Throws an Error with `exitCode = 2` on invalid values.
 */
export function validateOutDir(out) {
  if (typeof out !== 'string' || !out.trim()) {
    const err = new Error('--out requires a non-empty directory path (ceilings writes ceilings.json, ceilings.md, and raw-*.json inside it)')
    err.exitCode = 2
    throw err
  }
  const abs = resolve(out)
  if (existsSync(abs)) {
    if (!statSync(abs).isDirectory()) {
      const err = new Error(`--out expects a directory (ceilings writes ceilings.json, ceilings.md, and raw-*.json inside it), not an existing file: ${abs}`)
      err.exitCode = 2
      throw err
    }
    return abs
  }
  const base = basename(abs)
  if (OUT_FILE_EXT_RE.test(base)) {
    const strippedBase = base.replace(TRAILING_OUT_FILE_EXTS_RE, '').trim()
    const normInput = normalize(out).replace(/[\\/]+$/, '')
    const parent = normInput && normInput !== '.' && normInput !== '..' ? dirname(normInput) : dirname(abs)
    const leaf = strippedBase && strippedBase !== '.' && strippedBase !== '..' ? strippedBase : 'ceilings'
    let suggested = parent === '.' ? leaf : join(parent, leaf)
    const absSuggested = resolve(suggested)
    if (existsSync(absSuggested) && !statSync(absSuggested).isDirectory()) {
      suggested = parent === '.' ? `${leaf}-dir` : join(parent, `${leaf}-dir`)
    }
    const err = new Error(
      `--out expects a directory (ceilings writes ceilings.json, ceilings.md, and raw-*.json inside it), not a file path "${out}". Pass e.g. --out "${suggested}"`,
    )
    err.exitCode = 2
    throw err
  }
  return abs
}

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

function writeJsonAtomic(filePath, data) {
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n')
}

function writeOutDir(outDir, report) {
  const absOut = resolve(outDir)
  mkdirSync(absOut, { recursive: true })
  writeJsonAtomic(join(absOut, 'ceilings.json'), report)
  writeFileSync(join(absOut, 'ceilings.md'), formatCeilings(report) + '\n')
  return absOut
}

export function buildFrameLabAblateArgs({ pass, preset, view = 'clay-wide', iters = 32, size, dist }) {
  const script = fileURLToPath(new URL('./frame-lab.mjs', import.meta.url))
  const args = [script, 'ablate', '--pass', pass, '--preset', preset, '--view', view, '--iters', String(iters)]
  if (size) args.push('--size', String(size))
  if (dist) args.push('--dist', resolve(dist))
  args.push('--json')
  return args
}

function runFrameLabAblate({ pass, preset, view = 'clay-wide', iters = 32, size, dist, spawn = nodeSpawn }) {
  const args = buildFrameLabAblateArgs({ pass, preset, view, iters, size, dist })

  return new Promise((resolveOut, rejectOut) => {
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'inherit'],
    })

    const chunks = []
    let bytes = 0
    const MAX_BYTES = 32 * 1024 * 1024
    let settled = false

    const onSigInt = () => { try { child.kill('SIGINT') } catch {} }
    const onSigTerm = () => { try { child.kill('SIGTERM') } catch {} }
    const cleanup = () => {
      process.off('SIGINT', onSigInt)
      process.off('SIGTERM', onSigTerm)
    }
    process.on('SIGINT', onSigInt)
    process.on('SIGTERM', onSigTerm)

    child.stdout?.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes <= MAX_BYTES) chunks.push(chunk)
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      rejectOut(new Error(`failed to run frame-lab.mjs for ${pass}: ${err.message}`))
    })

    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      cleanup()
      if (signal) {
        rejectOut(new Error(`frame-lab.mjs ablate --pass ${pass} terminated by signal ${signal}`))
        return
      }
      if (code !== 0) {
        rejectOut(new Error(`frame-lab.mjs ablate --pass ${pass} failed (exit ${code})`))
        return
      }
      const stdoutText = Buffer.concat(chunks).toString('utf8')
      try {
        resolveOut(JSON.parse(stdoutText))
      } catch (err) {
        rejectOut(new Error(`frame-lab.mjs --pass ${pass} returned non-JSON stdout: ${err.message}`))
      }
    })
  })
}

function validateScanInputsUpfront(options) {
  const absOut = options.out !== undefined && options.out !== null ? validateOutDir(options.out) : null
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

  // Validate --targets and thresholds before launching any expensive GPU/ISA work.
  const targets = mergeTargets(parseTargetsArg(options.targets))
  const thresholds = mergeThresholds(options.thresholds)

  const view = options.view ?? 'clay-wide'
  if ((options.frameVis || options.frameShade) && !VALID_VIEWS.has(view)) {
    throw new Error(`unknown --view ${JSON.stringify(view)}; expected one of: ${[...VALID_VIEWS].join(', ')}`)
  }
  const isaPass = options.isaPass ?? 'all'
  if (options.isa && !VALID_ISA_PASSES.has(isaPass)) {
    throw new Error(`unknown --isa-pass ${JSON.stringify(isaPass)}; expected one of: ${[...VALID_ISA_PASSES].join(', ')}`)
  }
  const iters = options.iters !== undefined ? Number(options.iters) : 32
  if (!Number.isInteger(iters) || iters < 2 || iters % 2 !== 0) {
    throw new Error(`--iters must be an even integer >= 2, got ${JSON.stringify(options.iters)}`)
  }
  if (options.size !== undefined) {
    const m = /^(\d+)x(\d+)$/.exec(String(options.size).trim())
    if (!m || Number(m[1]) <= 0 || Number(m[2]) <= 0) {
      throw new Error(`--size must be WxH with positive integers (e.g. 3384x1289), got ${JSON.stringify(options.size)}`)
    }
  }
  if (options.dist !== undefined && !existsSync(resolve(options.dist))) {
    throw new Error(`--dist path not found: ${resolve(options.dist)}`)
  }

  // Validate all referenced file/dir paths before running any GPU probe.
  if (options.autopsy && !existsSync(resolve(options.autopsy))) {
    throw new Error(`--autopsy path not found: ${resolve(options.autopsy)}`)
  }
  if (options.symbols && !existsSync(resolve(options.symbols))) {
    throw new Error(`--symbols file not found: ${resolve(options.symbols)}`)
  }
  if (options.autopsyWasm && !existsSync(resolve(options.autopsyWasm))) {
    throw new Error(`--autopsy-wasm file not found: ${resolve(options.autopsyWasm)}`)
  }
  if (options.mem) {
    // Also check JSON validity upfront.
    readJsonFile(options.mem, '--mem')
  }
  if (options.tape) {
    const stem = resolve(options.tape).replace(/\.vwtape(?:\.(?:json|bin))?$/, '') + '.vwtape'
    if (!existsSync(stem + '.json') || !existsSync(stem + '.bin')) {
      throw new Error(`--tape files not found: expected ${stem}.json and ${stem}.bin`)
    }
    if (!existsSync(resolve(options.wasm))) {
      throw new Error(`--wasm file not found: ${resolve(options.wasm)}`)
    }
  }

  return { absOut, targets, thresholds, view, isaPass, iters }
}

function buildResumeFuseCommand(savedFiles, outDir) {
  const parts = ['node engine/perf/cli.mjs ceilings fuse']
  if (savedFiles.isa) parts.push(`--isa ${savedFiles.isa}`)
  for (const f of savedFiles.frame) parts.push(`--frame ${f}`)
  if (savedFiles.autopsy) parts.push(`--autopsy ${savedFiles.autopsy}`)
  if (savedFiles.mem) parts.push(`--mem ${savedFiles.mem}`)
  if (savedFiles.tape) parts.push(`--tape ${savedFiles.tape}`)
  if (outDir) parts.push(`--out ${outDir}`)
  return parts.join(' ')
}

/**
 * Active scan runner: validates all inputs upfront, executes selected Wave 1 Perf Lab tools,
 * persists each raw JSON incrementally to `--out` as it completes (so a later failure preserves
 * earlier GPU work), fuses artifacts into a unified counterfactual Pareto frontier, and writes
 * `ceilings.json` + `ceilings.md` if `--out` is provided.
 */
export async function scanCeilings(options = {}) {
  const { absOut, targets, thresholds, view, isaPass, iters } = validateScanInputsUpfront(options)
  const t0 = performance.now()
  if (absOut) mkdirSync(absOut, { recursive: true })

  const collected = {}
  const sources = []
  const savedFiles = { isa: null, frame: [], autopsy: null, mem: null, tape: null }
  const saveRaw = (name, data, bucket) => {
    if (!absOut) return
    const file = join(absOut, name)
    writeJsonAtomic(file, data)
    if (bucket === 'frame') savedFiles.frame.push(file)
    else savedFiles[bucket] = file
  }

  try {
    if (options.isa) {
      const { inspectEnginePass } = await import('./shader-isa.mjs')
      collected.isa = await inspectEnginePass(isaPass)
      saveRaw('raw-isa.json', collected.isa, 'isa')
      sources.push(`isa:${isaPass}`)
    }

    const frameAblations = []
    if (options.frameVis) {
      const vis = await runFrameLabAblate({
        pass: 'march-vis',
        preset: 'vis-lobes',
        view,
        iters,
        size: options.size,
        dist: options.dist,
        ...(options._spawn ? { spawn: options._spawn } : {}),
      })
      frameAblations.push(vis)
      saveRaw('raw-frame-vis.json', vis, 'frame')
      sources.push(`frame:march-vis(${view})`)
    }
    if (options.frameShade) {
      const shade = await runFrameLabAblate({
        pass: 'march-shade',
        preset: 'shade-flags',
        view,
        iters,
        size: options.size,
        dist: options.dist,
        ...(options._spawn ? { spawn: options._spawn } : {}),
      })
      frameAblations.push(shade)
      saveRaw('raw-frame-shade.json', shade, 'frame')
      sources.push(`frame:march-shade(${view})`)
    }
    if (frameAblations.length) collected.frameAblations = frameAblations

    if (options.autopsy) {
      const { runAutopsy } = await import('./autopsy.mjs')
      collected.autopsy = runAutopsy({
        input: options.autopsy,
        symbols: options.symbols ?? null,
        wasm: options.autopsyWasm ?? null,
        dist: options.dist ?? null,
      })
      saveRaw('raw-autopsy.json', collected.autopsy, 'autopsy')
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
      saveRaw('raw-mem.json', collected.memLedger, 'mem')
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
      saveRaw('raw-tape.json', collected.tape, 'tape')
      sources.push(`tape:${options.tape}`)
    }
  } catch (err) {
    const hasSaved = Boolean(savedFiles.isa || savedFiles.frame.length || savedFiles.autopsy || savedFiles.mem || savedFiles.tape)
    if (hasSaved) {
      const resumeCmd = buildResumeFuseCommand(savedFiles, absOut)
      throw new Error(`${err.message}\nEarlier artifacts were preserved in ${absOut}. Resume fusion with:\n  ${resumeCmd}`, { cause: err })
    }
    throw err
  }

  const report = fuseCeilings({ ...collected, targets, thresholds })
  const durationMs = Math.round((performance.now() - t0) * 10) / 10
  const result = {
    ...report,
    scanMeta: { durationMs, sources, outDir: absOut },
  }
  if (absOut) writeOutDir(absOut, result)
  return result
}

/**
 * Offline fusion of saved Perf Lab reports, given by path (`frame` is a list of paths); shared by the CLI and the
 * `game_perf_ceilings` MCP tool. Writes `ceilings.json` + `ceilings.md` if `out` is provided.
 */
export function fuseFiles({ isa, frame = [], autopsy, mem, tape, targets, out } = {}) {
  const absOut = out !== undefined && out !== null ? validateOutDir(out) : null
  const input = { targets: parseTargetsArg(targets) }
  if (isa) input.isa = readJsonFile(isa, '--isa')
  if (frame.length) input.frameAblations = frame.map((f, i) => readJsonFile(f, `--frame[${i}]`))
  if (autopsy) input.autopsy = readJsonFile(autopsy, '--autopsy')
  if (mem) input.memLedger = readJsonFile(mem, '--mem')
  if (tape) input.tape = readJsonFile(tape, '--tape')
  const report = fuseCeilings(input)
  if (absOut) writeOutDir(absOut, report)
  return report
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
    if (parsed.values.out !== undefined) validateOutDir(parsed.values.out)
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
        size: { type: 'string' },
        dist: { type: 'string' },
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
  if (parsed.values.out !== undefined) validateOutDir(parsed.values.out)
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
    report = fuseFiles(opts)
  } else {
    report = await scanCeilings({
      isa: opts.isa,
      isaPass: opts['isa-pass'],
      frameVis: opts['frame-vis'],
      frameShade: opts['frame-shade'],
      view: opts.view,
      size: opts.size,
      dist: opts.dist,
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
