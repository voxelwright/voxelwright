// The street ahead of the player has moving traffic on it (#2504). Cars were spread evenly over every street within 260 m, and
// the first ones, the only ones that may stand in view, came as soon as the first square of the map was in: a player arrived
// on an empty street, and drove down one with a car or two on it.
//
// On a street of plain blocks whose square is the last to arrive, on foot and at 15 m/s, it holds that:
//   1. there are cars on the player's street when they arrive, though the first square has none of it;
//   2. it stays so while they drive down it, and most of the cars move;
//   3. no car comes into being in view: later ones start past where cars are drawn, or behind the player;
//   4. the count of cars stays what it was, and no body goes into another;
//   5. there is room to steer between them: a car is put no nearer than 24 m to the next in its lane, one way only on a one-way
//      street, and the first cars leave the 30 m before the player clear;
//   6. a one-way street that leads away from the player does not run empty: those who drive it come by them from behind;
//   7. all of it holds for a player who comes down from over the city, as a visit begins: the eye swings in from high up, looking
//      across their street until it is down, and the first cars came while it was still up there, on no street of theirs;
//   8. somebody who stands in the road is gone round, and nobody is run into;
//   9. a one-way street keeps its traffic while the light behind the player is red for it: cars turn into it from the street across;
//   10. the first cars are made over several frames: all sixty in one held the page up for 15 ms in the dive;
//   11. nobody who comes down from over the city sees one appear: they are there before the eye is low enough for a car to be drawn;
//   12. the bus lines are laid over the roads a share a frame: the whole city's in the frame of the first bus took 10 to 23 ms.
//
//   node kits/test/traffic-ahead.mjs
import { boxGap, street } from '../open-world/street/index.ts'
import { AHEAD_CLEAR, AHEAD_LANE_GAP, CAR_DRAWN, FILL_CARS, ROUTE_KEYS, TRANSIT_DRAWN } from '../open-world/street/types.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// Two squares of the map: `life/` names them by their south-west corner in km, 10 000 cells a side.
const FIRST = '551.7_4182.5', LAST = '551.7_4183.5'
const X0 = 517000, Z0 = 665000, BLOCK = 1000, COLS = 10
// The player's street runs east at z = 664000, in the square north of the line z = 665000. The streets south of it are the first in.
const node = (col, row) => 1000 + row * 100 + col
const at = (col, row) => [X0 + col * BLOCK, Z0 - 1000 + row * BLOCK]
function squares(oneWay, lanes = 2, light = -1) {
  const roads = [[], []], ROWS = 5
  const flags = (oneway, cls) => cls * 16 + (oneway ? 1 : 0)
  const wayOf = (horizontal, k) => (horizontal ? 500 + k : 700 + k)
  const open = (horizontal, k, back) => !(horizontal && k === 0 && oneWay && back)
  const nexts = (col, row, way, fromCol, fromRow) => {
    const out = []
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const c = col + dc, r = row + dr
      if (c < 0 || r < 0 || c > COLS || r >= ROWS || (c === fromCol && r === fromRow)) continue
      if (!open(dc !== 0, row, dc < 0)) continue
      // (Nobody turns off at the light: this is about who comes.)
      if (col === light && row === 0 && fromRow === 0 && dr) continue
      out.push(wayOf(dc !== 0, dc !== 0 ? row : col), node(c, r))
    }
    return out
  }
  const add = (way, a, b, horizontal, k) => {
    const one = horizontal && k === 0 && oneWay
    roads[Math.min(a[1], b[1]) === 0 ? 1 : 0].push([way, node(...a), node(...b), one ? lanes : 1, flags(one, 2), nexts(b[0], b[1], way, a[0], a[1]), b[1] === 0 && b[0] === light ? 2 : 0, ...at(...a), ...at(...b)])
  }
  for (let row = 0; row < ROWS; row++) for (let col = 0; col < COLS; col++) {
    add(wayOf(true, row), [col, row], [col + 1, row], true, row)
    if (open(true, row, true)) add(wayOf(true, row), [col + 1, row], [col, row], true, row)
  }
  for (let col = 0; col <= COLS; col++) for (let row = 0; row + 1 < ROWS; row++) {
    add(wayOf(false, col), [col, row], [col, row + 1], false, col)
    add(wayOf(false, col), [col, row + 1], [col, row], false, col)
  }
  return roads.map((r) => ({ walk: [], roads: r, park: [], rail: [], heads: [], roadTags: {} }))
}

const runs = (n) => { const b = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const model = (id, long, wide = 19) => {
  const size = [long, 15, wide], cells = runs(long * 15 * wide)
  return { name: id, kind: 'car', size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } }
}
const MODELS = { saloon: model('saloon', 47), suv: model('suv', 49) }
const STREET_Z = Z0 - 1000

async function ride({ seed = 1, oneWay = false, speed = 0, seconds = 20, look = [1, 0, 0], from = 2 * BLOCK, dive = false, stands = null, light = -1, buses = 0 }) {
  const kept = { fetch: globalThis.fetch, Worker: globalThis.Worker, matchMedia: globalThis.matchMedia, document: globalThis.document, random: Math.random }
  let state = seed
  Math.random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  const [first, last] = squares(oneWay, stands || light >= 0 ? 1 : 2, light)
  const files = {
    'life/index.json': { life: { [FIRST]: { path: 'first.json' }, [LAST]: { path: 'last.json' } } },
    'life/first.json': first, 'life/last.json': last,
    'cars/index.json': { cars: Object.keys(MODELS).map((id) => ({ id, kind: 'car' })) },
    ...Object.fromEntries(Object.entries(MODELS).map(([id, m]) => [`cars/${id}.json`, m])),
  }
  if (buses) {
    // Lines along the player's street and the next ones, there and back until each has 40 roads.
    const lineOn = (row) => Array.from({ length: 40 }, (_, i) => { const k = i % 20, a = k < COLS ? k : 20 - k, b = k < COLS ? k + 1 : 19 - k; return `${500 + row}/${node(a, row)}/${node(b, row)}` })
    files['life/index.json'].transit = { path: 'transit.json' }
    files['life/transit.json'] = { routes: [], buses: [{ ref: '1', kind: 'bus', operator: 'Muni', hours: [0, 24], pieces: Array.from({ length: buses }, (_, i) => ({ roads: lineOn(i % 5), stops: [] })) }] }
    files['cars/bus.json'] = { ...model('bus', 122), kind: 'bus', sculpted: undefined }
    files['cars/index.json'].cars.push({ id: 'bus', kind: 'bus' })
  }
  let letLast; const lastMayCome = new Promise((r) => { letLast = r })
  globalThis.fetch = async (url) => {
    const name = Object.keys(files).find((f) => String(url).endsWith(f))
    if (name === 'life/last.json') await lastMayCome
    return name ? new Response(JSON.stringify(files[name])) : new Response('{}', { status: 404 })
  }
  let clock = 1000 + seed * 17
  let body = stands ? [X0 + from, 41, STREET_Z + stands.off] : null
  const view = { eye: [X0 + from, 60, STREET_Z + 10], forward: look, right: [-look[2], 0, look[0]], up: [0, 1, 0], tanHalf: 0.55 }
  try {
    const st = street({
      life: new URL('http://local/life/'), cars: new URL('http://local/cars/'),
      land: { ground_at: () => 40, feet_at: () => 41, world_kind: (x, y) => (y < 41 ? 6 : 0), top_at: () => 6 },
      hour: () => 13, rain: () => 0, clock: () => clock, shocks: [], cuts: [], bodies: () => (stands && body ? [body] : []), feet: () => body,
      pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
      alive: { things: stands?.car ? [{ id: 9001, alive: true, size: [46, 11, 20], motor: { front: 0 }, strobes: null, where: { at: [X0 + from - stands.car, 45, STREET_Z + (stands.carOff ?? 0)], front: [1, 0, 0] } }] : [], riding: null, where: (t) => t.where, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
      hud: { cue: () => ({ remove() {} }), notice() {} }, input: { held: () => false, always: () => () => {}, push: () => () => {} },
    })
    const cars = () => st.snapshot(view.eye[0], view.eye[2], 3400).filter((c) => c.kind === 'traffic')
    // How many cars one frame makes while the first come, and how many of them where a car is drawn from the eye's place in that frame.
    let made = 0, filling = true, appeared = 0, laidMost = 0, laid = 0, busesSeen = 0
    const met = new Set()
    const step = (dt) => {
      clock += dt; st.frame(dt, view)
      const lay = st.debug.busRoadsLaid; laidMost = Math.max(laidMost, lay - laid); laid = lay
      if (!filling) return
      let now = 0
      const [ex, ey, ez] = view.eye
      for (const c of st.snapshot(ex, ez, 9000)) if (c.kind === 'traffic' && !met.has(c.id)) { met.add(c.id); const bus = c.name.startsWith('bus'); if (bus) busesSeen++; else now++; if (Math.hypot(c.x - ex, c.y - ey, c.z - ez) < (bus ? TRANSIT_DRAWN : CAR_DRAWN)) appeared++ }
      made = Math.max(made, now)
    }
    const wait = async (n) => { for (let i = 0; i < n; i++) { step(0.016); await new Promise((r) => setTimeout(r, 4)) } }
    // The first square is in and drawn for a while before the one with the player's street is.
    const down = view.eye
    // As a visit begins (engine/page/entry.ts): over the city, down to 329 m over the ground and 350 m to the side of the player, as
    // measured at a real start, then a swing of 1.2 s into them that turns to their look only at its end. The body is set down as the swing begins.
    const eyeAt = (x, y, z, turn) => {
      view.eye = [x, y, z]
      view.forward = [look[0] * Math.cos(turn) - look[2] * Math.sin(turn), 0, look[2] * Math.cos(turn) + look[0] * Math.sin(turn)]
      view.right = [-view.forward[2], 0, view.forward[0]]
    }
    if (dive) eyeAt(down[0] - 4000, 49000, down[2] - 3500, 0.9)
    await wait(40)
    letLast()
    await wait(60)
    if (dive) {
      for (let k = 1; k <= 60; k++) { const u = k / 60; eyeAt(down[0] - 4000 + 1400 * u, 49000 + (3290 - 49000) * u, down[2] - 3500 + 1100 * u, 0.9); step(0.016) }
      body = [down[0], 41, down[2]]
      for (let k = 1; k <= 72; k++) { const u = k / 72, e = 1 - (1 - u) ** 2; eyeAt(down[0] - 2600 * (1 - e), 3290 + (60 - 3290) * e, down[2] - 2400 * (1 - e), 0.9 * (1 - Math.max(0, (u - 0.72) / 0.28))); step(0.016) }
    }
    filling = false
    const onStreet = (c) => Math.abs(c.z - STREET_Z) < 60 && Math.abs(Math.cos(c.heading)) > 0.9
    const aheadOf = (c) => (c.x - view.eye[0]) * Math.sign(look[0] || 1)
    const count = () => cars().filter((c) => onStreet(c) && aheadOf(c) > 0 && aheadOf(c) < CAR_DRAWN)
    const behind = new Set(), arrived = count(), known = new Set(cars().map((c) => c.id))
    const out = { arrived: arrived.length, before: cars().filter((c) => onStreet(c) && Math.abs(c.z - view.eye[2]) < 60 && Math.hypot(c.x - view.eye[0], c.z - view.eye[2]) < AHEAD_CLEAR - 130).length, passedBy: 0, seen: 0, moving: 0, samples: 0, none: 0, popped: 0, joined: 0, closeJoin: 0, wrongWay: 0, deep: 0, most: cars().length, first: cars().length }
    out.nearest = Infinity; out.wentRound = 0; out.vanished = 0; out.gap = 0; out.made = made; out.appeared = appeared; out.buses = busesSeen; out.laidMost = laidMost; out.laid = laid
    let still = 0
    const waits = new Set()
    for (let tick = 0; tick < seconds * 20; tick++) {
      if (stands?.walks) body = [X0 + from, 41, STREET_Z + 12 * Math.sin(tick * 0.05 * 1.2)]
      view.eye = [view.eye[0] + speed * 0.05, 60, view.eye[2]]
      step(0.05)
      const all = cars()
      if (stands) for (const c of all) {
        const dx = body[0] - c.x, dz = body[2] - c.z, hx = Math.cos(c.heading), hz = Math.sin(c.heading)
        const on = -(dx * hx + dz * hz)
        if (c.v < 2 && hx > 0.9 && on < 0 && on > -130 && Math.abs(dz) < 20) waits.add(c.id)
        if (on > 60 && waits.delete(c.id)) out.wentRound++
        out.nearest = Math.min(out.nearest, Math.hypot(Math.max(0, Math.abs(dx * hx + dz * hz) - c.long / 2), Math.max(0, Math.abs(dz * hx - dx * hz) - c.wide / 2)))
      }
      for (const id of waits) if (!all.some((c) => c.id === id)) { waits.delete(id); out.vanished++ }
      for (const c of all) {
        if (onStreet(c) && aheadOf(c) < -100) behind.add(c.id)
        else if (onStreet(c) && aheadOf(c) > 100 && behind.delete(c.id)) out.passedBy++
        if (known.has(c.id)) continue
        known.add(c.id)
        const dx = c.x - view.eye[0], dz = c.z - view.eye[2], a = dx * look[0] + dz * look[2], r = Math.abs(dz * look[0] - dx * look[2])
        if (a > 0 && Math.hypot(dx, dz) < 1500 && r < a * view.tanHalf * 16 / 9) out.popped++
        if (!onStreet(c) || Math.abs(c.x - view.eye[0]) < 700) continue
        out.joined++
        // (A car joins at speed and has driven one step of it.)
        if (all.some((o) => o !== c && onStreet(o) && Math.abs(o.z - c.z) < 12 && Math.abs(o.x - c.x) < AHEAD_LANE_GAP - 15)) out.closeJoin++
      }
      if (tick % 10) continue
      out.most = Math.max(out.most, all.length)
      if (oneWay) out.wrongWay += all.filter((c) => onStreet(c) && Math.cos(c.heading) < 0).length
      for (let i = 0; i < all.length; i++) for (let k = i + 1; k < all.length; k++) {
        const p = all[i], q = all[k]
        if (Math.abs(p.x - q.x) > 80 || Math.abs(p.z - q.z) > 80) continue
        if (boxGap(p.x, p.z, Math.cos(p.heading), Math.sin(p.heading), p.long / 2, p.wide / 2, q.x, q.z, Math.cos(q.heading), Math.sin(q.heading), q.long / 2, q.wide / 2) < -3) out.deep++
      }
      const now = count()
      out.samples++; out.seen += now.length; out.moving += now.filter((c) => c.v > 5).length; out.none += now.length ? 0 : 1
      // (Nobody is sent to a street where three stand: it is not empty then.)
      still = now.some((c) => c.v > 5 && aheadOf(c) < 650) || now.filter((c) => c.v < 2).length >= 3 ? 0 : still + 0.5; out.gap = Math.max(out.gap, still)
    }
    out.mean = out.seen / out.samples; out.movingMean = out.moving / out.samples; out.empty = out.none / out.samples
    return out
  } finally {
    globalThis.fetch = kept.fetch; globalThis.Worker = kept.Worker; globalThis.matchMedia = kept.matchMedia; globalThis.document = kept.document; Math.random = kept.random
  }
}

// (One way, half of the eight are still behind the player on arrival, to come by them: three ahead are enough to see and to pass. So it is on a two-way one after a dive.)
// Eight cars at the most are kept over the 315 m before a driving player (`AHEAD_MOST`): about four of them within the 160 m drawn.
for (const [name, opts] of [['on foot, a two-way street', { speed: 0 }], ['on foot, a one-way street that leads away', { speed: 0, oneWay: true, seconds: 40 }], ['at 15 m/s, a two-way street', { speed: 150 }], ['at 15 m/s, a one-way street', { speed: 150, oneWay: true, least: 3 }], ['down from over the city, a one-way street that leads away', { speed: 0, oneWay: true, seconds: 40, dive: true, least: 3 }], ['down from over the city, a two-way street', { speed: 0, dive: true, least: 3 }]]) {
  console.log(name)
  // (The first cars are drawn from the street's own numbers, the same each time: a seed moves the player too.)
  for (const seed of [1, 2, 3]) {
    const o = await ride({ seed, from: 2 * BLOCK + (seed - 1) * 270, ...opts }), say = `seed ${seed}:`
    check(o.arrived >= (opts.oneWay ? 3 : 4), `${say} the player arrives on a street with cars on it (${o.arrived})`)
    check(o.mean >= (opts.least ?? 4) && o.empty <= 0.1, `${say} it stays so (${o.mean.toFixed(1)} on the mean, none for ${Math.round(o.empty * 100)}% of the time)`)
    check(o.movingMean >= o.mean * 0.5, `${say} most of them move (${o.movingMean.toFixed(1)})`)
    check(o.popped === 0, `${say} none comes into being in view (${o.popped})`)
    check(o.most <= 73, `${say} the count of cars stays what it was (${o.most} at the most)`)
    check(o.made <= FILL_CARS, `${say} the first cars are made over several frames (${o.made} in one at the most)`)
    if (opts.dive) check(o.appeared === 0, `${say} none of them appears before the eye that comes down (${o.appeared})`)
    check(o.deep === 0, `${say} no body goes into another (${o.deep})`)
    // (None is sent to a two-way street while the player stands: what comes there later is the ordinary spread, 12 m apart.)
    if (opts.oneWay || opts.speed) check(o.closeJoin === 0, `${say} there is room to steer between those that join (${o.closeJoin} of ${o.joined} too near)`)
    check(o.before === 0, `${say} the street right before them is clear on arrival (${o.before})`)
    if (opts.oneWay && !opts.speed) check(o.passedBy >= 2, `${say} cars come by from behind and drive on (${o.passedBy})`)
    if (opts.oneWay) check(o.wrongWay === 0, `${say} nobody drives a one-way street the wrong way (${o.wrongWay})`)
  }
}

console.log('the bus lines, down from over the city')
{
  const PIECES = 300, o = await ride({ seconds: 5, dive: true, buses: PIECES })
  check(o.laid >= PIECES * 40 && o.laidMost <= ROUTE_KEYS, `they are laid a share a frame (${o.laid} roads in all, ${o.laidMost} in one frame at the most)`)
  check(o.buses > 0 && o.appeared === 0, `the buses come with the first cars (${o.buses}), and nothing appears before the eye that comes down (${o.appeared})`)
}

// Somebody who stood in the road was honked at and waited for with the whole street behind them (a player does, where a visit
// begins), until the car at the front was taken away unseen. They are gone round where there is room, and never touched; who walks about in the road is waited for.
console.log('somebody in the one lane of a one-way street')
for (const [off, say] of [[0, 'in the middle of the lane'], [7, 'to the right of its middle'], [-6, 'to the left of it']]) {
  // (Three streets' worth: how many of those who come have to stop is a matter of the dice, 1 to 9 in a run.)
  let round = 0, by = Infinity, vanished = 0, nearest = Infinity, deep = 0
  for (const seed of [1, 2, 3]) {
    const o = await ride({ seed, oneWay: true, seconds: 90, from: 2200 + seed * 50, stands: { off } })
    round += o.wentRound; by = Math.min(by, o.passedBy); vanished += o.vanished; nearest = Math.min(nearest, o.nearest); deep += o.deep
  }
  check(round >= 5 && by >= 3 && !vanished, `the cars that stop for who stands ${say} go round (${round} in three times 90 s, ${by} or more by in each) and none is taken away (${vanished})`)
  check(nearest >= 5, `and nobody comes nearer to them than half a metre (${(nearest / 10).toFixed(1)} m)`)
  check(deep === 0, `and no car goes into another (${deep})`)
}
for (const seed of [1, 2, 3]) {
  // As a visit begins: they stand past a crossing with a light, their own car at the kerb before them, for two minutes. Who came out
  // of the turn judged the way round by where its nose pointed, and one that got stuck on the way kept the street shut behind it.
  const o = await ride({ seed, oneWay: true, light: 2, seconds: 120, from: 2200, stands: { off: 0, car: -53, carOff: 18 } }), say = `seed ${seed}, past a crossing with their own car before them:`
  check(o.gap <= 25 && o.passedBy >= 10, `${say} the street does not stay shut (${o.passedBy} by in 120 s, none for ${o.gap.toFixed(0)} s at the longest)`)
  check(o.nearest >= 5 && o.deep === 0, `${say} and nobody is run into (${(o.nearest / 10).toFixed(1)} m, ${o.deep})`)
}
for (const [off, car] of [[0, 110], [0, 130], [-8, 110], [8, 120]]) {
  // Who had come round the car swung back into the lane, and into them: that look back was for cars alone.
  const o = await ride({ oneWay: true, seconds: 60, from: 2500, stands: { off, car } })
  check(o.nearest >= 5 && o.passedBy >= 1, `who stands ${car / 10} m before their own car in the lane (${off / 10} m off its middle) is not run into (${(o.nearest / 10).toFixed(1)} m, ${o.passedBy} by)`)
}
{
  const o = await ride({ oneWay: true, seconds: 40, from: 2300, stands: { off: 0, walks: true } })
  check(o.nearest >= 5, `who walks to and fro across it is not run into (${(o.nearest / 10).toFixed(1)} m)`)
}

// A street gets its traffic by the crossing behind the player. Its light is red for more than half of every minute, and the street ran
// empty for as long, with the cars for it in the queue: those who come through on the other street's green turn into it.
console.log('a one-way street behind a light')
for (const seed of [1, 2, 3, 4, 5, 6]) {
  const o = await ride({ seed, oneWay: true, seconds: 120, from: 2250 + seed * 40, light: 2 }), say = `seed ${seed}:`
  check(o.gap <= 15, `${say} somebody drives down it again within 15 s (${o.gap.toFixed(0)} s at the longest)`)
  check(o.popped === 0 && o.deep === 0, `${say} none comes into being in view (${o.popped}), and none goes into another (${o.deep})`)
  check(o.most <= o.first, `${say} those that turn in take the place of others (${o.first} cars on arrival, ${o.most} at the most)`)
}

if (failures.length) { console.error(`\ntraffic-ahead: ${failures.length} failed`); process.exit(1) }
console.log('\ntraffic-ahead: ok')
process.exit(0)
