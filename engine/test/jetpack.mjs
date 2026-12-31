// How the jetpack flies (#2451, page/jetpack.ts): its times and distances in metres and seconds, what sets it down, what
// is a crash and what is not, and which way the body lies. No page and no core: the body here follows as the core's motor
// does (living/flyer.rs: its climb comes to what it is told in a sixth of a second).
//
//   node engine/test/jetpack.mjs
import { createJetpack, CRASH, JET, lies, STALL } from '../page/jetpack.ts'

const failures = []
let count = 0
const check = (ok, what) => { count++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const near = (a, b, by) => Math.abs(a - b) <= by
const IDLE = { yaw: 0, pitch: 0, forward: 0, side: 0, rise: 0, boost: false, clearance: null, height: 1000, touching: false }

/** A body under a jetpack, `fps` frames a second. `floor`: the height it stands on. `block(p, v)`: what a wall leaves of its velocity. */
const flight = ({ fps = 60, floor = 0, at = [0, 1000, 0], block = null } = {}) => {
  const jet = createJetpack(), p = [...at], v = [0, 0, 0], events = []
  let t = 0
  const go = (seconds, keys, each) => {
    for (const end = t + seconds; t < end - 1e-9;) {
      const dt = 1 / fps, touching = p[1] <= floor + 0.01
      const event = jet.step(dt, { ...IDLE, height: p[1], touching, clearance: p[1] - floor < 32 ? p[1] - floor : null, ...(typeof keys === 'function' ? keys(t) : keys) })
      if (event) events.push([event, t])
      if (jet.on) {
        v[0] = jet.velocity[0]; v[2] = jet.velocity[2]
        for (let i = 0; i < 2; i++) v[1] += (jet.climbAsked - v[1]) * Math.min(1, dt / 2 * 6)
      } else v[1] -= 98 * dt
      if (block) block(p, v)
      for (let a = 0; a < 3; a++) p[a] += v[a] * dt
      if (p[1] < floor) { p[1] = floor; if (v[1] < 0) v[1] = 0 }
      const felt = jet.felt(v, dt)
      if (felt) events.push([felt, t])
      t += dt
      if (each?.({ jet, p, v, t }) === true) return
    }
  }
  return { jet, p, v, events, go, get t() { return t } }
}
const speed = (v) => Math.hypot(...v)

for (const fps of [30, 60, 144]) {
  const f = flight({ fps })
  f.jet.ignite([0, 0, 0])
  let cruiseAt = 0
  f.go(6, { forward: 1 }, ({ v, t }) => { if (!cruiseAt && speed(v) >= JET.cruise * 0.98) cruiseAt = t })
  check(cruiseAt > 1.5 && cruiseAt < 3, `at ${fps} fps it is at cruise ${cruiseAt.toFixed(2)} s from a standstill`)
  check(near(speed(f.v), JET.cruise, 6), `at ${fps} fps it cruises at ${(speed(f.v) * 0.36).toFixed(0)} km/h`)
  const from = [...f.p], stopFrom = f.t
  let stopped = 0
  f.go(5, {}, ({ v, t }) => { if (speed(v) < 5) { stopped = t - stopFrom; return true } })
  const metres = Math.hypot(f.p[0] - from[0], f.p[2] - from[2]) / 10
  check(stopped > 1 && stopped < 2.2 && metres < 60, `at ${fps} fps, let go, it stops in ${stopped.toFixed(2)} s and ${metres.toFixed(0)} m`)
  check(f.events.length === 0, `at ${fps} fps, neither is a crash or a scrape (${JSON.stringify(f.events)})`)
}

{ // Forward is north at yaw 0 and east at a quarter turn, right is right, and slow it goes level whatever the look.
  for (const [yaw, axis, sign, name] of [[0, 2, -1, 'north'], [Math.PI / 2, 0, 1, 'east']]) {
    const f = flight(); f.jet.ignite([0, 0, 0]); f.go(2, { forward: 1, yaw })
    check(f.p[axis] * sign > 300, `forward, looking ${name}, it goes ${name}`)
  }
  const f = flight(); f.jet.ignite([0, 0, 0]); f.go(1.5, { side: 1 })
  check(f.p[0] > 80 && Math.abs(f.p[2]) < 1 && f.jet.bank > 0.15, `right, looking north, it slides east and leans right (${f.jet.bank.toFixed(2)})`)
  const down = flight({ at: [0, 1000, 0] }); down.jet.ignite([0, 0, 0]); down.go(1.5, {}); const y = down.p[1]
  down.go(1, { forward: 0.12, pitch: -0.9 })
  check(down.p[1] - y > -8, `slow and looking down it does not dive (${(down.p[1] - y).toFixed(1)} cells)`)
  const dive = flight({ at: [0, 9000, 0] }); dive.jet.ignite([0, 0, 0]); dive.go(4, { forward: 1, pitch: -0.6 })
  check(dive.v[1] < -250, `at cruise it goes where it looks (${(dive.v[1] / 10).toFixed(0)} m/s down at 34 degrees)`)
}

{ // A turn: at the rate it says, banked into it, and no speed lost to a crash.
  for (const [turn, side] of [[Math.PI / 2, 'right'], [-Math.PI / 2, 'left']]) {
    const f = flight(); f.jet.ignite([0, 0, 0]); f.go(4, { forward: 1 })
    let round = 0, bank = 0, least = Infinity
    const from = f.t
    f.go(3, { forward: 1, yaw: turn }, ({ v, t, jet }) => {
      bank = Math.abs(jet.bank) > Math.abs(bank) ? jet.bank : bank; least = Math.min(least, speed(v))
      if (!round && Math.abs(Math.atan2(v[0], -v[2]) - turn) < 0.1) round = t - from
    })
    check(round > 0.5 && round < 1.3, `a quarter turn ${side} at cruise takes ${round.toFixed(2)} s`)
    check(Math.sign(bank) === Math.sign(turn) && Math.abs(bank) > 0.5 && Math.abs(bank) < 1.2, `and it banks ${side} (${(bank * 180 / Math.PI).toFixed(0)} degrees)`)
    check(!f.events.length, `and nothing of the turn is a blow (${JSON.stringify(f.events)}), slowest ${(least * 0.36).toFixed(0)} km/h`)
  }
  const about = flight(); about.jet.ignite([0, 0, 0]); about.go(4, { forward: 1 }); about.go(6, { forward: 1, yaw: Math.PI })
  check(about.v[2] > JET.cruise * 0.95 && !about.events.length, 'it turns right about and is at cruise the other way')
}

{ // The boost: how fast, how long, and back by itself.
  const f = flight(); f.jet.ignite([0, 0, 0]); f.go(4, { forward: 1 })
  let top = 0, dry = 0
  const from = f.t
  f.go(7, { forward: 1, boost: true }, ({ v, t, jet }) => { top = Math.max(top, speed(v)); if (!dry && jet.charge <= 0) dry = t - from })
  check(near(top, JET.boost, 8), `the boost comes to ${(top * 0.36).toFixed(0)} km/h`)
  check(near(dry, JET.boostSeconds, 0.1), `and is empty after ${dry.toFixed(1)} s`)
  let flips = 0, was = null
  const held = flight(); held.jet.ignite([0, 0, 0]); held.go(12, { forward: 1, boost: true }, ({ jet }) => { const on = jet.boosting > 0.5; if (was !== null && on !== was) flips++; was = on })
  check(flips <= 2, `held down for 12 s it lights once and does not stutter (${flips} changes)`)
  f.go(JET.boostBack + 0.2, { forward: 1 })
  check(f.jet.charge === 1 && near(speed(f.v), JET.cruise, 8), 'let go it is back to cruise, the boost whole again')
}

{ // Up, down, and the ceiling.
  const f = flight({ at: [0, 1, 0], floor: 1 }); f.jet.ignite([0, 0, 0]); f.go(0.9, {})
  check(f.jet.on && f.p[1] - 1 > 12 && f.p[1] - 1 < 60, `lit on the ground it lifts by itself (${((f.p[1] - 1) / 10).toFixed(1)} m)`)
  const y = f.p[1]; f.go(2, {})
  check(Math.abs(f.p[1] - y) < 15 && Math.abs(f.v[1]) < 2, `and hovers there (${((f.p[1] - y) / 10).toFixed(1)} m on)`)
  f.go(2, { rise: 1 })
  check(near(f.v[1], JET.climb, 10), `Space takes it up at ${(f.v[1] / 10).toFixed(1)} m/s`)
  f.go(6, { rise: -1 })
  check(!f.jet.on && f.events.length === 1 && f.events[0][0] === 'landed', `C sets it down with no bump, and it goes out (${JSON.stringify(f.events)})`)
  // Held up by a curb's edge under the side of the foot, which the core does not call standing: it goes out all the same.
  for (const fps of [30, 144]) {
    const edge = flight({ fps, at: [0, 60, 0], block: (p, v) => { if (p[1] <= 1.5 && v[1] < 0) v[1] = 0 } })
    edge.jet.ignite([0, 0, 0]); edge.go(5, { rise: -1 }, ({ jet }) => !jet.on)
    check(!edge.jet.on && edge.events.length === 1 && edge.events[0][0] === 'landed' && edge.p[1] < 2, `at ${fps} fps, sunk onto an edge it does not stand on, it goes out there (${JSON.stringify(edge.events)}, ${edge.p[1].toFixed(1)} cells up)`)
  }
  const sinks = flight({ at: [0, 1500, 0] }); sinks.jet.ignite([0, 0, 0]); sinks.go(3, { rise: 1 }); sinks.go(4, { rise: -1 })
  check(sinks.jet.on && !sinks.events.length, 'turned from rising to sinking in the air it stays lit')
  const high = flight({ at: [0, JET.ceiling - 3000, 0] }); high.jet.ignite([0, 0, 0]); high.go(40, { forward: 1, pitch: 1.4, boost: true })
  check(high.p[1] < JET.ceiling + 20, `it climbs no higher than ${(high.p[1] / 10).toFixed(0)} m`)
  const still = flight({ at: [0, 1, 0], floor: 1 }); still.jet.ignite([0, 0, 0]); still.go(1, {}); still.go(4, { forward: 1 })
  let low = Infinity
  still.go(3, { forward: 1, pitch: -0.25 }, ({ p }) => { low = Math.min(low, p[1] - 1) })
  check(still.jet.on && low > 2 && low < 20, `at cruise, looking into the road, it skims it (${low.toFixed(1)} cells at the least)`)
}

{ // Into a wall: head on, along it, and held against it.
  const wall = (z) => (p, v) => { if (p[2] + v[2] / 60 < z && v[2] < 0) v[2] = 0 }
  const head = flight({ block: wall(-2500) }); head.jet.ignite([0, 0, 0]); head.go(8, { forward: 1 }, ({ jet }) => !jet.on)
  check(head.events.at(-1)?.[0] === 'crashed' && !head.jet.on, `a wall head on at cruise is a crash (${JSON.stringify(head.events)})`)
  check(!head.jet.ignite([0, 0, 0]) && head.jet.stalled > 0, 'and it does not light again at once')
  head.go(STALL + 0.1, {})
  check(head.jet.ignite([0, 0, 0]), `but does after ${STALL} s`)
  const thrown = flight({ block: wall(-2500) }); thrown.jet.ignite([0, 0, 0]); thrown.go(8, { forward: 1 }, ({ jet }) => !jet.on)
  let over = 0, was = thrown.jet.lean, jump = 0
  thrown.go(STALL + 0.4, {}, ({ jet }) => { const d = Math.atan2(Math.sin(jet.lean - was), Math.cos(jet.lean - was)); over += d; jump = Math.max(jump, Math.abs(d)); was = jet.lean })
  check(over < -Math.PI * 2 && over > -Math.PI * 3 && jump < 0.45, `thrown off it, the body goes over backwards once and without a jolt (${over.toFixed(1)} rad, ${jump.toFixed(2)} a frame at most)`)
  check(Math.abs(thrown.jet.lean) < 0.1 && Math.abs(thrown.jet.bank) < 0.1, `and is upright again when the pack will light (${thrown.jet.lean.toFixed(2)}, ${thrown.jet.bank.toFixed(2)})`)
  const along = flight({ block: wall(-2500) }); along.jet.ignite([0, 0, 0]); along.go(4, { forward: 1, yaw: Math.PI / 2 }); along.p[2] = -2480
  along.go(2, { forward: 1, yaw: Math.PI / 2 - 0.15 })
  check(along.jet.on && !along.events.some(([e]) => e === 'crashed'), `along a wall at nine degrees it is none (${JSON.stringify(along.events.slice(0, 3))})`)
  const slow = flight({ block: wall(-30) }); slow.jet.ignite([0, 0, 0]); slow.go(1.2, { forward: 0.2 })
  check(slow.jet.on && !slow.events.some(([e]) => e === 'crashed'), `walked into at ${(JET.cruise * 0.2 / 10).toFixed(0)} m/s it is none`)
  slow.go(4, { forward: 1 }); const wound = speed(slow.jet.velocity)
  check(wound < CRASH * 2, `held against a wall for 4 s it winds up no speed (${(wound / 10).toFixed(0)} m/s)`)
}

{ // Which way it lies. Facing north (heading -90 degrees): leaning takes the head north, banking takes it east.
  const up = (q) => { const [x, y, z, w] = q; return [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)] }
  for (const [heading, front, right, name] of [[-Math.PI / 2, [0, 0, -1], [1, 0, 0], 'north'], [0, [1, 0, 0], [0, 0, 1], 'east'], [0.7, [Math.cos(0.7), 0, Math.sin(0.7)], [-Math.sin(0.7), 0, Math.cos(0.7)], 'south of east']]) {
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
    const leant = up(lies(heading, 0.6, 0)), banked = up(lies(heading, 0, 0.6)), both = lies(heading, 1.2, 0.8)
    check(near(dot(leant, front), Math.sin(0.6), 1e-6) && near(leant[1], Math.cos(0.6), 1e-6), `facing ${name}, it leans forward`)
    check(near(dot(banked, right), Math.sin(0.6), 1e-6), `facing ${name}, it banks to the right`)
    check(near(Math.hypot(...both), 1, 1e-9), 'and the turn is a turn')
  }
}

{ // On the body (person.ts), over a core that moves it as the flying motor would (flyer.rs, walker.rs): which way what it is told goes.
  const stub = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, append() {}, prepend() {}, remove() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [] })
  globalThis.document ??= { documentElement: stub(), head: stub(), body: stub(), createElement: stub, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
  globalThis.window ??= globalThis
  globalThis.innerWidth = 1280; globalThis.innerHeight = 720
  globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  const { person } = await import('../page/person.ts')
  const { createToldScratch } = await import('../page/told.ts')
  const ID = 7, COM = [2, 8, 1], FEET = COM[1] + 3.1, FLOOR = 200
  /** A body stood at (1000, 200, 1000), looking `yaw`; `keys(t)` held. `wall`: north of this z nothing gets. */
  const fly = ({ yaw = 0, seconds, keys, start = (me) => me.fly(), lift = 'jet', wall = -Infinity, each }) => {
    const pose = { x: 100, y: (FLOOR + 16.5) / 10, z: 100, yaw, pitch: 0 }, held = new Set(), from = [], events = [], pos = [1000, FLOOR + FEET, 1000], vel = [0, 0, 0]
    let ask = null, motor = null, modes = null, t = 0, aloft = false
    const send = (a) => { if (a.walk) ask = a.walk; if (a.motor) motor = a.motor.numbers }
    const me = person({ send, wake() {}, own: false, kind: (x, y) => (y < FLOOR ? 8 : 0), input: { held: (k) => held.has(k), turn: () => [0, 0], stick: [0, 0], push: (m) => { modes = m; return () => {} } }, hud: { panel: stub, cue: () => ({ remove() {} }), card() {}, notice() {} }, pose, folk: { from } })
    me.lift = lift
    me.onJet = (event) => events.push(event)
    me.walk(true)
    const made = createToldScratch().told
    made.figures.push({ id: ID, com: COM })
    me.heard({ figure: ID, bodies: 1 }, made)
    const dt = 1 / 60
    const answer = () => {
      const { told } = createToldScratch(), low = FLOOR + FEET
      told.moves.push({ id: ID, pos: [...pos], rot: [0, 0, 0, 1] })
      told.live.push({ id: ID, speed: 0, feet: pos[1] <= low + 0.01 ? 1 : 0, touches: 0, go: 1, turn: 0, rise: 0, aloft, frame: [0, 0, 0, 1] })
      me.heard({ step: true, steps: 2, simDt: dt, poseHorizon: 0.1, bodies: 1 }, told)
    }
    answer(); me.frame(dt); answer()
    const lit = start(me, () => modes)
    while (t < seconds) {
      t += dt
      held.clear(); for (const k of keys?.(t) ?? []) held.add(k)
      me.frame(dt)
      if (ask) {
        const top = 780, c = Math.cos(ask.heading), s = Math.sin(ask.heading), jets = me.jet.on
        if (jets) {
          if (ask.rise > 0) aloft = true
          const wx = (c * ask.go - s * ask.side) * top, wz = (s * ask.go + c * ask.side) * top, d = Math.hypot(wx - vel[0], wz - vel[2]), k = Math.min(1, 3000 * dt / (d || 1))
          vel[0] += (wx - vel[0]) * k; vel[2] += (wz - vel[2]) * k
          for (let i = 0; i < 2; i++) vel[1] += (ask.rise * top - vel[1]) * dt / 2 * 6
        } else { aloft = false; vel[1] -= 98 * dt }
        if (pos[2] + vel[2] * dt < wall && vel[2] < 0) vel[2] = 0
        for (let a = 0; a < 3; a++) pos[a] += vel[a] * dt
        if (pos[1] < FLOOR + FEET) { pos[1] = FLOOR + FEET; vel[1] = Math.max(0, vel[1]); vel[0] *= 0.8; vel[2] *= 0.8 }
      }
      answer()
      from[0]?.(null, t)
      each?.({ me, pos, vel, t, pose })
    }
    return { me, pos, vel, events, lit, pose, motor }
  }
  check(fly({ lift: null, seconds: 0.5 }).lit === false, 'with no jetpack found the fly key does nothing, and the body stays on its feet')
  const free = fly({ lift: 'free', seconds: 0 })
  check(free.lit && !free.me.on, 'where the eye may leave the body, it does as before')
  for (const [yaw, axis, sign, name] of [[0, 2, -1, 'north'], [Math.PI / 2, 0, 1, 'east'], [Math.PI, 2, 1, 'south']]) {
    let lead = 0, high = 0
    const f = fly({ yaw, seconds: 4, keys: (t) => (t > 0.6 ? ['KeyW'] : []), each: ({ me, pos }) => { high = Math.max(high, pos[1] - FLOOR - FEET); const at = me.figure?.at; if (at) lead = at[axis] - pos[axis] } })
    const other = axis === 2 ? 0 : 2
    check(f.lit && (f.pos[axis] - 1000) * sign > 900 && Math.abs(f.pos[other] - 1000) < 15 && speed(f.vel) > 540, `B and W, looking ${name}, fly the body ${name} (${((f.pos[axis] - 1000) * sign / 10).toFixed(0)} m, ${(speed(f.vel) * 0.36).toFixed(0)} km/h)`)
    check(high > 8 && lead * sign < -3, `off the ground first (${(high / 10).toFixed(1)} m), and it lies head first (its feet ${(-lead * sign / 10).toFixed(1)} m behind its middle)`)
    check(Math.abs(f.pose.x * 10 - f.pos[0]) < 80 && Math.abs(f.pose.z * 10 - f.pos[2]) < 80, 'and the eye keeps up with it')
  }
  const right = fly({ yaw: 0, seconds: 2, keys: (t) => (t > 0.6 ? ['KeyD'] : []) })
  check(right.pos[0] - 1000 > 80 && Math.abs(right.pos[2] - 1000) < 15, `D, looking north, slides it east (${((right.pos[0] - 1000) / 10).toFixed(0)} m)`)
  const crash = fly({ yaw: 0, seconds: 5, wall: -800, keys: (t) => (t > 0.6 ? ['KeyW'] : []) })
  check(crash.events.join() === 'lit,crashed' && crash.motor[0] !== 780, `into a wall it is lit, then crashed, and its motor is legs again (${crash.events})`)
  const cut = fly({ yaw: 0, seconds: 7, keys: (t) => (t < 1.6 ? ['Space'] : []), each: ({ me, t }) => { if (t > 1.6 && me.jet.on) me.fly() } })
  check(cut.events.join() === 'lit,cut' && cut.pos[1] < FLOOR + FEET + 40, 'B again puts it out, and it falls')
}

console.log('\nthe pack on the back')
{
  const { createPack, PIVOTS } = await import('../page/jetpack-pack.ts')
  const { parseWeaponGlb } = await import('../page/weapon-mesh.ts')
  const { readFileSync } = await import('node:fs')
  const file = readFileSync(new URL('../sf/weapons/jetpack.glb', import.meta.url)), glb = parseWeaponGlb(file)
  const json = JSON.parse(file.subarray(20, 20 + file.readUInt32LE(12)).toString('utf8'))
  const off = Object.entries(PIVOTS).filter(([name, at]) => { const n = json.nodes.find((m) => m.name === name)?.translation ?? (name === 'Body' ? [0, 0, 0] : null); return !n || at.some((v, i) => Math.abs(v - n[i]) > 2e-4) })
  check(!off.length && json.scenes[0].nodes.length === Object.keys(PIVOTS).length, `each part is a node of the model, turning about where the page has it (${off.map((o) => o[0])})`)
  const triangles = glb.primitives.reduce((n, p) => n + p.indices.length / 3, 0), images = json.images?.length ?? 0
  check(triangles > 5_000 && triangles < 35_000 && file.length < 3_000_000 && images === 2, `the model is ${triangles} triangles, ${images} pictures, ${(file.length / 1e6).toFixed(1)} MB`)
  const glows = (part) => glb.primitives.some((p) => p.part === part && Math.max(...p.material.emissiveFactor) > 0)
  check(['NozzleL', 'NozzleR', 'FinL', 'FinR', 'Charge1', 'Charge5'].every(glows) && !glows('FanL'), 'what lights up in it does')

  // A chest at an odd place, turned: right is (0,0,1), up is up, back is (-1,0,0): the wearer looks along +x.
  const chest = [0, 0, 1, 0, 1, 0, -1, 0, 0, 500, 60, -200]
  const inWorld = (c, p) => [0, 1, 2].map((a) => c[9 + a] + 10 * (c[a] * p[0] + c[3 + a] * p[1] + c[6 + a] * p[2]))
  // As the vertex shader does it: a held thing's x, its -z and its y (weapon-mesh.ts), in cells.
  const drawn = (h, p) => [0, 1, 2].map((a) => h[9 + a] + h[a] * p[0] * 10 + h[3 + a] * p[2] * 10 - h[6 + a] * p[1] * 10)
  const near = (a, b, by) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < by
  const out = { on: false, cruising: 0, boosting: 0, throttle: 0, charge: 1, bank: 0, stalled: 0 }
  const pack = createPack(), part = (name) => pack.mounts.find((m) => m.weaponMesh.part === name)
  check(pack.mounts.length === 0, 'there is nothing to draw before it hangs from anyone')
  pack.step(1 / 60, chest, out)
  check(pack.mounts.length === Object.keys(PIVOTS).length && pack.mounts.every((m) => near(drawn(m.handR, PIVOTS[m.weaponMesh.part]), inWorld(chest, PIVOTS[m.weaponMesh.part]), 0.01)), 'each part is on the back where the model has it, about its own pivot')
  check(near(drawn(part('Body').handR, [0, 0, 0.3]), [497, 60, -200], 0.01), 'and the pack is behind who wears it')
  const dark = part('NozzleL').weaponMesh.glow, folded = pack.tips.map((t) => [...t])
  const run = (seconds, jet, each) => { for (let t = 0; t < seconds; t += 1 / 60) { pack.step(1 / 60, chest, { ...out, ...jet }); each?.() } }
  let most = 0, last = null, fanMost = 0
  const cruise = { on: true, cruising: 1, throttle: 1 }
  run(3, cruise, () => { most = Math.max(most, pack.spread); const f = Math.atan2(part('FanR').handR[2], part('FanR').handR[0]); if (last !== null) { const d = Math.abs(Math.atan2(Math.sin(f - last), Math.cos(f - last))); fanMost = Math.max(fanMost, d) } last = f })
  check(Math.abs(pack.spread - 1) < 0.02 && most > 1.01 && most < 1.25, `at cruise the fins stand out, having sprung a little past it (${most.toFixed(2)})`)
  const reach = (tips) => Math.abs(tips[1][2] - tips[0][2])
  check(reach(pack.tips) > reach(folded) + 4 && pack.tips[0][2] < -200 && pack.tips[1][2] > -200, `the lamps go out with them, left and right (${(reach(folded) / 10).toFixed(2)} to ${(reach(pack.tips) / 10).toFixed(2)} m apart)`)
  check(fanMost > 0.05 && fanMost < Math.PI * 2 / 13 / 2, `a fan turns less than half a blade a frame, so it is seen to turn its own way (${fanMost.toFixed(2)} rad)`)
  const hot = part('NozzleL').weaponMesh.glow
  run(1, { ...cruise, boosting: 1, charge: 0.5 })
  check(dark < 0.01 && hot > 2 && part('NozzleL').weaponMesh.glow > hot * 1.6, `the burner is dark, then hot, then hotter in the boost (${dark.toFixed(1)}, ${hot.toFixed(1)}, ${part('NozzleL').weaponMesh.glow.toFixed(1)})`)
  const strip = [1, 2, 3, 4, 5].map((i) => part(`Charge${i}`).weaponMesh.glow)
  check(strip[1] > 1 && strip[2] < strip[1] && strip[2] > strip[3] && strip[4] < 0.1, `the strip shows how much boost is left, from the bottom (${strip.map((v) => v.toFixed(1))})`)
  check(pack.along[1] < -0.9 && pack.mouths.every((m) => Math.abs(m[1] - (60 - 3.74)) < 0.3 && m[0] < 498), 'the flames start at the nozzles\' mouths, behind and under, and go down from who is upright')
  run(4, { charge: 1 })
  check(pack.spread < 0.02 && part('NozzleL').weaponMesh.glow < 0.05, 'put out, it folds and cools')
  pack.step(1 / 60, null, out)
  check(pack.mounts.length === 0, 'and with nobody drawn there is none of it')
  // A frame of a fifth of a second: the spring must not run away.
  const slow = createPack(); let wild = 0
  for (let i = 0; i < 40; i++) { slow.step(0.2, chest, { ...out, ...cruise }); wild = Math.max(wild, Math.abs(slow.spread)) }
  check(wild < 1.3 && slow.mounts.every((m) => m.handR.every(Number.isFinite)), `at 5 frames a second it holds together too (${wild.toFixed(2)})`)
}

console.log(failures.length ? `${failures.length} of ${count} failed` : `all ${count} checks passed`)
if (failures.length) process.exit(1)
