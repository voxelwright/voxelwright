import { getActiveSimClock } from '../../../engine/runtime/sim-clock.ts'
import assert from 'node:assert/strict'
import { file, player } from './cast.mjs'
import { lowest, shoeVertices } from './skin.mjs'
import { rows } from '../../../engine/page/edits.ts'
import { numbers } from '../../../engine/page/living.ts'
import { BODY, ON_FOOT, PACES, paceOf, person } from '../../../engine/page/person.ts'
import { read } from '../../../engine/page/told.ts'
import { createAnimInstance, crowdVariety, stepCharacterAnim } from '../../characters/character-anim.ts'
import { limbRigFor } from '../../characters/character-ik.ts'

globalThis.matchMedia ??= () => ({ matches: false })
const wasm = new WebAssembly.Module(file('page/core.wasm'))

/** As fast as a stick takes a body without its sprint (cells a second). */
export const JOGS = ON_FOOT.top * PACES.jog
/** How far a stick is pushed for a pace of `strength` times 45 cells a second, or for a jog where that is faster. */
const pushFor = (strength) => { let by = 0; while (by < 1 && ON_FOOT.top * paceOf(by) < Math.min(JOGS, strength * 45) - 1e-6) by += 0.001; return Math.min(1, by) }

/** `slope`: how much the drawn road climbs a cell toward yaw 0, `relief`: how far its surface stands out of that plane, as
 * paint, ruts and patches do, `kerb`: the x from which the ground stands a cell higher, and `skip`: how high over it the
 * body rides, as it does running downhill (cells). The motor still runs on its level pad. */
export function street(fps, { wall = false, carry = false, asset = player, own = true, mesh = asset, wide = false, slope = 0, relief = 0, kerb = Infinity, skip = 0, observe, override } = {}) {
  const rig = limbRigFor(asset), shoes = shoeVertices(mesh, rig)
  const dt = 1 / fps, road = (x, z) => 513 + slope * (4060 - z)
  const surface = (x, z) => road(x, z) + (relief && relief * Math.sin(0.9 * x) * Math.sin(0.7 * z)) + (x >= kerb ? 1 : 0)
  const core = new WebAssembly.Instance(wasm, {}).exports
  const pad = []
  // A fuzz seed can keep running in one direction for the full 30 seconds.
  const reach = 30 * ON_FOOT.top + 32
  const [x0, x1, z0, z1] = wide ? [700-reach, 700+reach, 4060-reach, 4060+reach] : [500, 950, 3700, 4200]
  for (let z = z0; z < z1; z++) pad.push(x0, x1, 512, z, 8)
  if (wall) for (let y = 513; y < 546; y++) pad.push(640, 760, y, 4036, 8)
  const edit = rows(pad, [x0, 512, z0, x1, wall ? 546 : 513, z1])
  const ptr = core.edits_room(edit.words.length)
  new Int32Array(core.memory.buffer, ptr, edit.words.length).set(edit.words)
  core.world_edit(-1)

  const from = [], stick = [0, 0]
  let ask, reply
  const me = person({
    send(msg) { if (msg.walk) ask = msg },
    wake() {}, own, kind: () => 0, seed: 1, hud: {}, folk: { from },
    pose: { x: 70, y: 53, z: 406, yaw: 0, pitch: 0 },
    input: { push: () => () => {}, turn: () => [0, 0], held: () => false, stick },
  })
  me.walk(true)
  core.living_figure(698, 516, 4059, ...BODY)
  const id = core.living_last(), motor = numbers(ON_FOOT), address = core.edits_room(motor.length)
  new Float32Array(core.memory.buffer, address, motor.length).set(motor)
  core.living_motor(id, motor.length)
  const step = (elapsed = dt) => {
    const words = core.bodies_advance(elapsed)
    return read(new Uint32Array(core.memory.buffer, core.bodies_words(), words))
  }
  me.heard({ figure: id, spawned: id, bodies: 1 }, step())
  const hear = result => me.heard({ step: true, steps: core.bodies_last_steps(), bodies: 1 }, result)
  for (let j = 0; j < 2 * fps; j++) { me.frame(dt); hear(step()) }

  ask = null
  let frame = 0, old = me.feet.at
  const inst = createAnimInstance(asset, crowdVariety(1, asset.name, true))
  const toe = (node, origin) => {
    const m = inst.model, w = inst.worldMats, b = 16 * node + 12
    return origin.map((v, k) => v + m[12+k] + m[k]*w[b] + m[4+k]*w[b+1] + m[8+k]*w[b+2])
  }
  return (strength, yaw = 0, late = false, bodyRate = 1) => {
    me.clock = bodyRate
    const by = pushFor(strength)
    stick[0] = by * Math.sin(yaw)
    stick[1] = -by * Math.cos(yaw)
    me.frame(dt)
    const t = frame++ / fps
    const p = from[0](null, t)[0]
    assert.ok(Math.abs(p.at[1] - 513) < 0.01, 'stay on the pad')
    if (slope || skip || p.at[0] >= kerb) p.at = [p.at[0], road(p.at[0], p.at[2]) + (p.at[0] >= kerb ? 1 : 0) + skip, p.at[2]]
    p.footGround = relief || kerb < Infinity ? surface : road
    if (carry) p.weaponAnim = { tool: 'sixSeven', ads: false, fireAge: Infinity }
    const origin = frame % 2 ? [700, 513, 4060] : [640, 513, 4096]
    const pose = stepCharacterAnim(inst, p, origin, t, override?.(t))
    const speed = fps * Math.hypot(p.at[0] - old[0], p.at[2] - old[2])
    old = p.at
    if (ask) {
      const { heading, go, side } = ask.walk
      core.living_walk(id, heading, go, side, 0, 0)
      if (own) reply = step(ask.tick)
      ask = null
    }
    if (!own) reply = step(dt * getActiveSimClock().unpausedRate)
    if (!late && reply) {
      hear(reply)
      reply = null
    }
    observe?.({ inst, pose, origin, p, t, speed, shoes })
    // Heights are over the road as it lies: shear the slope out of the joints before looking for the lowest vertex. What
    // stands out of that plane is looked up under each vertex.
    const m = inst.model, joints = slope ? inst.currJoints.slice() : inst.currJoints
    if (slope) for (let j = 0; j < joints.length; j += 4) joints[j+1] += slope * (m[2]*joints[j] + m[10]*joints[j+2]) / m[5]
    const uneven = p.footGround === surface && ((x, z) => {
      const wx = origin[0] + m[0]*x + m[8]*z + m[12], wz = origin[2] + m[2]*x + m[10]*z + m[14]
      return (surface(wx, wz) - road(wx, wz)) / m[5]
    })
    const contacts = shoes.map(v => lowest(mesh, joints, v, uneven || undefined))
    const soles = contacts.map(c => c.y * m[5] + m[13] - slope * (4060 - origin[2] - m[14]))
    if (observe) return { contacts, soles, speed, clip: pose.activeClipIndex, rate: inst.activeRate, facing: inst.facing }
    return { speed, clip: pose.activeClipIndex, time: inst.activeTime, rate: inst.activeRate, facing: inst.facing, soles,
      wrist: toe(asset.bones.leftHand, origin), toes: [toe(rig.toeL, origin), toe(rig.toeR, origin)] }
  }
}

export function* interruptions(fps, seed = 1405) {
  const random = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed * n / 2**32)
  }
  // 30 seconds of cuts, releases and re-starts, including a new direction
  // before the previous blend finishes. Occasionally deliver a late reply.
  let strength = 0, yaw = 0, change = 0, switches = 0
  for (let f = 0; f < fps * 30; f++) {
    if (f / fps >= change) {
      change += [0.067, 0.12, 0.25, 0.44, 0.67, 0.87][random(6)]
      strength = [0, 0, 0.2, 0.32, 0.6, 1][random(6)]
      yaw += (random(9) - 4) * Math.PI / 4
      switches++
    }
    yield { frame: f, strength, yaw, late: f % 17 === 8, switches }
  }
}
