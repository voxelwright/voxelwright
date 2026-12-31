// A shared world's file is made short in two ways, and both are at work at once (#2447): it is folded (serve/fold.ts),
// on a thread of its own while the world goes on, and what was done to a place since mended goes out of it
// (serve/mended.ts). Each has the log be other frames under the other.
//
// On the real server, with a field burnt before it started, somebody standing in it, and holes blown far from there:
//  - the file isn't made shorter by what was mended while a fold is under way, and is straight after;
//  - a fold begins though a mended place waits to go out of the file, and takes it out;
//  - a place mended while a fold is under way still goes, and a hole blown there again after that does not go with it;
//  - a page that was there from the start, through all of it, has the same cells as one that joins at the end;
//  - every file that takes the world's place is on the disk first;
//  - started again it is, cell by cell, the world that all of it leaves when nothing is ever made shorter.
// The fold's thread is held at its end until the check lets it go (a preload), so that nothing depends on how long it takes.
//
//   node test/fold-mends.mjs            the core must be built (npm run core)
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ECHO, LOG, NOW, frame, kept, words } from '../serve/protocol.ts'
import { serve } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const bytes = readFileSync(new URL('../page/core.wasm', import.meta.url))
const fresh = async () => { const c = (await WebAssembly.instantiate(bytes, {})).instance.exports; c.fine_cells(1); return c }
const put = (c, w) => { const room = c.edits_room(w.length); new Int32Array(c.memory.buffer, room, w.length).set(w); c.world_edit(-1) }
const cells = (c, [x0, y0, z0, x1, y1, z1]) => { const out = []; for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) out.push(c.world_kind(x, y, z)); return out }
const differ = (a, b) => a.reduce((n, k, i) => n + (k !== b[i]), 0)

const dir = mkdtempSync(join(tmpdir(), 'fold-mends-')), file = join(dir, 'world.log'), begun = join(dir, 'begun'), go = join(dir, 'go'), hold = join(dir, 'hold.mjs'), sure = join(dir, 'sure')
// Every fold says that it has begun, and what comes of it is heard once `go` is there. And of every file that
// takes the place of the world's it is said whether all of it had been seen onto the disk.
writeFileSync(hold, `
import fs, { appendFileSync, existsSync, fstatSync, statSync } from 'node:fs'
import later from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import threads from 'node:worker_threads'
const Real = threads.Worker
threads.Worker = class extends Real {
  constructor(url, how) { super(url, how); if (how?.workerData?.folds) { appendFileSync(${JSON.stringify(begun)}, 'x'); this.held = new Promise((r) => { const t = setInterval(() => { if (existsSync(${JSON.stringify(go)})) { clearInterval(t); r() } }, 20) }) } }
  on(event, f) { return super.on(event, this.held ? (...a) => void this.held.then(() => f(...a)) : f) }
}
const { openSync, fsyncSync, renameSync } = fs, { open } = later, ours = (path) => String(path).startsWith(${JSON.stringify(`${file}.`)}) && /\\.(shorter|part|fold-[^.]*)$/.test(path) && !String(path).includes('.json'), at = new Map(), size = new Map()
later.open = async (path, ...how) => { const h = await open(path, ...how); if (ours(path)) { const sync = h.sync.bind(h); h.sync = async () => { await sync(); size.set(path, (await h.stat()).size) } } return h }
fs.openSync = (path, ...how) => { const fd = openSync(path, ...how); at.set(fd, path); return fd }
fs.fsyncSync = (fd) => { fsyncSync(fd); size.set(at.get(fd), fstatSync(fd).size) }
fs.renameSync = (from, to) => { if (ours(from)) appendFileSync(${JSON.stringify(sure)}, size.get(from) === statSync(from).size ? 'y' : 'n'); renameSync(from, to) }
syncBuiltinESMExports()
`)
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(hold)}`

// The field: 360 by 360 cells of the town's ground, burnt a cell at a time in no order, as a fire says it.
const EARTH = 1 | 4 << 8, SIDE = 360, X = 5000, Z = 4100, bare = await fresh(), want = await fresh(), burnt = []
const round = (rows) => rows.reduce((b, [x0, x1, y, z]) => [Math.min(b[0], x0), Math.min(b[1], y), Math.min(b[2], z), Math.max(b[3], x1), Math.max(b[4], y + 1), Math.max(b[5], z + 1)], [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity])
for (let n = 0; n < SIDE * SIDE;) {
  const rows = []
  for (let k = 0; k < 90; k++, n++) { const c = (n * 7919) % (SIDE * SIDE), x = X + (c % SIDE), z = Z + Math.floor(c / SIDE); rows.push([x, x + 1, bare.feet_at(x, z) - 1, z, EARTH]) }
  burnt.push(frame(LOG, burnt.length, words([1, 2, 3, 0], Uint32Array.from([1, 6 + rows.length * 5, ...round(rows), ...rows.flat()]))))
}
writeFileSync(file, Buffer.concat(burnt))
utimesSync(file, new Date(), new Date())
for (const f of burnt) put(want, kept(LOG, f.subarray(12)).edit)

// Some seconds after it was blown (what flew has come to rest by then) a hole's time has come, wherever nobody has been since the server started.
let server = await serve('/dev/null', ['--world', file, '--mends', '0.12'])
const ask = async (path, body) => { const how = body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }, r = await fetch(server.url + path, how).catch(() => fetch(server.url + path, how)), t = await r.text(); if (!r.ok) throw new Error(`${path}: ${r.status} ${t}`); return t ? JSON.parse(t) : null }
const until = async (what, ready, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = await ready(); if (v) return v } throw new Error(`${what}: not within ${ms / 1000} s`) }
const stands = (ahead) => ask('/world/mends', ahead ? { ahead } : undefined), folds = () => (existsSync(begun) ? statSync(begun).size : 0)
const people = new Map([['fay', [X + SIDE / 2, Z + SIDE / 2]]])
const here = () => Promise.all([...people].map(([by, [x, z]]) => ask('/world/here', { by, name: by, at: [x, bare.ground_at(x, z) + 16.5, z], yaw: 0 })))
const keeping = setInterval(() => here().catch(() => {}), 500)
/** A hole in the street, and whether it is there now, as the server has it: any cell round it that is not as it was made. */
const hole = (x, z) => ({ blast: [x, bare.ground_at(x, z) - 1, z], at: [x, z] })
const dig = ({ blast }) => ask('/world/ask', { by: 'ada', blast, radius: 2 })
const kindAt = async (x, y, z) => (await ask(`/world/at?x=${x}&y=${y}&z=${z}`)).kind, ROUND = Array.from({ length: 125 }, (_, i) => [i % 5 - 2, Math.floor(i / 5) % 5 - 2, Math.floor(i / 25) - 2])
const open = async ({ blast }) => (await Promise.all(ROUND.map(async (d) => { const c = blast.map((v, a) => v + d[a]); return await kindAt(...c) !== bare.world_kind(...c) }))).some(Boolean)
/** Until every hole there is has been mended: all but the field, where somebody stands. */
let had = 0
/** How often the file has a hole's blast. */
const kept_ = ({ blast }) => readFileSync(file, 'latin1').split(`"blast":[${blast}]`).length - 1
const mended = async (what) => { had = (await until(`${what} is mended`, async () => { const s = await stands(); return s.mended > had && s.places === 1 && s })).mended }
/** The world as a page makes it: one that joins now, up to "now"; or, `on`, one that stays (`page.c`, and how often a frame's number skipped one, which no page can go on from). */
async function joined(on = null) {
  const page = on ?? {}, res = await fetch(`${server.url}/world/stream?from=0`)
  Object.assign(page, { c: await fresh(), frames: 0, skipped: 0, next: 0 })
  let had = Buffer.alloc(0)
  for await (const chunk of res.body) {
    had = Buffer.concat([had, chunk])
    while (had.length >= 12 && had.length >= 12 + had.readUInt32LE(8)) {
      const kind = had.readUInt32LE(0), n = had.readUInt32LE(4), size = 12 + had.readUInt32LE(8), k = kind === ECHO || kind === LOG ? kept(kind, had.subarray(12, size)) : null
      if (kind === NOW && !on) return page
      if (kind === ECHO || kind === LOG) { page.frames++; if (n > page.next) page.skipped++; page.next = n + 1 }
      if (k?.edit) put(page.c, k.edit)
      had = had.subarray(size)
    }
  }
}
const [A, B, C, D] = [700, 800, 900, 1000].map((x) => hole(x, 4070)), [LOW, HIGH] = [-30, 30].map((d) => A.blast[1] + d), STREET = [670, LOW, 4040, 860, HIGH, 4100], ON = [940, LOW, 4040, 1030, HIGH, 4100], AGAIN = [860, LOW, 4040, 940, HIGH, 4100], FIELD = [X, bare.ground_at(X, Z) - 12, Z, X + 60, bare.ground_at(X, Z) + 12, Z + 60]
const stayed = {}
try {
  void joined(stayed).catch(() => {})
  await here()
  await until('the first fold begins', () => folds() === 1)
  await stands(61_000)
  // One is mended while the fold is under way.
  await dig(A)
  await mended('the first hole')
  await sleep(2500)
  const waits = (await stands()).file
  writeFileSync(go, '')
  const after = await until('the fold is done', async () => { const { file: f } = await stands(); return f.frames < waits.frames && f }, 10_000).catch(() => null)
  check(waits.runs === 0 && after?.frames * 5 < waits.frames, `a place mended while a fold is under way waits, and the fold is still good (${waits.frames} frames, now ${after?.frames})`)
  check(await until('it is out of the file', async () => (await stands()).file.runs === 1 && !kept_(A), 5000).catch(() => false), 'and it goes out of the file straight after')
  // The next time is a minute off, and much is built meanwhile.
  rmSync(go)
  await dig(B)
  await mended('the second hole')
  const stood = (await stands()).file
  for (let k = 0; k < 18; k++) {
    const rows = []
    for (let n = 0; n < 6000; n++) { const x = X + SIDE + 40 + n % 300, z = Z + k * 20 + Math.floor(n / 300); rows.push([x, x + 1, bare.feet_at(x, z), z, 8]) }
    rows.sort((a, b) => a[2] - b[2])
    const [x, , y, z] = rows[0], edit = [1, rows.length, ...rows.flat()]
    await ask('/world/ask', { by: 'ada', edit, release: [x, y + 400, z] })
    put(want, edit)
  }
  const begins = await until('a fold begins', () => folds() === 2, 15_000).catch(() => false)
  check(begins && kept_(B) && (await stands()).file.runs === 1, `one begins though a mended place waits to go out of the file (${stood.bytes} bytes, now ${(await stands()).file.bytes})`)
  // Two more are mended while that is under way; and once it is done, one is dug again with somebody beside it.
  await dig(C)
  await mended('the third hole')
  await dig(D)
  await mended('the fourth hole')
  writeFileSync(go, '')
  const out = await until('the second hole is out of the file', () => !kept_(B), 10_000).catch(() => false), again = await stands()
  check(out && again.file.runs === 1 && kept_(C) === 1 && kept_(D) === 1, `the fold takes that out as well, and what was mended since it began waits (${[A, B, C, D].map(kept_)} blasts in it)`)
  people.set('ada', C.at)
  await here()
  await dig(C)
  await until('the third hole is dug again', () => open(C))
  await stands(61_000)
  const last = await until('the file is made shorter again', async () => { const { file: f } = await stands(); return f.runs > again.file.runs && f })
  // (What was done where a hole is open stays, all of it: the blast that was mended there too.)
  check(kept_(C) === 2 && !kept_(D), `and goes out of the folded file, and the hole dug again does not (${[A, B, C, D].map(kept_)} blasts in it)`)
  const live = await Promise.all([A, B, C, D].map(open))
  check(live.join() === 'false,false,true,false', `the hole dug again is open, and no other (${live.join()})`)
  const page = await joined(), said = [STREET, ON, FIELD].map((b) => differ(cells(want, b), cells(page.c, b))), crater = cells(page.c, AGAIN)
  check(said.join() === '0,0,0', `a page that joins has every cell as if nothing had been made shorter (${said.join(', ')} not, of the street and of the burnt field)`)
  await sleep(500)
  const both = [STREET, ON, AGAIN, FIELD].map((b) => differ(cells(stayed.c, b), cells(page.c, b)))
  check(both.join() === '0,0,0,0' && !stayed.skipped && stayed.frames > page.frames, `and so has one that was there all along (${both.join(', ')} not; ${stayed.frames} frames told to it, ${stayed.skipped} numbers skipped, and ${page.frames} to the one that joined)`)
  const disk = readFileSync(sure, 'utf8')
  check(disk.length === last.runs + 3 && !disk.includes('n'), `every file that took the world's place was on the disk before: at the start, of two folds and of ${last.runs} mendings (${disk})`)
  server.stop(); await sleep(1500)
  server = await serve('/dev/null', ['--world', file, '--mends', '0'])
  const page2 = await joined(), left = [STREET, ON, FIELD].map((b) => differ(cells(want, b), cells(page2.c, b))).concat(differ(crater, cells(page2.c, AGAIN)))
  check(left.join() === '0,0,0,0' && await open(C) && !await open(D), `and so has the world started again (${left.join(', ')} not)`)
} catch (e) { check(false, `${e.stack ?? e}\n${JSON.stringify(await stands().catch(String))}`) } finally { clearInterval(keeping); server.stop(); await sleep(300); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
console.log(failures.length ? `fold-mends: ${failures.length} FAILED` : 'fold-mends: ok')
process.exit(failures.length ? 1 : 0)
