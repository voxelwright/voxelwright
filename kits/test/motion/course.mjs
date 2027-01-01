// A body run by the keys over a course of blocks (#2498): the page's own mover on the built core, with the clips it is drawn by.
import { file, player } from './cast.mjs'
import { outlineOf } from '../../open-world/street/drawn-cars.ts'
import { boxes } from '../../../engine/page/edits.ts'
import { numbers } from '../../../engine/page/living.ts'
import { bandOf, outOfBand, wordsOf } from '../../../engine/page/decks.ts'
import { BODY, ON_FOOT, person } from '../../../engine/page/person.ts'
import { read } from '../../../engine/page/told.ts'
import { createAnimInstance, crowdVariety, drawnJointsOf, stepCharacterAnim } from '../../characters/character-anim.ts'
import { takesOf } from '../../characters/character-takes.ts'
import { stepNearEye } from '../../characters/near-eye.ts'

globalThis.matchMedia ??= () => ({ matches: false })
const wasm = new WebAssembly.Module(file('page/core.wasm'))

/** The floor's top, and where the body starts: it looks along -z. */
export const FLOOR = 513, START = [700, 4060]
const PAD = FLOOR

const HZ = 30
/** A way through points `[t, f, u]`, from its edge. */
const ruled = (points) => {
  const seconds = points.at(-1)[0], n = Math.round(seconds * HZ) + 1, out = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    const t = i / HZ, k = Math.max(1, points.findIndex((p) => p[0] >= t)), a = points[k - 1], b = points[k], u = Math.min(1, (t - a[0]) / (b[0] - a[0]))
    out[i * 3] = a[1] + (b[1] - a[1]) * u; out[i * 3 + 1] = a[2] + (b[2] - a[2]) * u
  }
  return out
}
const take = (points, { plant, land, depth = 3, floor = -9.5, past = false, grips = [] }) => ({ seconds: points.at(-1)[0], hz: HZ, way: ruled(points), plant, land, depth, floor, past, grips })
const both = (from, to) => [{ right: false, from, to, f: 1.5, r: -2 }, { right: true, from, to, f: 1.5, r: 2 }]
const over = take([[0, -20, -9.5], [0.35, -5, -6], [0.55, 4, 1], [0.8, 16, -9.5], [1, 28, -9.5]], { plant: 0.35, land: 0.8, past: true, grips: both(0.35, 0.55) })
const onto = (rise, seconds) => take([[0, -14, -rise], [0.3, -4, -rise + 3], [seconds * 0.7, -2, -2], [seconds, 5, 0]], { plant: 0.3, land: seconds, depth: 20, floor: -rise, grips: both(0.3, seconds * 0.8) })
const flat = (length, seconds, land) => take([[0, 0, 0], [seconds, length, 0]], { plant: 0.05, land, floor: 0 })
/** Every move, drawn with a ruler: for what the body does whatever the recordings are. */
export const RULED = {
  vaultSpeed: over, vaultKong: over, vaultStep: over, hoodSlide: over, mantleRun: onto(10, 0.8), mantleHigh: onto(17, 1.2), wallClimb: onto(25, 1.6), ledgeClimb: onto(20.5, 1.1),
  ledgeHang: flat(0, 2, 2), ledgeHop: flat(0, 0.8, 0.8), shimmyL: flat(0, 1, 1), shimmyR: flat(0, 1, 1), wallUp: flat(0, 1, 1), leap: flat(50, 1, 0.9), dropRoll: flat(40, 1, 0.9), landHeavy: flat(4, 1, 0.9), slide: { ...flat(60, 1.9, 1.7), low: [0.7, 1.35] },
}

/** What one of the fleet is round, as a street tells it (decks.ts). */
export const outline = (id) => { const spec = JSON.parse(new TextDecoder().decode(file(`page/valet/${id}.json`))); return outlineOf({ ...spec, id, front: spec.motor.front }) }
/** A place of the course's from the middle of a car's road, in the car's own axes: ahead, up, to its right. */
export const onCar = (at, { at: [x, y, z], heading: h = 0 }) => {
  const dx = at[0] - x, dz = at[2] - z
  return [dx * Math.sin(h) + dz * Math.cos(h), at[1] - y, dx * Math.cos(h) - dz * Math.sin(h)]
}

/** The page's picture from an eye (`person.ts` `pose`, metres) as the renderer is told it: 70 degrees high, 16 to 9. */
export const viewOf = ({ x, y, z, yaw, pitch }, aspect = 16 / 9, tanHalf = Math.tan(35 * Math.PI / 180)) => {
  const s = Math.sin(yaw), c = Math.cos(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch)
  return { eye: [x * 10, y * 10, z * 10], right: [c, 0, s], up: [-s * sp, cp, c * sp], forward: [s * cp, sp, -c * cp], tanHalf, aspect }
}

/**
 * `blocks`: boxes `[x0, y0, z0, x1, y1, z1]` over the floor (y 0 its top, z how far ahead of the start, both ends of each
 * from low to high), `floor`: how far ahead the floor itself goes, `own`: whether the body is this page's (a shared world).
 * `slope`: rise per cell along -Z for the drawn road only, as in street(). The motor stays on the pad.
 * `beforePose`: change a frame's ground samples or contact flags just before animation.
 * `world`: a core that holds a place of its own, instead of the blocks, and the body's start in it: `{ core, at: [x, z], yaw }`.
 * `cars`: what drives there at a time, `(t) => [{ rows, at, heading, vel, turning }]` (decks.ts): `at` as a block's corner is told, the
 * middle of it on its road, `heading` clockwise from the way the body starts out, `vel` along z, `turning` radians a second.
 * `late`: frames drawn after the core has said which body is its own and before it has said where that is, as in a page
 * whose world is in a worker, with the keys held.
 * `render`: the page's own renderer (`motion/renderer.ts`, worn with the same `asset`), which then draws the body: `hidden` is what it left out, and `drawn` what it uploaded.
 * Returns `step(keys, stick, dt)`: one frame with those keys held, `dt` seconds of it (1 / `fps`), and `put(blocks, kind)`: more blocks, or with a kind of 0 none there.
 */
export function course({ fps = 60, blocks = [], floor = 700, slope = null, beforePose, own = false, asset = player, takes = true, world = null, late = 0, cars = null, render = null } = {}) {
  const dt = 1 / fps, core = world?.core ?? new WebAssembly.Instance(wasm, {}).exports, [sx, sz] = world?.at ?? START, yaw = world?.yaw ?? 0
  const FLOOR = world ? core.ground_at(sx, sz) : PAD
  const road = (x, z) => FLOOR + slope * (sz - z)
  /** Fills blocks with a kind, or empties them (0). */
  const put = (list, kind = 8) => {
    const all = list.flatMap(([x0, y0, z0, x1, y1, z1]) => [sx + x0, sx + x1, FLOOR + y0, FLOOR + y1, sz - z1, sz - z0, kind])
    const edit = boxes(Int32Array.from(all), [sx - 200, FLOOR - 200, sz - 1200, sx + 200, FLOOR + 200, sz + 100])
    const ptr = core.edits_room(edit.words.length)
    new Int32Array(core.memory.buffer, ptr, edit.words.length).set(edit.words)
    core.world_edit(-1)
  }
  if (!world) put([[-120, -1, -100, 120, 0, floor], ...blocks])

  /** What was heard of the body: steps, landings, hands and shoes on things (`FootSound`), each with its time. */
  const heard = []
  const from = [], keys = new Set(), stick = [0, 0]
  let pushed = null, asks = [], ticks = [], t = 0
  const pose = { x: sx / 10, y: FLOOR / 10 + 1.7, z: sz / 10, yaw, pitch: 0 }
  const me = person({
    send(msg) { if (msg.walk) ticks.push(msg); else asks.push(msg) },
    onFoot(event) { heard.push({ ...event, t }) }, wake() {}, own, kind: (x, y, z) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)), seed: 1, hud: {}, folk: { from },
    columns: (...q) => { const at = core.world_columns(...q); return at ? new Uint32Array(core.memory.buffer, at, q[5] * q[6] * 3) : null },
    pose,
    input: { push: (l) => { pushed = l; return () => {} }, turn: () => [0, 0], held: (code) => keys.has(code), stick, thumb: null },
  })
  // The cars as a street has them: where they are drawn, as things to stand on, and pushing out who stands in them.
  const decksNow = () => cars(t).map((c, i) => {
    // (The body looks along -z, and a model's nose is its own x.)
    const yaw = Math.PI / 2 - (c.heading ?? 0), way = c.heading ?? 0
    return { of: kept[i] ??= {}, rows: c.rows, at: [sx + c.at[0], FLOOR + c.at[1], sz - c.at[2]], rot: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], vel: [Math.sin(way) * c.vel, 0, -Math.cos(way) * c.vel], turning: c.turning ?? 0, lives: false }
  }), kept = []
  if (cars) {
    me.decks = (x, z, reach, out) => { const all = decksNow(); all.forEach((d, i) => { out[i] = d }); return all.length }
    const band = [0, 0, 0, 0], by = [0, 0]
    me.footPushOut = (x, y, z, radius) => {
      let px = 0, pz = 0
      for (const d of decksNow()) {
        const a = -2 * Math.atan2(d.rot[1], d.rot[3]), c = Math.cos(a), s = Math.sin(a), dx = x - d.at[0], dz = z - d.at[2]
        if (!bandOf(d.rows, y - d.at[1] + 4, y - d.at[1] + 17, band) || !outOfBand(band, c * dx + s * dz, c * dz - s * dx, radius, by)) continue
        px += c * by[0] - s * by[1]; pz += s * by[0] + c * by[1]
      }
      return px || pz ? [px, 0, pz] : null
    }
  }
  // (`true`: what the figure has clips for. Else those it is given, whether it has a clip or not.)
  if (takes) me.takes = takes === true ? () => takesOf(asset) : () => takes
  me.walk(true)
  core.living_figure(sx - 2, FLOOR + 3, sz - 1, ...BODY)
  const id = core.living_last()
  const motorOf = (motor) => { const at = core.edits_room(motor.length); new Float32Array(core.memory.buffer, at, motor.length).set(motor); core.living_motor(id, motor.length) }
  motorOf(numbers(ON_FOOT))
  const advance = (elapsed) => { const words = core.bodies_advance(elapsed); return read(new Uint32Array(core.memory.buffer, core.bodies_words(), words)) }
  const tell = () => {
    for (const { place, kick, motor, ways } of asks) {
      if (place) { core.living_place(place.id, ...place.at, ...place.rot) }
      if (kick) core.living_kick(kick.id, ...kick.speed)
      if (motor?.numbers) motorOf(motor.numbers)
      if (ways) core.living_ways(ways.id, ways.fall, ways.climb)
    }
    asks = []
  }
  const first = advance(dt)
  me.heard({ figure: id, spawned: id, bodies: 1 }, late ? { ...first, moves: [] } : first)
  if (late) {
    keys.add('KeyW'); keys.add('Space')
    for (let i = 0; i < late; i++) { me.frame(dt); ticks = []; asks = [] }
    keys.clear()
    me.heard({ bodies: 1 }, first)
  }
  const inst = createAnimInstance(asset, crowdVariety(1, asset.name, true))
  let p = null
  // (As in a page: a step is told by the drawn shoe.)
  me.treads = render ? render.treads : () => inst.matched ? inst.treads : NaN
  const drawn = (words) => { if (words.length) new Float32Array(core.memory.buffer, core.edits_room(words.length), words.length).set(words); core.bodies_drawn_cars(words.length) }
  const step = (held = [], push = [0, 0], dt = 1 / fps) => {
    for (const k of held) if (!keys.has(k)) { keys.add(k); pushed?.key?.(k) }
    for (const k of [...keys]) if (!held.includes(k)) keys.delete(k)
    stick[0] = push[0]; stick[1] = push[1]
    me.frame(dt)
    // (The page says when it asks its core for a step: till then the body is the page's own after a move.)
    if (!own) me.asked(0)
    tell()
    let told = null
    // (In a world of one's own the page tells the core of its cars; else the body does, with its walk.)
    if (cars && !own) drawn(decksNow().flatMap((d) => [...wordsOf(d), ...d.rows]))
    for (const { walk, tick, cars: words } of ticks) {
      if (words) drawn(words)
      if (walk && walk.id === id) core.living_walk(id, walk.heading, walk.go, walk.side, walk.rise, walk.jump ? 1 : 0)
      told = advance(own ? tick ?? dt : dt)
    }
    if (!ticks.length) told = advance(dt)
    ticks = []
    me.heard({ step: true, steps: core.bodies_last_steps(), bodies: 1 }, told)
    t += dt
    // (Nobody is drawn while the eye is too near: the last one stands.)
    const seen = from[0](null, t)[0], anchor = [sx, FLOOR, sz]
    p = seen ?? p
    if (seen && slope !== null) {
      const [x, y, z] = seen.at
      p = { ...seen, at: [x, road(x, z) + (y - FLOOR), z], footGround: road }
    }
    beforePose?.(p)
    if (render) {
      const drawn = render.render(seen ? p : null, viewOf(pose), t)
      return { t, p, hidden: !drawn, drawn, anchor: drawn?.anchor ?? anchor, at: [p.at[0] - sx, p.at[1] - FLOOR, sz - p.at[2]], yaw: p.yaw, take: me.climbing, core }
    }
    const drawnPose = stepCharacterAnim(inst, p, anchor, t)
    return { t, p, hidden: !seen || Boolean(p.nearEye && stepNearEye(p.nearEye, inst, p, anchor, viewOf(pose), t)), pose: drawnPose, joints: drawnJointsOf(inst), inst, anchor, at: [p.at[0] - sx, p.at[1] - FLOOR, sz - p.at[2]], yaw: p.yaw, take: me.climbing, core }
  }
  return { me, step, put, core, asset, inst, pose, heard }
}
