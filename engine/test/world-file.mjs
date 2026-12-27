// The file a shared world is kept in is never lost, whatever happens to its server (#2447, serve/world-file.mjs).
//
//  - A server that is killed while it starts, or finds the disk full then, leaves the file as it was: every start writes
//    all of it anew. What it had begun to write is swept away by the next.
//  - A bad end of the file is kept beside it, and the world starts with all that was before it.
//  - Something bad in the middle is passed over, with a copy of the whole file as it was beside it, and all that comes
//    after it is in the world: also where it no longer says how long it is.
//  - Whatever stretch of a file is spoilt, no other frame of it is lost.
//
//   node test/world-file.mjs            the core must be built (npm run core)
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ECHO, LOG, frame, words } from '../serve/protocol.mjs'
import { framesIn, partingWords } from '../serve/world-file.mjs'
import { here } from './kit.mjs'
import { comesBack } from '../page/door.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const BRICK = 8
/** What was done to a world: a cell laid over the street for each frame, as the core says it or as someone's ask, so that each can be looked for. */
const spot = (i) => [700 + i * 2, 190, 4080], COUNT = 90
const done = (i) => {
  const [x, y, z] = spot(i), row = [x, x + 1, y, z, BRICK]
  return i % 3 ? frame(LOG, i, words([1, 0, 0, 0], Uint32Array.from([1, 11, x, y, z, x + 1, y + 1, z + 1, ...row]))) : frame(ECHO, i, Buffer.from(JSON.stringify({ by: 'ada', edit: [1, 1, ...row], box: [x, y, z, x + 1, y + 1, z + 1], for: 'x'.repeat(90) })))
}
const frames = Array.from({ length: COUNT }, (_, i) => done(i)), whole = Buffer.concat(frames), from = frames.map((_, i) => frames.slice(0, i).reduce((n, f) => n + f.length, 0))
const ids = (all) => [...framesIn(all)].flatMap((f) => (f.is?.edit ? [(f.is.edit[2] - 700) / 2] : []))

// ── What a server says when it ends for a newer version ──
{
  const [usual, apart] = [false, true].map((v) => Object.values(partingWords(v)))
  check(usual.every((w) => /what you built is kept/i.test(w)) && apart.every((w) => /stays saved on the server, but the city may start fresh/.test(w) && !/is kept/.test(w)), 'a server that keeps rebuilt cities apart does not promise that what was built is there after a new version')
  check([false, true].every((v) => { const { end } = partingWords(v); return comesBack(end) && end.length <= 200 }), 'and either way the page comes back by itself, and shows all of it')
}

// ── Read ──
{
  let seed = 7, lost = 0, thrown = 0, passed = 0
  const any = (n) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n, rounds = 600
  for (let k = 0; k < rounds; k++) {
    const all = Buffer.from(whole), a = any(all.length), b = Math.min(all.length, a + 1 + any(k % 3 ? 40 : 900)), fill = [0, 255, null][k % 3]
    for (let i = a; i < b; i++) all[i] = fill ?? any(256)
    try {
      const read = ids(all)
      if (read.length < COUNT) passed++
      for (let i = 0; i < COUNT; i++) if ((from[i] + frames[i].length <= a || from[i] >= b) && !read.includes(i)) lost++
    } catch { thrown++ }
  }
  check(!lost && !thrown && passed > rounds / 3, `${rounds} files with a stretch spoilt are read, and none loses a frame that was whole (${lost} lost, ${thrown} not read, ${passed} with something passed over)`)
  check(ids(whole).length === COUNT && [1, 11, 12, 40].every((n) => ids(whole.subarray(0, whole.length - n)).length === COUNT - 1), 'one that ends in half a frame is read up to it')
}

// ── The server ──
const dir = mkdtempSync(join(tmpdir(), 'world-file-')), file = join(dir, 'world.log'), beside = () => readdirSync(dir).filter((n) => n.startsWith('world.log.') && !n.endsWith('.json')), stop = join(dir, 'stop.mjs')
// The first 4,096 bytes of the world's file, or of what is to take its place, are written, and then the server is no more or the disk is full.
writeFileSync(stop, `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const { writeFileSync } = fs
fs.writeFileSync = (path, bytes, ...how) => {
  if (![${JSON.stringify(file)}, ${JSON.stringify(`${file}.part`)}].includes(path)) return writeFileSync(path, bytes, ...how)
  writeFileSync(path, bytes.subarray(0, 4096))
  if (process.env.STOP === 'killed') process.kill(process.pid, 'SIGKILL')
  throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
}
syncBuiltinESMExports()
`)
/** Starts a server on the file: once it is up {url, said, stop}, or, if it ended before that, {said}. `how`: what stops it. */
const serve = (how) => new Promise((resolve) => {
  const child = spawn('node', [...(how ? ['--import', pathToFileURL(stop).href] : []), 'serve.mjs', '--port', '0', '--reports', '/dev/null', '--world', file], { cwd: here, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, STOP: how ?? '' } })
  let said = ''
  const heard = (chunk) => { said += chunk; const m = /engine page on (http:\/\/127\.0\.0\.1:\d+)/.exec(said); if (m) resolve({ url: m[1], get said() { return said }, stop: () => new Promise((r) => { child.on('exit', r); child.kill() }) }) }
  child.stdout.on('data', heard); child.stderr.on('data', heard)
  child.on('exit', () => resolve({ said }))
})
/** Which of the frames a world has done. */
const has = async (s) => (await Promise.all(Array.from({ length: COUNT }, async (_, i) => { const [x, y, z] = spot(i); return (await (await fetch(`${s.url}/world/at?x=${x}&y=${y}&z=${z}`)).json()).kind === BRICK ? [i] : [] }))).flat()
const start = async (bytes) => { for (const f of beside()) rmSync(join(dir, f)); writeFileSync(file, bytes); const s = await serve(), is = s.url ? await has(s) : []; await s.stop?.(); return { up: !!s.url, is, said: s.said.split('\n').filter((l) => l.includes('cannot be read')), beside: beside().map((n) => [n, readFileSync(join(dir, n))]) } }
const all = Array.from({ length: COUNT }, (_, i) => i), but = (...out) => all.filter((i) => !out.includes(i)).join()
try {
  for (const how of ['killed', 'full']) {
    writeFileSync(file, whole)
    const s = await serve(how), kept = readFileSync(file).equals(whole)
    await s.stop?.()
    const left = beside().length, next = await serve(), is = next.url ? await has(next) : []
    await next.stop?.()
    check(!s.url && kept && is.join() === all.join() && !beside().length, `a server ${how === 'killed' ? 'killed' : 'that finds the disk full'} while it writes the file at its start leaves all of it as it was (${kept ? 'the same' : `${readFileSync(file).length} bytes of ${whole.length}`}; ${left} file beside it, ${beside().length} after the next start, with ${is.length} of ${COUNT} things done)`)
  }
  /** A frame with its contents spoilt, and its length as it was. */
  const zeros = (i) => Buffer.concat([frames[i].subarray(0, 12), Buffer.alloc(frames[i].length - 12)]), long = (i) => { const f = Buffer.from(frames[i]); f.writeUInt32LE(9999, 12 + 16 + 4); return f }
  const LAST = COUNT - 1, ASK = 87, before = (i) => whole.subarray(0, from[i])
  for (const [what, i, rest] of [['an ask full of zeros', ASK, zeros(ASK)], ['a record longer than its frame', LAST, long(LAST)], ['half a frame', LAST, frames[LAST].subarray(0, 30)], ['zeros and nothing else', LAST, Buffer.alloc(5000)]]) {
    const r = await start(Buffer.concat([before(i), rest]))
    check(r.up && r.is.join() === all.slice(0, i).join() && r.said.length === 1 && r.beside.length === 1 && r.beside[0][0].startsWith('world.log.bad-') && r.beside[0][1].equals(rest), `a file that ends in ${what} starts with all before it, and says once where the rest is (${r.is.length} of ${i} things done; beside it: ${r.beside.map(([n, b]) => `${n.replace(/\d+$/, '…')} of ${b.length} bytes`)})`)
  }
  const lies = (i, n) => { const f = Buffer.from(frames[i]); f.writeUInt32LE(n, 8); return f }
  for (const [what, spoilt] of [['an ask full of zeros', { 30: zeros(30) }], ['a record longer than its frame', { 31: long(31) }], ['a frame that says it is 4 GB long', { 40: lies(40, 2 ** 32 - 1) }], ['two in a row, one said to be shorter than it is', { 50: lies(50, 20), 51: zeros(51) }]]) {
    const was = Buffer.concat(frames.map((f, i) => spoilt[i] ?? f)), r = await start(was)
    check(r.up && r.is.join() === but(...Object.keys(spoilt).map(Number)) && r.said.length === 1 && r.beside.length === 1 && r.beside[0][0].startsWith('world.log.was-') && r.beside[0][1].equals(was), `one with ${what} in the middle loses that alone, and is kept beside as it was (${r.is.length} of ${COUNT} things done, ${r.said.length} line said, ${r.beside.length} copy)`)
  }
} finally { rmSync(dir, { recursive: true, force: true }) }
console.log(failures.length ? `world-file: ${failures.length} FAILED` : 'world-file: ok')
process.exit(failures.length ? 1 : 0)
