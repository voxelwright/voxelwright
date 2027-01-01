// Corrupt the actual channels, graph selection or final skin. No case label
// or expected finding is passed to the Doctor.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, statSync } from 'node:fs'
import { createMcpHandler } from '../../engine/studio/mcp.ts'
import { WEAPON_MESHES } from '../../engine/page/weapon-mesh.ts'
import { WEAPONS } from '../combat/combat-tools.ts'
import { file, player, roster } from './motion/cast.mjs'
import { createAnimInstance, crowdVariety, sampleClipPose, stepCharacterAnim, stepCharacterRootOnly } from '../characters/character-anim.ts'
import { RUN_ENTER_PACE } from '../characters/character-graph.ts'
import { limbRigFor } from '../characters/character-ik.ts'
import { wearMotion } from '../characters/motion-match.ts'
import { motionWear } from '../characters/motion-wear.ts'
import { Contact, parseMotionSet } from '../characters/motion-set.ts'
import { course, FLOOR } from './motion/course.mjs'
import { lowest, shoeVertices, skinnedMiddle } from './motion/skin.mjs'
import { street } from './motion/street.mjs'
import { compare } from './motion/compare.mjs'
import { diagnose } from './motion/doctor.mjs'
import { firstFinding, reopen, roadMarks, sampleLabel, shownAt, tickAfter } from './motion/playback-page.ts'
import { hash, replay, segmentsOf } from './motion/replay.mjs'
import { diagnoseTurn } from './motion/turn-diagnosis.ts'
import { save } from '../../scripts/motion-lab.ts'

const clerk = 'npc-s06-bodega-clerk'
function twist(asset, onlyKey) {
  const clips = structuredClone(asset.clips)
  const walk = clips[asset.clipAliases.walk]
  const track = walk.channels.find(ch => ch.node === asset.bones.leftHand && ch.path === 'rotation')
  for (let j = 0; j < track.values.length; j += 4) if (onlyKey === undefined || onlyKey === j/4) track.values.set([1, 0, 0, 0], j)
  return { ...asset, clips }
}

function damageContact({ inst, t }) {
  if (t < 2.5) return
  // Move only the uploaded palette. A measurement of joint origins or a
  // second call to the animator would miss both defects.
  for (let j = 0; j < inst.asset.jointNodes.length; j++) {
    if (!/foot|toe/i.test(inst.asset.nodes[inst.asset.jointNodes[j]].name)) continue
    inst.currJoints[16*j+12] += 1
    inst.currJoints[16*j+13] -= 0.8
  }
}

function check(result, stage, symptom, joint) {
  const d = diagnose(result.trace)
  assert.equal(d.firstStage, stage)
  const finding = d.findings.find(f => f.stage === stage && f.symptom === symptom)
  assert.ok(finding && finding.value > finding.limit && finding.transition && finding.provenance.take)
  assert.equal(finding.joint, joint)
  assert.equal(finding.time, finding.frame / result.trace.fps)
  return finding
}

let baseline, candidate, turnA, turnB
for (const fps of [30, 60, 120]) {
  const options = { fps, seed: 1405 }
  const a = replay(options), b = replay(options)
  assert.deepEqual(diagnose(a.trace).findings, [])
  assert.deepEqual(a.trace, b.trace)
  assert.equal(hash(a.palettes), hash(b.palettes))
  const stroll = replay({ ...options, scenario: 'stroll', rig: 'npc-s03-doorsmash-rider' })
  assert.ok(stroll.trace.frames.some(f => f.kneeCm?.retarget?.length === 2))
  assert.ok(!diagnose(stroll.trace).findings.some(f => f.symptom === 'backwards knee'), 'borrowed stroll bent the knee backwards')
  const borrowed = { ...options, rig: clerk, donor: 'style-c' }
  const control = replay(borrowed)
  assert.deepEqual(diagnose(control.trace).findings, [])
  assert.ok(control.trace.frames.some(f => f.retarget && control.trace.clips[f.clip].pack === 'style-c'))
  check(replay(options, { source: twist }), 'source', 'sideways wrist', 'leftHand')
  const spike = replay(options, { source: asset => twist(asset, 16) })
  const onset = diagnose(spike.trace).findings[0]
  assert.ok(onset.clipTime > 0.49 && onset.clipTime < 0.57, 'localize the wrist spike to key 16')
  const midway = replay({ ...options, segments: [[1.45, 0.8], [2, 0.32]] }, { source: asset => twist(asset, 16) })
  const slot = f => midway.trace.clips[f.clip].slot
  const entry = midway.trace.frames.findLast((f, i, all) => slot(f) === 'walk' && slot(all[i - 1]) !== 'walk')
  const spikeAt = diagnose(midway.trace).findings.find(f => f.stage === 'source')
  assert.ok(entry.clipTime > 0.6 && spikeAt.frame > entry.frame && spikeAt.clipTime > 0.49 && spikeAt.clipTime < 0.57)
  const retarget = replay(borrowed, { baked: twist })
  check(retarget, 'retarget', 'arm deformation', retarget.mesh.nodes[retarget.mesh.bones.leftHand].name)
  const flicker = replay(options, { override: t => t === 1 ? { clip: 'run' } : null })
  assert.equal(check(flicker, 'graph', 'gait flicker', 'hips').frame, fps)
  const flash = replay(options, { override: t => t >= 1 && t < 1+1/60 ? { clip: 'run' } : null })
  assert.equal(check(flash, 'graph', 'gait flicker', 'hips').value, Math.ceil(fps/60))
  for (const defect of ['moving slip', 'floating']) {
    const damaged = replay(options, { draw({ inst, t }) {
      if (t < 0.8 || t > 1.8) return
      for (let i = 12; i < inst.currJoints.length; i += 16) {
        if (defect === 'floating') inst.currJoints[i+1] += 0.8
        else inst.currJoints[i] += Math.round(t * fps) % 2 ? 1 : -1
      }
    } })
    assert.ok(diagnose(damaged.trace).findings.some(f => f.symptom === defect || defect === 'moving slip' && f.symptom === 'lateral slip'), defect)
  }
  const skate = replay(options, { draw({ inst, t }) {
    if (t < 0.6 || t >= 1.2) return
    for (let i = 12; i < inst.currJoints.length; i += 16) inst.currJoints[i] += (t - 0.6) * 14.4
  } })
  assert.ok(diagnose(skate.trace).findings.some(f => f.symptom === 'lateral slip' && f.time < 1.2))
  const contact = replay(options, { draw: damageContact })
  check(contact, 'contact', 'sole sink', 'leftFoot')
  assert.ok(diagnose(contact.trace).findings.some(f => f.symptom === 'support slip'))
  if (fps === 30) baseline = save(a)
  if (fps === 60) candidate = save(contact)
  const wall = replay({ fps, scenario: 'wall' })
  // At 30 Hz the gentler `setsOff` ramp leaves wall-slide speed at ~11.9 cells/s for one frame as `HELD_UP` engages,
  // briefly touching `walk` before settling into `stroll`; 60/120 Hz step directly `run -> stroll`.
  assert.ok(wall.trace.transitions['run -> stroll'] || (fps === 30 && wall.trace.transitions['run -> walk'] && wall.trace.transitions['walk -> stroll']))
  const late = replay({ fps, scenario: 'late' })
  assert.ok(late.trace.frames.some(f => f.input.late))
  assert.ok(!diagnose(late.trace).findings.some(f => f.symptom === 'gait flicker'))
  const reverse = replay({ fps, scenario: 'reverse' })
  assert.ok(reverse.trace.frames.at(-1).at[2] > reverse.trace.frames[2*fps].at[2])
  if (fps === 30) turnA = save(reverse)
  if (fps === 60) turnB = save(reverse)
  console.log(fps + ' Hz: native and borrowed controls clean, repeated poses identical, four stages and slip caught')
}
for (const { name: rig } of roster) {
  // (Setting off, the elder's shorter leg slips a few centimetres more than the stride's own allowance: the motor picks up by degrees.)
  assert.deepEqual(diagnose(replay({ rig }).trace).findings.filter(f => !(f.stage === 'contact' && f.time < 1 && f.peak < f.limit * 1.6)), [], rig)
}
const fuzz = replay({ scenario: 'fuzz', seed: 1430 })
assert.equal(fuzz.trace.frames.length, 1800)
assert.ok(Object.keys(fuzz.trace.transitions).length > 5)
assert.ok(fuzz.trace.frames.some(f => f.graph.inertializing))

const motions = file('sf/characters/player.mot'), set = parseMotionSet(motions)
const fitted = wearMotion(player, set, sampleClipPose)
const shopkeeper = { asset: roster.find(a => a.name === clerk) }
const wear = motionWear(async () => motions)
wear.step(shopkeeper, player)
await Promise.resolve()
// One frame to start fitting, one per take to borrow and one per take to index, then finish.
for (let i = 0; i < 2 * set.takes.length + 2; i++) wear.step(shopkeeper, player)
assert.equal(wear.error, null)
assert.ok(shopkeeper.asset.motion, 'the clerk wears the same takes on a different rig')

const shoes = shoeVertices(fitted, limbRigFor(fitted))

// Clay's lowered sidearm used to replace the whole braking step with Idle as the
// graph dropped out of its run, with about 20 cm still to travel (#3041).
const sidearm = { model: WEAPON_MESHES.sixSeven, anim: { tool: 'sixSeven', ads: false, fireAge: Infinity } }
for (const asset of [fitted, shopkeeper.asset]) for (const fps of [30, 60, 120]) {
  const c = course({ asset, fps }), soles = shoeVertices(asset, limbRigFor(asset))
  c.me.weapon = sidearm
  c.me.weaponSpeed = WEAPONS.sixSeven.maxMoveSpeed
  let crossed = false
  for (let i = 0; i < 4 * fps; i++) {
    const { inst, p, pose } = c.step(i < 2 * fps ? ['KeyW', 'ShiftLeft'] : [])
    if (i < 2 * fps) continue
    const pace = p.footMotion.measured
    assert.ok(inst.matched, `${asset.name} at ${fps} Hz frame ${i}, ${pace.toFixed(1)} cells/s switched to ${pose.activeClipName}`)
    assert.ok(inst.upperLowCarry && inst.carryWeight === 1, 'keep the lowered grip')
    assert.ok(Math.abs(inst.facing) < 0.15, 'brake straight ahead')
    // On the level pad, a runner who has stopped can shift weight, but at
    // least one sole must stay on the road (1.5 cm for tread and skinning).
    if (pace < 1) {
      const m = inst.outModel
      const sole = Math.min(...soles.map(v => lowest(asset, inst.currJoints, v).y * m[5] + m[13]))
      assert.ok(sole <= 0.15, `${asset.name} at ${fps} Hz frame ${i}, both shoes at least ${(sole * 10).toFixed(1)} cm up at rest`)
    }
    if (!crossed && pace <= RUN_ENTER_PACE) {
      assert.ok(pace > 10 && pose.activeClipName.startsWith('motion:stop-'), 'still taking the braking step')
      crossed = true
    }
  }
  assert.ok(crossed && asset.clips[c.inst.activeClip].name.startsWith('motion:idle'), 'settle into a recorded idle')
  assert.ok(c.me.handR?.[4] > 0.65, 'barrel hangs down at rest')
}

// On Clay's 15% descent the last planted leg could run out of reach. Read
// both skinned soles above the slope, including a different release phase.
for (const fps of [30, 60, 120]) for (const seconds of [2, 2.1]) {
  const step = street(fps, { asset: fitted, slope: -0.15, carry: true })
  const release = Math.round(seconds * fps)
  let atRest = 0
  for (let i = 0; i < release + 2 * fps; i++) {
    const { speed, soles } = step(i < release ? 1 : 0)
    if (i < release || speed >= 1) continue
    const contact = Math.min(...soles)
    assert.ok(Math.abs(contact) <= 0.15, `downhill at ${fps} Hz frame ${i}, nearest sole ${(contact * 10).toFixed(2)} cm above road`)
    atRest++
  }
  assert.ok(atRest >= fps, 'held the stop for at least a second')
}

// Restart on a steeper descent. At 60 Hz one pause cuts to a new take
// immediately, the other keeps braking for three frames before the cut.
// Limit the rise or fall over the road to 90 cm/s for the first 100 ms.
for (const fps of [30, 60, 120]) for (const pause of [0.68, 0.84]) {
  const slope = -0.22, c = course({ asset: fitted, fps, slope })
  c.me.weapon = sidearm
  c.me.weaponSpeed = WEAPONS.sixSeven.maxMoveSpeed
  const release = Math.round(2.2 * fps), resume = release + Math.round(pause * fps)
  const hips = limbRigFor(fitted).hips
  let lastHeight, atRest = 0
  for (let i = 0; i < resume + 0.1 * fps; i++) {
    const { inst, p } = c.step(i < release || i >= resume ? ['KeyW', 'ShiftLeft'] : [])
    const m = inst.outModel
    const height = m[13] + m[5] * inst.worldMats[16 * hips + 13] + slope * m[14]
    if (i >= release && i < resume && p.footMotion.measured < 1) {
      const road = (x, z) => (-slope * (m[14] + m[2] * x + m[10] * z) - m[13]) / m[5]
      const contact = Math.min(...shoes.map(v => lowest(fitted, inst.currJoints, v, road).y)) * m[5]
      assert.ok(Math.abs(contact) <= 0.15, `sprint stop at ${fps} Hz frame ${i}, nearest sole ${(contact * 10).toFixed(2)} cm above road`)
      atRest++
    }
    if (fps === 60 && i === resume - 1) assert.ok(inst.settleDrop > 0.3, 'restart from hips lowered by over 3 cm')
    if (i >= resume) {
      assert.ok(p.footMotion.requested > 0 && inst.matched, 'resume the matched sprint immediately')
      const delta = (height - lastHeight) * 10
      assert.ok(Math.abs(delta) <= 90 / fps, `downhill restart at ${fps} Hz after ${pause}s, frame +${i - resume}, hips moved ${delta.toFixed(2)} cm`)
    }
    lastHeight = height
  }
  assert.ok(atRest >= 0.1 * fps, 'sampled the stopped sprint before restarting')
}

// A kerb just inside the road probe breaks the shared plane for three
// frames. Also lose contact for one frame inside the airborne grace period.
for (const event of ['kerb', 'aloft', 'missing']) {
  const slope = -0.22, hips = limbRigFor(fitted).hips
  const start = 178, end = start + (event === 'kerb' ? 3 : 1)
  let frame = 0, lastHeight, lastDrop
  const c = course({ asset: fitted, slope, beforePose(p) {
    if (frame < start || frame >= end) return
    if (event === 'aloft') p.aloft = true
    else if (event === 'missing') p.footGround = undefined
    else {
      const road = p.footGround
      p.footGround = (x, z) => road(x, z) + (x > p.at[0] + 2.75 ? 1 : 0)
    }
  } })
  c.me.weapon = sidearm
  c.me.weaponSpeed = WEAPONS.sixSeven.maxMoveSpeed
  for (; frame <= end + 2; frame++) {
    const { inst } = c.step(frame < 132 ? ['KeyW', 'ShiftLeft'] : [])
    const m = inst.outModel
    const height = m[13] + m[5] * inst.worldMats[16 * hips + 13] + slope * m[14]
    if (frame === start - 1) assert.ok(inst.settleDrop > 0.4, 'interrupt a drop of over 4 cm')
    if (frame >= start) {
      const delta = (height - lastHeight) * 10
      assert.ok(Math.abs(delta) <= 1.5, `${event} frame ${frame}, hips moved ${delta.toFixed(2)} cm`)
      if (frame < end) assert.ok(inst.settleDrop < lastDrop, 'release while support is missing')
    }
    lastHeight = height
    lastDrop = inst.settleDrop
  }
}

// Reverse a sprint on Clay's hill, on the level and the other way about. A take that comes in with its foot down used to
// be blended in with that shoe 5 to 9 cm up for as long as it stood, and the next step was taken from there (#2962).
// The frame at which the keys change picks the stride: the first is Clay's, the second floated on all three.
const ON_ROAD = [Contact.leftHeel | Contact.leftBall, Contact.rightHeel | Contact.rightBall]
const FITTED_SOLES = shoeVertices(fitted, limbRigFor(fitted))
/** How high each drawn sole is over a road that rises by `slope` a cell (cm). */
function solesUp(asset, soles, inst, slope = 0) {
  const m = inst.model, road = (x, z) => (-slope * (m[14] + m[2] * x + m[10] * z) - m[13]) / m[5]
  return soles.map(v => 10 * m[5] * lowest(asset, inst.currJoints, v, road).y)
}
/** How far a knee is bent, 0 for a straight leg (degrees). */
function kneeBend(m, [hip, knee, ankle]) {
  const a = [0, 1, 2].map(i => m[knee * 16 + 12 + i] - m[hip * 16 + 12 + i]), b = [0, 1, 2].map(i => m[ankle * 16 + 12 + i] - m[knee * 16 + 12 + i])
  return Math.acos(Math.min(1, (a[0]*b[0] + a[1]*b[1] + a[2]*b[2]) / Math.hypot(...a) / Math.hypot(...b))) * 180 / Math.PI
}
const STYLE_C = wearMotion(roster.find(a => a.name === 'style-c'), set, sampleClipPose)
for (const [name, asset] of [['player', fitted], [clerk, shopkeeper.asset], ['style-c', STYLE_C]]) for (const fps of [30, 60, 120]) {
  const soles = shoeVertices(asset, limbRigFor(asset))
  let highest = 0, fastest = 0, rises = 0, deepest = 0, farthest = 0, landings = 0
  for (const after of [82, 66]) for (const slope of [-0.16, 0, 0.16]) {
    const c = course({ asset, fps, slope }), go = after * fps / 60, up = [0, 0], from = [null, null], held = [false, false]
    let last
    for (let i = 0; i < go + 0.75 * fps; i++) {
      const { inst, p } = c.step(i < fps / 3 ? [] : i < go ? ['ShiftLeft', 'KeyW'] : ['ShiftLeft', 'KeyS'])
      if (i < go - 1) continue
      const heights = solesUp(asset, soles, inst, slope)
      const at = `${name} at ${fps} Hz, slope ${slope}, reversed on frame ${after}, ${((i - go) / fps).toFixed(3)} s on`
      for (const k of [0, 1]) {
        deepest = Math.min(deepest, heights[k])
        assert.ok(heights[k] > -1.5, `${at}, a sole is ${(-heights[k]).toFixed(1)} cm under the road`)
        // (One that the leg could not hold on to is picked up and put down again on purpose: the sprint stop below has those.)
        const carries = !!(inst.matched && !p.aloft && inst.matcher.now.contacts & ON_ROAD[k]) && !inst.shoes[k].step
        // (At 30 Hz a shoe that is already dragged along behind its leg, on the hill, comes 5.1 and then 3.8 cm up for two
        // frames, and is out of reach of the road for both of them. The rule has no room for two frames that long.)
        up[k] = carries && heights[k] > 3 && !(fps === 30 && inst.shoes[k].short) ? up[k] + 1 : 0
        highest = Math.max(highest, up[k] * 60 / fps)
        assert.ok(up[k] * 60 / fps < 3, `${at}, a shoe that carries the body is still ${heights[k].toFixed(1)} cm up`)
        const carried = held[k]
        held[k] = carries
        if (!carries) { from[k] = null; continue }
        // The fastest of the 1,162 landings in the player's own recordings comes down at 3.2 m/s.
        if (last && inst.inertializer.active) {
          const fall = (last[k] - heights[k]) * fps / 100
          fastest = Math.max(fastest, fall)
          assert.ok(fall < 3.2, `${at}, a shoe comes down at ${fall.toFixed(1)} m/s`)
          // And of as many that leave the road, the fastest goes up at 6.8 m/s.
          if (carried) rises = Math.max(rises, -fall)
          assert.ok(!carried || fall > -6.8, `${at}, a shoe that carries the body jumps up at ${(-fall).toFixed(1)} m/s`)
        }
        // Once down it stays there, as near as the street test asks of a planted shoe, till the body has run out of its reach.
        if (heights[k] > 1.5 || inst.shoes[k].short) { from[k] = null; continue }
        const toe = [inst.toesAt[k * 3], inst.toesAt[k * 3 + 2]]
        if (!from[k]) { from[k] = toe; landings++ }
        const slip = Math.hypot(toe[0] - from[k][0], toe[1] - from[k][1])
        farthest = Math.max(farthest, slip)
        assert.ok(slip < 0.5, `${at}, a planted shoe slides ${(slip * 10).toFixed(1)} cm`)
      }
      last = heights
    }
  }
  assert.ok(landings > 0, `${name} at ${fps} Hz put a shoe down`)
  console.log(`  ${name} reversing at ${fps} Hz: ${landings} landings, a carrying shoe over 3 cm for ${highest} frames of 1/60 s at most, down at ${fastest.toFixed(1)} m/s, up at ${rises.toFixed(1)} m/s, ${(-deepest).toFixed(1)} cm under the road, slides ${(farthest * 10).toFixed(1)} cm`)
}

// A stopped sprint shuffles its feet together. A shoe on such a step keeps its lift through a change of take, and through
// a weapon that comes up and goes again, which blends the arms alone (#2962).
for (const fps of [60, 120]) for (const armed of [false, true]) {
  const c = course({ asset: fitted, fps, slope: 0 })
  let steps = 0, blended = 0, lowestShare = Infinity
  for (let i = 0; i < 3.5 * fps; i++) {
    const frame = Math.floor(i * 60 / fps)
    c.me.weapon = armed && frame === 170 ? sidearm : null
    c.me.weaponSpeed = armed && frame === 170 ? WEAPONS.sixSeven.maxMoveSpeed : undefined
    const { inst } = c.step(frame < 120 ? ['KeyW', 'ShiftLeft'] : []), heights = solesUp(fitted, FITTED_SOLES, inst)
    for (const k of [0, 1]) {
      const { step, quick } = inst.shoes[k]
      if (!(step > 0.15 && step < 0.85) || quick) continue
      steps++
      if (inst.inertializer.active) blended++
      const share = heights[k] / (5 * Math.sin(Math.PI * step))
      lowestShare = Math.min(lowestShare, share)
      assert.ok(share > 0.9, `sprint stop at ${fps} Hz${armed ? ' with a weapon' : ''}, frame ${i}, a step of 5 cm is ${heights[k].toFixed(1)} cm up at ${step.toFixed(2)} of its way`)
    }
  }
  assert.ok(blended > 0, 'a step during a blend')
  console.log(`  sprint stop at ${fps} Hz${armed ? ' with a weapon' : ''}: ${steps} frames on a step, ${blended} of them in a blend, at least ${lowestShare.toFixed(2)} of its lift`)
}

// Coming down from a jump is not a change of take: the shoes land as they did.
for (const fps of [30, 60, 120]) {
  const c = course({ asset: fitted, fps, slope: 0 })
  let entry = false, matched = true, cuts, frames = 0
  for (let i = 0; i < 2.2 * fps; i++) {
    const frame = i * 60 / fps
    const { inst } = c.step(frame < 20 ? [] : frame >= 40 && frame < 46 ? ['KeyW', 'ShiftLeft', 'Space'] : ['KeyW', 'ShiftLeft'])
    if (inst.matched && !matched) entry = true
    else if (!inst.matched || inst.matcher.now.cuts !== cuts || !inst.inertializer.active) entry = false
    matched = inst.matched
    cuts = inst.matcher?.now.cuts
    if (!entry) continue
    frames++
    assert.deepEqual([...inst.landing], [0, 0], `landing at ${fps} Hz, frame ${i}, a shoe is let down out of the jump`)
  }
  assert.ok(frames > 0, 'back to the motion set after a jump')
}

// Nor is getting up from a heavy landing, 4.2 m below a ledge. There a shoe was pressed down for the last frame of the
// blend, 2.3 to 0.2 cm, and sprang up 3.4 cm in the next. It rises by 2.1 cm a
// frame at most without that, so 2.5 cm is the limit at 60 Hz. No shoe is let down there at any rate.
for (const fps of [60, 120]) {
  const low = -42, c = course({ asset: fitted, fps, floor: 60, blocks: [[-60, low - 4, 60, 60, low, 600]], beforePose(p) {
    // The page's sampler answers with the body's own height where there is no floor near it.
    p.footGround = () => Math.abs(p.at[1] - FLOOR - low) < 4 ? FLOOR + low : p.at[1]
  } })
  let shown = { at: [0, 0, 0] }, off = false, last, highest = 0, frames = 0
  for (let i = 0; i < 5 * fps && frames < 0.25 * fps; i++) {
    off ||= shown.at[2] >= 61
    const landed = shown.take
    shown = c.step(off ? [] : ['KeyW'])
    if (!frames && !(landed && !shown.take)) continue
    frames++
    const { inst } = shown, m = inst.model
    const heights = FITTED_SOLES.map(v => 10 * m[5] * lowest(fitted, inst.currJoints, v, () => (low - m[13]) / m[5]).y)
    for (const k of [0, 1]) {
      const rise = last ? heights[k] - last[k] : 0, at = `${((frames - 1) / fps).toFixed(3)} s after a heavy landing at ${fps} Hz`
      highest = Math.max(highest, rise)
      assert.ok(fps > 60 || rise < 2.5, `${at} a shoe springs up ${rise.toFixed(1)} cm in a frame`)
      assert.ok(!inst.landing[k], `${at} a shoe is let down`)
    }
    last = heights
  }
  assert.ok(frames >= 0.25 * fps && last.every(up => up > -1.5 && up < 10), 'stands on the lower floor')
  console.log(`  after a heavy landing at ${fps} Hz a shoe rises ${highest.toFixed(1)} cm a frame at most`)
}

// A figure far off holds its pose for some frames and is then posed again in the middle of a reversal. Its shoe is not
// known to be anywhere over the road then, and still comes down no faster than a recorded one.
for (const from of [67, 68, 69, 70]) for (const held of [1, 3, 5]) {
  const c = course({ asset: fitted, slope: 0 }), inst = createAnimInstance(fitted, crowdVariety(1, fitted.name, true))
  let last
  for (let frame = 0; frame < from + held + 4; frame++) {
    const { p, anchor, t } = c.step(frame < 20 ? [] : frame < 66 ? ['ShiftLeft', 'KeyW'] : ['ShiftLeft', 'KeyS'])
    if (frame >= from && frame < from + held) {
      stepCharacterRootOnly(inst, p, anchor, t)
      assert.ok(inst.soleUp.every(up => up === Infinity), 'not measured in a held frame')
    } else stepCharacterAnim(inst, p, anchor, t)
    const up = solesUp(fitted, FITTED_SOLES, inst)
    if (frame > from + held) for (const k of [0, 1]) if (inst.landedBy[k]) {
      const fall = (last[k] - up[k]) * 60 / 100
      assert.ok(fall < 3.2, `${frame - from - held + 1} frames after ${held} held from ${from} a shoe comes down at ${fall.toFixed(1)} m/s`)
    }
    last = up
  }
}

// Some frames off the road, or without one, or with one foot over a drop, while a shoe is let down. It is eased out: not
// thrown up and let fall again, not put through the road, and the leg is not stretched after it.
for (const asset of [fitted, STYLE_C]) {
  const soles = shoeVertices(asset, limbRigFor(asset)), { legL, legR } = limbRigFor(asset)
  let eased = 0, popped = 0, deepest = 0, straightest = 180
  for (const [event, slope, after, stops, first, last, lengths] of [
    ['aloft', 0, 66, false, 67, 70, [1]], ['aloft', -0.16, 66, false, 67, 71, [1, 4, 6]], ['aloft', -0.16, 82, false, 87, 90, [1]],
    ['aloft', -0.16, 120, true, 125, 127, [6]],
    ['missing', 0, 66, false, 67, 71, [1, 4]], ['missing', 0.16, 66, false, 70, 71, [1, 4]],
    ['drop', 0, 66, false, 69, 71, [1, 3]],
  ]) {
    const run = (at, length) => {
      let frame = 0
      const shown = [], c = course({ asset, slope, beforePose(p) {
        if (frame < at || frame >= at + length) return
        const road = p.footGround, middle = p.at[0]
        if (event === 'aloft') p.aloft = true
        else if (event === 'missing') p.footGround = undefined
        else p.footGround = (x, z) => road(x, z) - (x > middle ? 20 : 0)
      } })
      for (; frame < last + Math.max(...lengths) + 5; frame++) {
        const { inst } = c.step(!stops && frame < 20 ? [] : frame < after ? ['ShiftLeft', 'KeyW'] : stops ? [] : ['ShiftLeft', 'KeyS'])
        shown.push({ up: solesUp(asset, soles, inst, slope), on: ON_ROAD.map(mark => inst.matcher?.now.contacts & mark),
          by: [...inst.landedBy], hips: inst.settleDrop, knees: [legL, legR].map(leg => kneeBend(inst.worldMats, leg)) })
      }
      return shown
    }
    const plain = run(Infinity, 0)
    for (const length of lengths) for (let at = first; at <= last; at++) {
      const shown = run(at, length)
      for (let i = at; i < at + length + 3; i++) for (const k of [0, 1]) {
        const now = shown[i], was = shown[i - 1]
        const label = `${asset.name}, ${event} on frames ${at} to ${at + length - 1} of a ${stops ? 'stop' : 'reversal'} on ${after}, slope ${slope}, frame ${i}`
        assert.ok(Number.isFinite(now.by[k]), `${label}, let down by ${now.by[k]}`)
        // (Without a road the feet go back to the level, on a hill too, whatever is let down.)
        const levels = event === 'missing' && slope
        // (As the event comes, against what the shoe does without it. Later on the two are no longer the same step.)
        if (i === at && !levels && now.on[k] && was.on[k]) {
          const pop = now.up[k] - was.up[k] - Math.max(0, plain[i].up[k] - plain[i - 1].up[k])
          popped = Math.max(popped, pop)
          assert.ok(pop <= 1.5, `${label}, a shoe that carries the body jumps up ${pop.toFixed(1)} cm`)
        }
        if (now.by[k] <= now.hips) continue
        eased++
        deepest = Math.min(deepest, now.up[k])
        straightest = Math.min(straightest, now.knees[k])
        const fall = (was.up[k] - now.up[k]) * 60 / 100
        assert.ok(fall < 3.2, `${label}, a shoe comes down at ${fall.toFixed(1)} m/s`)
        assert.ok(levels || now.up[k] > -1.5, `${label}, a shoe is ${(-now.up[k]).toFixed(1)} cm under the road`)
        assert.ok(now.knees[k] > 16, `${label}, a knee is stretched to ${now.knees[k].toFixed(1)} degrees`)
      }
    }
  }
  assert.ok(eased > 0, 'a shoe let down through an event')
  console.log(`  ${asset.name} off the road: ${eased} frames let down, up ${popped.toFixed(1)} cm at most, ${(-deepest).toFixed(1)} cm under the road, a knee bent ${straightest.toFixed(1)} degrees at least`)
}

// Full-body weapon actions still take priority when standing. Lowering the
// weapon should return to the motion set without waiting for a new stride.
const armed = course({ asset: fitted })
for (const [slot, action] of [
  ['pistolAim2h', { ads: true }],
  ['pistolFire67', { fireAge: 0.05, fireSeq: 1 }],
  ['pistolDraw', { transition: { kind: 'pistolDraw', t: 0.2, duration: 0.6 } }],
]) {
  armed.me.weapon = { ...sidearm, anim: { ...sidearm.anim, ...action } }
  armed.step()
  assert.ok(!armed.inst.matched && armed.inst.activeClip === fitted.clipAliases[slot], slot)
  armed.me.weapon = sidearm
  armed.step()
  assert.ok(armed.inst.matched && armed.inst.upperLowCarry, `lower after ${slot}`)
}

// Release Shift+W after two seconds. Once the runner has braked, changing takes mid-step must
// not throw a shoe across the road (#2962). A 30 cm shuffle in 0.3 s peaks near 1.5 m/s,
// with room here for the lift and the recorded weight shift. Measure the skin in world space.
for (const fps of [30, 60, 120]) {
  const c = course({ asset: fitted, fps })
  let last, fastest = 0, changes = 0
  for (let i = 0; i < 3.8 * fps; i++) {
    const { inst, pose } = c.step(i < 2 * fps ? ['KeyW', 'ShiftLeft'] : [])
    if (i < 2.8 * fps) continue
    assert.ok(inst.matched)
    const m = inst.model, feet = shoes.map(vertices => {
      const [x, y, z] = skinnedMiddle(fitted, inst.currJoints, vertices)
      return [0, 1, 2].map(k => m[k]*x + m[k+4]*y + m[k+8]*z + m[k+12])
    })
    if (last) {
      if (last.clip !== pose.activeClipName) changes++
      for (const [k, foot] of feet.entries()) {
        const speed = Math.hypot(...foot.map((x, j) => x - last.feet[k][j])) * fps / 10
        fastest = Math.max(fastest, speed)
      }
    }
    last = { clip: pose.activeClipName, feet }
  }
  assert.ok(changes > 0, 'a change of take after braking')
  assert.ok(fastest < 2, `sprint stop at ${fps} Hz moved a shoe at ${fastest.toFixed(2)} m/s after braking`)
  console.log(`  sprint stop at ${fps} Hz, fastest shoe after braking ${fastest.toFixed(2)} m/s`)
}

// Compare equivalent 180° inputs on both paths. Only the pack fallback uses pivotWay.
// The fitted player takes its facing from the motion matcher.
function fittedTurn(fps, sign) {
  const joints = []
  const step = street(fps, { asset: fitted, observe({ inst, t }) {
    if (Math.round(t * fps) === Math.round(1.7 * fps)) assert.ok(inst.matched, 'motion set active at reversal')
    joints.push(hash(Buffer.from(inst.currJoints.slice().buffer)))
  } })
  for (const [seconds, strength, yaw = 0] of segmentsOf.reverse) {
    for (let i = 0; i < Math.round(fps * seconds); i++) step(strength, sign * yaw)
  }
  return joints
}

const symptoms = d => d.findings.map(f => f.symptom)
for (const [fps, frame] of [[30, 51], [60, 102], [120, 204]]) {
  assert.deepEqual(fittedTurn(fps, 1), fittedTurn(fps, -1), 'same stick direction with player.mot')
  const pair = diagnoseTurn({ fps }), { turn, sameStick, runs: [run, other] } = pair
  assert.equal(hash(run.palettes), hash(replay({ fps, scenario: 'reverse' }).palettes), 'the same run as motion_replay records')
  assert.deepEqual([turn.frame, turn.furtherDegrees, turn.lowerShoe], [frame, 0, 'leftFoot'])
  // The original miss diverged on frame 102 at 60 Hz. Accept a fix that makes both turns agree.
  const facingSplit = Math.sign(run.trace.frames[frame].facing) !== Math.sign(other.trace.frames[frame].facing)
  assert.equal(turn.way !== sameStick.way, facingSplit)
  assert.deepEqual(symptoms(pair), facingSplit ? ['rounding chose the way'] : [])
  if (facingSplit) assert.deepEqual([pair.findings[0].frame, pair.findings[0].state], [frame, 'pivotWay'])

  assert.deepEqual(symptoms(diagnoseTurn({ rig: clerk, fps })), [])
  for (const yaw of [2.9, -2.9, 2.7, -2.7]) {
    const near = diagnoseTurn({ fps, segments: [[0.5, 0], [1.2, 1], [0.6, 1, yaw]] })
    assert.deepEqual(symptoms(near), [], 'a longer turn chosen by the planted shoe is allowed')
  }

  // Keep injected failures even if the natural half-turn split disappears.
  for (const changePivot of [true, false]) {
    const tied = diagnoseTurn({ rig: clerk, fps }, { draw({ inst, p, t }) {
      if (Math.round(t * fps) === frame && p.yaw > Math.PI) {
        inst.facing *= -1
        if (changePivot) inst.pivotWay *= -1
      }
    } })
    assert.deepEqual(tied.findings.map(f => [f.symptom, f.state, f.frame]), [
      changePivot ? ['rounding chose the way', 'pivotWay', frame] : ['opposite facing', 'facing', frame],
    ])
  }
  for (const run of ['baseline', 'candidate']) {
    const jumped = diagnoseTurn({ rig: clerk, fps }, { draw({ inst, p, t }) {
      if (Math.round(t * fps) === frame + 1 && (p.yaw > Math.PI) === (run === 'candidate')) inst.facing -= 0.3
    } })
    assert.deepEqual(jumped.findings.map(f => [f.symptom, f.frame, f.run]), [['facing jumped', frame + 1, run]])
  }
}
console.log('motion-lab: paired half turns with and without player.mot, near turns, injected pivot, facing and speed faults')

const mcp = createMcpHandler({ listExtensionTools: () => [] })
const list = (await mcp.listTools()).filter(t => t.name.startsWith('motion_'))
assert.deepEqual(list.map(t => t.name), ['motion_replay', 'motion_diagnose', 'motion_compare', 'motion_play'])
async function call(name, args) {
  const { result } = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  assert.ok(!result.isError, result.content[0].text)
  return result.structuredContent
}
const run = await call('motion_replay', { fps: 30 })
assert.equal(run.digest, baseline.digest)
assert.equal(run.dirty, !!execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim())
const verdict = { pack: 'player-one', take: 'Walk', verdict: 'fix' }
const d = await call('motion_diagnose', { run: run.run, motion_check: verdict })
assert.equal(d.firstStage, null)
assert.deepEqual(d.externalEvidence, { ...verdict, matchingFindings: [] })
const strip = await call('motion_compare', { baseline: run.run, candidate: candidate.run })
assert.equal(strip.candidate.firstStage, 'contact')
assert.ok(strip.columns.some(c => c.time === 2.5))
assert.ok(strip.columns.every(c => Number.isInteger(c.time * 30) && Number.isInteger(c.time * 60)))
assert.equal(readFileSync(strip.png).subarray(1, 4).toString(), 'PNG')
const blink = replay({ fps: 60 }, { override: t => t === 61/60 ? { clip: 'run' } : null })
const extra = compare(replay({ fps: 30 }), blink, {}, strip.png + '.blink.png')
assert.equal(extra.columns.filter(c => c.baseline !== null && c.candidate !== null).length, 5)
assert.ok(extra.columns.some(c => c.baseline === null && c.candidate === 61))
for (const frame of [60, 62]) assert.ok(extra.columns.some(c => c.candidate === frame), 'show the adjacent gaits')
const rgb = execFileSync('magick', [strip.png, '-depth', '8', 'rgb:-'], { maxBuffer: 5e6 })
const half = Math.floor(rgb.length / 2)
const red = Buffer.from([231, 55, 25])
assert.ok(!rgb.subarray(0, half).includes(red) && rgb.subarray(half).includes(red), 'Only the damaged row should have red contact markers')
assert.ok((await mcp.callTool('motion_diagnose', { run: '../x' })).isError)
assert.ok((await mcp.callTool('motion_replay', { fps: 61 })).isError)
const mismatch = save(replay({ scenario: 'late' }))
assert.ok((await mcp.callTool('motion_compare', { baseline: run.run, candidate: mismatch.run })).isError)
appendFileSync(mismatch.path, ' ')
assert.ok((await mcp.callTool('motion_diagnose', { run: mismatch.run })).isError)

// Playback. The page's data is read back out of the file that a reviewer opens.
async function play(a, b, options = {}) {
  const result = await call('motion_play', { baseline: a.run, candidate: b.run, ...options })
  assert.equal(statSync(result.html).mode & 0o777, 0o600)
  const page = readFileSync(result.html, 'utf8')
  assert.doesNotMatch(page.replace(/<script type="application\/json"[^]*?<\/script>/, ''), /\/\*(DATA|SCRIPT)\*\/|https?:|\bsrc=|<link/, 'one file, with nothing outside it')
  assert.match(page, /New recordings may differ/, 're-recording is distinct from reopening the saved run')
  assert.match(page, /injected changes/, 'recording a scenario cannot reproduce injected frames')
  return { ...result, data: JSON.parse(page.match(/id="data">([^]*?)<\/script>/)[1]) }
}
const near = (a, b) => Math.abs(a - b) < 1e-6
const pixelsOf = jpeg => execFileSync('magick', ['jpg:-', '-depth', '8', 'rgb:-'], { input: Buffer.from(jpeg, 'base64'), maxBuffer: 1e7 })

// A real reversal at 30 and 60 Hz, one time axis. The slower run has no sample at every other tick, and says so.
const turn = await play(turnA, turnB, { time: 1.7, seconds: 0.2 })
assert.deepEqual([turn.data.fps, turn.data.from, turn.data.to, turn.data.length, turn.data.open], [60, 96, 108, 228, 102])
assert.deepEqual(turn.samples.map(s => [s.drawn, s.missing]), [[6, 6], [12, 0]])
const [slow, quick] = turn.data.sides
for (let tick = 96; tick < 108; tick++) {
  const still = shownAt(slow, 96, tick, false), moving = shownAt(slow, 96, tick, true)
  if (tick % 2) {
    assert.equal(still, null, 'a missing sample is never filled in')
    assert.equal(sampleLabel(still, 60), 'No sample')
    assert.equal(sampleLabel(moving, 60), 'Held from ' + ((tick - 1) / 60).toFixed(3) + ' s')
    assert.ok(moving.held && moving.tick === tick - 1, 'playing holds the last picture and marks it')
  } else assert.ok(!still.held && still.shot.frame === tick / 2)
  assert.equal(shownAt(quick, 96, tick, false).shot.frame, tick)
  assert.equal(sampleLabel(shownAt(quick, 96, tick, false), 60), 'Frame ' + tick)
}
assert.equal(shownAt({ ...slow, length: 100 }, 96, 101, true), null, 'a run that has ended is not held')
assert.equal(pixelsOf(quick.shots[0].jpeg).length, 3 * 720 * 300)
assert.deepEqual([tickAfter(96, 100, 1, 60), tickAfter(96, 100, 0.25, 60), tickAfter(96, 400, 0.25, 60)], [102, 97, 102])

// Both cameras follow the baseline's root, also where only the candidate has a sample. So a body that stands 10 cm to
// the side is drawn that far to the side at every tick. Following the candidate there would hide it on every other one.
const aside = replay({ fps: 60, scenario: 'reverse' })
for (const f of aside.trace.frames) { f.at[0]++; f.model[12]++; for (const shoe of f.shoes) shoe.lowX++ }
const shifted = (await play(turnA, save(aside), { time: 1.7, seconds: 0.2 })).data
assert.deepEqual(shifted.roots, turn.data.roots)
shifted.sides[1].shots.forEach((shot, i) => shot.dots.forEach((dots, v) => dots.forEach((dot, k) => {
  const { x, y } = quick.shots[i].dots[v][k]
  assert.ok(near(dot.x - x, -shifted.tile.scale * Math.cos(shifted.views[v].yaw * Math.PI / 180)) && near(dot.y, y))
})))
// The middle of the drawn body moves with it.
const middle = ({ jpeg }) => {
  const rgb = pixelsOf(jpeg)
  let sum = 0, n = 0
  for (let y = 0; y < 300; y++) for (let x = 0; x < 240; x++) if (rgb[(y * 720 + x) * 3] < 150) { sum += x; n++ }
  return sum / n
}
for (const i of [4, 5]) assert.ok(Math.abs(middle(shifted.sides[1].shots[i]) - middle(quick.shots[i]) + shifted.tile.scale) < 1, 'the picture is anchored to the baseline')
// The road's marks stand still in the world: they pass the camera as fast as the root moves.
const long = z => roadMarks(turn.data, 90, [0, z]).filter(m => m.long).map(m => m.x)
const { ox, scale: cell } = turn.data.tile
assert.deepEqual([long(0), long(0.5)], [[ox + 5 * cell, ox, ox - 5 * cell], [ox + 5.5 * cell, ox + 0.5 * cell, ox - 4.5 * cell]])

// The injected step: the page opens on the first corrupted frame, and the command brings back that same moment.
const damaged = await play(run, candidate, { seconds: 0.2 })
assert.equal(damaged.data.open, 150)
assert.deepEqual(firstFinding(damaged.data), { row: 1, finding: damaged.data.sides[1].findings[0] })
assert.deepEqual([damaged.firstFinding.run, damaged.firstFinding.time], ['candidate', 2.5])
const sunk = damaged.data.sides[1].shots.map(shot => Math.min(...shot.cm) < -1.5)
assert.deepEqual(sunk, sunk.map((_, i) => damaged.data.from + i >= 150))
const again = JSON.parse(execFileSync('sh', ['-c', reopen(damaged.data, 153)], { cwd: new URL('../..', import.meta.url), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
assert.ok(again.time === 153 / 60 && again.to - again.from < 0.21 && again.firstFinding.frame === 150)
// With nothing flagged there is still a page to mark by hand, from the start.
const clean = await play(run, run, { seconds: 0.1 })
assert.deepEqual([clean.firstFinding, clean.time], [null, 0])

async function refused(name, args, why) {
  const { isError, content } = await mcp.callTool(name, args)
  assert.ok(isError && why.test(content[0].text), String(content[0].text))
}
const pair = (a, b, options) => ['motion_play', { baseline: a.run, candidate: b.run, ...options }]
await refused(...pair(run, turnB), /The scenario is stride in the baseline and reverse in the candidate/)
await refused(...pair(turnA, save(replay({ scenario: 'reverse', seed: 7 }))), /The seed is 1405 in the baseline and 7 in the candidate/)
await refused(...pair(turnA, turnB, { time: 3.8 }), /Time outside replay/)
await refused(...pair(turnA, turnB, { seconds: 0 }), /seconds/)
await refused(...pair(turnA, { run: 'f'.repeat(32) }), /ENOENT/)
// Runs whose digests agree, saved with a fault in them.
const malformed = async (why, edit) => {
  const bad = replay({ scenario: 'reverse', fps: 30 })
  await refused(...pair(turnA, save(edit(bad) ?? bad)), why)
}
await malformed(/palettes do not match/, r => { r.trace.frames.pop() })
await malformed(/frame 40 is not at its time/, r => { r.trace.frames[40].time += 0.01 })
await malformed(/frame 3 has no valid placement/, r => { r.trace.frames[3].model[12] = null })
await malformed(/invalid palette at frame 7/, r => { r.palettes.writeFloatLE(NaN, 7 * r.mesh.jointNodes.length * 64) })
await malformed(/no frames/, r => ({ ...r, trace: { ...r.trace, frames: [] }, palettes: Buffer.alloc(0) }))
console.log('motion-lab: playback of a reversal and an injected step, mismatched and malformed runs passed')
console.log(turn.html)
console.log(damaged.html)
console.log('motion-lab: ' + roster.length + ' rigs, seed 1430, four MCP tools, synchronized PNG and error paths passed')
console.log(extra.png)
console.log(strip.png)
