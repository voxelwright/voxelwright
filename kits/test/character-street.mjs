// The player's real controller and Wasm motor have distinct clocks. Play an
// empty stretch of level street through both before measuring the drawn shoes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CHR_STATIC_FLOATS, parseCharacterPack } from '../../engine/page/character-format.ts'
import { rows } from '../../engine/page/edits.ts'
import { numbers } from '../../engine/page/living.ts'
import { BODY, ON_FOOT, person } from '../../engine/page/person.ts'
import { read } from '../../engine/page/told.ts'
import { createAnimInstance, crowdVariety, stepCharacterAnim } from '../characters/character-anim.ts'
import { limbRigFor } from '../characters/character-ik.ts'

globalThis.matchMedia = () => ({ matches: false })
const file = path => new Uint8Array(readFileSync(new URL('../../engine/' + path, import.meta.url))).buffer
const wasm = new WebAssembly.Module(file('page/core.wasm'))
const player = parseCharacterPack(file('sf/characters/style-c.chr'))
const rig = limbRigFor(player)

// Use the actual shoe mesh. A toe joint can sit above the road while
// the tip of the rotated shoe has already gone through it.
const shoes = [[], []]
for (let v = 0; v < player.vertexCount; v++) {
  const weights = [0, 0]
  for (let k = 4 * v; k < 4 * v + 4; k++) {
    const joint = player.jointNodes[player.skinJoints[k]]
    if (joint === rig.toeL || joint === rig.legL[2]) weights[0] += player.skinWeights[k]
    if (joint === rig.toeR || joint === rig.legR[2]) weights[1] += player.skinWeights[k]
  }
  for (let i = 0; i < 2; i++) if (weights[i] > 32767) shoes[i].push(v)
}
function lowest(joints, vertices) {
  const src = player.staticVertices
  let low = Infinity
  for (const v of vertices) {
    let y = 0
    const s = v * CHR_STATIC_FLOATS
    for (let k = v * 4; k < v * 4 + 4; k++) {
      const j = player.skinJoints[k] * 16
      y += player.skinWeights[k] * (joints[j+1]*src[s] + joints[j+5]*src[s+1] + joints[j+9]*src[s+2] + joints[j+13])
    }
    low = Math.min(low, y)
  }
  return low / 65535
}

function street(fps, wall = false) {
  const dt = 1 / fps
  const core = new WebAssembly.Instance(wasm, {}).exports
  const pad = []
  for (let z = 3700; z < 4200; z++) pad.push(500, 950, 512, z, 8)
  if (wall) for (let y = 513; y < 546; y++) pad.push(640, 760, y, 4036, 8)
  const edit = rows(pad, [500, 512, 3700, 950, wall ? 546 : 513, 4200])
  const ptr = core.edits_room(edit.words.length)
  new Int32Array(core.memory.buffer, ptr, edit.words.length).set(edit.words)
  core.world_edit(-1)

  const from = [], stick = [0, 0]
  let ask, reply
  const me = person({
    send(msg) { if (msg.walk) ask = msg },
    wake() {}, own: true, kind: () => 0, seed: 1, hud: {}, folk: { from },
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
  for (let j = 0; j < 2 * fps; j++) { me.frame(dt); me.heard({ step: 1, bodies: 1 }, step()) }

  ask = null
  let frame = 0, old = me.feet.at
  const inst = createAnimInstance(player, crowdVariety(1, player.name, true))
  const toe = (node, origin) => {
    const m = inst.model, w = inst.worldMats, b = 16 * node + 12
    return origin.map((v, k) => v + m[12+k] + m[k]*w[b] + m[4+k]*w[b+1] + m[8+k]*w[b+2])
  }
  return (strength, yaw = 0, late = false) => {
    stick[0] = strength * Math.sin(yaw)
    stick[1] = -strength * Math.cos(yaw)
    me.frame(dt)
    const t = frame++ / fps
    const p = from[0](null, t)[0]
    assert.ok(Math.abs(p.at[1] - 513) < 0.01, 'stay on the pad')
    p.footGround = () => 513
    const origin = frame % 2 ? [700, 513, 4060] : [640, 513, 4096]
    const pose = stepCharacterAnim(inst, p, origin, t)
    const speed = fps * Math.hypot(p.at[0] - old[0], p.at[2] - old[2])
    old = p.at
    if (ask) {
      const { heading, go, side } = ask.walk
      core.living_walk(id, heading, go, side, 0, 0)
      reply = step(ask.tick)
      ask = null
    }
    if (!late && reply) {
      me.heard({ step: 1, bodies: 1 }, reply)
      reply = null
    }
    const soles = shoes.map(v => lowest(inst.currJoints, v) * inst.model[5] + inst.model[13])
    return { speed, clip: pose.activeClipIndex, facing: inst.facing, soles, toes: [toe(rig.toeL, origin), toe(rig.toeR, origin)] }
  }
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])
const { idle, stroll, walk, run } = player.clipAliases
const cm = cells => (10 * cells).toFixed(1)

function stopTrials(fps) {
  const step = street(fps)
  const play = (strength, yaw, seconds) => Array.from({ length: Math.round(fps * seconds) }, () => step(strength, yaw))
  let start = 0, finish = 0, slip = 0, sink = 0, push = 0
  play(0, 0, 0.5)
  let previousYaw = 0
  for (const [strength, take] of [[0.2, stroll], [0.32, walk], [0.7, run], [1, run]]) {
    // Release at different points in the cycle, then turn around from rest.
    for (const duration of [1.18, 1.42, 1.65, 1.9]) {
      const yaw = duration > 1.5 ? Math.PI : 0
      const stride = play(strength, yaw, duration)
      const braking = play(0, yaw, 0.9)
      const still = braking.slice(braking.findLastIndex(f => f.speed >= 0.5) + 1)
      assert.ok(still.length > fps * 0.5 && stride.at(-1).speed > strength * 40, 'complete the run and stop')
      const moving = stride.findIndex(f => f.speed > 1)
      const first = stride.findIndex(f => f.clip !== idle)
      assert.ok(first >= 0 && stride[first].clip === take, `${fps} Hz, ${strength} should lead with the intended gait`)
      if (yaw === previousYaw) {
        const off = stride.slice(0, Math.round(0.1 * fps))
        const travel = off[0].toes.map((toe, i) => Math.max(...off.map(f => dist(toe, f.toes[i]))))
        push = Math.max(push, Math.min(...travel))
      }
      previousYaw = yaw
      start = Math.max(start, first - moving)
      finish = Math.max(finish, still.findLastIndex(f => f.clip !== idle) + 1)
      for (const f of [...stride, ...braking]) sink = Math.max(sink, -Math.min(...f.soles))
      // The same shoe must stay on the ground and in place, even across
      // a render-origin shift. The other foot may finish its recovery.
      const drift = still[0].toes.map((toe, i) => Math.max(...still.map(f => Math.max(dist(toe, f.toes[i]), f.soles[i]))))
      slip = Math.max(slip, Math.min(...drift))
    }
  }
  console.log(`  ${fps} Hz, 16 starts/stops, delay ${start}/${finish} frames, support drift ${cm(slip)} cm, deepest sole ${cm(sink)} cm`)
  assert.ok(start <= 1 && finish <= 1, 'respond within one frame of physical motion and rest')
  assert.ok(push < 0.5, `a straight push-off needs a planted shoe, slid ${cm(push)} cm`)
  assert.ok(slip < 0.5, 'one planted shoe stays within 5 cm of its spot')
  assert.ok(sink < 0.3, 'the pavement should not cover more than the outsole')
}

function reversals(fps) {
  const step = street(fps)
  const hold = (s, yaw, t) => { for (let i = 0; i < Math.round(t * fps); i++) step(s, yaw) }
  let lift = 0, count = 0
  for (const speed of [0.7, 1]) {
    for (const duration of [1.18, 1.42, 1.65, 1.9]) {
      const yaw = count++ % 2 ? Math.PI : 0
      hold(0, yaw, 0.6)
      hold(speed, yaw, duration)
      const turn = Array.from({ length: Math.round(fps * 0.35) }, () => step(speed, Math.PI - yaw))
      const pivot = turn.reduce((slowest, f) => f.speed < slowest.speed ? f : slowest)
      assert.ok(pivot.speed < 10 && turn.at(-1).speed > speed * 40)
      lift = Math.max(lift, Math.min(...pivot.soles))
    }
  }
  console.log(`  ${fps} Hz, ${count} about-faces, closest sole at the slowest frame within ${cm(lift)} cm`)
  assert.ok(lift < 0.4, 'plant a shoe as the motor reverses')
}

function blocked(fps) {
  const step = street(fps, true)
  let stopped = 0
  for (let i = 0; i < fps * 2; i++) {
    const f = step(0.7, 0)
    if (i === fps / 2) assert.ok(f.speed > 30 && f.clip === run, 'run into the wall')
    if (i > fps / 2 && f.speed < 0.5 && !stopped) stopped = i
    if (stopped && i - stopped >= fps * 0.12) {
      assert.ok(f.speed < 0.5 && f.clip === idle, 'a held stick must not run in place against a wall')
    }
  }
  assert.ok(stopped && stopped < fps, 'the body reached the wall')
  // Move away. Deliver physics every other frame while the stick hovers
  // in the gap between the two walking thresholds.
  for (let i = 0; i < fps; i++) {
    const f = step(i < fps / 3 ? 0.2 : i % 2 ? 0.28 : 0.29, Math.PI, i % 2 === 0)
    if (i > fps / 4) assert.equal(f.clip, stroll, 'keep the same walk through missed reports')
  }
  console.log(`  ${fps} Hz, held against a wall and walked away on alternate physics frames`)
}

function interruptions(fps) {
  const step = street(fps)
  let seed = 1405
  const random = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed * n / 2**32)
  }
  // 30 seconds of cuts, releases and re-starts, including a new direction
  // before the previous blend finishes. Occasionally deliver a late reply.
  let strength = 0, yaw = 0, change = 0, previous, peak = 0, switches = 0
  for (let f = 0; f < fps * 30; f++) {
    if (f / fps >= change) {
      change += [0.067, 0.12, 0.25, 0.44, 0.67, 0.87][random(6)]
      strength = [0, 0, 0.2, 0.32, 0.6, 1][random(6)]
      yaw += (random(9) - 4) * Math.PI / 4
      switches++
    }
    const next = step(strength, yaw, f % 17 === 8)
    if (previous) {
      const delta = next.facing - previous.facing
      assert.ok(Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta))) * fps < 15, 'bounded turn, even on interruption')
      for (let k = 0; k < 2; k++) peak = Math.max(peak, fps * dist(previous.toes[k], next.toes[k]))
    }
    previous = next
  }
  console.log(`  ${fps} Hz, 30 s with ${switches} input changes and late frames, peak toe speed ${(peak / 10).toFixed(1)} m/s`)
  assert.ok(peak < 200, 'a shoe must not teleport between steps')
}

for (const fps of [30, 60, 120]) {
  stopTrials(fps)
  reversals(fps)
  blocked(fps)
  interruptions(fps)
}
console.log('character-street: 12 checks passed')
