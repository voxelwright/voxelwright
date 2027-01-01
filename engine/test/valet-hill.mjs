// A car by valet in the middle of a steep block (#2496): it comes beside whoever asked, stands along the slope and stays
// there. Four hills of a surveyed street (one tile of a release made here), the page's own search for a place
// (page/summon.ts) and the real core: alone, as a page sets a car down, and in a shared world, by a real server on that
// release. And what the player is told of where it stands (#3216). No page is drawn, no GPU.
//
//   node test/valet-hill.mjs
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from './kit.mjs'
import { createLab, loadCar, openCore, rotate } from './lib/drive-lab.ts'
import { enterRank } from '../page/hud-enter.ts'
import { setHuskStreet } from '../page/husk-car.ts'
import { createCarSummon, lookOf, summonKey } from '../page/summon.ts'
import { LIVING, LOG, STATE } from '../serve/protocol.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); return !!ok }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// ── The hills: a tile of 250 m with a street along x on each, 100 m of slope between two level ends ──
const [X0, Z0, WIDE] = [500_000, 675_000, 2500], FOOT = 700, TOP = 1700, ROAD = 60
const HILLS = [{ grade: 0.18, z: 300 }, { grade: 0.25, z: 950 }, { grade: 0.3, z: 1600 }, { grade: 0.4, z: 2250 }]
const hillAt = (z) => HILLS.reduce((a, b) => (Math.abs(b.z - z) < Math.abs(a.z - z) ? b : a))
const height = (x, z) => 100 + hillAt(z).grade * Math.min(TOP - FOOT, Math.max(0, x - FOOT))
function tile() {
  const [ground, top] = [251, 501], heights = (n) => Int16Array.from({ length: n * n }, (_, i) => Math.round(height((i % n) * WIDE / (n - 1), Math.floor(i / n) * WIDE / (n - 1))))
  const paved = Uint8Array.from({ length: top * top }, (_, i) => { const z = Math.floor(i / top) * 5; return Math.abs(z - hillAt(z).z) > ROAD ? 1 : 0 })
  return Buffer.concat([Int32Array.of(0x3159_4142, X0, Z0, WIDE, 10, ground, X0, Z0, 5, top, X0, Z0, 0, 0, 0, 0), heights(ground), heights(top), paved, new Uint8Array(top * top)].map((a) => Buffer.from(a.buffer)))
}
/** The streets as the page knows them, a line down the middle of each. */
const ways = async () => [{ ways: HILLS.map(({ z }) => ({ line: [[X0 + 50, Z0 + z], [X0 + FOOT, Z0 + z], [X0 + TOP, Z0 + z], [X0 + WIDE - 50, Z0 + z]] })) }]

const lab = createLab(openCore(), []), { core } = lab, bay = tile()
core.bay_begin()
const room = core.bay_room(bay.length) // (Which may grow the memory, so it is looked at after.)
new Uint8Array(core.memory.buffer, room, bay.length).set(bay)
if (!(core.bay_load() > 0)) throw Error('the core does not read the tile')

const car = loadCar('saloon'), size = car.size
const making = { name: car.name, husk: { id: car.id }, cells: car.cells, size, motor: car.motor }
setHuskStreet({ sculptedModels: [car.id], knowsModel: () => true, hasFullPackReady: () => true })
/** The page's valet, for someone who stands at (x, z). */
const summoner = (x, z, alive, more) => createCarSummon({ land: core, alive, origin: () => ({ x, z, yaw: 0 }), street: () => null, ways, hud: { notice: () => {} }, loadFleetCar: async () => making, ...more })
const far = (a, x, z) => Math.hypot(a[0] - x, a[2] - z) / 10
/** How a car stands on the road of its hill: how far the slope of its floor is from the street's (degrees), and how high its floor is over the road, front and back (cells). */
function stands(at, rot, com) {
  const on = (u) => { const p = rotate(rot, [u, -com[1], 0]).map((v, a) => v + at[a]); return p[1] - height(p[0] - X0, p[2] - Z0) - 1 }
  const front = rotate(rot, [1, 0, 0]), slope = Math.atan2(front[1], Math.hypot(front[0], front[2])) * 180 / Math.PI
  const ends = [on(size[0] * 0.35), on(-size[0] * 0.35)], road = Math.atan(hillAt(at[2] - Z0).grade) * 180 / Math.PI
  return { off: Math.abs(Math.abs(slope) - road), gap: Math.abs(ends[0] - ends[1]), ends }
}
const lying = (s) => s.off < 2.5 && s.gap < 1.5 && Math.min(...s.ends) > -0.5 && Math.max(...s.ends) < 5

// ── Alone ──
/** Someone at `x` along a hill has their car brought, in this core, and it stands there 10 s. */
async function alone(hill, x, more) {
  const [px, pz] = [X0 + x, Z0 + hill.z + 45], things = []
  const state = (t) => lab.get(t.id)
  const alive = {
    things, riding: null,
    where: (t) => { const s = state(t); return s && { at: s.pos, rot: s.rot, front: rotate(s.rot, [1, 0, 0]), com: s.middle.map((v, a) => v - t.low[a]) } },
    spawn: (data) => { const t = { ...data, id: lab.spawn({ ...car, size: data.size }, data.low), alive: true }; things.push(t); return t },
    place: (t, at, rot) => { core.living_place(t.id, ...at, ...rot); Object.assign(state(t), { pos: [...at], rot: [...rot] }) },
    vanish: (t) => { t.alive = false; core.living_vanish(t.id) },
  }
  const thing = await summoner(px, pz, alive, more).summon({ model: car.id, color: 'Red' })
  if (!thing) return null
  const from = [...state(thing).pos], damage = () => [...new Int32Array(core.memory.buffer, core.living_damage_ptr(), core.living_damage_get(thing.id))].join()
  const whole = damage()
  let moved = 0
  for (let i = 0; i < 600; i++) { lab.advance(); const p = state(thing).pos; moved = Math.max(moved, Math.hypot(...p.map((v, a) => v - from[a])) / 10) }
  const now = state(thing), got = { at: from, away: far(from, px, pz), moved, hurt: damage() !== whole || !!now.wear || !!now.wrecked, ...stands(now.pos, now.rot, alive.where(thing).com) }
  alive.vanish(thing); lab.advance()
  return got
}
const said = (g) => (g ? `${g.away.toFixed(1)} m off, moved ${g.moved.toFixed(2)} m in 10 s, ${g.off.toFixed(1)}° off the slope, its ends ${g.ends.map((v) => (v * 10).toFixed(0)).join(' and ')} cm over the road${g.hurt ? ', damaged' : ''}` : 'none came')
const good = (g) => !!g && g.away < 15 && g.moved < 0.5 && !g.hurt && lying(g)
console.log('alone')
for (const hill of HILLS) for (const [how, more] of [['', {}], [', where no road is known', { ways: undefined }]]) {
  const g = await alone(hill, 1200, more)
  check(good(g), `${hill.grade * 100}%${how}: ${said(g)}`)
}
{
  const near = await alone(HILLS[2], TOP - 90), level = await alone(HILLS[2], 300)
  check(near && near.at[0] - X0 > TOP - 25 && near.away < 15, `9 m from the top of the block the flatter place there is taken before the slope (${near?.away.toFixed(1)} m off, ${near && ((near.at[0] - X0 - TOP) / 10).toFixed(1)} m past the edge)`)
  check(level && level.away < 15 && level.moved < 0.1 && Math.abs(level.ends[0] - level.ends[1]) < 0.3, `on the level street it stands level (${level?.away.toFixed(1)} m off, moved ${level?.moved.toFixed(2)} m)`)
}

// ── What the player is told of it (#3216) ──
// The car lands a few metres off, where its mark on the small map lies under the player's own, and a street car of the
// same model and paint may stand nearer. So the notice says which way it is from how the player looks now, and goes on
// until they have got to it; and beside another car like it, it does not read as it does beside the one delivered.
console.log('what the player is told')
/** The ways of a camera turned `yaw` and `pitch` (radians) with a lens of `fov` degrees from top to bottom, as the page's `View` has them. */
const frameOf = (yaw, pitch, fov) => {
  const [s, c, sp, cp] = [Math.sin(yaw), Math.cos(yaw), Math.sin(pitch), Math.cos(pitch)]
  return { forward: [s * cp, sp, -c * cp], right: [c, 0, s], up: [-s * sp, cp, c * sp], tanHalf: Math.tan(fov * Math.PI / 360) }
}
/** A car brought on the level street to someone looking along `yaw`; `read` is the notice on screen after a frame, as the player stands and looks then. */
async function told(yaw, more = {}) {
  const me = { x: X0 + 300, z: Z0 + HILLS[0].z + 45, yaw, back: 0, aside: 0, up: 17, pitch: 0, fov: 70, aspect: 16 / 9 }, shown = [], was = performance.now
  let now = was.call(performance)
  performance.now = () => now
  const alive = {
    things: [], riding: null, aboard: [],
    company: () => alive.aboard,
    // What F is for, by the prompt's own rule (page/hud-enter.ts).
    get near() { let best = null, least = Infinity; for (const t of alive.things) { const rank = t.alive ? enterRank([me.x, t.at[1], me.z], Math.sin(me.yaw), -Math.cos(me.yaw), { x: t.at[0], y: t.at[1], z: t.at[2], fx: 1, fz: 0, halfLong: size[0] / 2, halfWide: size[2] / 2 }) : null; if (rank !== null && rank < least) { least = rank; best = t } } return best },
    asked: 0,
    where: (t) => { alive.asked++; return t.lost ? null : { at: t.at, rot: [0, 0, 0, 1], front: [1, 0, 0] } },
    spawn: async (data) => { const s = data.spots?.[0], t = { ...data, id: 41 + alive.things.length, alive: true, at: s ? [s.x, s.y, s.z] : [...data.low] }; alive.things.push(t); return t },
    place: (t, at) => { t.at = [...at] }, vanish: (t) => { t.alive = false },
  }
  const valet = createCarSummon({
    land: core, alive, street: () => null, ways, loadFleetCar: async () => making,
    // The camera as the game has it: `back` of the player, `aside` of them, to the right, and `up` from the street (cells).
    origin: () => ({ ...me }), eye: () => lookOf({ eye: [me.x - Math.sin(me.yaw) * me.back + Math.cos(me.yaw) * me.aside, (alive.things[0]?.at[1] ?? 0) + me.up, me.z + Math.cos(me.yaw) * me.back + Math.sin(me.yaw) * me.aside], ...frameOf(me.yaw, me.pitch, me.fov) }, me.aspect),
    hud: { notice: (text, ms = 4000, icon, how) => { const n = { text, until: now + ms, said: [text], end: () => { if (n.over) return; n.over = true; n.until = -1; how?.ended?.() } }; shown.push(n); return Object.assign(n.end, { say: (next) => { if (next !== n.text) n.said.push(n.text = next) } }) } }, ...more,
  })
  const thing = await valet.summon({ model: car.id, color: 'Red' })
  return {
    me, thing, alive, valet, said: () => shown.at(-1).said.length, end: () => { performance.now = was },
    /** Another car of the same model and paint, made as any car is. */
    twin: async (x, z) => { const t = await alive.spawn({ ...making, low: [0, 0, 0] }); t.at = [x, thing.at[1], z]; return t }, shown,
    to: () => Math.atan2(thing.at[0] - me.x, -(thing.at[2] - me.z)),
    read(seconds = 0.5) { for (let i = 0; i < seconds * 60; i++) { now += 1000 / 60; for (const n of shown) if (n.until <= now) n.end(); valet.sync() } return shown.filter((n) => n.until > now).map((n) => n.text).join(' | ') },
  }
}
for (const [how, more] of [['alone', {}], ['in a shared world', { shared: true }]]) {
  const t = await told(0, more)
  try {
    const way = t.to(), sides = [0, Math.PI / 2, Math.PI, -Math.PI / 2].map((off) => { t.me.yaw = way - off; return t.read() })
    check(sides.every((s) => /^(Your|This is your) Marconi 3\b/.test(s)), `${how}: for the first seconds a notice tells of it (${JSON.stringify(sides[0])})`)
    Object.assign(t.me, { z: t.thing.at[2] + 120, x: t.thing.at[0] })
    const exact = [0, 20, -20, 90, 180, -90].map((d) => { t.me.yaw = t.to() - d * Math.PI / 180; return t.read() })
    check(exact.join('|') === ['straight ahead', 'ahead, to the right', 'ahead, to the left', 'on your right', 'behind you', 'on your left'].map((w) => `Your Marconi 3 is ${w}`).join('|'), `${how}: it says where the car is from the way they look (${exact.join(' | ')})`)
    t.me.yaw = way + Math.PI
    check(t.read(6) !== '', `${how}: 8 s on, the car behind them and not yet reached, they are still told`)
    // A metre from its side, looking at it; then as near a car just like it, 12 m further along the street.
    const [x, , z] = t.thing.at, beside = (cx) => { Object.assign(t.me, { x: cx, z: z + size[2] / 2 + 10, yaw: 0 }); return t.read() }
    await t.twin(x + 120, z)
    const own = beside(x), twin = beside(x + 120), hers = t.alive.near !== t.thing && !!t.alive.near
    check(hers && own === 'This is your Marconi 3: press F' && twin === 'Your Marconi 3 is on your left', `${how}: beside the one delivered it says so, and beside another like it, with F for that one, where theirs is (${JSON.stringify(own)}, ${JSON.stringify(twin)})`)
    t.alive.riding = t.thing
    check(t.read() === '', `${how}: once they are in it nothing is said`)
  } finally { t.end() }
  /** One car brought and then something happening to it or to them: what is on screen after. */
  const after = async (act, seconds = 0.5) => { const t = await told(0, more); try { await act(t); return t.read(seconds) } finally { t.end() } }
  const ended = {
    'it is destroyed': (t) => { t.thing.alive = false }, 'it is wrecked': (t) => { t.thing.state = { wrecked: true } },
    'someone else has its wheel': (t) => { t.alive.aboard = [{ seat: 'driver', name: 'Bram' }] }, 'it is driven off': (t) => { t.thing.at[0] += 120 },
    'it is sent away': (t) => t.valet.clear(),
  }
  const kept = []
  for (const [what, act] of Object.entries(ended)) if (await after(act) !== '') kept.push(what)
  check(kept.length === 0, `${how}: it ends when ${Object.keys(ended).join(', ')} (${kept.join(', ') || 'none'} left it up)`)
  const walked = await told(0, more)
  try {
    walked.me.x += 400
    const [at19, at21, at40] = [walked.read(19), walked.read(2), walked.read(19)]
    check(at19 !== '' && at21 === '' && at40 === '', `${how}: walked away from, it is up for 19 s, gone at 21 s and does not come back`)
  } finally { walked.end() }
  const between = await told(0, more)
  try {
    // Between the two, a metre from each: F goes over to the other in the frame they turn to it, and so does the notice.
    const [x, , z] = between.thing.at, other = await between.twin(x, z + size[2] + 20)
    Object.assign(between.me, { x, z: z + size[2] / 2 + 10, yaw: 0 })
    const own = between.read(1 / 60)
    between.me.yaw = Math.PI
    const then = between.read(1 / 60)
    check(own === 'This is your Marconi 3: press F' && between.alive.near === other && then === 'Your Marconi 3 is behind you', `${how}: between two alike, turned from theirs to the other, it stops saying it is theirs in that frame (${JSON.stringify(then)})`)
    // A body swapped for another has no place for a moment: the last one's is not said for it.
    between.me.z += 100; between.read(1 / 60); between.thing.lost = true
    const nowhere = between.read(1 / 60)
    between.thing.lost = false; between.me.yaw = 0
    check(nowhere === 'Your Marconi 3 is nearby' && between.read(1 / 60) === 'Your Marconi 3 is straight ahead', `${how}: with no place known for it, it is nearby and no way is said (${JSON.stringify(nowhere)})`)
    between.read(21)
    const asked = between.alive.asked
    between.read(10)
    check(between.alive.asked === asked, `${how}: once its time is over nothing is asked of the car any more (${between.alive.asked - asked} times in 600 frames)`)
  } finally { between.end() }
  const again = await told(0, more)
  try {
    again.read(1)
    const second = await again.valet.summon({ model: car.id, color: 'Blue' })
    check(!!second && second !== again.thing && again.read().split(' | ').length === 1, `${how}: sent for again, one notice, of the new car`)
    // (The first one's end, come late, is not the second's.)
    again.shown[0].over = false; again.shown[0].end()
    again.me.z += 100
    const were = again.read(1 / 60); again.me.yaw += Math.PI
    check(again.read(1 / 60) !== were, `${how}: the end of an old notice leaves the new one at work`)
  } finally { again.end() }
}
{
  // The words keep to a quarter until they have turned ten degrees past its edge, so they do not flicker there.
  const t = await told(0)
  try {
    // (Out of reach of it, where the way is what it says.)
    t.me.z += 40; t.me.yaw = t.to() - 40 * Math.PI / 180; t.read()
    const was = t.said()
    for (let i = 0; i < 40; i++) { t.me.yaw = t.to() - (45 + (i % 2 ? 8 : -8)) * Math.PI / 180; t.read(1 / 60) }
    const still = t.said() - was
    t.me.yaw = t.to() - 57 * Math.PI / 180; t.read(1 / 60)
    check(still === 0 && t.said() === was + 1, `looking to and fro over the edge of a quarter changes nothing (${still} times), and 12 degrees past it once`)
  } finally { t.end() }
}
// Only beside the car delivered is a key named: F, the pad's button and the wheel get into the car they are offered for, and
// with that another one, "press F" in this line put the player in the wrong car (#3216).
for (const [how, more] of [['alone', {}], ['in a shared world', { shared: true }]]) {
  const t = await told(0, more), media = globalThis.matchMedia, page = globalThis.document
  try {
    const [x, , z] = t.thing.at, KEY = /press|tap|wheel|look at|△|\bF\b|:/
    const twin = await t.twin(x + 120, z), other = await t.twin(x - 120, z)
    other.name = 'Pious'
    const INPUTS = { 'the keyboard': [false, '', 'press F'], 'a pad': [false, 'pad', 'press △ / Y'], 'a pad on a touch screen': [true, 'pad', 'press △ / Y'], touch: [true, 'touch', 'tap the wheel'] }
    const wrong = [], own = []
    for (const [input, [coarse, last, key]] of Object.entries(INPUTS)) {
      globalThis.matchMedia = () => ({ matches: coarse }); globalThis.document = { documentElement: { dataset: { input: last } } }
      for (const [what, near, cx, dz] of [['a twin', twin, x + 120, 10], ['another car', other, x - 120, 10], ['none', null, x, 100]]) for (const yaw of [0, 0.4, -0.4]) {
        Object.assign(t.me, { x: cx, z: z + size[2] / 2 + dz, yaw })
        const words = t.read(1 / 60)
        if (t.alive.near !== near) wrong.push(`${what} is not what F is for`)
        if (!words.startsWith('Your Marconi 3 is ') || KEY.test(words)) wrong.push(`${input}, F for ${what}: ${JSON.stringify(words)}`)
      }
      Object.assign(t.me, { x, z: z + size[2] / 2 + 10, yaw: 0 })
      const words = t.read(1 / 60)
      own.push(words)
      if (t.alive.near !== t.thing || words !== `This is your Marconi 3: ${key}`) wrong.push(`${input}, F for it: ${JSON.stringify(words)}`)
    }
    check(wrong.length === 0, `${how}: with F for a twin, another car or none no key is named, and for the one delivered it is (${wrong[0] ? `${wrong.length} wrong, ${wrong[0]}` : own.map((w) => w.split(': ')[1]).join('; ')})`)
  } finally { globalThis.matchMedia = media; globalThis.document = page; t.end() }
}
// Several cars like it in view at once, as on a street of San Francisco (#3216): turning slowly across them all, `straight
// ahead` is said of the one delivered only, by where it is in the picture and not by where it is from the feet.
console.log('among others like it')
{
  const ROWS = {
    'nose to tail along the kerb, 15.5 m off': { at: 155, gap: [60, 0] }, 'the same, 5 m off': { at: 50, gap: [60, 0] }, 'the same, 10 m off': { at: 100, gap: [60, 0] },
    'side by side in bays, 15.5 m off': { at: 155, gap: [27, 0], end: true }, 'the same, 7 m off': { at: 70, gap: [27, 0], end: true }, 'the same, 21 m off': { at: 210, gap: [27, 0], end: true },
    // (Too far to hold the middle on one of them: `ahead`, of whichever it is.)
    'the same, 30 m off': { at: 300, gap: [27, 0], end: true, far: true }, 'the same, 46 m off': { at: 460, gap: [27, 0], end: true, far: true },
  }
  const CAMERAS = { 'in first person': [0, 0], 'over the right shoulder': [35, 8], 'over the left shoulder': [35, -8] }
  for (const [how, row] of Object.entries(ROWS)) for (const count of [2, 3]) {
    const wrong = [], seen = new Set()
    let most = 0
    for (const [lens, [back, aside]] of Object.entries(CAMERAS)) for (const mine of Array(count).keys()) {
      const t = await told(0)
      try {
        // (Its own is moved by less than makes it driven off: they are, and the rest stand round it.)
        const [x, y, z] = t.thing.at, first = -mine * row.gap[0]
        if (row.end) t.alive.where = (c) => ({ at: c.at, rot: [0, 0, 0, 1], front: [0, 0, 1] })
        const cars = Array.from({ length: count }, (_, i) => (i === mine ? t.thing : { ...t.thing, id: 50 + i, at: [x + first + i * row.gap[0], y, z] }))
        t.alive.things.push(...cars.filter((c) => c !== t.thing))
        Object.assign(t.me, { x: x + first + (count - 1) * row.gap[0] / 2, z: z + row.at, back, aside })
        const eye = () => [t.me.x - Math.sin(t.me.yaw) * back + Math.cos(t.me.yaw) * aside, t.me.z + Math.cos(t.me.yaw) * back + Math.sin(t.me.yaw) * aside]
        // Where a car is from the middle of the picture (radians, right is more), and whether that middle is on it.
        const off = (c) => { const [ex, ez] = eye(); return Math.atan2(c.at[0] - ex, ez - c.at[2]) - t.me.yaw }
        const [long, wide] = row.end ? [size[2], size[0]] : [size[0], size[2]]
        const on = (c) => { const [ex, ez] = eye(), a = [-1, 1].flatMap((i) => [-1, 1].map((k) => Math.atan2(c.at[0] + i * long / 2 - ex, ez - c.at[2] - k * wide / 2) - t.me.yaw)); return Math.min(...a) < 0 && Math.max(...a) > 0 }
        const before = t.said()
        for (const sign of [1, -1]) for (let d = -44; d <= 44; d += 0.25) {
          t.me.yaw = sign * d * Math.PI / 180
          const words = t.read(1 / 60), o = off(t.thing), straight = / is straight ahead$/.test(words)
          if (/This is your/.test(words)) continue
          for (const w of ['straight ahead', 'ahead', 'ahead, to the left', 'ahead, to the right', 'on your left', 'on your right']) if (words.endsWith(` is ${w}`)) seen.add(w)
          const tell = (why) => wrong.push(`${lens}, car ${mine + 1}, looking ${(sign * d).toFixed(2)}°: ${why}`)
          if (straight && !on(t.thing)) tell('straight ahead, and it is not in the middle')
          if (straight && cars.some((c) => c !== t.thing && Math.abs(off(c)) < Math.abs(o))) tell('straight ahead, and another is nearer the middle')
          if (!straight && Math.abs(o) < 0.02 && !(row.far && / is ahead$/.test(words))) tell(`in the middle, and ${JSON.stringify(words)}`)
          if (!/ahead$/.test(words) && /left/.test(words) !== o < 0) tell(`the wrong side: ${JSON.stringify(words)}`)
        }
        most = Math.max(most, t.said() - before)
      } finally { t.end() }
    }
    check(wrong.length === 0 && seen.has(row.far ? 'ahead' : 'straight ahead') && !seen.has(row.far ? 'straight ahead' : 'ahead') && seen.has('ahead, to the left') && seen.has('ahead, to the right') && most <= 9, `${count} cars ${how}: turned across and back, its side is named rightly and only it is straight ahead, from every camera (${wrong.length} wrong${wrong[0] ? `, ${wrong[0]}` : ''}; the words change ${most} times at most)`)
  }
  // At each edge of "straight ahead", a hand that shakes by half a degree changes nothing.
  let flips = 0, edges = 0
  for (const gone of [50, 155, 400]) for (const aside of [-8, 0, 8]) {
    const t = await told(0)
    try {
      Object.assign(t.me, { x: t.thing.at[0], z: t.thing.at[2] + gone, back: aside && 35, aside })
      t.me.yaw = -0.5
      for (let d = -28, was = t.read(1 / 60); d < 28; d += 0.1) {
        t.me.yaw = d * Math.PI / 180
        const words = t.read(1 / 60)
        if (words !== was) {
          edges++; const n = t.said()
          for (let i = 0; i < 40; i++) { t.me.yaw = (d + (i % 2 ? 0.5 : -0.5)) * Math.PI / 180; t.read(1 / 60) }
          flips += t.said() - n; was = t.read(1 / 60)
        }
      }
    } finally { t.end() }
  }
  // Behind the player and before, under or beside the camera that stands behind them: which way it is from them, and
  // `straight ahead` only of what is in the picture. Its twin is ahead, in the middle (#3216).
  const VIEWS = { 'a phone upright': { aspect: 390 / 844, aside: 0 }, 'over the right shoulder': { aside: 8 }, 'over the left shoulder': { aside: -8 } }
  const astray = []
  let met = 0, shaken = 0
  for (const [how, lens] of Object.entries(VIEWS)) for (const gone of [20, 45, 48, 52]) {
    const t = await told(0)
    try {
      const [x, , z] = t.thing.at
      Object.assign(t.me, { x, z: z - gone - size[2] / 2 * (gone < 30), back: 48, up: 29, pitch: -Math.PI / 12, ...lens })
      await t.twin(x, t.me.z - 55)
      for (const d of [0, 0.5, -0.5, 0.5, -0.5]) { t.me.yaw = d * Math.PI / 180; const words = t.read(1 / 60); if (!/ is behind you$/.test(words)) astray.push(`${how}, ${gone / 10} m behind: ${JSON.stringify(words)}`) }
      // Once round on the spot: at each change of the words a hand that shakes changes nothing.
      for (let d = 0, was = t.read(1 / 60); d < 360; d += 0.5) {
        t.me.yaw = d * Math.PI / 180
        const words = t.read(1 / 60)
        if (words === was) continue
        met++; const n = t.said()
        for (let i = 0; i < 10; i++) { t.me.yaw = (d + (i % 2 ? 0.25 : -0.25)) * Math.PI / 180; t.read(1 / 60) }
        shaken += t.said() - n; was = t.read(1 / 60)
      }
    } finally { t.end() }
  }
  for (const [how, lens] of Object.entries(VIEWS)) {
    const t = await told(0)
    try {
      // Up at the sky: a car before them is ahead, and not in the picture.
      Object.assign(t.me, { x: t.thing.at[0], z: t.thing.at[2], back: 48, up: 29, ...lens, aside: 0 })
      Object.assign(t.me, { z: t.thing.at[2] + 100, yaw: 0, pitch: 1.2 }); t.read(1 / 60)
      const up = t.read(1 / 60)
      if (up !== 'Your Marconi 3 is ahead') astray.push(`${how}, looking up: ${JSON.stringify(up)}`)
    } finally { t.end() }
  }
  // As in the pictures taken of the game: 15.5 m from the player, one like it 20.8 degrees to its left, each looked at in turn.
  {
    const t = await told(0), seen = []
    try {
      for (const lens of Object.values(VIEWS)) {
        const [x, , z] = t.thing.at
        Object.assign(t.me, { x, z: z + 155, yaw: 0, back: 48, up: 29, pitch: -Math.PI / 12, ...lens })
        const eye = () => [t.me.x - Math.sin(t.me.yaw) * 48 + Math.cos(t.me.yaw) * t.me.aside, t.me.z + Math.cos(t.me.yaw) * 48 + Math.sin(t.me.yaw) * t.me.aside]
        for (const d of [0, 20.8]) { for (let i = 0; i < 20; i++) { const [ex, ez] = eye(); t.me.yaw = Math.atan2(x - ex, ez - z) - d * Math.PI / 180 } seen.push(t.read(1 / 60)) }
      }
      if (seen.join() !== Array(3).fill('Your Marconi 3 is straight ahead,Your Marconi 3 is ahead, to the right').join()) astray.push(`as in the pictures: ${seen.join(' | ')}`)
    } finally { t.end() }
  }
  check(astray.length === 0, `behind the player, before or under the camera, it is behind them, and out of the picture it is not straight ahead (${astray.length} wrong${astray[0] ? `, ${astray[0]}` : ''})`)
  check(met >= 48 && shaken === 0, `and turning on the spot there, a shake of a quarter of a degree at the ${met} edges met changes nothing (${shaken} times)`)
  check(edges >= 16 && flips === 0, `a shake of half a degree at the ${edges} edges met changes nothing (${flips} times)`)
}

// ── The page's own wiring of it, where a wrong order or a dropped event shows in no function alone ──
console.log('in the page')
{
  const main = join(import.meta.dirname, '../../games/voxels-world/places/sf/main'), [loop, ui, camera, tier2] = ['frame-loop.ts', 'local-ui.ts', 'camera.ts', 'tier2.ts'].map((f) => readFileSync(join(main, f), 'utf8'))
  const chosen = loop.indexOf('alive.frame(dt)'), spells = loop.indexOf('ph?.stepSpells(dt)'), told = loop.indexOf('ph?.sayDelivered?.()')
  check(told > spells && spells > chosen && chosen > 0 && !/watchers\.add\([^\n]*carSummon\.sync/.test(ui), 'the notice is brought up to date after the frame has chosen the car F is for, and moved the camera')
  // The page's own line for it, run on a film's view.
  const line = (/^ {4}eye: carEye,$/m.test(ui) && /^ {4}carEye: (.*),$/m.exec(tier2)?.[1]) || '', shot = { eye: [500, 40, -700], ...frameOf(1.1, -0.3, 30) }
  let got = null
  try { got = new Function('camera', 'lookOf', 'canvas', `return (${line})()`)({ view: () => shot }, lookOf, { width: 1600, height: 900 }) } catch { /* not that line */ }
  const out = (right, upward) => got?.out(shot.eye.map((v, a) => v + 100 * (shot.forward[a] + shot.tanHalf * (right * 16 / 9 * shot.right[a] + upward * shot.up[a]))))
  const near = (a, b) => Math.abs(a - b) < 1e-6
  check(got?.x === 500 && got.z === -700 && near(got.yaw, 1.1) && near(out(0.5, 0), 0.5) && near(out(0.2, -1.5), 1.5) && got.out([500 - 100 * shot.forward[0], 40, -700 - 100 * shot.forward[2]]) === Infinity, `the way is from the view the picture is drawn with, a film's camera too (${JSON.stringify(got)})`)
  // G held: its greeting goes and the keyboard repeats it into the modes below.
  let ordered = 0
  const key = summonKey(() => { ordered++ })
  key({ repeat: true }); key({ repeat: true })
  const held = ordered
  key({ repeat: false }); key()
  check(held === 0 && ordered === 2 && /const onSummonKey = summonKey\(/.test(ui) && /if \(act\) \{ act\(e\)/.test(camera), `held down, the key orders nothing, and pressed it does (${held} by repeats, ${ordered} by 2 presses)`)
}

// ── In a shared world ──
console.log('in a shared world')
const scratch = mkdtempSync(join(tmpdir(), 'engine-valet-hill-')), sha = (b) => createHash('sha256').update(b).digest('hex')
const manifest = Buffer.from(JSON.stringify({ version: 1, frame: '10n4250', credits: [], names: {}, levels: [{ level: 0, size: WIDE, gstep: 10, sea: [], tiles: { [`${X0 / WIDE}_${Z0 / WIDE}`]: { path: 'tiles/0/hill.bay', bytes: bay.length, sha256: sha(bay) } } }] }))
const release = sha(manifest), dir = join(scratch, 'sf', 'releases', release)
mkdirSync(join(dir, 'tiles', '0'), { recursive: true }); mkdirSync(join(scratch, 'bay'))
writeFileSync(join(dir, 'tiles', '0', 'hill.bay'), bay)
writeFileSync(join(dir, 'manifest.json'), manifest)
writeFileSync(join(scratch, 'sf', 'current.json'), JSON.stringify({ version: 1, release, manifest: `releases/${release}/manifest.json` }))
writeFileSync(join(scratch, 'bay', 'heroes.json'), '[]')
const server = await serve('/dev/null', ['--world', join(scratch, 'world.log'), '--release', scratch, '--arrive', `${X0 + 1200},400,${Z0 + 950},0`])
const post = async (path, body) => { const r = await fetch(`${server.url}/world/${path}`, { method: 'POST', body: JSON.stringify(body) }); return { status: r.status, text: await r.text() } }
const things = async () => (await fetch(`${server.url}/world/things`)).json()
/** Where each living thing was first and is now, and how far off it has been (m), by the world's stream; which body is whose, and each one's middle of mass. */
const bodies = new Map(), poses = new Map(), masses = new Map(), stream = (await fetch(`${server.url}/world/stream?from=0`)).body.getReader()
const hearing = (async () => {
  let buf = Buffer.alloc(0)
  for (;;) {
    const { value, done } = await stream.read().catch(() => ({ done: true }))
    if (done) return
    buf = Buffer.concat([buf, value])
    while (buf.length >= 12 && buf.length >= 12 + buf.readUInt32LE(8)) {
      const kind = buf.readUInt32LE(0), end = 12 + buf.readUInt32LE(8), payload = Buffer.from(buf.subarray(12, end))
      buf = buf.subarray(end)
      if (kind === LIVING) { const m = JSON.parse(payload); bodies.set(m.thing, m.body) }
      if (kind !== STATE && kind !== LOG) continue
      const u = new Uint32Array(payload.buffer, payload.byteOffset, payload.length >> 2), f = new Float32Array(u.buffer, u.byteOffset, u.length)
      for (let i = 4; i + 1 < u.length; i += 2 + u[i + 1]) if (u[i] === 2) masses.set(u[i + 2], [...f.subarray(i + 7, i + 10)]); else if (u[i] === 5) for (let k = i + 2; k < i + 2 + u[i + 1]; k += 8) {
        const pos = [...f.subarray(k + 1, k + 4)], was = poses.get(u[k]), from = was?.from ?? pos
        poses.set(u[k], { from, pos, rot: [...f.subarray(k + 4, k + 8)], moved: Math.max(was?.moved ?? 0, Math.hypot(...pos.map((v, a) => v - from[a])) / 10) })
      }
    }
  }
})()
const rowsOf = () => {
  const [w, h, d] = size, rows = []
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const kind = car.cells[x + w * (z + d * y)]
    if (!kind) continue
    let x1 = x + 1
    while (x1 < w && car.cells[x1 + w * (z + d * y)] === kind) x1++
    rows.push(x, x1, y, z, kind); x = x1 - 1
  }
  return rows
}
try {
  const out = []
  for (const [i, hill] of HILLS.entries()) {
    const by = `ada${i}`, [x, z] = [X0 + 1200, Z0 + hill.z + 45], id = `valet-hill${String(i).padStart(4, '0')}`
    await post('join', { by, at: [x, z] })
    let answer = null
    // As the page asks it (kits/vehicles/living/controller.ts `spawn`).
    const alive = { things: [], riding: null, where: () => null, vanish: () => {}, spawn: async (data) => {
      const ask = { by, id, name: car.name, size, cells: rowsOf(), controls: { scheme: 'drive', motor: car.motor, husk: { id: car.id } }, spots: data.spots.map((s) => [s.x, s.y, s.z, s.heading]) }
      for (let n = 0; n < 40; n++) { answer = await post('valet', ask); if (answer.status !== 409) break; await wait(250) }
      return { ...data, id: 1, alive: answer.status === 202, refused: answer.text }
    } }
    const came = await summoner(x, z, alive, { shared: true }).summon({ model: car.id, color: 'Red' })
    out.push({ hill, x, z, id, came: !!came, answer: answer?.text })
  }
  await wait(10_500)
  const last = await things()
  for (const { hill, x, z, id, came, answer } of out) {
    const t = last.find((t) => t.id === id), now = poses.get(bodies.get(id))
    if (!check(came && t && now, `${hill.grade * 100}%: a car comes (${answer?.slice(0, 100)})`)) continue
    const g = { away: far(now.from, x, z), moved: now.moved, hurt: !!t.controls.damage, ...stands(now.pos, now.rot, masses.get(bodies.get(id))) }
    check(good(g), `${hill.grade * 100}%: ${said(g)}`)
  }
} catch (e) { check(false, String(e?.stack ?? e).slice(0, 600)) }
await stream.cancel(); await hearing
server.stop()
setHuskStreet(null)
rmSync(scratch, { recursive: true, force: true })
console.log(failures.length ? `\nvalet-hill: ${failures.length} failed` : '\nvalet-hill: ok')
process.exit(failures.length ? 1 : 0)
