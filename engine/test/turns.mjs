// The turns on the GPU (kit.mjs `turn`, `quiet`), with no browser and none of this machine's real turns (#465): each
// case runs in a process of its own whose home is a fresh folder, so its places are its own.
//
//   node test/turns.mjs
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertGpuSlot, CHROME, isSoftwareChrome, standAsideDurationMs } from './kit.mjs'

const kit = new URL('./kit.mjs', import.meta.url).href
const hubMod = new URL('../studio/game-hub.ts', import.meta.url).href
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
/**
 * Runs `body` (a module's code, with `turn`, `quiet`, `within`, `places`, `ours`, `holders`, `begin`, `ready` and `last` in scope) in
 * a home of its own; what it prints, as JSON. `begin(code)` starts another such process in the same home (through a
 * shell, as npm starts a script) and `ready(child)` waits until it prints "ready".
 */
const run = (body, env = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'engine-turns-'))
  try {
    const head = `import { assertTurn, turn, quiet, holders, turnPeers } from ${JSON.stringify(kit)}
import { readdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))])
const ours = () => holders().filter((h) => h.pid === process.pid).length
const places = () => { try { return readdirSync(${JSON.stringify(join(home, '.village', 'engine', 'turns'))}) } catch { return [] } }
const begin = (code, env = {}) => spawn('sh', ['-c', 'exec "$0" --input-type=module -e "$1"', process.execPath, HEAD + code], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] })
const last = (s) => { try { return JSON.parse(s.trim().split('\\n').at(-1)) } catch { return null } }
const ready = (child) => new Promise((done) => { let out = ''; child.stdout.on('data', (d) => { out += d; if (out.includes('ready')) done(out) }) })
const exited = (child) => (child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((r) => child.once('exit', r)))
`
    const code = `${head}const HEAD = ${JSON.stringify(head + 'const HEAD = "";\n')}\n${body}\nprocess.exit(0)`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, HOME: home, ENGINE_TURN: '', ENGINE_TURN_LEASE_REF: '', ENGINE_QUIET: '', ENGINE_QUIET_REF: '', ENGINE_TURNS: '2', ...env }, encoding: 'utf8', timeout: 60_000 })
    if (r.status !== 0) throw new Error(r.stderr || `ended ${r.status}`)
    const lines = r.stdout.trim().split('\n')
    return Object.assign(JSON.parse(lines.at(-1)), { _log: lines.slice(0, -1).join('\n') })
  } finally { rmSync(home, { recursive: true, force: true }) }
}

// heavy.ts holds one slot for the child. The child's quiet() takes the rest.
// Change only the inherited reference so the live parent and its heartbeat stay untouched.
const loan = run(`const back = await turn({ mine: false })
const child = begin(\`
  const release = await quiet({ within: 2000 })
  const ref = JSON.parse(process.env.ENGINE_TURN_LEASE_REF)
  const sample = (patch) => {
    process.env.ENGINE_TURN_LEASE_REF = JSON.stringify({ ...ref, ...patch })
    return turnPeers().map((h) => h.pid)
  }
  const valid = sample({})
  const token = sample({ token: 'replaced' })
  const pid = sample({ pid: process.pid })
  const slot = sample({ n: 1 - ref.n })
  process.env.ENGINE_TURN_LEASE_REF = JSON.stringify(ref)
  console.log(JSON.stringify({ quiet: !!release, valid, token, pid, slot }))
  release?.()
\`, back.env)
let out = ''
child.stdout.on('data', (d) => { out += d })
await exited(child)
back()
console.log(JSON.stringify({ lender: process.pid, ...last(out) }))`)
check(loan.quiet && loan.valid.length === 0, 'a quiet child sees no peers with its verified lender')
for (const field of ['token', 'pid', 'slot']) {
  check(loan[field]?.length === 1 && loan[field][0] === loan.lender, `a mismatched ${field} leaves the holder visible as a peer`)
}

// A check that holds a turn and asks for the GPU alone twice (test/sf.mjs does, once per timing): it once waited out
// the second time, holding its own place and watching for it to be given back.
const twice = run(`await turn()
const first = await within(quiet(), 5000); first?.()
const kept = { said: process.env.ENGINE_TURN, places: places().length }
const second = await within(quiet(), 5000); second?.()
console.log(JSON.stringify({ first: !!first, kept, second: !!second, after: places().length }))`)
check(twice.first, 'a check holding a turn has the GPU alone')
check(twice.kept.said === '1' && twice.kept.places === 1, 'giving that back keeps its own turn, still said')
check(twice.second, 'and it has the GPU alone again')
check(twice.after === 1, 'with its own turn held through both')

// Asked for with no turn held, every place is had and all of them given back.
const bare = run(`const all = await within(quiet(), 5000)
const during = places().length
all?.()
console.log(JSON.stringify({ had: !!all, during, after: places().length, said: process.env.ENGINE_TURN ?? null }))`)
check(bare.had && bare.during === 2, 'with no turn held, the GPU alone is every place')
check(bare.after === 0 && bare.said === null, 'and giving it back leaves nothing held or said')

// Nested: a process that has the GPU alone asks again (in itself, and in what it starts through a shell and another
// process, as a private wrapper round `npm run check` did on November 21 and then waited 90 minutes on itself).
const nested = run(`const outer = await within(quiet(), 5000)
const inner = await within(quiet(), 5000), during = places().length
inner?.()
const kept = places().length
const child = begin(\`const t = await within(turn(), 5000), q = await within(quiet(), 5000); console.log(JSON.stringify({ turn: !!t, quiet: !!q }))\`)
let said = ''; child.stdout.on('data', (d) => { said += d })
await new Promise((r) => child.on('exit', r))
outer?.()
console.log(JSON.stringify({ outer: !!outer, inner: !!inner, during, kept, child: last(said) ?? {}, after: places().length }))`)
check(nested.outer && nested.inner && nested.during === 2, 'quiet() inside quiet() in one process has the GPU alone at once')
check(nested.kept === 2, 'and giving the inner one back keeps the outer one whole')
check(nested.child.turn && nested.child.quiet, 'what a process that has the GPU alone starts, through a shell, has a turn and the GPU alone at once')
check(nested.after === 0, 'all given back after')

// Two checks run side by side by one run (test/all.mjs holds both places, each for one of them): neither has the GPU alone.
const siblings = run(`const a = await turn({ mine: false }), b = await turn({ mine: false })
const child = begin(\`const q = await quiet({ within: 2500 }); console.log(JSON.stringify({ alone: !!q }))\`, { ENGINE_TURN: '1' })
let said = ''; child.stdout.on('data', (d) => { said += d })
await new Promise((r) => child.on('exit', r))
a(); b()
console.log(JSON.stringify(last(said) ?? {}))`)
check(siblings.alone === false, 'a check given one of two turns its run holds does not have the GPU alone beside the other')

// Two processes that each hold a turn of their own and both ask for the GPU alone: once they waited on each other for good.
const pair = run(`const one = \`const t = await turn(); while (places().length < 2) await new Promise((r) => setTimeout(r, 50)); const idled = []; const q = await quiet({ idle: async (on) => { idled.push(on) } }); const at = Date.now(); await new Promise((r) => setTimeout(r, 300)); q(); console.log(JSON.stringify({ at, idled, kept: !!process.env.ENGINE_TURN })); t()\`
const a = begin(one), b = begin(one)
const out = await Promise.all([a, b].map((c) => new Promise((done) => { let s = ''; c.stdout.on('data', (d) => { s += d }); c.on('exit', () => done(s)) })))
console.log(JSON.stringify({ got: out.map(last), after: places().length }))`)
check(pair.got.every((g) => g?.kept), 'two that each hold a turn and want the GPU alone both have it, in turn, each its own turn kept after')
check(pair.got.every((g) => ['', 'true,false'].includes(String(g?.idled))) && pair.got.some((g) => g?.idled.length), `the one that gave its own turn back stopped drawing meanwhile (idle: ${pair.got.map((g) => JSON.stringify(g?.idled)).join(' and ')})`)
check(pair.after === 0, 'and nothing is left held')

// A holder killed outright (no way to give its turns back): what it held is free again.
const killed = run(`const holder = begin(\`await quiet(); console.log('ready'); setInterval(() => {}, 1000)\`)
await ready(holder)
const before = places().length
holder.kill('SIGKILL')
await new Promise((r) => holder.on('exit', r))
const all = await within(quiet(), 5000)
console.log(JSON.stringify({ before, had: !!all }))`)
check(killed.before === 2 && killed.had, 'turns held by a process that was killed are taken again')

// A wait on a live holder says who holds the turns, and fails after its limit (here 2 s; twenty minutes as it stands).
const stuck = run(`const holder = begin(\`await quiet(); console.log('ready'); setInterval(() => {}, 1000)\`)
await ready(holder)
const named = holders()
let error = null
try { await turn() } catch (e) { error = e.message }
const soft = await quiet({ within: 500 })
holder.kill()
console.log(JSON.stringify({ holder: holder.pid, named, error, soft }))`, { ENGINE_TURN_WAIT: '2' })
check(stuck.named.length === 2 && stuck.named.every((h) => h.pid === stuck.holder && /node/.test(h.what) && h.since), `the holders are named: pid, what it runs, since when (${JSON.stringify(stuck.named[0])})`)
check(!!stuck.error && stuck.error.includes(`pid ${stuck.holder}`), `a wait past its limit fails, naming the holder: ${stuck.error?.slice(0, 160)}`)
check(stuck.soft === null, 'quiet({ within }) gives up after that and returns nothing')

// Giving up keeps nothing taken on the way, and leaves the process's own turn held (taken again if it was given back
// while waiting), so that a later quiet() does not count one place short.
const gaveUp = run(`const holder = begin(\`await turn(); console.log('ready'); setInterval(() => {}, 1000)\`)
await ready(holder)
let threw = false
try { await quiet() } catch { threw = true }
const keptAfterThrow = ours()
const t = await turn()
const t0 = Date.now(), soft = await quiet({ within: 1500 }), took = Date.now() - t0
await new Promise((r) => setTimeout(r, 1500))
const ownAgain = ours(), said = process.env.ENGINE_TURN
const second = await quiet({ within: 1000 })
holder.kill(); await new Promise((r) => holder.on('exit', r))
const third = await within(quiet(), 5000), during = ours()
third?.()
console.log(JSON.stringify({ threw, keptAfterThrow, soft, took, ownAgain, said, second: !!second, third: !!third, during, after: ours() }))`, { ENGINE_TURN_WAIT: '2' })
check(gaveUp.threw && gaveUp.keptAfterThrow === 0, `a wait that fails at its limit keeps no place it took on the way (${gaveUp.keptAfterThrow} kept)`)
check(gaveUp.soft === null && gaveUp.took < 2500, `quiet({ within: 1500 }) gives up on time: ${gaveUp.took} ms`)
check(gaveUp.ownAgain === 1 && gaveUp.said === '1', 'and the own turn it gave back while waiting is held again')
check(!gaveUp.second, 'so a second quiet() with the other place still held is not alone')
check(gaveUp.third && gaveUp.during === 2 && gaveUp.after === 1, 'once that is given back, quiet() has both, and keeps its own turn after')

// One that wants every turn is not starved by checks handing turns on to each other: a single turn asked for after it
// waits until it has had them.
const fair = run(`const hold = (ms) => begin(\`const t = await turn(); console.log('ready'); await new Promise((r) => setTimeout(r, \${ms})); t()\`)
const a = hold(1500), b = hold(3000)
await Promise.all([ready(a), ready(b)])
let alone = 0, single = 0
const asks = (async () => { const q = await quiet(); alone = Date.now(); await new Promise((r) => setTimeout(r, 500)); q() })()
await new Promise((r) => setTimeout(r, 300))
const later = begin(\`const t = await turn(); console.log(JSON.stringify({ at: Date.now() })); t()\`)
let said = ''; later.stdout.on('data', (d) => { said += d })
await asks; await new Promise((r) => later.on('exit', r))
single = last(said)?.at ?? 0
console.log(JSON.stringify({ alone, single }))`)
check(fair.alone > 0 && fair.single > fair.alone, `a turn asked for while another waits for every turn comes after it (${fair.single - fair.alone} ms after)`)

// A wait that gives up after giving its own turn to one that asked first has its own turn again before it throws.
const handed = run(`const first = begin(\`const t = await turn(); const q = await quiet(); console.log('ready'); await new Promise((r) => setTimeout(r, 3500)); q(); setInterval(() => {}, 1000)\`)
const t = await turn()
const { existsSync } = await import('node:fs')
while (!existsSync(process.env.HOME + '/.village/engine/turns-wanted/' + first.pid)) await new Promise((r) => setTimeout(r, 50))
const idled = []
let threw = false
try { await quiet({ idle: async (on) => { idled.push(on) } }) } catch { threw = true }
const own = ours()
first.kill()
console.log(JSON.stringify({ threw, own, idled }))`, { ENGINE_TURN_WAIT: '2' })
check(handed.threw && handed.own === 1 && String(handed.idled) === 'true,false', `a wait that gave its own turn to an earlier one and then gave up has its turn again, drawing again after (${JSON.stringify(handed)})`)

// A wish and a place left by processes that are gone, their numbers now another process's, hold nothing up.
const reused = run(`const { spawn: start } = await import('node:child_process')
const { mkdirSync, writeFileSync, utimesSync, existsSync } = await import('node:fs')
const other = start('sleep', ['30'])
await new Promise((r) => setTimeout(r, 300))
const engine = process.env.HOME + '/.village/engine'
mkdirSync(engine + '/turns-wanted', { recursive: true }); mkdirSync(engine + '/turns/0', { recursive: true })
writeFileSync(engine + '/turns-wanted/' + other.pid, String(Date.now() - 5000))
writeFileSync(engine + '/turns/0/pid', String(other.pid))
const hourAgo = new Date(Date.now() - 3600_000); utimesSync(engine + '/turns/0/pid', hourAgo, hourAgo)
const t = await within(turn(), 5000), q = await within(quiet(), 5000)
const cleared = !existsSync(engine + '/turns-wanted/' + other.pid)
q?.(); t?.(); other.kill()
console.log(JSON.stringify({ turn: !!t, alone: !!q, cleared }))`)
check(reused.turn && reused.alone && reused.cleared, `a wish and a place said before their process's number was taken by another are cleared, not waited on (${JSON.stringify(reused)})`)

// One waiting on a turn lent to it (ENGINE_TURN) cannot give it back: it is not held up for good by one that asked
// first and needs that very turn (this runner holds it for the child; the earlier one holds the other, its own).
const lentLater = run(`const lend = await turn({ mine: false }), t0 = Date.now()
const earlier = begin(\`const t = await turn(); const q = await quiet(); console.log(JSON.stringify({ at: Date.now() })); q(); t()\`)
const { existsSync } = await import('node:fs')
while (!existsSync(process.env.HOME + '/.village/engine/turns-wanted/' + earlier.pid)) await new Promise((r) => setTimeout(r, 50))
const child = begin(\`const q = await quiet(); console.log(JSON.stringify({ at: Date.now() })); q()\`, { ENGINE_TURN: '1' })
let childSaid = '', earlierSaid = ''
child.stdout.on('data', (d) => { childSaid += d }); earlier.stdout.on('data', (d) => { earlierSaid += d })
await new Promise((r) => child.on('exit', r)); lend()
await new Promise((r) => earlier.on('exit', r))
console.log(JSON.stringify({ child: (last(childSaid)?.at ?? 0) - t0, earlier: (last(earlierSaid)?.at ?? 0) - t0 }))`, { ENGINE_TURN_WATCH: '2', ENGINE_TURN_WAIT: '30' })
check(lentLater.child > 0 && lentLater.child < 8000 && lentLater.earlier > lentLater.child, `a check on a lent turn has the GPU alone ${lentLater.child} ms after asking behind an earlier one that needs that turn, which has it after (${lentLater.earlier} ms)`)

// The time aside outlasts three of the 200 ms looks that `quiet` takes, however short the watch; the two-minute watch's is 8 to 16 s.
check(standAsideDurationMs(2000, 0) >= 600, `a short watch still stands aside for three looks (${standAsideDurationMs(2000, 0)} ms)`)
check(standAsideDurationMs(120_000, 0) === 8000 && standAsideDurationMs(120_000, 0.5) === 12_000, 'the two-minute watch stands aside for 8 s and up')
check(standAsideDurationMs(2000, 0.5) > standAsideDurationMs(2000, 0), 'the time aside differs by chance, so two waiters do not stay in step')

// The same, where the earlier one takes 1300 ms to stop its drawing, longer than the longest time aside (1200 ms): its
// time aside begins once its turn is free. Counted from before, it would be over by then, and the earlier one would
// take its turn back at once (`aside`: from the end of `idle(true)` to `idle(false)`, the first time).
const slowIdle = run(`const lend = await turn({ mine: false }), t0 = Date.now()
const earlier = begin(\`const t = await turn(); let stopped = 0, aside = null
const idle = async (on) => {
  if (on) { await new Promise((r) => setTimeout(r, 1300)); stopped = Date.now() }
  else if (aside === null) { aside = Date.now() - stopped; console.log(JSON.stringify({ aside })) }
}
const q = await quiet({ idle }); console.log(JSON.stringify({ at: Date.now(), aside })); q(); t()\`)
const { existsSync } = await import('node:fs')
while (!existsSync(process.env.HOME + '/.village/engine/turns-wanted/' + earlier.pid)) await new Promise((r) => setTimeout(r, 50))
const child = begin(\`const q = await quiet(); console.log(JSON.stringify({ at: Date.now() })); q()\`, { ENGINE_TURN: '1' })
let childSaid = '', earlierSaid = ''
child.stdout.on('data', (d) => { childSaid += d }); earlier.stdout.on('data', (d) => { earlierSaid += d })
await exited(child); lend()
await exited(earlier)
console.log(JSON.stringify({ child: (last(childSaid)?.at ?? 0) - t0, earlier: (last(earlierSaid)?.at ?? 0) - t0, aside: last(earlierSaid)?.aside ?? null }))`, { ENGINE_TURN_WATCH: '2', ENGINE_TURN_WAIT: '15' })
check(slowIdle.aside !== null && slowIdle.aside >= 550, `one slow to stop drawing stands aside in full once its turn is free (${slowIdle.aside} ms)`)
check(slowIdle.child > 0 && slowIdle.child < 5000 && slowIdle.earlier > slowIdle.child, `and the check on a lent turn has the GPU alone that first time (${slowIdle.child} ms, then ${slowIdle.earlier} ms)`)

// One that holds nothing has nothing to stand aside with: it takes a turn that comes free just after its watch would
// have ended. (Standing aside in step with the one it waits on, it missed that one's time aside. The longest time
// aside, by its Math.random, tells the two apart.)
const emptyHanded = run(`const lend = await turn({ mine: false }), other = await turn({ mine: false })
const { existsSync, readFileSync } = await import('node:fs')
const child = begin(\`Math.random = () => 0.999; const q = await quiet(); console.log(JSON.stringify({ at: Date.now() })); q()\`, { ENGINE_TURN: '1' })
let said = ''; child.stdout.on('data', (d) => { said += d })
const wanted = process.env.HOME + '/.village/engine/turns-wanted/' + child.pid
while (!existsSync(wanted)) await new Promise((r) => setTimeout(r, 20))
await new Promise((r) => setTimeout(r, Number(readFileSync(wanted, 'utf8')) + 2250 - Date.now()))
const freed = Date.now(); other()
await exited(child); lend()
console.log(JSON.stringify({ ms: (last(said)?.at ?? NaN) - freed }))`, { ENGINE_TURN_WATCH: '2', ENGINE_TURN_WAIT: '15' })
check(emptyHanded.ms !== null && emptyHanded.ms < 600, `a waiter that holds nothing does not stand aside: it takes a turn ${emptyHanded.ms} ms after it comes free`)

// One that asked first, holding a turn of its own, has a place that comes free before one that asked later with none.
const order = run(`const { existsSync } = await import('node:fs')
const wanted = (c) => existsSync(process.env.HOME + '/.village/engine/turns-wanted/' + c.pid)
const holder = begin(\`const t = await turn(); console.log('ready'); await new Promise((r) => setTimeout(r, 2500)); t()\`)
await ready(holder)
const t0 = Date.now(), times = {}
const earlier = begin(\`const t = await turn(); const q = await quiet(); console.log(JSON.stringify({ at: Date.now() })); await new Promise((r) => setTimeout(r, 300)); q(); t()\`)
while (!wanted(earlier)) await new Promise((r) => setTimeout(r, 20))
const later = begin(\`const q = await quiet(); console.log(JSON.stringify({ at: Date.now() })); q()\`)
for (const [name, c] of [['earlier', earlier], ['later', later]]) { let s = ''; c.stdout.on('data', (d) => { s += d }); times[name] = new Promise((r) => c.on('exit', () => r((last(s)?.at ?? 0) - t0))) }
console.log(JSON.stringify({ earlier: await times.earlier, later: await times.later }))`, { ENGINE_TURN_WATCH: '6' })
check(order.earlier > 0 && order.earlier < 5000 && order.later > order.earlier, `the earlier waiter with a turn of its own has the GPU alone first (${order.earlier} ms), the later one with none after (${order.later} ms)`)

// A holder whose heartbeat stops (frozen with SIGSTOP: PID still alive, event loop stopped) loses its lease within
// ENGINE_TURN_LEASE + a little; the waiter takes the turn, logs who held it, for how long and why, and once resumed
// the old holder's next lock calls fail loudly instead of drawing concurrently (#255).
const frozen = run(`const { writeFileSync } = await import('node:fs')
const flag = process.env.HOME + '/wake'
const holder = begin(\`
  const { existsSync } = await import('node:fs')
  await quiet()
  console.log('ready')
  while (!existsSync(\${JSON.stringify(flag)})) await new Promise((r) => setTimeout(r, 40))
  const errs = []
  for (const [name, fn] of [['turn', () => turn()], ['quiet', () => quiet()], ['assertTurn', () => assertTurn()]]) {
    try { await fn(); errs.push(name + ':OK') } catch (e) { errs.push(name + ':' + e.message) }
  }
  console.log(JSON.stringify({ errs }))
\`)
let holderOut = ''; holder.stdout.on('data', (d) => { holderOut += d })
await ready(holder)
holder.kill('SIGSTOP')
const t0 = Date.now()
const got = await within(turn(), 8000), waited = Date.now() - t0
const heldNow = ours()
writeFileSync(flag, '1')
holder.kill('SIGCONT')
await new Promise((r) => holder.on('exit', r))
const stillOurs = ours()
got?.()
console.log(JSON.stringify({ holderPid: holder.pid, had: !!got, waited, heldNow, stillOurs, after: places().length, holder: last(holderOut) ?? {} }))`, { ENGINE_TURN_LEASE: '2', ENGINE_TURN_MAX: '30', ENGINE_TURN_WAIT: '10' })
check(frozen.had && frozen.waited >= 1800 && frozen.waited < 5000, `frozen holder that stops renewing loses its turn within lease + margin (${frozen.waited} ms for 2 s lease)`)
check(frozen._log.includes(`pid ${frozen.holderPid}`) && frozen._log.includes('held ') && frozen._log.includes('heartbeat stopped'), `reclaim prints who held the turn, for how long, and why (${frozen._log.trim().split('\n')[0] ?? 'none'})`)
check(frozen.heldNow === 1 && frozen.stillOurs === 1 && frozen.after === 0, 'the new holder keeps its turn even after the stale holder wakes and exits, and leaves nothing behind')
check(frozen.holder.errs?.length === 3 && frozen.holder.errs.every((e) => /lease (was lost|expired)/.test(e)), `resumed old holder fails loudly on its next lock calls (${JSON.stringify(frozen.holder.errs)})`)

// A live holder that keeps renewing past the lease window keeps its turn (current behavior preserved for live holders).
const liveRenew = run(`const t0 = Date.now()
const holder = begin(\`const q = await quiet(); console.log('ready'); await new Promise((r) => setTimeout(r, 2500)); q(); console.log(JSON.stringify({ released: Date.now() }))\`)
let holderOut = ''; holder.stdout.on('data', (d) => { holderOut += d })
await ready(holder)
const got = await within(turn(), 8000), tookAt = Date.now()
got?.()
await exited(holder)
const released = last(holderOut)?.released ?? 0
console.log(JSON.stringify({ had: !!got, tookMs: tookAt - t0, afterRelease: tookAt >= released - 50, reclaimed: false }))`, { ENGINE_TURN_LEASE: '1', ENGINE_TURN_MAX: '15', ENGINE_TURN_WAIT: '10' })
check(liveRenew.had && liveRenew.afterRelease && !liveRenew._log.includes('reclaimed GPU turn'), `live holder renewing past its 1 s lease keeps its turn for 2.5 s until normal release (${liveRenew.tookMs} ms)`)

// A live holder that keeps renewing past ENGINE_TURN_MAX loses its turn and fails loudly on its next lock call.
const tooLong = run(`const holder = begin(\`
  await quiet()
  console.log('ready')
  await new Promise((r) => setTimeout(r, 3200))
  let err = null
  try { await turn() } catch (e) { err = e.message }
  console.log(JSON.stringify({ err }))
\`)
let holderOut = ''; holder.stdout.on('data', (d) => { holderOut += d })
await ready(holder)
const t0 = Date.now()
const got = await within(turn(), 8000), waited = Date.now() - t0
got?.()
await exited(holder)
console.log(JSON.stringify({ holderPid: holder.pid, had: !!got, waited, err: last(holderOut)?.err ?? null }))`, { ENGINE_TURN_LEASE: '10', ENGINE_TURN_MAX: '2', ENGINE_TURN_WAIT: '10' })
check(tooLong.had && tooLong.waited >= 1800 && tooLong.waited < 5000, `holder past maximum turn length loses its turn even while renewing (${tooLong.waited} ms for 2 s max)`)
check(tooLong._log.includes(`pid ${tooLong.holderPid}`) && tooLong._log.includes('maximum turn length'), `max-hold reclaim prints holder, duration and reason (${tooLong._log.trim().split('\n')[0] ?? 'none'})`)
check(!!tooLong.err && /lease (was lost|expired)/.test(tooLong.err), `holder past max length fails loudly on its next lock call (${tooLong.err})`)

// A check may declare a longer maxMs than the default ENGINE_TURN_MAX (e.g. street): it is not reclaimed early.
const declared = run(`const t0 = Date.now()
const holder = begin(\`const q = await quiet({ maxMs: 6000 }); console.log('ready'); await new Promise((r) => setTimeout(r, 2200)); q(); console.log(JSON.stringify({ released: Date.now() }))\`)
let holderOut = ''; holder.stdout.on('data', (d) => { holderOut += d })
await ready(holder)
const got = await within(turn(), 8000), tookAt = Date.now()
got?.()
await exited(holder)
const released = last(holderOut)?.released ?? 0
console.log(JSON.stringify({ had: !!got, tookMs: tookAt - t0, afterRelease: tookAt >= released - 50 }))`, { ENGINE_TURN_LEASE: '10', ENGINE_TURN_MAX: '1', ENGINE_TURN_WAIT: '10' })
check(declared.had && declared.afterRelease && !declared._log.includes('reclaimed GPU turn'), `holder declaring maxMs: 6000 is not reclaimed at default 1 s max (${declared.tookMs} ms)`)

// A child running on a lent turn (ENGINE_TURN_LEASE_REF) also fails loudly if its parent's lease is lost.
const lentLost = run(`let lostNotified = null
const back = await turn({ mine: false, maxMs: 1200, onLost: (r) => { lostNotified = r } })
const child = begin(\`
  await new Promise((r) => setTimeout(r, 1800))
  let err = null
  try { await turn() } catch (e) { err = e.message }
  console.log(JSON.stringify({ err }))
\`, back.env)
let childOut = ''; child.stdout.on('data', (d) => { childOut += d })
await exited(child)
back()
console.log(JSON.stringify({ lostNotified, childErr: last(childOut)?.err ?? null }))`, { ENGINE_TURN_LEASE: '10', ENGINE_TURN_MAX: '10' })
check(!!lentLost.lostNotified && !!lentLost.childErr && /lease .*?(was lost|expired)/.test(lentLost.childErr), `child on a lent turn fails loudly once its lease expires (${lentLost.childErr})`)

// quiet() takes all four turns when ENGINE_TURNS=4 and blocks an unrelated turn waiter until released (#1867).
{
  const quietFour = run(`
    const q = await within(quiet(), 5000)
    const during = places().length
    const waiter = begin(\`const t = await turn(); console.log(JSON.stringify({ at: Date.now() })); t()\`, { ENGINE_TURN: '', ENGINE_TURN_LEASE_REF: '', ENGINE_QUIET: '', ENGINE_QUIET_REF: '' })
    let wOut = ''; waiter.stdout.on('data', (d) => { wOut += d })
    await new Promise((r) => setTimeout(r, 700))
    const releasedAt = Date.now()
    q?.()
    await exited(waiter)
    console.log(JSON.stringify({ had: !!q, during, after: places().length, waiterAt: last(wOut)?.at ?? 0, releasedAt }))
  `, { ENGINE_TURNS: '4' })
  check(quietFour.had && quietFour.during === 4 && quietFour.after === 0 && quietFour.waiterAt >= quietFour.releasedAt - 50, `quiet() takes all 4 turns and blocks waiters until release (during=${quietFour.during}, delta=${quietFour.waiterAt - quietFour.releasedAt} ms)`)
}

// A turn given back by an idle Studio session is taken immediately by a waiting process, and the session re-acquires
// a turn transparently on its next call (#1867).
{
  const idleHandover = run(`
    import { EventEmitter } from 'node:events'
    import { GameSessionHub } from ${JSON.stringify(hubMod)}
    const busy = await turn({ mine: false })
    const engine = { resting: false, frames: 10, pause(on) { this.resting = Boolean(on) } }
    const ticker = setInterval(() => { if (!engine.resting) engine.frames++ }, 25)
    let wsRef = null
    const hubRef = { current: null }
    const hub = new GameSessionHub({
      bridgeUrl: 'http://127.0.0.1:1',
      secret: 'sec',
      turnIdleMs: 1200,
      idleMs: 0,
      loadRuntime: async () => ({
        CHROME: {},
        acquireGpuTurn: turn,
        launchChrome: async () => {
          const b = new EventEmitter()
          b.isConnected = () => true
          b.close = async () => {}
          b.process = () => ({ kill() {} })
          b.newContext = async () => ({
            newPage: async () => {
              const p = new EventEmitter()
              p.isClosed = () => false
              p.evaluate = async (fn) => {
                globalThis.engine = engine
                try { return typeof fn === 'function' ? await fn() : eval(fn) } finally { delete globalThis.engine }
              }
              p.goto = async (urlStr) => {
                const sid = new URLSearchParams(new URL(urlStr).hash.slice(1)).get('session')
                const ws = new EventEmitter()
                ws.open = true
                ws.sendJson = (m) => {
                  if (m.type === 'command') {
                    queueMicrotask(() => ws.emit('message', JSON.stringify({ type: 'response', id: m.id, ok: true, result: { paused: engine.resting, frames: engine.frames } })))
                  }
                }
                ws.close = () => { ws.open = false; ws.emit('close') }
                wsRef = ws
                hubRef.current.attachSocket(ws, { sessionId: sid, kind: 'headless' })
                ws.emit('message', JSON.stringify({ type: 'register', sessionId: sid, tools: [] }))
              }
              return p
            },
            newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }),
          })
          return b
        },
      }),
    })
    hubRef.current = hub
    const s = await hub.spawnHeadless({ url: 'http://127.0.0.1:1/city', waitSettled: false })
    const placesWhenFull = places().length
    // Both turns are now held (busy + session). Start a waiter process; it must take the turn once the session idles.
    const t0 = Date.now()
    const waiter = begin(\`const t = await turn(); console.log(JSON.stringify({ tookAt: Date.now() })); await new Promise((r) => setTimeout(r, 400)); t()\`)
    let wOut = ''; waiter.stdout.on('data', (d) => { wOut += d })
    await exited(waiter)
    const waiterTookMs = (last(wOut)?.tookAt ?? 0) - t0
    const pausedFrames1 = engine.frames
    await new Promise((r) => setTimeout(r, 150))
    const pausedFrames2 = engine.frames
    const pausedState = { resting: engine.resting, turnPaused: hub.listSessions()[0]?.turnPaused, placesAfterWaiter: places().length }
    // Next call wakes the session, re-acquires a turn, unpauses, and reports sessionResumed.
    const resumed = await hub.invoke({ sessionId: s.sessionId, op: 'status', access: 'observe' })
    const resumedFrames1 = engine.frames
    await new Promise((r) => setTimeout(r, 150))
    const resumedFrames2 = engine.frames
    const placesAfterResume = places().length
    clearInterval(ticker)
    await hub.closeAll()
    busy()
    console.log(JSON.stringify({
      placesWhenFull,
      waiterTookMs,
      pausedState,
      pausedFrames1,
      pausedFrames2,
      resumedPaused: resumed.paused,
      sessionResumed: resumed.sessionResumed,
      resumedFrames1,
      resumedFrames2,
      placesAfterResume,
      after: places().length,
    }))
  `, { ENGINE_TURNS: '2', ENGINE_TURN_WAIT: '10' })
  check(idleHandover.placesWhenFull === 2 && idleHandover.waiterTookMs >= 900 && idleHandover.waiterTookMs < 5000, `idle holder releases its turn so a blocked waiter takes it (${idleHandover.waiterTookMs} ms)`)
  check(idleHandover.pausedState?.resting === true && idleHandover.pausedState?.turnPaused === true && idleHandover.pausedFrames1 === idleHandover.pausedFrames2 && idleHandover.pausedState?.placesAfterWaiter === 1, `while idle-paused, frame counter does not advance (${idleHandover.pausedFrames1} === ${idleHandover.pausedFrames2}) and turn is free`)
  check(idleHandover.resumedPaused === false && idleHandover.sessionResumed?.wasPaused === true && typeof idleHandover.sessionResumed?.turnWaitMs === 'number' && idleHandover.resumedFrames2 > idleHandover.resumedFrames1 && idleHandover.placesAfterResume === 2 && idleHandover.after === 0, `next call re-acquires turn, unpauses page (${idleHandover.resumedFrames1} -> ${idleHandover.resumedFrames2}), and reports sessionResumed`)
}

// A wait for a turn may be bounded (`waitMs`) or ended (`signal`): it then takes nothing, however soon one comes free
// (a Studio session resuming, #1867).
const bounded = run(`const holder = begin(\`await quiet(); console.log('ready'); setInterval(() => {}, 1000)\`)
await ready(holder)
let t0 = Date.now(), timedOut = null
try { await within(turn({ mine: false, waitMs: 700 }), 8000) } catch (e) { timedOut = e.message }
const tookMs = Date.now() - t0
const abort = new AbortController()
let ended = null, endedMs = null
const waiting = turn({ mine: false, signal: abort.signal }).then(() => { ended = 'took' }, (e) => { ended = e.message; endedMs = Date.now() - t0 })
await new Promise((r) => setTimeout(r, 700))
t0 = Date.now(); abort.abort(new Error('closed'))
await within(waiting, 3000)
holder.kill(); await exited(holder)
await new Promise((r) => setTimeout(r, 1200))
let early = null
try { await turn({ mine: false, signal: abort.signal }) } catch (e) { early = e.message }
console.log(JSON.stringify({ holder: holder.pid, timedOut, tookMs, ended, endedMs, early, ours: ours() }))`, { ENGINE_TURN_WAIT: '20' })
// A turn that comes free after `waitMs` is over, but before the next look, is not taken.
const late = run(`const holder = begin(\`const back = await quiet(); console.log('ready'); setTimeout(back, 150); setInterval(() => {}, 1000)\`)
await ready(holder)
let out = 'took'
try { const back = await within(turn({ mine: false, waitMs: 10 }), 8000); back() } catch (e) { out = e.message }
holder.kill(); await exited(holder)
console.log(JSON.stringify({ out, ours: ours() }))`, { ENGINE_TURN_WAIT: '20' })
check(late.out.includes('gave up') && late.ours === 0, `turn({ waitMs }) takes nothing once its limit is over, though a turn came free before its next look (${late.out.slice(0, 40)})`)
check(!!bounded.timedOut && bounded.timedOut.includes(`pid ${bounded.holder}`) && bounded.tookMs < 4000, `turn({ waitMs }) gives up before ENGINE_TURN_WAIT and names the holders (${bounded.tookMs} ms)`)
check(bounded.ended === 'closed' && bounded.endedMs < 400 && bounded.early === 'closed' && bounded.ours === 0, `turn({ signal }) ends the wait at once with its reason and takes nothing afterwards (${bounded.ended}, ${bounded.endedMs} ms, ${bounded.ours} held)`)

// A CPU slot of the heavy queue opens no browser that draws on the GPU (#3004): what would open one refuses before a page server or a turn,
// while every case above passes in such a slot. Were a refusal gone, nothing could start here: no `node` on the PATH for
// the server, no Chrome at its path and no browsers of Playwright's.
const slot = process.env.VW_HEAVY_CLASS
const refusal = (cls) => {
  if (cls === undefined) delete process.env.VW_HEAVY_CLASS
  else process.env.VW_HEAVY_CLASS = cls
  try { assertGpuSlot('a picture'); return null } catch (e) { return e.message } finally {
    if (slot === undefined) delete process.env.VW_HEAVY_CLASS
    else process.env.VW_HEAVY_CLASS = slot
  }
}
const said = refusal('cpu')
check(said === 'refusing a picture inside a heavy.ts cpu slot (VW_HEAVY_CLASS=cpu): submit via "node engine/heavy.ts gpu" (or pass --no-draw to all.mjs)', `assertGpuSlot refuses a CPU slot and says where to go (${said})`)
check([undefined, '', 'gpu'].every((cls) => refusal(cls) === null), 'assertGpuSlot passes a GPU slot and a run outside the queue')
for (const [call, what] of [
  ['launchChrome()', 'Chrome launch'], ['launchChromeServer()', 'Chrome server launch'], ['browsers.chrome()', 'Chrome launch'],
  ['browsers.webkit()', 'WebKit launch'], ['chrome()', 'Chrome launch'], ['start()', 'browser test'],
]) {
  const r = run(`const { browsers, chrome, launchChrome, launchChromeServer, start } = await import(${JSON.stringify(kit)})
const { existsSync } = await import('node:fs')
const t0 = Date.now()
let why = null
try { await ${call} } catch (e) { why = e.message }
console.log(JSON.stringify({ why, ms: Date.now() - t0, touched: existsSync(process.env.HOME + '/.village'), places: places().length }))`,
  { VW_HEAVY_CLASS: 'cpu', ENGINE_KIT: '', ENGINE_SHARED: '', PATH: '/nonexistent', CHROME_EXECUTABLE_PATH: '/nonexistent/chrome', PLAYWRIGHT_BROWSERS_PATH: '/nonexistent' })
  check(r.why?.startsWith(`refusing ${what} inside a heavy.ts cpu slot`) && r.ms < 2000 && !r.touched && r.places === 0, `${call} refuses a CPU slot at once and takes no turn (${r.ms} ms, ${r.places} places: ${r.why})`)
}
// Chrome kept off the GPU is CPU work: a CPU slot launches it. Playwright's own launches are stubbed, so nothing starts.
const soft = [['--disable-gpu'], [...CHROME.args, '--use-webgpu-adapter=swiftshader'], ['--disable-gpu', '--', 'https://example.invalid']]
const hard = [undefined, {}, { args: '--disable-gpu' }, CHROME, { args: ['--disable-gpu-shader-disk-cache'] }, { args: ['--disable-gpu-vsync'] },
  { args: ['--', '--disable-gpu'] }, { args: ['--', '--use-webgpu-adapter=swiftshader'] }, { args: ['--use-webgpu-adapter=swiftshader', '--use-webgpu-adapter=default'] }]
check(soft.every((args) => isSoftwareChrome({ ...CHROME, args }) === true) && hard.every((options) => isSoftwareChrome(options) === false), 'isSoftwareChrome knows --disable-gpu and SwiftShader, and neither a switch that only begins like one, one after --, nor two adapters at odds')
{
  const r = run(`const { CHROME, launchChrome, launchChromeServer, loadPlaywright } = await import(${JSON.stringify(kit)})
const { chromium } = await loadPlaywright()
let launched = 0, given = null
const stub = async (options) => { launched++; given = options.args; return { once() {}, newPage: async () => ({ goto: async () => {}, evaluate: async () => 1, close: async () => {} }) } }
chromium.launch = chromium.launchServer = stub
const tried = []
for (const launch of [launchChrome, launchChromeServer]) for (const args of ${JSON.stringify([...soft.slice(0, 2), ['--disable-gpu-vsync']])}) {
  const before = launched
  let why = null
  try { await launch({ ...CHROME, args }) } catch (e) { why = e.message }
  tried.push({ why, launched: launched - before })
}
// The caller changes its options while Playwright loads: what was judged is what is launched.
const changed = []
for (const launch of [launchChrome, launchChromeServer]) for (const change of [(o) => o.args.pop(), (o) => { o.args = [] }]) {
  const options = { ...CHROME, args: ['--disable-gpu'] }, pending = launch(options)
  change(options)
  await pending
  changed.push(given)
}
console.log(JSON.stringify({ tried, changed, places: places().length }))`, { VW_HEAVY_CLASS: 'cpu', CHROME_EXECUTABLE_PATH: '/nonexistent/chrome' })
  const went = (t) => t.why === null && t.launched === 1, refused = (t, what) => t.launched === 0 && t.why?.startsWith(`refusing ${what} inside`)
  const [a, b, c, d, e, f] = r.tried
  check([a, b, d, e].every(went) && r.places === 0, `a CPU slot launches software-only Chrome, and its server (${JSON.stringify([a, b, d, e])})`)
  check(r.changed.length === 4 && r.changed.every((args) => args.length === 1 && args[0] === '--disable-gpu'), `options changed after the call do not reach Chrome or its server (${JSON.stringify(r.changed)})`)
  check(refused(c, 'Chrome launch') && refused(f, 'Chrome server launch'), `a CPU slot refuses Chrome with only --disable-gpu-vsync (${c.why}; ${f.why})`)
}
// The page server's hold on this process's end goes when it is stopped.
const ends = run(`const { serve } = await import(${JSON.stringify(kit)})
const count = () => process.listenerCount('exit'), before = count(), during = [], after = []
for (let i = 0; i < 2; i++) { const server = await serve(); during.push(count()); server.stop(); after.push(count()) }
console.log(JSON.stringify({ before, during, after }))`)
check(ends.during.every((n) => n === ends.before + 1) && ends.after.every((n) => n === ends.before), `serve() and stop() leave no exit listener behind (${ends.before}, then ${ends.during}, then ${ends.after})`)
// A script that starts its own page server and then asks for a browser is refused too, and its server ends with it.
{
  const home = mkdtempSync(join(tmpdir(), 'engine-turns-'))
  try {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { chrome, serve } from ${JSON.stringify(kit)}
console.log((await serve()).url)
await chrome()`], { env: { ...process.env, HOME: home, VW_HEAVY_CLASS: 'cpu', ENGINE_KIT: '', CHROME_EXECUTABLE_PATH: '/nonexistent/chrome' }, encoding: 'utf8', timeout: 20_000 })
    const url = r.stdout.trim().split('\n').at(-1)
    const answers = /^http/.test(url) && await fetch(url).then(() => true, () => false)
    check(r.status === 1 && r.stderr.includes('refusing Chrome launch') && /^http/.test(url) && !answers, `a script refused after serve() ends, and its page server with it (ended ${r.status ?? r.signal}, server ${answers ? 'still answers' : 'gone'})`)
  } finally { rmSync(home, { recursive: true, force: true }) }
}

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('turns: ok')
