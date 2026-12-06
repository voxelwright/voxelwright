// The heavy queue (engine/heavy.mjs, #584), with no GPU and none of this machine's real queue, lock or turns: each
// case runs with a home of its own (HOME is a fresh folder), so its tickets, heavy.lock and GPU turns are its own.
//
//   node test/heavy-queue.mjs
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), '..')
const HEAVY = join(ENGINE, 'heavy.mjs')
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
// Under ~/.cache like the queue's own temp files, never /tmp.
const ROOT = join(homedir(), '.cache', 'vw-heavy-test')
mkdirSync(ROOT, { recursive: true })
const clean = { ENGINE_TURN: '', ENGINE_TURN_LEASE_REF: '', ENGINE_QUIET: '', ENGINE_QUIET_REF: '', ENGINE_TURNS: '2' }
const fresh = () => {
  const home = mkdtempSync(join(ROOT, 'home-'))
  mkdirSync(join(home, '.village'), { recursive: true })
  const env = { ...process.env, ...clean, HOME: home }
  for (const k of Object.keys(clean)) if (!clean[k]) delete env[k]
  return { home, env }
}
const heavy = (env, args, script = HEAVY) => {
  const r = spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}
const submit = (env, args, script) => {
  const r = heavy(env, ['submit', ...args], script)
  if (r.code !== 0) throw new Error(`submit failed: ${r.out}`)
  return JSON.parse(r.out.trim().split('\n').at(-1))
}
const log = (home) => { try { return readFileSync(join(home, '.village', 'heavy', 'log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }
/** Waits until `n` jobs are logged (or `ms` pass). */
const logged = async (home, n, ms = 30_000) => { const until = Date.now() + ms; while (log(home).length < n && Date.now() < until) await sleep(100); return log(home) }
/** A job that writes `<name> start|end <ms>` to `file` around a sleep of `ms`. */
const marker = (file, name, ms) => ['--', process.execPath, '-e', `const f=require('fs');f.appendFileSync(${JSON.stringify(file)},'${name} start '+Date.now()+'\\n');setTimeout(()=>f.appendFileSync(${JSON.stringify(file)},'${name} end '+Date.now()+'\\n'),${ms})`]
const spans = (file) => {
  const s = {}
  for (const line of readFileSync(file, 'utf8').trim().split('\n')) { const [n, what, at] = line.split(' '); (s[n] ??= {})[what] = Number(at) }
  return s
}
const homes = []

try {
  // ── Order: first come first served, a high priority ahead of those waiting, never two at once ──
  {
    const { home, env } = fresh(); homes.push(home)
    const file = join(home, 'order.txt')
    submit(env, ['cpu', '--label', 'a', '--input', 'in.txt', '--output', file, ...marker(file, 'a', 1500)])
    await sleep(300)
    submit(env, ['cpu', '--label', 'b', ...marker(file, 'b', 200)])
    await sleep(50)
    submit(env, ['gpu', '--label', 'c', ...marker(file, 'c', 200)])
    await sleep(50)
    submit(env, ['bake', '--prio', 'high', '--label', 'd', join(home, 'no-such.glb'), '--id', 'zz'])
    // While a job runs, heavy.lock is held for it (until 2026-12-05 a bake's lock could go mid-bake): a lane still on
    // flock cannot take it.
    const midway = spawnSync('flock', ['-n', join(home, '.village', 'heavy.lock'), 'true']).status
    check(midway === 1, `heavy.lock is held for the whole of a running job (flock -n exit ${midway})`)
    await logged(home, 4)
    const done = log(home)
    const byLabel = Object.fromEntries(done.map((e) => [e.label, e]))
    // `d` is a bake of nothing (no such glb): it fails, but in its place, before b and c.
    const started = ['a', 'b', 'c', 'd'].map((l) => [l, byLabel[l]?.started ?? Infinity]).sort((x, y) => x[1] - y[1]).map(([l]) => l)
    check(started.join('') === 'adbc', `jobs ran first come first served, a high priority one ahead of those waiting (${started.join(' ')})`)
    const s = spans(file)
    const ordered = ['a', 'b', 'c'].map((n) => s[n]).sort((x, y) => x.start - y.start)
    check(ordered.every((x, i) => i === 0 || x.start >= ordered[i - 1].end), 'a cpu and a gpu job never ran at once (overlap off)')
    check(done.every((e) => Number.isFinite(e.waitMs) && Number.isFinite(e.runMs) && Number.isInteger(e.positionAtSubmit)), 'the log has each job\'s place in line, wait and run time')
    check(byLabel.a?.inputs?.[0]?.path?.endsWith('in.txt') && byLabel.a.outputs?.[0]?.path === file, 'and those named on submit (--input, --output)')
    check(byLabel.b?.positionAtSubmit === 1 && byLabel.c?.positionAtSubmit === 2, `places in line when each came (b ${byLabel.b?.positionAtSubmit}, c ${byLabel.c?.positionAtSubmit})`)
    check(byLabel.d?.argv?.includes('--offline') && byLabel.d.code !== 0, 'a bake runs in a fresh process (--offline), whatever daemon is up')
    check(byLabel.d?.host && byLabel.d.inputs?.[0]?.path === join(home, 'no-such.glb') && byLabel.d.outputs?.[0]?.path?.endsWith(join('.voxelwright', 'workbench', 'assets')) && byLabel.d.outputs[0].asset === 'zz' && byLabel.d.outputs[0].equal === 'content', 'a job record names its host and the files a bake reads and writes')
    check(byLabel.a.waitMs < 2000 && byLabel.c.waitMs >= 1500, `waits are measured (a ${byLabel.a.waitMs} ms, c ${byLabel.c.waitMs} ms)`)
  }

  // ── A lane still on `flock ~/.village/heavy.lock` excludes the queue, and the other way round ──
  {
    const { home, env } = fresh(); homes.push(home)
    const lock = join(home, '.village', 'heavy.lock')
    writeFileSync(lock, '')
    const legacy = spawn('flock', [lock, 'sleep', '1.5'], { stdio: 'ignore' })
    await sleep(200)
    const t0 = Date.now()
    const file = join(home, 'legacy.txt')
    submit(env, ['cpu', ...marker(file, 'q', 200)])
    const [e] = await logged(home, 1)
    check(e?.started - t0 >= 1100, `a queue job waits for a lane holding heavy.lock (${e?.started - t0} ms)`)
    const st = heavy(env, ['status'])
    check(/one heavy job at a time/.test(st.out) && /last 1:/.test(st.out), 'status shows the mode and the last jobs')
    legacy.kill()
  }

  // ── A GPU job: one turn, lent to the job and given back; temp under ~/.cache, removed after ──
  {
    const { home, env } = fresh(); homes.push(home)
    const out = join(home, 'gpu.json')
    const probe = `const fs=require('fs');const p=process.env.HOME+'/.village/engine/turns';const places=fs.existsSync(p)?fs.readdirSync(p):[];const holder=places.map(n=>Number(fs.readFileSync(p+'/'+n+'/pid','utf8')));fs.writeFileSync(${JSON.stringify(out)},JSON.stringify({turn:process.env.ENGINE_TURN,ref:process.env.ENGINE_TURN_LEASE_REF,tmp:process.env.TMPDIR,state:process.env.VW_WORKBENCH_STATE,places:places.length,holder,me:process.pid,ppid:process.ppid,tmpThere:fs.existsSync(process.env.TMPDIR)}))`
    const job = submit(env, ['gpu', '--', process.execPath, '-e', probe])
    const [e] = await logged(home, 1)
    const seen = JSON.parse(readFileSync(out, 'utf8'))
    check(seen.turn === '1' && !!seen.ref && seen.places === 1 && seen.holder[0] === job.runnerPid, 'the job ran on one GPU turn, held by its runner for it (ENGINE_TURN lent)')
    check(Number.isFinite(e.turnAt) && e.turnAt >= e.started, 'the log says when the turn was had')
    check(seen.tmpThere && seen.tmp.startsWith(join(home, '.cache', 'vw-heavy')) && !existsSync(seen.tmp), `temp files under ~/.cache (${seen.tmp.slice(home.length)}), removed after`)
    check(seen.state === join(home, '.cache', 'vw-heavy', job.id, 'daemon.json'), 'a workbench state file of the job\'s own, so it reuses no daemon')
    const places = existsSync(join(home, '.village', 'engine', 'turns')) ? readdirSync(join(home, '.village', 'engine', 'turns')) : []
    check(places.length === 0, 'and the turn was given back')
  }

  // ── Orphans: a daemon a job leaves (detached, as workbench.mjs starts one) is stopped by its recorded number ──
  {
    const { home, env } = fresh(); homes.push(home)
    const pidFile = join(home, 'daemon.pid')
    // Starts a detached "daemon" (a group of its own, like startDetachedDaemon's), records it in the job's state file
    // the way a workbench daemon does, and ends without stopping it.
    const leave = `const {spawn}=require('child_process');const fs=require('fs');const d=spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{detached:true,stdio:'ignore'});d.unref();fs.writeFileSync(process.env.VW_WORKBENCH_STATE,JSON.stringify({pid:d.pid,serverPid:d.pid}));fs.writeFileSync(${JSON.stringify(pidFile)},String(d.pid))`
    submit(env, ['gpu', '--', process.execPath, '-e', leave])
    await logged(home, 1)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await sleep(300)
    const left = alive(pid)
    if (left) process.kill(pid, 'SIGKILL')
    check(!left, 'a daemon the job left running was stopped by its process number')
  }

  // ── A GPU job takes its turn before it waits for heavy.lock (daemons outside the queue take turns without the lock) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const lock = join(home, '.village', 'heavy.lock')
    writeFileSync(lock, '')
    const legacy = spawn('flock', [lock, 'sleep', '2'], { stdio: 'ignore' })
    await sleep(200)
    const file = join(home, 'first.txt')
    const job = submit(env, ['gpu', ...marker(file, 'g', 100)])
    await sleep(1200)
    const turns = join(home, '.village', 'engine', 'turns')
    const held = existsSync(turns) ? readdirSync(turns).map((n) => Number(readFileSync(join(turns, n, 'pid'), 'utf8'))) : []
    check(held.length === 1 && held[0] === job.runnerPid, `while a lane on flock held heavy.lock, the GPU job already held its turn (${held.length} held, by ${held.join(',') || 'nobody'})`)
    const [e] = await logged(home, 1)
    check(e?.code === 0 && (existsSync(turns) ? readdirSync(turns).length : 0) === 0, 'it ran once the lock came, and gave the turn back')
    legacy.kill()
  }

  // ── cancel stops the job; wait --max hands back while it goes on (exit 124) ──
  {
    const { home, env } = fresh(); homes.push(home)
    const pidFile = join(home, 'long.pid')
    const job = submit(env, ['cpu', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},60000)`])
    const w = heavy(env, ['wait', job.id, '--max', '2'])
    check(w.code === 124 && /wait again/.test(w.out), `wait --max hands back with 124 while the job goes on (${w.code})`)
    const c = heavy(env, ['cancel', job.id])
    const [e] = await logged(home, 1, 15_000)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    check(c.code === 0 && e?.how === 'cancelled' && !alive(pid), `cancel stops the job by its process number (${e?.how})`)
    const w2 = heavy(env, ['wait', job.id])
    check(w2.code !== 0 && /cancelled/.test(w2.out), 'and wait reports it')
  }

  // ── No GPU turn to be had: the job gives the lock back to others and tries again ──
  {
    const { home, env } = fresh(); homes.push(home)
    const kit = new URL('./kit.mjs', import.meta.url).href
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `import { quiet } from ${JSON.stringify(kit)}; await quiet(); console.log('ready'); setTimeout(() => process.exit(0), 4000)`], { env, stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise((done) => { let s = ''; holder.stdout.on('data', (d) => { s += d; if (s.includes('ready')) done() }) })
    const file = join(home, 'retry.txt')
    submit({ ...env, ENGINE_TURN_WAIT: '1' }, ['gpu', '--label', 'g', ...marker(file, 'g', 100)])
    await sleep(100)
    submit(env, ['cpu', '--label', 'c', ...marker(file, 'c', 100)])
    // While the turns are held elsewhere, a lane on flock still gets the lock between tries.
    const lock = join(home, '.village', 'heavy.lock')
    await sleep(500)
    const t0 = Date.now()
    const got = spawnSync('flock', ['-w', '12', lock, 'true'])
    check(got.status === 0, `a lane on flock got heavy.lock while the queued GPU job waited for a turn (${Date.now() - t0} ms)`)
    const done = await logged(home, 2, 30_000)
    const g = done.find((x) => x.label === 'g'), c = done.find((x) => x.label === 'c')
    check(g?.code === 0 && Number.isFinite(g.turnAt), `the GPU job ran once a turn was free (${g?.attempts} tries)`)
    const s = spans(file)
    check(s.c?.end < s.g?.start, 'a cpu job behind it was not held up while every turn was held elsewhere')
  }

  // ── Overlap on: one cpu and one gpu job at once, still never two of a class, and a lane on flock still excluded ──
  {
    const { home, env } = fresh(); homes.push(home)
    check(heavy(env, ['config', 'overlap', 'on']).code === 0, 'overlap can be switched on')
    const lock = join(home, '.village', 'heavy.lock')
    writeFileSync(lock, '')
    const legacy = spawn('flock', [lock, 'sleep', '1'], { stdio: 'ignore' })
    await sleep(200)
    const t0 = Date.now()
    const file = join(home, 'overlap.txt')
    submit(env, ['cpu', '--label', 'c1', ...marker(file, 'c1', 1000)])
    await sleep(50)
    submit(env, ['cpu', '--label', 'c2', ...marker(file, 'c2', 200)])
    await sleep(50)
    submit(env, ['gpu', '--label', 'g', ...marker(file, 'g', 1000)])
    await logged(home, 3)
    const s = spans(file)
    check(Math.min(s.c1.start, s.g.start) - t0 >= 700, `a lane on flock still holds them all off (${Math.min(s.c1.start, s.g.start) - t0} ms)`)
    check(s.g.start < s.c1.end && s.c1.start < s.g.end, 'a cpu and a gpu job ran at once')
    check(s.c2.start >= s.c1.end, 'but never two cpu jobs')
    legacy.kill()
  }

  // ── A job that prints a lot (a bake prints its whole result, about 160 MB) leaves a small log ──
  {
    const { home, env } = fresh(); homes.push(home)
    const job = submit(env, ['cpu', '--', process.execPath, '-e', "const s='x'.repeat(1<<20)+'\\n';for(let i=0;i<24;i++)process.stdout.write(s);console.log('the end')"])
    await logged(home, 1)
    const size = statSync(job.log).size
    const w = heavy(env, ['wait', job.id])
    check(size < 5 * 1024 * 1024 && w.code === 0 && /the end/.test(w.out), `a job's 24 MB of output is kept as ${(size / 1048576).toFixed(1)} MB, its end still shown`)
  }

  // ── A job whose runner ends with no exit record is lost, never done ──
  {
    const { home, env } = fresh(); homes.push(home)
    const job = submit(env, ['cpu', '--', process.execPath, '-e', 'setTimeout(() => {}, 1500)'])
    await sleep(700)
    process.kill(job.runnerPid, 'SIGKILL')
    const w = heavy(env, ['wait', job.id, '--max', '20'])
    const [e] = log(home)
    check(e?.how?.startsWith('lost') && e.code === null && w.code !== 0 && w.code !== 124, `a job whose runner was killed is logged lost, and wait fails (${e?.how}, exit ${w.code})`)
  }

  // ── The record: host, data root, requirements, inputs and outputs with sha256 and how they compare, times apart ──
  {
    const { home, env } = fresh(); homes.push(home)
    const out = join(home, 'out.txt'), input = join(home, 'in.txt')
    writeFileSync(input, 'abc')
    submit(env, ['gpu', '--input', input, '--output', out, '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(out)}, 'xyz')`])
    const [e] = await logged(home, 1)
    const sha = (t) => createHash('sha256').update(t).digest('hex')
    check(e?.host && e.dataRoot === join(home, '.village') && e.requires?.node === '>=24' && e.requires.webgpu === true, `host, data root and requirements (${JSON.stringify(e?.requires)})`)
    check(e?.inputs?.[0]?.sha256 === sha('abc') && e.inputs[0].equal === 'byte' && e.outputs?.[0]?.sha256 === sha('xyz'), 'inputs hashed as the job started, outputs as it ended')
    check(Number.isFinite(e?.queueWaitMs) && Number.isFinite(e?.lockWaitMs) && Number.isFinite(e?.runMs), `wait in line, wait for the lock and run time apart (${e?.queueWaitMs}/${e?.lockWaitMs}/${e?.runMs} ms)`)
  }

  // ── Freshness: a job runs the submitting worktree's own code ──
  {
    const { home, env } = fresh(); homes.push(home)
    const wts = ['one', 'two'].map((n) => {
      const wt = join(home, `wt-${n}`)
      mkdirSync(join(wt, 'engine', 'sf'), { recursive: true })
      cpSync(HEAVY, join(wt, 'engine', 'heavy.mjs'))
      writeFileSync(join(wt, 'engine', 'sf', 'workbench.mjs'), `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(join(home, 'ran.txt'))}, '${n} ' + process.argv.slice(2).join(' ') + '\\n')\n`)
      return wt
    })
    for (const wt of wts) submit(env, ['bake', 'car.glb', '--id', 'x'], join(wt, 'engine', 'heavy.mjs'))
    await logged(home, 2)
    const ran = readFileSync(join(home, 'ran.txt'), 'utf8').trim().split('\n').sort()
    check(ran[0] === 'one bake car.glb --id x --offline' && ran[1] === 'two bake car.glb --id x --offline', `each bake ran its own worktree's workbench.mjs (${ran.join('; ')})`)
  }
} finally {
  for (const h of homes) rmSync(h, { recursive: true, force: true })
}

if (failures.length) { console.error(`heavy-queue: ${failures.length} failed`); process.exit(1) }
console.log('heavy-queue: all passed')
