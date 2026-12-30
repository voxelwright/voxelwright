#!/usr/bin/env node
// Colab GPU wrapper for generating bespoke 30 fps skeletal animations via Tencent HY-Motion 1.0
// and downloading Mixamo-compatible BVH/FBX clips straight into Just Add Z's inbox folder.
//
// Usage:
//   node tools/animation-colab/generate_motion.ts --prompt "open car door and sit down" --name car-enter
//   node tools/animation-colab/generate_motion.ts --prompt "open car door and sit down" --name car-enter --dry-run

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

export const DEFAULT_COLAB_BIN = process.env.COLAB_BIN || '/home/pasha_knz/.local/bin/colab'
export const DEFAULT_INBOX_DIR = join(homedir(), '.local', 'share', 'just-add-z', 'inbox')
export const VALID_GPUS = new Set(['T4', 'L4', 'G4', 'A100', 'H100'])
export const VALID_FORMATS = new Set(['bvh', 'fbx'])

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const REMOTE_SCRIPT_LOCAL = join(REPO_ROOT, 'tools', 'animation-colab', 'hymotion_colab.py')

/** One clip to make, from the command line. */
export interface MotionOptions {
  prompt: string
  /** The clip's file name, without its extension. */
  name: string
  /** Seconds. */
  duration: number
  fps: number
  seed: number
  gpu: string
  format: string
  outDir: string
  outFile: string
  colabBin: string
  dryRun: boolean
}
/** The Colab commands for it. `remoteConfig` is what hymotion_colab.py reads from HYMOTION_CONFIG. */
export interface ColabPlan {
  sessionId: string
  remoteOut: string
  localOut: string
  remoteConfig: Pick<MotionOptions, 'prompt' | 'name' | 'duration' | 'fps' | 'seed' | 'format'> & { out: string }
  runArgs: string[]
  downloadArgs: string[]
  stopArgs: string[]
}

export function slugifyPromptName(raw: string) {
  const slug = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || 'motion'
}

function usageText() {
  return [
    'Usage:',
    '  node tools/animation-colab/generate_motion.ts --prompt "<description>" [options]',
    '',
    'Options:',
    '  --prompt <text>       Natural-language motion description (required)',
    '  --name <slug>         Output filename stem (default: slugified prompt)',
    '  --duration <seconds>  Clip duration in seconds, 0.5-15 (default: 3.0)',
    '  --fps <hz>            Output frame rate (HY-Motion native 30 fps only)',
    `  --out <dir>           Local output directory (default: ${DEFAULT_INBOX_DIR})`,
    '  --gpu <variant>       Colab GPU: L4 | G4 | A100 | H100 (default: L4, >=24 GB VRAM)',
    '  --format <bvh|fbx>    Output format (default: bvh)',
    '  --seed <int>          Random seed (default: 42)',
    `  --colab-bin <path>    Path to colab CLI (default: ${DEFAULT_COLAB_BIN})`,
    '  --dry-run             Print planned Colab commands and config without running',
    '  -h, --help            Show this help message',
  ].join('\n')
}

export function parseCliArgs(argv: string[]): { help: true } | ({ help: false } & MotionOptions) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      prompt: { type: 'string', description: 'Natural-language motion description' },
      name: { type: 'string', description: 'Output clip slug' },
      duration: { type: 'string', default: '3.0', description: 'Duration in seconds (0.5-15)' },
      fps: { type: 'string', default: '30', description: 'Output frame rate (native 30 fps)' },
      out: { type: 'string', default: DEFAULT_INBOX_DIR, description: 'Local output directory' },
      gpu: { type: 'string', default: 'L4', description: 'Colab GPU variant (T4, L4, G4, A100, H100; >=24 GB VRAM required)' },
      format: { type: 'string', default: 'bvh', description: 'Output format (bvh or fbx)' },
      seed: { type: 'string', default: '42', description: 'Random seed' },
      'colab-bin': { type: 'string', default: DEFAULT_COLAB_BIN, description: 'Path to colab CLI binary' },
      'dry-run': { type: 'boolean', default: false, description: 'Preview Colab commands without spending GPU units' },
      help: { type: 'boolean', short: 'h', default: false, description: 'Show help' },
    },
  })

  if (values.help) {
    return { help: true }
  }

  const prompt = (values.prompt ?? '').trim()
  if (!prompt) {
    throw new Error('Missing required --prompt "<description>". Run with --help for usage.')
  }

  const name = slugifyPromptName(values.name || prompt)
  const duration = Number(values.duration)
  if (!Number.isFinite(duration) || duration < 0.5 || duration > 15) {
    throw new Error(`Invalid --duration "${values.duration}": expected a number between 0.5 and 15.`)
  }

  const fps = Number(values.fps)
  if (!Number.isInteger(fps) || fps !== 30) {
    throw new Error(`Invalid --fps "${values.fps}": HY-Motion 1.0 outputs native 30 fps only (resample externally for other rates).`)
  }

  const seed = Number(values.seed)
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`Invalid --seed "${values.seed}": expected a non-negative integer.`)
  }

  const gpu = values.gpu.toUpperCase()
  if (!VALID_GPUS.has(gpu)) {
    throw new Error(`Invalid --gpu "${values.gpu}": expected one of ${[...VALID_GPUS].join(', ')}.`)
  }

  const format = values.format.toLowerCase()
  if (!VALID_FORMATS.has(format)) {
    throw new Error(`Invalid --format "${values.format}": expected bvh or fbx.`)
  }

  const outDir = resolve(values.out)
  const outFile = join(outDir, `${name}.${format}`)

  return {
    help: false,
    prompt,
    name,
    duration,
    fps,
    seed,
    gpu,
    format,
    outDir,
    outFile,
    colabBin: values['colab-bin'],
    dryRun: Boolean(values['dry-run']),
  }
}

export function buildColabPlan(opts: MotionOptions, sessionId = `vw-hymotion-${opts.name}-${Date.now()}`): ColabPlan {
  const remoteOut = `/content/out/${opts.name}.${opts.format}`
  const remoteConfig = {
    prompt: opts.prompt,
    name: opts.name,
    duration: opts.duration,
    fps: opts.fps,
    seed: opts.seed,
    format: opts.format,
    out: remoteOut,
  }
  return {
    sessionId,
    remoteOut,
    localOut: opts.outFile,
    remoteConfig,
    runArgs: [
      'run',
      '--session', sessionId,
      '--gpu', opts.gpu,
      '--keep',
      '--timeout', '0',
      '--env', `HYMOTION_CONFIG=${JSON.stringify(remoteConfig)}`,
      REMOTE_SCRIPT_LOCAL,
    ],
    downloadArgs: ['download', '--session', sessionId, remoteOut, opts.outFile],
    stopArgs: ['stop', '--session', sessionId],
  }
}

function runColabStep(colabBin: string, args: string[]) {
  const res = spawnSync(colabBin, args, { stdio: 'inherit' })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`colab ${args[0]} failed with exit code ${res.status}`)
  }
}

export function executePlan(opts: MotionOptions, plan: ColabPlan): ColabPlan {
  if (opts.dryRun) {
    console.log(JSON.stringify({
      dryRun: true,
      colabBin: opts.colabBin,
      sessionId: plan.sessionId,
      gpu: opts.gpu,
      localOut: plan.localOut,
      remoteOut: plan.remoteOut,
      remoteConfig: plan.remoteConfig,
      commands: [
        [opts.colabBin, ...plan.runArgs],
        [opts.colabBin, ...plan.downloadArgs],
        [opts.colabBin, ...plan.stopArgs],
      ],
    }, null, 2))
    return plan
  }

  if (!existsSync(opts.colabBin)) {
    throw new Error(`Colab CLI not found at "${opts.colabBin}". Pass --colab-bin or install colab CLI first.`)
  }
  if (!existsSync(REMOTE_SCRIPT_LOCAL)) {
    throw new Error(`Missing remote runner script: ${REMOTE_SCRIPT_LOCAL}`)
  }

  mkdirSync(opts.outDir, { recursive: true })
  let primaryErr: unknown = null
  try {
    runColabStep(opts.colabBin, plan.runArgs)
    runColabStep(opts.colabBin, plan.downloadArgs)
  } catch (err) {
    primaryErr = err
  } finally {
    const stopRes = spawnSync(opts.colabBin, plan.stopArgs, { stdio: 'inherit' })
    const stopFailed = Boolean(stopRes.error) || stopRes.status !== 0
    if (stopFailed) {
      const detail = stopRes.error
        ? stopRes.error.message
        : `exit code ${stopRes.status ?? 'unknown'}`
      const stopErr = new Error(
        `colab stop failed for session "${plan.sessionId}" (${detail}); stop it manually to avoid lingering GPU spend`,
      )
      if (primaryErr) {
        console.error(`generate_motion: ${stopErr.message}`)
      } else {
        throw stopErr
      }
    }
  }
  if (primaryErr) throw primaryErr

  if (!existsSync(opts.outFile)) {
    throw new Error(`Download completed but output file was not found at ${opts.outFile}`)
  }

  console.log(`\nSaved motion clip: ${opts.outFile}`)
  console.log(`Next: load into Just Add Z with load { path: "${opts.outFile}", as: "animation" } and run motion_check.`)
  return plan
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    if (opts.help) {
      console.log(usageText())
      process.exit(0)
    }
    const plan = buildColabPlan(opts)
    executePlan(opts, plan)
  } catch (err) {
    console.error(`generate_motion: ${(err as Error).message}`)
    process.exit(1)
  }
}
