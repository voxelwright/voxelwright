// The moves over a street as they are drawn (#2498): the player's own figure, its real recordings and the real motion set,
// run by the keys over blocks. Where the skin is, not where the body says it is: a slide was drawn a metre over the road
// for a day while every check of the body's way passed.
//   node kits/test/character-moves.mjs          (needs the built core)
import assert from 'node:assert/strict'
import { file, player } from './motion/cast.mjs'
import { START, FLOOR, course, onCar } from './motion/course.mjs'
import { COVER } from '../../engine/page/cover.ts'
import { sampleClipPose } from '../characters/character-anim.ts'
import { borrowClips } from '../characters/character-borrow.ts'
import { limbRigFor } from '../characters/character-ik.ts'
import { takesOf } from '../characters/character-takes.ts'
import { wearMotion } from '../characters/motion-match.ts'
import { parseMotionSet } from '../characters/motion-set.ts'

// (With the ways along cover to the right, which the page makes of the ones to the left.)
const asset = wearMotion(borrowClips(player, [], ['coverSideR', 'coverLowR']), parseMotionSet(file('sf/characters/player.mot')), sampleClipPose)
// (One is measured each time it is asked, as in play.)
for (let i = 0; i < 40; i++) takesOf(asset)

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
function run({ seconds, keys, blocks = [], floor = 700, each }) {
  const c = course({ asset, blocks, floor }), rows = []
  let last = { at: [0, 0, 0], take: null }
  const under = ([x, y, z]) => Math.max(z <= floor ? 0 : -Infinity, ...blocks.filter((b) => x >= b[0] && x <= b[3] && z >= b[2] && z <= b[5] && b[4] <= y + 4).map((b) => b[4]))
  for (let i = 0; i < seconds * 60; i++) {
    each?.(c, i / 60)
    last = c.step(keys(last, i / 60))
    const pts = skin(last), hips = last.joints.hips
    rows.push({ ...(blocks[0] && { near: blocks[0][2] - Math.max(...pts.filter((p) => p[1] < blocks[0][4]).map((p) => p[2])) }), crown: last.joints.crown[1] - FLOOR, ankles: [last.joints.ankleL, last.joints.ankleR], p: last.p, upper: last.pose.activeUpperClipName, t: i / 60, take: last.take, clip: last.pose.activeClipName, at: last.at, y: hips[1], low: Math.min(...pts.map((p) => p[1] - under(p))), hips: hips[1] - FLOOR - under([hips[0] - START[0], hips[1] - FLOOR, START[1] - hips[2]]) })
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
        const on = s.inst.matched && s.inst.matcher.now.contacts & (k ? 12 : 3), [x, y, z] = s.inst.toesAt.subarray(k * 3, k * 3 + 3), p = onCar([x - START[0], y - FLOOR, START[1] - z], car)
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

// Behind cover (#2568): the back on the wall and not in it or away from it, the shoes where they stand while the body goes
// along it, the head where the police are told it is.
{
  const tall = [-60, 0, 40, 60, 40, 44], low = [-60, 0, 40, 60, 10, 43]
  const keys = (way) => (_, t) => [...(t < 1 ? ['KeyW'] : []), ...(t >= 1 && t < 1.05 ? ['KeyQ'] : []), ...(t > 2.5 && t < 5.5 ? [way] : [])]
  /** How far an ankle goes along the wall while it is down (cells): the furthest of all the times it stands. */
  const slides = (rows) => Math.max(...[0, 1].map((k) => {
    const least = Math.min(...rows.map((r) => r.ankles[k][1])); let from = null, most = 0
    for (const r of rows) { const [x, y] = r.ankles[k]; if (y > least + 0.15) from = null; else { from ??= x; most = Math.max(most, Math.abs(x - from)) } }
    return most
  }))
  for (const [what, block, still, left, right] of [['a tall one', tall, 'coverStand', 'coverSideL', 'coverSideR'], ['a low one', low, 'coverLow', 'coverLowL', 'coverLowR']]) for (const [way, side] of [['KeyD', left], ['KeyA', right]]) {
    const rows = run({ seconds: 7, blocks: [block], keys: keys(way) })
    for (const take of [still, side]) {
      const all = of(rows, take).filter((r) => take === still ? r.t > 6.2 : r.t > 3 && r.t < 5.4)
      const near = all.map((r) => r.near), nearest = Math.min(...near), furthest = Math.max(...near), crown = Math.max(...all.map((r) => r.crown)), slip = slides(all) * 10, lows = all.map((r) => r.low), pace = Math.abs(all.at(-1).at[0] - all[0].at[0]) / (all.at(-1).t - all[0].t)
      const said = `"${all[0].clip}", ${nearest.toFixed(1)} to ${furthest.toFixed(1)} cells off it, crown at ${crown.toFixed(1)}, a shoe slips ${slip.toFixed(1)} cm, ${pace.toFixed(1)} cells/s`, name = `behind ${what}, ${take}`
      ok(`${name}: the recording is drawn`, all.length > 30 && all.every((r) => r.clip.startsWith('Cover')), said)
      ok(`${name}: its back is on it`, nearest > (take === still ? -0.2 : -0.5) && nearest < 1.3 && (take !== still || furthest < 0.4), said)
      ok(`${name}: on its feet`, Math.min(...lows) > -0.3 && Math.max(...lows) < 0.5 && slip < 7, said)
      if (take !== still) ok(`${name}: as fast as it is told`, Math.abs(pace - (block === tall ? COVER.along.tall : COVER.along.low)) < 0.8, said)
      if (block === low) ok(`${name}: seen by where its head is`, Math.abs(crown - 2.6 - (take === still ? COVER.eyes.still : COVER.eyes.along)) < 0.3, said)
    }
  }
}
console.log(`character-moves: ${checks} checks passed`)
