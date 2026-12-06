// The workbench daemon's life (#584), with no GPU: a home of its own (HOME is a fresh folder) whose GPU turns this
// check holds, so a daemon started here waits for a turn and never reaches a browser. Three faults lanes hit:
//   - orphan: `run` gave up on a daemon after 90 s and left it waiting for a turn, which it then held idle;
//   - second daemon: a `run` started while a daemon still waited for its turn started another;
//   - stale code: a bake went to a daemon that loaded older page modules or core Wasm than the checkout has.
// WORKBENCH_UNDER_TEST runs it against another copy of sf/workbench.mjs (to see it fail on the old one).
//
//   node test/workbench-daemon.mjs
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), '..')
const WB = resolve(process.env.WORKBENCH_UNDER_TEST ?? join(ENGINE, 'sf', 'workbench.mjs'))
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const ROOT = join(homedir(), '.cache', 'vw-heavy-test')
mkdirSync(ROOT, { recursive: true })
const home = mkdtempSync(join(ROOT, 'wb-'))
mkdirSync(join(home, '.village'), { recursive: true })
const env = { ...process.env, HOME: home, ENGINE_TURNS: '2' }
for (const k of ['ENGINE_TURN', 'ENGINE_TURN_LEASE_REF', 'ENGINE_QUIET', 'ENGINE_QUIET_REF', 'VW_WORKBENCH_STATE', 'VW_WORKBENCH_START_MS']) delete env[k]
/** Processes started for this check's home (their command line names it): the daemons and page servers it made. */
const ours = (tag = home) => readdirSync('/proc').filter((n) => /^\d+$/.test(n) && Number(n) !== process.pid).filter((n) => {
  try { return readFileSync(`/proc/${n}/cmdline`, 'utf8').includes(tag) } catch { return false }
}).map(Number)
const daemons = (state) => ours(state).filter((pid) => { try { return / serve /.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ')) } catch { return false } })
const run = (args, extra = {}) => {
  const child = spawn(process.execPath, [WB, ...args], { cwd: ENGINE, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { out += d })
  const ended = new Promise((done) => child.once('exit', (code) => done(code)))
  return { child, ended, out: () => out }
}
/** `p`, or 'timeout' after `ms` (the timer unref'd, so it never keeps the check running). */
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r('timeout'), ms).unref())])

// Every GPU turn of this home, held by a process of this check's until it ends (or this check does, however it ends).
const kit = new URL('./kit.mjs', import.meta.url).href
const holder = spawn(process.execPath, ['--input-type=module', '-e', `import { quiet } from ${JSON.stringify(kit)}; await quiet(); console.log('ready'); setInterval(() => { if (process.ppid !== ${process.pid}) process.exit(0) }, 500)`], { env, stdio: ['ignore', 'pipe', 'inherit'] })
await new Promise((done) => { let s = ''; holder.stdout.on('data', (d) => { s += d; if (s.includes('ready')) done() }) })

try {
  // ── Orphan: `run` gives up on a daemon that never came up, and stops it ──
  {
    const state = join(home, 'orphan', 'daemon.json')
    const r = run(['run', 'steiner-all', '--shots', 'podium-white-3q', '--state', state, '--workbench-dir', join(home, 'orphan', 'assets')], { VW_WORKBENCH_START_MS: '4000' })
    const code = await within(r.ended, 150_000)
    await sleep(500)
    const left = ours(join(home, 'orphan'))
    check(code !== 0 && code !== 'timeout', `run failed when its daemon could not come up (exit ${code})`)
    check(left.length === 0, `and left no daemon or page server running (${left.length ? `pids ${left.join(', ')}` : 'none'})`)
    for (const pid of left) try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
    if (code === 'timeout') r.child.kill('SIGKILL')
  }

  // ── Second daemon: a run started while the first daemon waits for its turn starts no other ──
  {
    const state = join(home, 'second', 'daemon.json')
    const args = ['run', 'steiner-all', '--shots', 'podium-white-3q', '--state', state, '--workbench-dir', join(home, 'second', 'assets')]
    const first = run(args, { VW_WORKBENCH_START_MS: '120000' })
    const until = Date.now() + 20_000
    while (daemons(state).length < 1 && Date.now() < until) await sleep(200)
    const second = run(args, { VW_WORKBENCH_START_MS: '4000' })
    await sleep(3000)
    const count = daemons(state).length
    check(count === 1, `one daemon for the worktree while a second run asks (${count})`)
    const code = await within(second.ended, 10_000)
    check(code !== 'timeout' && code !== 0 && /starting/.test(second.out()), `the second run says the first is starting and ends at once (exit ${code})`)
    if (code === 'timeout') second.child.kill('SIGKILL')
    // A dead daemon's state file left beside the one starting: cleared, and still no second daemon.
    writeFileSync(state, JSON.stringify({ version: 2, pid: 2 ** 22 + 1, serverPid: 2 ** 22 + 1, worktreeRoot: resolve(ENGINE, '..') }))
    const third = run(args, { VW_WORKBENCH_START_MS: '4000' })
    await sleep(3000)
    const counted = daemons(state).length
    const code3 = await within(third.ended, 10_000)
    check(counted === 1 && code3 !== 'timeout' && /starting/.test(third.out()), `nor beside a dead daemon's state file (${counted} daemon(s), exit ${code3})`)
    if (code3 === 'timeout') third.child.kill('SIGKILL')
    // A run stopped while its daemon starts (a lane's shell timing out) stops that daemon too.
    first.child.kill('SIGTERM')
    await within(first.ended, 10_000)
    await sleep(500)
    const left = ours(join(home, 'second'))
    check(left.length === 0, `a run stopped while its daemon started left nothing running (${left.length ? `pids ${left.join(', ')}` : 'none'})`)
    for (const pid of left) try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
    first.child.kill('SIGKILL')
  }

  // ── Stale code: a bake never goes to a daemon older than the page modules and Wasm it bakes with ──
  {
    let asked = 0
    const server = createServer((req, res) => { asked++; req.resume(); req.on('end', () => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, result: { ok: true, fake: true } })) }) })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const serverUrl = `http://127.0.0.1:${server.address().port}`
    const bake = async (name, startedMs, extra = []) => {
      const dir = join(home, name)
      mkdirSync(dir, { recursive: true })
      const fake = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
      fake.unref()
      const state = join(dir, 'daemon.json')
      // Its own modules (sf/*.mjs) are older than it; only when it began loading differs.
      writeFileSync(state, JSON.stringify({ version: 2, pid: fake.pid, serverPid: fake.pid, serverUrl, worktreeRoot: resolve(ENGINE, '..'), daemonSourceMtime: Date.now() + 1e9, startedMs }))
      const before = asked
      const r = run(['bake', join(dir, 'no-such.glb'), '--id', 'zz', '--state', state, ...extra])
      const code = await within(r.ended, 60_000)
      const used = asked - before, kept = alive(fake.pid)
      try { process.kill(fake.pid, 'SIGKILL') } catch { /* stopped */ }
      return { used, kept, code }
    }
    const stale = await bake('stale', 1)
    check(stale.used === 0 && !stale.kept, `a daemon that loaded before the page modules and Wasm changed is stopped, not baked on (asked ${stale.used}, ${stale.kept ? 'left running' : 'stopped'})`)
    const fresh = await bake('fresh', Date.now() + 1e9)
    check(fresh.used === 1 && fresh.kept, `a daemon newer than all of them is still baked on (asked ${fresh.used})`)
    const offline = await bake('offline', Date.now() + 1e9, ['--offline'])
    check(offline.used === 0 && offline.kept, `--offline bakes in its own process whatever daemon runs (asked ${offline.used})`)
    server.close()
  }
} finally {
  holder.kill('SIGKILL')
  for (const pid of ours()) try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
  rmSync(home, { recursive: true, force: true })
}

if (failures.length) { console.error(`workbench-daemon: ${failures.length} failed`); process.exit(1) }
console.log('workbench-daemon: all passed')
process.exit(0)
