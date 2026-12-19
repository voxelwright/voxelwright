// Somebody a car ran down does not stay on it, nor down for long (#1405): real bodies left on the launch cars at rest, and
// on a hill, in the real core. They come off the short way and are getting up within a few seconds, with no part of them on
// it. They lay there for up to 25 s: a limp hand held on to the car as to a ledge, and each push tried another way off.
//
//   node games/voxels-world/test/folk-off-car.mjs      (after npm --prefix engine run core)
import assert from 'node:assert/strict'
import { ASPHALT, createLab, DT, loadCar, openCore, PAD_Y } from '../../../engine/test/lib/drive-lab.mjs'
import { BONE } from '../../../engine/page/ragdoll-bridge.ts'
import { createWasmRagdollCallbacks, RagdollLiveController } from '../../../engine/page/ragdoll-live.ts'
import { createFolkRise } from '../places/sf/main/folk-rise.ts'

const module = openCore(), X = 1800, Z = 4000
const flat = [[1000, 2600, PAD_Y - 2, PAD_Y, 3800, 4300, ASPHALT]]
/** A road that falls one cell in `run` along x. */
const hill = (run) => Array.from({ length: 400 / run }, (_, k) => [X - 200 + k * run, X - 200 + (k + 1) * run, PAD_Y - 80, PAD_Y - k, 3800, 4300, ASPHALT])

/** Somebody stood at `[along, across]` from a car's middle and as high as `up`, thrown over by `blow`: how they get off it, and up. */
async function left({ car = null, boxes = flat, at: [along, across] = [0, 0], up = 0, yaw = 0, blow, most = 25 }) {
  const lab = createLab(module, boxes), { core } = lab, pushes = []
  let id = 0, time = 100, was = null
  if (car) { id = lab.spawn(car, [X, PAD_Y + 3, Z]); lab.settle(id, 1.5) }
  const here = car ? lab.get(id) : null, middle = here ? [X + car.size[0] / 2, 0, Z + car.size[2] / 2] : [X, 0, Z]
  // The top of what was laid there: `ground_at` knows only the land under it.
  const ground = (x, _y, z) => { let y = PAD_Y + 8; while (y > PAD_Y - 90 && core.world_kind(Math.floor(x), y, Math.floor(z)) === 0) y--; return y + 1 }
  const carAt = (x, _y, z, r) => Boolean(car) && Math.abs(x - middle[0]) < car.size[0] / 2 + r && Math.abs(z - middle[2]) < car.size[2] / 2 + r
  const callbacks = { ...createWasmRagdollCallbacks(core), ragdollRemove: (n) => core.ragdoll_remove(n) }
  const live = new RagdollLiveController(), limp = new Map([[7, { age: 0, ko: false, token: 1, at: [0, 0, 0] }]])
  const nudge = live.nudge.bind(live)
  live.nudge = (seed, push) => { pushes.push([+(time - 100).toFixed(2), ...push.map(Math.round)]); nudge(seed, push) }
  const rise = createFolkRise({ limp, ragdolls: () => live, now: () => time, ground, clear: () => true, carAt })
  const feet = [middle[0] + along, ground(middle[0] + along, 0, middle[2] + across) + up, middle[2] + across]
  assert.ok(feet[1] - up > PAD_Y - 90, 'there is a road under them')
  void live.onHitOrBlast(7, feet, blow, BONE.Chest, callbacks, { yaw })
  await Promise.resolve(); await Promise.resolve()
  let rests = 0, met = !car
  for (; time < 100 + most && !rise.rises(7); time += DT) {
    const [ox, oy, oz] = was?.pelvisPos ?? feet
    live.ingestPoses(lab.advance().poses, DT)
    was = live.poseFor(7) ?? was
    if (car && was) {
      // At rest on it, and not on their way over it: hardly moving for a quarter of a second, over the road and within its sides.
      const [hx, hy, hz] = was.pelvisPos, still = Math.hypot(hx - ox, hy - oy, hz - oz) / DT < 6
      rests = still && carAt(hx, hy, hz, 0) && hy - ground(hx, 0, hz) > 7 ? rests + DT : 0
      met ||= rests > 0.25
    }
    rise.step()
    await Promise.resolve()
  }
  const bones = [BONE.Pelvis, BONE.Chest, BONE.Head].map((b) => was.limbs[b].com)
  return { met, t: time - 100, up: rise.rises(7), pushes, on: bones.filter(([x, y, z]) => y - ground(x, y, z) > 6 && carAt(x, y, z, 3)).length, at: rise.lying(7)?.at, middle, bones: bones.map(([x, y, z]) => [x - middle[0], y - ground(x, 0, z), z - middle[2]].map((v) => +v.toFixed(1))), grade: (ground(middle[0] - 60, 0, middle[2]) - ground(middle[0] + 60, 0, middle[2])) / 120 }
}

/** Somebody who fell past a roof's edge and holds on to it by their hands, `most` seconds of it: whether they hung there, and
 * how high over the road they ever were as they began to get up. */
async function hung(k) {
  const boxes = [...flat, [X - 60, X, PAD_Y, PAD_Y + 60, Z - 60, Z + 60, ASPHALT]], { core, advance } = createLab(module, boxes)
  const ground = (x, y, z) => { let h = Math.floor(y); while (h > PAD_Y - 90 && core.world_kind(Math.floor(x), h, Math.floor(z)) === 0) h--; return h + 1 }
  const live = new RagdollLiveController(), limp = new Map([[7, { age: 0, ko: false, token: 1, at: [0, 0, 0] }]]), dir = Math.PI * k / 8
  const callbacks = { ...createWasmRagdollCallbacks(core), ragdollRemove: (n) => core.ragdoll_remove(n) }
  let time = 100, high = 0, held = 0
  const rise = createFolkRise({ limp, ragdolls: () => live, now: () => time, ground, clear: () => true, carAt: () => false })
  void live.onHitOrBlast(7, [X + 1 + (k % 4) * 0.5, PAD_Y + 62, Z], [Math.cos(dir) * 460, 0, Math.sin(dir) * 460], BONE.Pelvis, callbacks, { yaw: dir })
  await Promise.resolve(); await Promise.resolve()
  for (; time < 112; time += DT) {
    live.ingestPoses(advance().poses, DT)
    const pose = live.poseFor(7), over = pose ? pose.pelvisPos[1] - ground(pose.pelvisPos[0], pose.pelvisPos[1] + 4, pose.pelvisPos[2]) : 0
    rise.step()
    if (rise.rises(7)) return { held, over: high, up: time - 100 }
    if (over > 25) held += DT
    high = over
    await Promise.resolve()
  }
  return { held, over: 0, up: null }
}

const rows = []
for (const name of ['toro_furia_60', 'hoshi_wrt', 'caliber_hawk']) {
  const car = loadCar(name), [long, tall, wide] = car.size
  // On the bonnet, the roof and the boot, in the middle and to a side, and thrown along the car and across it.
  for (const part of [0.36, 0.28, 0, -0.34]) for (const side of [0, 0.25]) for (const [k, blow] of [[900, 0, 0], [-500, 0, 500], [0, 0, -900]].entries()) {
    const r = await left({ car, at: [long * part, wide * side], up: tall + 1, yaw: k * 2, blow })
    rows.push({ what: `${name} ${part} ${side} ${k}`, ...r })
  }
}
const hills = []
for (const run of [20, 10, 7, 5]) for (let k = 0; k < 6; k++) hills.push({ what: `1 in ${run}, ${k}`, ...await left({ boxes: hill(run), yaw: k, blow: [Math.cos(k) * 1500, 0, Math.sin(k) * 1500] }) })
if (process.argv.includes('--rows')) for (const r of [...rows, ...hills]) console.log(r.what.padEnd(28), r.up ? r.t.toFixed(1) : 'never', 'on', r.on, r.met ? 'lay on it' : 'fell off', 'grade', r.grade.toFixed(2), 'lies', JSON.stringify(r.bones), JSON.stringify(r.pushes))
const worst = (list) => list.reduce((a, b) => (b.t > a.t ? b : a)), mid = (list) => list.map((r) => r.t).sort((a, b) => a - b)[list.length >> 1]
console.log(`on a car: up after ${mid(rows).toFixed(1)} s, at most ${worst(rows).t.toFixed(1)} (${worst(rows).what}), ${rows.filter((r) => r.on).length} of ${rows.length} with a part of them over it, pushes ${Math.max(...rows.map((r) => r.pushes.length))}`)
console.log(`on a hill: up after ${mid(hills).toFixed(1)} s, at most ${worst(hills).t.toFixed(1)} (${worst(hills).what})`)
const lay = ['toro_furia_60', 'hoshi_wrt', 'caliber_hawk'].map((name) => rows.filter((r) => r.what.startsWith(name) && r.met).length)
assert.ok(lay.every((n) => n >= 6), `on each car some came to rest before they got off it (${lay} of 24)`)
assert.ok(rows.every((r) => r.up && r.t < 7 && r.pushes.length < 3), 'everybody is off the car and getting up within seven seconds, after a push or two')
assert.ok(rows.every((r) => !r.on), 'and nobody gets up with their hips, chest or head over it')
assert.ok(hills.every((r) => r.up && r.t < 4), 'nobody is kept down by a hill')
const roofs = []
for (let k = 0; k < 16; k++) roofs.push(await hung(k))
if (process.argv.includes('--rows')) for (const r of roofs) console.log('roof', r.held.toFixed(1), 's up there, gets up', r.up?.toFixed(1), 'at', r.over.toFixed(1))
assert.ok(roofs.filter((r) => r.held > 1.5).length >= 3, `some hang from the roof's edge (${roofs.map((r) => r.held.toFixed(1))} s)`)
assert.ok(roofs.every((r) => r.over < 6), `and nobody gets up on the road from there (${roofs.map((r) => r.over.toFixed(0))} cells up)`)
console.log(`from a roof's edge: ${roofs.filter((r) => r.held > 1.5).length} of ${roofs.length} hang there, and all get up from the ground`)
console.log('folk-off-car: ok')
