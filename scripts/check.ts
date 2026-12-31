#!/usr/bin/env node
// One command that runs every root check once: node scripts/check.ts (npm run check).
// Ports: the runner picks free ports for every check, so nothing depends on a fixed port. Full logs: .check/<name>.log.
import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { cpus, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { CHECKS, ENGINE_PROFILES, engineCheckNames, failureExcerpt, PROFILES, profileProblems } from './checks.mjs'
import { installMergeDriver } from './json-merge.mjs'
import { linkNodeModules } from './worktree-link.ts'

/** A check as scripts/checks.mjs lists it. The head of that file says what each field is. */
interface Check {
  name: string; cwd: string; run: string[]; seconds?: number; profiles?: string[]; profileOnly?: boolean; serial?: boolean
  needsFile?: string; local?: string; skip?: string
  /** It needs the dev server. (None does today.) */ needs?: boolean
}
/** What came of a check. `note` says why it was skipped or how it failed, `tail` is the end of its output. */
interface Result { c: Check; state: 'pass' | 'fail' | 'skip'; note: string; seconds: number; tail?: string }
type Child = ChildProcessByStdio<null, Readable, Readable>
/** A check's process: `done` is its exit code, `output` what it has said so far, `timedOut` that it was stopped for the time it took. */
interface Started { child: Child; done: Promise<number>; output: () => string; timedOut?: boolean }

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: 'boolean', short: 'h', description: 'Show usage and options.', default: false },
    list: { type: 'boolean', description: 'List the checks and their eligibility.', default: false },
    only: { type: 'boolean', description: 'Run the named checks, including skipped checks when their prerequisites exist.', default: false },
    profile: { type: 'string', description: 'Run a named slice: fast, car, render, ai or audio.' },
    ci: { type: 'boolean', description: 'Skip local-only checks.', default: false },
    webgl: { type: 'boolean', description: 'Run Chrome with software WebGL2.', default: false },
    jobs: { type: 'string', description: 'Maximum number of checks running at once: 4, or the CPU count if lower.', default: String(Math.min(4, cpus().length)) },
    timeout: { type: 'string', description: 'Seconds allowed per check.', default: '900' },
  },
})

if (values.help) {
  console.log(`Usage: npm run check [-- [options] [names...]]

Options:
  -h, --help         Show this help and exit
  --list             List the checks and their eligibility
  --only <names...>  Run only the named checks (including skipped/local ones if prerequisites exist)
  --profile <name>   Run one named slice of the checks instead of all of them:
${Object.entries(PROFILES).map(([n, p]) => `                       ${n.padEnd(7)} ${p.about}`).join('\n')}
                     No profile includes the world-GPU checks (city, blast, falls). Use --list to see what a profile runs.
  --ci               Skip local-only checks
  --webgl            Run Chrome with software WebGL2
  --jobs <N>         Maximum parallel checks (default: min(4, CPUs))
  --timeout <sec>    Seconds allowed per check (default: 900)`)
  process.exit(0)
}

const names = new Set(CHECKS.map((c) => c.name))
const wanted = values.only ? positionals : null
if (wanted) {
  const unknown = wanted.filter((n) => !names.has(n))
  if (unknown.length || !wanted.length) {
    console.error(`${wanted.length ? 'unknown' : 'no'} check${unknown.length ? ': ' + unknown.join(', ') : ' names after --only'}. Try --list.`)
    process.exit(2)
  }
} else if (positionals.length) {
  console.error('names go after --only: npm run check -- --only skills docs')
  process.exit(2)
}

const profile = values.profile ?? null
if (profile !== null) {
  if (!(profile in PROFILES)) { console.error(`unknown profile: ${profile}. Profiles: ${Object.keys(PROFILES).join(', ')}.`); process.exit(2) }
  if (values.only) { console.error('--profile and --only pick checks two ways; use one'); process.exit(2) }
}
// A profile's engine check names come from engine/test/all.mjs; one it no longer has fails here, not after a long run.
const allSource = (() => { try { return readFileSync(join(root, 'engine/test/all.mjs'), 'utf8') } catch { return null } })()
// Only the profile asked for is checked (a stale `car` list must not stop `--profile=fast`); --list checks them all.
const checked: Partial<typeof ENGINE_PROFILES> = profile !== null ? (profile in ENGINE_PROFILES ? { [profile]: ENGINE_PROFILES[profile as keyof typeof ENGINE_PROFILES] } : {}) : ENGINE_PROFILES
const problems = allSource && (profile !== null || values.list) ? profileProblems(engineCheckNames(allSource), checked as typeof ENGINE_PROFILES /* it takes any of them (its default is all) */) : []
if (problems.length) { console.error(`check profiles are out of date (scripts/checks.mjs):\n  ${problems.join('\n  ')}`); process.exit(2) }

const status = (c: Check) => (c.needsFile && !existsSync(join(root, c.needsFile)) ? `skip (${c.needsFile} is not in the repo)` : wanted?.includes(c.name) ? null : c.skip ? `skip (${c.skip})` : values.ci && c.local && !c.profileOnly ? `skip (local only: ${c.local})` : null)

if (values.list) {
  const w = Math.max(...CHECKS.map((c) => c.name.length))
  for (const c of CHECKS.filter((c) => !profile || c.profiles?.includes(profile)) as Check[]) console.log(`${c.name.padEnd(w)}  ${c.cwd.padEnd(4)}  ${c.profiles ? `[${c.profiles.join(',')}]`.padEnd(10) : ''.padEnd(10)}${c.skip ? 'skip: ' + c.skip : c.local ? 'local-only: ' + c.local : 'ci'}${c.serial ? '  (alone)' : ''}${c.needs ? '  (dev server)' : ''}`)
  process.exit(0)
}

// Fail before launching checks that depend on the engine packages. SF is optional.
const packageProblems = linkNodeModules({ dir: root, check: true }).filter(result => !result.ok)
if (packageProblems.length) {
  for (const problem of packageProblems) console.error('FAIL  ' + problem.message)
  process.exit(1)
}

// .gitattributes names the stamps merge driver; git ignores it until the shared config defines it (scripts/json-merge.mjs).
installMergeDriver(root)

// A free port from the OS, never one of the ports a play server may hold.
const RESERVED = new Set([5181, 5190, 5296, 10000])
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo // (it listens on a port, not on a pipe)
      s.close(() => (RESERVED.has(port) ? resolve(freePort()) : resolve(port)))
    })
  })

const logDir = join(root, '.check')
rmSync(logDir, { recursive: true, force: true })
mkdirSync(logDir, { recursive: true })

const children = new Set<Child>()
// Everything below a process, found while it is still alive: a check may start its own dev server
// or stub host in a new process group, which a signal to the check's own group never reaches.
const below = (pid: number) => {
  let rows: number[][]
  try { rows = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)) } catch { return [] }
  const found = new Set([pid])
  for (let grew = true; grew; ) { grew = false; for (const [p, parent] of rows) if (found.has(parent) && !found.has(p)) { found.add(p); grew = true } }
  found.delete(pid)
  return [...found]
}
const signal = (pid: number, sig: string) => { try { process.kill(pid, sig) } catch { /* gone */ } }
// (One that could not be started has no number: nothing is below it, and `signal` lets go of what a signal to it throws.)
const killTree = (child: Child, sig = 'SIGTERM') => {
  const rest = below(child.pid!)
  signal(-child.pid!, sig)
  for (const pid of rest) { signal(-pid, sig); signal(pid, sig) }
}
const stopAll = () => { for (const c of children) killTree(c, 'SIGKILL') }
process.on('exit', stopAll)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { console.error(`check: got ${sig}, stopping`); stopAll(); process.exit(130) })

function start(argv: string[], cwd: string, env: NodeJS.ProcessEnv = {}): Started {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', ...env }
  delete childEnv.FORCE_COLOR // colour codes break the checks' "Local:" match on the dev server's line
  if (values.webgl) childEnv.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --import ${join(root, 'scripts/chrome-webgl.ts')}`.trim()
  const child = spawn(argv[0], argv.slice(1), { cwd, env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  children.add(child)
  let out = ''
  const take = (d: string) => { out += d; if (out.length > 4_000_000) out = out.slice(-2_000_000) }
  child.stdout.on('data', take)
  child.stderr.on('data', take)
  const done = new Promise<number>((resolve) => {
    child.on('error', (e) => { out += `\n${e.message}`; children.delete(child); resolve(127) })
    child.on('close', (code, signal) => { children.delete(child); resolve(signal ? 128 : code ?? 1) })
  })
  return { child, done, output: () => out }
}

const whole = (name: 'jobs' | 'timeout', least: number) => { const n = Number(values[name]); if (!Number.isInteger(n) || n < least) { console.error(`--${name} takes a whole number, ${least} or more`); process.exit(2) } return n }
const jobs = whole('jobs', 1)
const timeout = whole('timeout', 1)

// A profile picks its own checks; a plain run leaves the profile-only slices out (they would repeat what the engine runs).
const todo: Check[] = CHECKS.filter((c) => (wanted ? wanted.includes(c.name) : profile ? c.profiles?.includes(profile) : !c.profileOnly))
const results = new Map<string, Result>()
for (const c of todo) { const s = status(c); if (s) results.set(c.name, { c, state: 'skip', note: s.slice(6, -1), seconds: 0 }) }
const toRun = todo.filter((c) => !results.has(c.name))

async function runOne(c: Check) {
  const scratch = mkdtempSync(join(tmpdir(), `check-${c.name}-`))
  // Any {name} but {scratch} is a free port: the same port for the same name within one check.
  const ports: Record<string, number> = { away: await freePort() }
  const fill = async (a: string) => {
    let out = a.replace('{scratch}', scratch)
    for (const [, name] of out.matchAll(/\{(\w+)\}/g)) {
      ports[name] ??= await freePort()
      out = out.replaceAll(`{${name}}`, String(ports[name]))
    }
    return out
  }
  const argv: string[] = []
  for (const a of c.run) argv.push(await fill(a))
  const t0 = Date.now()
  // VILLAGER_PORT: a port with no host behind it. A check that starts its own stub host sets its own; one that does not would otherwise reach 5190.
  const p = start(argv, join(root, c.cwd), { VILLAGE_SCRATCH: scratch, VILLAGER_PORT: String(ports.away) })
  const timer = setTimeout(() => { p.timedOut = true; killTree(p.child, 'SIGKILL') }, timeout * 1000)
  const code = await p.done
  clearTimeout(timer)
  killTree(p.child, 'SIGKILL') // anything the check left behind
  rmSync(scratch, { recursive: true, force: true })
  const out = p.output()
  writeFileSync(join(logDir, `${c.name}.log`), out)
  const seconds = (Date.now() - t0) / 1000
  const pass = code === 0 && !p.timedOut
  console.error(`  ${pass ? 'pass' : 'FAIL'} ${c.name} ${seconds.toFixed(0)}s`)
  if (!pass && process.env.CI) console.error(failureExcerpt(out, { tail: 12 })) // a hosted run may be cancelled before the final report
  results.set(c.name, { c, state: pass ? 'pass' : 'fail', note: p.timedOut ? `timed out after ${timeout}s` : pass ? '' : `exit ${code}`, seconds, tail: failureExcerpt(out, { tail: 15 }) })
}

// Slowest first, so the long ones start early; "alone" checks run after everything else.
const queue = [...toRun].sort((a, b) => (a.serial ? 1 : 0) - (b.serial ? 1 : 0) || (b.seconds ?? 0) - (a.seconds ?? 0))
const t0 = Date.now()
async function worker() {
  while (queue.length) {
    const next = queue[0]
    if (next.serial && (running > 0 || queue.some((q) => !q.serial))) { await new Promise((r) => setTimeout(r, 100)); continue }
    queue.shift()
    running++
    try { await runOne(next) } finally { running-- }
  }
}
let running = 0
await Promise.all(Array.from({ length: jobs }, worker))

// (Each was skipped above or has run by now.)
const rows = todo.map((c) => results.get(c.name)!)
const w = Math.max(...rows.map((r) => r.c.name.length))
for (const r of rows) console.log(`${r.c.name.padEnd(w)}  ${r.state.padEnd(4)}  ${String(r.seconds.toFixed(1)).padStart(6)}s${r.note ? '  ' + r.note : ''}`)
const failed = rows.filter((r) => r.state === 'fail')
for (const r of failed) console.log(`\n--- ${r.c.name} (${r.note}), full log .check/${r.c.name}.log\n${r.tail}`)
const n = (s: Result['state']) => rows.filter((r) => r.state === s).length
console.log(`\n${n('pass')} passed, ${failed.length} failed, ${n('skip')} skipped in ${((Date.now() - t0) / 1000).toFixed(0)}s`)
// A check asked for by name and skipped, or a run in which nothing ran, is not a pass.
const unrun = wanted ? rows.filter((r) => r.state === 'skip').map((r) => r.c.name) : []
if (unrun.length) console.log(`asked for but not run: ${unrun.join(', ')}`)
if (!n('pass') && !failed.length) console.log('no check ran')
// (A car, render, ai or audio slice, by --profile or by name, is engine/test/all.mjs: there the line would be wrong.)
if (!todo.some((c) => c.run.includes('test/all.mjs'))) console.log('note: root check covers docs, skills, hygiene and lints only (no engine code). For engine changes run: npm --prefix engine run check -- --changed')
process.exit(failed.length || unrun.length || !n('pass') ? 1 : 0)
