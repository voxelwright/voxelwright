// The player's real controller and Wasm motor have distinct clocks. Play an
// empty stretch of level street through both before measuring the drawn shoes.
import assert from 'node:assert/strict'
import { borrowClips } from '../characters/character-borrow.ts'
import { player, donors, roster } from './motion/cast.mjs'
import { JOGS, street, interruptions as fuzz } from './motion/street.mjs'
import { getActiveSimClock } from '../../engine/runtime/sim-clock.ts'

const dist = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])
const { idle, stroll, walk, run } = player.clipAliases
const cm = cells => (10 * cells).toFixed(1)

function stopTrials(fps, asset = player) {
  const { idle, stroll, walk, briskWalk, run } = asset.clipAliases
  const step = street(fps, { asset })
  const durations = asset === player ? [1.18, 1.26, 1.35, 1.42, 1.51, 1.6, 1.65, 1.76, 1.84, 1.9, 2.01, 2.09] : [1.18, 1.26]
  const play = (strength, yaw, seconds) => Array.from({ length: Math.round(fps * seconds) }, () => step(strength, yaw))
  let start = 0, finish = 0, slip = 0, sink = 0, push = 0, count = 0
  play(0, 0, 0.5)
  let previousYaw = 0
  for (const [strength, take] of [[0.2, stroll], [0.32, briskWalk ?? walk], [0.7, run], [1, run]]) {
    // Release at different points in the cycle, then turn around from rest.
    for (const duration of durations) {
      count++
      const yaw = (count - 1) % 4 >= 2 ? Math.PI : 0
      const stride = play(strength, yaw, duration)
      const braking = play(0, yaw, 0.9)
      const still = braking.slice(braking.findLastIndex(f => f.speed >= 0.5) + 1)
      assert.ok(still.length > fps * 0.5 && stride.at(-1).speed > Math.min(0.95 * JOGS, strength * 40), 'complete the run and stop')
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
  if (asset === player) console.log(`  ${fps} Hz, ${count} starts/stops, delay ${start}/${finish} frames, support drift ${cm(slip)} cm, deepest sole ${cm(sink)} cm`)
  assert.ok(start <= 1 && finish <= 1, 'respond within one frame of physical motion and rest')
  assert.ok(push < 0.5, `a straight push-off needs a planted shoe, slid ${cm(push)} cm`)
  assert.ok(slip < 0.5, 'one planted shoe stays within 5 cm of its spot')
  assert.ok(sink < 0.15, 'the pavement should not cover more than the tread')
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
      assert.ok(pivot.speed < 10 && turn.at(-1).speed > Math.min(0.95 * JOGS, speed * 40))
      lift = Math.max(lift, Math.min(...pivot.soles))
    }
  }
  console.log(`  ${fps} Hz, ${count} about-faces, closest sole at the slowest frame within ${cm(lift)} cm`)
  assert.ok(lift < 0.4, 'plant a shoe as the motor reverses')
}

function blocked(fps) {
  const step = street(fps, { wall: true })
  let stopped = 0
  for (let i = 0; i < fps * 2; i++) {
    const f = step(0.7, 0)
    // Start on the very first frame, while the body's suspension is
    // still settling. A standing warm-up hides this first push-off.
    assert.ok(Math.min(...f.soles) > -0.15, `the first run buried a shoe at ${fps} Hz, frame ${i}`)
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

function slide(fps) {
  // A glancing collision lets the player move along the wall. The legs
  // need to follow that path even though the stick points into the wall.
  for (const [degrees, strength, clip] of [[5, 0.7, stroll], [10, 1, stroll], [-20, 1, walk], [30, 0.7, walk]]) {
    const step = street(fps, { wall: true })
    let prev, travel = 0, slip = 0
    // At a shallow angle the slide is only 18 cm/s. Give it a full stride.
    const seconds = degrees === 5 ? 10 : 2
    for (let i = 0; i < seconds * fps; i++) {
      const f = step(strength, degrees * Math.PI / 180)
      if (i >= fps) {
        assert.equal(f.clip, clip, `${degrees}° into a wall should play the walk the body can manage`)
        travel += f.speed / fps
        const k = f.soles[0] < f.soles[1] ? 0 : 1
        slip += dist(f.toes[k], prev.toes[k])
      }
      prev = f
    }
    assert.ok(travel > 4 && slip < travel * 0.6, `${degrees}° lower foot sliding ${cm(slip)} cm over ${cm(travel)} cm`)
  }
  console.log(`  ${fps} Hz, a glancing collision turns the legs along the wall`)
}

// Distance per cycle from actual travel and sampled clip time. Count
// frames where a slow tick did not complete a physics substep as well.
function strideLength(frames, fps, clip) {
  const cycle = player.clips[clip].duration
  let travel = 0, elapsed = 0
  for (let i = 1; i < frames.length; i++) {
    travel += frames[i].speed / fps
    elapsed += (frames[i].time - frames[i-1].time + cycle) % cycle
  }
  assert.ok(travel > 0 && elapsed > 0, 'keep moving through a change of clock')
  return travel * cycle / elapsed
}

function lateReplies(fps) {
  for (const [strength, clip] of [[0.1, stroll], [0.32, walk], [0.7, run]]) {
    const step = street(fps)
    const frames = Array.from({ length: 3 * fps }, (_, i) => {
      // One missed update, then whole batches covering 100 ms at a time.
      // The motor caps the number of steps it can finish in each batch.
      const late = i === fps / 2 || (i >= fps && (i + 1) % (fps / 10) !== 0)
      const f = step(strength, 0, late)
      if (i >= fps / 3) assert.equal(f.clip, clip, `a late reply interrupted ${player.clips[clip].name}`)
      return f
    })
    const regular = frames.slice(fps / 3 - 1, fps), batched = frames.slice(2 * fps - 1)
    for (const samples of [regular, batched]) {
      const rates = samples.map(f => f.rate)
      assert.ok(Math.max(...rates) < Math.min(...rates) * 1.1, 'steady cadence within each delivery schedule')
    }
    const ratio = strideLength(batched, fps, clip) / strideLength(regular, fps, clip)
    assert.ok(Math.abs(ratio - 1) < 0.1, 'keep stride length even when physics drops substeps')
  }
  console.log(`  ${fps} Hz, steady steps between 100 ms motor replies`)
}

function slowMotion(fps) {
  // In solo play the world steps the player. A shared world's local
  // body has its own clock and can be spared a change in the world rate.
  const clock = getActiveSimClock()
  try {
    for (const own of [false, true]) for (const [strength, clip] of [[0.1, stroll], [0.32, walk], [1, run]]) {
      const step = street(fps, { own })
      let stride = 0
      for (const [world, body] of [[1, 1], [0.5, 0.5], [0.15, 0.15], [0.15, 1], [1, 1]]) {
        clock.setRate('tempo', world)
        const frames = Array.from({ length: fps * 1.5 }, () => step(strength, 0, false, body)).slice(fps / 2 - 1)
        assert.ok(frames.every(f => f.clip === clip), 'slowing the world should preserve the gait')
        const length = strideLength(frames, fps, clip)
        if (!stride) stride = length
        assert.ok(Math.abs(length - stride) < stride * 0.1,
          `${fps} Hz, ${world}× world, ${own ? body : world}× body changed stride length`)
      }
    }
  } finally {
    clock.setRate('tempo', 1)
  }
  console.log(`  ${fps} Hz, preserve stride length through slow motion and individual clock exemptions`)
}

function carryStop(fps, asset = player) {
  const free = street(fps, { asset }), carry = street(fps, { carry: true, asset })
  let wrist = 0, shoe = 0
  for (let i = 0; i < 3 * fps; i++) {
    const strength = i < fps / 2 || i >= 2 * fps ? 0 : 1
    const a = free(strength), b = carry(strength)
    if (i < 2 * fps) continue
    wrist = Math.max(wrist, dist(a.wrist, b.wrist))
    for (let k = 0; k < 2; k++) shoe = Math.max(shoe, dist(a.toes[k], b.toes[k]))
  }
  assert.ok(wrist < 0.5 && shoe < 0.5, `low carry changed free wrist by ${cm(wrist)} cm, feet by ${cm(shoe)} cm on release`)
  if (asset === player) console.log(`  ${fps} Hz, the free arm and both legs finish the same step with a low carry`)
}

function interruptions(fps) {
  const step = street(fps)
  let previous, peak = 0, switches = 0
  for (const input of fuzz(fps)) {
    const { frame: f, strength } = input
    const changing = input.switches !== switches
    switches = input.switches
    const next = step(strength, input.yaw, input.late)
    assert.ok(Math.min(...next.soles) > -0.15, `${fps} Hz, buried a shoe at frame ${f}`)
    if (previous) {
      if (previous.clip === idle && next.speed === 0) {
        assert.equal(next.clip, idle, `${fps} Hz, restarted on stale speed at frame ${f}`)
      }
      if (!changing && strength && previous.clip !== idle) {
        assert.notEqual(next.clip, idle, `${fps} Hz, interrupted a held step at frame ${f}`)
      }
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
  slide(fps)
  lateReplies(fps)
  slowMotion(fps)
  carryStop(fps)
  interruptions(fps)
}
// On a long frame the motor can finish just part of the requested
// time at full speed, yet finish all of it when the world slows down.
slowMotion(10)
// Retargeting changes stance width, the shoe mesh and the resting
// elbow. Drive the other rigs through the same controller as the player.
for (const raw of roster) {
  if (raw === player) continue
  const asset = borrowClips(raw, donors)
  try {
    stopTrials(60, asset)
    carryStop(60, asset)
  } catch (error) {
    throw new Error(asset.name, { cause: error })
  }
}
console.log(`character-street: 25 player checks and ${roster.length - 1} alternate rigs passed`)
