// #2969. What a powered runner breaks throws its crumbs on with them and rolls its dust along the foot of the wall, and it is clear
// again in time to steer: the page's own puffs, seen from where the eye was on the saved line. No browser and no GPU.
//   node --test games/voxels-world/test/impact-dust.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
import { crumbs } from '../../../engine/page/crumbs.ts'
import { besideRunner, puffs } from '../../../engine/page/puffs.ts'
import { emitToldDustEffects } from '../places/sf/main/physics-mover-effects.ts'
import { BASE, BREAKS, TORN, covered, device, drawn, filmed, inView, made, overHead, overRunner, play, routePlaces, runnerPlaces, seeded, slanted, steered, struckRow, thick, viewAt, withNoBodies, type Break, type DustRow, type P3, type StruckRow } from './lib/impact-dust.ts'
import { burst, picture, type Burst } from './lib/impact-dust-picture.ts'

type Call = [name: string, ...args: any[]]
/** What the effect asks of the debris and the smoke. */
function asked(dust: DustRow[], more: [StruckRow[]?, boolean?]): { calls: Call[]; fell: number } {
  const calls: Call[] = [], keep = (name: string) => (...args: unknown[]) => { calls.push([name, ...structuredClone(args)]) }
  const fell = { dust: 0 }
  emitToldDustEffects(dust, ...withNoBodies(), { dust: keep('dust'), burst: keep('burst'), spark: keep('spark') } as never, { paint: keep('paint'), roll: keep('roll') } as never, fell as never, more[0], { rupture: more[1] })
  return { calls, fell: fell.dust }
}
const PUFFS = 120, CRUMBS = 720
const rolls = (calls: Call[]) => calls.filter((c) => c[0] === 'roll').map((c) => ({ at: c[1] as P3, vel: c[2] as P3, cover: c[7] as number }))
const sent = (calls: Call[]) => calls.filter((c) => c[0] === 'burst' && c[9]).map((c) => ({ count: c[3] as number, vel: c[9] as P3 }))
/** As the debris counts them: `dust` of masonry throws five lots of three times its amount, each a whole number. */
const thrown = (calls: Call[]) => calls.reduce((n, c) => n + (c[0] === 'burst' ? Math.round(c[3]) : c[0] === 'dust' ? [0.2, 0.3, 0.45, 0.35, 0.3].reduce((m, part) => m + Math.round(Math.min(72, c[3] * 3) * part), 0) : 0), 0)
const [wall, partition, front] = BREAKS.map((b) => b.answers[0])

test('left out or off, it is what it was', () => {
  for (const { dust, struck } of [wall, partition, front]) {
    const was = asked(dust, [])
    // As on main before this: a puff for each of the first six rows that make dust, and no crumb sent anywhere.
    assert.equal(was.calls.filter((c) => c[0] === 'paint').length, Math.min(6, dust.filter((d) => d.kind !== 11).length))
    assert.equal(rolls(was.calls).length + sent(was.calls).length, 0)
    assert.deepEqual(asked(dust, [struck]), was)
    assert.deepEqual(asked(dust, [struck, false]), was)
    assert.deepEqual(asked(dust, [undefined, true]), was)
  }
  assert.deepEqual(asked([wall.dust[0]], []).calls, [
    ['dust', wall.dust[0].at, 9, 4, [...withNoBodies()[2](9)]],
    ['paint', wall.dust[0].at, [0, 3.5, 0], [...withNoBodies()[2](9)].map((c) => 0.42 + 0.45 * c ** 0.5), true],
  ])
})

test('the crumbs go on with the runner and off to both sides, and the dust to the sides of the hole', () => {
  for (const { dust, struck } of [wall, partition, front]) {
    const { calls, fell } = asked(dust, [struck, true]), on = sent(calls), puff = rolls(calls), hole = struck[0].at
    assert.equal(fell, dust.reduce((n, d) => n + d.amount, 0))
    const all = on.reduce((n, c) => n + c.count, 0), mean = on.reduce((n, c) => n + c.count * c.vel[0], 0) / all
    assert.ok(mean > 30, `forward ${mean}`)
    for (const side of [-1, 1]) assert.ok(on.filter((c) => c.vel[2] * side > 5).reduce((n, c) => n + c.count, 0) > all * 0.2, `crumbs to side ${side}`)
    assert.ok(all > thrown(calls) * 0.3 && all < thrown(calls) * 0.7, `part of them: ${all} of ${thrown(calls)}`)
    assert.ok(thrown(calls) <= thrown(asked(dust, []).calls), 'no more crumbs than it throws now')
    assert.equal(calls.filter((c) => c[0] === 'paint').length, 0, 'nothing rises in the hole')
    for (const side of [-1, 1]) for (const face of [-1, 1]) assert.ok(puff.some((p) => (p.at[2] - hole[2]) * side > 3 && p.vel[2] * side > 2 && p.vel[0] * face > 0), `dust to side ${side}, face ${face}`)
  }
})

test('across the middle of the hole no dust starts lower than the top of the runner\'s head', () => {
  // (Every telling of each wall, its lining too. They are 20 cells tall, `at` is 10 over their soles and a puff starts within half a cell of where it is asked. It is some 2 cells
  // wide, so its rim may still come down before the head: that the player sees the head all the same is measured below, in their picture.)
  for (const b of [...BREAKS, TORN]) for (const { dust, struck } of b.answers) for (const p of rolls(asked(dust, [struck, true]).calls)) {
    const over = p.at[1] - struck[0].at[1] + 10, aside = Math.abs(p.at[2] - struck[0].at[2])
    assert.ok(aside >= 3 || over >= 20, `${b.name}: a puff ${over.toFixed(1)} over the soles, ${aside.toFixed(1)} to the side`)
  }
})

/** Tells the page's smoke of breaks, each `t` seconds after the first, and answers how many puffs each made. */
async function told(breaks: { t: number; dust: DustRow[]; struck: StruckRow[] }[]): Promise<number[]> {
  const smoke = await puffs(device, 'rgba16float'), roll = smoke.roll.bind(smoke), made: number[] = []
  let n = 0, t = 0
  smoke.roll = (...args) => { n++; roll(...args) }
  for (const b of breaks) {
    if (b.t > t) smoke.step(b.t - t)
    t = b.t; n = 0
    emitToldDustEffects(b.dust, ...withNoBodies(), { dust() {}, burst() {}, spark() {} } as never, smoke, { dust: 0 } as never, b.struck, { rupture: true })
    made.push(n)
  }
  return made
}
/** The same telling, met `on` cells further along the run and `more` of it otherwise. */
const again = (b: { dust: DustRow[]; struck: StruckRow[] }, t: number, on = 0, more: Partial<StruckRow> = {}) => ({
  t, dust: b.dust.map((d): DustRow => ({ ...d, at: [d.at[0] + on, d.at[1], d.at[2]] })), struck: b.struck.map((s): StruckRow => ({ ...s, at: [s.at[0] + on, s.at[1], s.at[2]], ...more })),
})
test('a wall told of again makes no second burst, and the next wall its own', async () => {
  assert.deepEqual(await told([again(partition, 0), again(partition, 0.016, 1), again(partition, 0.05, 3, { push: 400 }), again(partition, 0.2, 5)]), [PUFFS, 0, 0, 0])
  // The plaster and the boards behind it, as the saved run told them: one wall, 150 in all, in either order, however often.
  const [plaster, boards] = BREAKS[0].answers
  assert.deepEqual(await told([again(plaster, 0), again(boards, 0.016), again(plaster, 0.033, 1), again(boards, 0.05, 1)]), [PUFFS, 30, 0, 0])
  assert.deepEqual(await told([again(boards, 0), again(plaster, 0.016)]), [30, PUFFS])
  assert.deepEqual(await told([again(plaster, 0), again(boards, 0.016), again(plaster, 0.033, 1, { kindB: 8 })]), [PUFFS, 30, 0])
  // The other side of a passage, another runner's own hole, the same place later.
  assert.deepEqual(await told([again(partition, 0), again(partition, 0.15, 8)]), [PUFFS, PUFFS])
  assert.deepEqual(await told([again(partition, 0), again(partition, 0.016, 0, { a: 9 })]), [PUFFS, PUFFS])
  assert.deepEqual(await told([again(partition, 0), again(partition, 0.25)]), [PUFFS, PUFFS])
  // Plaster and boards told of at once are one wall as well: none of it again, and never more than 150.
  const both = again(plaster, 0), behind = again(boards, 0)
  const once: Parameters<typeof told>[0][number] = { ...both, dust: [...both.dust, ...behind.dust], struck: [...both.struck, ...behind.struck] }
  assert.deepEqual(await told([once, again(plaster, 0.016), again(boards, 0.033), again(plaster, 0.05, 1, { kindB: 8 })]), [PUFFS, 0, 0, 30])
  // The wall round the corner is another one, however near.
  assert.deepEqual(await told([again(partition, 0), again(partition, 0.05, 0, { way: [partition.struck[0].way[2], 0, -partition.struck[0].way[0]] })]), [PUFFS, PUFFS])
  // A table before a wooden wall takes none of its dust away.
  assert.deepEqual(await told([again(boards, 0, -4, { push: 120 }), again(boards, 0.05)]), [2, 30])
})

test('the first frame that shows a break shows it as old as it was made, however long that frame took', async () => {
  for (const b of BREAKS) {
    const first = async (long: number) => { let all: ReturnType<typeof drawn> = []; await play(b, 1, true, 0, (_t, now) => { all = now }, long); return all }
    const quick = await first(1 / 60), slow = await first(0.1)
    assert.ok(quick.length > 20 && Math.max(...quick.map(thick)) > 0.3)
    assert.equal(slow.length, quick.length, `${b.name}: puffs in the first frame`)
    slow.forEach((p, i) => assert.ok(Math.abs(p.age - quick[i].age) < 1e-5 && p.at.every((v, k) => Math.abs(v - quick[i].at[k]) < 1e-3), `${b.name}: puff ${i} is ${p.age} through its life and not ${quick[i].age}`))
  }
  // Only the first: what has been drawn, or was there to draw a whole frame ago, goes on with the clock.
  const smoke = await puffs(device, 'rgba16float'), view = viewAt(BREAKS[1], 0), at: P3 = [view.runner[0] + 4, 170, view.runner[2] + 9]
  const age = () => drawn(smoke, view)[0].age
  smoke.roll(at, [0, 0, 0], [1, 1, 1], 2, 0, 1, 0.9, 0.08)
  assert.ok(Math.abs(age() - 0.08) < 1e-5)
  smoke.step(0.1)
  assert.ok(Math.abs(age() - 0.18) < 1e-5)
  smoke.clear()
  smoke.roll(at, [0, 0, 0], [1, 1, 1], 2, 0, 1, 0.9, 0.08)
  smoke.step(0.1)
  smoke.step(0.1)
  assert.ok(Math.abs(age() - 0.18) < 1e-5)
})

test('the smoke is told once whom to leave seen, and only of a runner whose walls tear', () => {
  const told: (() => ArrayLike<number> | null)[] = [], smoke = { paint() {}, roll() {}, keepSeen: (soles: () => ArrayLike<number> | null) => told.push(soles) }
  const say = (strike?: { rupture: boolean; soles(): P3 }) => emitToldDustEffects(partition.dust, ...withNoBodies(), { dust() {}, burst() {}, spark() {} } as never, smoke as never, { dust: 0 } as never, partition.struck, strike)
  let at: P3 = [1, 2, 3]
  const torn = { rupture: true, soles: () => at }
  say()
  say({ rupture: false, soles: () => at })
  assert.equal(told.length, 0)
  say(torn)
  say(torn)
  assert.equal(told.length, 1)
  at = [4, 5, 6]
  assert.deepEqual(told[0](), at)
})

test('where the runner is, and how much of each puff is left, is worked out once a frame', async () => {
  const smoke = await puffs(device, 'rgba16float'), view = viewAt(BREAKS[1], 0)
  emitToldDustEffects(partition.dust, ...withNoBodies(), { dust() {}, burst() {}, spark() {} } as never, smoke, { dust: 0 } as never, partition.struck, { rupture: true })
  smoke.step(1 / 60)
  let asks = 0, looks = 0
  const now = drawn(smoke, view).length, watched = { ...view, get right() { looks++; return view.right } }
  smoke.keepSeen(() => { asks++; return view.runner })
  // (`drawn` sets its own, so this one is drawn by hand. How much of the picture they fill looks once more at each.)
  smoke.prepare(device, { depth: device, size: [1280, 720], format: 'rgba16float' } as never, watched as never)
  assert.equal(asks, 1)
  assert.ok(now > 80 && looks <= PUFFS * 2 + 12, `${looks} looks at the view for ${PUFFS} puffs`)
  // And a cleared pool still asks for them: it is told whom to leave seen once.
  smoke.clear()
  smoke.roll([view.runner[0] - 6, 164, view.runner[2]], [0, 0, 0], [1, 1, 1], 4, 0, 1, 0.9, 0.08)
  smoke.prepare(device, { depth: device, size: [1280, 720], format: 'rgba16float' } as never, view as never)
  assert.equal(asks, 2)
})

test('wood makes less dust than plaster, and a table a little puff', () => {
  const size = (push: number, kind: number) => asked(partition.dust, [[struckRow([272.2, 164.1, -21.3], push, kind)], true]).calls.filter((c) => c[0] === 'roll').reduce((n, c) => n + c[4] ** 2 * c[7], 0)
  assert.ok(size(1063, 10) < size(1063, 9) * 0.75)
  assert.ok(size(1063, 9) < size(1785, 9), 'the harder blow makes more')
  const table = rolls(asked([{ at: [466 + BASE[0], 160, -24 + BASE[2]], kind: 10, amount: 9 }], [[struckRow([313.2, 164.1, -24.5], 120, 10)], true]).calls)
  assert.equal(table.length, 2)
  assert.equal(rolls(asked(front.dust, [[struckRow([376, 164.1, -29.5], 689, 11)], true]).calls).length, 0, 'a pane of glass makes none')
})

test('never more than 120 puffs and 720 crumbs an answer', () => {
  const torn = TORN.answers[0]
  const many = Array.from({ length: 6 }, (_, i) => struckRow([272.2, 164.1, -21.3 + i], 1000 + i, i % 2 ? 9 : 10))
  for (const [dust, struck] of [[torn.dust, torn.struck], [[...torn.dust, ...wall.dust, ...front.dust], [...wall.struck, ...torn.struck, ...front.struck]], [torn.dust, many]] as [DustRow[], StruckRow[]][]) {
    const { calls } = asked(dust, [struck, true])
    assert.ok(rolls(calls).length <= PUFFS, `${rolls(calls).length} puffs`)
    assert.ok(thrown(calls) <= CRUMBS, `${thrown(calls)} crumbs`)
  }
  assert.ok(thrown(asked(torn.dust, []).calls) > CRUMBS * 2, 'the cap is what holds it')
})

test('however small its rows, a torn wall throws what it may: 720 crumbs and hardly less', async () => {
  for (const [rows, amount] of [[250, 2], [1000, 1], [40, 9], [12, 60]]) for (const kind of [9, 10]) {
    const dust: DustRow[] = Array.from({ length: rows }, (_, i) => ({ at: [BASE[0] + 274, 155 + (i % 20), BASE[2] - 21.3 + (i % 17) - 8], kind, amount }))
    const { calls } = asked(dust, [partition.struck, true]), all = thrown(calls), on = sent(calls).reduce((n, c) => n + c.count, 0)
    const most = Math.min(CRUMBS, thrown(asked(dust, []).calls))
    assert.ok(all <= CRUMBS && all > most - 12, `${rows} rows of ${amount}, kind ${kind}: ${all} of ${most}`)
    assert.ok(Math.abs(on - all / 2) < 12, `${on} of ${all} on with the runner`)
    // And so many the page's own debris makes of it.
    const debris = await crumbs(device, 'rgba16float')
    emitToldDustEffects(dust, ...withNoBodies(), debris, { paint() {}, roll() {} } as never, { dust: 0 } as never, partition.struck, { rupture: true })
    assert.equal(debris.live, all)
  }
})

test('a row of dust is of the nearer of two breaks', () => {
  const at = partition.struck[0].at, table = struckRow([at[0] - BASE[0] + 7, at[1], at[2] - BASE[2]], 120, 10)
  const wallRows = partition.dust, tableRows: DustRow[] = [-4, 0, 4].map((z) => ({ at: [at[0] + 11, at[1] - 4, at[2] + z], kind: 10, amount: 9 }))
  for (const struck of [[partition.struck[0], table], [table, partition.struck[0]]]) {
    const both = rolls(asked([...wallRows, ...tableRows], [struck, true]).calls), key = (r: { at: P3 }) => r.at.map((v) => v.toFixed(3)).join()
    const alone = [...rolls(asked(wallRows, [[partition.struck[0]], true]).calls), ...rolls(asked(tableRows, [[table], true]).calls)]
    // (The wall gives up its last pair for it: more than `PUFFS` there never are.)
    assert.equal(both.length, Math.min(PUFFS, alone.length))
    assert.ok(both.every((r) => alone.some((a) => key(a) === key(r))), 'each makes the dust it makes by itself')
    assert.equal(both.filter((r) => r.at[0] > at[0] + 7).filter((r) => rolls(asked(tableRows, [[table], true]).calls).some((a) => key(a) === key(r))).length, 2, 'the table has its own')
  }
})

test('two breaks in one answer share the puffs, each in pairs to both sides', () => {
  const far = struckRow([272.2, 164.1, 28.7], 1000, 9), near = partition.struck[0]
  const rows = [...partition.dust, ...partition.dust.map((d): DustRow => ({ ...d, at: [d.at[0], d.at[1], d.at[2] + 50] }))]
  const puff = rolls(asked(rows, [[near, far], true]).calls)
  assert.equal(puff.length, PUFFS)
  for (const h of [near, far]) {
    const of = puff.filter((p) => Math.abs(p.at[2] - h.at[2]) < 25), left = of.filter((p) => p.at[2] < h.at[2]).length
    assert.equal(of.length, PUFFS / 2)
    assert.equal(left, of.length / 2)
  }
  // An odd break out of three still has both its sides.
  const third = struckRow([272.2, 164.1, 78.7], 900, 9), three = rolls(asked(rows, [[near, far, third], true]).calls)
  for (const h of [near, far, third]) { const of = three.filter((p) => Math.abs(p.at[2] - h.at[2]) < 25); assert.ok(of.length >= 4); assert.equal(of.filter((p) => p.at[2] < h.at[2]).length, of.length / 2) }
})

test('a blow that broke nothing, a car, a thing that is not the world and a row from an old server add nothing', () => {
  const { dust, struck } = partition, was = asked(dust, [])
  for (const more of [{ flags: 9 }, { flags: 5 }, { flags: 12 }, { b: 7 }, { way: [0, 0, 0] as P3 }, { push: 0 }]) assert.deepEqual(asked(dust, [[{ ...struck[0], ...more }], true]), was, JSON.stringify(more))
  assert.equal(asked([], [[{ ...struck[0], flags: 9 }], true]).calls.length, 0)
  // Dust of something else in the same answer stays as it was.
  const far: DustRow = { at: [dust[0].at[0], dust[0].at[1], dust[0].at[2] + 60], kind: 9, amount: 9 }
  assert.deepEqual(asked([...dust, far], [struck, true]).calls.slice(-2), asked([far], []).calls)
})

test('turned a quarter round, the effects are turned with it', () => {
  const turn = (v: P3, about: P3 = [0, 0, 0]): P3 => [about[0] - (v[2] - about[2]), v[1], about[2] + (v[0] - about[0])]
  const at = partition.struck[0].at
  const a = asked(partition.dust, [partition.struck, true]).calls
  const b = asked(partition.dust.map((d) => ({ ...d, at: turn(d.at, at) })), [partition.struck.map((s) => ({ ...s, way: turn(s.way) })), true]).calls
  assert.ok(rolls(a).length && sent(a).length)
  assert.equal(a.length, b.length)
  const near = (p: P3, q: P3) => p.every((v, i) => Math.abs(v - q[i]) < 1e-6)
  a.forEach((c, i) => {
    assert.ok(near(turn(c[1], at), b[i][1]), `place of ${c[0]} ${i}`)
    if (c[0] === 'roll') assert.ok(near(turn(c[2]), b[i][2]), `speed of puff ${i}`)
    if (c[0] === 'burst' && c[9]) assert.ok(near(turn(c[9]), b[i][9]), `speed of crumbs ${i}`)
  })
})

test('the page\'s debris sends the crumbs the way it is asked, and its smoke makes none while the world stands still', async () => {
  const debris = await crumbs(device, 'rgba16float'), smoke = await puffs(device, 'rgba16float')
  const before = debris.live
  const still = seeded(1, () => made(debris, () => debris.burst([0, 9, 0], 1, 40, [1, 1, 1], 0.3, 2, 0.5, false)))
  const on = seeded(1, () => made(debris, () => debris.burst([0, 9, 0], 1, 40, [1, 1, 1], 0.3, 2, 0.5, false, [50, 3, -20])))
  assert.equal(debris.live - before, 80)
  assert.equal(still.length, 40)
  on.forEach((c, i) => {
    assert.ok([0, 1, 2].every((k) => Math.abs(c.at[k] - still[i].at[k]) < 1e-4), `crumb ${i} starts where it did`)
    assert.ok([50, 3, -20].every((v, k) => Math.abs(c.vel[k] - still[i].vel[k] - v) < 1e-3), `crumb ${i} goes ${c.vel} and not ${still[i].vel}`)
  })
  smoke.setRate(0)
  smoke.roll([0, 2, 0], [10, 0, 0], [1, 1, 1], 3, 5, 1, 0.5)
  smoke.step(1 / 60)
  assert.equal(smoke.live, 0)
})

const AT = [0.1, 0.2, 0.35, 0.5, 0.8, 1]
const pc = (v: number): string => `${Math.round(v * 100)}%`
/** Plays a break with eight throws of the dice and answers what was worst, and what of it is out of bounds. */
async function clears(b: Break): Promise<string[]> {
  const worst = AT.map(() => ({ runner: 0, head: 0, way: 0, wayLost: 0 })), square = !b.slant && !b.turned
  let lens = 0, most = 0, rolledLow = 0, last = 0, seen = 0
  for (let seed = 1; seed <= 8; seed++) await play(b, seed, true, 1.4, (t, now, view) => {
    most = Math.max(most, now.length)
    for (const p of now) if (Math.hypot(p.at[0] - view.eye[0], p.at[1] - view.eye[1], p.at[2] - view.eye[2]) < p.r) lens = Math.max(lens, thick(p))
    if (now.some((p) => thick(p) > 0.02)) last = Math.max(last, t)
    if (Math.abs(t - 0.1) < 1e-6) { seen = Math.max(...now.map(thick)) }
    if (Math.abs(t - 1) < 1e-6) rolledLow = Math.max(rolledLow, ...now.filter((p) => thick(p) > 0.02).map((p) => p.at[1] - (b.answers[0].struck[0].at[1] - 10)))
    AT.forEach((at, i) => {
      if (Math.abs(t - Math.round(at * 60) / 60) > 1e-6) return
      const route = routePlaces(b, view)
      // (From before a wall at a slant, or out to the side of it, little of the way is seen through the hole.)
      assert.ok(route.length > (at >= 0.35 || square ? 150 : -1), `${b.name}: ${route.length} places of the way ahead are seen at ${at} s`)
      const w = covered(now, view, route), m = worst[i]
      m.runner = Math.max(m.runner, overRunner(now, view)); m.head = Math.max(m.head, overHead(now, view).lost); m.way = Math.max(m.way, w.mean); m.wayLost = Math.max(m.wayLost, w.lost)
    })
  })
  console.log(`${b.name}: ${most} puffs at most, lens ${pc(lens)}, last seen ${last.toFixed(2)} s; of the runner's chest and head (and the share of the head hidden by over a quarter) / the way ahead (and the share of it hidden by over a quarter)`)
  console.log(AT.map((at, i) => `  ${at.toFixed(2)} s  ${pc(worst[i].runner)} (${pc(worst[i].head)})  ${pc(worst[i].way)} (${pc(worst[i].wayLost)})`).join('\n'))
  const failed: string[] = [], want = (ok: boolean, what: string) => { if (!ok) failed.push(`${b.name}: ${what}`) }
  want(seen > 0.3, `no dust to see at a tenth of a second (${seen})`)
  want(lens <= 0.05, `a puff of ${pc(lens)} over the lens`)
  AT.forEach((at, i) => {
    const m = worst[i], way = Math.max(m.way, m.wayLost)
    want(m.runner <= 0.2, `${pc(m.runner)} of their chest and head hidden at ${at} s`)
    want(m.head <= 0.1, `${pc(m.head)} of their head hidden by over a quarter at ${at} s`)
    // (For a third of a second the cloud stands round the hole, and who comes at a slant sees the way through it.)
    if (at >= 0.35 || square) want(way <= (at >= 0.5 ? 0.1 : 0.35), `${pc(way)} of the way hidden at ${at} s`)
  })
  // (Wood leaves no haze.)
  want(last > (b.name.startsWith('shopfront') ? 0.45 : 1) && last < 1.35, `gone at ${last} s`)
  want(rolledLow < 5, `the haze is ${rolledLow} cells over the floor at a second`)
  return failed
}
const ALL = [...BREAKS, TORN]
test('it clears in time to steer, and never lies over the lens', async () => {
  const failed: string[] = []
  for (const b of ALL) failed.push(...await clears(b))
  assert.deepEqual(failed, [])
})
// What the core tells is how the wall faces, and not how they ran.
test('so it does for a runner who meets the wall at 40 degrees, to either side', async () => {
  const failed: string[] = []
  for (const b of ALL) for (const by of [-40, 40]) failed.push(...await clears(slanted(b, by)))
  assert.deepEqual(failed, [])
})
test('and for one who turns 25 degrees right after it, to either side', async () => {
  const failed: string[] = []
  for (const b of ALL) for (const by of [-25, 25]) failed.push(...await clears(steered(b, by)))
  assert.deepEqual(failed, [])
})

/** Of each side of the torn rim and of its top, the share with dust that is plain to see, at least; and how far (L*) its light and dark parts are apart, on one background: a step of 5 is plain to see. */
const SIDES = 0.4, ONE_SIDE = 0.2, TOP = 0.1, FORM = 5
/** Of the dust that hides over a third of what is behind it, the share that is the work of one puff alone, at most; and the longest bare stretch of the torn edge (cells), while it bursts. */
const BALLS = 0.42, BARE = 5
test('a still of the first fifth of a second shows a cloud round the whole rim, in the sun and in a room, no puff by itself, and the runner in the clear middle of it', async () => {
  const failed: string[] = []
  for (const b of BREAKS.slice(0, 2).map(filmed)) {
    const shots: Record<string, Burst[]> = { 0: [], 0.07: [], 0.13: [], 0.2: [], 0.3: [], 0.35: [], 0.6: [] }
    for (let seed = 1; seed <= 4; seed++) await play(b, seed, true, 0.61, (t, now, view) => {
      const at = Object.keys(shots).find((k) => Math.abs(t - Math.round(+k * 60) / 60) < 1e-6)
      if (at) shots[at].push(burst(picture(now, view, b, 160), view))
    })
    for (const at of Object.keys(shots).sort((p, q) => +p - +q)) {
      const all = shots[at], name = `${b.name}, ${at} s`, want = (ok: boolean, what: string) => { if (!ok) failed.push(`${name}: ${what}`) }
      const mean = (k: keyof Burst) => all.reduce((n, m) => n + m[k], 0) / all.length, most = (k: keyof Burst) => Math.max(...all.map((m) => m[k]).filter((v) => !Number.isNaN(v)), 0)
      console.log(`${name}: dust to see left ${pc(mean('left'))}, right ${pc(mean('right'))}, over the top ${pc(mean('top'))}, its light and dark ${mean('form').toFixed(1)} L* apart (${mean('mixed').toFixed(1)} with what is behind it); hidden of chest and head ${pc(most('runner'))}, of the gap ${pc(most('gap'))}, of the picture ${pc(most('all'))}; one puff alone ${pc(mean('balls'))}, longest bare stretch ${mean('bare').toFixed(1)}`)
      if (+at <= 0.2) {
        want((mean('left') + mean('right')) / 2 >= SIDES, `${pc((mean('left') + mean('right')) / 2)} of the sides have dust`)
        want(Math.min(mean('left'), mean('right')) >= ONE_SIDE, `${pc(Math.min(mean('left'), mean('right')))} of one side has dust`)
        want(mean('top') >= TOP, `${pc(mean('top'))} of the top has dust`)
        want(mean('balls') <= BALLS, `${pc(mean('balls'))} of the dust is single puffs`)
        // (Later the eye is so near that it sees only parts of the edge.)
        if (+at < 0.1) want(mean('bare') <= BARE, `${mean('bare').toFixed(1)} cells of the edge in a row have none`)
        want(mean('form') >= FORM, `light and dark are ${mean('form').toFixed(1)} apart`)
      }
      want(most('runner') <= 0.2, `${pc(most('runner'))} of chest and head hidden`)
      want(most('gap') <= 0.25, `${pc(most('gap'))} of the gap hidden`)
      want(most('all') <= 0.75, `${pc(most('all'))} of the picture hidden`)
      if (at === '0.35') want(mean('all') >= 0.1, `${pc(mean('all'))} of the picture left as the eye goes through`)
      if (at === '0.6') want(most('all') <= 0.03, `${pc(most('all'))} of the picture still hidden`)
    }
  }
  assert.deepEqual(failed, [])
})
test('a cloud of one shade has no light and dark, whatever stands behind it', async () => {
  for (const b of BREAKS.slice(0, 2).map(filmed)) await play(b, 1, true, 0, (_t, now, view) => {
    const flat = burst(picture(now, view, b, 160, b.depth < 100 ? [1, 0.95, 0.85] : [0.16, 0.17, 0.2]), view)
    assert.ok(flat.left > 0.2 && flat.form < 1, `${b.name}: ${flat.form}`)
    assert.ok(flat.mixed > FORM, `${b.name}: with the wall and the hole behind it ${flat.mixed} would be read as its own`)
  })
})
test('from inside the hole some is in view, and half a second on next to none', async () => {
  for (const b of BREAKS.slice(0, 2)) for (let seed = 1; seed <= 4; seed++) await play(b, seed, true, 0.51, (t, now, view) => {
    const floor = b.answers[0].struck[0].at[1] - 10
    if (Math.abs(t - 0.35) < 1e-6) assert.ok(inView(now, view, floor) >= 0.1, `${b.name}: ${inView(now, view, floor)} of the picture at 0.35 s`)
    if (Math.abs(t - 0.5) < 1e-6) assert.ok(inView(now, view, floor) <= 0.05, `${b.name}: ${inView(now, view, floor)} of the picture at 0.5 s`)
  })
})

test('a puff before the chest or head of the runner is not drawn, and one beside or behind them is', () => {
  // (The runner 20 cells off, their soles 20 under the eye; the puff halfway.)
  const left = (right: number, up: number, deep = 10) => besideRunner(right, up, deep, 0, -20, 20, 5)
  assert.equal(left(0, -3), 0)
  assert.equal(left(2, -3), 0)
  assert.equal(left(7, -3), 1)
  assert.equal(left(0, 5), 1)
  assert.equal(left(0, -3, 20), 1)
  assert.ok(left(4.2, -3) > 0 && left(4.2, -3) < 1)
})

test('the clearing check sees a cloud that stays in the hole', async () => {
  const b = BREAKS[1], smoke = await puffs(device, 'rgba16float'), view = viewAt(b, 0.5)
  for (let i = 0; i < 6; i++) smoke.roll([view.runner[0] - 6, 158 + i * 2, view.runner[2] + (i % 2) * 2], [0, 0, 0], [0.8, 0.8, 0.8], 5, 5, 2, 0.6)
  for (let i = 0; i < 30; i++) smoke.step(1 / 60)
  assert.ok(covered(drawn(smoke, view, false), view, runnerPlaces(view)).lost > 0.35)
  // And the page leaves them seen in it.
  assert.ok(overRunner(drawn(smoke, view), view) < 0.1)
})
