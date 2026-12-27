// The Marconi heist (#2359) without a page. The rules (places/sf/heist.ts): when the call comes and when it does not,
// every step, every way the job ends and that another try follows, what it pays and what the boss says. The showroom
// (places/sf/showroom.ts): nothing in the gold car's way but glass, the cars apart, the name the right way round, which
// sheets a car meets. Then the page feature (features/heist.ts) against a fake page: the cars brought out and taken
// away, the glass, theft told to the police, a garage's respray, the handover at Mack's, a reset, and the thread.
// sf-showroom.mjs drives the car out in the built city; sf-heist.mjs plays the whole job in the page.
//
//   node test/heist.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BOSS, CLEAN, DROP, GOLD, LEFT_FAR, LEFT_S, PAY, QUIET_S, REARM_FAR, RING_AFTER_S, RING_NEAR, SAYS, WANDER_FAR, WANDER_S, heist, payFor } from '../places/sf/heist.ts'
import { bossMessages } from '../places/sf/heist-ui.ts'
import { heistFeature } from '../places/sf/features/heist.ts'
import { PANE, PANE_SPEED, SHOWROOM, alarmAt, fitShowroom, inShowroom, mendEdit, panes, panesMet, shardsOf, shatterEdit, shopFront, showroomEdit, spotOf, standingAt } from '../places/sf/showroom.ts'
import { DELIVERY_GARAGE, fitBay, onFloor, toRoom, toWorld } from '../places/sf/garages.ts'
import { SHOWROOM_FRONT, STORE_CARS } from '../places/sf/auto-stores.ts'
import { mackMessage } from '../places/sf/intro/messages.ts'
import { remember } from '../../../engine/page/remember.ts'
import { enterRank } from '../../../engine/page/hud-enter.ts'
import { isRespray } from '../../../engine/page/paint.ts'
import { carModels } from '../../../engine/page/summon.ts'
import { MATERIALS } from '../../../engine/page/sound/kinds.ts'
import { ALARM_ROUND_S } from '../../../engine/page/sound/environment.ts'

const failures = []
const check = async (what, fn) => {
  try { await fn(); console.log(`  ok   ${what}`) } catch (err) { console.log(`  FAIL ${what}: ${(err instanceof Error ? err.message : String(err)).slice(0, 400)}`); failures.push(what) }
}
const M = 10

/* ── The rules ── */

const store = (m) => ({ x: SHOWROOM_FRONT.x + SHOWROOM_FRONT.nx * m, z: SHOWROOM_FRONT.z + SHOWROOM_FRONT.nz * m })
/** A job, what it asked of its host, and time passing with something going on. */
function played() {
  const did = [], seen = { player: store(20), busy: '', onShow: true, driving: false, whole: true, away: 0, damage: 0, resprayed: false, hidden: false, again: false, shift: false, delivered: false, stars: 0, caught: null, raced: false }
  const job = heist({
    ring: () => did.push('ring'), taken: () => did.push('taken'), route: (to) => did.push(`route ${to}`), pay: (n) => did.push(`pay ${n}`),
    says: (text) => did.push(`says ${text}`), ended: (how) => did.push(`ended ${how}`),
  })
  return {
    job, did, seen,
    /** Lets `seconds` pass with these things so. */
    go(seconds, by = {}) { Object.assign(seen, by); for (let t = 0; t < seconds - 1e-9; t += 0.1) job.tick(0.1, seen); return this },
    /** What it did since the last look. */
    since() { return did.splice(0) },
  }
}
const called = () => { const p = played(); p.go(RING_AFTER_S + 0.2); assert.equal(p.job.stage, 'offered'); return p }
const stealing = () => { const p = called(); assert.equal(p.job.accept(), ''); p.go(0.1); p.since(); return p }
const delivering = () => { const p = stealing(); p.go(0.1, { driving: true, onShow: false }); assert.equal(p.job.stage, 'deliver'); p.since(); return p }

console.log('the call')
await check('the boss calls a player who stays near the store, once', () => {
  const p = played()
  p.go(RING_AFTER_S - 0.3)
  assert.equal(p.job.stage, 'idle')
  p.go(0.6)
  assert.deepEqual(p.since(), ['ring'])
  assert.deepEqual(p.job.lines.map((l) => l.text), [...SAYS.offer])
  assert.deepEqual(p.job.answers, ['accept', 'decline'])
  p.go(120)
  assert.deepEqual(p.since(), [], 'it does not ring again while the offer stands')
})
await check('no call from across town, with police about, while busy, with no gold car on show, or with nobody in the world', () => {
  for (const by of [{ player: store(RING_NEAR + 5) }, { stars: 1 }, { busy: 'Finish the race first.' }, { onShow: false }, { player: null }]) {
    const p = played()
    p.go(30, by)
    assert.equal(p.job.stage, 'idle', JSON.stringify(by))
    assert.deepEqual(p.did, [])
  }
})
await check('driving past at speed does not ring: the time near the store starts again', () => {
  const p = played()
  for (let i = 0; i < 20; i++) p.go(RING_AFTER_S - 0.5, { player: store(20) }).go(0.5, { player: store(RING_NEAR + 20) })
  assert.equal(p.job.stage, 'idle')
})
await check('taking the job names the car, routes to the showroom, and is refused in words while something else is on', () => {
  const p = called()
  p.go(0.1, { busy: 'Finish the race first.' })
  assert.equal(p.job.accept(), 'Finish the race first.')
  assert.equal(p.job.stage, 'offered')
  p.go(0.1, { busy: '' }).since()
  assert.equal(p.job.accept(), '')
  assert.equal(p.job.stage, 'steal')
  assert.deepEqual(p.since(), [`says ${SAYS.steal}`, 'route showroom'])
  assert.match(p.job.goal.title, /Steal the gold Marconi/)
  assert.deepEqual(p.job.answers, ['quit'])
})
await check('not now is quiet for a while and rings again only after the player has been away', () => {
  const p = called()
  p.since(); p.job.decline()
  assert.equal(p.job.stage, 'idle')
  assert.equal(p.job.quiet, QUIET_S.declined)
  p.go(QUIET_S.declined + 30)
  assert.equal(p.job.stage, 'idle', 'standing there does not bring the call back')
  p.go(1, { player: store(REARM_FAR + 10) }).go(RING_AFTER_S + 0.3, { player: store(20) })
  assert.equal(p.job.stage, 'offered')
})

console.log('the job')
await check('getting into the car starts the delivery, asked or not', () => {
  const p = stealing()
  p.go(0.1, { driving: true, onShow: false })
  assert.equal(p.job.stage, 'deliver')
  assert.deepEqual(p.since(), ['taken', `says ${SAYS.taken}`, 'route drop'])
  for (const q of [played(), called()]) {
    q.since(); q.go(0.1, { driving: true, onShow: false })
    assert.equal(q.job.stage, 'deliver')
  }
  const un = played()
  un.go(0.1, { driving: true, onShow: false })
  assert.ok(un.did.includes(`says ${SAYS.uninvited}`), 'a car taken before the call gets its own line')
})
await check('delivered untouched pays in full, once, and the next call comes back only later', () => {
  const p = delivering()
  p.go(0.1, { delivered: true })
  assert.deepEqual(p.since(), ['route null', `pay ${PAY.whole}`, `says ${SAYS.clean(PAY.whole)}`, 'ended paid'])
  p.go(5, { driving: false, delivered: false })
  assert.deepEqual(p.since(), [])
  assert.equal(p.job.quiet > QUIET_S.paid - 6, true)
  p.go(QUIET_S.paid, { player: store(REARM_FAR + 10), onShow: true }).go(RING_AFTER_S + 0.3, { player: store(20) })
  assert.equal(p.job.stage, 'offered')
  assert.deepEqual(p.job.lines.slice(-SAYS.again.length).map((l) => l.text), [...SAYS.again], 'and does not introduce themself twice')
})
await check('police behind the car keep Mack shut, with the goal saying so', () => {
  const p = delivering()
  p.go(10, { delivered: true, stars: 2 })
  assert.equal(p.job.stage, 'deliver')
  assert.equal(p.job.goal.title, 'Lose the police')
  p.go(0.1, { stars: 0 })
  assert.equal(p.job.stage, 'idle')
})
await check('damage and a respray take from the pay, and the worst car still pays', () => {
  assert.equal(payFor(0, false), PAY.whole)
  assert.equal(payFor(0.5, false), PAY.whole - PAY.dents / 2)
  assert.equal(payFor(1, true), PAY.whole - PAY.dents - PAY.respray)
  assert.ok(payFor(9, true) > 0 && payFor(-3, false) === PAY.whole)
  for (const [by, line] of [[{ damage: 0.4 }, SAYS.dented(payFor(0.4, false))], [{ resprayed: true }, SAYS.resprayed(payFor(0, true))], [{ hidden: true }, SAYS.hidden(payFor(0, true))], [{ damage: CLEAN }, SAYS.clean(payFor(CLEAN, false))]]) {
    const p = delivering()
    p.go(0.1, { ...by, delivered: true })
    assert.ok(p.did.includes(`says ${line}`), line)
  }
})
await check('arrested, killed, wrecked or left behind: the boss says so and the offer stands without a second call', () => {
  for (const [how, by, seconds] of [['busted', { caught: 'busted' }, 0.1], ['dead', { caught: 'dead' }, 0.1], ['wrecked', { whole: false }, 0.1], ['left', { driving: false }, LEFT_S + 0.2], ['left', { driving: false, away: LEFT_FAR + 1 }, 0.1]]) {
    const p = delivering()
    p.go(seconds, by)
    assert.equal(p.job.stage, 'offered', how)
    assert.deepEqual(p.since(), ['route null', `says ${SAYS[how]}`, `ended ${how}`])
    assert.equal(p.job.goal, null)
    p.go(2, { caught: null, whole: true, driving: false, away: 0, onShow: true })
    assert.equal(p.job.accept(), '', `${how}: another try`)
    p.go(0.1, { driving: true })
    assert.equal(p.job.stage, 'deliver')
  }
})
await check('killed or arrested on the way to the showroom loses nothing: the job and its goal go on', () => {
  for (const caught of ['dead', 'busted']) {
    const p = stealing(), goal = p.job.goal
    p.go(3, { caught }).go(1, { caught: null })
    assert.equal(p.job.stage, 'steal')
    assert.equal(p.job.goal, goal)
    assert.deepEqual(p.since(), [])
    p.go(0.1, { driving: true })
    assert.equal(p.job.stage, 'deliver')
  }
})
await check('a car taken in the middle of a delivery, a race or an arrest starts no job until that is over', () => {
  for (const by of [{ shift: true }, { raced: true }, { caught: 'busted' }]) for (const make of [played, called]) {
    const p = make()
    p.since(); p.go(5, { driving: true, onShow: false, ...by })
    assert.notEqual(p.job.stage, 'deliver', JSON.stringify(by))
    assert.deepEqual(p.since(), [])
    p.go(0.1, { shift: false, raced: false, caught: null })
    assert.equal(p.job.stage, 'deliver')
  }
  const p = called()
  p.since(); p.go(0.1, { driving: true, again: true })
  assert.ok(p.did.includes(`says ${SAYS.back}`), 'the one that got away is not told to go through the window again')
})
await check('out of the car there is a count to get back in, which starts again each time', () => {
  const p = delivering()
  p.go(LEFT_S - 5, { driving: false })
  assert.match(p.job.goal.title, /Get back in/)
  assert.match(p.job.goal.sub, /^\d s/)
  p.go(0.1, { driving: true }).go(LEFT_S - 5, { driving: false })
  assert.equal(p.job.stage, 'deliver')
})
await check('calling it off ends it from both steps, a race ends it too, and wandering off puts the job back on offer', () => {
  for (const make of [stealing, delivering]) {
    const p = make()
    p.job.quit()
    assert.equal(p.job.stage, 'idle')
    assert.deepEqual(p.since(), ['route null', `says ${SAYS.quit}`, 'ended quit'])
    assert.equal(p.job.quiet, QUIET_S.quit)
  }
  for (const make of [stealing, delivering]) {
    const raced = make()
    raced.go(0.1, { raced: true })
    assert.equal(raced.job.stage, 'idle')
    assert.ok(raced.did.includes('ended quit'))
  }
  const far = stealing()
  far.go(WANDER_S - 1, { player: store(WANDER_FAR + 10) })
  assert.equal(far.job.stage, 'steal')
  far.go(1.5)
  assert.equal(far.job.stage, 'offered')
})
await check('a reset ends every step quietly and the first call comes again', () => {
  for (const make of [played, called, stealing, delivering]) {
    const p = make()
    p.since(); p.job.reset()
    assert.equal(p.job.stage, 'idle')
    assert.equal(p.job.lines.length, 0)
    assert.equal(p.did.some((d) => d.startsWith('says') || d.startsWith('pay')), false)
    p.go(RING_AFTER_S + 0.3, { driving: false, onShow: true, player: store(20) })
    assert.equal(p.job.stage, 'offered')
  }
})
await check('no clock runs while nobody is in the world, and answers out of turn do nothing', () => {
  const p = delivering()
  p.go(LEFT_S * 2, { player: null, driving: false })
  assert.equal(p.job.stage, 'deliver')
  p.job.decline(); assert.equal(p.job.accept(), '')
  assert.equal(p.job.stage, 'deliver')
  const idle = played()
  idle.job.quit(); idle.job.decline()
  assert.deepEqual(idle.did, [])
})
await check('the car and the drop are ones the game has, and the pay is what a Marconi 3 costs', () => {
  assert.ok(GOLD.model in carModels && isRespray(GOLD.paint))
  assert.equal(DROP.id, DELIVERY_GARAGE)
  assert.equal(PAY.whole, STORE_CARS.find((c) => c.model === GOLD.model).price)
  assert.ok(BOSS.name && BOSS.firm)
})

/* ── The showroom ── */

/** A building behind a front: a solid block 24 m wide and 16 m deep, 9 m tall over ground at 40 m. */
function building(site) {
  const under = (x, z) => { const dx = x / M - site.x, dz = z / M - site.z, out = dx * site.nx + dz * site.nz; return out <= 0 && out >= -16 && Math.abs(dz * site.nx - dx * site.nz) <= 12 }
  return { ground_at: () => 400, top_at: () => 7, feet_at: (x, z) => (under(x, z) ? 491 : 401), world_kind: (x, y, z) => (y <= 400 ? 7 : y <= 490 && under(x, z) ? 9 : 0) }
}
const land = building(SHOWROOM)
console.log('the showroom')
const room = fitShowroom(land)
/** The cell an edit leaves at a place in the room (cells across, up, in), or null if it leaves it alone. */
const cellsOf = (edit) => {
  const words = edit.words, n = words[1], [kind, step] = [words[0], words.length > 2 ? Math.round((words.length - 2) / n) : 0]
  return { kind, step, n }
}
await check('a building that can hold it holds a room for three cars, and none is made where there is no building', () => {
  assert.ok(room)
  assert.equal(fitShowroom({ ...land, feet_at: () => 401, world_kind: (x, y) => (y <= 400 ? 7 : 0) }), null)
  assert.ok(cellsOf(showroomEdit(room)).n > 20)
})
await check('three cars stand inside it, two metres clear of each other, none in the lane of the gold one', () => {
  // (Bodies: a Marconi 3 is 4.7 by 2.2 m, the Polygon 5.7 by 2.4: half sizes in cells, and corners turned, the nose toward the street.)
  const box = (spot) => { const s = spotOf(room, spot), [hl, hw] = spot === 'left' ? [29, 12] : [24, 11]; return [[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([a, b]) => [s.lx + a * hw * Math.cos(s.turn) - b * hl * Math.sin(s.turn), s.lz + b * hl * Math.cos(s.turn) + a * hw * Math.sin(s.turn)]) }
  const W = room.fit.widthM * M, D = room.fit.depthM * M, span = (spot, i) => { const v = box(spot).map((c) => c[i]); return [Math.min(...v), Math.max(...v)] }
  for (const spot of ['gold', 'left', 'right']) {
    const [x0, x1] = span(spot, 0), [z0, z1] = span(spot, 1)
    assert.ok(x0 > 0 && x1 < W && z0 > 1 && z1 < D - 1, `${spot} stands from ${x0.toFixed(0)} to ${x1.toFixed(0)} of ${W} across and ${z0.toFixed(0)} to ${z1.toFixed(0)} of ${D} in`)
    const at = standingAt(room, spot)
    assert.ok(inShowroom(room, [at.x, at.y + 6, at.z]))
  }
  const cars = ['gold', 'left', 'right'].map((s) => span(s, 0)).sort((a, b) => a[0] - b[0])
  assert.ok(cars[0][1] < cars[1][0] && cars[1][1] < cars[2][0], `the cars overlap across: ${JSON.stringify(cars.map((c) => c.map(Math.round)))}`)
  const front = shopFront(room), [g0, g1] = span('gold', 0)
  assert.ok(front.pane[0] <= g0 - 3 && front.pane[1] >= g1 + 3, 'the gold car leaves through its pane with room to spare')
  assert.ok(front.walk[1] - front.walk[0] >= 9, 'a person gets in')
  const nose = box('left').filter(([, lz]) => lz < spotOf(room, 'left').lz)
  const clear = front.walk[1] - Math.max(...nose.map(([lx]) => lx))
  assert.ok(clear >= 12, `the left car's nose leaves ${clear.toFixed(0)} cells of the way in`)
})
await check('a car meets a sheet from either side only as it moves at it, and which sheets by its width', () => {
  const gold = spotOf(room, 'gold'), { nx, nz } = room.fit, out = [nx, 0, nz], into = [-nx, 0, -nz], fast = (d, s = 60) => d.map((c) => c * s)
  const at = (lx, lz) => { const [x, z] = toWorld(room.fit, lx, lz); return [x, room.fit.floorYCells + 6, z] }
  const half = [24, 10]
  assert.deepEqual(panesMet(room, at(gold.lx, 27), fast(out), out, half), [1], 'out through the middle')
  assert.deepEqual(panesMet(room, at(gold.lx, -27), fast(into), into, half), [1], 'in from the street')
  assert.deepEqual(panesMet(room, at(gold.lx, 60), fast(out), out, half), [], 'not while it is still far off')
  assert.deepEqual(panesMet(room, at(gold.lx, 27), fast(out, PANE_SPEED - 2), out, half), [], 'not at a walking pace')
  assert.deepEqual(panesMet(room, at(gold.lx, 27), fast(into), out, half), [], 'not backing away from it')
  assert.deepEqual(panesMet(room, at(gold.lx, -27), fast(out), out, half), [], 'not driving off on the street')
  assert.deepEqual(panesMet(room, [at(gold.lx, 27)[0], room.fit.floorYCells + 90, at(gold.lx, 27)[2]], fast(out), out, half), [], 'not on the floor above')
  const [a] = panes(room)
  assert.deepEqual(panesMet(room, at((a[0] + a[1]) / 2, -27), fast(into), into, half).includes(0), true, 'the left sheet too')
  for (const p of [0, 1, 2]) { assert.ok(shardsOf(room, p).length >= 6); assert.ok(shatterEdit(room, [p]).words[1] >= 1) }
})
/** What an edit of boxes (edits.ts tag 5) leaves in a world cell, or null where it leaves it alone. */
const cellAt = (words, x, y, z) => { for (let i = words.length - 7; i >= 2; i -= 7) if (x >= words[i] && x < words[i + 1] && y >= words[i + 2] && y < words[i + 3] && z >= words[i + 4] && z < words[i + 5]) return words[i + 6]; return null }
await check('the name on the back wall reads from the street, left to right, every stroke of it, though the wall is not square to the grid', () => {
  // What someone looking straight at the back wall sees, dot by dot (two cells): the first solid cell on the way in.
  const words = showroomEdit(room).words, { fit } = room, W = Math.round(fit.widthM * M), D = Math.round(fit.depthM * M)
  assert.ok(words[0] === 5 && Math.abs(fit.nx) < 1 && Math.abs(fit.nz) > 0.1, 'the store as it stands, turned from the grid')
  const lit = (lx, up) => {
    for (let lz = D - 6; lz < D + 1; lz += 0.25) {
      const dl = lx - fit.doorLocalX * M, x = fit.doorX * M + dl * -fit.nz + lz * -fit.nx, z = fit.doorZ * M + dl * fit.nx + lz * -fit.nz
      const cell = cellAt(words, Math.floor(x), fit.floorYCells + up, Math.floor(z))
      if (cell) return MATERIALS[cell & 15] === 'lamp'
    }
    return false
  }
  // The right hand of whoever faces it: the room's own way across, or against it.
  const right = Math.sign(-fit.nz * fit.nz - fit.nx * fit.nx)
  const rows = []
  for (let up = Math.round(fit.heightM * M); up > 16; up--) { let row = ''; for (let i = 0; i < W * 2; i++) { const lx = (i + 0.5) / 2; row += lit(right > 0 ? lx : W - lx, up) ? '#' : '.' } rows.push(row) }
  const inked = rows.filter((r) => r.includes('#')), from = Math.min(...inked.map((r) => r.indexOf('#')).filter((i) => i >= 0))
  assert.equal(inked.length, 14, `seven rows of dots:\n${rows.join('\n')}`)
  const want = ['#...#|##.##|#.#.#|#.#.#|#...#|#...#|#...#', '.###.|#...#|#...#|#####|#...#|#...#|#...#', '####.|#...#|#...#|####.|#.#..|#..#.|#...#', '.###.|#...#|#....|#....|#....|#...#|.###.', '.###.|#...#|#...#|#...#|#...#|#...#|.###.', '#...#|##..#|#.#.#|#..##|#...#|#...#|#...#', '.###.|..#..|..#..|..#..|..#..|..#..|.###.']
  // (A dot is four samples across and may sit a cell off: one that belongs is never gone, one that does not is never full; the gap after a letter too.)
  want.forEach((letter, n) => letter.split('|').forEach((row, r) => [...`${row}.`].forEach((dot, c) => {
    const at = from + (n * 6 + c) * 4, on = [...inked[r * 2].slice(at, at + 4)].filter((v) => v === '#').length
    assert.ok(dot === '#' ? on >= 1 : on <= 2, `letter ${n + 1} (${'MARCONI'[n]}), row ${r + 1}, dot ${c + 1}: ${on} of 4 lit\n${inked.join('\n')}`)
  })))
})
await check('F beside the gold car takes the gold car, wherever on the way in it is faced', () => {
  const foot = (spot) => { const at = standingAt(room, spot), [halfLong, halfWide] = spot === 'left' ? [29, 12] : [24, 11]; return { x: at.x, y: at.y + 6, z: at.z, fx: Math.sin(at.yaw), fz: -Math.cos(at.yaw), halfLong, halfWide } }
  const gold = foot('gold'), others = [foot('left'), foot('right')], { walk } = shopFront(room)
  let offered = 0
  for (let lx = walk[0] + 4; lx <= walk[1] + 2; lx += 2) for (let lz = 6; lz <= 60; lz += 3) {
    const [x, z] = toWorld(room.fit, lx, lz), me = [x, room.fit.floorYCells, z], look = [gold.x - x, gold.z - z]
    const inside = others.some((o) => { const dx = x - o.x, dz = z - o.z; return Math.abs(dx * o.fx + dz * o.fz) < o.halfLong + 3 && Math.abs(dz * o.fx - dx * o.fz) < o.halfWide + 3 })
    const rank = enterRank(me, look[0], look[1], gold)
    if (inside || rank === null) continue
    offered++
    for (const o of others) { const r = enterRank(me, look[0], look[1], o); assert.ok(r === null || r > rank + 5, `${lx} across and ${lz} in, looking at the gold car (${rank.toFixed(1)}), F takes another (${r?.toFixed(1)})`) }
  }
  assert.ok(offered > 20, `the gold car is offered from ${offered} places`)
})
await check('the glass is all of the kind a room shows through: never a night window, never a mirror (kinds.rs POLISHED)', () => {
  assert.ok((PANE & 15) === 11 && (PANE & 128) === 0 && PANE >> 8 === 248)
  const words = showroomEdit(room).words, glass = []
  for (let i = 2; i < words.length; i += 7) if (MATERIALS[words[i + 6] & 15] === 'glass') glass.push(words[i + 6])
  assert.ok(glass.length > 6 && glass.every((g) => g === PANE), `${new Set(glass).size} kinds of glass`)
})
await check('no grass is let into the room, and all of the ground before it is left its own', () => {
  const at = (lx, lz) => toWorld(room.fit, lx, lz), W = room.fit.widthM * M, D = room.fit.depthM * M
  for (const [lx, lz] of [[2, 1], [W / 2, 4], [W - 3, D - 3], [W / 2, 0]]) assert.ok(onFloor(room, ...at(lx, lz)), `${lx}, ${lz}`)
  for (const [lx, lz] of [[W / 2, -12], [-8, 20], [W + 8, 20], [W / 2, D + 10]]) assert.ok(!onFloor(room, ...at(lx, lz)), `${lx}, ${lz}`)
})

/* ── The page feature ── */

const drop = fitBay(DROP, building(DROP))
const settle = () => new Promise((r) => setTimeout(r, 0))

/** A page with one player, cars that go where they are put, and a note of everything the feature asked for. */
async function page(by = {}) {
  let made = 0
  const p = {
    did: [], me: null, riding: null, cars: [], edits: 0, held: false, loans: new Set(), shift: false, goal: undefined, routes: [], paid: 0, alarms: 0, rings: 0, smashed: 0, notes: [], apps: [], laid: [],
    stars: 0, busted: false, dead: false, racing: false, busy: '', work: false, open: true, reports: 0, seconds: 0, live: new Set(), ringing: true,
    /** Puts a car (and whoever is in it) somewhere (cells) facing a way. */
    put(car, at, front = car.front) { car.at = [...at]; car.front = [...front]; if (p.riding === car) p.me = car.at },
    drive(car) { p.riding = car; p.me = car ? car.at : [...p.me]; },
  }
  const car = (model, at) => { const c = { alive: true, state: { wrecked: false }, model, at: [at.x, at.y, at.z], front: [Math.sin(at.yaw), 0, -Math.cos(at.yaw)], health: 1, id: ++made }; p.cars.push(c); return c }
  p.make = car
  const init = {
    land, places: async () => ({ shops: [], categories: [], neighborhoods: [] }), ready: () => true, reach: async () => {},
    lay: (edit) => { const n = ++p.edits; p.laid.push(edit); p.live.add(n); return n }, retained: (n) => p.live.has(n),
    cars: { remake: async (ask, at) => { await settle(); return p.noCars ? null : car(ask.model, at) } },
    alive: {
      get riding() { return p.riding },
      where: (c, source) => (c.alive ? { at: source === 'solver' && c.body ? c.body : c.at, front: c.front, rot: [0, 0, 0, 1] } : null),
      damage: (c) => ({ health: c.health }),
      mount: (c) => { p.did.push(c ? 'mount' : 'dismount'); p.drive(c) },
      vanish: (c) => { assert.ok(c.alive, 'a car is taken away once'); assert.notEqual(c, p.riding, 'never the one the player is in'); c.alive = false; p.did.push(`vanish ${c.model}`) },
    },
    kind: (c, kind) => { c.kind = kind }, loan: (c) => { p.loans.add(c) }, shift: () => p.shift,
    phone: { apps: p.apps, open: false, activeAppId: null, registerApp: (a) => { assert.ok(!p.apps.some((b) => b.id === a.id), 'one app by that name'); p.apps.push(a) }, unregisterApp: (id) => { p.apps.splice(p.apps.findIndex((a) => a.id === id), 1) }, notify: (n) => { p.notes.push(n) } },
    player: () => p.me, busy: () => p.busy, open: () => p.open,
    police: () => ({ stars: p.stars, busted: p.busted, report: () => { p.reports++ } }),
    dead: () => p.dead, raced: () => p.racing, inWork: () => p.work, bay: (id) => (id === DROP.id ? drop : null),
    goal: (g) => { p.goal = g }, hold: (on) => { p.held = on }, route: (to) => { p.routes.push(to) },
    credit: (n) => { p.paid += n }, notice: (t) => { p.did.push(`notice ${t}`) }, smash: () => { p.smashed++ },
    ring: () => { p.rings++; return p.ringing }, alarm: () => { p.alarms++ }, ...by,
  }
  heistFeature.init(init)
  p.tick = async (seconds = 0.1, dt = 0.1) => { for (let t = 0; t < seconds - 1e-9; t += dt) { p.seconds += dt; heistFeature.onTick(dt, { seconds: p.seconds }); await settle() } }
  /** The player at a distance from the front, on foot. */
  p.walk = (m) => { p.riding = null; const s = store(m); p.me = [s.x * M, 401, s.z * M] }
  /** The gold car into Mack's bay, from its door. */
  p.deliver = async (gold) => { const { fit } = drop; for (const lz of [-60, -30, 0, 20, 40, 50]) { const [x, z] = toWorld(fit, (drop.door.left + drop.door.right) / 2, lz); p.put(gold, [x, fit.floorYCells + 5, z], [-fit.nx, 0, -fit.nz]); await p.tick(0.1) } }
  p.walk(60)
  await p.tick(2)
  return p
}
const over = () => heistFeature.destroy()
/** Out through the glass at speed, from where the car stands. */
const smashOut = async (p, car) => {
  const { fit } = heistFeature.room, lx = spotOf(heistFeature.room, 'gold').lx
  for (let lz = toRoom(fit, car.at[0], car.at[2])[1]; lz > -80; lz -= 6) { const [x, z] = toWorld(fit, lx, lz); p.put(car, [x, fit.floorYCells + 6, z], [fit.nx, 0, fit.nz]); await p.tick(0.1) }
}

console.log('in the page')
await check('coming near cuts the room and brings out the three cars, each once; the call follows', async () => {
  const p = await page()
  try {
    assert.equal(p.edits, 1)
    assert.deepEqual(Object.values(heistFeature.shown).map((c) => c?.model).sort(), ['polygon', 'saloon', 'saloon'])
    assert.equal(heistFeature.gold.kind.respray.colour, GOLD.paint.colour)
    await p.tick(10)
    assert.equal(p.cars.length, 3)
    assert.equal(p.rings, 1)
    assert.equal(p.apps.length, 1)
    assert.equal(p.notes[0].sound, undefined, 'the ringtone is the sound')
  } finally { over() }
})
await check('while the ringtone is not in, the notice makes its own sound', async () => {
  const p = await page()
  try { p.ringing = false; await p.tick(10); assert.equal(p.notes[0].sound, 'order') } finally { over() }
})
await check('nothing is made from across town, in the opening, or when cars cannot be had; and it asks again only after a while', async () => {
  for (const by of [{ open: () => false }]) { const p = await page(by); try { assert.equal(p.cars.length, 0) } finally { over() } }
  let asks = 0
  const p = await page({ cars: { remake: async () => { asks++; return null } } })
  try { await p.tick(8); assert.ok(asks >= 3 && asks <= 9, `${asks} asks in ten seconds`) } finally { over() }
})
await check('the whole job: taken unseen, out through the glass, no police, handed over at Mack’s and paid', async () => {
  const p = await page()
  try {
    await p.tick(4)
    assert.equal(p.apps[0].badge(), 1)
    assert.equal(heistFeature.job.accept(), '')
    const gold = heistFeature.gold
    p.drive(gold); await p.tick(0.1)
    assert.equal(heistFeature.on, true)
    assert.equal(p.reports, 1)
    assert.ok(p.loans.has(gold), 'the stolen car is not the one a reload brings back')
    assert.equal(p.goal.title, 'Deliver the gold Marconi')
    await smashOut(p, gold)
    assert.equal(p.smashed, 1, 'one sheet, once')
    assert.equal(p.edits, 2)
    const rounds = p.alarms
    assert.ok(rounds >= 1)
    await p.tick(60)
    assert.equal(p.alarms, 13, 'the alarm sounds round after round, then stops')
    assert.equal(heistFeature.mine(gold), true, 'the garage leaves it alone')
    await p.deliver(gold)
    assert.equal(p.paid, PAY.whole)
    assert.equal(p.held, true)
    await p.tick(1.5)
    assert.equal(p.held, false)
    assert.equal(p.riding, null)
    assert.equal(p.goal, null)
    assert.equal(p.routes.at(-1), null)
    assert.equal(heistFeature.on, false)
    assert.equal(gold.alive, true, 'it does not vanish under their eyes')
    p.me = [gold.at[0] + 500, gold.at[1], gold.at[2]]; await p.tick(0.2)
    assert.equal(gold.alive, false)
    assert.equal(p.paid, PAY.whole, 'paid once')
  } finally { over() }
})
await check('with police behind, Mack’s garage takes the car and paints it: the job follows the new one and pays less', async () => {
  const p = await page()
  try {
    const gold = heistFeature.gold
    p.drive(gold); await p.tick(0.1)
    p.stars = 2
    assert.equal(heistFeature.mine(gold), false, 'the garage works on it')
    await p.deliver(gold)
    assert.equal(p.paid, 0)
    assert.equal(p.goal.title, 'Lose the police')
    p.work = true
    await p.tick(1)
    const again = p.make('saloon', { x: gold.at[0], y: gold.at[1], z: gold.at[2], yaw: 0 })
    gold.alive = false; p.riding = null
    await p.tick(0.5)
    assert.equal(heistFeature.job.stage, 'deliver', 'a car taken apart in a garage is not a wreck')
    heistFeature.swapped(gold, again, { colour: '#b82929', finish: 2 })
    p.drive(again); p.stars = 0
    await p.tick(0.5)
    p.work = false
    await p.tick(0.1)
    assert.equal(p.paid, PAY.whole - PAY.respray)
  } finally { over() }
})
await check('driven out of Mack’s under police without a new coat, the job still pays for being hidden', async () => {
  for (const [stars, pay] of [[2, PAY.whole - PAY.respray], [0, PAY.whole]]) {
    const p = await page()
    try {
      const gold = heistFeature.gold
      p.drive(gold); await p.tick(0.1)
      p.stars = 2; await p.deliver(gold)
      p.work = true; await p.tick(1)
      const again = p.make('saloon', { x: gold.at[0], y: gold.at[1], z: gold.at[2], yaw: 0 })
      gold.alive = false
      heistFeature.swapped(gold, again, GOLD.paint)
      assert.ok(p.loans.has(again), 'and the car made again is not remembered either')
      // (Police lost before the work was done cost nothing.)
      p.stars = stars; p.drive(again); heistFeature.worked(again); p.stars = 0
      p.work = false; await p.tick(0.1)
      assert.equal(p.paid, pay)
    } finally { over() }
  }
})
await check('Mack has the car once its body is in the bay, not its picture', async () => {
  const p = await page()
  try {
    const gold = heistFeature.gold
    p.drive(gold); await p.tick(0.1)
    gold.body = [...toWorld(drop.fit, (drop.door.left + drop.door.right) / 2, -30)].toSpliced(1, 0, drop.fit.floorYCells + 5)
    await p.deliver(gold)
    assert.equal(p.paid, 0)
    gold.body = null; await p.tick(0.1)
    assert.equal(p.paid, PAY.whole)
  } finally { over() }
})
await check('the boss’s call opens the boss’s thread, though Mack’s is still on the phone from the opening', async () => {
  const p = await page()
  try {
    const mack = mackMessage(() => true)
    p.apps.push(mack)
    await p.tick(4)
    assert.equal(heistFeature.job.stage, 'offered')
    const thread = p.apps.filter((a) => a.id === 'messages')
    assert.equal(thread.length, 1)
    assert.notEqual(thread[0], mack)
    assert.equal(thread[0].badge(), 1)
  } finally { over() }
})
await check('called off at the wheel: the car is never saved, no second one comes while it is about, and one does once it is left', async () => {
  const p = await page()
  try {
    const wrote = new Map(), saved = remember({
      save: { get: (k) => wrote.get(k) ?? null, set: (k, v) => { wrote.set(k, v) } }, pinned: () => ({ realm: 'sf', release: null }), feet: () => null,
      riding: () => (p.riding && !p.loans.has(p.riding) ? { thing: p.riding, car: p.riding.kind } : null), where: (c) => ({ x: c.at[0], y: c.at[1], z: c.at[2], yaw: 0 }), now: () => p.seconds * 1000,
    })
    const golds = () => p.cars.filter((c) => c.alive && c.kind?.respray).length
    await p.tick(4)
    heistFeature.job.accept()
    const gold = heistFeature.gold
    p.drive(gold); await p.tick(0.2); await smashOut(p, gold)
    heistFeature.job.quit()
    for (const m of [30, 100, 130, 100]) { p.put(gold, [store(m).x * M, 405, store(m).z * M]); await p.tick(3); saved.tick(); assert.equal(golds(), 1, `one gold car, ${m} m from the store`) }
    assert.equal(wrote.get('car'), undefined, 'the save has no stolen car')
    assert.equal(heistFeature.job.stage, 'idle', 'staying at its wheel is not another try')
    p.walk(-60); await p.tick(1)
    assert.equal(gold.alive, false)
    p.walk(100); await p.tick(1)
    assert.ok(heistFeature.shown.gold)
    assert.equal(golds(), 1)
  } finally { over() }
})
await check('left on the street, it can be got back into while the offer stands; an arrest at its wheel ends the job once', async () => {
  const p = await page()
  try {
    await p.tick(4)
    const gold = heistFeature.gold
    p.drive(gold); await p.tick(0.2); await smashOut(p, gold)
    p.drive(null); await p.tick(LEFT_S + 0.5)
    assert.equal(heistFeature.job.stage, 'offered')
    p.drive(gold); await p.tick(0.2)
    assert.equal(heistFeature.job.stage, 'deliver')
    const said = heistFeature.job.lines.length
    p.busted = true; await p.tick(3); p.busted = false; await p.tick(3)
    assert.equal(heistFeature.job.stage, 'offered')
    assert.equal(heistFeature.job.lines.length, said + 1)
  } finally { over() }
})
await check('taken in the middle of a delivery and left, it is let go like any other try', async () => {
  const p = await page()
  try {
    p.shift = true
    const gold = heistFeature.gold
    p.drive(gold); await p.tick(1)
    assert.equal(heistFeature.on, false)
    p.walk(100); await p.tick(6)
    assert.equal(gold.alive, false)
    assert.ok(heistFeature.shown.gold, 'and another stands in the window')
  } finally { over() }
})
await check('wrecked, arrested or killed: the car is let go, and a new one is put in the window out of sight', async () => {
  for (const [how, by] of [['wrecked', (p, c) => { c.state.wrecked = true }], ['busted', (p) => { p.busted = true }], ['dead', (p) => { p.dead = true }]]) {
    const p = await page()
    try {
      await p.tick(4)
      const gold = heistFeature.gold
      p.drive(gold); await p.tick(0.2)
      by(p, gold); await p.tick(0.1)
      assert.equal(heistFeature.job.stage, 'offered', how)
      p.busted = p.dead = false
      p.walk(30); await p.tick(1)
      assert.equal(heistFeature.shown.gold, null, 'not while the player could see it appear')
      p.walk(100); await p.tick(1)
      assert.ok(heistFeature.shown.gold && heistFeature.shown.gold !== gold, `${how}: another gold car`)
      p.walk(400); await p.tick(1)
      assert.equal(p.cars.some((c) => c.alive), false, 'and all of them are taken away as the player leaves')
    } finally { over() }
  }
})
await check('a car from the side is theft too, and only the gold one is the job', async () => {
  const p = await page()
  try {
    const left = heistFeature.shown.left
    p.drive(left); await p.tick(0.2)
    assert.equal(p.reports, 1)
    assert.equal(heistFeature.on, false)
    assert.equal(heistFeature.mine(left), false)
  } finally { over() }
})
await check('a car walked up to a sheet slowly, or put past it, breaks nothing', async () => {
  const p = await page()
  try {
    const gold = heistFeature.gold, { fit } = heistFeature.room
    p.drive(gold); await p.tick(0.2)
    const [x, z] = toWorld(fit, spotOf(heistFeature.room, 'gold').lx, -900)
    p.put(gold, [x, fit.floorYCells + 6, z]); await p.tick(0.2)
    assert.equal(p.smashed, 0)
  } finally { over() }
})
await check('a world reset mid-job, mid-handover or with a car on its way leaves nothing behind and starts again', async () => {
  for (const when of ['driving', 'handing', 'making']) {
    const p = await page()
    try {
      if (when !== 'making') {
        const gold = heistFeature.gold
        p.drive(gold); await p.tick(0.2)
        if (when === 'handing') { await p.deliver(gold); assert.equal(p.held, true) }
        p.riding = null
      } else { p.walk(400); await p.tick(0.5); p.walk(100); p.seconds += 0.1; heistFeature.onTick(0.1, { seconds: p.seconds }) }
      p.live.clear()
      heistFeature.reset()
      await settle(); await settle()
      assert.equal(p.held, false, when)
      assert.equal(p.cars.filter((c) => c.alive).length, 0, `${when}: cars left over`)
      assert.equal(heistFeature.on, false)
      const cut = p.edits
      p.walk(60); await p.tick(6)
      assert.equal(p.edits, cut + 1, 'the room is cut again')
      assert.equal(Object.values(heistFeature.shown).filter(Boolean).length, 3)
      assert.equal(heistFeature.job.stage, 'offered')
    } finally { over() }
  }
})
await check('the glass is put back once nobody is near, not while they watch', async () => {
  const p = await page()
  try {
    const gold = heistFeature.gold
    p.drive(gold); await p.tick(0.1); await smashOut(p, gold)
    const cut = p.edits
    await p.tick(3)
    assert.equal(p.edits, cut)
    p.put(gold, [store(300).x * M, 405, store(300).z * M]); await p.tick(0.3)
    assert.equal(p.edits, cut + 1)
    assert.deepEqual(p.laid.at(-1), mendEdit(heistFeature.room, [1]), 'only the sheet that broke: what the player did to the room stays')
    const boxes = (e) => e.words.length, whole = showroomEdit(heistFeature.room)
    assert.ok(boxes(p.laid.at(-1)) < boxes(whole) / 4)
    // It is the glass the room was made with, in the cells that went.
    assert.equal(boxes(p.laid.at(-1)), boxes(shatterEdit(heistFeature.room, [1])))
  } finally { over() }
})
await check('the page goes on without the heist when its code does not load, and no courier shift starts during the job', () => {
  const code = readFileSync(new URL('../places/sf/main/play-features.ts', import.meta.url), 'utf8')
  assert.match(code, /heistAllowed \? Promise\.all\(\[import\('\.\.\/features\/heist\.ts'\).*\]\)\.catch\(/)
  assert.match(code, /closedBecause: \(\) => heistFeat\?\.on \|\| heistFeat\?\.job\?\.stage === 'steal'/)
})
await check('the alarm is one round of its clip at a time, over the way in', () => {
  const [x, y, z] = alarmAt(room), [lx, lz] = toRoom(room.fit, x, z), f = shopFront(room)
  assert.ok(lx > f.walk[0] && lx < f.walk[1] && lz > 0 && lz < 12 && y > room.fit.floorYCells + 20)
  assert.ok(ALARM_ROUND_S > 2, 'its light goes on and off once a round: well under three flashes a second')
})

/* ── The thread ── */

/** As much of a phone's screen as the thread touches: its list, its status line and its keys. */
function screen() {
  const doc = { activeElement: null, createElement: () => ({ className: '', textContent: '' }) }
  const node = (extra = {}) => { const n = { hidden: false, textContent: '', focus() { doc.activeElement = n }, ...extra }; return n }
  const list = node({ items: [], scrollTop: 0, scrollHeight: 100, append(li) { this.items.push(li) }, replaceChildren() { this.items = []; this.wiped = (this.wiped ?? 0) + 1 } })
  const said = node(), keys = {}
  const root = {
    ownerDocument: doc, innerHTML: '',
    querySelector: (s) => (s === 'ol' ? list : said),
    querySelectorAll() { return [...this.innerHTML.matchAll(/data-answer="(\w+)">([^<]+)</g)].map(([, a, text]) => (keys[a] = node({ dataset: { answer: a }, textContent: text }))) },
  }
  return { root, doc, list, said, keys }
}
console.log('the thread')
await check('the thread shows what was said, only adds to it, keeps focus on a live key, and says why it cannot be done', () => {
  const p = called(), s = screen()
  let badge = null
  const thread = bossMessages(p.job, (a) => (a === 'accept' ? p.job.accept() : (p.job[a](), '')))
  thread.sync()
  assert.equal(thread.app.badge(), 1)
  const shown = thread.app.mount(s.root, { setBadge: (n) => { badge = n }, sfx() {} })
  shown.onShow()
  assert.equal(thread.app.badge(), null)
  assert.equal(badge, null)
  assert.equal(s.list.items.length, SAYS.offer.length)
  assert.deepEqual(Object.entries(s.keys).filter(([, k]) => !k.hidden).map(([a]) => a), ['accept', 'decline'])
  p.go(0.1, { busy: 'Finish the race first.' })
  s.keys.accept.focus(); s.keys.accept.onclick()
  assert.equal(s.said.textContent, 'Finish the race first.')
  assert.equal(s.doc.activeElement, s.keys.accept)
  p.go(0.1, { busy: '' })
  s.keys.accept.onclick(); thread.sync()
  assert.equal(s.keys.accept.hidden && !s.keys.quit.hidden, true)
  assert.equal(s.doc.activeElement, s.keys.quit, 'focus goes to the key that took its place')
  assert.equal(s.list.wiped ?? 0, 0, 'nothing already said is drawn again')
  assert.equal(s.list.items.at(-1).textContent, SAYS.steal)
  shown.onHide()
  p.go(0.1, { driving: true }); thread.sync()
  assert.equal(thread.app.badge(), 1)
  p.job.reset(); thread.sync()
  assert.equal(thread.app.badge(), null, 'a reset leaves no unread mark')
})
/** The showroom's page over a core that answers `p.says` for its ground: 0 free, 1 a building with rooms, 2 its tile is away. */
const guarded = async (says = 0, by = {}) => {
  const ground = { says }
  const p = await page({ land: { ...land, bay_rooms_at: () => ground.says }, ...by })
  p.ground = ground
  p.release = () => { p.live.clear(); p.edits = 100; p.laid.length = 0 }
  return p
}
const standing = () => Object.values(heistFeature.shown).filter((c) => c?.alive).length
await check('the showroom waits for a missing tile, and is laid once it is in (#2580)', async () => {
  const p = await guarded()
  try {
    assert.equal(p.laid.length, 1)
    for (const how of ['released', 'reset']) {
      p.release(); p.ground.says = 2
      if (how === 'reset') heistFeature.reset()
      await p.tick(2)
      assert.equal(p.laid.length, 0, `${how}: laid blind`)
      assert.ok(heistFeature.room, `${how}: the room was struck off`)
      p.ground.says = 0; await p.tick(2)
      assert.equal(p.laid.length, 1, `${how}: never laid again`)
      assert.equal(standing(), 3, how)
    }
  } finally { over() }
  const q = await guarded(2)
  try {
    assert.equal(q.laid.length + q.cars.length, 0)
    q.ground.says = 0; await q.tick(2)
    assert.equal(q.laid.length, 1, 'one never measured waits too')
    assert.equal(standing(), 3)
  } finally { over() }
})
await check('a building with rooms in its place closes the showroom with its cars and its job, until it goes (#2580)', async () => {
  const p = await guarded()
  try {
    await p.tick(4)
    assert.equal(heistFeature.job.accept(), '')
    p.release(); p.ground.says = 1
    await p.tick(1)
    assert.equal(p.laid.length, 0)
    assert.equal(heistFeature.room, null)
    assert.equal(p.cars.filter((c) => c.alive).length, 0, 'its cars stand in the new rooms')
    assert.equal(heistFeature.job.stage, 'idle', 'a car that is not there cannot be stolen')
    assert.equal(p.routes.at(-1), null)
    assert.equal(p.did.filter((d) => /is closed/.test(d)).length, 1)
    p.ground.says = 0; await p.tick(2)
    assert.equal(p.laid.length, 1)
    assert.equal(standing(), 3)
  } finally { over() }
})
await check('new rooms under a showroom still standing are not cut by its glass going or coming back (#2580)', async () => {
  for (const when of ['shatter', 'mend']) {
    const p = await guarded()
    try {
      const gold = heistFeature.gold
      p.drive(gold); await p.tick(0.1)
      if (when === 'shatter') p.ground.says = 1
      await smashOut(p, gold)
      const laid = p.laid.length
      assert.equal(laid, when === 'shatter' ? 1 : 2)
      p.ground.says = 1
      p.put(gold, [store(260).x * M, 405, store(260).z * M]); await p.tick(1)
      assert.equal(p.laid.length, laid, when)
      assert.equal(heistFeature.job.stage, 'deliver', 'the car is out, and can still be handed over')
      assert.equal(gold.alive, true)
    } finally { over() }
  }
})
await check('with Mack’s closed the job is not offered, and one under way ends (#2580)', async () => {
  let shut = true
  const p = await page({ shut: (id) => shut && id === DROP.id })
  try {
    await p.tick(8)
    assert.equal(p.rings, 0)
    const gold = heistFeature.gold
    p.drive(gold); await p.tick(1)
    assert.equal(heistFeature.job.stage, 'idle', 'the gold car is only a stolen car')
    assert.equal(p.routes.filter(Boolean).length, 0)
  } finally { over() }
  shut = false
  const q = await page({ shut: (id) => shut && id === DROP.id })
  try {
    q.drive(heistFeature.gold); await q.tick(0.2)
    assert.equal(heistFeature.job.stage, 'deliver')
    shut = true; await q.tick(1)
    assert.equal(heistFeature.job.stage, 'idle')
    assert.equal(q.routes.at(-1), null)
    assert.equal(q.goal, null)
    assert.deepEqual(q.did.filter((d) => /is closed/.test(d)), [`notice ${DROP.name} is closed.`])
  } finally { over() }
})
await check('nothing the boss says names a real person or firm, and each line fits a phone', () => {
  const lines = Object.values(SAYS).flatMap((s) => (typeof s === 'function' ? [s(1200)] : s)).flat()
  for (const l of lines) { assert.ok(l.length <= 190, `${l.length} characters: ${l}`); assert.doesNotMatch(l, /\b(tesla|musk|elon|tusk)\b/i) }
})

console.log(failures.length ? `\n${failures.length} FAILED:\n${failures.map((f) => `  ${f}`).join('\n')}` : '\nthe Marconi heist holds')
process.exitCode = failures.length ? 1 : 0
