// The shared city mends itself (#2447): on the real server, with a world of its own and its mending clock moved on
// (never waited for), asked by plain requests: no page. First that a file made shorter by what was mended comes to the
// same world, over many made-up histories done in the real core. The core must be built (npm run core).
//
//   node test/server-mends.mjs
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ballBox, meets, sectorsOf, shapeOf } from '../cell-boxes.ts'
import { Mends, NEAR, Touched, mending } from '../mends.ts'
import { puttingBack } from '../put-back.ts'
import { ECHO, LOG, NOW, frame, kept, words as told } from '../serve/protocol.ts'
import { folded } from '../serve/fold.ts'
import { mended, shorter } from '../serve/mended.ts'
import { ROUND, WAVE } from '../rules/shots.ts'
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
  const back = puttingBack({ core: () => c, post: (m) => asks.push(m.echo), edit: (w) => put(c, w), told: () => {}, lives: () => [] })
  const boxes = [...new Touched().words(hole).boxes.values()].sort((a, b) => b[1] - a[1])
  const { why } = await back.putBack(boxes), late = await fresh()
  for (const w of [hole, ...asks.map((a) => a.edit)]) put(late, w)
  check(why === '' && boxes.length > 3 && differ(cells(bare, all), cells(c, all)) === 0 && differ(cells(bare, all), cells(late, all)) === 0, `a hole through ${boxes.length} sectors is put back, for who saw it and for who hears of it later`)
  check((await back.putBack(boxes, { built: [[720, Y - 5, 4090, 730, Y, 4100]] })).why === '', 'a place that is as it was needs nothing')
  put(c, hole)
  // One crate against it: the two sectors it touches stay, and no other does.
  const crate = [720, Y - 5, 4090, 730, Y, 4100], { why: went, left, stays } = await back.putBack(boxes, { built: [crate] }), near = (b) => meets(crate.map((v, a) => (a < 3 ? v - 1 : v + 1)), b)
  check(went === '' && stays === 'it reaches what someone built' && left.length === 2 && left.every(near) && boxes.every((b) => (differ(cells(bare, b), cells(c, b)) > 0) === left.includes(b)), `of a hole that reaches what someone built only the sectors that touch it stay (${left.length} of ${boxes.length}; ${went || stays})`)
}

// ── What stays, and what need not ────────────────────────────────────────
{
  const bare = await fresh(), Y = bare.ground_at(700, 4060)
  /** A world with these boxes emptied, put back round what people built and cars there: which of its cells are not as they were made, by box. */
  const tried = async (holes, { built = [], lives = [] }) => {
    const c = await fresh(), rows = holes.flatMap(([x0, y0, z0, x1, y1, z1]) => Array.from({ length: (y1 - y0) * (z1 - z0) }, (_, k) => [x0, x1, y0 + Math.floor(k / (z1 - z0)), z0 + k % (z1 - z0), 0])), w = [1, rows.length, ...rows.sort((a, b) => a[2] - b[2]).flat()]
    put(c, w)
    if (holes.some((b) => cells(c, b).some((k) => k))) throw new Error('a hole is not empty')
    // (A car is a body of the core's as well, and counts as one.)
    const core = { ...c, world_bodies_in: (...b) => lives.filter(({ at: [x, y, z], wide }) => meets([x - wide, y, z - wide, x + wide, y + 8, z + wide], b)).length }
    const back = puttingBack({ core: () => core, post: () => {}, edit: (e) => put(c, e), told: () => {}, lives: () => lives }), boxes = [...new Touched().words(w).boxes.values()].sort((a, b) => a[1] - b[1])
    const is = await back.putBack(boxes, { built }), off = (b) => differ(cells(bare, b), cells(c, b))
    return { ...is, c, off, again: () => back.putBack(boxes) }
  }
  const car = (at) => ({ at, reach: 25, wide: 10, tall: 14, top: at[1] + 22 }), CRATER = [690, Y - 6, 4060, 706, Y + 1, 4076]
  {
    // Somebody's crate stands where the foot of a tree was: the tree is not put back without it, up in the air. The crater in the same street is.
    const TREE = [616, 158, 4007, 652, 214, 4030], CRATE = [636, 158, 4014, 639, 164, 4018], crown = TREE.with(1, 186)
    const t = await tried([TREE, CRATER], { built: [CRATE] }), made = cells(bare, crown).filter((k) => k).length, is = cells(t.c, crown).filter((k) => k).length
    check(made > 1000 && is === 0 && t.why === '' && t.off(CRATER) === 0, `the crown of a tree is not put back over a foot that is left (${is} of its ${made} cells hang there), and a crater near by is (${t.off(CRATER)} cells are not; ${t.why || t.stays})`)
    check((await t.again()).why === '' && t.off(TREE) === 0, 'and once the crate has gone the tree stands again')
  }
  {
    // A car parked at the kerb under a tree, 3 m from a crater.
    const under = [640, 166, 4018], t = await tried([CRATER], { lives: [car(under)] }), roof = Array.from({ length: 60 }, (_, k) => bare.world_kind(under[0], under[1] + 10 + k, under[2])).filter((k) => (k & 15) === 13).length
    check(roof > 0 && t.why === '' && !t.left.length && t.off(CRATER) === 0, `a car parked under a tree leaves the street to be mended (${t.why || t.stays || 'nothing'} in the way; ${roof} cells of leaves over it)`)
  }
  {
    // One stands between two holes that are put back in one step, 5 m from either.
    const PAIR = [650, 780].map((x) => [x, Y - 6, 4060, x + 6, Y + 1, 4076]), t = await tried(PAIR, { lives: [car([718, Y + 1, 4068])] })
    check(t.why === '' && !t.left.length && PAIR.every((b) => t.off(b) === 0), `nor does one that stands between two holes keep either (${t.why || t.stays || 'nothing'} in the way)`)
  }
  {
    // One drove into a house through its front, and one stands in a crater.
    const FRONT = [530, 158, 3996, 590, 186, 4002], inside = car([560, 165, 3960]), HOLE = [820, bare.ground_at(840, 4040) - 8, 4020, 860, bare.ground_at(840, 4040) + 1, 4060]
    const t = await tried([FRONT, CRATER], { lives: [inside] }), front = t.off(FRONT)
    check(t.why === '' && front > 1000 && t.off(CRATER) === 0 && t.stays === 'a car would be shut in', `a car that went into a house by its broken front is not shut in there, and the street is mended (${front} cells of the front are open; ${t.stays})`)
    const out = await tried([FRONT, CRATER], { lives: [car([560, 165, 4060])] })
    check(out.why === '' && out.off(FRONT) === 0, `and the front is put back when the car is out in the street (${out.stays && out.left.length ? out.stays : 'nothing stays'})`)
    const pit = await tried([HOLE, CRATER], { lives: [car([840, bare.ground_at(840, 4040), 4040])] })
    check(pit.why === '' && pit.off(HOLE) > 1000 && pit.off(CRATER) === 0, `a car that stands in a crater keeps that one open and no other (${pit.stays})`)
  }
}

// ── While it is put back ─────────────────────────────────────────────────
{
  const bare = await fresh(), Y = bare.ground_at(700, 4096)
  const rowsOf = ([x0, y0, z0, x1, y1, z1], kind) => { const w = [1, 0]; for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) w.push(x0, x1, y, z, kind); w[1] = (w.length - 2) / 5; return w }
  /** A world of its own with the clock and the putting back of the real one: what is done in it, and what it says. */
  const world = async (given = {}) => {
    const c = await fresh(), said = [], built = [], folk = [], on = { echo: () => {} }
    const post = (m) => {
      if (m.echo) { said.push({ t: performance.now(), rows: m.echo.edit[1], bytes: JSON.stringify(m.echo).length }); on.echo(said.length) }
      if (m.mends?.ask) setTimeout(() => mends.said({ n: m.mends.n, built: built.flat() }), 0)
      if (m.mends?.mended) on.mended = (on.mended ?? []).concat(m.mends.mended)
    }
    const back = puttingBack({ core: () => c, post, edit: (w) => put(c, w), told: () => {}, lives: () => [], feet: () => folk.map((p) => p.at), ...given })
    const mends = mending({ minutes: 0.0001, since: Date.now(), post, people: () => folk, ...back, busy: () => false, fail: (e) => check(false, e.stack) })
    mends.said({ on: 0 })
    const is = {
      c, said, built, folk, on, mends, back,
      /** A hole, as the core says one; and what someone lays or digs. */
      hole: (b) => { const w = rowsOf(b, 0); put(c, w); mends.record(Int32Array.from([1, 6 + w.length - 2, ...b, ...w.slice(2)]), 'loose') },
      lays: (w) => { put(c, w); mends.heard(w); built.push(shapeOf(w)) },
      stands: (ahead) => mends.said({ on: ahead }), same: (b) => differ(cells(bare, b), cells(c, b)) === 0,
      /** Its time has come: until it is mended, or was tried. */
      async tries(ready) { is.stands(90_000); for (const end = Date.now() + 15_000; Date.now() < end; await sleep(20)) if (ready(is.stands())) return true; return false },
    }
    return is
  }
  {
    // Four pillars laid at once with a crater between them, in one sector; and a hole somebody dug, with a blast's beside it.
    const w = await world(), at = [[704, 4096], [736, 4096], [704, 4128], [736, 4128]], pillars = at.flatMap(([x, z]) => rowsOf([x, Y, z, x + 4, Y + 20, z + 4], 7).slice(2)), pit = [716, Y - 6, 4108, 728, Y, 4120], dug = [900, Y - 6, 4096, 910, Y, 4106], blown = [925, Y - 6, 4096, 935, Y, 4106]
    w.lays([1, pillars.length / 5, ...pillars]); w.hole(pit); w.lays(rowsOf(dug, 0)); w.hole(blown)
    await w.tries((s) => !s.places)
    check(w.same(pit) && at.every(([x, z]) => w.c.world_kind(x + 1, Y + 10, z + 1) === 7), 'a crater between four pillars somebody built at once is mended, and they stand')
    check(w.same(blown) && cells(w.c, dug).every((k) => k === 0), 'a hole that somebody dug stays, and the one a blast made beside it is mended')
    // What was shot out of ground somebody laid: it is no more mended than it was.
    const lid = [1100, Y - 8, 4090, 1130, Y, 4120], shot = [1110, Y - 8, 4100, 1120, Y, 4110], far = [1300, Y - 8, 4100, 1310, Y, 4110]
    w.lays(rowsOf(lid, 7)); w.hole(shot); w.hole(far); w.on.mended = []
    await w.tries((s) => s.places === 1 && s.first[0].why)
    check(w.stands().first[0]?.why === 'it lies in what someone built' && w.same(far) && w.on.mended.length > 0 && !w.on.mended.some((b) => meets(b, shot)), `a hole in what somebody built is not counted as mended (${w.stands().first[0]?.why})`)
  }
  {
    // A wall is laid across a hole while it is being put back, and someone walks into another.
    const w = await world(), big = [640, Y - 60, 4032, 768, Y, 4160], wall = [690, Y - 50, 4060, 700, Y + 10, 4110]
    w.hole(big)
    w.on.echo = (n) => { if (n === 3) setTimeout(() => w.lays(rowsOf(wall, 7)), 0) }
    await w.tries((s) => s.first[0]?.why)
    const why = w.stands().first[0]?.why, after = w.said.length, stood = cells(w.c, wall).every((k) => k === 7)
    check(stood && why === 'it was changed' && after < 8, `what somebody lays in a hole while it is mended stays, and the mending stops (${after} edits; ${why})`)
    const v = await world(), low = [700, Y - 30, 4090]
    v.hole(big)
    v.on.echo = (n) => { if (n === 2) v.folk.push({ at: low, rule: true }) }
    await v.tries((s) => s.first[0]?.why)
    const said = v.stands().first[0]?.why, open = cells(v.c, [697, Y - 31, 4087, 703, Y - 12, 4093]).filter((k) => k).length, was = v.said.length
    check(open === 0 && said, `nobody is walled in who comes while it is mended (${open} cells of theirs were filled; ${said})`)
    v.folk.pop(); v.on.echo = () => {}
    check(await v.tries((s) => !s.places) && v.same(big) && v.said.length > was, 'and once they are gone it is taken up again where it was left')
    // Whoever asks for it without a look at who is there is told so as well.
    const u = await world({ feet: () => [low] })
    put(u.c, rowsOf(big, 0))
    const left = await u.back.putBack([...sectorsOf(big)].map(([, b]) => b))
    check(left.why === 'someone stands in it' && !u.said.length, `it is asked too where cells go back (${left.why})`)
  }
  {
    // Leaves are alight 1 m beside a hole.
    const w = await world(), leaves = [742, Y, 4090, 748, Y + 6, 4096], hole = [716, Y - 6, 4090, 732, Y, 4100]
    put(w.c, rowsOf(leaves, 13)); w.hole(hole); w.c.bodies_ignite(745, Y + 3, 4093, 4)
    const lit = w.c.bodies_burning()
    await w.tries((s) => s.first[0]?.why)
    const why = w.stands().first[0]?.why
    check(lit > 0 && why === 'it burns there' && !w.said.length, `nothing is put back beside a fire (${lit} cells burn; ${why})`)
    for (let k = 0; k < 6000 && w.c.bodies_burning(); k++) w.c.bodies_advance(0.1)
    check(await w.tries((s) => !s.places) && w.same(hole), 'and it is once the fire is out')
  }
  {
    // Places back to back, on three tiles of the ground that are not there yet.
    const had = new Set(), holds = [], TILE = 2500, tileOf = (b) => Math.floor(b[0] / TILE)
    const w = await world({ tiles: (b) => (had.has(tileOf(b)) ? [] : [[b[0], b[2]]]), hold: async ([x]) => { holds.push(performance.now()); had.add(Math.floor(x / TILE)); return null } })
    for (const x of [640, 2700, 5200]) { const y = bare.ground_at(x + 60, 4100); for (const k of [0, 2]) w.hole([x + k, y - 50, 4032 + k, x + 128 - k, y - k, 4160 - k]) }
    const began = performance.now()
    await w.tries((s) => !s.places)
    // (What one edit may take before the next is waited for: a quarter second's worth.)
    const s = w.stands(), first = w.said[0]?.t ?? began, took = (w.said.at(-1).t - first) / 1000, bytes = w.said.slice(0, -1).reduce((n, e) => n + e.bytes, 0), most = Math.max(...w.said.map((e, i) => w.said.slice(i).filter((o) => o.t < e.t + 1000).reduce((n, o) => n + o.bytes, 0)))
    check(!s.places && bytes > 150_000 && bytes / took <= 152_000 && most < 200_000, `a page is told of it slowly enough for a slow line: ${(bytes / 1000).toFixed(0)} KB in ${took.toFixed(1)} s, ${(most / 1000).toFixed(0)} KB in the worst second`)
    const apart = Math.min(...holds.slice(1).map((t, i) => t - holds[i])), alone = Math.min(...holds.flatMap((t) => w.said.map((e) => Math.abs(e.t - t))))
    check(holds.length === 3 && apart >= 995 && alone >= 95, `tiles of the ground are asked for one a second and by themselves (${apart.toFixed(0)} ms apart, ${alone.toFixed(0)} ms from any cells)`)
    console.log(`       ${w.said.length} edits of ${Math.min(...w.said.map((e) => e.rows))} to ${Math.max(...w.said.map((e) => e.rows))} rows, the longest step ${s.longestMs.toFixed(1)} ms`)
  }
}

// ── A shorter file is the same world ─────────────────────────────────────
{
  let seed = 7
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
  const X = 700, Z = 4060, bare = await fresh(), Y = bare.ground_at(X, Z), all = [X - 70, Y - 40, Z - 70, X + 150, Y + 60, Z + 70]
  let wrong = 0, cut = 0, was = 0, now = 0, astray = 0, both = 0
  const rounds = 40, by = mkdtempSync(join(tmpdir(), 'server-mends-')), kept_ = join(by, 'log')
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
      else if (what < 9) echo({ by: 'b', edit: [1, 1, x, x + 20, y, z, 0], box: [x, y, z, x + 20, y + 1, z + 1], release: [x, y, z] })
      else if (what < 10) echo({ by: 'b', edit: [1, 2, x, x + 6, y, z, 9, x, x + 6, y + 1, z, 9], box: [x, y, z, x + 6, y + 2, z + 1], ...(rnd(2) ? { thing: { id: `t${step}` } } : {}) })
      else {
        // One of the places, mended whole: but where someone built, which stays as it is.
        const place = mends.places[rnd(Math.max(1, mends.places.length))]
        if (!place) continue
        const theirs = log.filter((f) => f.readUInt32LE(0) === ECHO).map((f) => JSON.parse(f.subarray(12))).filter((a) => a.by === 'b').flatMap((a) => shapeOf(a.edit)), boxes = mends.boxesOf(place), rows = []
        for (const b of boxes) {
          const n = c.world_mend_rows(...b), r = Array.from(new Int32Array(c.memory.buffer, c.world_mend_words(), n))
          for (let k = 0; k < n; k += 5) for (let i = r[k]; i < r[k + 1]; i++) if (!theirs.some((t) => meets(t, [i, r[k + 2], r[k + 3], i + 1, r[k + 2] + 1, r[k + 3] + 1]))) rows.push([i, i + 1, r[k + 2], r[k + 3], r[k + 4]])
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
    // The same by a fold that takes out what waits (serve/fold.ts), on its own thread.
    if (round < 12) {
      writeFileSync(kept_, Buffer.concat(log))
      const made = await folded({ core: bytes, file: kept_, bytes: statSync(kept_).size, count: log.length, own: [], mended }).done, e = await fresh()
      for (const f of made.frames) { const k = kept(f.readUInt32LE(0), f.subarray(12)); if (k?.edit) put(e, k.edit) }
      if (differ(cells(c, all), cells(e, all)) || made.frames.some((f) => f.includes('"heal"'))) astray++
      rmSync(made.into); both++
    }
    if (r.value.some((f, i) => f !== log[i])) cut++
    was += log.reduce((n, f) => n + f.length, 0); now += r.value.reduce((n, f) => n + (f?.length ?? 0), 0)
  }
  check(wrong === 0 && cut > rounds / 2, `${rounds} made-up histories, some of it mended, come to the same cells when they are made shorter (${wrong} did not; ${cut} were cut, ${was} bytes to ${now})`)
  check(both > 8 && astray === 0, `and so do ${both} of them when they are folded with what was mended taken out in the same go (${astray} did not)`)
  rmSync(by, { recursive: true, force: true })
  // What fell off a wall goes with its body. A sign that a new room took down never had one (#2844), and whoever joins hides it still.
  const fell = (body, sign) => frame(LOG, 0, told([0, 0, 0, 0], Uint32Array.from([18, 8, body, sign, X, Y, Z, 0, 0, 257]))), off = shorter([fell(0, 5), fell(7, 6)], [])
  let signs
  do signs = off.next(); while (!signs.done)
  check(signs.value.map((f) => !!f).join() === 'true,false', `a sign with no body stays off its wall in a shorter file, and one whose body is gone is told of no more (${signs.value.map((f) => !!f).join()})`)
  // Someone else takes frames out of the file as well (a car of the valet that went), before it is made shorter and right in the middle of it.
  const dir = mkdtempSync(join(tmpdir(), 'server-mends-')), file = join(dir, 'log'), log = [], c = await fresh()
  const say = (ask) => { log.push(frame(ECHO, log.length, Buffer.from(JSON.stringify(ask)))); const k = kept(ECHO, log.at(-1).subarray(12)); if (k?.edit) put(c, k.edit) }
  let gone = 0, middle = 0, turn = 0, rested = 0, midway = () => setTimeout(() => { gone = 2; other() }, 0)
  const renumbered = (f, n) => { const out = Buffer.from(f); out.writeUInt32LE(n, 4); return out }
  const relog = (next, _, first) => { turn++; short.renumbered(first); log.splice(0, log.length, ...next) }
  const other = () => { const left = [...log.entries()].filter(([, f]) => !f.includes(`"car${gone}"`)); relog(left.map(([, f], n) => renumbered(f, n)), null, (n) => left.filter(([i]) => i < n).length) }
  const short = mended({ log, file, own: () => false, relog, turn: () => turn, rested: () => { rested++ }, became: () => {}, say: () => {},
    renumbered: (f, n) => { if (!middle++) midway(); return renumbered(f, n) } })
  const car = (n) => say({ by: 'a', edit: [1, 0], thing: { id: `car${n}` } }), hit = { by: 'a', blast: [X, Y, Z], radius: 1 }, box = ballBox(X, Y, Z, 1)
  const mend = () => { const ground = [1, 0]; for (const [, b] of sectorsOf(box)) { const n = c.world_mend_rows(...b); ground.push(...new Int32Array(c.memory.buffer, c.world_mend_words(), n)) } ground[1] = (ground.length - 2) / 5; say({ by: 'the world', edit: ground, box, heal: 'ground' }) }
  car(1); say(hit); car(2); mend()
  short.done([...sectorsOf(box)].map(([, b]) => b))
  log.push(frame(LOG, log.length, told([0, 0, 0, 0], Uint32Array.from([1, 11, X, Y, Z, X + 1, Y + 1, Z + 1, X, X + 1, Y, Z, 0])))); put(c, [1, 1, X, X + 1, Y, Z, 0]); car(3)
  gone = 1; other()
  for (const end = Date.now() + 9000; short.busy && Date.now() < end;) await sleep(50)
  const d = await fresh()
  for (const f of log) { const k = kept(f.readUInt32LE(0), f.subarray(12)); if (k?.edit) put(d, k.edit) }
  check(!short.busy && rested > 0 && middle > 0 && gone === 2 && log.length === 2 && log.every((f, i) => f.readUInt32LE(4) === i) && readFileSync(file).equals(Buffer.concat(log)) && differ(cells(c, all), cells(d, all)) === 0, `frames taken out by someone else meanwhile are out, and what was done after the mending is in (${log.length} frames)`)
  // Let go of while it is at work: nothing is done to the file after that, and nothing is left beside it.
  const stood = readFileSync(file), many = log.length + 1
  let closing = null
  middle = 0; midway = () => { closing = short.close() }
  mend(); short.done([...sectorsOf(box)].map(([, b]) => b)); short.on(61_000)
  for (const end = Date.now() + 9000; !closing && Date.now() < end;) await sleep(1)
  await closing
  const beside = existsSync(`${file}.shorter`)
  await sleep(300)
  check(closing && log.length === many && !beside && !existsSync(`${file}.shorter`) && readFileSync(file).equals(stood), 'let go of while it makes the file shorter, it is done with it before it answers')
  rmSync(dir, { recursive: true, force: true })
  // A house brought down whole is said in boxes: it stays down over a restart.
  const boxes = Uint32Array.from([15, 13, 0, 0, 0, 4, 4, 4, 0, 4, 0, 4, 0, 4, 0]), k = kept(LOG, told([1, 0, 0, 1], boxes))
  const stock = kept(LOG, told([1, 0, 0, 1], boxes.with(0, 17)))
  check([k, stock].every((is) => JSON.stringify([...(is?.edit ?? [])]) === '[5,1,0,4,0,4,0,4,0]' && is.payload.length === 16 + boxes.length * 4) && stock.payload.readUInt32LE(16) === 17, 'what the core says in boxes is kept over a restart, and what it cut out of a stock as that')
}

// ── The server ───────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), 'server-mends-')), file = join(dir, 'world.log')
// What a server that was killed at it left beside the file is no use to anyone.
const LEFT = [`${file}.shorter`, `${file}.fold-0`]
for (const f of LEFT) writeFileSync(f, 'half of it')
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
  // What somebody dug, by hand; a bench whose record is taken out and its cells are not, with a crater near it; and a place where a rule had built.
  const DUG = [1010, high(1010, 4090) - 5, 4085, 1022, high(1010, 4090) - 1, 4095], BENCH = [1112, high(1112, 4090) + 1, 4085, 1120, high(1112, 4090) + 7, 4095], NEAR_IT = place(1100, 4090, 14, 8), LOT = [1294, high(1300, 4090) - 14, 4076, 1322, high(1300, 4090) + 14, 4104]
  const mid = (b, y = 0) => [(b[0] + b[3]) / 2, high((b[0] + b[3]) / 2, (b[2] + b[5]) / 2) + y, (b[2] + b[5]) / 2]
  people.set('ada', [700, high(700, 4160), 4160]); people.set('bob', mid(BOB, -6))
  await here()
  check(LEFT.every((f) => !existsSync(f)), 'what was left half done beside the file is swept away')
  const proxied = await new Promise((r, no) => request(`${server.url}/world/mends`, { headers: { host: 'a-box.tail0000.ts.net' } }, (res) => { res.resume(); r(res.statusCode) }).on('error', no).end())
  check(proxied === 403, `nobody asks how mending stands through a proxy (${proxied})`)
  await ask('/world/ask', { by: 'ada', edit: [1, 40, ...Array.from({ length: 40 }, (_, k) => [DUG[0], DUG[3], DUG[1] + Math.floor(k / 10), DUG[2] + k % 10, 0]).flat()], release: [DUG[0], DUG[4] + 2, DUG[2]] })
  await ask('/world/ask', { by: 'ada', rule: { id: 'builder', name: 'Builds a shed', source: `on('start', (world) => world.build('shed', { at: [1308, 4090], parts: [['box', 'wood', 'own', -12, 0, -12, 12, 10, 12]] }))` } })
  for (const [id, b] of [['kiosk', KIOSK], ['shed', SHED], ['bench', BENCH]]) {
    const rows = []
    for (let y = b[1]; y < b[4]; y++) for (let z = b[2]; z < b[5]; z++) rows.push(b[0], b[3], y, z, 7)
    await ask('/world/ask', { by: 'ada', edit: [1, rows.length / 5, ...rows], release: [b[0], b[1], b[2]], thing: { id, name: id, at: [b[0] + 5, b[1], b[2] + 5], size: [10, 12, 10], facing: 'north' }, wait: true })
  }
  await ask('/world/ask', { by: 'ada', gone: 'bench' })
  const lot = async () => { const { c } = await joined(); return differ(cells(bare, LOT), cells(c, LOT)) }
  await until('the rule has built', async () => (await lot()) > 1000)
  await ask('/world/ask', { by: 'ada', unrule: 'builder' })
  await until('what it built is taken down', async () => (await lot()) === 0)
  // Four pillars, laid at once round where the crater comes.
  const PILLARS = [1284, 1328].flatMap((x) => [4066, 4110].map((z) => [x, high(x, z) + 1, z, x + 4, high(x, z) + 13, z + 4])).map((b) => b.with(1, b[1] - 6)), pillars = PILLARS.flatMap(([x0, y0, z0, x1, y1, z1]) => Array.from({ length: (y1 - y0) * (z1 - z0) }, (_, k) => [x0, x1, y0 + Math.floor(k / 4), z0 + k % 4, 7])).sort((a, b) => a[2] - b[2]).flat()
  await ask('/world/ask', { by: 'ada', edit: [1, pillars.length / 5, ...pillars], release: [1308, high(1308, 4090) + 8, 4090] })
  await ask('/world/ask', { by: 'ada', blast: [1308, high(1308, 4090) - 2, 4090], radius: 6 })
  await ask('/world/ask', { by: 'ada', blast: [1100, high(1100, 4090) - 4, 4090], radius: 4 })
  const wall = high(620, 4040) + 20
  let front = 4040
  while (!bare.world_kind(620, wall, front)) front--
  for (let k = 0; k < 6; k++) await ask('/world/ask', { by: 'ada', shots: [[ROUND, 1, 610 + k * 4, wall, 4040, 0, 0, -1, 60, 0], [WAVE, 620, wall, front + 2, 12, 4, 8]] })
  await ask('/world/ask', { by: 'ada', blast: [620, wall, front], radius: 6 })
  await ask('/world/ask', { by: 'ada', blast: mid(CRATER), radius: 8 })
  // Leave enough changed ground outside the shed even when airborne cells
  // land elsewhere. THEIRS starts at the shed edge and excludes the build.
  await ask('/world/ask', { by: 'ada', blast: [913, high(913, 4092), 4092], radius: 6 })
  for (const b of [BOB, CAR]) await ask('/world/ask', { by: 'ada', blast: mid(b), radius: 7 })
  for (const [x, up] of [[460, 6], [500, 6], [480, 30], [470, 70]]) { await ask('/world/ask', { by: 'ada', blast: [x, high(x, 4000) + up, 3996], radius: 11 }); await sleep(120) }
  await still()
  const motor = { front: 0, grip: 1, power: 20, top: 10, steer: 1, hover: 0, lift: 0, upright: 1, turns: 1, jump: 0, tough: 20, feet: [] }, pit = mid(CAR), car = []
  for (let y = 0; y < 8; y++) for (let z = 0; z < 10; z++) car.push(pit[0] - 10, pit[0] + 10, pit[1] + y, pit[2] - 5 + z, 12)
  await ask('/world/ask', { by: 'ada', edit: [1, car.length / 5, ...car], release: pit, thing: { id: 'cart', name: 'Cart', at: pit, size: [20, 8, 10], facing: 'north', controls: { scheme: 'drive', motor } }, wait: true })
  await still()
  const hurt = (await joined()).c, gone = (b, c = hurt) => differ(cells(bare, b), cells(c, b)), names = { WALL, CORNER, CRATER, THEIRS, BOB, CAR, LOT, NEAR_IT }
  const made = Object.fromEntries(Object.entries(names).map(([n, b]) => [n, gone(b)]))
  check(Object.values(made).every((n) => n > 150) && made.CORNER > 5000, `cells that are not as they were made: ${JSON.stringify(made)}`)
  const before = statSync(file).size, stood = cells(hurt, KIOSK), bench = cells(hurt, BENCH), four = PILLARS.map((b) => cells(hurt, b))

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
  const mends = (what, boxes, ms) => until(`${what} are mended`, async () => { const m = await ask('/world/mends', { ahead: 90_000 }); await sleep(1500); return m.places < 20 && !m.first.some((p) => boxes.some((b) => meets(p.box, b))) }, ms)
  await mends('the wall, the crater, the corner and the lot', [WALL, CORNER, CRATER, LOT], 60_000)
  const after = await joined(), left = Object.fromEntries(Object.entries(names).map(([n, b]) => [n, gone(b, after.c)]))
  const others = differ(cells(bare, [...CRATER.slice(0, 3), 740, ...CRATER.slice(4)]), cells(after.c, [...CRATER.slice(0, 3), 740, ...CRATER.slice(4)]))
  check(cells(after.c, DUG).every((k) => !k), 'what somebody dug by hand stays dug')
  check(bench.some((k) => k) && differ(bench, cells(after.c, BENCH)) === 0, 'a thing whose record was taken out keeps its cells when a blast near by is mended')
  check(left.LOT === 0 && PILLARS.every((b, i) => four[i].some((k) => k === 7) && differ(four[i], cells(after.c, b)) === 0), `where a rule had built and took it down again, a crater between four pillars is mended (${left.LOT} of ${made.LOT} cells are not)`)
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
  await mends('the holes nobody is in any more', [BOB, CAR], 40_000)
  const last = await joined()
  check(gone(BOB, last.c) === 0 && gone(CAR, last.c) === 0 && gone(THEIRS, last.c) === left.THEIRS, 'and what waited when it was stopped is mended after, once they and the car have gone')

  // Turned off.
  server.stop(); await sleep(300)
  server = await serve('/dev/null', ['--world', file, '--mends', '0'])
  check((await ask('/world/mends')).minutes === 0, '--mends 0 turns it off')
} catch (e) { check(false, e.stack ?? String(e)) } finally { clearInterval(keeping); server.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
console.log(failures.length ? `${failures.length} failed` : 'the shared city mends itself')
process.exit(failures.length ? 1 : 0)
