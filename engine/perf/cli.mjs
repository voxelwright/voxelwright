#!/usr/bin/env node
// Unified CLI entry point for Voxelwright Perf & QA Lab (#2862).
//
// Usage:
//   npm --prefix engine run -s perf -- <subcommand> [args...]
//   node engine/perf/cli.mjs <subcommand> [args...]

import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { constants as osConstants } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SUBCOMMANDS = Object.freeze([
  {
    name: 'isa',
    script: 'shader-isa.mjs',
    summary: 'Inspect native Vulkan shader registers, local-memory usage, and SM occupancy (no browser)',
    example: 'node engine/perf/cli.mjs isa --pass all --json',
  },
  {
    name: 'frame',
    script: 'frame-lab.mjs',
    summary: 'Freeze a live WebGPU frame and ABBA-benchmark or ablate shader variants with pixel diffs',
    example: 'node engine/perf/cli.mjs frame ablate --pass march-shade --preset shade-flags --view clay-wide --json',
  },
  {
    name: 'autopsy',
    script: 'autopsy.mjs',
    summary: 'Diagnose late frames from a play-gate trace by contrasting onset vs smooth-stretch CPU/GPU work',
    example: 'node engine/perf/cli.mjs autopsy <traceDir> --top 15 --json',
  },
  {
    name: 'symbols',
    script: 'wasm-symbols.mjs',
    summary: 'Extract and body-verify Rust function names for stripped core.wasm CPU profiles',
    example: 'node engine/perf/cli.mjs symbols extract <unstripped.wasm> --out symbols.json --verify engine/page/core.wasm',
  },
  {
    name: 'mem',
    script: 'mem-ledger.mjs',
    summary: 'Capture or analyze unified JS/Wasm/WebGPU memory timelines, peak-vs-trough drops, and leaks',
    example: 'node engine/perf/cli.mjs mem analyze <timeline.json> --json',
  },
  {
    name: 'tape',
    script: 'tape.mjs',
    summary: 'Record, deterministically replay, benchmark, and diff mover Wasm core tapes in Node',
    example: 'node engine/perf/cli.mjs tape bench <tape> --wasm engine/page/core.wasm --json',
  },
  {
    name: 'ab',
    script: 'ab.mjs',
    summary: 'Run paired, statistically judged GPU/memory A/B series via the heavy queue (SHIP/REJECT/INCONCLUSIVE)',
    example: 'node engine/perf/cli.mjs ab presets --json',
  },
  {
    name: 'ceilings',
    script: 'ceilings.mjs',
    summary: 'Fuse or live-scan Perf Lab domains into a ranked counterfactual Pareto frontier',
    example: 'node engine/perf/cli.mjs ceilings scan --isa --json',
  },
  {
    name: 'damage',
    script: 'damage-latency.mjs',
    summary: 'Time rocket impact to presented frame and check that support and simulation debt drain',
    example: 'node engine/perf/cli.mjs damage run --scene drive --out raw.json --json',
  },
  {
    name: 'audio-track',
    script: 'audio-track.mjs',
    summary: 'Record the sounds a drive or volley schedules and compare two takes for shifted or missing cues',
    example: 'node engine/perf/cli.mjs audio-track compare --base a.json --cand b.json --json',
  },
  {
    name: 'readiness',
    script: 'readiness.mjs',
    summary: 'Sweep six weather states by six drive views for compile starts, late compiles and cold draws',
    example: 'node engine/perf/cli.mjs readiness run --out <dir> --json',
  },
])

const BY_NAME = new Map(SUBCOMMANDS.map((s) => [s.name, s]))

/** Returns formatted help text listing all Perf Lab subcommands and copy-pasteable examples. */
export function formatHelp() {
  const lines = [
    'Voxelwright Perf & QA Lab — unified CLI (#2862)',
    '',
    'Usage:',
    '  npm --prefix engine run -s perf -- <subcommand> [args...]   # -s omits npm banner for clean --json piping',
    '  npm --prefix engine run perf -- <subcommand> [args...]',
    '  node engine/perf/cli.mjs <subcommand> [args...]',
    '',
    'Subcommands:',
  ]
  for (const s of SUBCOMMANDS) {
    lines.push(`  ${s.name.padEnd(12)} ${s.summary}`)
  }
  lines.push(`  ${'help'.padEnd(12)} Show this help message`)
  lines.push('')
  lines.push('Examples:')
  for (const s of SUBCOMMANDS) {
    lines.push(`  ${s.example}`)
  }
  lines.push('')
  lines.push('Tip: pass --help after any subcommand for its full flag reference (e.g. `node engine/perf/cli.mjs ceilings --help`).')
  return lines.join('\n')
}

function isExistingDirectory(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return false
  try {
    return existsSync(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolves the child working directory so `npm --prefix engine run perf -- ...` preserves
 * the caller's original CWD (`INIT_CWD`) when resolving relative file arguments.
 * Uses `env.INIT_CWD` whenever it is a non-empty existing directory (unless invoked from
 * an unrelated npm lifecycle script such as `npm run check` that sets a different cwd).
 */
export function resolveChildCwd(env = process.env, fallbackCwd = process.cwd()) {
  if (env?.npm_lifecycle_event && env.npm_lifecycle_event !== 'perf') {
    return fallbackCwd
  }
  const initCwd = typeof env?.INIT_CWD === 'string' ? env.INIT_CWD : ''
  if (isExistingDirectory(initCwd)) {
    return initCwd
  }
  return fallbackCwd
}

function signalExitCode(signal) {
  const num = signal && osConstants.signals?.[signal]
  return typeof num === 'number' ? 128 + num : 1
}

/**
 * Dispatches a subcommand to its underlying Perf Lab script, preserving stdout/stderr,
 * forwarding SIGINT/SIGTERM to the child, and returning the child's exit code faithfully
 * (0 on help, 2 on unknown subcommand, 128 + signalCode on signal termination).
 */
export async function runCli(
  argv,
  {
    spawn = nodeSpawn,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    cwd = process.cwd(),
  } = {},
) {
  const [cmd, ...rest] = argv
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    stdout.write(formatHelp() + '\n')
    return 0
  }
  const spec = BY_NAME.get(cmd)
  if (!spec) {
    const valid = [...SUBCOMMANDS.map((s) => s.name), 'help'].join(', ')
    stderr.write(
      `perf: unknown subcommand ${JSON.stringify(cmd)}.\n` +
      `Valid subcommands: ${valid}.\n` +
      `Run 'node engine/perf/cli.mjs --help' for usage and examples.\n`,
    )
    return 2
  }
  const scriptPath = fileURLToPath(new URL(`./${spec.script}`, import.meta.url))
  const childCwd = resolveChildCwd(env, cwd)

  return new Promise((resolveExit) => {
    let child
    try {
      child = spawn(process.execPath, [scriptPath, ...rest], {
        stdio: 'inherit',
        cwd: childCwd,
        env,
      })
    } catch (err) {
      stderr.write(`perf: failed to launch ${spec.script}: ${err.message}\n`)
      resolveExit(1)
      return
    }

    // Support synchronous mock objects in tests if a custom spawn returns a plain result.
    if (!child || typeof child.on !== 'function') {
      if (child?.error) {
        stderr.write(`perf: failed to launch ${spec.script}: ${child.error.message}\n`)
        resolveExit(1)
        return
      }
      if (typeof child?.status === 'number') {
        resolveExit(child.status)
        return
      }
      if (child?.signal) {
        stderr.write(`perf: ${spec.script} terminated by signal ${child.signal}\n`)
        resolveExit(signalExitCode(child.signal))
        return
      }
      resolveExit(1)
      return
    }

    let settled = false
    const onSigInt = () => { try { child.kill('SIGINT') } catch {} }
    const onSigTerm = () => { try { child.kill('SIGTERM') } catch {} }
    const cleanup = () => {
      process.off('SIGINT', onSigInt)
      process.off('SIGTERM', onSigTerm)
    }
    process.on('SIGINT', onSigInt)
    process.on('SIGTERM', onSigTerm)

    child.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      stderr.write(`perf: failed to launch ${spec.script}: ${err.message}\n`)
      resolveExit(1)
    })

    child.on('exit', (code, signal) => {
      if (settled) return
      settled = true
      cleanup()
      if (typeof code === 'number') {
        resolveExit(code)
        return
      }
      if (signal) {
        stderr.write(`perf: ${spec.script} terminated by signal ${signal}\n`)
        resolveExit(signalExitCode(signal))
        return
      }
      resolveExit(1)
    })
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2))
}
