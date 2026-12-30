#!/usr/bin/env node
// Run the heavy WebGPU checks on a desktop GPU box over SSH (a Tailscale name works): node scripts/check-remote.ts --host=<box>.
//
// The world-GPU checks (city, blast, falls) are what time out at 600 s on an integrated GPU. This syncs this worktree,
// uncommitted and untracked files included, to a folder on the box, runs engine/test/all.mjs there with the checks you
// name, streams its output back as it runs, and exits with its exit code. Only `rsync` and `ssh` run on this side; the
// box needs node, the engine's toolchain (cargo for the core), and a Chrome with WebGPU, as for any GPU host.
//
//   node scripts/check-remote.ts --host=<ssh host> [--only a,b | --full] [--dist DIR] [--name NAME] [--keep] [--timeout SEC] [--ssh CMD] [--dry-run]
//
// What it does not do: log in for you (ssh runs with BatchMode, your keys and ~/.ssh/config only, so a host that wants
// a password fails at once instead of waiting), build SF (use --dist for a build already on the box), or pull files back.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { basename } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { HEAVY_WORLD_GPU } from './checks.mjs'

const USAGE = `Usage: node scripts/check-remote.ts --host=<ssh host> [options]

Syncs this worktree to a GPU box over ssh, runs the heavy engine checks there, streams the result back, exits with its code.

Options:
  -h, --help        Show this help and exit
  --host <host>     The box: an ssh host name, user@host, or a Tailscale name (required)
  --only <a,b,..>   engine/test/all.mjs checks to run (default: ${HEAVY_WORLD_GPU.join(',')})
  --full            Run every engine check there instead (npm --prefix engine run check's own list)
  --dist <dir>      A built SF release already on the box, linked as engine/dist-sf there (a path on the box)
  --name <name>     The folder under ~/.cache/voxelwright-remote/ on the box (default: <repo>-<branch>)
  --keep            Leave the folder on the box afterwards, with its node_modules and core build, for a quick rerun
  --timeout <sec>   Seconds allowed per check there (all.mjs's own default is 600)
  --ssh <cmd>       The ssh command (default: ssh; e.g. "tailscale ssh"); BatchMode is added to plain ssh
  --dry-run         Print the commands that would run, run none of them, and exit 0`

const REMOTE_ROOT = '.cache/voxelwright-remote'
const HOST = /^[A-Za-z0-9][A-Za-z0-9._@:-]*$/
const SAFE_PATH = /^[A-Za-z0-9._~/+-]+$/
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const CHECK_LIST = /^[a-z0-9][a-z0-9.-]*(,[a-z0-9][a-z0-9.-]*)*$/

/** A path on the box as one shell word, with a leading ~/ meaning the box's home (a quoted ~ would not expand). */
const boxPath = (p: string) => (p.startsWith('~/') ? `"$HOME"/${shq(p.slice(2))}` : shq(p))

/** A string safe to put inside a POSIX shell script as one word. */
export const shq = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`

/** The command line's options, as `USAGE` tells them. `buildPlan` checks each. */
export interface RemoteOptions {
  host?: string
  only?: string
  full?: boolean
  dist?: string | null
  name?: string
  keep?: boolean
  timeout?: string | null
  ssh?: string
  /** The worktree that is synced, which names the folder. */
  cwd?: string
}
/** `rsync`, `run` and `cleanup` are argument lists, and `script` is what the box runs from its stdin. */
export interface RemotePlan { host: string; dir: string; rsync: string[]; run: string[]; script: string; cleanup: string[]; keep: boolean; checks: string }

/**
 * Everything the run would do, as data: the rsync and ssh argument lists and the script the box runs. Throws a message
 * for an input that is unsafe or unusable, so `--dry-run` and a real run reject the same things.
 */
export function buildPlan({ host, only, full = false, dist = null, name, keep = false, timeout = null, ssh = 'ssh', cwd = process.cwd() }: RemoteOptions): RemotePlan {
  if (!host) throw new Error('--host is required: the ssh name of the GPU box, e.g. --host=4090-desktop')
  if (!HOST.test(host)) throw new Error(`--host "${host}" is not a host name (letters, digits, . _ @ : -; not starting with -)`)
  const checks = only ?? HEAVY_WORLD_GPU.join(',')
  if (!full && !CHECK_LIST.test(checks)) throw new Error(`--only takes check names separated by commas, e.g. city,blast,falls (got "${checks}")`)
  if (dist !== null && (!SAFE_PATH.test(dist) || dist.includes('..'))) throw new Error(`--dist "${dist}" is not a plain path on the box`)
  if (timeout !== null && !(Number.isInteger(Number(timeout)) && Number(timeout) >= 1)) throw new Error('--timeout takes a whole number of seconds, 1 or more')
  const folder = name ?? `${basename(cwd)}-${branchSlug(cwd)}`
  if (!SAFE_NAME.test(folder) || folder === '.' || folder === '..') throw new Error(`--name "${folder}" is not a plain folder name`)
  const dir = `${REMOTE_ROOT}/${folder}`

  const sshArgv = ssh.trim().split(/\s+/)
  const plainSsh = sshArgv.length === 1 && basename(sshArgv[0]) === 'ssh'
  const sshOpts = plainSsh ? ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30'] : []
  const sshCmd = [...sshArgv, ...sshOpts]

  // The filter reads every .gitignore, so node_modules, build output and logs stay out; engine/dist-sf is excluded by
  // name because a symlink to a local build (scripts/worktree-link.mjs) is not matched by the `dist-sf*/` ignore and
  // would arrive pointing at a path that is not on the box. `--delete` removes only what is not excluded, so the box's
  // own node_modules, core build and dist-sf survive a re-sync.
  const rsync = ['rsync', '-az', '--delete', '--info=stats1', '--filter=:- .gitignore', '--exclude=/.git', '--exclude=/engine/dist-sf', '--exclude=/.check', '-e', sshCmd.join(' '), './', `${host}:${dir}/`]

  const runArgs = full ? ['test/all.mjs'] : ['test/all.mjs', '--only', checks]
  if (timeout !== null) runArgs.push('--timeout', String(timeout))
  const script = [
    'set -u',
    `mkdir -p ${shq(REMOTE_ROOT)}`,
    `cd ${shq(dir)} || exit 97`,
    'if [ ! -d engine/node_modules ]; then echo "check-remote: installing engine packages (npm ci --prefix engine)" >&2; npm ci --prefix engine --ignore-scripts --no-audit --no-fund >&2 || exit 98; fi',
    ...(dist ? [`if [ ! -e engine/dist-sf ]; then ln -s ${boxPath(dist)} engine/dist-sf; fi`] : []),
    `echo "check-remote: $(hostname) $(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -1)" >&2`,
    `cd engine && node ${runArgs.map(shq).join(' ')}`,
  ].join('\n')
  const run = [...sshCmd, '--', host, 'sh -s']
  const cleanup = [...sshCmd, '--', host, `rm -rf -- ${shq(dir)}`]
  return { host, dir, rsync, run, script, cleanup, keep, checks: full ? 'every engine check' : checks }
}

function branchSlug(cwd: string) {
  const r = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' })
  const b = r.status === 0 ? r.stdout.trim() : 'work'
  return b.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'work'
}

const show = (argv: readonly string[]) => argv.map((a) => (/^[A-Za-z0-9_./:=@,+-]+$/.test(a) ? a : shq(a))).join(' ')

/** Runs a command with output passed straight through (so a long run streams); resolves with its exit code. */
function stream(argv: readonly string[], { stdin = null, onChild = () => {} }: { stdin?: string | null; onChild?: (child: ChildProcess) => void } = {}) {
  return new Promise<number>((resolveCode) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: [stdin === null ? 'ignore' : 'pipe', 'inherit', 'inherit'] })
    onChild(child)
    if (stdin !== null) { child.stdin!.on('error', () => {}); child.stdin!.end(stdin) }
    child.on('error', (e) => { console.error(`check-remote: could not start ${argv[0]}: ${e.message}`); resolveCode(127) })
    child.on('close', (code, signal) => resolveCode(signal ? 128 : code ?? 1))
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      host: { type: 'string' },
      only: { type: 'string' },
      full: { type: 'boolean' },
      dist: { type: 'string' },
      name: { type: 'string' },
      keep: { type: 'boolean' },
      timeout: { type: 'string' },
      ssh: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
  })
  if (values.help) { console.log(USAGE); process.exit(0) }
  let plan: RemotePlan
  try {
    plan = buildPlan({ host: values.host, only: values.only, full: values.full, dist: values.dist ?? null, name: values.name, keep: values.keep, timeout: values.timeout ?? null, ssh: values.ssh ?? 'ssh' })
  } catch (e) {
    console.error(`check-remote: ${(e as Error).message}\n\n${USAGE}`)
    process.exit(2)
  }

  if (values['dry-run']) {
    console.log(`check-remote dry run: ${plan.checks} on ${plan.host}, in ~/${plan.dir}${plan.keep ? ' (kept afterwards)' : ' (removed afterwards)'}`)
    console.log(`\n1. sync   ${show(plan.rsync)}`)
    console.log(`\n2. run    ${show(plan.run)}   (this script on its stdin)\n${plan.script.replace(/^/gm, '     | ')}`)
    if (!plan.keep) console.log(`\n3. clean  ${show(plan.cleanup)}`)
    process.exit(0)
  }

  const t0 = Date.now()
  let live: ChildProcess | null = null
  let code = 1
  let reached = false
  const stop = (sig: string) => { console.error(`check-remote: got ${sig}, stopping`); live?.kill('SIGTERM') }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => stop(sig))
  try {
    console.error(`check-remote: syncing to ${plan.host}:~/${plan.dir}`)
    // The remote folder's parent must exist before rsync creates the leaf.
    const made = await stream([...plan.cleanup.slice(0, -1), `mkdir -p -- ${shq(plan.dir)}`], { onChild: (c) => { live = c } })
    if (made !== 0) { console.error(`check-remote: could not reach ${plan.host} over ssh (exit ${made}); check the name, your keys and that BatchMode ssh works: ssh ${plan.host} true`); code = 3 }
    else {
      reached = true
      const synced = await stream(plan.rsync, { onChild: (c) => { live = c } })
      if (synced !== 0) { console.error(`check-remote: rsync failed (exit ${synced})`); code = 4 }
      else {
        console.error(`check-remote: running ${plan.checks} there (output streams below)`)
        code = await stream(plan.run, { stdin: plan.script, onChild: (c) => { live = c } })
      }
    }
  } finally {
    if (!reached) { /* nothing was made on the box */ }
    else if (!plan.keep) {
      const cleaned = await stream(plan.cleanup)
      if (cleaned !== 0) console.error(`check-remote: could not remove ~/${plan.dir} on ${plan.host}; remove it by hand`)
    } else console.error(`check-remote: kept ~/${plan.dir} on ${plan.host} (its node_modules and core build speed a rerun)`)
  }
  console.error(`check-remote: ${code === 0 ? 'pass' : `FAIL (exit ${code})`} on ${plan.host} in ${((Date.now() - t0) / 1000).toFixed(0)}s`)
  process.exit(code)
}
