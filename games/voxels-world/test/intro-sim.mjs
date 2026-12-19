// The opening run with no GPU and no city: the real features/intro.ts, its run, press, radio and prompts, over a
// stand-in street whose cars are points with a width, a length and a pilot that keeps the core's numbers
// (engine/core/src/bodies/pilot.rs). Imported by intro-chase.mjs and intro-pacing.mjs.
//
// What it shows is the chase's decisions and their times. It does not show grip, crashes, the city's walls or how it
// feels: two cars that touch just share the overlap, and a car never takes longer to stop than BRAKE.
//
// INTRO_ROOT runs another checkout's chase in the same street.
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { readsPrompt } from './lib/reads-prompt.mjs'

const root = process.env.INTRO_ROOT ? pathToFileURL(resolve(process.env.INTRO_ROOT) + '/').href : new URL('../../../', import.meta.url).href
const sf = (p) => import(new URL(`games/voxels-world/places/sf/${p}`, root).href)
const { introFeature } = await sf('features/intro.ts')
const { downtownRoute, OPENING_M } = await sf('intro/act-zero.ts')
const { Route } = await sf('intro/chase.ts')
const { drivingPrompt } = await sf('intro/run-ui.ts')
const { createScanner } = await sf('intro/radio.ts')

const DT = 1 / 30, WIDE = 20, LONG = 46
/** What a car can do here (cells a second, a second), and how fast the core's pilot shifts lane. */
const PULL = 80, BRAKE = 100, SHIFT = 20

/** The town after the ramp, as sf-act-zero.mjs drives it: Fremont, left, then into Ecker's alley and out the other end. */
const TOWN = [[533259, 674673], [533250, 674670], [532630, 674050], [531860, 673280], [531350, 672770], [531200, 672648], [531110, 672688], [530337, 673463], [529910, 673890], [529760, 674001], [529682, 673965], [529324, 673620], [529224, 673577], [528704, 674091], [528390, 674415], [528381, 674491], [528774, 674878], [528780, 675007], [528464, 675355], [527788, 676042], [526300, 677495], [523173, 680697]]

/**
 * Drives one opening. `driver(seen)` is asked every tick for { speed (m/s), right (cells), boost?, wreck? } and is told
 * what a player can see: the prompt, the car's own place and speed, and the cruisers. `hidden(car)` is when the town's
 * walls are between the car and the police. Ends at `until(sim)` or after `most` seconds. `refuse(sim)` is when the street
 * has no room for another police car, and `mend` how many seconds the solver takes to tell the page a car is whole again.
 * `drag(cruiser, sim)` is the most a police car can go just now (cells a second), as when a bend holds it up.
 * `tick` is awaited after every tick, for what the page does between its frames.
 * `sim.wreck(m, right)` leaves a struck car on the route: it stands there, for the player and the police, until the street is restaged.
 */
export async function playIntro({ driver, hidden = () => false, until = () => false, refuse = () => false, drag = () => Infinity, mend = 0, most = 150, opening = {}, reach = async () => {}, seconds = DT, tick } = {}) {
  const route = downtownRoute(), things = new Map(), removed = [], sirens = [], wrecks = []
  const way = new Route({ points: [...route.line, ...TOWN.slice(1).flat()], spans: [0, 5, 2] })
  let ids = 1, t = 0, prompt = ['', ''], boost = false
  const prompts = [], lines = []
  const thing = (x, z, heading, v) => { const c = { id: ids++, alive: true, state: { wrecked: false, speed: v, feet: 4 }, x, z, heading, v, pilot: null }; return c }
  const car = { ...thing(0, 0, 0, 0), s: 0, right: 0 }
  // The street says which car its police drive, and every police car the mission asks for has to be that one.
  const isPolice = (o) => { if (o.emergency === 'police' && o.model !== 'the police car') throw new Error(`the mission asked for a police car of model ${o.model}`) }
  const street = {
    policeModel: () => 'the police car',
    macro: { router: null, load: async () => {} }, hasModel: () => true, warmAt() {}, snapshot: () => null,
    spawnRacer: (o) => { isPolice(o); if (refuse(sim)) return null; const c = thing(o.at[0], o.at[1], o.heading, o.speed ?? 0); things.set(c.id, c); return { id: c.id, x: c.x, y: 600, z: c.z, heading: c.heading, road: 'deck', paints: 1 } },
    spawnDriven: (o) => { isPolice(o); if (refuse(sim)) return null; const c = thing(o.at[0], o.at[2], o.heading, o.speed ?? 0); things.set(c.id, c); return { id: c.id, body: Promise.resolve(c) } },
    drive: async (id) => things.get(id) ?? null,
    release: () => true, pace: () => true, holdGrid: () => [], holdLine: () => ['deck'], hitCar: () => true,
    restage: () => wrecks.splice(0).length,
    setSiren: (id, on) => { sirens.push([id, on]); return true },
    remove: (id) => { removed.push(id); const c = things.get(id); if (c) c.alive = false; return things.delete(id) },
    where: (id, out) => { const c = things.get(id); if (!c) return false; out[0] = c.x; out[1] = 600; out[2] = c.z; out[3] = c.heading; out[4] = c.v; return true },
  }
  const radio = createScanner(() => null, (who, line) => { if (line) lines.push({ t, who, line }) })
  const hud = {
    cue: radio.cue, get onAir() { return radio.onAir }, unavailable() { throw new Error('the opening says it is unavailable') }, destroy() {},
    frame(dt, run, m, fromEnd) { radio.frame(dt, run.seen); const p = drivingPrompt(run, m, fromEnd, 'keyboard'); if (p[0] !== prompt[0]) prompts.push({ t, says: p }); prompt = p },
  }
  let made = 0, delivered = false
  const sent = []
  const put = (x, z, heading) => { const out = { s: 0, right: 0, d: 0, i: 1 }; way.project(x, z, way.nearest(x, z), out); Object.assign(car, { s: out.s, right: out.right, heading }) }
  const init = {
    opening: {
      hud, mack: { resuming: false, scene: null, begin() {}, destroy() {} }, reveal() {}, boosted: () => boost, inCar: () => true,
      delivered: () => delivered, cancelDelivery() {}, finish() {}, ...opening,
    },
    from: OPENING_M, handover: OPENING_M, street: () => street, ready: () => true, roadTop: () => 600, solid: () => false,
    los: () => !hidden(car), reach, lay: () => 1, deliver() {}, road() {}, notice() {},
    makeK3: async (at) => { made++; car.alive = true; car.state.wrecked = false; put(at.x, at.z, 0); return car },
    alive: {
      pilot(c, line, offset, speed, follow) {
        if (line) c.pilot = { way: new Route({ points: line, spans: [0, 5, 2] }), near: 0, offset, speed, follow: follow ?? null }
        else if (c.pilot) { c.pilot.offset = offset; c.pilot.speed = speed; if (follow !== undefined) c.pilot.follow = follow }
        return true
      },
      unpilot(c) { c.pilot = null },
      where: (c) => c.alive ? { at: [c.x, 600, c.z], front: [Math.cos(c.heading), 0, Math.sin(c.heading)] } : null,
      place(c, at, heading) { if (c === car) sent.push({ t, x: at[0] / 10, z: at[2] / 10 }); c.x = at[0]; c.z = at[2]; c.heading = heading; if (c === car) put(at[0], at[2], heading) },
      kick(c, v) { c.v = Math.hypot(v[0], v[2]); c.state.speed = c.v },
      refit(c) { if (mend && c.state.wrecked) c.mendsAt = t + mend; else c.state.wrecked = false }, race: { keep: false },
    },
  }
  introFeature.init(init)
  const samples = []
  const sim = { get t() { return t }, car, things, feature: introFeature, events: introFeature.events, prompts, lines, removed, sirens, samples, sent, get made() { return made }, finish() { delivered = true }, wrecks, wreck(m, right) { const q = way.spot(m * 10); wrecks.push({ ...thing(q.x - q.dz * right, q.z + q.dx * right, Math.atan2(q.dz, q.dx), 0), s: m * 10, right }) } }
  const out = { s: 0, right: 0, d: 0, i: 1 }
  const spotOn = (p, x, z) => { p.way.project(x, z, p.near || p.way.nearest(x, z), out); p.near = out.i; return { s: out.s, right: out.right } }
  while (t < most && !until(sim)) {
    t += seconds
    for (const c of [car, ...things.values()]) if (c.mendsAt <= t) { c.mendsAt = undefined; c.state.wrecked = false }
    if (introFeature.state === 'chase' || introFeature.state === 'escaped' || introFeature.state === 'pursuit') {
      const lanes = car.s < route.length ? route.spot(car.s).lanes : 4, half = (lanes * 33) / 2
      const told = car.pilot ? { speed: car.pilot.speed / 10, right: car.pilot.offset } : driver({ t, m: car.s / 10, right: car.right, speed: car.v / 10, prompt, half, town: car.s >= route.length, cops: [...things.values()], car, sim })
      boost = !!told.boost
      if (told.wreck) car.state.wrecked = true
      if (car.state.wrecked) told.speed = 0
      const v = told.speed * 10, side = 35 * seconds
      car.v += Math.max(-BRAKE * seconds, Math.min((boost ? 130 : 70) * seconds, v - car.v))
      // Steering needs speed: a car standing still does not move across the road.
      const shift = Math.min(side, Math.abs(car.v) * seconds * 0.3)
      car.right += Math.max(-shift, Math.min(shift, (told.right ?? car.right) - car.right))
      car.s += car.v * seconds
      for (const c of things.values()) {
        const p = c.pilot
        if (!c.alive || !p) { c.x += Math.cos(c.heading) * c.v * seconds; c.z += Math.sin(c.heading) * c.v * seconds; continue }
        const on = spotOn(p, c.x, c.z)
        let want = p.speed
        if (p.follow) { const k = { near: 0, way: p.way }, lead = spotOn(k, car.x, car.z), e = lead.s - p.follow.gap - (on.s + 15); want = Math.max(0, Math.min(p.speed, p.follow.lead.v + Math.max(-200, Math.min(250, 1.2 * e)))) }
        if (on.s > p.way.length - 10) want = 0
        want = Math.min(want, drag(c, sim))
        if (wrecks.some((k) => k.s > on.s && k.s - on.s < LONG + 40 && Math.abs(k.right - on.right) < WIDE)) want = c.v = 0
        c.v += Math.max(-BRAKE * seconds, Math.min(PULL * seconds, want - c.v))
        const r = on.right + Math.max(-SHIFT * seconds, Math.min(SHIFT * seconds, p.offset - on.right)), q = p.way.spot(on.s + c.v * seconds, p.near)
        c.x = q.x - q.dz * r; c.z = q.z + q.dx * r; c.heading = Math.atan2(q.dz, q.dx); c.state.speed = c.v
      }
      const pose = () => { const q = way.spot(car.s); car.x = q.x - q.dz * car.right; car.z = q.z + q.dx * car.right; car.heading = Math.atan2(q.dz, q.dx) }
      pose()
      // Cars are solid: one ahead holds the car to its own speed, one beside pushes it across and is pushed.
      for (const c of [...things.values(), ...wrecks]) {
        const dx = c.x - car.x, dz = c.z - car.z, h = car.heading, ahead = dx * Math.cos(h) + dz * Math.sin(h), aside = -dx * Math.sin(h) + dz * Math.cos(h)
        if (Math.abs(ahead) >= LONG || Math.abs(aside) >= WIDE) continue
        if (ahead > 24 && Math.abs(aside) < WIDE - 4) { car.v = Math.min(car.v, c.v); car.s -= LONG - ahead }
        // A struck car gives way to nobody: backed into, or brushed, it stays where it is.
        else if (wrecks.includes(c)) { if (ahead < -24 && Math.abs(aside) < WIDE - 4) { car.v = Math.max(car.v, 0); car.s += LONG + ahead } else car.right -= (Math.sign(aside) || 1) * (WIDE - Math.abs(aside)) }
        else if (Math.abs(ahead) <= 30) { const o = (WIDE - Math.abs(aside)) / 2, k = Math.sign(aside) || 1; car.right -= k * o; c.x += -Math.sin(h) * k * o; c.z += Math.cos(h) * k * o }
      }
      if (car.s < route.length) car.right = Math.max(10 - half, Math.min(half - 10, car.right))
      pose()
      car.state.speed = car.v
    }
    introFeature.onTick(seconds, { worldRate: 1 })
    samples.push({ t, m: car.s / 10, right: car.right, v: car.v / 10, scene: introFeature.scene, state: introFeature.state, cops: introFeature.police.length })
    await 0; await 0; await 0; await 0
    await tick?.()
  }
  const events = introFeature.events.map((e) => ({ ...e })), police = introFeature.police
  // Where each of its police stands as it ends: the teardown takes them off.
  const places = police.map((id) => things.get(id)).filter(Boolean).map((c) => ({ id: c.id, x: c.x / 10, z: c.z / 10 }))
  introFeature.destroy()
  return { ...sim, t, events, police, places, scene: samples.at(-1)?.scene }
}

/** Holds the lane and the gas and answers nothing. */
export const passive = ({ m }) => ({ speed: m > 3330 ? 26 : 42.5 })

/**
 * A first-time player on a keyboard: reads the prompt and the road, and acts `late` seconds after either changes. They
 * know left, right, gas and brake, and follow what the prompt says. Nothing here reads the chase's own state.
 */
export function attentive({ late = 1, cruise = 42.5 } = {}) {
  const told = []
  let seen = '', lane = 0, brake = 0, said = ['', '']
  return ({ t, m, right, speed, prompt, half, town, cops, car }) => {
    const key = prompt.join('|').replace(/\d+ m/, '')
    if (key !== seen) { seen = key; told.push({ t: t + late, prompt }) }
    while (told.length && t >= told[0].t) {
      said = told.shift().prompt
      const does = readsPrompt(...said)
      if (does.lane) lane = does.lane === 'right' ? 50 : does.lane === 'left' ? -50 : 0
      if (does.from) lane = does.from === 'left' ? Math.min(half - 12, right + 40) : Math.max(12 - half, right - 40)
      if (does.brake) brake = t + 1.3
    }
    const ramp = m > 3290 && !town
    // A cruiser nosed in or slow ahead in this lane: go round it, as anyone looking at the road would.
    const h = car.heading
    for (const c of cops) { const dx = c.x - car.x, dz = c.z - car.z, a = dx * Math.cos(h) + dz * Math.sin(h), b = -dx * Math.sin(h) + dz * Math.cos(h); if (a > 60 && a < 450 && Math.abs(b) < 22 && c.v < car.v - 40) lane = Math.max(12 - half, Math.min(half - 12, right + (right + b > 0 ? -34 : 34))) }
    if (ramp) lane = Math.max(12 - half, Math.min(half - 12, lane))
    const want = town ? (/Hold/.test(said[0]) ? 36 : /Boost/.test(said[0]) ? 30 : 17) : ramp ? (m > 3640 && m < 3830 ? 24 : 29) : cruise
    return { speed: t < brake ? Math.min(speed, 22) : want, right: lane, boost: town && /Hold/.test(said[0]) }
  }
}
