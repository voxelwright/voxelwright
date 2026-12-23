// A body run by the keys over a course of blocks (#2498): the page's own mover on the built core, with the clips it is drawn by.
import { file, player } from './cast.mjs'
import { rows } from '../../../engine/page/edits.ts'
import { numbers } from '../../../engine/page/living.ts'
import { BODY, ON_FOOT, person } from '../../../engine/page/person.ts'
import { read } from '../../../engine/page/told.ts'
import { createAnimInstance, crowdVariety, drawnJointsOf, stepCharacterAnim } from '../../characters/character-anim.ts'
import { takesOf } from '../../characters/character-takes.ts'

globalThis.matchMedia ??= () => ({ matches: false })
const wasm = new WebAssembly.Module(file('page/core.wasm'))

/** The floor's top, and where the body starts: it looks along -z. */
export const FLOOR = 513, START = [700, 4060]

/**
 * `blocks`: boxes `[x0, y0, z0, x1, y1, z1]` over the floor (y 0 its top, z how far ahead of the start, both ends of each
 * from low to high), `floor`: how far ahead the floor itself goes, `own`: whether the body is this page's (a shared world).
 * Returns `step(keys, stick)`: one frame with those keys held.
 */
export function course({ fps = 60, blocks = [], floor = 700, own = false, asset = player, takes = true } = {}) {
  const dt = 1 / fps, core = new WebAssembly.Instance(wasm, {}).exports, pad = []
  const [sx, sz] = START, x0 = sx - 120, x1 = sx + 120, z0 = sz - floor, z1 = sz + 100
  let top = 0, far = floor
  for (let z = z0; z < z1; z++) pad.push(x0, x1, FLOOR - 1, z, 8)
  for (const [ax, ay, az, bx, by, bz] of blocks) {
    top = Math.max(top, by); far = Math.max(far, bz)
    for (let y = ay; y < by; y++) for (let z = az; z < bz; z++) pad.push(sx + ax, sx + bx, FLOOR + y, sz - z - 1, 8)
  }
  const low = Math.min(0, ...blocks.map((b) => b[1]))
  const edit = rows(pad, [x0, FLOOR - 1 + low, sz - far, x1, FLOOR + top + 1, z1])
  const ptr = core.edits_room(edit.words.length)
  new Int32Array(core.memory.buffer, ptr, edit.words.length).set(edit.words)
  core.world_edit(-1)

  const from = [], keys = new Set(), stick = [0, 0]
  let pushed = null, asks = [], ticks = []
  const me = person({
    send(msg) { if (msg.walk) ticks.push(msg); else asks.push(msg) },
    wake() {}, own, kind: (x, y, z) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)), seed: 1, hud: {}, folk: { from },
    columns: (...q) => { const at = core.world_columns(...q); return at ? new Uint32Array(core.memory.buffer, at, q[5] * q[6] * 3) : null },
    pose: { x: sx / 10, y: FLOOR / 10 + 1.7, z: sz / 10, yaw: 0, pitch: 0 },
    input: { push: (l) => { pushed = l; return () => {} }, turn: () => [0, 0], held: (code) => keys.has(code), stick, thumb: null },
  })
  if (takes) me.takes = () => takesOf(asset)
  me.walk(true)
  core.living_figure(sx - 2, FLOOR + 3, sz - 1, ...BODY)
  const id = core.living_last()
  const motorOf = (motor) => { const at = core.edits_room(motor.length); new Float32Array(core.memory.buffer, at, motor.length).set(motor); core.living_motor(id, motor.length) }
  motorOf(numbers(ON_FOOT))
  const advance = (elapsed) => { const words = core.bodies_advance(elapsed); return read(new Uint32Array(core.memory.buffer, core.bodies_words(), words)) }
  const tell = () => {
    for (const { place, kick, motor } of asks) {
      if (place) { core.living_place(place.id, ...place.at, ...place.rot) }
      if (kick) core.living_kick(kick.id, ...kick.speed)
      if (motor?.numbers) motorOf(motor.numbers)
    }
    asks = []
  }
  me.heard({ figure: id, spawned: id, bodies: 1 }, advance(dt))
  const inst = createAnimInstance(asset, crowdVariety(1, asset.name, true))
  let t = 0
  const step = (held = [], push = [0, 0]) => {
    for (const k of held) if (!keys.has(k)) { keys.add(k); pushed?.key?.(k) }
    for (const k of [...keys]) if (!held.includes(k)) keys.delete(k)
    stick[0] = push[0]; stick[1] = push[1]
    me.frame(dt)
    tell()
    let told = null
    for (const { walk, tick } of ticks) {
      if (walk && walk.id === id) core.living_walk(id, walk.heading, walk.go, walk.side, walk.rise, walk.jump ? 1 : 0)
      told = advance(own ? tick ?? dt : dt)
    }
    if (!ticks.length) told = advance(dt)
    ticks = []
    me.heard({ step: true, steps: core.bodies_last_steps(), bodies: 1 }, told)
    t += dt
    const p = from[0](null, t)[0], anchor = [sx, FLOOR, sz]
    const pose = stepCharacterAnim(inst, p, anchor, t)
    return { t, p, pose, joints: drawnJointsOf(inst), inst, anchor, at: [p.at[0] - sx, p.at[1] - FLOOR, sz - p.at[2]], yaw: p.yaw, take: me.climbing, core }
  }
  return { me, step, core, asset, inst }
}
