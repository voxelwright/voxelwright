// Plays the opening's driving as a person would: it looks, decides, and presses the real keys (W A S D, Shift). It never
// calls the engine's line-follower, sets the boost, moves a car or changes the traffic.
//
// What it may look at is what is on screen: the prompt, the road it is on, the cars and walls in front of it, its own
// speed, and in the drive to Mack's the GPS line and the traffic lights. Which streets to run down after the ramp is its own choice (`way`),
// as it is a player's; where to be on them is decided from what is in the way.
//
// What it cannot say: whether the chase is fun, or whether a person sees a thing in time in the picture. It looks every
// frame it can and reacts to a prompt after `late` seconds; it does not get tired, and it is not surprised.
import { backsOff, roadTo, wayRound } from './backs-off.mjs'
import { carsBy as carsRound } from './cars-by.mjs'
import { readsPrompt } from './reads-prompt.mjs'
import { backingTurn, crossing, followsAt, pedal, runsBothWays, standingTransit, staysBehind, stopsAtLight } from './street-manners.mjs'

/** The page's half: looks and decides. Runs in the page, so it is given its helpers as source. */
function install({ reads, backs, road, past, light, both, round, cross, nose, transit, follow, stay, foot, way, spans, late, cruise }) {
  const LANE = 33, HALF = 24, WIDE = 11, STOP_LINE = 35
  const [answer, backsOff, roadTo, wayRound, stopsAtLight, runsBothWays, carsBy, crossing, backingTurn, standingTransit, followsAt, staysBehind, pedal] = [reads, backs, road, past, light, both, round, cross, nose, transit, follow, stay, foot].map((f) => new Function(`return (${f})`)())
  const makePath = (pts) => {
    const at = [0]
    for (let i = 2; i < pts.length; i += 2) at.push(at.at(-1) + Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]))
    const n = at.length
    const spot = (s) => {
      let lo = 1, hi = n - 1
      while (lo < hi) { const mid = (lo + hi) >> 1; if (at[mid] < s) lo = mid + 1; else hi = mid }
      const a = 2 * (lo - 1), seg = at[lo] - at[lo - 1] || 1, f = (s - at[lo - 1]) / seg, g = Math.max(0, Math.min(1, f))
      return { x: pts[a] + (pts[a + 2] - pts[a]) * g, z: pts[a + 1] + (pts[a + 3] - pts[a + 1]) * g, dx: (pts[a + 2] - pts[a]) / seg, dz: (pts[a + 3] - pts[a + 1]) / seg }
    }
    const project = (x, z, from, to) => {
      let best = { d: Infinity, s: 0, right: 0 }
      for (let i = 1; i < n; i++) {
        if (at[i] < from || at[i - 1] > to) continue
        const ax = pts[2 * i - 2], az = pts[2 * i - 1], seg = at[i] - at[i - 1] || 1, dx = (pts[2 * i] - ax) / seg, dz = (pts[2 * i + 1] - az) / seg
        const t = Math.max(0, Math.min(seg, (x - ax) * dx + (z - az) * dz)), d = Math.hypot(x - ax - dx * t, z - az - dz * t)
        if (d < best.d) best = { d, s: at[i - 1] + t, right: -(x - ax) * dz + (z - az) * dx }
      }
      return best
    }
    return { pts, at, spot, project, length: at[n - 1] }
  }
  const chase = makePath(way)
  const lanesAt = (s) => { let l = 4; for (let i = 0; i < spans.length; i += 3) if (chase.at[spans[i]] <= s + 1e-6) l = spans[i + 1]; return l }
  const rampEnd = chase.at[spans.at(-3) ?? 0]
  const me = {
    path: chase, gps: null, s: -1, wish: 0, offset: 0, brakeTill: 0, told: [], seen: '', said: {}, saidText: ['', ''],
    slow: 0, waited: 0, backTill: 0, pushTill: 0, backTurn: 0, backs: 0, backAt: null, acc: 0, last: 0, was: 0, frames: [], hits: [], passive: false, act: null, yielded: 0, prompts: [], stillMost: 0, stillFrom: 0,
    offered: 0, from: null, rollsBack: false, roundTill: 0, round: 0, unstuck: [], reversed: [], jams: [], jammed: 0,
  }
  const beat = (t) => { me.frames.push(t); requestAnimationFrame(beat) }
  requestAnimationFrame(beat)

  /** The prompt on screen now, and what the player has made of it by now. */
  const readPrompt = (t) => {
    const panel = document.querySelector('[data-panel="bay-run"]')
    const text = panel && !panel.hidden ? ['title', 'detail'].map((k) => panel.querySelector(`.vx-event-banner-${k}`)?.textContent.trim() ?? '') : ['', '']
    const key = text.join('|').replace(/\d+ (m|s)\b/g, '')
    if (key !== me.seen) { me.seen = key; me.told.push({ t: t + late * 1000, text }); me.prompts.push({ t: Math.round(t), text }) }
    let fresh = false
    while (me.told.length && t >= me.told[0].t) { me.saidText = me.told.shift().text; me.said = answer(...me.saidText); fresh = true }
    return { text, fresh }
  }

  /** What holds a car that will not move: how it stands, the living things by it, and a map of what is solid at its height (8 m square, a mark each 2 cells). */
  const jam = (e, car, w, t) => {
    const [x, y, z] = w.at, map = []
    for (let dz = -40; dz <= 40; dz += 2) {
      let row = ''
      for (let dx = -40; dx <= 40; dx += 2) {
        const X = Math.round(x + dx), Z = Math.round(z + dz)
        let up = 0
        for (let k = 1; k < 14; k++) { const kind = e.kind(X, Math.round(y) - 5 + k, Z) & 15; if (kind !== 0 && kind !== 5) up = k }
        row += up ? up.toString(16) : '.'
      }
      map.push(row)
    }
    const things = e.alive.things.filter((o) => o.alive && o !== car).map((o) => ({ id: o.id, name: o.name, size: o.size, at: e.alive.where(o)?.at.map(Math.round) })).filter((o) => o.at && Math.hypot(o.at[0] - x, o.at[2] - z) < 80)
    return { t: Math.round(t), at: w.at, rot: w.rot, feet: car.state?.feet, touches: car.state?.touches, wrecked: car.state?.wrecked, things, map }
  }

  /** The world being made ahead: metres whole across the road in the five finest boxes, then the sectors wanted and on their way. */
  const streamed = (e, hx, hz) => e.world ? [...[0, 1, 2, 3, 4].map((l) => Math.round(e.world.wholeAhead(l, hx, hz) / 10)), e.world.stats.wanted, e.world.stats.flying] : undefined

  /** The nearest light over our road to stop at: the road left to its line, or Infinity. `standing`: the road free to something standing ahead. */
  const lightAhead = (e, path, s, x, z, v, standing) => {
    let left = Infinity
    for (const l of e.street.signalsShown(x, z, 1000)) {
      const p = path.project(l.x, l.z, s - 20, s + 1000), q = path.spot(p.s - 60)
      if (p.d < 90 && q.dx * l.dx + q.dz * l.dz > 0.8) left = Math.min(left, stopsAtLight({ shown: l.shown, left: p.s - STOP_LINE - s - HALF, v, standing }))
    }
    return left
  }

  const decide = () => {
    const e = globalThis.engine, t = performance.now(), dt = Math.min(0.25, (t - (me.last || t)) / 1000)
    me.last = t
    const car = e?.alive?.riding, w = car && e.alive.where(car), run = e?.intro
    const { text, fresh } = readPrompt(t)
    if (!w || !run || !['chase', 'escaped'].includes(run.state)) return { keys: [], idle: run?.state ?? 'none', text, t }
    const [x, y, z] = w.at, fx = w.front[0], fz = w.front[2], fl = Math.hypot(fx, fz) || 1, hx = fx / fl, hz = fz / fl
    const v = (e.alive.telemetry?.kmh ?? 0) / 3.6 * 10, scene = run.scene
    // The speedometer does not say which way. Between two looks in one step of the world the car has not moved: it goes as it did.
    const went = me.from ? (x - me.from[0]) * hx + (z - me.from[1]) * hz : 0
    if (Math.abs(went) > 0.3 * v * dt) me.rollsBack = went < 0
    me.from = [x, z]
    // Someone who has given up, or who does one thing over and over, whatever is round them.
    if (me.act) return { t: Math.round(t), keys: me.act === 'still' ? (v > 12 ? ['s'] : []) : Math.floor(t / 1500) % 2 ? ['s'] : ['w'], act: me.act, scene, state: run.state, text, m: Math.round(run.metres), at: [Math.round(x), Math.round(z)], v: Math.round(v) / 10 }
    // The streets: the player's own choice in the chase, the GPS line to Mack's after it.
    const r = scene === 'garage' ? e.map?.route : null
    if (r?.routed && me.gps !== r.points) {
      me.gps = r.points
      const pts = Array.from(r.points, (p) => p * 10)
      me.path = makePath([...pts, ...me.bay])
      me.s = -1
    } else if (scene !== 'garage' && me.path !== chase) { me.path = chase; me.s = -1 }
    const path = me.path, town = path !== chase || me.s > rampEnd
    let on = me.s < 0 ? path.project(x, z, 0, Infinity) : path.project(x, z, me.s - 150, me.s + 500)
    if (on.d > 260) on = path.project(x, z, 0, Infinity)
    me.s = on.s
    // As wide as the road stays over the next seconds: the deck loses two lanes at the fork.
    let half = 75
    if (!town) for (let d = 0, l = 9; d <= Math.max(150, v * 2.2); d += 50) { l = Math.min(l, lanesAt(Math.min(on.s + d, rampEnd - 1))); half = (l * LANE) / 2 }
    // Nobody drives with the mirror on the parapet: a metre and a half of it is left, or a lane's own half metre on two lanes.
    const edge = half - WIDE - (town ? 0 : half > LANE ? 14 : 5)

    // ── What the prompt asks ──
    const said = me.passive ? {} : me.said
    if (fresh && !me.passive) {
      if (said.lane) me.wish = said.lane === 'right' ? 50 : said.lane === 'left' ? -50 : 0
      if (said.from) {
        // Away from it if there is a lane to go to, else on the brakes and let it go by.
        const to = on.right + (said.from === 'left' ? 40 : -40)
        if (Math.abs(to) <= edge + 8) me.wish = to; else me.brakeTill = t + 1300
      }
      if (said.brake) me.brakeTill = t + 1300
    }
    me.wish = Math.max(-edge, Math.min(edge, me.wish))
    // Keep right where the street runs both ways, as the traffic does.
    const ours = path.spot(on.s), both = town && path !== chase && runsBothWays(e.street.roads(x, z, 120, 200), x, z, ours.dx, ours.dz)
    if (town) me.wish = t < me.roundTill ? me.round : both ? 18 : 0

    // ── What is in the way ──
    const reachS = Math.max(220, Math.min(900, v * 2.2))
    const about = carsBy(e, car, x, z, reachS + 60), cars = about.filter((c) => {
      const dx = c.x - x, dz = c.z - z, a = dx * hx + dz * hz
      return Math.hypot(dx, dz) > 8 && a > -40 && Math.abs(c.y - y) < 45
    }).map((c) => {
      const p = path.project(c.x, c.z, on.s - 60, on.s + reachS + 80), q = path.spot(p.s), along = Math.cos(c.heading) * q.dx + Math.sin(c.heading) * q.dz
      const side = Math.abs(Math.sin(c.heading) * q.dx - Math.cos(c.heading) * q.dz)
      return { id: c.id, s: p.s - on.s, right: p.right, v: c.v * along, long: (c.long * Math.abs(along) + c.wide * side) / 2, wide: (c.wide * Math.abs(along) + c.long * side) / 2, d: p.d, wait: c.wait, waitReason: c.waitReason, parked: c.kind === 'parked', police: c.emergency === 'police', model: c.modelId }
    }).filter((c) => c.d < 110)
    // A wall, a post, a parked van: cells at bumper height. On the decks the parapets are the lanes' edges instead.
    const wall = (px, pz) => {
      if (!town) return false
      const g = Math.round(e.ground(px / 10, pz / 10) * 10)
      if (Math.abs(g - y) > 60) return false
      const filled = (up) => { const k = e.kind(px, g + up, pz) & 15; return k !== 0 && k !== 5 }
      return filled(7) && filled(9)
    }
    // The road behind, straight back: to a car, or in the streets a wall.
    const clearBehind = () => {
      let room = 250
      for (const c of carsBy(e, car, x, z, 320)) {
        const dx = c.x - x, dz = c.z - z, a = -(dx * hx + dz * hz), along = Math.abs(Math.cos(c.heading) * hx + Math.sin(c.heading) * hz), side = Math.sqrt(Math.max(0, 1 - along * along))
        if (a > 12 && Math.abs(c.y - y) < 45 && Math.abs(dx * hz - dz * hx) < WIDE + (c.wide * along + c.long * side) / 2) room = Math.min(room, a - HALF - (c.long * along + c.wide * side) / 2)
      }
      for (let d = 0; d < room; d += 6) if ([-8, 0, 8].some((o) => wall(x - hx * (HALF + 4 + d) - hz * o, z - hz * (HALF + 4 + d) + hx * o))) room = d
      return Math.max(0, room)
    }
    const out = town ? half - WIDE : edge
    let best = null
    const options = [], lines = []
    // The other side of a two-way street is only for going round what does not move.
    for (let o = both && t > me.roundTill ? 8 : -Math.floor(out / 8) * 8; o <= out; o += 8) lines.push(o)
    // Off the street already, it can also go on beside it: a car standing between it and the street is no wall ahead.
    if (Math.abs(on.right) > out) lines.push(on.right)
    for (const o of lines) {
      let free = reachS, by = null
      for (const c of cars) {
        // The car as it will be when we get there, at the speed each has now.
        const gap = c.s - c.long - HALF
        if (c.s + c.long < -HALF) continue
        // (One beside us has only to clear: daylight is for the ones ahead.)
        const room = c.wide + WIDE + (standingTransit(c) ? 10 : gap < 0 ? 0 : 5)
        // One alongside now is a wall to whatever lies beyond it.
        if (Math.abs(c.s) < c.long + HALF && Math.sign(c.right - on.right) === Math.sign(o - on.right) && Math.abs(o - on.right) > Math.max(0, Math.abs(c.right - on.right) - room)) { free = 0; by = c; continue }
        // Nobody swerves round the car in front as it pulls away.
        const left = scene === 'garage' && t > me.roundTill && staysBehind(c, { gap, right: on.right, room }) ? gap : roadTo(c, { gap, v, right: on.right, o, room })
        if (left < free) { free = left; by = c }
      }
      for (let d = 30; d < Math.min(free, 420); d += 18) {
        const q = path.spot(on.s + d), k = Math.min(1, d / Math.max(60, v * 0.9)), at = on.right + (o - on.right) * k
        if (wall(q.x - q.dz * at, q.z + q.dx * at) || wall(q.x - q.dz * (at - 9), q.z + q.dx * (at - 9)) || wall(q.x - q.dz * (at + 9), q.z + q.dx * (at + 9))) { if (d < free) { free = d; by = { wall: true, s: d } } break }
      }
      const cost = (1 - free / reachS) * 260 + Math.abs(o - me.wish) * 0.9 + Math.abs(o - me.offset) * 0.5
      options.push({ o, free, by, cost })
      if (!best || cost < best.cost) best = { o, free, by, cost }
    }
    me.offset = me.passive ? 0 : best.o

    // ── How fast ──
    let want = cruise
    const m = on.s / 10
    if (!town && m > 3290) want = m > 3640 && m < 3830 ? 240 : 290
    if (town) want = path === chase ? 210 : 170
    if (said.boost) want = 420
    if (said.hide && scene === 'hide') want = 55
    // Bends ahead: the speed each can be taken at, and the road there is to slow in.
    // The line is drawn with corners; a deck's lanes let a car round one over a longer way than a street does.
    const reach = town ? 35 : 100
    for (let d = 0; d < Math.min(1100, v * v / 110 + 120); d += 25) {
      const a = path.spot(on.s + d - reach), b = path.spot(on.s + d + reach), turn = Math.abs(Math.atan2(a.dx * b.dz - a.dz * b.dx, a.dx * b.dx + a.dz * b.dz)) / (2 * reach)
      if (turn > 1e-4) want = Math.min(want, Math.sqrt(75 / turn + 110 * Math.max(0, d - 20)))
    }
    if (me.path !== chase && me.path.length - on.s < 260) want = Math.min(want, 70)
    if (!me.passive && best.by && best.free < reachS) {
      const lead = best.by.wall ? 0 : Math.max(0, best.by.v)
      want = Math.min(want, scene === 'garage' ? followsAt(best.free, lead) : lead + Math.sqrt(Math.max(0, 2 * 60 * (best.free - 25))))
    }
    if (t < me.brakeTill) want = Math.min(want, 200)
    if (scene === 'garage' && cars.some((c) => standingTransit(c) && c.s + c.long > -HALF && c.s - c.long < 150 && Math.abs(c.right - me.offset) < 70)) want = Math.min(want, 90)
    // The police do not stop for a light, and nor does anyone they are after.
    const standing = best.by && (best.by.wall || best.by.v < 15) ? best.free : Infinity, light = scene === 'garage' && path !== chase ? lightAhead(e, path, on.s, x, z, v, standing) : Infinity
    if (light < Infinity) {
      want = Math.min(want, Math.sqrt(2 * 60 * Math.max(0, light - 5)))
      // Standing at one, or in the queue for it, is not waiting for the car ahead to move. A junction that stays full is,
      // and so is a car at the kerb with nobody in it, and one that itself waits for a car left in its way: that may be ours.
      if (!best.by?.parked && best.by?.wait !== 'struck' && best.by?.wait !== 'vehicle' && lightAhead(e, path, on.s, x, z, v, Infinity) < Infinity) me.waited = 0
    }

    // Out of an alley or a side street, the cars that cross are looked for: waited for at first, then only the near ones.
    const meets = scene === 'garage' && path !== chase ? crossing({ cars: about.filter((c) => Math.abs(c.y - y) < 45), at: (d) => { const q = path.spot(on.s + d); return { x: q.x - q.dz * me.offset, z: q.z + q.dx * me.offset } }, hx, hz, v, ahead: me.yielded > 8 ? 0.8 : 2 }) : Infinity
    if (meets < Infinity) { want = Math.min(want, Math.sqrt(2 * 60 * Math.max(0, meets - 50))); me.yielded += v < 15 ? dt : 0; me.waited = 0 } else if (v > 60) me.yielded = 0

    // ── Stuck: back off and try the other side, as anyone would; a queue is waited for, though not with the police behind ──
    if (v > 15) { me.stillMost = Math.max(me.stillMost, me.stillFrom ? t - me.stillFrom : 0); me.stillFrom = 0 } else me.stillFrom ||= t
    if (!me.passive && !(said.hide && scene === 'hide')) {
      const back = backsOff(me, { t, dt, v, want, patience: scene === 'garage' && best.by && standingTransit(best.by) && best.by.wait !== 'struck' && best.by.wait !== 'vehicle' ? Infinity : scene === 'garage' && best.by?.wait !== 'struck' && !best.by?.parked ? 15 : 1.4, behind: v > 15 ? 0 : clearBehind(), x, z })
      // Between two wrecks with no room behind, a person leans on the gas: the one ahead gives, or the game offers Unstuck.
      // (Not a driver in a queue: that one is waited for.)
      if (back < 0 && (scene !== 'garage' || best.by?.wall || best.by?.wait === 'struck')) me.pushTill = t + 4000
      if (back > 0) {
        // Round what is in the way, if there is a way: the line to take is picked before backing, so that the nose comes out pointing at it.
        const c = best.by && !best.by.wall ? best.by : null, all = []
        for (let o = -Math.floor(out / 8) * 8; o <= out; o += 8) all.push(o)
        const open = (o) => { for (let d = 20; d < c.s + c.long + 60; d += 12) { const q = path.spot(on.s + d); for (const w of [-WIDE, 0, WIDE]) if (wall(q.x - q.dz * (o + w), q.z + q.dx * (o + w))) return false } return true }
        const round = c && wayRound(c, { cars, lines: all, right: on.right, room: WIDE + 5, open })
        me.round = round ?? me.wish
        me.backTill = t + back; me.roundTill = t + back + 10_000
        // With nothing in the way on our line it is the turn that was too wide: back with the nose coming round to the road.
        const g = path.spot(on.s + 110), gx = g.x - g.dz * me.wish - x, gz = g.z + g.dx * me.wish - z, bend = backingTurn(-gx * hz + gz * hx, gx * hx + gz * hz)
        me.backTurn = round !== null ? (Math.abs(round - on.right) < 8 ? 0 : round > on.right ? -1 : 1) : bend || (best.o >= on.right ? -1 : 1) * (me.backs % 2 ? -1 : 1)
        me.reversed.push({ t: Math.round(t), ms: Math.round(back), want: Math.round(want), round, by: best.by && { wall: best.by.wall, v: best.by.v, wait: best.by.wait, s: Math.round(best.by.s) } })
      }
    }
    const backing = t < me.backTill, pushing = !backing && t < me.pushTill
    if (me.stillFrom && t - me.stillFrom > 8000 && me.jammed !== me.stillFrom) { me.jammed = me.stillFrom; me.jams.push({ scene, state: run.state, ...jam(e, car, w, t) }) }

    // The game's own way out of a jam, taken as a player would: read it for a second, then press the key it names.
    const offer = document.querySelector('#recovery-prompt'), offering = offer && !offer.hidden && /^Stuck\? Press/.test(offer.textContent.trim())
    if (!offering) me.offered = 0; else me.offered ||= t
    if (!me.passive && me.offered && t - me.offered > 1000) {
      me.offered = me.pushTill = 0
      me.unstuck.push({ t: Math.round(t), at: [Math.round(x), Math.round(z)], scene, state: run.state })
      return { t: Math.round(t), keys: ['Backslash'], scene, state: run.state, text, m: Math.round(run.metres), at: [Math.round(x), Math.round(z)], v: Math.round(v) / 10, unstuck: true }
    }

    // ── Steering: aim at a point ahead on the wanted line; a key is down for as much of the time as the bend asks ──
    const look = Math.max(75, Math.min(260, v * 0.55 + 35)), q = path.spot(on.s + look)
    const tx = q.x - q.dz * me.offset - x, tz = q.z + q.dx * me.offset - z, dist = Math.hypot(tx, tz) || 1
    const side = -tx * hz + tz * hx, ahead = tx * hx + tz * hz, bend = (2 * side) / (dist * dist)
    const full = Math.min(0.018, 118 / Math.max(1, v * v))
    let u = ahead < 0 ? Math.sign(side) : Math.max(-1, Math.min(1, bend / full))
    if (backing) u = me.backTurn
    else if (me.rollsBack && v > 8) u = 0
    me.acc = Math.max(-0.12, Math.min(0.12, me.acc + (u - me.was) * dt))
    const turn = Math.abs(u) > 0.92 ? Math.sign(u) : me.acc > 0.02 ? 1 : me.acc < -0.02 ? -1 : 0
    me.was = turn

    const keys = []
    if (turn > 0) keys.push('d'); else if (turn < 0) keys.push('a')
    if (backing) keys.push('s')
    else if (pushing && v < 60) keys.push('w')
    else { const foot = pedal({ v, want, rollsBack: me.rollsBack }); if (foot) keys.push(foot) }
    if (said.boost && !backing) keys.push('Shift')
    return {
      t: Math.round(t), keys, scene, state: run.state, text, m: Math.round(run.metres), s: Math.round(on.s), right: Math.round(on.right), off: Math.round(on.d), aim: me.offset, wish: Math.round(me.wish), v: Math.round(v) / 10, want: Math.round(want) / 10,
      at: [Math.round(x), Math.round(z)], free: Math.round(best.free), light: light < Infinity ? Math.round(light) : undefined, meets: meets < Infinity ? Math.round(meets) : undefined, by: best.by && { ...best.by, s: Math.round(best.by.s), right: Math.round(best.by.right ?? 0) }, backing, pushing, rollsBack: me.rollsBack && v > 8 || undefined, near: cars.filter((c) => !c.police).length, stream: streamed(e, hx, hz), touch: cars.some((c) => c.police && Math.abs(c.s) < c.long + HALF + 8 && Math.abs(c.right - on.right) < c.wide + WIDE + 8), left: Math.round((path.length - on.s) / 10),
    }
  }
  globalThis.__player = { me, decide }
}

/**
 * Takes the wheel with the keyboard. `way` is the streets to run down (cells, x z pairs) with `spans` as the chase route
 * has them, `bay` the last few metres into Mack's (cells). `late` is how long after a prompt changes it is acted on (s).
 */
export async function takeTheWheel(page, { way, spans, bay, late = 0.6, cruise = 400, note = () => {} }) {
  await page.evaluate(install, { reads: readsPrompt.toString(), backs: backsOff.toString(), road: roadTo.toString(), past: wayRound.toString(), light: stopsAtLight.toString(), both: runsBothWays.toString(), round: carsRound.toString(), cross: crossing.toString(), nose: backingTurn.toString(), transit: standingTransit.toString(), follow: followsAt.toString(), stay: staysBehind.toString(), foot: pedal.toString(), way: Array.from(way), spans: Array.from(spans), late, cruise })
  await page.evaluate((bay) => { globalThis.__player.me.bay = bay }, bay)
  const down = new Set(), log = []
  let on = true, presses = 0
  const press = async (want) => {
    for (const k of [...down]) if (!want.includes(k)) { down.delete(k); await page.keyboard.up(k) }
    for (const k of want) if (!down.has(k)) { down.add(k); presses++; await page.keyboard.down(k) }
  }
  const driving = (async () => {
    let last = null
    while (on) {
      const now = await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(globalThis.__player?.decide()))))
      if (!now) break
      await press(now.keys)
      // A blow: more speed gone between two looks than the brakes can take off.
      if (last && now.v !== undefined && last.v !== undefined) {
        const took = Math.max(0.02, (now.t - last.t) / 1000)
        if (last.v - now.v > 3 + 14 * took) { const hit = { ...now, lost: Math.round((last.v - now.v) * 10) / 10, before: last }; log.push({ hit }); note('hit', hit) }
      }
      log.push(now)
      if (now.unstuck) note('unstuck', now)
      last = now
    }
    await press([])
  })()
  return {
    log,
    get presses() { return presses },
    /** Every prompt so far as the screen had it, with the page's time it came up (ms). */
    prompts: () => page.evaluate(() => globalThis.__player.me.prompts),
    /** Each time the car has stayed put for eight seconds, with what was round it. */
    jams: () => page.evaluate(() => globalThis.__player.me.jams),
    /** From now on it holds the gas and its lane and answers nothing (or answers again). */
    ignore: (yes) => page.evaluate((yes) => { globalThis.__player.me.passive = yes }, yes),
    /** From now on it only stands ('still') or swaps the gas and reverse ('rock'); null: it drives again. */
    act: (kind) => page.evaluate((kind) => { globalThis.__player.me.act = kind }, kind),
    async letGo() {
      on = false
      await driving
      return page.evaluate(() => { const { prompts, stillMost, frames, unstuck } = globalThis.__player.me; const gaps = frames.slice(1).map((t, i) => t - frames[i]).sort((a, b) => a - b); return { prompts, unstuck, stillMost: Math.round(stillMost), frames: { n: gaps.length, p50: gaps[gaps.length >> 1], p99: gaps[Math.floor(gaps.length * 0.99)], worst: gaps.at(-1) } } })
    },
    /** Rejects if the driving loop did. */
    driving,
  }
}

/** `drive` of engine/test/lib/drive.mjs with the keys: along `route` (metres) at a crawl, out of a bay or into one, until `until` says so. */
export async function driveByKeys(page, route, until, ms = 45_000) {
  await page.evaluate(({ route, until }) => {
    const stop = new Function('e', `return (${until})(e)`)
    let i = 0, owed = 0
    const began = performance.now()
    globalThis.__crawl = () => {
      const e = globalThis.engine, w = e.alive.riding && e.alive.where(e.alive.riding)
      if (!w || stop(e)) return { done: true, at: w ? w.at.map((v) => v / 10) : null, ms: performance.now() - began, reached: i }
      const x = w.at[0] / 10, z = w.at[2] / 10
      while (i < route.length - 1 && Math.hypot(route[i][0] - x, route[i][1] - z) < 3) i++
      let d = Math.atan2(route[i][0] - x, -(route[i][1] - z)) - Math.atan2(w.front[0], -w.front[2])
      while (d > Math.PI) d -= 2 * Math.PI
      while (d < -Math.PI) d += 2 * Math.PI
      const kmh = e.alive.telemetry?.kmh ?? 0, want = i >= route.length - 2 ? 7 : i >= 3 ? 10 : 22, keys = []
      // A key is full lock: it is tapped for the share of the time a half-turned wheel would take.
      owed += Math.max(-1, Math.min(1, d * 2.2))
      if (owed > 0.5) { keys.push('d'); owed -= 1 } else if (owed < -0.5) { keys.push('a'); owed += 1 }
      if (kmh < want) keys.push('w'); else if (kmh > want + 3) keys.push('s')
      return { keys }
    }
  }, { route, until: until.toString() })
  const down = new Set(), end = Date.now() + ms
  const press = async (want) => {
    for (const k of [...down]) if (!want.includes(k)) { down.delete(k); await page.keyboard.up(k) }
    for (const k of want) if (!down.has(k)) { down.add(k); await page.keyboard.down(k) }
  }
  try {
    for (;;) {
      const now = await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(globalThis.__crawl()))))
      if (now.done || Date.now() > end) return now
      await press(now.keys)
    }
  } finally { await press([]) }
}
