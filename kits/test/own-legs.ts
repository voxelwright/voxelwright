// Whoever is struck falls on their own legs (#1405). Every ragdoll had the same: whose own are shorter was lifted off the
// road as it took over, the street chef by 15 cm, and whose are longer was drawn with their shoes in it. Every shipped rig is
// shot where it stands, as short and as tall as the crowd has it, and its shoes are measured against the ground under them
// for as long as it takes to go down. Node, no GPU.
//
//   node kits/test/own-legs.ts      (after npm --prefix engine run core)
//
// With --everybodys the limits are asked of the legs that everybody had, which fails.
import assert from 'node:assert/strict'
import { createAnimInstance, crowdVariety, drawnBodyOf, stepCharacterAnim, type CharacterAnimInstance } from '../characters/character-anim.ts'
import { borrowClips } from '../characters/character-borrow.ts'
import { legsOf } from '../characters/character-legs.ts'
import { placeRise, riseAt, riseFrame, RISES } from '../characters/character-rise.ts'
import { limbRigFor } from '../characters/character-ik.ts'
import { ragdollRigFor } from '../characters/character-ragdoll.ts'
import { CHR_STATIC_FLOATS, type CharacterAsset } from '../../engine/page/character-format.ts'
import type { CoreExports } from '../../engine/page/core-abi.d.ts'
import type { Person } from '../../engine/page/people.ts'
import { BONE, drawnWords, LEG_RANGES, legsIn, poseToLimbTransforms, quatRotate, type LegMeasures, type RagdollPoseRecord, type RagdollRenderPose, type Vec3 } from '../../engine/page/ragdoll-bridge.ts'
import { raycastFolkBones } from '../../engine/page/ragdoll-live.ts'
import { createLab, openCore, PAD_Y } from '../../engine/test/lib/drive-lab.ts'
import { roster, donors } from './motion/cast.mjs'
import { shoeVertices } from './motion/skin.mjs'

const EVERYBODYS = process.argv.includes('--everybodys'), DT = 1 / 60, X = 1000, Z = 4000, ASPHALT = 5
const module = openCore()
const packs = (roster as CharacterAsset[]).map((a) => borrowClips(a, donors as CharacterAsset[])).filter((a) => ragdollRigFor(a))
let passed = 0
/** The core's word for somebody who lies. */
const LIES = 2
const ok = (what: string) => { passed++; console.log(`  ok  ${what}`) }
const cm = (cells: number) => (cells * 10).toFixed(1)
const middle = (of: readonly number[]) => [...of].sort((a, b) => a - b)[of.length >> 1]!

/** The ground: its boxes, and its top at a place. They stand at X, Z and face down the rows of z. */
const GROUNDS: Record<string, { boxes: number[][]; top: (x: number, z: number) => number }> = {
  'flat road': { boxes: [[X - 200, X + 200, PAD_Y - 4, PAD_Y, Z - 200, Z + 200, ASPHALT]], top: () => PAD_Y },
  // A cell up in six: as steep as the hills of the city are walked.
  'a hill': {
    boxes: Array.from({ length: 60 }, (_, i) => [X - 200, X + 200, PAD_Y - 40, PAD_Y + i - 30, Z - 6 * (i - 29), Z - 6 * (i - 30), ASPHALT]),
    top: (_, z) => PAD_Y - 30 + Math.max(0, Math.min(59, Math.ceil((Z - z) / 6) + 29)),
  },
  // Its edge lies between their feet.
  'a kerb': { boxes: [[X - 200, X + 200, PAD_Y - 4, PAD_Y, Z - 200, Z + 200, ASPHALT], [X, X + 200, PAD_Y, PAD_Y + 1, Z - 200, Z + 200, ASPHALT]], top: (x) => PAD_Y + (x >= X ? 1 : 0) },
}
/** A floor one cell thick, with nothing under it. */
const BOARDS = [[X - 200, X + 200, PAD_Y - 1, PAD_Y, Z - 200, Z + 200, ASPHALT]]
/** A rifle's round in the chest from in front, which fells them, and one in the leg, which may not (`resolveShotImpact`). */
const SHOTS = { 'in the chest': [BONE.Chest, 500], 'in the leg': [BONE.ThighL, 250] } as const

/** The shortest, the middle and the tallest that the crowd has of this rig. */
const sizesOf = (asset: CharacterAsset) => {
  const all = Array.from({ length: 400 }, (_, seed) => crowdVariety(seed, asset.name)).sort((a, b) => a.heightScale - b.heightScale)
  return [all[0]!, all[200]!, all[399]!]
}
const core = (ground: keyof typeof GROUNDS) => createLab(module, GROUNDS[ground]!.boxes)

/** How high the lowest of each shoe is over the ground under it, as drawn (cells). */
function solesOver(inst: CharacterAnimInstance, shoes: number[][], top: (x: number, z: number) => number): number[] {
  const { asset, currJoints: J, outModel: m, outAnchor: from } = inst, V = asset.staticVertices
  return shoes.map((shoe) => shoe.reduce((low, v) => {
    const s = v * CHR_STATIC_FLOATS, at = [0, 0, 0]
    let all = 0
    for (let k = v * 4; k < v * 4 + 4; k++) {
      const w = asset.skinWeights[k]!, j = asset.skinJoints[k]! * 16
      all += w
      for (let a = 0; a < 3; a++) at[a] += w * (J[j + a]! * V[s]! + J[j + 4 + a]! * V[s + 1]! + J[j + 8 + a]! * V[s + 2]! + J[j + 12 + a]!)
    }
    const [x, y, z] = [0, 1, 2].map((a) => from[a]! + m[12 + a]! + (m[a]! * at[0]! + m[4 + a]! * at[1]! + m[8 + a]! * at[2]!) / all)
    return Math.min(low, y! - top(x!, z!))
  }, Infinity))
}

/** The feet that everybody had. */
const EVERYBODYS_FOOT = { ankle: 0.5, soleBehind: 0.35, soleAhead: 1.45 }
/** How deep the body's own feet are in the ground, the round ones that the core has (`standing_scaled`), whatever is drawn on them (cells). */
function feetIn(pose: RagdollRenderPose, { ankle, soleBehind, soleAhead }: Pick<LegMeasures, keyof typeof EVERYBODYS_FOOT>, top: (x: number, z: number) => number): number {
  return Math.max(...[BONE.FootL, BONE.FootR].flatMap((foot) => [soleBehind, -soleAhead].map((along) => {
    const { origin: o, frame: f } = pose.limbs[foot]!, [x, y, z] = [0, 1, 2].map((a) => o[a]! - f[3 + a]! * (ankle - 0.5) + f[6 + a]! * along)
    return top(x!, z!) - (y! - 0.5)
  })))
}

type Lab = ReturnType<typeof createLab>
type Falls = Pick<CoreExports, 'memory' | 'edits_room' | 'ragdoll_spawn_drawn' | 'ragdoll_hit' | 'ragdoll_stand_up' | 'ragdoll_remove'>
const fallsOf = (lab: Lab) => lab.core as unknown as Falls
/** What the core is told of somebody, as the page's worker tells it. Returns their ragdoll. */
function begin(lab: Lab, words: Float32Array, feet: Vec3): number {
  const core = fallsOf(lab), room = core.edits_room(words.length)
  new Float32Array(core.memory.buffer, room, words.length).set(words)
  return core.ragdoll_spawn_drawn(...feet, 0, words.length)
}
const told = (lab: Lab, id: number, dt: number): RagdollPoseRecord => lab.advance(dt).poses.find((p) => p.id === id)!

/** Somebody of this rig who has stood for a second, or done what `doing` says, and how to go on drawing them. */
function somebody(asset: CharacterAsset, size: ReturnType<typeof crowdVariety>, top: (x: number, z: number) => number, doing: Partial<Person> = {}) {
  const inst = createAnimInstance(asset, size), feet: Vec3 = [X, top(X, Z), Z], anchor: Vec3 = [X - 8, PAD_Y, Z - 8]
  let t = 50
  const draw = (how: Partial<Person> = {}) => stepCharacterAnim(inst, {
    seed: 11, own: false, walking: 0, running: 0, stride: 0, down: 0, yaw: 0, at: feet, time: t += DT, footGround: top, ...how,
  } as Person, anchor, t)
  for (let i = 59; i >= 0; i--) draw({ ...doing, at: [feet[0], feet[1], feet[2] + (doing.pace ?? 0) * i * DT] })
  return { inst, feet, draw, as: (pose: RagdollRenderPose) => draw({ at: pose.feetPos, yaw: pose.yaw, ragdollPose: pose }) }
}
/** Where a joint of theirs is drawn. */
const jointOf = ({ worldMats: w, outModel: m, outAnchor: from }: CharacterAnimInstance, node: number): Vec3 =>
  [0, 1, 2].map((a) => from[a]! + m[12 + a]! + m[a]! * w[node * 16 + 12]! + m[4 + a]! * w[node * 16 + 13]! + m[8 + a]! * w[node * 16 + 14]!) as Vec3
/** What is hit from the left of a place by a round that goes no further than a little past it. */
const struckAt = (person: { seed: number; at: Vec3; yaw: number; ragdollPose: RagdollRenderPose }, [x, y, z]: Vec3, from: number) =>
  raycastFolkBones([x + from, y, z], [-from, 0, 0], 2 * Math.abs(from), [person])

interface Fall {
  who: string
  /** How deep the deeper shoe went, and how high the lower one was while they stood (cells). */
  sunk: number; over: number
  /** How deep the body's own feet were as it was made, and the deepest they went from there on. */
  began: number; deep: number
  /** How far the body was lifted as it was made, and how far the knees and ankles that bullets meet were from the drawn ones. */
  lifted: number; apart: number
  /** Rounds through a drawn shin that met it, of so many. */
  met: number; rounds: number
  stood: boolean
}

function shoot(lab: Lab, asset: CharacterAsset, size: ReturnType<typeof crowdVariety>, top: (x: number, z: number) => number, [bone, push]: readonly [number, number], own: boolean, doing?: Partial<Person>): Fall {
  const { inst, feet, as } = somebody(asset, size, top, doing), rig = limbRigFor(asset), shoes = shoeVertices(asset, rig) as number[][]
  const body = drawnBodyOf(inst)!, { legs, ...bare } = body, words = drawnWords(own ? body : bare, feet)!, foot = own && legs ? legs : EVERYBODYS_FOOT
  assert.ok(legs, `${asset.name}: has legs to measure`)
  const id = begin(lab, words, feet)
  // (Asked to step no time at all, the core tells of them as they begin.)
  const first = told(lab, id, 0), low = quatRotate(first.bones[BONE.Pelvis]!, [0, -0.45, 0])
  const fall: Fall = { who: `${asset.name} at ${size.heightScale.toFixed(2)}`, sunk: -Infinity, over: -Infinity, began: feetIn(poseToLimbTransforms(first, { legs: legsIn(words) }), foot, top), deep: -Infinity, lifted: first.pelvisPos[1] + low[1] - body.hips[1], apart: 0, met: 0, rounds: 0, stood: true }
  fallsOf(lab).ragdoll_hit(id, bone, 0, 0, push, 0)
  for (let i = 0; i < 48; i++) {
    const record = told(lab, id, DT), pose = poseToLimbTransforms(record, { legs: legsIn(words) })
    as(pose)
    fall.deep = Math.max(fall.deep, feetIn(pose, foot, top))
    const soles = solesOver(inst, shoes, top)
    fall.sunk = Math.max(fall.sunk, -Math.min(...soles))
    if (record.mode === LIES) fall.stood = false
    // (Once they are on their back a shoe may come up.)
    if (i < 12) fall.over = Math.max(fall.over, Math.min(...soles))
    // (The drawing eases into the body over its first tenth of a second.)
    if (i < 12) continue
    for (const [side, leg, shin, foot] of [[-1, rig.legL, BONE.ShinL, BONE.FootL], [1, rig.legR, BONE.ShinR, BONE.FootR]] as const) {
      const knee = jointOf(inst, leg![1]!), ankle = jointOf(inst, leg![2]!)
      for (const [drawn, limb] of [[knee, shin], [ankle, foot]] as const) fall.apart = Math.max(fall.apart, Math.hypot(...drawn.map((v, a) => v - pose.limbs[limb]!.origin[a]!)))
      // A hand's breadth over the ankle, from their own side, while they still stand on it.
      if (i > 20 || !fall.stood) continue
      fall.rounds++
      const hit = struckAt({ seed: 11, at: pose.feetPos, yaw: pose.yaw, ragdollPose: pose }, ankle.map((v, a) => v + (knee[a]! - v) * 0.25) as Vec3, side * 1.5)
      if (hit?.bone === shin) fall.met++
    }
  }
  fallsOf(lab).ragdoll_remove(id)
  return fall
}

// (Whoever goes down lies with a shoe on its side by the end, and it is wider than the round foot of the body: that much is in
// the road. Whoever is shot in the leg keeps standing. A foot of the body that is stamped down goes `deeper` than it was, but
// by less than half of its own 10 cm: with its middle in the ground it may be put out on the far side.)
const LIMITS = { sunk: { 'in the chest': 0.8, 'in the leg': 0.2, 'on the move': 0.9 }, over: 0.2, apart: 0.35, deeper: 0.5 }
const most = (falls: readonly Fall[], of: 'sunk' | 'over' | 'lifted' | 'apart' | 'began') => falls.reduce((a, b) => b[of] > a[of] ? b : a)
for (const [ground, { top }] of Object.entries(GROUNDS)) for (const [where, shot] of Object.entries(SHOTS)) {
  const lab = core(ground), fallen = (own: boolean) => packs.flatMap((asset) => sizesOf(asset).map((size) => shoot(lab, asset, size, top, shot, own)))
  const today = fallen(false), falls = EVERYBODYS ? today : fallen(true)
  for (const [whose, all] of [['everybody\'s legs', today], ['their own', falls]] as const) {
    const say = (of: 'sunk' | 'over' | 'apart') => `${cm(middle(all.map((f) => f[of])))} cm, ${cm(most(all, of)[of])} at most (${most(all, of).who})`
    console.log(`      ${ground}, shot ${where}, on ${whose}: shoes in the ground by ${say('sunk')}; the lower one over it by ${say('over')}; the joints of the legs off by ${say('apart')}; lifted ${cm(most(all, 'lifted').lifted)}; ${all.filter((f) => f.stood).length} of ${all.length} keep their feet`)
  }
  for (const what of ['sunk', 'over', 'apart'] as const) {
    const worst = most(falls, what), limit = what === 'sunk' ? LIMITS.sunk[where as keyof typeof SHOTS] : LIMITS[what]
    assert.ok(worst[what] <= limit, `${ground}, shot ${where}: ${worst.who}, ${what} ${cm(worst[what])} cm`)
    assert.ok(EVERYBODYS || middle(falls.map((f) => f[what])) <= middle(today.map((f) => f[what])) + 0.01, `${ground}, shot ${where}: most of them are ${what} by more than they were`)
  }
  assert.ok(most(falls, 'lifted').lifted < 0.02, `${ground}: ${most(falls, 'lifted').who} is lifted ${cm(most(falls, 'lifted').lifted)} cm as their body is made`)
  assert.equal(falls.filter((f) => f.stood).length, today.filter((f) => f.stood).length, `${ground}, shot ${where}: as many keep their feet as did`)
  const sum = (of: 'met' | 'rounds') => falls.reduce((all, f) => all + f[of], 0)
  if (sum('rounds')) console.log(`      ${ground}, shot ${where}: ${sum('met')} of ${sum('rounds')} rounds through a drawn shin meet it`)
  assert.equal(sum('met'), sum('rounds'), `${ground}, shot ${where}: a round through a drawn shin meets it`)
  ok(`${ground}, shot ${where}: all ${falls.length} fall on their own legs`)
}

for (const [what, doing] of Object.entries({
  walking: { walking: 1, pace: 14 }, running: { walking: 1, running: 1, pace: 40 }, crouching: { crouching: true, walking: 1, pace: 8 }, 'filming with a phone': { filming: 1 },
} satisfies Record<string, Partial<Person>>)) {
  for (const [ground, where] of [['flat road', 'in the chest'], ['flat road', 'in the leg'], ['a hill', 'in the chest']] as const) {
    const { top } = GROUNDS[ground]!, lab = core(ground), at = `${ground}, shot ${where} as they are ${what}`
    const fallen = (own: boolean) => packs.map((asset) => shoot(lab, asset, sizesOf(asset)[1]!, top, SHOTS[where], own, doing))
    const today = fallen(false), falls = EVERYBODYS ? today : fallen(true), worst = most(falls, 'sunk'), before = most(today, 'sunk'), apart = most(falls, 'apart')
    const deeper = (all: readonly Fall[]) => all.reduce((a, b) => b.deep - Math.max(b.began, 0) > a.deep - Math.max(a.began, 0) ? b : a), deep = deeper(falls), was = deeper(today)
    console.log(`      ${at}: shoes in the ground by ${cm(middle(falls.map((f) => f.sunk)))} cm, ${cm(worst.sunk)} at most (${worst.who}); on everybody's legs ${cm(middle(today.map((f) => f.sunk)))}, ${cm(before.sunk)} at most; the joints of the legs off by ${cm(apart.apart)} at most; the body's own feet begin up to ${cm(most(falls, 'began').began)} cm in it, and go ${cm(deep.deep)} deep from ${cm(deep.began)} (${deep.who}); everybody's ${cm(was.deep)} from ${cm(was.began)} (${was.who})`)
    // (On a hill of whole cells a shoe is drawn through the edge of a step, whosoever legs it is on.)
    assert.ok(worst.sunk <= (ground === 'a hill' ? before.sunk : LIMITS.sunk['on the move']), `${at}: ${worst.who}, ${cm(worst.sunk)} cm in the ground`)
    assert.ok(EVERYBODYS || middle(falls.map((f) => f.sunk)) <= middle(today.map((f) => f.sunk)) + 0.01, `${at}: most of them are in the ground by more than they were`)
    assert.ok(apart.apart <= LIMITS.apart, `${at}: ${apart.who}, a joint of the legs is ${cm(apart.apart)} cm off`)
    assert.ok(deep.deep <= Math.max(deep.began, 0) + LIMITS.deeper, `${at}: ${deep.who}, a foot of the body goes ${cm(deep.deep)} cm into the ground from ${cm(deep.began)}`)
    assert.ok(most(falls, 'lifted').lifted < 0.02, `${at}: ${most(falls, 'lifted').who} is lifted ${cm(most(falls, 'lifted').lifted)} cm as their body is made`)
  }
  ok(`shot as they are ${what}: their shoes stay on the ground`)
}
{
  // Who begins in the ground is let out of it gently, and nobody is let in: come down on a floor one cell thick, or pressed
  // down on it, most of the cast went through it with a foot and hung there by it.
  const lab = createLab(module, BOARDS), top = () => PAD_Y
  for (const [what, doing, over, down, push] of [
    ['come down at 10 m/s', {}, 2, -100, [0, 0, 500]],
    ['crouching and pressed down', { crouching: true, walking: 1, pace: 8 }, 0, 0, [0, -2000, 500]],
  ] satisfies [string, Partial<Person>, number, number, Vec3][]) {
    let worst = { who: '', deep: -Infinity }
    for (const asset of packs) {
      const { inst, feet } = somebody(asset, sizesOf(asset)[1]!, top, doing), body = drawnBodyOf(inst)!, legs = body.legs!
      const words = drawnWords({ ...body, goes: [0, down, 0], hips: [body.hips[0], body.hips[1] + over, body.hips[2]] }, feet)!, id = begin(lab, words, feet)
      fallsOf(lab).ragdoll_hit(id, BONE.Chest, ...push, 0)
      let record!: RagdollPoseRecord
      for (let i = 0; i < 120; i++) record = told(lab, id, DT)
      const deep = feetIn(poseToLimbTransforms(record, { legs }), legs, top)
      if (deep > worst.deep) worst = { who: asset.name, deep }
      fallsOf(lab).ragdoll_remove(id)
    }
    console.log(`      on a floor one cell thick, ${what}: two seconds on a foot of the body is ${cm(worst.deep)} cm in it at most (${worst.who})`)
    assert.ok(worst.deep < 0.1, `on a floor one cell thick, ${what}: ${worst.who} has a foot ${cm(worst.deep)} cm in it, and stays there`)
  }
  ok(`nobody goes through a floor one cell thick`)
}
{
  // Shot in the chest, left lying for two and a half seconds, and up again with the recorded rise (character-rise.ts). Their
  // legs are as long as they lie as when it takes over, so a foot has less of a way to go.
  const { top } = GROUNDS['flat road']!, lab = core('flat road')
  const rise = (asset: CharacterAsset, own: boolean) => {
    const { inst, feet, draw, as } = somebody(asset, sizesOf(asset)[1]!, top), rig = limbRigFor(asset), shoes = shoeVertices(asset, rig) as number[][]
    const { legs, ...bare } = drawnBodyOf(inst)!, words = drawnWords(own ? { ...bare, legs } : bare, feet)!, id = begin(lab, words, feet)
    fallsOf(lab).ragdoll_hit(id, BONE.Chest, 0, 0, 500, 0)
    let pose!: RagdollRenderPose, quick = 0, deep = -Infinity, was: Vec3[] | null = null
    for (let i = 0; i < 150; i++) as(pose = poseToLimbTransforms(told(lab, id, DT), { legs: legsIn(words) }))
    fallsOf(lab).ragdoll_remove(id)
    const place = placeRise(pose, (x, _, z) => top(x, z)), { seconds } = RISES[place.on], lay = -Math.min(...solesOver(inst, shoes, top))
    for (let s = -DT; s < seconds; s += DT) {
      // (The ragdoll's last pose is told once more from where the rise stands, as the street does: `folk-rise.ts`.)
      if (s < 0) draw({ at: [...place.from], yaw: place.yaw, frame: [...place.frame], ragdollPose: { ...pose, feetPos: [...place.from], yaw: place.yaw } })
      else draw({ at: riseAt(place, s / seconds), yaw: place.yaw, frame: [...riseFrame(place.frame, s / seconds)], gettingUp: { t: s, duration: seconds, on: place.on, lie: place.frame } })
      const ankles = [rig.legL, rig.legR].map((leg) => jointOf(inst, leg![2]!))
      if (was) quick = Math.max(quick, ...ankles.map((a, k) => Math.hypot(...a.map((v, n) => v - was![k]![n]!)) / DT))
      // (Until the ragdoll is blended out they may be as deep as they lay.)
      if (s > 0.35) deep = Math.max(deep, -Math.min(...solesOver(inst, shoes, top)))
      was = ankles
    }
    return { who: asset.name, lay, quick, deep }
  }
  type Rise = ReturnType<typeof rise>
  const worst = (all: Rise[], of: 'lay' | 'quick' | 'deep') => all.reduce((a, b) => b[of] > a[of] ? b : a)
  const today = packs.map((a) => rise(a, false)), own = packs.map((a) => rise(a, true))
  for (const [whose, all] of [['everybody\'s legs', today], ['their own', own]] as const) console.log(`      getting up on ${whose}: they lay with a shoe ${cm(middle(all.map((r) => r.lay)))} cm in the ground, ${cm(worst(all, 'lay').lay)} at most; a foot goes at ${(middle(all.map((r) => r.quick)) / 10).toFixed(1)} m/s, ${(worst(all, 'quick').quick / 10).toFixed(1)} at most (${worst(all, 'quick').who}); once up off it a shoe is ${cm(worst(all, 'deep').deep)} cm in the ground at most`)
  const quick = worst(own, 'quick'), deep = worst(own, 'deep')
  assert.ok(quick.quick < 60, `${quick.who} gets up with a foot that goes at ${(quick.quick / 10).toFixed(1)} m/s`)
  assert.ok(deep.deep <= worst(today, 'deep').deep + 0.05, `${deep.who} gets up with a shoe ${cm(deep.deep)} cm in the ground`)
  assert.ok(middle(own.map((r) => r.lay)) < middle(today.map((r) => r.lay)), 'they lie less deep in the ground than they did')
  ok(`all ${packs.length} get up from where they lie on their own legs`)
}
{
  // What the core makes of it. Every pair of legs is taken, for a body made on the others falls another way; those that are
  // none leave the ones that everybody had, to the bit; and a shin that is shot off leaves its stump at the drawn knee.
  const { top } = GROUNDS['flat road']!, lab = core('flat road')
  const fallOf = (words: Float32Array, feet: Vec3, hit: readonly number[] = [BONE.Chest, 0, 0, 500, 0]) => {
    const id = begin(lab, words, feet), [bone, x, y, z, cut] = hit as [number, number, number, number, number]
    fallsOf(lab).ragdoll_hit(id, bone, x, y, z, cut)
    let at!: RagdollPoseRecord
    for (let i = 0; i < 30; i++) at = told(lab, id, DT)
    fallsOf(lab).ragdoll_remove(id)
    return at
  }
  const print = (at: RagdollPoseRecord) => JSON.stringify([at.pelvisPos, at.bones, at.missingLimbs])
  const told58 = (words: Float32Array) => words.slice(0, words.length - 8)
  let least = Infinity
  for (const asset of packs) for (const size of sizesOf(asset)) {
    const { inst, feet } = somebody(asset, size, top), words = drawnWords(drawnBodyOf(inst)!, feet)!
    const own = fallOf(words, feet), today = fallOf(told58(words), feet)
    const apart = Math.hypot(...own.pelvisPos.map((v, a) => v - today.pelvisPos[a]!))
    least = Math.min(least, apart)
    assert.ok(apart > 1e-3, `${asset.name} at ${size.heightScale.toFixed(2)}: the core falls back on the legs that everybody had`)
    assert.ok(legsIn(words) && !legsIn(told58(words)))
  }
  const asset = packs.find((a) => a.name.includes('chef'))!, { inst, feet, as } = somebody(asset, sizesOf(asset)[1]!, top), words = drawnWords(drawnBodyOf(inst)!, feet)!
  const bare = print(fallOf(told58(words), feet))
  // What is no leg leaves them everybody's in the core, and is not told by the page, which else would draw and shoot at others
  // than the core has: the two draw the line at the same place for each of the eight.
  const body = drawnBodyOf(inst)!, legWord = words.length - 8, wrong = (i: number, to: number) => { const w = words.slice(); w[legWord + i] = to; return w }
  for (const [i, [low, high]] of LEG_RANGES.entries()) for (const [to, taken] of [[low, true], [high, true], [low - 0.01, false], [high + 0.01, false], [NaN, false]] as const) {
    const w = wrong(i, to), at = `leg word ${i} at ${to}`
    assert.equal(print(fallOf(w, feet)) !== bare, taken, `${at}: the core ${taken ? 'takes' : 'refuses'} it`)
    assert.equal(legsIn(drawnWords({ ...body, legs: legsIn(w)! }, feet)) !== undefined, taken, `${at}: the page ${taken ? 'tells' : 'keeps'} it`)
  }
  const turned = (to: (turns: Float32Array<ArrayBuffer>) => void) => { const turns = body.turns.slice(); to(turns); return { ...body, turns } }
  for (const [what, none] of Object.entries({
    'hips nowhere': { ...body, hips: [NaN, 0, 0] as Vec3 }, 'a turn of nothing': turned((t) => t.fill(0, 8, 12)), 'a turn too long': turned((t) => { t[8]! *= 1.1; t[9]! *= 1.1; t[10]! *= 1.1; t[11]! *= 1.1 }),
    'a bone too few': { ...body, turns: body.turns.slice(4) },
  })) assert.equal(drawnWords(none, feet), undefined, `${what}: a pose that the core would not take is not told`)
  const empty = { ...asset, nodes: [...asset.nodes], vertexCount: 0, staticVertices: new Float32Array(0), skinWeights: new Uint8Array(0), skinJoints: new Uint8Array(0) } as unknown as CharacterAsset
  assert.ok(legsOf(empty, 1) === undefined && legsOf({ ...asset, nodes: empty.nodes }, 1), 'a copy with no mesh at all says nothing of the whole one')
  const fresh = { ...asset, nodes: [...asset.nodes] }, dropped = { ...fresh, staticVertices: new Float32Array(0) }
  assert.equal(legsOf(dropped, 1), undefined, 'there is nothing to measure on a mesh that was dropped')
  assert.ok(legsOf(fresh, 1) && legsOf(dropped, 1), 'and once the whole one was measured, its copies have its legs')
  const shot = fallOf(words, feet, [BONE.ShinL, 0, 0, 900, 900]), pose = poseToLimbTransforms(shot, { legs: legsIn(words) })
  for (let i = 0; i < 12; i++) as(pose)
  const cap = pose.stumpCaps.find((c) => c.severedBone === BONE.ShinL)
  assert.ok(cap, `a shin is shot off (${shot.missingLimbs})`)
  const knee = jointOf(inst, limbRigFor(asset).legL![1]!), off = Math.hypot(...cap.pos.map((v, a) => v - knee[a]!))
  assert.ok(off < 0.05, `the stump is ${cm(off)} cm from the drawn knee`)
  ok(`the core takes the legs of all ${packs.length} at every height, and no others; a stump lies where the knee is drawn`)
}
console.log(`own legs: ${passed} checks passed`)
