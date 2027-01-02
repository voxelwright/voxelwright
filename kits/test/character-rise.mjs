// Getting up off the ground after the ragdoll has had someone (#1405): whichever way the solver leaves them lying, the
// recorded rise is fitted to it (character-rise.ts), and nothing about them floats, sinks, jumps or slides as it takes
// over, plays and lets go. The bodies are the built core's own, thrown down in every direction. Node, no GPU.
//
//   node kits/test/character-rise.mjs      (after npm --prefix engine run core)
//
// With --core the same is measured of the solver's own getting up, which has no hand or foot to push with and floats:
// what the player did until this, and what people in the street still do.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createAnimInstance, RAGDOLL_OUT_SECONDS, sampleClipPose, stepCharacterAnim } from '../characters/character-anim.ts'
import { borrowClips } from '../characters/character-borrow.ts'
import { limbRigFor } from '../characters/character-ik.ts'
import { placeRise, riseAt, riseBorne, riseFrame, RISE_WALKS, RISES, roomToStand } from '../characters/character-rise.ts'
import { BONE, poseToLimbTransforms, quatMul, quatRotate } from '../../engine/page/ragdoll-bridge.ts'
import { read } from '../../engine/page/told.ts'
import { lowest, shoeVertices, skinOf } from './motion/skin.mjs'
import { wearMotion } from '../characters/motion-match.ts'
import { parseMotionSet } from '../characters/motion-set.ts'
import { roster, donors, file } from './motion/cast.mjs'

const CORE = process.argv.includes('--core'), DT = 1 / 60
const { instance } = await WebAssembly.instantiate(readFileSync(new URL('../../engine/page/core.wasm', import.meta.url)))
const core = instance.exports
const packs = roster.map((a) => borrowClips(a, donors)), player = packs.find((a) => a.name === 'style-c')
let passed = 0
const ok = (what) => { passed++; console.log(`  ok  ${what}`) }

/** Someone stood at a flat place, thrown `dir` (radians) at `speed` cells/s and left till they are slow: the core's records, with the ground at 0. */
const thrown = (dir, speed, spin, after = false) => {
  const x = 720, z = 4070, floor = core.ground_at(x, z) + 1
  const id = core.ragdoll_spawn(x, floor, z, 0), out = []
  const push = [Math.cos(dir) * speed, 30, Math.sin(dir) * speed]
  for (let b = 0; b < 13; b++) core.ragdoll_hit(id, b, ...push.map((v) => v * (b < 3 ? 12 : 3) * (b === BONE.Head ? 1 + spin : 1)), 0)
  let was = null, up = false
  for (let i = 0; i < 60 * 9; i++) {
    const n = core.bodies_advance(DT)
    const rec = read(new Uint32Array(core.memory.buffer, core.bodies_words(), n)).poses.find((p) => p.id === id)
    if (!rec) continue
    const p = rec.pelvisPos, at = { ...rec, bones: rec.bones.map((q) => [...q]), pelvisPos: [p[0] - x, p[1] - floor, p[2] - z] }
    const slow = was && Math.hypot(...at.pelvisPos.map((v, k) => v - was.pelvisPos[k])) < 18 * DT
    was = at
    if (up) { out.push(at); if (rec.mode === 0) break; continue }
    if (rec.mode === 2 && slow && p[1] - core.ground_at(Math.round(p[0]), Math.round(p[2])) < 6 && i > 40) { out.push(at); if (!after) break; up = true; core.ragdoll_stand_up(id) }
  }
  core.ragdoll_remove(id)
  // (Told where they came to lie, on the top of the road there.)
  const [mx, , mz] = out[0]?.pelvisPos ?? [0, 0, 0], top = core.ground_at(Math.round(mx + x), Math.round(mz + z)) + 1 - floor
  for (const r of out) r.pelvisPos[1] -= top
  assert.ok(out.length, `they came to lie (${was?.pelvisPos}, mode ${was?.mode})`)
  return out
}

const skin = new Map()
const bodyOf = (asset) => {
  if (!skin.has(asset)) {
    const rig = limbRigFor(asset), joints = Array.from(asset.jointNodes, (_, j) => j)
    const some = (j) => { const all = skinOf(asset, j); return all.filter((_, i) => i % Math.max(1, Math.floor(all.length / 60)) === 0) }
    skin.set(asset, { rig, all: joints.flatMap(some), shoes: shoeVertices(asset, rig) })
  }
  return skin.get(asset)
}

/**
 * Draws somebody lying as `rec`, then their getting up, then standing: per frame the lowest point of their skin over the
 * ground (cells) and where their hips, head, hands and feet are. `slope`: the ground falls that much a cell along x.
 * `room`: how far from their hips the nearest place to stand is. `asks`: how often each frame is asked for.
 */
const play = (asset, recs, { slope = 0, walks = false, room = 0, asks = 1 } = {}) => {
  const inst = createAnimInstance(asset), { rig, all, shoes } = bodyOf(asset), frames = []
  const lean = Math.atan(slope), q = [0, 0, Math.sin(lean / 2), Math.cos(lean / 2)]
  const tilt = (r) => ({ ...r, pelvisPos: quatRotate(q, r.pelvisPos), bones: r.bones.map((b) => quatMul(q, b)) })
  const ground = (x) => x * slope
  let t = 50
  const draw = (person, what) => {
    t += DT
    for (let n = 0; n < asks; n++) stepCharacterAnim(inst, { seed: 1, own: true, walking: 0, running: 0, pace: 0, stride: 0, time: t, down: 0, ...person }, [0, 0, 0], t)
    const m = inst.model, w = inst.worldMats
    const world = (x, y, z) => [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]
    const at = (n) => world(w[n * 16 + 12], w[n * 16 + 13], w[n * 16 + 14])
    // The lowest skin against the ground as it lies: in the frame of the slope.
    const J = inst.currJoints, k = Math.cos(lean), M = new Float32Array(J.length)
    for (let j = 0; j < J.length; j += 16) for (let c = 0; c < 16; c += 4) {
      const p = [J[j + c], J[j + c + 1], J[j + c + 2]], o = c === 12 ? world(...p) : [m[0] * p[0] + m[4] * p[1] + m[8] * p[2], m[1] * p[0] + m[5] * p[1] + m[9] * p[2], m[2] * p[0] + m[6] * p[1] + m[10] * p[2]]
      M[j + c] = o[0]; M[j + c + 1] = (o[1] - o[0] * slope) * k; M[j + c + 2] = o[2]; M[j + c + 3] = J[j + c + 3]
    }
    const { y: low, vertex } = lowest(asset, M, all), part = asset.nodes[asset.jointNodes[asset.skinJoints[vertex * 4]]].name
    frames.push({ what, low, part, shoes: shoes.map((s) => lowest(asset, M, s).y), faces: inst.facing, hips: at(rig.hips), head: at(asset.bones.head), hands: [at(rig.armL[2]), at(rig.armR[2])], feet: [at(rig.legL[2]), at(rig.legR[2])] })
  }
  const lies = poseToLimbTransforms(tilt(recs[0]))
  for (let i = 0; i < 20; i++) draw({ at: lies.feetPos, yaw: lies.yaw, ragdollPose: lies }, 'lies')
  let stands
  if (CORE) {
    for (const r of recs.slice(1)) { const p = poseToLimbTransforms(tilt(r)); draw({ at: p.feetPos, yaw: p.yaw, ragdollPose: p }, 'rises'); stands = { at: p.feetPos, yaw: p.yaw } }
  } else {
    const near = ([x, , z]) => Math.hypot(x - lies.pelvisPos[0], z - lies.pelvisPos[2]) < room
    const place = placeRise(lies, ground, (at, lying) => lying || !near(at)), { seconds } = RISES[place.on]
    draw({ at: place.from, yaw: place.yaw, frame: place.frame, ragdollPose: { ...lies, feetPos: place.from, yaw: place.yaw } }, 'lies')
    for (let s = 0; s < seconds * (walks ? RISE_WALKS : 1); s += DT) draw({ at: riseAt(place, s / seconds), yaw: place.yaw, frame: riseFrame(place.frame, s / seconds), gettingUp: { t: s, duration: seconds, on: place.on, lie: place.frame } }, 'rises')
    stands = { at: place.at, yaw: place.yaw, on: place.on }
  }
  // With a key held they are let go early and run off, as the game has them do: up to a run in 0.15 s, and the way they go.
  const at = [...stands.at], runs = 45
  for (let i = 0; i < (walks ? 45 : 30); i++) {
    if (!walks) { draw({ at: stands.at, yaw: stands.yaw, footGround: (x) => ground(x) }, 'stands'); continue }
    const pace = runs * Math.min(1, (i + 1) * DT / 0.15)
    at[0] += pace * DT; at[1] = ground(at[0])
    draw({ at: [...at], yaw: Math.PI / 2, walking: 1, running: 1, pace, stride: 0, footMotion: { requested: runs, measured: pace }, footGround: (x) => ground(x) }, 'walks')
  }
  return { frames, stands, lies, inst }
}

const dist = (a, b) => Math.hypot(...a.map((v, k) => v - b[k]))
const judge = ({ frames, stands }) => {
  for (const f of frames) assert.ok([f.low, ...f.hips, ...f.head].every(Number.isFinite), `${f.what}: a body is drawn (${f.low}, ${f.hips})`)
  const r = { float: 0, sunk: 0, hips: 0, head: 0, hand: 0, lastHips: 0, lastFeet: 0, up: 0, pop: 0, turn: 0, legs: 0 }
  // (The ragdoll leaves them a little over the road or in it, a pack on the back up to 30 cm in. They come to it by degrees:
  // until the ragdoll is blended out they may be as far off as they lay.)
  const from = frames.findIndex((f) => f.what === 'rises'), lay = frames[from - 1].low
  for (let i = 1; i < frames.length; i++) {
    const f = frames[i], was = frames[i - 1]
    if (f.what !== 'lies') {
      const early = i - from < RAGDOLL_OUT_SECONDS / DT
      r.float = Math.max(r.float, f.what === 'walks' ? 0 : f.low - (early ? Math.max(0, lay) : 0))
      r.sunk = Math.max(r.sunk, -f.low - (early ? Math.max(0, -lay) : 0))
    }
    // Off their back both legs hung in the air as the chest came up, with nothing under them but the seat. Each is down for
    // as long as it is held, and then one of them.
    const rising = (i - from) * DT, held = (stands.on && RISES[stands.on].feetLie || 0) * (RISES[stands.on]?.seconds ?? 0)
    if (f.what === 'rises' && rising > RAGDOLL_OUT_SECONDS + 0.05 && rising < 0.9) r.legs = Math.max(r.legs, rising < held ? Math.max(...f.shoes) : Math.min(...f.shoes))
    if (f.what === 'lies' && i < 20) continue
    r.hips = Math.max(r.hips, dist(f.hips, was.hips) / DT); r.head = Math.max(r.head, dist(f.head, was.head) / DT)
    // A jump: how far the hips are from where the two frames before would have them next.
    if (i > 1) r.pop = Math.max(r.pop, dist(f.hips, was.hips.map((v, k) => 2 * v - frames[i - 2].hips[k])))
    if (f.what === 'walks') r.turn = Math.max(r.turn, Math.abs(Math.atan2(Math.sin(f.faces - was.faces), Math.cos(f.faces - was.faces))) / DT)
    r.hand = Math.max(r.hand, ...f.hands.map((h, k) => dist(h, was.hands[k]) / DT))
  }
  const end = frames.findLastIndex((f) => f.what === 'rises'), last = frames[frames.length - 1]
  // Up out of the crouch as they run off, over any three frames together.
  for (let i = end; i + 3 < frames.length; i++) r.up = Math.max(r.up, (frames[i + 3].head[1] - frames[i].head[1]) / (3 * DT))
  if (last.what === 'walks') return r
  r.lastHips = Math.hypot(last.hips[0] - frames[end].hips[0], last.hips[2] - frames[end].hips[2])
  r.lastFeet = Math.max(...last.feet.map((p, k) => Math.hypot(p[0] - frames[end].feet[k][0], p[2] - frames[end].feet[k][2])))
  return r
}

if (process.argv.includes('--trace')) {
  const k = Number(process.argv[process.argv.indexOf('--trace') + 1]), { frames, stands } = play(packs.find((a) => a.name === process.argv[process.argv.indexOf('--trace') + 3]) ?? player, thrown(k * Math.PI / 12, 60 + (k % 4) * 45, (k % 3 - 1) * 0.8, CORE), { slope: Number(process.argv[process.argv.indexOf('--trace') + 2] ?? 0) }), f1 = (v) => v.map((n) => n.toFixed(1)).join(' ')
  console.log(k, stands.on)
  frames.forEach((f, i) => { if (i > 17 && i < 110 && (i < 45 || i % 5 === 0)) console.log(i, f.what, 'low', f.low.toFixed(2), f.part, '| hips', f1(f.hips), '| hands', f1(f.hands[0]), '/', f1(f.hands[1]), '| feet', f1(f.feet[0]), '/', f1(f.feet[1])) })
  process.exit()
}
const show = (r) => `${r.name.padEnd(22)} ${r.on.padEnd(6)} floats ${r.float.toFixed(2)}  sinks ${r.sunk.toFixed(2)}  hips ${r.hips.toFixed(0)}/s  head ${r.head.toFixed(0)}/s  hands ${r.hand.toFixed(0)}/s  letting go: hips ${r.lastHips.toFixed(2)} feet ${r.lastFeet.toFixed(2)} head up ${r.up.toFixed(0)}/s  pop ${r.pop.toFixed(2)}  turns ${r.turn.toFixed(1)}/s  legs ${r.legs.toFixed(2)}`
/** What nobody should see (cells, 10 cm): the whole body off the ground or a limb in it, a part that jumps, a slide or a spin as the rise lets go, or
 * somebody who springs out of a crouch faster than legs put them there (2 m/s). */
const MOST = { float: 0.5, sunk: 0.5, hips: 60, head: 75, hand: 150, lastHips: 2, lastFeet: 1.5, up: 20, pop: 0.4, turn: 7.1, legs: 0.3 }
const holds = (rows, what) => {
  for (const [k, most] of Object.entries(MOST)) {
    const worst = rows.reduce((a, b) => (b[k] > a[k] ? b : a))
    assert.ok(worst[k] <= most, `${what}: ${k} ${worst[k].toFixed(2)}, not ${most} (${show(worst)})`)
  }
}
const judged = (asset, k, recs, opts) => { const run = play(asset, recs, opts); return { name: `${asset.name} ${k}`, on: run.stands.on ?? '', ...judge(run) } }

const falls = Array.from({ length: 24 }, (_, k) => thrown(k * Math.PI / 12, 60 + (k % 4) * 45, (k % 3 - 1) * 0.8, CORE))
const rows = falls.map((recs, k) => judged(player, k, recs))
if (process.argv.includes('--rows') || CORE) for (const r of rows) console.log(show(r))
holds(rows, 'the player')
const ways = rows.map((r) => r.on)
assert.ok(ways.filter((w) => w === 'prone').length >= 5 && ways.filter((w) => w === 'supine').length >= 5, `thrown every way they lie on both sides (${ways})`)
ok(`thrown 24 ways (${ways.filter((w) => w === 'prone').length} face down, ${ways.filter((w) => w === 'supine').length} on their back) they get up with no part of them floating, sunk or jumping (most: off the ground ${(Math.max(...rows.map((r) => r.float)) * 10).toFixed(1)} cm, into it ${(Math.max(...rows.map((r) => r.sunk)) * 10).toFixed(1)} cm)`)

const off = falls.map((recs, k) => judged(player, `${k} running off`, recs, { walks: true }))
if (process.argv.includes('--rows')) for (const r of off) console.log(show(r))
else holds(off, 'running off')
ok('with a key held they run off out of it and do not snap upright')

// Asked for twice, a frame is the same frame: the second asking let the body drop the rest of the way. And what one rise was
// let down from is gone with it.
{
  let off = 0
  for (const recs of falls) {
    const once = play(player, recs), twice = play(player, recs, { asks: 2 })
    once.frames.forEach((f, i) => { if (f.what === 'rises') off = Math.max(off, dist(f.hips, twice.frames[i].hips)) })
    assert.equal(once.inst.letDown.since, Infinity, 'up again, they remember nothing of how they were let down')
  }
  assert.ok(off < 0.02, `a frame asked for twice puts the hips ${off.toFixed(2)} cells elsewhere`)
  ok('asked for twice a frame, the rise is the same')
}

// Something stands where their feet would come down: they get up beside it. Set down there as the ragdoll let go, they shot
// over the road.
const beside = falls.map((recs, k) => judged(player, `${k} beside`, recs, { room: 7.5 }))
if (process.argv.includes('--rows')) for (const r of beside) console.log(show(r))
else {
  holds(beside, 'beside something')
  const most = Math.max(...beside.map((r) => r.hips))
  assert.ok(most < 40, `they move off as fast as someone can get up (${most.toFixed(0)} cells a second)`)
}
ok('with something in the way they begin where they lie and get up beside it')

// A road falls away under them: San Francisco's steepest are about 0.3.
for (const slope of [-0.3, -0.15, 0.15, 0.3]) {
  const graded = falls.filter((_, k) => k % 3 === 0).map((recs, k) => judged(player, `${k * 3} on ${slope}`, recs, { slope }))
  if (process.argv.includes('--rows')) for (const r of graded) console.log(show(r))
  else holds(graded, `on a grade of ${slope}`)
}
ok('on grades to 0.3 they get up off the road as it lies')

// Everyone else has the two rises lent to them, scaled to their own legs.
for (const asset of packs) if (asset !== player) {
  const theirs = [5, 13, 0, 8].map((k) => judged(asset, k, falls[k]))
  if (process.argv.includes('--rows')) for (const r of theirs) console.log(show(r))
  else holds(theirs, asset.name)
}
ok(`${packs.length - 1} other skeletons get up the same way`)

// What `placeRise` is told of the takes is what they are.
for (const [on, take] of Object.entries(RISES)) {
  const inst = createAnimInstance(player), { rig } = bodyOf(player)
  stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 1, walking: 0, running: 0, pace: 0, gettingUp: { t: 0, duration: take.seconds, on } }, [0, 0, 0], 1)
  const w = inst.worldMats, at = (n) => [w[n * 16 + 12], w[n * 16 + 14]], hips = at(rig.hips), head = at(player.bones.head)
  assert.ok(Math.hypot(hips[0] - take.hips[0], hips[1] - take.hips[1]) < 0.1, `${on}: the hips begin at ${hips.map((v) => v.toFixed(2))}, not ${take.hips}`)
  const turn = Math.atan2(head[1] - hips[1], head[0] - hips[0]) - take.head
  assert.ok(Math.abs(Math.atan2(Math.sin(turn), Math.cos(turn))) < 0.03, `${on}: the head lies ${(turn * 57.3).toFixed(1)} degrees from where it is said to`)
  assert.ok(take.seconds * 1 < 2 && player.clips[player.clipAliases[take.clip]].duration >= take.to - 1e-3, `${on}: up within two seconds`)
}
ok('the takes begin where the fit says they do')

// Lying 1.5 cells in front of a solid wall or window sill: `roomToStand` keeps the standing spot at least 3 cells clear,
// while crawling (`lying = true`) can still pass through a narrow gap to reach open ground.
{
  const wallZ = 100
  const wall = (_x, y, z) => (z >= wallZ && y >= 0 ? 1 : 0)
  const lowSill = (_x, y, z) => (z >= wallZ && y >= 3 && y < 4 ? 1 : 0)
  const midSill = (_x, y, z) => (z >= wallZ && y >= 7 && y < 8 ? 1 : 0)
  for (const [label, kind] of [['wall', wall], ['low sill', lowSill], ['mid sill', midSill]]) {
    for (const on of ['prone', 'supine']) {
      for (const [hx, hz] of [[1, 0], [-1, 0], [0, -1]]) {
        const pz = wallZ - 1.5
        const pose = {
          pelvisPos: [10, 0, pz],
          yaw: 0,
          limbs: {
            [BONE.Chest]: { frame: [1, 0, 0, 0, 1, 0, 0, on === 'prone' ? 1 : -1, 0], com: [10, 1, pz] },
            [BONE.Head]: { frame: [1, 0, 0, 0, 1, 0, 0, 0, 1], com: [10 + hx * 5, 1, pz + hz * 5] },
          },
        }
        const place = placeRise(pose, () => 0, (at, lying) => roomToStand(kind, at, lying))
        assert.ok(wallZ - place.at[2] >= 3.0, `${label} (${on}, head [${hx}, ${hz}]): stood at z=${place.at[2].toFixed(2)}, only ${(wallZ - place.at[2]).toFixed(2)} cells from wallZ=${wallZ}`)
      }
    }
  }
  const narrowGap = (x, y, z) => (y >= 0 && x < 20 && (z < 96 || z >= 100) ? 1 : 0)
  const gapPose = {
    pelvisPos: [10, 0, 98],
    yaw: 0,
    limbs: {
      [BONE.Chest]: { frame: [1, 0, 0, 0, 1, 0, 0, -1, 0], com: [10, 1, 98] },
      [BONE.Head]: { frame: [1, 0, 0, 0, 1, 0, 0, 0, 1], com: [5, 1, 98] },
    },
  }
  const gapPlace = placeRise(gapPose, () => 0, (at, lying) => roomToStand(narrowGap, at, lying))
  assert.ok(gapPlace.at[0] >= 23, `narrow gap: expected crawl out to open ground (x >= 23), got x=${gapPlace.at[0].toFixed(2)}`)
  ok('beside a wall or window sill they crawl at least 3 cells clear before standing')
}

// What bears somebody as they get up: it is looked for from just over where they lie, so neither a low ceiling nor a hillside is taken for it or hides it.
for (const [what, top, ceiling] of [['a floor', () => 0, NaN], ['a floor under a ceiling of 30 cm', () => 0, 3], ['a hillside of 1 in 1.5', (z) => Math.floor(z / 1.5), NaN]]) {
  for (const on of ['prone', 'supine']) for (const yaw of [0, 1.3, Math.PI]) {
    let dug = 0, open = false
    const solid = (y, z) => y < top(z) - dug || y === ceiling && !open
    const ground = (x, y, z) => { const from = Math.floor(y); for (let at = from; at > from - 40; at--) if (solid(at, Math.floor(z))) return at + 1; return -99 }
    const at = [10, top(10), 10], borne = riseBorne({ on, at, from: at, yaw, frame: [0, 0, 0, 1] }, ground)
    for (const [why, cells, gone, want] of [['as it was', 0, false, true], ['with the top cell of it gone', 1, false, true], ['with four cells of it gone', 4, false, false], ['with nothing over them any more', 0, true, true]]) {
      dug = cells; open = gone
      for (let u = 0; u <= 1; u += 0.05) assert.equal(borne(u), want, `${on} on ${what}, turned by ${yaw.toFixed(1)}, ${why}: ${u.toFixed(2)} into it`)
    }
  }
}
ok('what bears them as they get up is the ground they lie on, under a low ceiling and on a hillside too')

// Nor is what stands beside them: between walls, or kerbs of 10 and 20 cm, they fall with the floor, with their hips downhill of their feet too.
for (const high of [1, 2, 30]) for (const downhill of [0, 3]) for (const on of ['prone', 'supine']) for (const yaw of [0, 1.3, Math.PI]) {
  const at = [10, 0, 10], [hx, hz] = RISES[on].hips, hips = [10 + Math.cos(yaw) * hx - Math.sin(yaw) * hz, 10 + Math.sin(yaw) * hx + Math.cos(yaw) * hz]
  let dug = 0
  const off = (x, z) => [Math.hypot(x + 0.5 - at[0], z + 0.5 - at[2]), Math.hypot(x + 0.5 - hips[0], z + 0.5 - hips[1])]
  const solid = (x, y, z) => { const [feet, body] = off(x, z); return y < (body < feet ? -downhill : 0) + (Math.min(feet, body) < 1.2 ? -dug : high) }
  const ground = (x, y, z) => { const from = Math.floor(y); for (let k = from; k > from - 40; k--) if (solid(Math.floor(x), k, Math.floor(z))) return k + 1; return -99 }
  const borne = riseBorne({ on, at, from: at, yaw, frame: [0, 0, 0, 1] }, ground)
  for (const [cells, want] of [[0, true], [1, true], [4, false], [40, false]]) {
    dug = cells
    for (let u = 0; u <= 1; u += 0.05) assert.equal(borne(u), want, `${on} beside ${high} cells, hips ${downhill} lower, turned by ${yaw.toFixed(1)}, with ${cells} cells of the floor gone: ${u.toFixed(2)} into it`)
  }
}
ok('and not the walls or kerbs beside them')

// As the game draws the player: in their own recorded motion, which holds each shoe where it came down. What it was held by before they fell
// was put on the left one again in the first frame after the rise.
{
  const worn = wearMotion(player, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose), { toeL, toeR, legL, legR } = limbRigFor(worn)
  for (const on of ['prone', 'supine']) for (const walked of [0, 90]) {
    const inst = createAnimInstance(worn), { seconds } = RISES[on]
    let t = 50, z = 0
    const draw = (how) => { stepCharacterAnim(inst, { seed: 1, own: true, walking: 0, running: 0, pace: 0, stride: 0, down: 0, yaw: 0, at: [0, 0, z], time: t += DT, footGround: () => 0, ...how }, [0, 0, 0], t)
      return [toeL, toeR, legL[1], legR[1]].map((n) => [0, 1, 2].map((a) => inst.outModel[12 + a] + inst.outModel[a] * inst.worldMats[n * 16 + 12] + inst.outModel[4 + a] * inst.worldMats[n * 16 + 13] + inst.outModel[8 + a] * inst.worldMats[n * 16 + 14])) }
    for (let i = 0; i < walked; i++) { z -= 14 * DT; draw({ walking: 1, pace: 14 }) }
    for (let i = 0; i < 90; i++) draw({})
    let before, was
    for (let s = DT; s < seconds * RISE_WALKS; s += DT) { before = was; was = draw({ frame: [0, 0, 0, 1], gettingUp: { t: s, duration: seconds, on, lie: [0, 0, 0, 1] } }) }
    const now = draw({}), off = now.map((p, k) => Math.hypot(...p.map((v, a) => v - 2 * was[k][a] + before[k][a])))
    if (process.argv.includes('--rows')) console.log(`  ${on}, walked ${walked}: ${off.map((v) => (v * 10).toFixed(1))} cm`)
    assert.ok(Math.max(...off) < 0.15, `let go after getting up ${on}, a toe or knee is ${off.map((v) => (v * 10).toFixed(1))} cm off its path in one frame`)
  }
}
ok('let go into the motion the player wears, no shoe or knee jumps')
console.log(`character-rise: ${passed} checks passed`)
