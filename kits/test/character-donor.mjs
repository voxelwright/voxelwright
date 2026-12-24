// #1812. Reads the shipped donor pack (engine/sf/characters/style-c.chr) with the engine's own clip sampling:
//   - the 32 earlier clips keep their names, durations and alias indices
//   - each grafted clip (generated or recorded) does what it was judged to do, and matches its record in clip-sources.json
//   - the graft step (engine/sf/character-graft.mjs) that adds clips changes nothing already in a pack, and refuses
//     a source whose skeleton, names or aliases do not fit
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseCharacterPack, resolveClipAliases, writeCharacterPack } from '../../engine/page/character-format.ts'
import { assertOnlyAppended, firstFrameSole, graftCharacterClips, graftClips, groundClip } from '../../engine/sf/character-graft.mjs'
import { sampleClipPose } from '../characters/character-anim.ts'
import { forwardKinematics } from '../characters/character-ik.ts'

const DIR = new URL('../../engine/sf/characters/', import.meta.url).pathname
let passed = 0
const ok = (msg) => { passed++; console.log(`  ok  ${msg}`) }
const bytes = (path) => new Uint8Array(readFileSync(path))
const shipped = bytes(join(DIR, 'style-c.chr'))
const pack = parseCharacterPack(shipped.slice().buffer)

// ── The clips that were there before ──

const EARLIER = [
  ['Jump', 0.933], ['Idle', 8.333], ['Walk', 1.033], ['Run', 0.7], ['Wave', 0.533], ['Driving', 5], ['Sprint', 0.5],
  ['Pistol Hold Two Hand', 8.3], ['Pistol Aim Two Hand', 1.333], ['Pistol Lower and Stow', 7.1], ['Rifle Hold', 10.633],
  ['Rifle Aim', 3.1], ['Hit Reaction Armed', 2.733], ['Pistol Draw', 2], ['Rifle Draw', 2.033], ['Pistol Holster', 2],
  ['Rifle Holster', 2.033], ['Pistol Swap', 2], ['Pistol Aim Right Hand', 0.033], ['Pistol Fire Right Hand', 1.167],
  ['Vault Low Cover', 3.533], ['Get Up Prone', 2.333], ['6-7 Fire Two Hand', 0.3], ['Deagle Fire Two Hand', 0.367],
  ['Rifle Fire', 0.3], ['AWP Fire', 0.6], ['Rifle To Pistol', 2.233], ['Pistol To Rifle', 2.233], ['car_open', 1.367],
  ['car_pull', 1.667], ['car_enter', 1.767], ['Standard Walk', 1.167],
]
const ALIASES = {
  crouchWalk: 38, crouch: 37, sprint: 6, run: 3, stroll: 31, walk: 2, idle: 1, jump: 0, fall: 49, jetHover: 51, jetCruise: 52, land: 39,
  cower: 40, startle: 41, drive: 5, film: 42, yell: 43, idleFidget1: 47, idleFidget2: 48, wave: 4, strike: 45, kick: 46,
  pistolFire67: 22, pistolFireDeagle: 23, pistolFire1h: 19, pistolAim1h: 18, pistolAim2h: 8, pistolHold2h: 7,
  pistolLower: 9, awpFire: 25, rifleFire: 24, rifleAim: 11, rifleHold: 10, rifleToPistol: 26, pistolToRifle: 27,
  pistolSwap: 17, pistolDraw: 13, rifleDraw: 14, pistolHolster: 15, rifleHolster: 16, hitArmed: 12, hitUnarmed: 44,
  hit: 12, vaultLow: 20, getUpProne: 21, getUpSupine: 50, carOpen: 28, carPull: 29, carEnter: 30, aim: 8,
  wallClimb: 53, mantleHigh: 54, ledgeClimb: 55, ledgeHop: 56, vaultStep: 57, ledgeHang: 58, wallUp: 59, vaultSpeed: 60, mantleRun: 61, vaultKong: 62, dropRoll: 63, landHeavy: 64, slide: 65, hoodSlide: 66, shimmyL: 67, shimmyR: 68, leap: 69,
  coverStand: 70, coverSideL: 71, coverLow: 72, coverLowL: 73,
}
assert.deepEqual(pack.clips.slice(0, EARLIER.length).map((c) => [c.name, +c.duration.toFixed(3)]), EARLIER)
assert.deepEqual(pack.clipAliases, ALIASES)
ok(`the ${EARLIER.length} earlier clips keep their names, durations and ${Object.keys(ALIASES).length} alias indices`)

// ── What each grafted clip does, in metres on the 1.76 m character (facing -Z, its right toward +X) ──

const FPS = 30
const JOINTS = ['Hips', 'Head', 'Spine2', 'LeftArm', 'RightArm', 'RightForeArm', 'LeftHand', 'RightHand', 'LeftUpLeg', 'RightUpLeg', 'LeftLeg', 'RightLeg', 'LeftFoot', 'RightFoot', 'LeftToeBase', 'RightToeBase']
const sub = (a, b) => a.map((v, i) => v - b[i])
const flatDistance = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])

/** Every joint's position at 30 fps, from the clip alone: no gait, blending or foot corrections over it. */
function track(asset, clip) {
  const n = asset.nodes.length
  const t = new Float32Array(n * 3), r = new Float32Array(n * 4), s = new Float32Array(n * 3), wm = new Float32Array(n * 16)
  const at = Object.fromEntries(JOINTS.map((j) => {
    const node = asset.nodes.findIndex((d) => d.name === `mixamorig${j}`)
    assert.ok(node >= 0, `the rig has ${j}`)
    return [j, node]
  }))
  const J = Object.fromEntries(JOINTS.map((j) => [j, []]))
  const frames = Math.round(clip.duration * FPS) + 1
  for (let f = 0; f < frames; f++) {
    sampleClipPose(asset, clip, Math.min(f / FPS, clip.duration), t, r, s)
    forwardKinematics(asset, t, r, s, wm)
    for (const j of JOINTS) J[j].push([0, 1, 2].map((k) => wm[at[j] * 16 + 12 + k] / 10))
  }
  return J
}

/** The longest run of true values as [start, end). */
function longestRun(mask) {
  let best = [0, 0], from = 0
  for (let i = 0; i <= mask.length; i++) {
    if (mask[i]) continue
    if (i - from > best[1] - best[0]) best = [from, i]
    from = i + 1
  }
  return best
}

/** Frame 0 stands on the ground at the rig's own hip height, so a clip in the wrong unit is caught. */
function standsAtScale(asset, J, name) {
  const hips = J.Hips[0][1], want = asset.bounds.standHipYCells / 10
  assert.ok(Math.abs(hips - want) < 0.04, `${name}: starts with its hips ${hips.toFixed(2)} m up, the rig stands at ${want.toFixed(2)} m`)
  for (const toe of ['LeftToeBase', 'RightToeBase']) assert.ok(Math.abs(J[toe][0][1]) < 0.05, `${name}: ${toe} starts ${J[toe][0][1].toFixed(2)} m off the floor`)
}

/** Times a value turns back after travelling at least `least` one way. */
function reversals(values, least) {
  let turns = 0, way = 0, extreme = values[0]
  for (const v of values.slice(1)) {
    if (way === 0) { if (Math.abs(v - extreme) >= least) { way = Math.sign(v - extreme); extreme = v } }
    else if ((v - extreme) * way > 0) extreme = v
    else if ((extreme - v) * way >= least) { turns++; way = -way; extreme = v }
  }
  return turns
}

function bigWave(asset, clip) {
  const J = track(asset, clip), n = J.Hips.length
  standsAtScale(asset, J, 'Big Wave')
  // Up means above the head joint (the base of the skull); the wave's swing dips it under the 25 cm peak at each end.
  const [from, to] = longestRun(J.RightHand.map((h, i) => h[1] > J.Head[i][1]))
  assert.ok((to - from) / FPS >= 1, `Big Wave: the right hand is up above the head joint for ${((to - from) / FPS).toFixed(2)} s, not 1 s`)
  const over = Math.max(...J.RightHand.slice(from, to).map((h, i) => h[1] - J.Head[from + i][1]))
  assert.ok(over >= 0.25, `Big Wave: the right hand reaches ${(over * 100).toFixed(0)} cm over the head joint, not 25 cm`)
  const side = J.RightHand.slice(from, to).map((h, i) => h[0] - J.RightForeArm[from + i][0])
  const smooth = side.slice(1, -1).map((v, i) => (side[i] + v + side[i + 2]) / 3)
  const turns = reversals(smooth, 0.12)
  assert.ok(turns >= 4, `Big Wave: the hand turns back ${turns} times by 12 cm or more while up, not 4`)
  for (const foot of ['LeftFoot', 'RightFoot']) {
    const wander = Math.max(...J[foot].map((p) => flatDistance(p, J[foot][0])))
    assert.ok(wander < 0.08, `Big Wave: ${foot} wanders ${(wander * 100).toFixed(1)} cm`)
  }
  assert.ok(J.RightHand[n - 1][1] < J.Hips[n - 1][1], 'Big Wave: the right hand ends below the hips')
  return `right hand over the head joint for ${((to - from) / FPS).toFixed(1)} s, up to ${(over * 100).toFixed(0)} cm over it, ${turns} reversals`
}

function hopForJoy(asset, clip) {
  const J = track(asset, clip), n = J.Hips.length
  standsAtScale(asset, J, 'Hop For Joy')
  const standing = (joint) => J[joint].slice(0, 5).map((p) => p[1]).sort((a, b) => a - b)[2]
  const floor = Object.fromEntries(['LeftFoot', 'RightFoot', 'LeftToeBase', 'RightToeBase'].map((j) => [j, standing(j)]))
  const [takeoff, landing] = longestRun(J.Hips.map((_, i) => Object.entries(floor).every(([j, y]) => J[j][i][1] > y + 0.04)))
  assert.ok(landing - takeoff >= 5, `Hop For Joy: both feet are off the floor for ${landing - takeoff} frames, not 5`)
  const rise = Math.max(...J.Hips.map((p) => p[1])) - J.Hips[0][1]
  assert.ok(rise >= 0.2, `Hop For Joy: the hips rise ${(rise * 100).toFixed(0)} cm, not 20 cm`)
  for (const side of ['Left', 'Right']) {
    const up = J[`${side}Hand`].slice(takeoff, landing).some((h, i) => h[1] > J[`${side}Arm`][takeoff + i][1])
    assert.ok(up, `Hop For Joy: the ${side.toLowerCase()} hand stays below the shoulder in the air`)
  }
  const bend = (side, i) => {
    const thigh = sub(J[`${side}Leg`][i], J[`${side}UpLeg`][i]), shin = sub(J[`${side}Foot`][i], J[`${side}Leg`][i])
    const cos = thigh.reduce((sum, v, k) => sum + v * shin[k], 0) / (Math.hypot(...thigh) * Math.hypot(...shin))
    return Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI
  }
  const knees = Math.max(...J.Hips.slice(landing).map((_, i) => Math.min(bend('Left', landing + i), bend('Right', landing + i))))
  assert.ok(knees >= 60, `Hop For Joy: the knees bend ${knees.toFixed(0)} degrees after landing, not 60`)
  const drift = flatDistance(J.Hips[n - 1], J.Hips[0])
  assert.ok(drift <= 0.06, `Hop For Joy: the hips end ${(drift * 100).toFixed(1)} cm from where they started`)
  const speed = Math.max(...J.Hips.slice(n - 5).flatMap((p, i) => sub(p, J.Hips[n - 6 + i]).map((d) => Math.abs(d) * FPS)))
  assert.ok(speed < 0.06, `Hop For Joy: the hips still move at ${speed.toFixed(2)} m/s at the end`)
  return `${landing - takeoff} frames in the air, hips up ${(rise * 100).toFixed(0)} cm, knees ${knees.toFixed(0)} degrees on landing, ends ${(drift * 100).toFixed(1)} cm away`
}

/** How far a foot strays from where it started, checked for both. */
function feetStay(J, name) {
  for (const foot of ['LeftFoot', 'RightFoot']) {
    const wander = Math.max(...J[foot].map((p) => flatDistance(p, J[foot][0])))
    assert.ok(wander < 0.08, `${name}: ${foot} wanders ${(wander * 100).toFixed(1)} cm`)
  }
}

function shrug(asset, clip) {
  const J = track(asset, clip), n = J.Hips.length
  standsAtScale(asset, J, 'Shrug')
  // Chest height is the upper spine joint (Spine2); "out to the sides" is sideways (X) from the hips.
  const [from, to] = longestRun(J.Hips.map((hip, i) => ['LeftHand', 'RightHand'].every((hand) =>
    Math.abs(J[hand][i][0] - hip[0]) >= 0.28 && J[hand][i][1] > hip[1] && J[hand][i][1] < J.Spine2[i][1])))
  assert.ok((to - from) / FPS >= 0.3, `Shrug: both hands are out to the sides between hip and chest height for ${((to - from) / FPS).toFixed(2)} s, not 0.3 s`)
  const rise = Math.min(...['LeftArm', 'RightArm'].map((arm) => Math.max(...J[arm].map((p) => p[1])) - J[arm][0][1]))
  assert.ok(rise >= 0.015, `Shrug: a shoulder rises only ${(rise * 100).toFixed(1)} cm, not 1.5 cm`)
  feetStay(J, 'Shrug')
  for (const hand of ['LeftHand', 'RightHand']) assert.ok(J[hand][n - 1][1] < J.Hips[n - 1][1] + 0.12, `Shrug: the ${hand} ends more than 12 cm above the hips`)
  const drift = flatDistance(J.Hips[n - 1], J.Hips[0])
  assert.ok(drift <= 0.08, `Shrug: the hips end ${(drift * 100).toFixed(1)} cm from where they started`)
  return `both hands out to the sides for ${((to - from) / FPS).toFixed(1)} s, shoulders up ${(rise * 100).toFixed(1)} cm, ends ${(drift * 100).toFixed(1)} cm away`
}

function facepalm(asset, clip) {
  const J = track(asset, clip), n = J.Hips.length
  standsAtScale(asset, J, 'Facepalm')
  // In front of the head: ahead of the head joint (-Z), within 16 cm to either side, 8 cm below to 22 cm above it.
  const [from, to] = longestRun(J.RightHand.map((h, i) => {
    const head = J.Head[i]
    return h[2] < head[2] && Math.abs(h[0] - head[0]) <= 0.16 && h[1] >= head[1] - 0.08 && h[1] <= head[1] + 0.22
  }))
  assert.ok((to - from) / FPS >= 0.4, `Facepalm: the right hand is in front of the head for ${((to - from) / FPS).toFixed(2)} s, not 0.4 s`)
  assert.ok(J.LeftHand.every((h, i) => h[1] < J.Spine2[i][1]), 'Facepalm: the left hand rises to chest height')
  feetStay(J, 'Facepalm')
  assert.ok(J.RightHand[n - 1][1] < J.Hips[n - 1][1] + 0.12, 'Facepalm: the right hand ends more than 12 cm above the hips')
  return `right hand in front of the head for ${((to - from) / FPS).toFixed(1)} s, left hand stays below the chest`
}

function pointAndLaugh(asset, clip) {
  const J = track(asset, clip), n = J.Hips.length
  standsAtScale(asset, J, 'Point And Laugh')
  // "Forward" is -Z from the upper spine joint (Spine2), the chest.
  const forward = (hand, i) => J.Spine2[i][2] - J[hand][i][2]
  const overShoulder = (side, i) => J[`${side}Hand`][i][1] - J[`${side}Arm`][i][1]
  const besideHips = (i) => ['LeftHand', 'RightHand'].every((hand) => Math.abs(J[hand][i][1] - J.Hips[i][1]) < 0.12 && forward(hand, i) < 0.15)
  assert.ok(besideHips(0), 'Point And Laugh: the hands do not start beside the hips')
  // The phases follow one another: each is looked for after the last one ends.
  let after = 0
  const phase = (what, seconds, holds) => {
    const [from, to] = longestRun(J.Hips.map((_, i) => i >= after.from && i < after.to && holds(i)))
    assert.ok((to - from) / FPS >= seconds, `Point And Laugh: ${what} for only ${((to - from) / FPS).toFixed(2)} s, not ${seconds} s`)
    after = { from: to, to: n }
    return ((to - from) / FPS).toFixed(1)
  }
  const points = (i) => forward('RightHand', i) >= 0.4 && overShoulder('Right', i) > -0.25 && overShoulder('Right', i) < 0.15 && overShoulder('Left', i) < -0.3
  const head = J.Head[0][1]
  const thigh = (side, i) => J[`${side}UpLeg`][i].map((v, k) => (v + J[`${side}Leg`][i][k]) / 2)
  const onThigh = (side, i) => Math.hypot(...sub(J[`${side}Hand`][i], thigh(side, i))) < 0.3
  after = { from: 0, to: Math.round(n / 3) }
  const first = phase('the right hand points ahead at the start', 0.3, points)
  const bent = phase('the body folds forward with the hands on the thighs', 0.3,
    (i) => head - J.Head[i][1] >= 0.12 && J.Spine2[i][2] - J.Head[i][2] >= 0.1 && onThigh('Left', i) && onThigh('Right', i))
  const deepest = Math.max(...J.Head.map((p) => head - p[1]))
  assert.ok(deepest >= 0.3, `Point And Laugh: the head drops only ${(deepest * 100).toFixed(0)} cm, not 30 cm`)
  const again = phase('the right hand points again', 0.2, points)
  const back = phase('the head is tipped back with both hands up by the shoulders', 0.25,
    (i) => J.Head[i][2] - J.Spine2[i][2] >= 0.02 && overShoulder('Left', i) > -0.15 && overShoulder('Right', i) > -0.15)
  assert.ok(besideHips(n - 1), 'Point And Laugh: the hands do not end beside the hips')
  feetStay(J, 'Point And Laugh')
  return `right hand points for ${first} s, folds ${(deepest * 100).toFixed(0)} cm at the head (${bent} s), points again ${again} s, head back with both hands up ${back} s`
}

/** A clip's keyframes, whatever order its channels and the rig's nodes are stored in. */
function keyframesSha256(asset, clip) {
  const hash = createHash('sha256')
  const channels = clip.channels.map((ch) => ({ id: `${asset.nodes[ch.node].name} ${ch.path} ${ch.interpolation}`, ch }))
  for (const { id, ch } of channels.sort((a, b) => (a.id < b.id ? -1 : 1))) {
    hash.update(id).update(new Uint8Array(ch.times.buffer, ch.times.byteOffset, ch.times.byteLength))
    hash.update(new Uint8Array(ch.values.buffer, ch.values.byteOffset, ch.values.byteLength))
  }
  return hash.digest('hex')
}

/** A grafted clip starts where the idle stands (its soles 0.3 cm up): further off, the player steps up or down as it starts. */
const SOLE_LIMIT_CELLS = 0.05
function standsOnFloor(asset, clip) {
  const sole = firstFrameSole(asset, clip)
  assert.ok(Math.abs(sole) <= SOLE_LIMIT_CELLS, `${clip.name}: starts with its soles ${(sole * 10).toFixed(1)} cm off the floor, not within ${SOLE_LIMIT_CELLS * 10} cm`)
}

function kneeDeg(J, side, i) {
  const thigh = sub(J[`${side}Leg`][i], J[`${side}UpLeg`][i]), shin = sub(J[`${side}Foot`][i], J[`${side}Leg`][i])
  const cos = thigh.reduce((sum, v, k) => sum + v * shin[k], 0) / (Math.hypot(...thigh) * Math.hypot(...shin))
  return Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI
}

function crouchIdle(asset, clip) {
  const J = track(asset, clip), standH = asset.bounds.standHipYCells / 10
  const maxHip = Math.max(...J.Hips.map((p) => p[1]))
  assert.ok(maxHip <= standH - 0.15, `Crouch Idle: hips stay at ${maxHip.toFixed(2)} m (not crouched below ${(standH - 0.15).toFixed(2)} m)`)
  const minKnee = Math.min(...J.Hips.map((_, i) => Math.min(kneeDeg(J, 'Left', i), kneeDeg(J, 'Right', i))))
  assert.ok(minKnee >= 55, `Crouch Idle: knees straighten to ${minKnee.toFixed(0)} deg, not >= 55`)
  feetStay(J, 'Crouch Idle')
  return `hips stay under ${(maxHip * 100).toFixed(0)} cm, both knees >= ${minKnee.toFixed(0)} deg`
}

function crouchWalk(asset, clip) {
  const J = track(asset, clip), standH = asset.bounds.standHipYCells / 10
  const maxHip = Math.max(...J.Hips.map((p) => p[1]))
  assert.ok(maxHip <= standH - 0.1, `Crouch Walk: hips rise to ${maxHip.toFixed(2)} m, not crouched`)
  const strideSep = Math.max(...J.Hips.map((_, i) => Math.abs(J.LeftFoot[i][2] - J.RightFoot[i][2])))
  assert.ok(strideSep >= 0.35, `Crouch Walk: front-back foot separation only ${(strideSep * 100).toFixed(0)} cm, not 35 cm`)
  const drift = flatDistance(J.Hips.at(-1), J.Hips[0])
  assert.ok(drift <= 0.08, `Crouch Walk: in-place cycle drifts ${(drift * 100).toFixed(1)} cm`)
  return `hips <= ${(maxHip * 100).toFixed(0)} cm, stride separation ${(strideSep * 100).toFixed(0)} cm, in-place drift ${(drift * 100).toFixed(1)} cm`
}

function softLanding(asset, clip) {
  const J = track(asset, clip), n = J.Hips.length
  const minHip = Math.min(...J.Hips.slice(0, Math.round(n * 0.5)).map((p) => p[1]))
  const endHip = J.Hips[n - 1][1]
  const peakKnee = Math.max(...J.Hips.slice(0, Math.round(n * 0.5)).map((_, i) => Math.min(kneeDeg(J, 'Left', i), kneeDeg(J, 'Right', i))))
  assert.ok(peakKnee >= 55, `Soft Landing: knees bend only ${peakKnee.toFixed(0)} deg, not 55`)
  assert.ok(endHip - minHip >= 0.12, `Soft Landing: rises only ${((endHip - minHip) * 100).toFixed(0)} cm from impact`)
  assert.ok(Math.abs(endHip - asset.bounds.standHipYCells / 10) < 0.08, `Soft Landing: ends at hip ${endHip.toFixed(2)} m`)
  return `impact knee bend ${peakKnee.toFixed(0)} deg, recovers ${((endHip - minHip) * 100).toFixed(0)} cm to upright stand`
}

function cowerClip(asset, clip) {
  const J = track(asset, clip), standH = asset.bounds.standHipYCells / 10
  const maxHip = Math.max(...J.Hips.map((p) => p[1]))
  assert.ok(maxHip <= standH - 0.05, `Cower: hips stay upright at ${maxHip.toFixed(2)} m`)
  const nearHead = J.Hips.filter((_, i) => Math.hypot(...sub(J.LeftHand[i], J.Head[i])) < 0.42 && Math.hypot(...sub(J.RightHand[i], J.Head[i])) < 0.42).length
  assert.ok(nearHead / J.Hips.length >= 0.8, `Cower: both hands shield head in only ${nearHead}/${J.Hips.length} frames`)
  feetStay(J, 'Cower')
  return `crouched hips <= ${(maxHip * 100).toFixed(0)} cm, both hands shield head in ${nearHead}/${J.Hips.length} frames`
}

function startleClip(asset, clip) {
  const J = track(asset, clip)
  const handsShield = longestRun(J.Hips.map((_, i) => J.LeftHand[i][1] > J.Spine2[i][1] && J.RightHand[i][1] > J.Spine2[i][1]))
  const dur = (handsShield[1] - handsShield[0]) / FPS
  assert.ok(dur >= 0.4, `Startle: both hands rise above chest for only ${dur.toFixed(2)} s, not 0.4 s`)
  feetStay(J, 'Startle')
  return `defensive arms above chest for ${dur.toFixed(2)} s with planted feet`
}

function filmPhone(asset, clip) {
  const J = track(asset, clip)
  standsAtScale(asset, J, 'Film Phone')
  const heldUp = J.Hips.filter((_, i) => {
    const midY = 0.5 * (J.LeftHand[i][1] + J.RightHand[i][1])
    const midFwd = J.Head[i][2] - 0.5 * (J.LeftHand[i][2] + J.RightHand[i][2])
    return midY > J.Spine2[i][1] && midFwd > 0.12 && Math.hypot(...sub(J.LeftHand[i], J.RightHand[i])) < 0.35
  }).length
  assert.ok(heldUp / J.Hips.length >= 0.85, `Film Phone: hands held together in front of face in only ${heldUp}/${J.Hips.length} frames`)
  feetStay(J, 'Film Phone')
  return `hands steady in front of face in ${heldUp}/${J.Hips.length} frames`
}

function yellConfront(asset, clip) {
  const J = track(asset, clip)
  standsAtScale(asset, J, 'Yell Confront')
  const peakFwd = Math.max(...J.RightHand.map((h, i) => J.Spine2[i][2] - h[2]))
  const peakUp = Math.max(...J.RightHand.map((h, i) => h[1] - J.Spine2[i][1]))
  assert.ok(peakFwd >= 0.35, `Yell Confront: right hand reaches only ${(peakFwd * 100).toFixed(0)} cm forward`)
  assert.ok(peakUp >= 0.05, `Yell Confront: right hand stays below chest`)
  feetStay(J, 'Yell Confront')
  return `right hand gestures ${(peakFwd * 100).toFixed(0)} cm forward and ${(peakUp * 100).toFixed(0)} cm above chest`
}

function unarmedHit(asset, clip) {
  const J = track(asset, clip)
  standsAtScale(asset, J, 'Unarmed Hit')
  // Recoil backward is +Z (character faces -Z).
  const recoil = Math.max(...J.Hips.map((p) => p[2] - J.Hips[0][2]))
  assert.ok(recoil >= 0.15, `Unarmed Hit: hips recoil only ${(recoil * 100).toFixed(0)} cm back, not 15 cm`)
  const minHip = Math.min(...J.Hips.map((p) => p[1]))
  assert.ok(minHip >= 0.65, `Unarmed Hit: collapses to ${minHip.toFixed(2)} m`)
  return `recoils ${(recoil * 100).toFixed(0)} cm back and recovers upright (min hip ${(minHip * 100).toFixed(0)} cm)`
}

function meleePunch(asset, clip) {
  const J = track(asset, clip)
  const peakFwd = Math.max(...J.RightHand.map((h, i) => J.Spine2[i][2] - h[2]))
  assert.ok(peakFwd >= 0.45, `Melee Punch: right hand extends only ${(peakFwd * 100).toFixed(0)} cm forward, not 45 cm`)
  const endFwd = J.Spine2.at(-1)[2] - J.RightHand.at(-1)[2]
  assert.ok(peakFwd - endFwd >= 0.25, `Melee Punch: does not retract to guard (retract ${((peakFwd - endFwd) * 100).toFixed(0)} cm)`)
  return `right hand extends ${(peakFwd * 100).toFixed(0)} cm forward and retracts ${((peakFwd - endFwd) * 100).toFixed(0)} cm to guard`
}

function frontKick(asset, clip) {
  const J = track(asset, clip)
  const peakY = Math.max(...J.RightFoot.map((f) => f[1]))
  const peakFwd = Math.max(...J.RightFoot.map((f, i) => J.Hips[i][2] - f[2]))
  assert.ok(peakY >= 0.75, `Front Kick: right foot reaches only ${(peakY * 100).toFixed(0)} cm high, not 75 cm`)
  assert.ok(peakFwd >= 0.5, `Front Kick: right foot extends only ${(peakFwd * 100).toFixed(0)} cm forward, not 50 cm`)
  assert.ok(J.RightFoot.at(-1)[1] < 0.2, `Front Kick: right foot does not return to floor (ends ${(J.RightFoot.at(-1)[1] * 100).toFixed(0)} cm up)`)
  return `right foot kicks ${(peakY * 100).toFixed(0)} cm high and ${(peakFwd * 100).toFixed(0)} cm forward, plants back cleanly`
}

function idleLookAround(asset, clip) {
  const J = track(asset, clip)
  standsAtScale(asset, J, 'Idle Look Around')
  // Shoulder yaw span (LeftArm - RightArm Z difference) proves clear torso/head turn left & right while feet stay planted.
  const twist = J.Hips.map((_, i) => J.LeftArm[i][2] - J.RightArm[i][2])
  const span = Math.max(...twist) - Math.min(...twist)
  assert.ok(span >= 0.14, `Idle Look Around: upper body turns only ${(span * 100).toFixed(0)} cm across shoulders`)
  feetStay(J, 'Idle Look Around')
  return `looks around with ${(span * 100).toFixed(0)} cm shoulder turn span and planted feet`
}

function idleStretch(asset, clip) {
  const J = track(asset, clip)
  standsAtScale(asset, J, 'Idle Stretch')
  const shSpan = (Math.max(...J.LeftArm.map((p) => p[1])) - Math.min(...J.LeftArm.map((p) => p[1]))) +
    (Math.max(...J.RightArm.map((p) => p[1])) - Math.min(...J.RightArm.map((p) => p[1])))
  const headTilt = Math.max(...J.Head.map((p, i) => Math.abs(p[0] - J.Spine2[i][0])))
  assert.ok(shSpan >= 0.04 || headTilt >= 0.05, `Idle Stretch: too static (shSpan=${(shSpan * 100).toFixed(1)} cm, headTilt=${(headTilt * 100).toFixed(1)} cm)`)
  feetStay(J, 'Idle Stretch')
  return `shoulder roll ${(shSpan * 100).toFixed(1)} cm, head stretch ${(headTilt * 100).toFixed(1)} cm, planted feet`
}

function fallLoop(asset, clip) {
  const J = track(asset, clip)
  const handSpan = Math.max(...J.RightHand.map((p) => p[1])) - Math.min(...J.RightHand.map((p) => p[1]))
  const footLift = Math.max(...J.RightFoot.map((p) => p[1]), ...J.LeftFoot.map((p) => p[1]))
  assert.ok(handSpan >= 0.25, `Fall Loop: arms barely move (${(handSpan * 100).toFixed(0)} cm)`)
  assert.ok(footLift >= 0.25, `Fall Loop: feet never lift into midair (${(footLift * 100).toFixed(0)} cm)`)
  return `freefall flail with ${(handSpan * 100).toFixed(0)} cm arm travel and ${(footLift * 100).toFixed(0)} cm leg lift`
}

/** How far any joint is from where it began, m, once the last frame comes round to the first. */
const seam = (J) => Math.max(...JOINTS.map((j) => Math.hypot(...sub(J[j].at(-1), J[j][0]))))
/** How far below its ankle a foot's ball hangs, at the least, m. */
const toesDown = (J) => Math.min(...['Left', 'Right'].flatMap((side) => J[`${side}Foot`].map((p, i) => p[1] - J[`${side}ToeBase`][i][1])))
/** The knee's bend at the most, degrees: 0 is a straight leg. */
const kneesBent = (J) => Math.max(...['Left', 'Right'].flatMap((side) => J.Hips.map((_, i) => {
  const a = sub(J[`${side}UpLeg`][i], J[`${side}Leg`][i]), b = sub(J[`${side}Foot`][i], J[`${side}Leg`][i])
  return 180 - Math.acos((a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b))) * 180 / Math.PI
})))
const feetApart = (J) => Math.max(...J.LeftFoot.map((p, i) => flatDistance(p, J.RightFoot[i])))

/** Hanging upright from the jetpack: the legs together with the knees a little loose, toes down, both hands out from the sides and below the chest. */
function jetHover(asset, clip) {
  const J = track(asset, clip), n = J.Hips.length
  assert.ok(kneesBent(J) <= 45, `Jet Hover: a knee bends ${kneesBent(J).toFixed(0)} degrees`)
  assert.ok(feetApart(J) <= 0.3, `Jet Hover: the feet are ${(feetApart(J) * 100).toFixed(0)} cm apart`)
  assert.ok(toesDown(J) >= 0.08, `Jet Hover: the toes hang only ${(toesDown(J) * 100).toFixed(0)} cm below the ankles`)
  let near = Infinity
  for (let i = 0; i < n; i++) for (const side of ['Left', 'Right']) {
    const hand = J[`${side}Hand`][i], out = (hand[0] - J.Hips[i][0]) * (side === 'Left' ? -1 : 1)
    near = Math.min(near, out)
    assert.ok(hand[1] < J.Spine2[i][1], `Jet Hover: the ${side} hand is above the chest at ${(i / FPS).toFixed(2)} s`)
  }
  assert.ok(near >= 0.25, `Jet Hover: a hand is ${(near * 100).toFixed(0)} cm out from the hips, not 25 cm`)
  assert.ok(seam(J) <= 0.03, `Jet Hover: it jumps ${(seam(J) * 100).toFixed(1)} cm as it comes round`)
  return `knees ${kneesBent(J).toFixed(0)} degrees, toes ${(toesDown(J) * 100).toFixed(0)} cm down, hands ${(near * 100).toFixed(0)} cm out; comes round within ${(seam(J) * 100).toFixed(1)} cm`
}

/** Drawn out straight, as one flies head first: the legs straight and the arms down along the body. */
function jetCruise(asset, clip) {
  const J = track(asset, clip), n = J.Hips.length
  assert.ok(kneesBent(J) <= 15, `Jet Cruise: a knee bends ${kneesBent(J).toFixed(0)} degrees`)
  assert.ok(feetApart(J) <= 0.3, `Jet Cruise: the feet are ${(feetApart(J) * 100).toFixed(0)} cm apart`)
  assert.ok(toesDown(J) >= 0.08, `Jet Cruise: the toes hang only ${(toesDown(J) * 100).toFixed(0)} cm below the ankles`)
  let wide = 0
  for (let i = 0; i < n; i++) for (const side of ['Left', 'Right']) {
    const hand = J[`${side}Hand`][i]
    wide = Math.max(wide, Math.abs(hand[0] - J.Hips[i][0]))
    assert.ok(Math.abs(hand[1] - J.Hips[i][1]) < 0.2 && Math.abs(hand[2] - J.Hips[i][2]) < 0.15, `Jet Cruise: the ${side} hand is not beside the hips at ${(i / FPS).toFixed(2)} s`)
  }
  assert.ok(wide <= 0.35, `Jet Cruise: a hand is ${(wide * 100).toFixed(0)} cm out from the hips`)
  assert.ok(seam(J) <= 0.03, `Jet Cruise: it jumps ${(seam(J) * 100).toFixed(1)} cm as it comes round`)
  return `straight, toes ${(toesDown(J) * 100).toFixed(0)} cm down, hands within ${(wide * 100).toFixed(0)} cm of the hips; comes round within ${(seam(J) * 100).toFixed(1)} cm`
}

function getUpSupine(asset, clip) {
  const J = track(asset, clip), n = J.Hips.length, standH = asset.bounds.standHipYCells / 10
  const lies = Math.max(J.Hips[0][1], J.Head[0][1], J.Spine2[0][1])
  assert.ok(lies <= 0.35, `Get Up Supine: begins with a part of the trunk ${(lies * 100).toFixed(0)} cm up, not lying`)
  // (It ends with the knees still giving a little: the standing take brings them straight.)
  assert.ok(J.Hips[n - 1][1] > standH * 0.8, `Get Up Supine: ends at hip ${J.Hips[n - 1][1].toFixed(2)} m, of ${standH.toFixed(2)} standing`)
  // Nobody is lifted by the hips: while they leave the floor a hand is on it, or both feet are under them.
  const off = J.Hips.findIndex((p) => p[1] > J.Hips[0][1] + 0.15)
  const hand = Math.min(J.LeftHand[off][1], J.RightHand[off][1])
  assert.ok(hand <= 0.2, `Get Up Supine: the hips leave the floor with the nearest hand ${(hand * 100).toFixed(0)} cm over it`)
  return `from lying to standing in ${clip.duration.toFixed(2)} s, a hand within ${(hand * 100).toFixed(0)} cm of the floor as the hips leave it`
}

/** The ways over, onto and off things (#2498) carry their own travel: how far the hips get, on and up, m. Their contacts and speeds are held by `traversal-clips.mjs`. */
const travels = (on, up) => (asset, clip) => {
  const { Hips } = track(asset, clip), way = [Hips[0][2] - Hips.at(-1)[2], Hips.at(-1)[1] - Hips[0][1]]
  for (const [k, [lo, hi]] of [on, up].entries()) assert.ok(way[k] >= lo && way[k] <= hi, `${clip.name}: the hips get ${way[k].toFixed(2)} m ${k ? 'up' : 'on'}, not ${lo} to ${hi}`)
  return `the hips get ${way[0].toFixed(2)} m on and ${way[1].toFixed(2)} m up`
}

/** In cover (#2568): the hips stay `high` over the floor all through, the body faces away from the wall and the hips get `along` to the left, all in m. */
const inCover = (high, along) => (asset, clip) => {
  const J = track(asset, clip), n = J.Hips.length, left = J.Hips[0][0] - J.Hips[n - 1][0]
  const hips = J.Hips.map((p) => p[1]), low = Math.min(...hips), top = Math.max(...hips)
  assert.ok(low >= high[0] && top <= high[1], `${clip.name}: the hips are ${low.toFixed(2)} to ${top.toFixed(2)} m up, not ${high}`)
  assert.ok(left >= along[0] && left <= along[1], `${clip.name}: the hips get ${left.toFixed(2)} m to the left, not ${along}`)
  // The right shoulder is toward +X of the left one as long as the back is to the wall behind.
  const turned = Math.max(...J.LeftArm.map((p, i) => { const s = sub(J.RightArm[i], p); return Math.abs(Math.atan2(s[2], s[0])) })) * 180 / Math.PI
  assert.ok(turned <= 40, `${clip.name}: the shoulders turn ${turned.toFixed(0)} degrees off the wall`)
  return `hips ${low.toFixed(2)} to ${top.toFixed(2)} m up, ${left.toFixed(2)} m to the left, shoulders within ${turned.toFixed(0)} degrees of the wall`
}

const GRAFTED = [
  { name: 'Hop For Joy', index: 32, seconds: [2.9, 3.1], does: hopForJoy },
  { name: 'Big Wave', index: 33, seconds: [3.4, 3.6], does: bigWave },
  { name: 'Shrug', index: 34, seconds: [2.4, 2.6], does: shrug },
  { name: 'Facepalm', index: 35, seconds: [2.9, 3.1], does: facepalm },
  { name: 'Point And Laugh', index: 36, seconds: [3.25, 3.4], does: pointAndLaugh },
  { name: 'Crouch Idle', index: 37, seconds: [1.4, 1.6], does: crouchIdle },
  { name: 'Crouch Walk', index: 38, seconds: [1.35, 1.6], does: crouchWalk },
  { name: 'Soft Landing', index: 39, seconds: [0.85, 1.1], does: softLanding },
  { name: 'Cower', index: 40, seconds: [1.4, 1.6], does: cowerClip },
  { name: 'Startle', index: 41, seconds: [2.05, 2.3], does: startleClip },
  { name: 'Film Phone', index: 42, seconds: [1.4, 1.6], does: filmPhone },
  { name: 'Yell Confront', index: 43, seconds: [2.5, 2.75], does: yellConfront },
  { name: 'Unarmed Hit', index: 44, seconds: [1.85, 2.1], does: unarmedHit },
  { name: 'Melee Punch', index: 45, seconds: [1.25, 1.5], does: meleePunch },
  { name: 'Front Kick', index: 46, seconds: [1.3, 1.55], does: frontKick },
  { name: 'Idle Look Around', index: 47, seconds: [3.35, 3.6], does: idleLookAround },
  { name: 'Idle Stretch', index: 48, seconds: [3.35, 3.6], does: idleStretch },
  { name: 'Fall Loop', index: 49, seconds: [1.3, 1.5], does: fallLoop, airborne: true },
  { name: 'Get Up Supine', index: 50, seconds: [1.6, 1.8], does: getUpSupine, lying: true },
  { name: 'Jet Hover', index: 51, seconds: [1.6, 1.75], does: jetHover, airborne: true },
  { name: 'Jet Cruise', index: 52, seconds: [1.9, 2.1], does: jetCruise, airborne: true },
  { name: 'Wall Climb', index: 53, seconds: [3.5, 3.7], does: travels([4.4, 5], [2.3, 2.6]), airborne: true },
  { name: 'Mantle High', index: 54, seconds: [2.9, 3.1], does: travels([3.6, 4.6], [1.5, 1.8]), airborne: true },
  { name: 'Ledge Climb Up', index: 55, seconds: [2.5, 2.7], does: travels([0.3, 1.2], [1.7, 2]), airborne: true },
  { name: 'Ledge Hop Up', index: 56, seconds: [0.9, 1], does: travels([-0.05, 0.05], [0.88, 0.92]), airborne: true },
  { name: 'Vault Step', index: 57, seconds: [1.9, 2.1], does: travels([4.8, 6], [-0.1, 0.1]), airborne: true },
  { name: 'Ledge Hang', index: 58, seconds: [2.1, 2.3], does: travels([-0.01, 0.01], [-0.01, 0.01]), airborne: true },
  { name: 'Wall Up', index: 59, seconds: [1.4, 1.6], does: travels([-0.05, 0.05], [0.8, 0.95]), airborne: true },
  { name: 'Vault Speed', index: 60, seconds: [1.1, 1.4], does: travels([6, 7], [-0.1, 0.15]), airborne: true },
  { name: 'Mantle Run', index: 61, seconds: [1.3, 1.5], does: travels([5.5, 7], [0.9, 1.2]), airborne: true },
  { name: 'Vault Kong', index: 62, seconds: [1.2, 1.5], does: travels([7, 8.5], [-0.1, 0.15]), airborne: true },
  { name: 'Drop Roll', index: 63, seconds: [2, 2.2], does: travels([7, 10], [-2.7, -2.3]), airborne: true },
  { name: 'Land Heavy', index: 64, seconds: [1.8, 2], does: travels([-0.1, 0.3], [-2.3, -1.7]), airborne: true },
  { name: 'Slide', index: 65, seconds: [1.8, 2.1], does: travels([8, 12], [-0.15, 0.15]), airborne: true },
  { name: 'Hood Slide', index: 66, seconds: [1.4, 1.7], does: travels([5.5, 6.5], [-0.15, 0.15]), airborne: true },
  { name: 'Ledge Shimmy Left', index: 67, seconds: [0.95, 1.05], does: travels([-0.05, 0.05], [-0.02, 0.02]), airborne: true },
  { name: 'Ledge Shimmy Right', index: 68, seconds: [0.95, 1.05], does: travels([-0.05, 0.05], [-0.02, 0.02]), airborne: true },
  { name: 'Running Leap', index: 69, seconds: [1.4, 1.6], does: travels([8, 11], [-0.15, 0.15]), airborne: true },
  { name: 'Cover Lean', index: 70, seconds: [3.4, 3.6], does: inCover([0.8, 1.05], [-0.03, 0.03]) },
  { name: 'Cover Side Left', index: 71, seconds: [1.25, 1.4], does: inCover([0.75, 1.05], [0.9, 1.1]) },
  { name: 'Cover Low', index: 72, seconds: [3.4, 3.6], does: inCover([0.2, 0.6], [-0.03, 0.03]) },
  { name: 'Cover Low Left', index: 73, seconds: [1.1, 1.25], does: inCover([0.2, 0.7], [0.8, 1]) },
]

/** What a record must say, by where its motion came from. */
const FIELDS = {
  generated: ['generator', 'code', 'prompt', 'seed', 'sample', 'seconds', 'date', 'rights', 'keyframesSha256'],
  recorded: ['source', 'conversion', 'changes', 'seconds', 'date', 'rights', 'keyframesSha256'],
}
const SOURCE_FIELDS = ['database', 'url', 'subject', 'trial', 'description', 'from', 'to']
const given = (v) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0)
function checkRecord(record) {
  const name = record.clip
  assert.ok(Object.hasOwn(FIELDS, record.kind), `${name}: the record's kind is ${record.kind}, not one of ${Object.keys(FIELDS).join(' or ')}`)
  for (const field of FIELDS[record.kind]) assert.ok(given(record[field]), `${name}: the record has no ${field}`)
  if (record.kind === 'recorded') for (const field of SOURCE_FIELDS) assert.ok(given(record.source[field]), `${name}: the record's source has no ${field}`)
}
const sources = JSON.parse(readFileSync(join(DIR, 'clip-sources.json'), 'utf8')).clips
for (const { name, index, seconds, does, airborne, lying } of GRAFTED) {
  const clip = pack.clips[index]
  assert.equal(clip?.name, name, `the pack holds "${name}" as clip ${index}`)
  assert.ok(clip.duration >= seconds[0] && clip.duration <= seconds[1], `${name} lasts ${clip.duration.toFixed(2)} s`)
  const what = does(pack, clip)
  if (!airborne && !lying) standsOnFloor(pack, clip)
  const record = sources.find((s) => s.clip === name)
  assert.ok(record, `clip-sources.json records "${name}"`)
  checkRecord(record)
  assert.equal(keyframesSha256(pack, clip), record.keyframesSha256, `${name}: the pack's keyframes differ from the ones recorded in clip-sources.json`)
  ok(`${name}: ${what}`)
}

const [spoken, taken] = ['generated', 'recorded'].map((kind) => sources.find((s) => s.kind === kind))
for (const [record, message] of [
  [{ ...spoken, kind: undefined }, /kind is undefined/],
  [{ ...spoken, kind: 'traced' }, /kind is traced/],
  [{ ...spoken, prompt: undefined }, /no prompt/],
  [{ ...taken, kind: 'generated' }, /no generator/],
  [{ ...taken, source: undefined }, /Point And Laugh: the record has no source/],
  [{ ...taken, source: { ...taken.source, url: '' } }, /source has no url/],
  [{ ...taken, rights: undefined }, /Point And Laugh: the record has no rights/],
]) assert.throws(() => checkRecord(record), message)
ok('a record with no or an unknown kind, or a recorded one with no source or rights, is refused by name')

// ── The behaviour checks fail on a clip that is wrong ──

const map = (clip, change) => ({ ...clip, channels: clip.channels.map(change) })
const held = (ch) => ({ ...ch, values: ch.values.map((_, i) => ch.values[i % (ch.path === 'rotation' ? 4 : 3)]) })
const nodeNamed = (name) => pack.nodes.findIndex((d) => d.name === name)
/** Left and right swapped and reflected, as a mirrored take would arrive. */
const mirrored = (clip) => map(clip, (ch) => {
  const name = pack.nodes[ch.node].name
  const node = nodeNamed(name.replace(/Left|Right/, (side) => (side === 'Left' ? 'Right' : 'Left')))
  if (ch.path !== 'rotation') return ch
  return { ...ch, node, values: ch.values.map((v, i) => (i % 4 === 1 || i % 4 === 2 ? -v : v)) }
})
const halved = (clip) => map(clip, (ch) => (ch.path === 'translation' ? { ...ch, values: ch.values.map((v) => v / 2) } : ch))
const noTravel = (clip) => map(clip, (ch) => (ch.path === 'translation' ? held(ch) : ch))
const noPose = (clip) => map(clip, (ch) => (ch.path === 'rotation' ? held(ch) : ch))
const wrong = [
  [hopForJoy, 32, 'at half the unit', halved, /starts with its hips/],
  [hopForJoy, 32, 'with its root travel flattened', noTravel, /hips rise|off the floor/],
  [hopForJoy, 32, 'with its pose frozen', noPose, /off the floor|hand stays below/],
  [bigWave, 33, 'mirrored', mirrored, /right hand/],
  [bigWave, 33, 'at half the unit', halved, /starts with its hips/],
  [bigWave, 33, 'with its pose frozen', noPose, /right hand/],
  [shrug, 34, 'at half the unit', halved, /starts with its hips/],
  [shrug, 34, 'with its pose frozen', noPose, /both hands are out/],
  [facepalm, 35, 'mirrored', mirrored, /right hand/],
  [facepalm, 35, 'at half the unit', halved, /starts with its hips/],
  [facepalm, 35, 'with its pose frozen', noPose, /right hand/],
  [pointAndLaugh, 36, 'mirrored', mirrored, /right hand/],
  [pointAndLaugh, 36, 'at half the unit', halved, /starts with its hips/],
  [pointAndLaugh, 36, 'with its pose frozen', noPose, /right hand/],
]
for (const [does, index, how, change, message] of wrong) assert.throws(() => does(pack, change(pack.clips[index])), message, `${does.name} ${how} passes`)
// A mirrored hop or shrug passes every measure above (both are near-symmetric); only the recorded keyframe hash tells them apart.
for (const [index, name] of [[32, 'Hop For Joy'], [34, 'Shrug']]) assert.notEqual(keyframesSha256(pack, mirrored(pack.clips[index])), sources.find((s) => s.clip === name).keyframesSha256)
ok(`${wrong.length} broken copies fail by name (half unit, flattened travel, frozen pose, mirrored); a mirrored hop or shrug fails its record`)

// ── The graft step ──

const probe = (name) => ({ ...pack.clips[33], name })
const withClips = (...more) => ({ ...pack, clips: [...pack.clips, ...more] })
const grafted = graftClips(pack, withClips(probe('Probe')), ['Probe'])
const written = writeCharacterPack(grafted.asset)
assertOnlyAppended(shipped, written, 1)
assert.deepEqual(resolveClipAliases(parseCharacterPack(written.slice().buffer).clips), pack.clipAliases)
assert.deepEqual(grafted.newSlots, [])
const touched = { ...grafted.asset, clips: grafted.asset.clips.map((c, i) => (i === 28 ? noPose(c) : c)) }
assert.throws(() => assertOnlyAppended(shipped, writeCharacterPack(touched), 1), /changed section/)
ok('a graft appends the clip and leaves every earlier header field and section byte-identical; a changed one is caught')

// ── Standing a clip on the floor (--ground) ──

// The recorded take arrived from its fit 1.9 cm up. A copy with the hips 2% higher stands about that far off again.
const hipsNode = pack.bones.hips
const lifted = (clip, by) => map(clip, (ch) => (ch.node === hipsNode && ch.path === 'translation' ? { ...ch, values: ch.values.map((v) => v * by) } : ch))
const high = lifted(pack.clips[36], 1.02)
assert.ok(firstFrameSole(pack, high) > 0.15, `the lifted copy stands only ${(firstFrameSole(pack, high) * 10).toFixed(1)} cm up`)
assert.throws(() => standsOnFloor(pack, high), /soles 1\.\d cm off the floor/)
const stood = groundClip(pack, high)
assert.ok(Math.abs(firstFrameSole(pack, stood.clip)) < 1e-3 && Math.abs(stood.movedCells + firstFrameSole(pack, high)) < 1e-6)
assert.equal(pointAndLaugh(pack, stood.clip), pointAndLaugh(pack, pack.clips[36]), 'standing the clip on the floor changed what it does')
const viaGraft = graftClips(pack, withClips({ ...high, name: 'Probe High' }), ['Probe High'], { ground: true })
assert.ok(Math.abs(firstFrameSole(pack, viaGraft.asset.clips.at(-1))) < 1e-3 && viaGraft.moved.length === 1 && viaGraft.moved[0] < -0.15)
assert.deepEqual(graftClips(pack, withClips({ ...high, name: 'Probe High' }), ['Probe High']).moved, [], 'a graft without --ground moved a clip')
assert.throws(() => groundClip(pack, lifted(pack.clips[36], 1.1)), /more than --ground moves/)
assert.throws(() => groundClip(pack, { ...high, channels: high.channels.filter((ch) => !(ch.node === hipsNode && ch.path === 'translation')) }), /does not move the hips/)
ok('--ground lowers a clip that starts 1.9 cm up onto the floor by one amount, leaves what it does unchanged, and refuses one 9 cm off or with no hips travel')

const nudge = (change) => {
  const source = { ...withClips(probe('Probe')), nodes: pack.nodes.map((n) => ({ ...n })), jointNodes: pack.jointNodes.slice(), inverseBindMatrices: pack.inverseBindMatrices.slice(), rootNorm: pack.rootNorm.slice() }
  change(source)
  return source
}
const hand = nodeNamed('mixamorigRightHand')
for (const [source, names, message] of [
  [withClips(probe('big wave')), ['big wave'], /already in the pack/],
  [withClips(probe('Hit')), ['Hit'], /aliases would move: hit from "Hit Reaction Armed" to "Hit"/],
  [withClips(probe('Probe')), ['Absent'], /holds 0 clips called "Absent"/],
  [nudge((s) => { s.nodes[hand].name = 'mixamorigRightPaw' }), ['Probe'], /joint \d+: pack "mixamorigRightHand"/],
  [nudge((s) => { s.nodes[hand].translation = s.nodes[hand].translation.map((v) => v + 0.001) }), ['Probe'], /RightHand" rest translation differs/],
  [nudge((s) => { s.nodes[hand].parent = nodeNamed('mixamorigRightArm') }), ['Probe'], /RightHand" parent/],
  [nudge((s) => { s.jointNodes.reverse() }), ['Probe'], /joint 0: pack/],
  [nudge((s) => { s.inverseBindMatrices[12] += 0.001 }), ['Probe'], /bind matrix differs/],
  [nudge((s) => { s.rootNorm[13] += 0.1 }), ['Probe'], /normalised 0\.100 cells away/],
]) assert.throws(() => graftClips(pack, source, names), message)
ok('a graft refuses a taken name, a moved alias, a missing clip and a source rig that differs')

const scratch = mkdtempSync(join(tmpdir(), 'vw-graft-'))
try {
  const packPath = join(scratch, 'style-c.chr'), sourcePath = join(scratch, 'source.chr')
  copyFileSync(join(DIR, 'style-c.chr'), packPath)
  copyFileSync(join(DIR, 'manifest.json'), join(scratch, 'manifest.json'))
  writeFileSync(sourcePath, writeCharacterPack(withClips(probe('Probe'))))
  await assert.rejects(graftCharacterClips({ packPath, sourcePath, names: ['Big Wave'] }), /already in the pack/)
  assert.deepEqual(bytes(packPath), shipped, 'a refused graft leaves the pack alone')
  await graftCharacterClips({ packPath, sourcePath, names: ['Probe'] })
  const entry = JSON.parse(readFileSync(join(scratch, 'manifest.json'), 'utf8')).characters.find((c) => c.name === 'style-c')
  assert.equal(entry.clips.at(-1), 'Probe')
  assert.equal(entry.bytes, bytes(packPath).byteLength)
  ok('grafting a file updates its manifest entry, and a refusal writes nothing')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
console.log(`character-donor: ${passed} checks passed`)
