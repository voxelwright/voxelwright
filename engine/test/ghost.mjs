// A ghost keeps up with its person (#264, the bodies lane): no page, no server, under a second.
// Someone at a page says where they are ten times a second. A ghost put only where they were last said to be is up
// to 45 cm behind a runner, and a shot that would have hit them passes behind. `rules/blows.mjs` carries each ghost
// on between tellings as its person was going; this measures how far the ghost is from where the person really is,
// with a core that only writes down where it is told to put things.
//
//   node test/ghost.mjs
import { blows } from '../rules/blows.mjs'
import { holding } from '../rules/holding.mjs'
import { rules as ruling } from '../rules/run.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
/** Runs someone along a way for some seconds, told of ten times a second (a little unevenly), the ghost looked at sixty times a second. Returns the furthest the ghost was from them, carried on and not. */
function run(where, seconds) {
  let put = null
  const core = { living_ghost: () => 7, living_place: (id, x, y, z) => { put = [x, y - 8.5, z] }, living_vanish: () => {} }
  const folk = new Map(), p = { by: 'runner', name: 'Runner', at: where(0), yaw: 0, seat: false }
  folk.set(p.by, p)
  const blow = blows({ core, folk, tell: () => {}, post: () => {}, told: () => {}, happen: () => {}, hear: () => {}, thing: () => undefined })
  let carried = 0, left = 0, told = where(0), next = 0
  for (let ms = 0; ms < seconds * 1000; ms += 1000 / 60) {
    if (ms >= next) { p.at = where(ms / 1000); told = p.at; blow.seen(p, ms); next = ms + 90 + ((ms * 7) % 20) }
    blow.track(ms)
    const truth = where(ms / 1000), far = (a) => Math.hypot(a[0] - truth[0], a[1] - truth[1], a[2] - truth[2])
    if (ms > 500) { carried = Math.max(carried, far(put)); left = Math.max(left, far(told)) }
  }
  return { carried, left }
}
// A run along the street at 4.5 m/s; round a ring 6 m across at the same pace; standing; and gone from one place to another at once.
const straight = run((t) => [700 + 45 * t, 157, 4083], 6)
check(straight.left > 3.5 && straight.carried < 0.6, `a runner at 4.5 m/s: a ghost left where they were last said to be is up to ${(straight.left * 10).toFixed(0)} cm behind; carried on, ${(straight.carried * 10).toFixed(0)} cm`)
const ring = run((t) => [700 + 30 * Math.cos(1.5 * t), 157, 4083 + 30 * Math.sin(1.5 * t)], 6)
check(ring.carried < ring.left * 0.5 && ring.carried < 2, `running a ring six metres across: ${(ring.left * 10).toFixed(0)} cm behind left, ${(ring.carried * 10).toFixed(0)} cm carried on`)
const stood = run(() => [700, 157, 4083], 3)
check(stood.carried === 0, 'someone standing: the ghost stands where they are')
const leapt = run((t) => (t < 2 ? [700, 157, 4083] : [1700, 157, 4083]), 4)
check(leapt.carried <= 1000.01, `put somewhere else at once (a hundred metres off), the ghost is not thrown past them (${leapt.carried.toFixed(0)} cells at most, the leap itself)`)

// Somebody gets out of a car (#2447). Their ghost is there from the first moment, or getting in and out would be a way not to be
// hit; it goes through that car alone, and only the core knows until when (bodies/contacts.rs `a_ghost_goes_through_the_car_it_got_out_of_and_nothing_else`).
{
  const calls = []
  const core = { living_ghost: () => { calls.push('made'); return 8 }, living_place: () => {}, living_vanish: () => calls.push('gone'), living_through: (ghost, body) => calls.push(`${ghost} through ${body}`) }
  const cars = new Map([['coupe', 42]]), p = { by: 'rider', name: 'Rider', at: [700, 157, 4083], yaw: 0, seat: false, riding: 'coupe' }
  const blow = blows({ core, folk: new Map([[p.by, p]]), tell: () => {}, post: () => {}, told: () => {}, happen: () => {}, hear: () => {}, thing: () => undefined, bodyOf: (id) => cars.get(id) })
  blow.seen(p, 1000)
  p.riding = undefined
  blow.seen(p, 1020)
  check(calls.join() === 'made,8 through 42', `getting out of a car they have a ghost at once, and it goes through that car (${calls})`)
  p.at = [700, 157, 4086]; blow.seen(p, 1120); blow.seen(p, 9000)
  check(calls.length === 2, 'which is asked once: they are not let through it again')
  p.riding = 'coupe'; blow.seen(p, 9100)
  cars.clear(); p.riding = undefined; calls.length = 0
  blow.seen(p, 9200)
  check(calls.join() === 'made', `thrown out of a car that is no more, they have a ghost like anybody's (${calls})`)
}

// #410 item 4: `pieces` in blows.heed resets on non-BORN/DUST tags, pieces get landed:true, and later STRUCK/BORN are unaffected.
{
  const memory = new WebAssembly.Memory({ initial: 2 })
  let nextBody = 10
  let lastWords = 0
  const writeBorn = (bodyId) => {
    const u32 = new Uint32Array(memory.buffer, 0, 16)
    u32[0] = 2; u32[1] = 1; u32[2] = bodyId
    lastWords = 3
    return 3
  }
  const core = {
    memory,
    living_ghost: () => 50,
    living_place: () => {},
    living_vanish: () => {},
    bodies_words: () => 0,
    bodies_throw: () => writeBorn(nextBody++),
    bodies_passing: () => {},
  }
  const folk = new Map([['p1', { by: 'p1', name: 'P1', at: [0, 10, 0], yaw: 0, seat: false }]])
  const landed = [], struck = []
  const blow = blows({
    core, folk,
    tell: () => {}, post: () => {}, told: () => {},
    happen: (ev, e) => { if (ev === 'landed') landed.push(e); if (ev === 'struck') struck.push(e) },
    hear: (_r, ev, e) => { if (ev === 'landed') landed.push(e); if (ev === 'struck') struck.push(e) },
    thing: () => undefined,
  })
  blow.seen(folk.get('p1'), 0)
  // Throw two balls: body 10 (tag 'first') and body 11 (tag 'second').
  blow.throw({ id: 'r1' }, { from: [0, 30, 0], to: [1, 0, 0], speed: 100, tag: 'first' }, 100, () => {})
  blow.throw({ id: 'r1' }, { from: [0, 30, 0], to: [1, 0, 0], speed: 100, tag: 'second' }, 100, () => {})
  // Build one record buffer:
  // 1) BROKE(6) body 10, BORN(2) piece 20, BORN(2) piece 21
  // 2) STRUCK(10) body 20 hits world (0) -> piece must NOT fire landed
  // 3) STRUCK(10) body 11 hits world (0) -> second throw MUST fire landed!
  // 4) BORN(2) unrelated loose body 99 -> must NOT inherit throw tag from body 10!
  // 5) STRUCK(10) body 99 hits p1's ghost (50) -> by.kind must be 'loose', not 'thrown'!
  const buf = new ArrayBuffer(256)
  const u = new Uint32Array(buf), f = new Float32Array(buf)
  let o = 0
  const rec = (tag, words) => { u[o++] = tag; u[o++] = words.length; for (const w of words) u[o++] = w }
  const recStruck = (a, b, x, y, z, spd, push, ka, kb) => {
    u[o++] = 10; u[o++] = 10
    u[o++] = a; u[o++] = b
    f[o++] = x; f[o++] = y; f[o++] = z; f[o++] = spd; f[o++] = push
    u[o++] = ka; u[o++] = kb; u[o++] = 0
  }
  rec(6, [10])
  rec(2, [20])
  rec(2, [21])
  recStruck(20, 0, 5, 10, 0, 40, 20, 12, 6)
  recStruck(11, 0, 8, 10, 0, 50, 25, 12, 6)
  rec(2, [99])
  recStruck(50, 99, 0, 15, 0, 30, 15, 12, 8)
  blow.heed(u.subarray(0, o), 200)
  check(landed.length === 1 && landed[0].tag === 'second', `blows.heed resets pieces after BROKE+BORN: piece skipped landed and second throw fired landed (${JSON.stringify(landed)})`)
  check(struck.length === 1 && struck[0].by.kind === 'loose', `later unrelated BORN is not tagged as the broken throw (${JSON.stringify(struck[0]?.by)})`)
}

// #410 item 5: Steep downward throw starts outside thrower's ghost box and skips self-hit.
{
  const memory = new WebAssembly.Memory({ initial: 2 })
  let spawnedAt = null
  const core = {
    memory,
    living_ghost: () => 60,
    living_place: () => {},
    living_vanish: () => {},
    bodies_words: () => 0,
    bodies_throw: (x, y, z) => {
      spawnedAt = [x, y, z]
      const u32 = new Uint32Array(memory.buffer, 0, 8)
      u32[0] = 2; u32[1] = 1; u32[2] = 77
      return 3
    },
    bodies_passing: () => {},
  }
  const p = { by: 'thrower', name: 'Thrower', at: [100, 20, 100], yaw: 0, seat: false }
  const folk = new Map([[p.by, p]])
  const struck = []
  const blow = blows({
    core, folk,
    tell: () => {}, post: () => {}, told: () => {},
    happen: (ev, e) => { if (ev === 'struck') struck.push(e) },
    hear: () => {},
    thing: () => undefined,
  })
  blow.seen(p, 0)
  blow.throw({ id: 'r1' }, { from: 'thrower', to: [0, -1, 0], speed: 100, size: 1 }, 100, () => {})
  const horiz = spawnedAt ? Math.hypot(spawnedAt[0] - p.at[0], spawnedAt[2] - p.at[2]) : 0
  check(!!spawnedAt && horiz >= 4.5 && spawnedAt[1] > p.at[1], `steep downward throw starts outside thrower's ghost box and above feet (at=${spawnedAt?.map((v) => v.toFixed(1))}, horiz=${horiz.toFixed(1)})`)
  // Even if physics reports contact between thrown body 77 and thrower's ghost 60, heed skips self-hit.
  const buf = new ArrayBuffer(64), u = new Uint32Array(buf), f = new Float32Array(buf)
  u[0] = 10; u[1] = 10; u[2] = 60; u[3] = 77; f[4] = 100; f[5] = 25; f[6] = 100; f[7] = 80; f[8] = 40; u[9] = 12; u[10] = 12; u[11] = 0
  blow.heed(u.subarray(0, 12), 150)
  check(struck.length === 0, `thrower is never struck by their own thrown body (${struck.length})`)
}

// #410 item 7: Failed living_spawn in fling keeps the held thing in a real holding() hand instead of calling letGo() first.
{
  const memory = new WebAssembly.Memory({ initial: 2 })
  let spawnCalls = 0
  const core = {
    memory,
    edits_room: () => 0,
    living_spawn: () => { spawnCalls++; return 0 },
    living_last: () => 0,
  }
  const toGrid = (h) => {
    if (!h) return null
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i + 4 < h.rows.length; i += 5) {
      lo[0] = Math.min(lo[0], h.rows[i]); hi[0] = Math.max(hi[0], h.rows[i + 1])
      lo[1] = Math.min(lo[1], h.rows[i + 2]); hi[1] = Math.max(hi[1], h.rows[i + 2] + 1)
      lo[2] = Math.min(lo[2], h.rows[i + 3]); hi[2] = Math.max(hi[2], h.rows[i + 3] + 1)
    }
    const size = hi.map((v, a) => v - lo[a])
    const cells = new Int32Array(size[0] * size[1] * size[2])
    for (let i = 0; i + 4 < h.rows.length; i += 5) {
      for (let x = h.rows[i]; x < h.rows[i + 1]; x++) {
        cells[x - lo[0] + size[0] * (h.rows[i + 3] - lo[2] + size[2] * (h.rows[i + 2] - lo[1]))] = h.rows[i + 4]
      }
    }
    return { cells, size, thing: h.thing, called: h.called }
  }
  const p = { by: 'holder', name: 'Holder', at: [100, 20, 100], yaw: 0, seat: false }
  const folk = new Map([[p.by, p]])
  const grasp = holding({ folk, kind: (_x, y) => (y < 20 ? 1 : 0), hear: () => {}, seen: () => {}, want: () => {} })
  const holdAsk = { by: 'holder', hold: 'mug-1', name: 'mug' }
  check(grasp.hold(holdAsk, [100, 102, 20, 100, 8]) === '', 'holder picks up mug-1 via real holding()')
  let letGoCalled = 0
  const blow = blows({
    core, folk,
    tell: () => {}, post: () => {}, told: () => {}, happen: () => {}, hear: () => {}, thing: () => undefined,
    peek: grasp.peek ? (by) => toGrid(grasp.peek(by)) : undefined,
    letGo: (by) => { letGoCalled++; return toGrid(grasp.letGo(by)) },
  })
  const why = blow.toss('holder', [1, 0, 0], 100)
  check(
    !!why && spawnCalls === 1 && letGoCalled === 0 && grasp.of('holder')?.thing === 'mug-1',
    `failed throw spawn reaches living_spawn and keeps mug-1 in real holding() hand without calling letGo (why="${why}", spawns=${spawnCalls}, letGo=${letGoCalled}, held=${grasp.of('holder')?.thing})`,
  )
}

// #410 item 9: Rule's `start` is never evicted when >16 events arrive before `listens` arrives.
{
  const got = []
  const r = ruling({
    people: () => [],
    does: () => ['actor'],
    obey: (_rule, wants) => { for (const w of wants) got.push(w) },
  })
  r.put({ id: 'boot', name: 'Boot', source: `on('start', (world) => world.actor('ok', { at: [0, 0] })); on('said', () => {})` }, 'put')
  for (let i = 0; i < 24; i++) r.happen('said', { by: 'x', text: `msg ${i}` })
  const began = Date.now()
  while (Date.now() - began < 5000 && !got.some((w) => w.do === 'actor' && w.id === 'ok')) await new Promise((res) => setTimeout(res, 50))
  r.drop('boot')
  check(got.some((w) => w.do === 'actor' && w.id === 'ok'), `rule start survives 24 queued events while booting (got=${JSON.stringify(got)})`)
}

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('ghost: ok')
