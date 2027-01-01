// A car by valet in the middle of a steep block (#2496): it comes beside whoever asked, stands along the slope and stays
// there. Four hills of a surveyed street (one tile of a release made here), the page's own search for a place
// (page/summon.ts) and the real core: alone, as a page sets a car down, and in a shared world, by a real server on that
// release. And what the player is told of where it stands (#3216). No page is drawn, no GPU.
//
//   node test/valet-hill.mjs
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from './kit.mjs'
import { createLab, loadCar, openCore, rotate } from './lib/drive-lab.ts'
import { enterRank } from '../page/hud-enter.ts'
import { setHuskStreet } from '../page/husk-car.ts'
import { createCarSummon } from '../page/summon.ts'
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
    where: (t) => { const s = state(t); return s && { at: s.pos, rot: s.rot, com: s.middle.map((v, a) => v - t.low[a]) } },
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
/** A car brought on the level street to someone looking along `yaw`; `read` is the notice on screen after a frame, as the player stands and looks then. */
async function told(yaw, more = {}) {
  const me = { x: X0 + 300, z: Z0 + HILLS[0].z + 45, yaw }, shown = [], was = performance.now
  let now = was.call(performance)
  performance.now = () => now
  const alive = {
    things: [], riding: null, aboard: [],
    company: () => alive.aboard,
    // What F is for, by the prompt's own rule (page/hud-enter.ts).
    get near() { return alive.things.find((t) => t.alive && enterRank([me.x, t.at[1], me.z], Math.sin(me.yaw), -Math.cos(me.yaw), { x: t.at[0], y: t.at[1], z: t.at[2], fx: 1, fz: 0, halfLong: size[0] / 2, halfWide: size[2] / 2 }) !== null) ?? null },
    where: (t) => ({ at: t.at, rot: [0, 0, 0, 1], front: [1, 0, 0] }),
    spawn: async (data) => { const s = data.spots?.[0], t = { ...data, id: 41, alive: true, at: s ? [s.x, s.y, s.z] : [...data.low] }; alive.things.push(t); return t },
    place: (t, at) => { t.at = [...at] }, vanish: (t) => { t.alive = false },
  }
  const valet = createCarSummon({
    land: core, alive, street: () => null, ways, loadFleetCar: async () => making,
    origin: () => ({ ...me }), look: () => me.yaw,
    hud: { notice: (text, ms = 4000) => { const n = { text, until: now + ms, said: [text] }; shown.push(n); return Object.assign(() => { n.until = -1 }, { say: (next) => { if (next !== n.text) n.said.push(n.text = next) } }) } }, ...more,
  })
  const thing = await valet.summon({ model: car.id, color: 'Red' })
  return {
    me, thing, alive, valet, said: () => shown.at(-1).said.length, end: () => { performance.now = was },
    to: () => Math.atan2(thing.at[0] - me.x, -(thing.at[2] - me.z)),
    read(seconds = 0.5) { for (let i = 0; i < seconds * 60; i++) { now += 1000 / 60; valet.sync() } return shown.filter((n) => n.until > now).map((n) => n.text).join(' | ') },
  }
}
for (const [how, more] of [['alone', {}], ['in a shared world', { shared: true }]]) {
  const t = await told(0, more)
  try {
    const way = t.to(), sides = [0, Math.PI / 2, Math.PI, -Math.PI / 2].map((off) => { t.me.yaw = way - off; return t.read() })
    check(sides.every((s) => /\bF\b/.test(s)), `${how}: for the first seconds a notice names the key (${JSON.stringify(sides[0])})`)
    check(new Set(sides).size === 4, `${how}: it reads otherwise with the car ahead, to the right, behind and to the left (${new Set(sides).size} of 4 differ)`)
    t.me.yaw = way + Math.PI
    check(t.read(6) !== '', `${how}: 8 s on, the car behind them and not yet reached, they are still told`)
    // A metre from its side, looking at it; then as near a car just like it, 12 m further along the street.
    const [x, , z] = t.thing.at, beside = (cx) => { Object.assign(t.me, { x: cx, z: z + size[2] / 2 + 10, yaw: 0 }); return t.read() }
    const own = beside(x), twin = beside(x + 120)
    check(own !== twin, `${how}: beside the one delivered it reads otherwise than beside another like it (${JSON.stringify(own)}, ${JSON.stringify(twin)})`)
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
  const again = await told(0, more)
  try {
    again.read(1)
    const second = await again.valet.summon({ model: car.id, color: 'Blue' })
    check(!!second && second !== again.thing && again.read().split(' | ').length === 1, `${how}: sent for again, one notice, of the new car`)
  } finally { again.end() }
}
{
  // The words keep to a quarter until they have turned ten degrees past its edge, so they do not flicker there.
  const t = await told(0)
  try {
    // (Out of reach of it, where the way is what it says.)
    t.me.z += 40; t.me.yaw = t.to(); t.read()
    const was = t.said()
    for (let i = 0; i < 40; i++) { t.me.yaw = t.to() - (45 + (i % 2 ? 8 : -8)) * Math.PI / 180; t.read(1 / 60) }
    const still = t.said() - was
    t.me.yaw = t.to() - 57 * Math.PI / 180; t.read(1 / 60)
    check(still === 0 && t.said() === was + 1, `looking to and fro over the edge of a quarter changes nothing (${still} times), and 12 degrees past it once`)
    // What it names: the key, the wheel by touch, the button with a pad, and by touch too once a pad is used.
    const keyed = t.read(), media = globalThis.matchMedia, page = globalThis.document
    globalThis.matchMedia = () => ({ matches: true })
    const touch = t.read()
    globalThis.document = { documentElement: { dataset: { input: 'pad' } } }
    const pad = t.read()
    globalThis.matchMedia = media; globalThis.document = page
    check(/press F$/.test(keyed) && /look at it and tap the wheel$/.test(touch) && /press △ \/ Y$/.test(pad), `it names the control in use (${[keyed, touch, pad].map((w) => w.split(': ')[1]).join('; ')})`)
  } finally { t.end() }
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
