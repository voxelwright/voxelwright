// Nobody is held up by nothing (#1405). Somebody who staggered or got up as the floor went from under them stayed up in the
// air: the core held their hips at a place in the world, and the recorded rise went on by its clock. Here the floor of a room
// is taken out of a real core at such a moment, 3 m over another one, and it is measured how they are drawn from then on.
// Node, no GPU.
//
//   node games/voxels-world/test/floor-gone.ts      (after npm --prefix engine run core)
import assert from 'node:assert/strict'
import { createSimClock, setActiveSimClock } from '../../../engine/runtime/sim-clock.ts'
import type { CharacterAsset } from '../../../engine/page/character-format.ts'
import type { CoreExports } from '../../../engine/page/core-abi.d.ts'
import type { Person } from '../../../engine/page/people.ts'
import type { Tumble } from '../../../engine/page/person.ts'
import { BONE, drawnWords, RAGDOLL_MODE, type Vec3 } from '../../../engine/page/ragdoll-bridge.ts'
import { createWasmRagdollCallbacks, RagdollLiveController, type RagdollMoverCallbacks } from '../../../engine/page/ragdoll-live.ts'
import { createLab, openCore, PAD_Y } from '../../../engine/test/lib/drive-lab.ts'
import { createAnimInstance, drawnBodyOf, stepCharacterAnim } from '../../../kits/characters/character-anim.ts'
import { borrowClips } from '../../../kits/characters/character-borrow.ts'
import { ragdollRigFor } from '../../../kits/characters/character-ragdoll.ts'
import { donors, roster } from '../../../kits/test/motion/cast.mjs'
import { createCarBailout } from '../places/sf/main/car-bailout.ts'
import { createFolkKnockback } from '../places/sf/main/combat-knockback.ts'
import { createFolkRise, gettingUp } from '../places/sf/main/folk-rise.ts'

const DT = 1 / 60, X = 1000, Z = 4000, FLOOR = PAD_Y, UNDER = PAD_Y - 34, WOOD = 5, AIR = 0, SEED = 11
/** How far somebody falls in half a second from rest (cells), and what of that they must (they may still hang over an edge of it, or begin to fall a moment late). */
const HALF_A_SECOND = 0.5 * 98.1 * 0.25, FALLS = 0.7 * HALF_A_SECOND
/** What no joint may jump by in a frame as one way of drawing them takes over from the other (cells). */
const JUMPS = 1
const module = openCore()
const packs = (roster as CharacterAsset[]).map((a) => borrowClips(a, donors as CharacterAsset[])).filter((a) => ragdollRigFor(a))
let passed = 0
const ok = (what: string) => { passed++; console.log(`  ok  ${what}`) }
const cm = (cells: number) => (cells * 10).toFixed(0)
const flush = () => new Promise<void>((done) => { setTimeout(done, 0) })
const clock = setActiveSimClock(createSimClock())
const now = () => clock.nowMs() / 1000

/** A hole in the floor: all of it, or `[x0, x1, z0, z1]` from the cell that bears them as it opens, so many cells deep. */
type Hole = { readonly box?: readonly number[]; readonly deep?: number }

/** Somebody of this rig who has stood in the room for a second. */
function scene(asset: CharacterAsset) {
  const lab = createLab(module, [[X - 60, X + 60, FLOOR - 4, FLOOR, Z - 60, Z + 60, WOOD], [X - 200, X + 200, UNDER - 4, UNDER, Z - 200, Z + 200, WOOD]])
  const core = lab.core as unknown as CoreExports
  const ground = (x: number, y: number, z: number) => core.world_under(Math.floor(x), Math.floor(y), Math.floor(z), 60)
  // (The hips and all that hangs on them. What the hips hang on in the file is not seen, and is put down elsewhere as it pleases.)
  const hips = ragdollRigFor(asset)!.hips, ofBody = (n: number): boolean => n >= 0 && (n === hips || ofBody(asset.nodes[n]!.parent)), bones = asset.nodes.map((_, n) => n).filter(ofBody)
  const inst = createAnimInstance(asset), feet: Vec3 = [X, FLOOR, Z], anchor: Vec3 = [X - 8, FLOOR, Z - 8]
  const stands = { seed: SEED, own: false, walking: 0, running: 0, stride: 0, down: 0, yaw: 0, at: feet } as unknown as Person
  const live = new RagdollLiveController({ nowMs: () => clock.nowMs() }), limp = new Map<number, { age: number; ko: boolean; token: number; at: [number, number, number] }>()
  const limbs: RagdollMoverCallbacks = createWasmRagdollCallbacks(core, { onSettled: (seed) => { limp.delete(seed) } })
  const draw = (p: Person) => stepCharacterAnim(inst, { ...p, time: now(), footGround: (x: number, z: number) => ground(x, FLOOR + 6, z) } as Person, anchor, now())
  for (let i = 0; i < 60; i++) { clock.step(DT); draw(stands) }
  return {
    core, ground, inst, feet, stands, live, limp, limbs, draw,
    hips: () => drawnBodyOf(inst)!.hips,
    joints: () => bones.map((n): Vec3 => {
      const { worldMats: w, outModel: m, outAnchor: from } = inst
      return [0, 1, 2].map((a) => from[a]! + m[12 + a]! + m[a]! * w[n * 16 + 12]! + m[4 + a]! * w[n * 16 + 13]! + m[8 + a]! * w[n * 16 + 14]!) as Vec3
    }),
    /** The world goes on by a frame, and the page hears of it. */
    async advance() { clock.step(DT); live.ingestPoses(lab.advance(DT).poses, DT); await flush() },
    cut({ box, deep = 4 }: Hole, at: Vec3) {
      const x = Math.floor(at[0]), z = Math.floor(at[2]), [x0, x1, z0, z1] = box ? [x + box[0]!, x + box[1]!, z + box[2]!, z + box[3]!] : [X - 60, X + 60, Z - 60, Z + 60]
      const words = [5, 1, x0!, x1!, FLOOR - deep, FLOOR, z0!, z1!, AIR], room = core.edits_room(words.length)
      new Int32Array(core.memory.buffer, room, words.length).set(words)
      core.world_edit(-1)
    },
  }
}
type Scene = ReturnType<typeof scene>

interface Course {
  /** How far their hips came down in the half second after the floor went, and the most a joint was off its own path in a frame. */
  fell: number; jump: number
  /** How often they were limp, and how high over the upper floor they ended. */
  falls: number; ends: number
  /** How long after the floor went they were on their feet again (seconds). */
  up: number
}

/** Draws them frame by frame: `frame` says how, whether the core moves them (`doll`) and has them limp, when it is time for the hole, and what bears them then:
 * their hips, or once they stand their feet. */
async function watch(s: Scene, hole: Hole | null, frame: () => { p: Person; doll: boolean; limp: boolean; cut: boolean; stands: boolean; done: boolean }): Promise<Course> {
  const c: Course = { fell: NaN, jump: 0, falls: 0, ends: NaN, up: NaN }
  let cutAt = NaN, high = 0, was: Vec3[] | null = null, before: Vec3[] | null = null, limp = false, doll = false
  for (let i = 0; i < 60 * 14; i++) {
    await s.advance()
    const f = frame()
    s.draw(f.p)
    const first = f.doll && !doll
    if (f.limp && !limp) c.falls++
    limp = f.limp; doll = f.doll
    const joints = s.joints(), t = now() - cutAt
    // (While the core moves them, and how far each is from where it was going: falling is no jump. In the first such frame it is from where it was drawn: a
    // recorded take's own flick just before it is not the fall's, #3329.)
    if (doll && was && before && t > 0 && t < 0.4) for (const [n, at] of joints.entries()) c.jump = Math.max(c.jump, Math.hypot(...at.map((v, a) => v - was![n]![a]! - (first ? 0 : was![n]![a]! - before![n]![a]!))))
    before = was; was = joints
    if (Number.isNaN(cutAt) && f.cut) { cutAt = now(); high = s.hips()[1]; if (hole) s.cut(hole, f.stands ? f.p.at as Vec3 : s.hips()) }
    if (Math.abs(t - 0.5) < DT / 2) c.fell = high - s.hips()[1]
    if (f.done && t > 0.6) { c.up = t; c.ends = f.p.at[1] - FLOOR; return c }
  }
  return c
}

/** Knocked down by `push`, and the floor goes so far into their getting up (of the whole), or with no `at` a tenth of a second after they were struck. */
async function onTheStreet(asset: CharacterAsset, push: Vec3, at: number | null, hole: Hole | null): Promise<Course> {
  const s = scene(asset), folkSeen = new Map([[SEED, s.stands]])
  let fall: (seed: number) => void = () => {}, rose = NaN
  const rise = createFolkRise({ limp: s.limp, ragdolls: () => s.live, now, ground: s.ground, clear: () => true, carAt: () => false, falls: (seed) => { fall(seed) } })
  const knocks = createFolkKnockback({
    limp: s.limp, folkRise: rise, ragdolls: () => s.live, limbs: s.limbs, markShot() {}, emitGunshotShock() {},
    deps: {
      far: false, query: new URLSearchParams(), view: () => ({ eye: s.feet }), folkSeen, shotFolkSeeds: new Set(), blockIfShielded: () => false,
      getPoliceFeat: () => null, getGroundTrails: () => null, groundUnder: s.ground, BONE, RAGDOLL_MODE, drawnBody: () => drawnBodyOf(s.inst),
    },
  } as unknown as Parameters<typeof createFolkKnockback>[0])
  fall = knocks.fall
  knocks.knockByVehicle(s.stands, push)
  await flush()
  const struck = now()
  return watch(s, hole, () => {
    rise.step()
    // (As the page's own list of people is made: tier2.ts.)
    const tumble = rise.drawn(SEED), pose = tumble ? undefined : s.live.poseFor(SEED), home = rise.lying(SEED)?.at ?? folkSeen.get(SEED)!.at
    const p: Person = tumble ? gettingUp(s.stands, tumble) : pose ? { ...s.stands, at: pose.feetPos, yaw: pose.yaw, ragdollPose: pose } : { ...s.stands, at: home }
    folkSeen.set(SEED, p)
    if (tumble && Number.isNaN(rose)) rose = now()
    const u = tumble && 'duration' in tumble ? tumble.t / tumble.duration : 0
    return { p, doll: !tumble && Boolean(pose), limp: !tumble && pose?.mode === RAGDOLL_MODE.FullRagdoll, stands: u > 0.6, cut: at === null ? now() - struck > 0.1 : u >= at, done: !s.limp.has(SEED) }
  })
}

/** The player, thrown out of a car and getting up. */
async function thePlayer(asset: CharacterAsset, push: Vec3, at: number, hole: Hole | null): Promise<Course> {
  const s = scene(asset), body = drawnBodyOf(s.inst)!, size = [46, 15, 20], middle = [X, FLOOR + 8, Z - 30]
  const thing = { id: 40, doorFL: 0, doorFR: 0 } as never
  const target = {
    id: 'living:40', powertrain: 'combustion',
    spec: { size, front: 0, seats: [[26, 3.1, 6.2]], cabin: { seat: [26, 3.1, 6.2], enclosed: true, floorY: 3.1, ceilY: 13.5, halfW: 3.4 }, kind: 'car' },
    sample: () => ({ alive: true, center: middle, rot: [0, 0, 0, 1], speed: 278, placeLocal: (l: number[]) => l.map((v, k) => middle[k]! + v - size[k]! / 2) }),
  } as never
  const bail = createCarBailout({
    ragdolls: () => s.live, limbs: () => s.limbs, middleOf: () => middle, ground: s.ground, clear: () => true, drawnBody: () => drawnBodyOf(s.inst), hurt() {},
    throwOut: async () => { const id = await s.limbs.ragdollSpawn(s.feet, 0, drawnWords(body, s.feet)); await s.limbs.ragdollHit(id, BONE.Chest, push, 0); return id },
  })
  assert.ok(bail.start(thing, target), 'out of the car')
  for (let i = 0, said = 'wait'; said === 'wait'; i++) { assert.ok(i < 60, 'the core threw them out'); await s.advance(); said = bail.step() }
  bail.pose(false); bail.out()
  let last: Tumble | null = null
  return watch(s, hole, () => {
    const pose = bail.pose(true), done = pose === null
    last = pose ?? last
    const limp = Boolean(pose && 'limbs' in pose)
    const p = pose && 'limbs' in pose ? { ...s.stands, at: pose.feetPos, yaw: pose.yaw, ragdollPose: pose } : gettingUp(s.stands, last!)
    return { p, doll: limp, limp, stands: at > 0.6, cut: Boolean(pose && 'on' in pose && pose.t / pose.duration >= at), done }
  })
}

const BACK: Vec3 = [0, 0, 500], FORWARD: Vec3 = [0, 60, -600], SHOVE: Vec3 = [0, 0, 300]
const worst = (all: readonly Course[], of: (c: Course) => number, most: boolean) => all.map((c, i) => [of(c), packs[i % packs.length]!.name] as const).reduce((a, b) => (most ? b[0] > a[0] : !(b[0] >= a[0])) ? b : a)

console.log('1. The floor goes from under somebody on the street')
for (const [what, push, at] of [
  ['as they stagger', SHOVE, null], ['as they begin to get up off their back', BACK, 0.15], ['as they stand up off their back', BACK, 0.75],
  ['as they begin to get up off their face', FORWARD, 0.15], ['as they stand up off their face', FORWARD, 0.75],
] as const) {
  const all: Course[] = []
  for (const asset of packs) all.push(await onTheStreet(asset, push, at, {}))
  const least = worst(all, (c) => c.fell, false), jump = worst(all, (c) => c.jump, true), ends = worst(all, (c) => Math.abs(c.ends - (UNDER - FLOOR)), true)
  console.log(`      ${what}: half a second later they are ${cm(least[0])} cm lower at least (${least[1]}), of ${cm(HALF_A_SECOND)}; a joint jumps by ${cm(jump[0])} cm in a frame at most (${jump[1]}); up again ${worst(all, (c) => c.up, true)[0].toFixed(1)} s after it at most, ${cm(ends[0])} cm off the floor below (${ends[1]})`)
  assert.ok(least[0] >= FALLS, `${what}: ${least[1]} is only ${cm(least[0])} cm lower half a second after the floor went`)
  assert.ok(jump[0] <= JUMPS, `${what}: a joint of ${jump[1]} jumps by ${cm(jump[0])} cm`)
  assert.ok(ends[0] < 1, `${what}: ${ends[1]} ends ${cm(ends[0])} cm off the floor below`)
  ok(`${what}: all ${packs.length} fall, and get up on the floor below`)
}

console.log('2. What is no reason to fall')
for (const [what, hole] of [
  ['with the floor left alone', null], ['with a hole beside them', { box: [14, 60, -60, 60] }], ['with a hole of one cell under them', { box: [0, 1, 0, 1] }], ['with a cell off the top of the floor', { deep: 1 }],
] satisfies [string, Hole | null][]) for (const [how, push] of [['their back', BACK], ['their face', FORWARD]] as const) for (const at of [0.15, 0.75]) {
  for (const asset of packs.slice(0, 6)) {
    const c = await onTheStreet(asset, push, at, hole)
    assert.ok(c.falls === 1 && Math.abs(c.ends) < 0.5, `${what}, ${at} into getting up off ${how}: ${asset.name} falls ${c.falls} times, and ends ${cm(c.ends)} cm over the floor`)
  }
  if (at > 0.5) ok(`${what} they get up off ${how} as ever`)
}
{
  const all = [] as Course[]
  for (const asset of packs) all.push(await onTheStreet(asset, SHOVE, null, null))
  assert.ok(all.every((c) => c.falls === 0 && Math.abs(c.ends) < 0.5 && c.up < 1), 'nobody falls who was only shoved')
  ok('whoever is only shoved keeps their feet')
}

console.log('3. The player, out of a car')
{
  const asset = packs.find((a) => a.name.startsWith('player')) ?? packs[0]!
  for (const [how, push] of [['their back', BACK], ['their face', FORWARD]] as const) for (const at of [0.15, 0.75]) {
    const kept = await thePlayer(asset, push, at, null), c = await thePlayer(asset, push, at, {})
    assert.ok(kept.falls === 1 && kept.up < 2, `on a floor they get up off ${how} once (${kept.falls}, ${kept.up.toFixed(1)} s)`)
    console.log(`      ${at} into getting up off ${how}: ${cm(c.fell)} cm lower half a second after the floor went, a joint jumps by ${cm(c.jump)} cm at most, up again after ${c.up.toFixed(1)} s`)
    assert.ok(c.fell >= FALLS, `only ${cm(c.fell)} cm lower half a second after the floor went`)
    assert.ok(c.jump <= JUMPS, `a joint jumps by ${cm(c.jump)} cm`)
    assert.ok(c.falls === 2 && Math.abs(c.ends - (UNDER - FLOOR)) < 1, `they fall, and get up on the floor below (${c.falls}, ${cm(c.ends)} cm)`)
  }
  ok('the player falls too, and gets up below')
}
console.log(`floor gone: ${passed} checks passed`)
