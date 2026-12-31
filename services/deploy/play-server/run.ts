// What voxelwright-play.service runs (#2386): the server version that `live` names (update.ts), and an eye on it. The
// unit starts this again whenever it ends, and each start reads the link anew, so the server changes version by ending.
//
//   run.ts <the server's own arguments>
//
// It passes on the word the updater leaves for this start (SIGHUP: go when nobody plays, SIGUSR2: go soon, see
// engine/server.ts) and holds the server to it; and it ends one that has stopped answering, or never began to. A
// version cannot be trusted with any of that itself: the one that has to go may be the one that is broken. So this file
// is the operator's (install.sh), and no update changes it.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { APART, COMMIT, ground, HERE, put, type Here } from './update.ts'

/** In ms: how often to look; how long a server may go without answering (it reads the city's index first when it starts, ten seconds today); how long one told to go soon has, a minute over its own five; how long an ending may take. */
export const TIMES = { every: 5000, silent: 180_000, soon: 360_000, end: 20_000 }
/** The signal for each word the updater leaves. Any other word, and none, has no signal. */
const SIGNALS: Record<string, NodeJS.Signals | undefined> = { 'when empty': 'SIGHUP', soon: 'SIGUSR2' }

/** Runs it until it ends. Gives its exit code. */
export function run(argv: readonly string[], { at = HERE, times = TIMES, log = console.log }: { at?: Here; times?: typeof TIMES; log?: (line: string) => void } = {}) {
  const id = randomBytes(8).toString('hex')
  let commit: string
  // The updater lets go of versions that are neither in place nor running. So what runs is written down first, and the
  // link read again: one that changed in between is the one to run. With it goes whether the server is told to keep rebuilt
  // cities apart: these are the very arguments it gets, from the unit as it is, and the updater asks for no less.
  do {
    commit = readlinkSync(at.live)
    if (!COMMIT.test(commit)) throw new Error(`${at.live} names no version`)
    put(at.running, `${commit} ${id}${argv.includes(APART) ? ' apart' : ''}\n`)
    chmodSync(at.running, 0o644)
  } while (readlinkSync(at.live) !== commit)

  const server = spawn(join(at.servers, commit, 'bin', 'voxelwright-server'), argv, { stdio: ['ignore', 'inherit', 'inherit'] })
  log(`${commit} starts`)
  let ending = false
  const end = (why?: string) => {
    if (ending) return
    ending = true
    if (why) log(`${commit} ${why}: it is ended`)
    server.kill('SIGINT')
    setTimeout(() => server.kill('SIGKILL'), times.end).unref()
  }
  let answered = performance.now(), told: string | null = null, looking = false
  const eye = setInterval(async () => {
    if (looking || ending) return
    looking = true
    const answers = await ground(at, Math.max(1000, times.every))
    looking = false
    if (answers) answered = performance.now()
    else if (performance.now() - answered > times.silent) return end(`has not answered for ${Math.round(times.silent / 1000)} s`)
    let word: string | null = null
    try { const [to, ...rest] = readFileSync(at.ask, 'utf8').trim().split(' '); if (to === id) word = rest.join(' ') } catch { /* nothing asked */ }
    // Said once each. "Soon" after "when empty" is more; the other way round it is no less.
    // (Nothing asked is the key 'null', which has no signal.)
    if (!SIGNALS[word!] || word === told || told === 'soon') return
    told = word
    log(`${commit} is told to go ${word}`)
    server.kill(SIGNALS[word!])
    if (word === 'soon') setTimeout(() => end('was told to go and is still here'), times.soon).unref()
  }, times.every)
  return new Promise<number>((done) => {
    const over = (code: number) => { clearInterval(eye); done(code) }
    server.on('error', (e) => { log(`${commit} does not start: ${e.message}`); over(1) })
    server.on('exit', (code, signal) => { log(`${commit} ended (${signal ?? code})`); over(code ?? 1) })
    for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => end())
  })
}

if (import.meta.main) process.exit(await run(process.argv.slice(2)))
