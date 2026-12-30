#!/usr/bin/env node
// Unified CLI entry point for Voxelwright Perf & QA Lab (#2862).
//
// Usage:
//   npm --prefix engine run perf -- <subcommand> [args...]
//   node engine/perf/cli.mjs <subcommand> [args...]

import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SUBCOMMANDS = Object.freeze([
  {
    name: 'isa',
    script: 'shader-isa.mjs',
    summary: 'Inspect native Vulkan shader registers, local-memory spills, and SM occupancy (no browser)',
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
])

const BY_NAME = new Map(SUBCOMMANDS.map((s) => [s.name, s]))

/** Returns formatted help text listing all Perf Lab subcommands and copy-pasteable examples. */
export function formatHelp() {
  const lines = [
    'Voxelwright Perf & QA Lab — unified CLI (#2862)',
    '',
    'Usage:',
    '  npm --prefix engine run perf -- <subcommand> [args...]',
    '  node engine/perf/cli.mjs <subcommand> [args...]',
    '',
    'Subcommands:',
  ]
  for (const s of SUBCOMMANDS) {
    lines.push(`  ${s.name.padEnd(10)} ${s.summary}`)
  }
  lines.push(`  ${'help'.padEnd(10)} Show this help message`)
  lines.push('')
  lines.push('Examples:')
  for (const s of SUBCOMMANDS) {
    lines.push(`  ${s.example}`)
  }
  lines.push('')
  lines.push('Tip: pass --help after any subcommand for its full flag reference (e.g. `node engine/perf/cli.mjs ceilings --help`).')
  return lines.join('\n')
}

/**
 * Dispatches a subcommand to its underlying Perf Lab script, preserving stdout/stderr and exit code.
 * Returns the exit code (0 on help, 2 on unknown subcommand, or the child process's exit code).
 */
export function runCli(argv, { spawn = spawnSync, stdout = process.stdout, stderr = process.stderr } = {}) {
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
  const res = spawn(process.execPath, [scriptPath, ...rest], { stdio: 'inherit' })
  if (res.error) {
    stderr.write(`perf: failed to launch ${spec.script}: ${res.error.message}\n`)
    return 1
  }
  if (typeof res.status === 'number') return res.status
  if (res.signal) {
    stderr.write(`perf: ${spec.script} terminated by signal ${res.signal}\n`)
    return 1
  }
  return 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2))
}
