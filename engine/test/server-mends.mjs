// The shared city mends itself (#2447): on the real server, with a world of its own and its mending clock moved on
// (never waited for), asked by plain requests: no page. First that a file made shorter by what was mended comes to the
// same world, over many made-up histories done in the real core. The core must be built (npm run core).
//
//   node test/server-mends.mjs
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contains, sectorsOf } from '../cell-boxes.mjs'
import { Mends, NEAR, Touched } from '../mends.mjs'
import { puttingBack } from '../put-back.mjs'
import { ECHO, LOG, NOW, frame, kept, words as told } from '../serve/protocol.mjs'
import { mended, shorter } from '../serve/mended.mjs'
import { ROUND, WAVE } from '../rules/shots.mjs'
import { serve } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const bytes = readFileSync(new URL('../page/core.wasm', import.meta.url))
const fresh = async () => { const c = (await WebAssembly.instantiate(bytes, {})).instance.exports; c.fine_cells(1); return c }
const put = (c, w) => { const room = c.edits_room(w.length); new Int32Array(c.memory.buffer, room, w.length).set(w); c.world_edit(-1) }
/** Every cell of a box, in one core. */
const cells = (c, [x0, y0, z0, x1, y1, z1]) => { const out = new Uint16Array((x1 - x0) * (y1 - y0) * (z1 - z0)); let k = 0; for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) out[k++] = c.world_kind(x, y, z); return out }
const differ = (a, b) => { let n = 0; for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) n++; return n }

// ── When and where ───────────────────────────────────────────────────────
{
  const min = 60_000, row = (x, kind = 0) => new Touched().words([1, 1, x, x + 5, 10, 10, kind]).boxes
  const m = new Mends({ after: 12 * min })
  m.touch(row(100), 0); m.touch(row(110), min); m.touch(row(400), min); m.touch(row(660, 7), 1.5 * min, true); m.touch(row(3000, 7), 1.5 * min, true)
  check(m.places.length === 3 && m.sectors === 4, `holes side by side are one place, what fell near a hole is that hole's, and holes far apart are two (${m.places.length} places, ${m.sectors} sectors)`)
  m.watch(12.5 * min, [[200, 0, NEAR]])
  check(m.due(12.4 * min) === null || m.due(12.4 * min).box[0] === 3000, 'nothing is due before its time')
  check(m.due(13 * min) === null, 'nor within a minute of someone 200 m off')
  check(m.due(14 * min)?.box[0] === 100, 'then the longest left is first')
  const p = m.due(14 * min)
  m.later(p, 14 * min, 'a car is in it'); m.later(p, 15 * min, 'a car is in it')
  check(m.due(16 * min) !== p && p.next === 17 * min, 'one that could not be mended waits, longer each time')
}

// ── What a place was ─────────────────────────────────────────────────────
{
  // A hole over four sectors, put back a sector at a time from the top one: who hears the hole and its mending only now, and asks after, has the ground as it was made.
  const c = await fresh(), bare = await fresh(), Y = bare.ground_at(700, 4096), hole = [1, 0], asks = [], all = [660, Y - 80, 4060, 740, Y + 10, 4130]
  for (let y = Y - 70; y < Y; y++) for (let z = 4080; z < 4110; z++) hole.push(690, 720, y, z, 0)
  hole[1] = (hole.length - 2) / 5
  put(c, hole)
  const back = puttingBack({ core: () => c, post: (m) => asks.push(m.echo), edit: (w) => put(c, w), told: () => {}, lives: () => [], held: () => true, hold: async () => null, free: () => {} })
  const boxes = [...new Touched().words(hole).boxes.values()].sort((a, b) => b[1] - a[1])
  const why = await back.putBack(boxes), late = await fresh()
  for (const w of [hole, ...asks.map((a) => a.edit)]) put(late, w)
  check(why === '' && boxes.length > 3 && differ(cells(bare, all), cells(c, all)) === 0 && differ(cells(bare, all), cells(late, all)) === 0, `a hole through ${boxes.length} sectors is put back, for who saw it and for who hears of it later`)
  check(await back.putBack(boxes, { built: [[720, Y - 5, 4090, 730, Y, 4100]] }) === '', 'a place that is as it was needs nothing')
  put(c, hole)
  check(await back.putBack(boxes, { built: [[720, Y - 5, 4090, 730, Y, 4100]] }) === 'it reaches what someone built' && differ(cells(late, all), cells(c, all)) > 50_000, 'one that reaches what someone built is left as it is, all of it')
}

// ── A shorter file is the same world ─────────────────────────────────────
{
  let seed = 7
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
  const X = 700, Z = 4060, bare = await fresh(), Y = bare.ground_at(X, Z), all = [X - 70, Y - 40, Z - 70, X + 150, Y + 60, Z + 70]
  let wrong = 0, cut = 0, was = 0, now = 0
  const rounds = 40
  for (let round = 0; round < rounds; round++) {
    const c = await fresh(), log = [], mended = [], mends = new Mends({ after: 0 })
    const say = (kind, payload) => log.push(frame(kind, log.length, payload))
    const echo = (ask) => { say(ECHO, Buffer.from(JSON.stringify(ask))); const k = kept(ECHO, log.at(-1).subarray(12)); if (k?.edit) { put(c, k.edit); return k.edit } }
    const record = (tag, body) => { const w = Uint32Array.from([tag, body.length, ...body]); say(LOG, told([0, 0, 0, 0], w)); const k = kept(LOG, log.at(-1).subarray(12)); if (k?.edit) put(c, k.edit); return w }
    for (let step = 0; step < 24; step++) {
      const x = X + rnd(90) - 10, y = Y + rnd(30) - 12, z = Z + rnd(60) - 30, what = rnd(12)
      if (what < 3) mends.touch(new Touched().words(echo({ by: 'a', blast: [x, y, z], radius: 1 + rnd(5) })).boxes, 0)
      else if (what < 6) mends.touch(new Touched().record(record(1, [x, y, z, x + 90, y + 2, z + 1, x, x + 1 + rnd(90), y, z, rnd(2) * 23, x + 3, x + 9, y + 1, z, 0])).boxes, 0, true)
      else if (what < 8) mends.touch(new Touched().record(record(15, [x, y, z, x + 30, y + 20, z + 9, x, x + 30, y, y + 20, z, z + 9, 0])).boxes, 0)
      else if (what < 9) mends.touch(new Touched().words(echo({ by: 'a', edit: [1, 1, x, x + 20, y, z, 0], box: [x, y, z, x + 20, y + 1, z + 1], release: [x, y, z] })).boxes, 0)
      else if (what < 10) echo({ by: 'b', edit: [1, 2, x, x + 6, y, z, 9, x, x + 6, y + 1, z, 9], box: [x, y, z, x + 6, y + 2, z + 1], ...(rnd(2) ? { thing: { id: `t${step}` } } : {}) })
      else {
        // One of the places, mended whole: but where someone built, which stays as it is.
        const place = mends.places[rnd(Math.max(1, mends.places.length))]
        if (!place) continue
        const theirs = log.filter((f) => f.readUInt32LE(0) === ECHO).map((f) => JSON.parse(f.subarray(12))).filter((a) => a.by === 'b').map((a) => a.box), boxes = mends.boxesOf(place), rows = []
        for (const b of boxes) {
          const n = c.world_mend_rows(...b), r = Array.from(new Int32Array(c.memory.buffer, c.world_mend_words(), n))
          for (let k = 0; k < n; k += 5) for (let i = r[k]; i < r[k + 1]; i++) if (!theirs.some((t) => contains(t, [i, r[k + 2], r[k + 3], i + 1, r[k + 2] + 1, r[k + 3] + 1]))) rows.push([i, i + 1, r[k + 2], r[k + 3], r[k + 4]])
        }
        if (rows.length) echo({ by: 'the world', edit: [1, rows.length, ...rows.sort((a, b) => a[2] - b[2]).flat()], box: place.box, heal: 'ground' })
        mends.done(place)
        for (const box of boxes) mended.push({ box, upto: log.length })
      }
    }
    if (!mended.length) continue
    const work = shorter(log, mended)
    let r
    do r = work.next(); while (!r.done)
    const d = await fresh()
    for (const f of r.value) if (f) { const k = kept(f.readUInt32LE(0), f.subarray(12)); if (k?.edit) put(d, k.edit) }
    if (differ(cells(c, all), cells(d, all))) wrong++
    if (r.value.some((f, i) => f !== log[i])) cut++
    was += log.reduce((n, f) => n + f.length, 0); now += r.value.reduce((n, f) => n + (f?.length ?? 0), 0)
  }
  check(wrong === 0 && cut > rounds / 2, `${rounds} made-up histories, some of it mended, come to the same cells when they are made shorter (${wrong} did not; ${cut} were cut, ${was} bytes to ${now})`)
  // Someone else takes frames out of the file as well (a car of the valet that went), before it is made shorter and right in the middle of it.
  const dir = mkdtempSync(join(tmpdir(), 'server-mends-')), file = join(dir, 'log'), log = [], c = await fresh()
  const say = (ask) => { log.push(frame(ECHO, log.length, Buffer.from(JSON.stringify(ask)))); const k = kept(ECHO, log.at(-1).subarray(12)); if (k?.edit) put(c, k.edit) }
  let gone = 0, middle = 0, turn = 0, rested = 0
  const renumbered = (f, n) => { const out = Buffer.from(f); out.writeUInt32LE(n, 4); return out }
  const relog = (next, _, first) => { turn++; short.renumbered(first); log.splice(0, log.length, ...next) }
  const other = () => { const left = [...log.entries()].filter(([, f]) => !f.includes(`"car${gone}"`)); relog(left.map(([, f], n) => renumbered(f, n)), null, (n) => left.filter(([i]) => i < n).length) }
  const short = mended({ log, file, own: () => false, relog, turn: () => turn, rested: () => { rested++ }, became: () => {}, say: () => {},
    renumbered: (f, n) => { if (!middle++) setTimeout(() => { gone = 2; other() }, 0); return renumbered(f, n) } })
  const car = (n) => say({ by: 'a', edit: [1, 0], thing: { id: `car${n}` } }), hole = [1, 2, X, X + 9, Y, Z, 0, X, X + 9, Y + 1, Z, 0], box = [X, Y, Z, X + 9, Y + 2, Z + 1], ground = [1, 0]
  for (let y = Y; y < Y + 2; y++) for (let x = X; x < X + 9; x++) ground.push(x, x + 1, y, Z, bare.world_kind(x, y, Z))
  ground[1] = 18
  car(1); say({ by: 'a', edit: hole, box }); car(2); say({ by: 'the world', edit: ground, box, heal: 'ground' })
  short.done([...sectorsOf(box)].map(([, b]) => b))
  say({ by: 'a', edit: hole.slice(0, 7).with(1, 1), box }); car(3)
  gone = 1; other()
  for (const end = Date.now() + 9000; short.busy && Date.now() < end;) await sleep(50)
  const d = await fresh()
  for (const f of log) { const k = kept(ECHO, f.subarray(12)); if (k?.edit) put(d, k.edit) }
  check(!short.busy && rested === 1 && middle > 0 && gone === 2 && log.length === 2 && log.every((f, i) => f.readUInt32LE(4) === i) && readFileSync(file).equals(Buffer.concat(log)) && differ(cells(c, all), cells(d, all)) === 0, `frames taken out by someone else meanwhile are out, and what was done after the mending is in (${log.length} frames)`)
  rmSync(dir, { recursive: true, force: true })
  // A house brought down whole is said in boxes: it stays down over a restart.
  const boxes = Uint32Array.from([15, 13, 0, 0, 0, 4, 4, 4, 0, 4, 0, 4, 0, 4, 0]), k = kept(LOG, told([1, 0, 0, 1], boxes))
  const stock = kept(LOG, told([1, 0, 0, 1], boxes.with(0, 17)))
  check([k, stock].every((is) => JSON.stringify([...(is?.edit ?? [])]) === '[5,1,0,4,0,4,0,4,0]' && is.payload.length === 16 + boxes.length * 4) && stock.payload.readUInt32LE(16) === 17, 'what the core says in boxes is kept over a restart, and what it cut out of a stock as that')
}

// ── The server ───────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), 'server-mends-')), file = join(dir, 'world.log')
let server = await serve('/dev/null', ['--world', file])
// (A connection the server has just let go of is asked again: nothing was heard on it.)
const ask = async (path, body) => { const how = body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }, r = await fetch(server.url + path, how).catch(() => fetch(server.url + path, how)); const t = await r.text(); if (!r.ok) throw new Error(`${path}: ${r.status} ${t}`); return t ? JSON.parse(t) : null }
/** The world as a page that joins now makes it: all it is sent up to "now", done in order in a core of its own. */
async function joined() {
  const c = await fresh(), res = await fetch(`${server.url}/world/stream?from=0`)
  let had = Buffer.alloc(0), next = 0, size_ = 0
  for await (const chunk of res.body) {
    had = Buffer.concat([had, chunk])
    while (had.length >= 12 && had.length >= 12 + had.readUInt32LE(8)) {
      const kind = had.readUInt32LE(0), seq = had.readUInt32LE(4), size = 12 + had.readUInt32LE(8), k = kind === ECHO || kind === LOG ? kept(kind, had.subarray(12, size)) : null
      if (kind === NOW) return { c, frames: next, bytes: size_ }
      if (kind === ECHO || kind === LOG) { if (seq !== next) throw new Error(`frame ${seq} came where ${next} was awaited`); next++; size_ += size }
      if (k?.edit) put(c, k.edit)
      had = had.subarray(size)
    }
  }
}
const people = new Map()
const here = () => Promise.all([...people].map(([by, at]) => ask('/world/here', { by, name: by, at: [at[0], at[1] + 16.5, at[2]], yaw: 0 })))
const keeping = setInterval(() => here().catch(() => {}), 1000)
const until = async (what, ready, ms = 20_000) => { const end = Date.now() + ms; for (;;) { const v = await ready(); if (v) return v; if (Date.now() > end) { check(false, `${what} within ${ms / 1000} s`); return null } await sleep(150) } }
/** Until nothing has been said for a while: what was hit has come down. */
const still = async () => { let was = -1, same = 0; await until('all comes to rest', async () => { const n = statSync(file).size; same = n === was ? same + 1 : 0; was = n; return same > 9 }, 60_000) }
try {
  const bare = await fresh(), high = (x, z) => bare.ground_at(x, z)
  const place = (x, z, r = 40, up = 60) => [x - r, high(x, z) - r, z - r, x + r, high(x, z) + up, z + r]
  // A wall shot open and a corner brought down, a crater beside something somebody built, a hole up against it, one with someone in it and one with a car in it.
  const WALL = place(620, 3990), CORNER = [560, high(560, 4000) - 40, 3940, 680, high(560, 4000) + 160, 4070].map((v, i) => v + (i % 3 === 0 ? -140 : 0)), CRATER = place(700, 4090), KIOSK = [740, high(740, 4090) + 1, 4085, 750, high(740, 4090) + 13, 4095], SHED = [900, high(900, 4090) + 1, 4085, 910, high(900, 4090) + 13, 4095], THEIRS = [910, ...place(930, 4092, 24).slice(1)], BOB = place(4700, 4060), CAR = place(-3300, 4060)
  const mid = (b, y = 0) => [(b[0] + b[3]) / 2, high((b[0] + b[3]) / 2, (b[2] + b[5]) / 2) + y, (b[2] + b[5]) / 2]
  people.set('ada', [700, high(700, 4160), 4160]); people.set('bob', mid(BOB, -6))
  await here()
  for (const [id, b] of [['kiosk', KIOSK], ['shed', SHED]]) {
    const rows = []
    for (let y = b[1]; y < b[4]; y++) for (let z = b[2]; z < b[5]; z++) rows.push(b[0], b[3], y, z, 7)
    await ask('/world/ask', { by: 'ada', edit: [1, rows.length / 5, ...rows], release: [b[0], b[1], b[2]], thing: { id, name: id, at: [b[0] + 5, b[1], b[2] + 5], size: [10, 12, 10], facing: 'north' }, wait: true })
  }
  const wall = high(620, 4040) + 20
  let front = 4040
  while (!bare.world_kind(620, wall, front)) front--
  for (let k = 0; k < 6; k++) await ask('/world/ask', { by: 'ada', shots: [[ROUND, 1, 610 + k * 4, wall, 4040, 0, 0, -1, 60, 0], [WAVE, 620, wall, front + 2, 12, 4, 8]] })
  await ask('/world/ask', { by: 'ada', blast: [620, wall, front], radius: 6 })
  await ask('/world/ask', { by: 'ada', blast: mid(CRATER), radius: 8 })
  await ask('/world/ask', { by: 'ada', blast: [913, high(913, 4092), 4092], radius: 5 })
  for (const b of [BOB, CAR]) await ask('/world/ask', { by: 'ada', blast: mid(b), radius: 7 })
  for (const [x, up] of [[460, 6], [500, 6], [480, 30], [470, 70]]) { await ask('/world/ask', { by: 'ada', blast: [x, high(x, 4000) + up, 3996], radius: 11 }); await sleep(120) }
  await still()
  const motor = { front: 0, grip: 1, power: 20, top: 10, steer: 1, hover: 0, lift: 0, upright: 1, turns: 1, jump: 0, tough: 20, feet: [] }, pit = mid(CAR), car = []
  for (let y = 0; y < 8; y++) for (let z = 0; z < 10; z++) car.push(pit[0] - 10, pit[0] + 10, pit[1] + y, pit[2] - 5 + z, 12)
  await ask('/world/ask', { by: 'ada', edit: [1, car.length / 5, ...car], release: pit, thing: { id: 'cart', name: 'Cart', at: pit, size: [20, 8, 10], facing: 'north', controls: { scheme: 'drive', motor } }, wait: true })
  await still()
  const hurt = (await joined()).c, gone = (b, c = hurt) => differ(cells(bare, b), cells(c, b)), names = { WALL, CORNER, CRATER, THEIRS, BOB, CAR }
  const made = Object.fromEntries(Object.entries(names).map(([n, b]) => [n, gone(b)]))
  check(Object.values(made).every((n) => n > 150) && made.CORNER > 5000, `cells that are not as they were made: ${JSON.stringify(made)}`)
  const before = statSync(file).size, stood = cells(hurt, KIOSK)

  // Its time has come, and someone is 100 m off.
  people.set('ada', [1700, high(1700, 4090), 4090])
  await here()
  await ask('/world/mends', { ahead: 13 * 60_000 })
  await sleep(3500)
  const none = await ask('/world/mends')
  const then = (await joined()).c
  check(none.places >= 5 && ['WALL', 'CORNER', 'CRATER', 'THEIRS', 'BOB'].every((n) => gone(names[n], then) > made[n] * 0.9), `with somebody 100 m away nothing happens (${none.places} places wait)`)

  // They go: 500 m.
  people.set('ada', [1700, high(1700, 9500), 9500])
  await here()
  await ask('/world/mends', { ahead: 2 * 60_000 })
  // (What was still coming down when it was first tried is tried again a while later: the clock goes on.)
  const three = () => until('the wall, the crater and the corner are mended', async () => { const m = await ask('/world/mends', { ahead: 90_000 }); await sleep(1500); return m.places <= 3 }, 60_000)
  await three()
  const after = await joined(), left = Object.fromEntries(Object.entries(names).map(([n, b]) => [n, gone(b, after.c)]))
  const others = differ(cells(bare, [...CRATER.slice(0, 3), 740, ...CRATER.slice(4)]), cells(after.c, [...CRATER.slice(0, 3), 740, ...CRATER.slice(4)]))
  check(left.WALL === 0 && left.CORNER === 0 && others === 0, `with nobody near every cell of the wall, the corner and the crater is what it was, one by one (left: ${JSON.stringify(left)})`)
  check(differ(stood, cells(after.c, KIOSK)) === 0 && stood.every((k) => k), 'what somebody built beside the crater is untouched')
  check(left.THEIRS > 100, 'a hole that reaches what somebody built stays')
  check(left.BOB > 100, 'someone standing in a hole keeps it open')
  check(left.CAR > 100, 'and so does a car parked in one')
  const real = []
  for (const b of [WALL, CORNER, CRATER, BOB]) for (let k = 0; k < 40; k++) { const [x, y, z] = [0, 1, 2].map((a) => b[a] + ((k * [37, 53, 71][a]) % (b[a + 3] - b[a]))); real.push([x, y, z]) }
  const agrees = async (c) => (await Promise.all(real.map(async ([x, y, z]) => (await ask(`/world/at?x=${x}&y=${y}&z=${z}`)).kind === c.world_kind(x, y, z)))).filter((v) => !v).length
  check(await agrees(after.c) === 0, `the server says the same of ${real.length} cells as a page that joins`)

  // The file.
  const short = await until('the file is made shorter', async () => { const m = await ask('/world/mends', { ahead: 60_000 }); return m.file.runs && m.file.bytes < before * 0.6 ? m : null })
  const size = statSync(file).size, page = await joined(), whole = [400, high(700, 4090) - 60, 3930, 840, high(700, 4090) + 160, 4140]
  check(size < before && size === page.bytes, `the file is smaller: ${before} bytes with the holes, ${size} now they are mended`)
  // (Bob's hole is as open as it was: a piece that was still rocking in it may since have been put down there.)
  const open = (c) => { const made = cells(bare, BOB), is = cells(c, BOB); return made.reduce((n, k, i) => n + (k !== 0 && is[i] === 0), 0) }, bobs = open(after.c)
  const same = async (c) => { const off = [differ(cells(c, whole), cells(after.c, whole)), open(c) - bobs, await agrees(c)]; return { ok: off[0] === 0 && Math.abs(off[1]) < bobs / 10 && off[2] === 0, off: `(${off.join(', ')} are not)` } }
  let is = await same(page.c)
  check(is.ok, `and a page that joins after that has the same cells ${is.off}`)
  console.log(`       ${JSON.stringify(short)}`)

  // Stopped with holes in it, and started again.
  server.stop(); await sleep(1500)
  server = await serve('/dev/null', ['--world', file])
  const again = await joined()
  is = await same(again.c)
  check(is.ok, `started again it is the same world ${is.off}`)
  people.set('bob', people.get('ada'))
  await here()
  await ask('/world/ask', { by: 'ada', gone: 'cart' })
  await sleep(1500)
  await ask('/world/mends', { ahead: 13 * 60_000 })
  await until('the holes nobody is in any more are mended', async () => { const m = await ask('/world/mends', { ahead: 90_000 }); await sleep(1500); return m.places <= 1 }, 40_000)
  const last = await joined()
  check(gone(BOB, last.c) === 0 && gone(CAR, last.c) === 0 && gone(THEIRS, last.c) === left.THEIRS, 'and what waited when it was stopped is mended after, once they and the car have gone')

  // Turned off.
  server.stop(); await sleep(300)
  server = await serve('/dev/null', ['--world', file, '--mends', '0'])
  check((await ask('/world/mends')).minutes === 0, '--mends 0 turns it off')
} catch (e) { check(false, e.stack ?? String(e)) } finally { clearInterval(keeping); server.stop(); rmSync(dir, { recursive: true, force: true }) }
console.log(failures.length ? `${failures.length} failed` : 'the shared city mends itself')
process.exit(failures.length ? 1 : 0)
