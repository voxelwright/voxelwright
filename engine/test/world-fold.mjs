// A world much was done to is still quick to join (#2447). All that is done to a shared world's cells is kept, and told
// to whoever joins: after one evening's grass fire that was 122 MB, and nobody could. The world's file is folded
// (serve/fold.mjs, core/src/fold.rs): of each cell the last word, and what stands in an order kept in it.
//
//  - Histories at random (fires a cell at a time, rubble laid and moved, blasts, things, a car that goes whole) come to
//    the same cells in the real core, folded or not, folded twice too; the bodies that are about at the end are told as
//    they were, and what else is no row of cells stays where it was.
//  - A folded file that is not all there never takes the place of the world's.
//  - A server with a hillside burnt gives it to a page (the page's own link.ts) in a small part of the bytes, packed or
//    not; what is done while the file is folded and after it is not lost; started again it is the same world; and a page
//    that is there when what was done becomes more frames than it was goes on hearing.
//
//   node test/world-fold.mjs            the core must be built (npm run core)
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { link, unpacked } from '../page/link.ts'
import { FOLD_LEAST, fold, foldNext } from '../serve/fold.mjs'
import { folded, pack } from '../serve/fold-thread.mjs'
import { ECHO, LOG, LOG_MOST, frame, kept, words } from '../serve/protocol.mjs'
import { onDisk } from '../serve/world-file.mjs'
import { here } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const bytes = readFileSync(new URL('../page/core.wasm', import.meta.url)), core = async () => (await WebAssembly.instantiate(bytes, {})).instance.exports
const EDIT = 1, BORN = 2, GONE = 3, DUST = 4, BROKE = 6, SKIN_CLIP = 16, FELLED = 18, EDIT_BOXES = 15, DISPLAY_CUT = 17, EARTH = 1 | 4 << 8, BRICK = 8, GLASS = 11
const round = (rows) => rows.reduce((b, [x0, x1, y, z]) => [Math.min(b[0], x0), Math.min(b[1], y), Math.min(b[2], z), Math.max(b[3], x1), Math.max(b[4], y + 1), Math.max(b[5], z + 1)], [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity])
const record = (rows) => [EDIT, 6 + rows.length * 5, ...round(rows), ...rows.flat()]
const log = (...records) => frame(LOG, 0, words([1, 2, 3, 0], Uint32Array.from(records.flat())))
const echo = (ask) => frame(ECHO, 0, Buffer.from(JSON.stringify(ask)))
let seed = 7
const any = (n) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n

// ── The histories ──
/** What a history leaves of a box's cells, done in order by the core as a world started again does it. */
async function cells(frames, [x0, y0, z0, x1, y1, z1]) {
  const c = await core(), out = []
  for (const f of frames) {
    const edit = kept(f.readUInt32LE(0), f.subarray(12))?.edit
    if (!edit) continue
    const at = c.edits_room(edit.length)
    new Int32Array(c.memory.buffer, at, edit.length).set(edit)
    c.world_edit(-1)
  }
  for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) out.push(c.world_kind(x, y, z))
  return out
}
// The street where the town starts: its top cells are about y 154.
const BOX = [640, 146, 4040, 730, 172, 4100]
const spot = (w = 1) => { const x = BOX[0] + any(BOX[3] - BOX[0] - w), y = BOX[1] + any(BOX[4] - BOX[1]), z = BOX[2] + any(BOX[5] - BOX[2]); return [x, x + w, y, z] }
function history(n) {
  const out = [], gone = new Set(), bodies = () => [[], [[BORN, 2, any(12), i]], [[GONE, 1, any(12)]], [[BROKE, 1, any(12)], [BORN, 2, any(12), i]], [[FELLED, 1, i]]][any(5)]
  let i = 0
  for (; i < n; i++) {
    const what = any(20)
    if (what < 10) out.push(log(record(Array.from({ length: 1 + any(30) }, () => [...spot(), EARTH])), [DUST, 1, i], ...bodies()))
    else if (what < 15) out.push(log(record(Array.from({ length: 1 + any(8) }, () => [...spot(1 + any(9)), [0, BRICK | 16, GLASS][any(3)]])), record([[...spot(5), 0]])))
    else if (what < 17) { const [x, , y, z] = spot(); out.push(echo({ by: 'ada', blast: [x, y, z], radius: 2 + any(7), spark: false })) }
    else if (what === 17) { const rows = [[...spot(6), GLASS]]; out.push(echo({ by: 'ada', edit: [1, 1, ...rows[0]], box: round(rows), thing: { id: `t${i}`, name: 'a pane' } })) }
    else if (what === 18) { gone.add(out.length); out.push(log(record([[...spot(7), BRICK]]), [BORN, 2, 50 + any(4), i])); if (any(2)) out.push(log([GONE, 1, 50 + any(4)])) }
    else out.push(echo({ by: 'ada', thing: { id: `t${i}`, facts: { n: i } } }))
  }
  return { log: out, gone }
}
{
  const c = await core(), tail = (f) => String(f.subarray(12))
  const said = (l) => l.filter((f) => f.readUInt32LE(0) === LOG).flatMap((f) => { const w = Array.from(new Uint32Array(f.buffer.slice(f.byteOffset + 28, f.byteOffset + f.length))), out = []; for (let i = 0; i < w.length; i += 2 + w[i + 1]) out.push(w.slice(i, i + 2 + w[i + 1])); return out })
  const felled = (l) => said(l).filter(([tag]) => tag === FELLED).join(), told = (l) => { const bodies = new Map(); let seen = 0; for (const [tag, , id, n] of said(l)) { if (tag === BORN) bodies.set(id, n); else if (tag === GONE || tag === BROKE) bodies.delete(id); else if (tag === DUST) seen++ } return { bodies, seen } }
  let wrong = 0, order = 0, bodies = 0, frames = 0, left = 0, again = 0, healed = 0, heals = 0
  for (let k = 0; k < 12; k++) {
    const { log: was, gone } = history(160), made = fold(c, was, (i) => gone.has(i)), folded = made.map((m) => m.frame)
    const a = await cells(was, BOX), b = await cells(folded, BOX)
    wrong += a.filter((v, i) => v !== b[i]).length
    // Folded again, as it is all the time while people play; and with what belongs to a car taken out, as when it goes.
    const twice = await cells(fold(c, folded).map((m) => m.frame), BOX)
    again += a.filter((v, i) => v !== twice[i]).length
    const [without, foldedWithout] = [await cells(was.filter((_, i) => !gone.has(i)), BOX), await cells(made.filter((m) => !gone.has(m.was)).map((m) => m.frame), BOX)]
    again += without.filter((v, i) => v !== foldedWithout[i]).length
    const asks = (l) => l.filter((f) => f.readUInt32LE(0) === ECHO).map(tail).join()
    if (asks(was) !== asks(folded) || made.some((m) => m.was >= 0 && tail(m.frame) !== tail(was[m.was]))) order++
    if (felled(was) !== felled(folded) || told(folded).seen) order++
    // Whoever joins has the same bodies about, each as it was last born, whether a car's frames are there or gone.
    const alive = (l) => JSON.stringify([...told(l).bodies].sort((a, b) => a[0] - b[0]))
    if (alive(was) !== alive(folded)) bodies++
    if (alive(was.filter((_, i) => !gone.has(i))) !== alive(made.filter((m) => !gone.has(m.was)).map((m) => m.frame))) bodies++
    // Where the world mends itself, cells it put back are told as an ask of its own: folded like any other.
    const mends = was.flatMap((f, i) => { const rows = f.readUInt32LE(0) === LOG && !gone.has(i) && i % 3 === 0 && kept(LOG, f.subarray(12))?.edit; return rows && rows[1] ? [f, echo({ by: 'the world', edit: [1, 1, ...rows.subarray(2, 6), GLASS], box: round([[...rows.subarray(2, 6)]]), heal: 'ground' })] : [f] })
    const [as, of, not] = [mends, fold(c, mends, undefined, true).map((m) => m.frame), fold(c, mends).map((m) => m.frame)], told_ = (l) => l.filter((f) => f.includes('"heal"')).length, cell = await cells(as, BOX)
    for (const l of [of, not]) { const is = await cells(l, BOX); healed += cell.filter((v, i) => v !== is[i]).length }
    if (told_(of) || told_(not) !== told_(as)) healed++
    heals += told_(as)
    frames += was.length; left += folded.length
  }
  check(wrong === 0, `12 histories at random leave the same cells folded as done one by one (${wrong} wrong)`)
  check(again === 0, `and folded twice, and with a car's own frames taken out (${again} wrong)`)
  check(order === 0, `asks, things and what else is said beside the rows stay as they were and in order, and dust is not told again (${frames} frames, ${left} left)`)
  check(healed === 0 && heals > 100, `cells that mending put back are folded where it mends, and stay as they were told where not (${heals} asks; ${healed} wrong)`)
  check(bodies === 0, `whoever joins has the same bodies about (${bodies} wrong)`)
  // A car that broke is said to have before its wreck is born of it, and a door of it may be cut again long after: whoever joins needs the car's look for both.
  const [born, broke, clip] = [(id) => [BORN, 2, id, 1], (id) => [BROKE, 1, id], (id, of) => [SKIN_CLIP, 2, id, of]], brief = (l) => fold(c, l.map((r) => log(...r))).flatMap((m) => said([m.frame])).map(([tag, , ...ids]) => `${tag}:${tag === SKIN_CLIP ? ids.join('<') : ids[0]}`).join(' ')
  const wreck = brief([[born(10)], [born(9)], [[GONE, 1, 9]], [broke(10), born(11), clip(11, 10)]]), door_ = brief([[born(10)], [born(11), clip(11, 10)], [broke(10)], [clip(11, 10)]]), none = brief([[born(10)], [broke(10), born(11), clip(11, 10)], [[GONE, 1, 11]]])
  check(wreck === '2:10 6:10 2:11 16:11<10' && door_ === '2:10 2:11 16:11<10 6:10 16:11<10' && none === '', `a wreck comes with the car it was, and neither once it is gone (${wreck}; ${door_}; ${none || 'nothing'})`)
  const cut = fold(c, [log(record([[655, 656, 151, 4055, BRICK]])), log([DISPLAY_CUT, 13, 655, 151, 4055, 656, 152, 4056, 655, 656, 151, 152, 4055, 4056, 0])]).flatMap((m) => said([m.frame])).map(([tag]) => tag).join()
  check(cut === `${EDIT},${DISPLAY_CUT}`, `and what is cut out of a walk-in's stock is not laid over again by what came before (${cut})`)
  const boxes = [EDIT_BOXES, 13, 650, 150, 4050, 660, 152, 4060, 650, 660, 150, 152, 4050, 4060, 0], row = [655, 656, 151, 4055, BRICK]
  const both = fold(c, [log(record([row]), boxes), log(boxes, record([row]))]).map((m) => Array.from(new Uint32Array(m.frame.buffer.slice(m.frame.byteOffset + 28, m.frame.byteOffset + m.frame.length))).filter((v, i, w) => i === 0 || i === 2 + w[1]).join('+'))
  check(both.join() === `${EDIT},${EDIT_BOXES},${EDIT_BOXES},${EDIT}`, `a house said in boxes is not passed by rows of its own cells (${both.join()})`)
}

// ── A frame that comes packed is read as it was, and one that lies is not ──
{
  const f = log(record(Array.from({ length: 400 }, (_, i) => [i, i + 1, 5, 5, EARTH]))), small = Uint8Array.from(pack(f)), read = await unpacked(small)
  const lies = async (size) => { const l = small.slice(); new DataView(l.buffer).setUint32(0, size, true); return unpacked(l).then(() => false, () => true) }
  check(small.length * 5 < f.length && Buffer.from(read).equals(f.subarray(12)), `a frame comes packed (${f.length} bytes in ${small.length}) and is read as it was`)
  check(await lies(100) && await lies(1 << 20) && await lies(2 ** 32 - 1) && await unpacked(new Uint8Array(2)).then(() => false, () => true), 'one that is longer or shorter than it says, or says more than a frame may be, is refused')
}

const dir = mkdtempSync(join(tmpdir(), 'engine-fold-')), file = join(dir, 'world.log'), disk = onDisk().world(file), install = ({ into, size }, tail) => disk.take(into, tail, size)
// ── The file that takes the place of the world's ──
{
  const was = Buffer.concat([log(record([[1, 2, 3, 4, EARTH]])), echo({ by: 'ada', thing: { id: 'a' } })]), into = join(dir, 'made'), tail = echo({ by: 'ada', thing: { id: 'b' } }), throws = (f) => { try { f(); return false } catch { return true } }
  writeFileSync(file, was)
  const whole = () => readFileSync(file).equals(was)
  const never = throws(() => install({ into, size: 40 }, tail)) && whole()
  writeFileSync(into, was.subarray(0, 30))
  check(never && throws(() => install({ into, size: 40 }, tail)) && whole(), 'a folded file that is gone, or not all there, never takes the place of the world\'s')
  writeFileSync(into, was.subarray(0, 40))
  install({ into, size: 40 }, tail)
  check(readFileSync(file).equals(Buffer.concat([was.subarray(0, 40), tail])), 'one that is whole does, with what was done meanwhile behind it')
  writeFileSync(file, was)
  const works = [1, 2].map(() => folded({ core: bytes, file, bytes: was.length, count: 2, own: [] }))
  const [one, two] = await Promise.all(works.map((w) => w.done))
  rmSync(one.into)
  install(two, Buffer.alloc(0))
  check(one.into !== two.into && statSync(file).size === two.size, 'two folds of one file never write to the same one: what the first clears away is its own')
  check(await folded({ core: bytes, file, bytes: was.length, count: 9, own: [] }).done.then(() => false, () => true), 'a file that is not what the world says it has done is not folded')
  const sizes = Array.from({ length: 200 }, (_, i) => (i * LOG_MOST) / 200)
  check(sizes.every((n) => foldNext(n) >= n + FOLD_LEAST && foldNext(n) <= n + (32 << 20)) && foldNext(8 << 20) === 12 << 20, 'a world is folded again when it has grown by half, and by 32 MB however big it is')
  writeFileSync(`${file}.fold-left`, 'x')
  disk.sweep()
  check(readdirSync(dir).join() === 'world.log', `what a stopped server left half made is cleared away (${readdirSync(dir).join()})`)
}

// ── The server ──
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const serve = async () => {
  const child = spawn('node', ['serve.mjs', '--port', '0', '--reports', '/dev/null', '--world', file], { cwd: here, stdio: ['ignore', 'pipe', 'inherit'] })
  let said = ''
  const url = await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => { said += chunk; const m = /engine page on (http:\/\/127\.0\.0\.1:\d+)/.exec(said); if (m) resolve(m[1]) })
    child.on('exit', (code) => reject(new Error(`the server ended (${code})`)))
  })
  const until = async (what, ms = 30_000) => { const began = Date.now(); while (Date.now() - began < ms) { if (await what()) return true; await wait(50) } return false }
  const at = async (x, y, z) => (await (await fetch(`${url}/world/at?x=${x}&y=${y}&z=${z}`)).json()).kind
  return { url, until, at, folds: () => (said.match(/was folded: .*/g) ?? []), stop: () => new Promise((r) => { child.on('exit', r); child.kill() }) }
}
/** A page joins, by the page's own code: how many bytes came before all was here, and what it was told, as rows. */
async function join_(url) {
  let came = 0
  const via = { you: 'ada', pin: null, lost() {}, fetch: async (path, init) => { const r = await fetch(url + path, init); if (!path.includes('/stream')) return r; return { ok: r.ok, status: r.status, body: r.body.pipeThrough(new TransformStream({ transform(chunk, to) { came += chunk.length; to.enqueue(chunk) } })) } } }
  const l = link('/world', via), rows = [], began = performance.now()
  let failed = '', echoes = 0
  l.onerror = (e) => { failed ||= e.message }
  l.onecho = () => { echoes++ }
  l.onmessage = ({ data }) => { const w = Int32Array.from(data.words); for (let i = 0; i < w.length; i += 2 + w[i + 1]) if (w[i] === EDIT) for (let k = i + 8; k < i + 2 + w[i + 1]; k += 5) rows.push(w.slice(k, k + 5)) }
  while (!l.live && !failed && performance.now() - began < 30_000) await wait(5)
  const all = came
  return { bytes: all, rows, get failed() { return failed }, get echoes() { return echoes }, live: l.live }
}
// The ground of 600 by 600 cells of the town, burnt a cell at a time in no order: twenty bytes a cell, as the fire says it.
const SIDE = 600, X = 700, Z = 4100, town = await core(), top = Int32Array.from({ length: SIDE * SIDE }, (_, c) => town.feet_at(X + (c % SIDE), Z + Math.floor(c / SIDE)) - 1), burnt = []
for (let n = 0; n < SIDE * SIDE;) { const rows = []; for (let k = 0; k < 90; k++, n++) { const c = (n * 7919) % (SIDE * SIDE); rows.push([X + (c % SIDE), X + (c % SIDE) + 1, top[c], Z + Math.floor(c / SIDE), EARTH]) } burnt.push(log(record(rows))) }
burnt.forEach((f, i) => f.writeUInt32LE(i, 4))
writeFileSync(file, Buffer.concat(burnt))
const whole = statSync(file).size
let server = null
try {
  server = await serve()
  // While it is folded, and after: what is done to the world is kept.
  const over = (c) => [X + (c % SIDE), top[c] + 1, Z + Math.floor(c / SIDE)], [A, B, C] = [0, 40, 300 * SIDE + 300]
  const lay = async (c, kind) => { const [x, y, z] = over(c), r = await fetch(`${server.url}/world/ask`, { method: 'POST', body: JSON.stringify({ by: 'ada', edit: [1, 1, x, x + 1, y, z, kind], release: [x, y, z] }) }); if (!r.ok) check(false, `a cell is laid: ${await r.text()}`) }
  await lay(A, BRICK)
  const folded = await server.until(() => server.folds().length > 0)
  await lay(B, BRICK)
  await server.until(async () => (await server.at(...over(B))) === BRICK)
  check(folded && statSync(file).size * 5 < whole, `a world of ${(whole / 1e6).toFixed(1)} MB is folded soon after it starts (${server.folds()[0] ?? 'never'})`)
  const page = await join_(server.url), plain = (await (async () => { const stop = new AbortController(), r = await fetch(`${server.url}/world/stream?from=0`, { signal: stop.signal }); let n = 0, most = 0; for await (const chunk of r.body) { n += chunk.length; if (n > statSync(file).size) { most = n; break } } stop.abort(); return most })())
  check(page.live && !page.failed && page.bytes * 20 < whole, `a page that joins is sent ${(page.bytes / 1e6).toFixed(2)} MB of it${page.failed && `: ${page.failed}`}`)
  check(plain > page.bytes, `one that cannot read a packed frame is sent it as it is (${(plain / 1e6).toFixed(2)} MB)`)
  const told = new Set(); let odd = 0
  for (const [x0, x1, y, z, kind] of page.rows) for (let x = x0; x < x1; x++) { const c = (z - Z) * SIDE + x - X; if (kind === EARTH && y === top[c]) told.add(c); else if (c !== A && c !== B) odd++ }
  check(told.size === SIDE * SIDE && odd === 0, `and is told every cell that burnt, and no other (${told.size} of ${SIDE * SIDE}, ${odd} other)`)
  const seen = async () => (await Promise.all([over(A), over(B), over(C).with(1, top[C]), over(C)].map((c) => server.at(...c)))).join()
  const before = await seen()
  await server.stop()
  server = await serve()
  await server.until(async () => (await server.at(...over(B))) === BRICK)
  const after = await seen()
  check(before === `${BRICK},${BRICK},${EARTH},0` && after === before, `started again it is the same world, with what was done while it was folded and since (${before}; then ${after})`)
  // Someone is there while things are built all over the burnt ground, enough to fold it: what was done is then more
  // frames than it was, and what is done next must not seem to them to come after something they missed.
  const there = await join_(server.url), folds = server.folds().length, on = (c) => over(c).with(1, top[c] + 1)
  for (let k = 0; k < 14; k++) { const rows = []; for (let n = 0; n < 6000; n++) { const [x, y, z] = on((20 + k * 40) * SIDE + n); rows.push(x, x + 1, y, z, BRICK) } const r = await fetch(`${server.url}/world/ask`, { method: 'POST', body: JSON.stringify({ by: 'ada', edit: [1, rows.length / 5, ...rows], release: on(20 * SIDE) }) }); if (!r.ok) check(false, `rows are laid: ${await r.text()}`); await wait(100) }
  const more = await server.until(() => server.folds().length > folds), counts = /was folded: (\d+) frames.* now (\d+)/.exec(server.folds().at(-1))
  const heard = there.echoes
  await lay(C, BRICK)
  await server.until(() => there.failed || there.echoes > heard, 5000)
  check(more && Number(counts[2]) > Number(counts[1]) && !there.failed && there.echoes > heard, `a page that is there when ${counts?.[1]} frames are folded to ${counts?.[2]} goes on hearing${there.failed && `: ${there.failed}`}`)
} finally {
  await server?.stop()
  rmSync(dir, { recursive: true, force: true })
}
console.log(failures.length ? `world-fold: ${failures.length} FAILED` : 'world-fold: ok')
process.exit(failures.length ? 1 : 0)
