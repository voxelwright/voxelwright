// The moves over a street as they are drawn (#2498): the player's own figure, its real recordings and the real motion set,
// run by the keys over blocks. Where the skin is, not where the body says it is: a slide was drawn a metre over the road
// for a day while every check of the body's way passed.
//   node kits/test/character-moves.mjs          (needs the built core)
import assert from 'node:assert/strict'
import { file, player, roster } from './motion/cast.mjs'
import { START, FLOOR, course, onCar } from './motion/course.mjs'
import { sampleClipPose } from '../characters/character-anim.ts'
import { forwardKinematics, limbRigFor } from '../characters/character-ik.ts'
import { takesOf } from '../characters/character-takes.ts'
import { wearMotion } from '../characters/motion-match.ts'
import { parseMotionSet } from '../characters/motion-set.ts'
import { lowest, shoeVertices } from './motion/skin.mjs'

const asset = wearMotion(player, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose)
// (One is measured each time it is asked, as in play.)
for (let i = 0; i < 24; i++) takesOf(asset)

const V = asset.staticVertices, SOME = Array.from({ length: Math.floor(asset.vertexCount / 6) }, (_, i) => i * 6)
/** Every sixth vertex of the drawn figure, in cells from the start: aside, up, ahead. */
function skin(r) {
  const J = r.inst.currJoints, m = r.inst.model
  return SOME.map((v) => {
    const x = V[v * 12], y = V[v * 12 + 1], z = V[v * 12 + 2]; let X = 0, Y = 0, Z = 0, S = 0
    for (let k = v * 4; k < v * 4 + 4; k++) {
      const j = asset.skinJoints[k] * 16, w = asset.skinWeights[k]; if (!w) continue
      S += w; X += w * (J[j] * x + J[j + 4] * y + J[j + 8] * z + J[j + 12]); Y += w * (J[j + 1] * x + J[j + 5] * y + J[j + 9] * z + J[j + 13]); Z += w * (J[j + 2] * x + J[j + 6] * y + J[j + 10] * z + J[j + 14])
    }
    X /= S; Y /= S; Z /= S
    return [m[0] * X + m[4] * Y + m[8] * Z + m[12], m[1] * X + m[5] * Y + m[9] * Z + m[13], -(m[2] * X + m[6] * Y + m[10] * Z + m[14])]
  })
}

const RUN = ['KeyW', 'ShiftLeft']
/** Runs `keys(last, t)` over `blocks` and gives, for each frame, the least height of the skin over what is under it and the hips' own. */
function run({ seconds, keys, blocks = [], floor = 700 }) {
  const c = course({ asset, blocks, floor }), rows = []
  let last = { at: [0, 0, 0], take: null }
  const under = ([x, y, z]) => Math.max(z <= floor ? 0 : -Infinity, ...blocks.filter((b) => x >= b[0] && x <= b[3] && z >= b[2] && z <= b[5] && b[4] <= y + 4).map((b) => b[4]))
  for (let i = 0; i < seconds * 60; i++) {
    last = c.step(keys(last, i / 60))
    const pts = skin(last), hips = last.joints.hips
    rows.push({ t: i / 60, take: last.take, clip: last.pose.activeClipName, at: last.at, y: hips[1], low: Math.min(...pts.map((p) => p[1] - under(p))), hips: hips[1] - FLOOR - under([hips[0] - START[0], hips[1] - FLOOR, START[1] - hips[2]]) })
  }
  return Object.assign(rows, { heard: c.heard })
}
const of = (rows, take) => rows.filter((r) => r.take === take)
const say = (name, rows) => rows.length ? `${name}: ${rows.length} frames, skin ${Math.min(...rows.map((r) => r.low)).toFixed(1)}..${Math.max(...rows.map((r) => r.low)).toFixed(1)}, hips ${Math.min(...rows.map((r) => r.hips)).toFixed(1)}..${Math.max(...rows.map((r) => r.hips)).toFixed(1)} cells over the ground` : `${name}: none`

let checks = 0
const ok = (what, holds, said) => { assert.ok(holds, `${what}: ${said}`); checks++; console.log(`ok   ${what} (${said})`) }

/** A move that keeps to the ground is on it, all through. */
function grounded(what, rows, low) {
  const said = say(what, rows)
  ok(`${what} is drawn`, rows.length > 20, said)
  // Skin over the ground: a running step lifts a cell. Its feet are felt up to three cells before they are down.
  ok(`${what} is on the ground`, Math.max(...rows.slice(3).map((r) => r.low)) < 1.6 && Math.min(...rows.map((r) => r.low)) > -0.5, said)
  ok(`${what} is low`, Math.min(...rows.map((r) => r.hips)) < low, said)
}

const slid = run({ seconds: 4, keys: (s, t) => t > 1.2 && t < 1.9 ? [...RUN, 'KeyC'] : RUN })
grounded('slide', of(slid, 'slide'), 4)
const held = run({ seconds: 4.5, keys: (s, t) => t > 1.2 && t < 3 ? [...RUN, 'KeyC'] : RUN })
grounded('slide held', of(held, 'slide'), 4)
const rolled = run({ seconds: 3.6, floor: 100, blocks: [[-60, -44, 100, 60, -40, 400]], keys: () => RUN })
grounded('roll', of(rolled, 'dropRoll'), 6)
const heavy = run({ seconds: 4, floor: 60, blocks: [[-60, -44, 60, 60, -40, 400]], keys: (s) => s.at[2] < 62 ? ['KeyW'] : [] })
grounded('heavy landing', of(heavy, 'landHeavy'), 6)
// (What a fall costs goes by how it was taken.)
const landing = (rows) => rows.heard.filter((h) => h.kind === 'land')
ok('a landing says whether it goes on in a roll', landing(rolled).some((h) => h.rolls && h.speed > 80) && landing(heavy).some((h) => h.speed > 80) && !landing(heavy).some((h) => h.rolls), JSON.stringify([...landing(rolled), ...landing(heavy)].map((h) => [Math.round(h.speed), !!h.rolls])))

// Into and out of every one the body goes on without a jump: the hips as drawn, a frame apart. (A fall is 1.5 cells a frame, and the legs give under it.)
for (const [what, rows] of Object.entries({ slide: slid, 'slide held': held, roll: rolled, 'heavy landing': heavy })) {
  const from = rows.findIndex((r) => ['slide', 'dropRoll', 'landHeavy'].includes(r.take)) - 2, steps = rows.slice(from + 1).map((r, i) => Math.abs(r.y - rows[from + i].y)), most = Math.max(...steps)
  ok(`${what}: the hips never jump`, most < 2.6, `${most.toFixed(2)} cells in a frame at ${rows[from + 1 + steps.indexOf(most)].t.toFixed(2)} s`)
}
// A heavy landing gets up once (#2962). Its recording comes up, goes down again to where it was and only then stands, and it
// was left at the bottom of that: up, down, and then up at twice the pace of anything in the recording.
{
  const set = parseMotionSet(file('sf/characters/player.mot')), LOW = 40
  /** How deep a shoe went into the ground (cm) at each frame rate when a landing was left at 1.3 s over a blend of 0.16 s, by how
   * long after it the body jumps. A jump ends the fitting of the shoes to the ground, so a longer blend leaves them deeper:
   * one of 0.3 s had them 14 cm in where this has 4. */
  const DEEPEST = { 30: { 0: 7.7, 0.05: 0.7, 0.1: 0.6 }, 60: { 0: 13.7, 0.05: 4.1, 0.1: 0.4 }, 120: { 0: 14.5, 0.05: 5, 0.1: 0.8 } }
  const deepest = {}
  for (const figure of [player, roster.find((a) => a.name === 'style-c')]) {
    const worn = wearMotion(figure, set, sampleClipPose), n = worn.nodes.length, hipsAt = worn.bones.hips * 16 + 13, shoes = shoeVertices(worn, limbRigFor(worn))
    for (let i = 0; i < 24; i++) takesOf(worn)
    const clip = worn.clips[worn.clipAliases.landHeavy], T = new Float32Array(n * 3), R = new Float32Array(n * 4), S = new Float32Array(n * 3), M = new Float32Array(n * 16)
    const recorded = (t) => { sampleClipPose(worn, clip, Math.min(t, clip.duration), T, R, S); forwardKinematics(worn, T, R, S, M); return M[hipsAt] }
    /** Walks off an edge and gives every frame from the landing on. `keys(t)`: what is held `t` seconds after the move, which ends at `end`. */
    const land = (fps, seconds, keys) => {
      let landed = false, end = -1, last = { at: [0, 0, 0] }
      const c = course({ asset: worn, fps, floor: 60, blocks: [[-60, -LOW - 4, 60, 60, -LOW, 400]], beforePose: (p) => { p.footGround = (x, z, y) => landed ? FLOOR - LOW : y } }), rows = []
      for (let i = 0; i < 9 * fps && (end < 0 || rows.length - end < seconds * fps); i++) {
        last = c.step(end >= 0 ? keys((rows.length - end) / fps) : landed ? last.p.climbing?.t < 1 ? [] : keys(-1) : last.at[2] < 62 ? ['KeyW'] : [])
        landed ||= last.take === 'landHeavy'
        if (landed && end < 0 && !last.take) end = rows.length
        if (landed) rows.push({ hips: last.joints.hips[1] - FLOOR + LOW, sole: end < 0 ? 0 : Math.min(...shoes.map((s) => lowest(worn, last.inst.currJoints, s).y)) * last.inst.model[5] + last.inst.model[13] + LOW })
      }
      return { rows, end }
    }
    for (const fps of [30, 60, 120]) {
      // The quickest the recording itself comes up in one frame of this length, wherever in it that frame falls.
      let quickest = 0
      for (let t = 0; t + 1 / fps <= clip.duration; t += 1 / 240) quickest = Math.max(quickest, recorded(t + 1 / fps) - recorded(t))
      for (const [what, keys] of [['standing', []], ['into a run', ['KeyW']]]) {
        const up = land(fps, 1.2, () => keys).rows.map((r) => r.hips), from = Math.round(0.4 * fps)
        const tall = up.findIndex((y, i) => i > from && y > worn.bounds.standHipYCells * 0.9)
        let least = Infinity, most = 0, sinks = 0, rise = 0
        for (let i = from; i <= tall; i++) {
          least = Math.min(least, up[i]); rise = Math.max(rise, up[i] - up[i - 1])
          if (up[i] > least + 0.5) most = Math.max(most, up[i])
          if (most) sinks = Math.max(sinks, most - up[i])
        }
        ok(`${figure.name}, a heavy landing ${what}, ${fps} Hz: up once, no quicker than recorded`, tall > from && sinks < 0.2 && rise <= quickest,
          `down again ${(sinks * 10).toFixed(1)} cm, at most ${(rise * 10).toFixed(1)} cm a frame, recorded ${(quickest * 10).toFixed(1)}`)
      }
      for (const at of [0, 0.05, 0.1]) for (const keys of [[], ['KeyW']]) {
        const { rows, end } = land(fps, at + 0.25, (t) => t >= at && t < at + 0.1 ? [...keys, 'Space'] : keys)
        const low = Math.max(0, -10 * Math.min(...rows.slice(end).map((r) => r.sole))), key = `${fps} Hz, a jump ${at} s after a heavy landing`
        ;(deepest[key] ??= { fps, at, low: 0 }).low = Math.max(deepest[key].low, low)
      }
    }
  }
  for (const [what, { fps, at, low }] of Object.entries(deepest)) ok(`${what}: the shoes are no deeper in the ground than they were`, low <= DEEPEST[fps][at] + 0.05, `${low.toFixed(1)} cm, was ${DEEPEST[fps][at]}`)
}
// What is heard is what is seen: a shoe or a palm as it comes down.
const heard = (rows, kind) => rows.heard.filter((e) => e.kind === kind).map((e) => +e.t.toFixed(2))
const jogged = run({ seconds: 5, keys: () => ['KeyW'] }), gaps = heard(jogged, 'step').filter((t) => t > 1.5).map((t, i, all) => t - all[i - 1]).slice(1)
ok('a jog is heard shoe by shoe', gaps.length >= 9 && Math.min(...gaps) > 0.18 && Math.max(...gaps) < 0.42, `${gaps.length} steps, ${Math.min(...gaps).toFixed(2)}-${Math.max(...gaps).toFixed(2)} s apart`)
const vaulted = run({ seconds: 3.2, blocks: [[-60, 0, 120, 60, 10, 123]], keys: (s) => s.at[2] > 100 && s.at[2] < 115 ? [...RUN, 'Space'] : RUN }), overs = of(vaulted, 'vaultSpeed')
const steps = heard(vaulted, 'step').filter((t) => overs.some((r) => Math.abs(r.t - t) < 0.01))
ok('a vault is a push, a palm and a landing', overs.length > 20 && heard(vaulted, 'scuff').length === 1 && heard(vaulted, 'grab').length === 1 && heard(vaulted, 'land').length === 1 && !steps.length, `scuff ${heard(vaulted, 'scuff')}, grab ${heard(vaulted, 'grab')}, land ${heard(vaulted, 'land')}`)
ok('a slide scrapes for as long as it lasts, and is no landing', heard(held, 'slide').length > heard(slid, 'slide').length && heard(slid, 'slide').length >= 3 && !heard(slid, 'land').length, `${heard(slid, 'slide').length} scrapes, held ${heard(held, 'slide').length}`)
const wall = run({ seconds: 7, blocks: [[-60, 0, 60, 60, 95, 200]], keys: () => [...RUN, 'Space'] }), palms = heard(wall, 'grab'), between = palms.slice(1).map((t, i) => t - palms[i])
ok('up a wall it is hand over hand', palms.length >= 9 && Math.min(...between) >= 0.23 && heard(wall, 'scuff').length >= 9, `${palms.length} palms at least ${Math.min(...between).toFixed(2)} s apart, ${heard(wall, 'scuff').length} shoes`)
// On a car that goes, all of the figure goes with it: a shoe that carries it stays where it is on the roof, as on a road.
{
  const bed = new Float32Array(Array.from({ length: 10 }, () => [-140, 140, -13, 13]).flat())
  /** It sets off after three seconds as a tram does, up to `most` cells a second, round to the right by `bend` radians a cell. */
  const goes = (most, bend) => {
    const all = [{ rows: bed, at: [0, 0, 190], heading: 0, vel: 0, turning: 0 }]
    for (let i = 1; i < 660; i++) {
      const was = all[i - 1], vel = Math.min(most, Math.max(0, i / 60 - 3) * 30), turning = vel * bend, heading = was.heading + turning / 60, way = was.heading + turning / 120
      all.push({ rows: bed, at: [was.at[0] + Math.sin(way) * vel / 60, 0, was.at[2] + Math.cos(way) * vel / 60], heading, vel, turning })
    }
    return (t) => [all[Math.round(t * 60)]]
  }
  /** The most a shoe moves over what it stands on in one contact (cells), and how fast the figure thinks it goes, from second 7 on. */
  const skates = (cars, keys) => {
    const c = course({ asset, cars }), held = [null, null]
    let most = 0, goes = 0, s = { at: [0, 0, 0], take: null }, clips = new Set()
    for (let i = 0; i < 600; i++) {
      s = c.step(keys(s, i / 60))
      if (i < 420) continue
      const car = cars?.(s.t)[0] ?? { at: [0, 0, 0] }
      goes = Math.max(goes, Math.hypot(s.inst.velX, s.inst.velZ)); clips.add(s.pose.activeClipName)
      for (const k of [0, 1]) {
        // (A shoe that takes a step of its own is lifted, and set down where it stands better.)
        const on = s.inst.matched && s.inst.matcher.now.contacts & (k ? 12 : 3) && !s.inst.shoes[k].step, [x, y, z] = s.inst.toesAt.subarray(k * 3, k * 3 + 3), p = onCar([x - START[0], y - FLOOR, START[1] - z], car)
        if (!on) held[k] = null
        else if (!held[k]) held[k] = p
        else most = Math.max(most, Math.hypot(p[0] - held[k][0], p[2] - held[k][2]))
      }
    }
    return { most, goes, up: s.at[1], clips: [...clips].join(', ') }
  }
  const board = (then) => (s, t) => t < 2.2 ? s.at[2] > 25 ? [...RUN, 'Space'] : RUN : t < 6.5 ? [] : then
  for (const [what, then, pace] of [['standing', [], 3], ['at a jog', ['KeyW'], 45]]) {
    const road = skates(null, (s, t) => t < 6.5 ? [] : then)
    for (const [how, cars] of [['straight on at 40 km/h', goes(111, 0)], ['round a bend', goes(40, then.length ? 0.0004 : 0.0075)]]) {
      const r = skates(cars, board(then))
      ok(`${what} on a car, ${how}`, r.up > 9 && r.goes < pace && r.most < road.most + 0.35, `shoes slip ${(r.most * 10).toFixed(1)} cm (on the road ${(road.most * 10).toFixed(1)}), legs at ${r.goes.toFixed(1)} cells/s: ${r.clips}`)
    }
  }
}
// Turned aside or right about on the run, at points all through the stride: the shoe that carries it stays put, the legs keep
// near their own sides (a cut aside is run with one across the other), nothing snaps, and the body is soon on its new way.
{
  const rig = limbRigFor(asset)
  const turns = (sprint, after, way) => {
    const c = course({ asset }), shift = sprint ? ['ShiftLeft'] : [], held = [null, null], was = [null, null]
    const out = { slip: 0, fast: 0, apart: Infinity, sink: 0, round: Infinity, most: 0 }
    let s
    for (let i = 0; i < Math.round((after + 1.5) * 60); i++) {
      const t = i / 60
      s = c.step(t < after ? ['KeyW', ...shift] : [...way, ...shift])
      const { inst } = s, w = inst.worldMats, at = (n) => [w[n * 16 + 12], w[n * 16 + 13], w[n * 16 + 14]]
      if (t < after - 0.1) { out.most = Math.max(out.most, Math.hypot(inst.velX, inst.velZ)); continue }
      const [hipL, , ankL] = rig.legL.map(at), [hipR, , ankR] = rig.legR.map(at), ax = hipL[0] - hipR[0], az = hipL[2] - hipR[2]
      out.apart = Math.min(out.apart, ((ankL[0] - ankR[0]) * ax + (ankL[2] - ankR[2]) * az) / Math.hypot(ax, az))
      for (const k of [0, 1]) {
        const p = [...inst.toesAt.subarray(k * 3, k * 3 + 3)], on = inst.matched && inst.matcher.now.contacts & (k ? 12 : 3) && !inst.shoes[k].step
        if (was[k]) out.fast = Math.max(out.fast, 60 * Math.hypot(...p.map((v, a) => v - was[k][a])))
        was[k] = p
        if (!on) held[k] = null
        else if (!held[k]) held[k] = p
        else out.slip = Math.max(out.slip, Math.hypot(p[0] - held[k][0], p[2] - held[k][2]))
      }
      const gx = way.includes('KeyD') ? 1 : way.includes('KeyA') ? -1 : 0, gz = way.includes('KeyS') ? 1 : 0, long = Math.hypot(gx, gz)
      if (t > after && out.round === Infinity && (inst.velX * gx + inst.velZ * gz) / long > 0.7 * Math.min(37, out.most)) out.round = t - after
    }
    return out
  }
  for (const sprint of [false, true]) for (const [how, way] of [['aside', ['KeyD']], ['half back', ['KeyA', 'KeyS']], ['right about', ['KeyS']]]) {
    const all = Array.from({ length: 6 }, (_, k) => turns(sprint, 2 + k * 0.11, way)), worst = (key, pick = Math.max) => pick(...all.map((r) => r[key]))
    const slip = worst('slip') * 10, fast = worst('fast') / 10, apart = worst('apart', Math.min) * 10, round = worst('round')
    ok(`${sprint ? 'sprinting' : 'at a jog'}, turned ${how}`, slip < 24 && fast < 25 && apart > -23 && round < (how === 'aside' ? 0.35 : 1), `a shoe slips ${slip.toFixed(1)} cm, goes at ${fast.toFixed(1)} m/s, ankles ${apart.toFixed(1)} cm apart or more, on its way in ${round.toFixed(2)} s`)
  }
}
// Let go of the keys it slows down at once, and all the way to a stand. The page told the core how fast to go only every quarter
// of a second then: it ran on for as long, stopped in jerks, and stood after 0.9 s and 3.6 m.
{
  for (const [what, keys, soon, near] of [['a jog', ['KeyW'], 0.4, 1], ['a sprint', RUN, 0.6, 2.2]]) for (const after of [2, 2.13, 2.31]) {
    const c = course({ asset }), speeds = [], held = [null, null]
    let last, from, slip = 0
    for (let i = 0; i < (after + 1.2) * 60; i++) {
      const s = c.step(i / 60 < after ? keys : []), { inst } = s, at = [...s.at]
      if (i / 60 >= after) { from ??= last; speeds.push(Math.hypot(at[0] - last[0], at[2] - last[2]) * 6) }
      last = at
      if (from) for (const k of [0, 1]) {
        const p = [...inst.toesAt.subarray(k * 3, k * 3 + 3)], on = inst.matched && inst.matcher.now.contacts & (k ? 12 : 3) && !inst.shoes[k].step
        if (!on) held[k] = null
        else if (!held[k]) held[k] = p
        else slip = Math.max(slip, Math.hypot(p[0] - held[k][0], p[2] - held[k][2]))
      }
    }
    const stands = speeds.findIndex((v) => v < 0.2) / 60, far = Math.hypot(last[0] - from[0], last[2] - from[2]) / 10, slows = speeds.findIndex((v) => v < speeds[0] * 0.98)
    const stalls = speeds.slice(slows).filter((v, i, all) => i && all[i - 1] > 0.5 && v > all[i - 1] - 0.05).length
    ok(`${what}, the keys let go at ${after} s`, slows <= 3 && !stalls && stands > 0 && stands < soon && far < near && slip < 2.4, `slower after ${slows} frames, ${stalls} frames no slower, stands in ${stands.toFixed(2)} s after ${far.toFixed(1)} m, a shoe slips ${(slip * 10).toFixed(0)} cm`)
  }
}
// Stationary camera orbit past the yaw threshold triggers a real turn-in-place take (`spot-*`) and aligns facing without skating.
{
  const c = course({ asset }), takes = new Set()
  let last, slip = 0
  const held = [null, null]
  for (let i = 0; i < 60; i++) last = c.step([])
  const startYaw = c.pose.yaw
  for (let i = 0; i < 30; i++) {
    c.pose.yaw = startYaw + (Math.PI / 2) * ((i + 1) / 30)
    last = c.step([])
  }
  for (let i = 0; i < 120; i++) {
    last = c.step([])
    const name = last.inst.matcher?.cost.name
    if (name) takes.add(name)
    if (i >= 10) for (const k of [0, 1]) {
      const p = [...last.inst.toesAt.subarray(k * 3, k * 3 + 3)], on = last.inst.matched && last.inst.matcher.now.contacts & (k ? 12 : 3) && !last.inst.shoes[k].step
      if (!on) held[k] = null
      else if (!held[k]) held[k] = p
      else slip = Math.max(slip, Math.hypot(p[0] - held[k][0], p[2] - held[k][2]))
    }
  }
  const endDiff = Math.abs(Math.atan2(Math.sin(last.yaw - c.pose.yaw), Math.cos(last.yaw - c.pose.yaw)))
  const sawSpot = [...takes].some((n) => n.startsWith('spot-'))
  ok('stationary 90 deg camera orbit triggers turn-in-place', sawSpot && endDiff < 0.25 && slip < 0.35, `takes ${[...takes].join(', ')}, final yaw diff ${(endDiff * 57.3).toFixed(1)}°, max shoe slip ${(slip * 10).toFixed(1)} cm`)
}
// Stationary 180 deg orbit keeps the character facing the camera for front inspection.
{
  const c = course({ asset })
  let last
  for (let i = 0; i < 60; i++) last = c.step([])
  const startYaw = last.yaw, camStart = c.pose.yaw
  for (let i = 0; i < 30; i++) {
    c.pose.yaw = camStart + Math.PI * ((i + 1) / 30)
    last = c.step([])
  }
  for (let i = 0; i < 90; i++) last = c.step([])
  const turned = Math.abs(Math.atan2(Math.sin(last.yaw - startYaw), Math.cos(last.yaw - startYaw)))
  ok('stationary 180 deg camera orbit keeps character facing front', turned < 0.15, `body turned ${(turned * 57.3).toFixed(1)}°`)
}
// Straight sprint reversal (W -> S) keeps shown yaw target monotonic, glance suppressed, and near-zero sideways drift across 30/60/120 Hz.
for (const fps of [30, 60, 120]) {
  const c = course({ asset, fps })
  let last
  for (let i = 0; i < Math.round(fps * 1.2); i++) last = c.step(RUN)
  const startX = last.at[0]
  let maxDrift = 0, badYaw = 0, maxGlance = 0
  for (let i = 0; i < Math.round(fps * 1.0); i++) {
    last = c.step(['KeyS', 'ShiftLeft'])
    const diff = Math.abs(Math.atan2(Math.sin(last.yaw - Math.PI), Math.cos(last.yaw - Math.PI)))
    if (diff > 0.02) badYaw++
    maxDrift = Math.max(maxDrift, Math.abs(last.at[0] - startX))
    maxGlance = Math.max(maxGlance, Math.abs(last.p.glance ?? 0))
  }
  ok(`sprint reversal stays aligned at ${fps} Hz`, badYaw === 0 && maxDrift < 0.5 && maxGlance < 0.01, `off-target frames ${badYaw}, max sideways drift ${maxDrift.toFixed(2)} cells, max glance ${(maxGlance * 57.3).toFixed(1)}°`)
}
// Interrupted sprint reversal -> diagonal (S then S+D / S+A) bends smoothly without yaw snap-back or asymmetric throw.
for (const fps of [30, 60, 120]) {
  for (const sFrames of [Math.max(2, Math.round(fps * 4 / 60)), Math.max(4, Math.round(fps * 8 / 60))]) {
    const sideTravel = {}
    let worstStepDeg = 0
    for (const [label, key] of [['S+D', 'KeyD'], ['S+A', 'KeyA']]) {
      const c = course({ asset, fps })
      let last
      for (let i = 0; i < Math.round(fps * 1.2); i++) last = c.step(RUN)
      const startX = last.at[0]
      let prevYaw = null
      for (let i = 0; i < sFrames; i++) {
        last = c.step(['KeyS', 'ShiftLeft'])
        prevYaw = last.yaw
      }
      for (let i = 0; i < fps; i++) {
        last = c.step(['KeyS', key, 'ShiftLeft'])
        const stepDeg = Math.abs(Math.atan2(Math.sin(last.yaw - prevYaw), Math.cos(last.yaw - prevYaw))) * 57.3
        worstStepDeg = Math.max(worstStepDeg, stepDeg)
        prevYaw = last.yaw
      }
      sideTravel[label] = Math.abs(last.at[0] - startX)
    }
    const maxSide = Math.max(sideTravel['S+D'], sideTravel['S+A'])
    ok(`sprint reverse ${sFrames}f then diagonal at ${fps} Hz`, worstStepDeg < 15 && maxSide < 25, `worst yaw step ${worstStepDeg.toFixed(1)}°, side S+D ${sideTravel['S+D'].toFixed(1)} / S+A ${sideTravel['S+A'].toFixed(1)} cells`)
  }
}
// Reversing then jumping (S for 4 & 8 frames, then S+Space) hands off cleanly without mid-air snap or sideways drift.
for (const sFrames of [4, 8]) {
  const c = course({ asset })
  let last
  for (let i = 0; i < 72; i++) last = c.step(RUN)
  const startX = last.at[0]
  let prevYaw = null, worstStepDeg = 0, maxDrift = 0
  for (let i = 0; i < sFrames; i++) {
    last = c.step(['KeyS', 'ShiftLeft'])
    prevYaw = last.yaw
  }
  for (let i = 0; i < 30; i++) {
    last = c.step(i === 0 ? ['KeyS', 'Space', 'ShiftLeft'] : ['KeyS', 'ShiftLeft'])
    const stepDeg = Math.abs(Math.atan2(Math.sin(last.yaw - prevYaw), Math.cos(last.yaw - prevYaw))) * 57.3
    worstStepDeg = Math.max(worstStepDeg, stepDeg)
    maxDrift = Math.max(maxDrift, Math.abs(last.at[0] - startX))
    prevYaw = last.yaw
  }
  ok(`sprint reverse ${sFrames}f then jump stays clean`, worstStepDeg < 5 && maxDrift < 0.5, `worst yaw step ${worstStepDeg.toFixed(1)}°, max sideways drift ${maxDrift.toFixed(2)} cells`)
}
// Jumping then reversing mid-air must not latch a pivot or drift sideways.
{
  const c = course({ asset })
  let last
  for (let i = 0; i < 72; i++) last = c.step(RUN)
  const startX = last.at[0]
  last = c.step([...RUN, 'Space'])
  let maxDrift = 0
  for (let i = 0; i < 30; i++) {
    last = c.step(['KeyS', 'ShiftLeft'])
    maxDrift = Math.max(maxDrift, Math.abs(last.at[0] - startX))
  }
  ok('airborne jump + reverse does not pivot sideways', maxDrift < 0.5, `max sideways drift ${maxDrift.toFixed(2)} cells`)
}
// Igniting jetpack during a sprint reversal settles yaw cleanly without a first-frame snap and follows the camera.
{
  const c = course({ asset })
  let last
  for (let i = 0; i < 72; i++) last = c.step(RUN)
  for (let i = 0; i < 3; i++) last = c.step(['KeyS', 'ShiftLeft'])
  const prevYaw = last.yaw
  assert.ok(c.me.ignite(), 'jetpack lit during sprint reversal')
  c.pose.yaw = (80 * Math.PI) / 180
  last = c.step([])
  const firstStepDeg = Math.abs(Math.atan2(Math.sin(last.yaw - prevYaw), Math.cos(last.yaw - prevYaw))) * 57.3
  for (let i = 1; i < 120; i++) last = c.step([])
  const diff = Math.abs(Math.atan2(Math.sin(last.yaw - c.pose.yaw), Math.cos(last.yaw - c.pose.yaw)))
  ok('jetpack ignited mid-reversal follows camera', firstStepDeg < 35 && diff < 0.2, `first step ${firstStepDeg.toFixed(1)}°, final yaw diff ${(diff * 57.3).toFixed(1)}°`)
}
// Calling standAt during a sprint reversal settles yaw to the target instead of freezing mid-swing.
{
  const c = course({ asset })
  let last
  for (let i = 0; i < 72; i++) last = c.step(RUN)
  for (let i = 0; i < 4; i++) last = c.step(['KeyS', 'ShiftLeft'])
  c.me.standAt([last.p.at[0] + 1, last.p.at[1], last.p.at[2]])
  for (let i = 0; i < 30; i++) last = c.step([])
  const diff = Math.abs(Math.atan2(Math.sin(last.yaw - Math.PI), Math.cos(last.yaw - Math.PI)))
  ok('standAt mid-reversal preserves target yaw', diff < 0.15, `final yaw diff ${(diff * 57.3).toFixed(1)}°`)
}
// Reversing beside low blocks (no Space) or tall walls (with Space) on either side must not trigger climbs or sideways throw.
for (const side of ['right', 'left']) {
  const x0 = side === 'right' ? 8 : -14, x1 = side === 'right' ? 14 : -8
  for (const fps of [30, 60, 120]) {
    const c = course({ asset, fps, blocks: [[x0, 0, -20, x1, 6, 120]] })
    let last, badTake = null, maxDrift = 0
    for (let i = 0; i < Math.round(fps * 1.2); i++) last = c.step(RUN)
    const startX = last.at[0]
    for (let i = 0; i < Math.round(fps * 0.8); i++) {
      last = c.step(['KeyS', 'ShiftLeft'])
      if (last.take) badTake = last.take
      maxDrift = Math.max(maxDrift, Math.abs(last.at[0] - startX))
    }
    ok(`reverse beside 6-cell block (${side}) at ${fps} Hz`, !badTake && maxDrift < 0.5, `take ${badTake ?? 'none'}, max sideways drift ${maxDrift.toFixed(2)} cells`)
  }
  const c = course({ asset, blocks: [[x0, 0, -20, x1, 30, 120]] })
  let last, badTake = null, maxDrift = 0
  for (let i = 0; i < 72; i++) last = c.step(RUN)
  const startX = last.at[0]
  for (let i = 0; i < 48; i++) {
    last = c.step(i === 4 ? ['KeyS', 'Space', 'ShiftLeft'] : ['KeyS', 'ShiftLeft'])
    if (last.take) badTake = last.take
    maxDrift = Math.max(maxDrift, Math.abs(last.at[0] - startX))
  }
  ok(`reverse + Space beside 30-cell wall (${side})`, !badTake && maxDrift < 0.5, `take ${badTake ?? 'none'}, max sideways drift ${maxDrift.toFixed(2)} cells`)
}
console.log(`character-moves: ${checks} checks passed`)
