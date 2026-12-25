// Automated unit & regression checks for the declarative character animation graph, quintic/Hermite inertializer,
// foot-phase synchronization, continuous damped slope/curb IK, skeletal mesh LODs, and graceful crowd scaling (#1497).
//
// Pure Node (no GPU required). Exercises shipped `.chr` packs directly.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHR_STATIC_FLOATS, parseCharacterPack } from '../../engine/page/character-format.ts'
import { borrowClips } from '../characters/character-borrow.ts'
import {
  CLIP_BLEND_SECONDS,
  chooseClipPlanForPerson,
  createAnimInstance,
  crowdVariety,
  gaitPhase,
  hasGroundChangedForLod,
  hasPendingTeleport,
  stepCharacterAnim,
  stepCharacterRootOnly,
} from '../characters/character-anim.ts'
import {
  commitPoseInertializer,
  createPoseInertializer,
  quatExpPreMul,
  quatLogDelta,
  recordPoseVelocity,
  requestPoseInertialize,
  stepDampedFootOffsets,
  stepPoseInertializer,
} from '../characters/character-graph.ts'
import { limbRigFor } from '../characters/character-ik.ts'
import { evaluateRollingCarYield } from '../../engine/page/vehicle-pedestrian.ts'
import { carYieldFlinch } from '../open-world/street/ped-system.ts'
import {
  CHAR_LOD1_DIST,
  CHAR_LOD2_DIST,
  CHAR_LOD_HYST,
  MAX_NPC_SLOTS,
  MAX_SKINNED_NPC_DIST,
  NPC_DRAW_BUDGET,
  buildSkeletalLodIndices,
  selectCharacterLod,
  stepCrowdDrawRadius,
} from '../characters/characters.ts'
import { SF_PLAYER_SKIN, SF_SPECIALIST_SKINS } from '../../engine/page/sf-resident-roster.ts'
import { NAMED } from '../../engine/page/moves.ts'
import { learnEmotes } from '../../engine/page/emotes.ts'

const DIR = fileURLToPath(new URL('../../engine/sf/characters/', import.meta.url))
const raw = readdirSync(DIR)
  .filter((f) => f.endsWith('.chr'))
  .sort()
  .map((f) => {
    const b = readFileSync(join(DIR, f))
    return parseCharacterPack(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
  })
assert.ok(raw.length >= 20, `expected shipped roster, found ${raw.length} packs`)
const donors = [SF_PLAYER_SKIN, SF_SPECIALIST_SKINS.courier, 'resident-01-tech-founder'].map((name) =>
  raw.find((a) => a.name === name),
)
const packs = raw.map((a) => borrowClips(a, donors))
const byName = new Map(packs.map((a) => [a.name, a]))
const player = byName.get('style-c')
assert.ok(player, 'style-c pack ships')

const DT = 1 / 60
let passed = 0
const ok = (msg) => {
  passed++
  console.log(`  ok  ${msg}`)
}

const worldPos = (inst, node) => {
  const m = inst.model
  const w = inst.worldMats
  const o = node * 16
  const x = w[o + 12], y = w[o + 13], z = w[o + 14]
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ]
}

// ── (a) Zero 1-frame foot/hip IK snap on walk -> stop transitions on slopes & curbs ──
{
  // Direct unit check on stepDampedFootOffsets: stopping on a step/slope must damp smoothly, never jump to raw in 1 frame.
  const fState = { footOffL: 0, footOffR: -0.15, hipOff: -0.15, lastGroundY: 10, hasFootGround: true }
  stepDampedFootOffsets(fState, 0, -1.0, -1.0, 0, -1.0, 0, 0, 10, 1, DT, 3, false, false)
  assert.ok(Math.abs(fState.hipOff - -0.15) < 0.25, `hip damped smoothly on stop (step=${Math.abs(fState.hipOff - -0.15).toFixed(3)})`)
  assert.ok(Math.abs(fState.footOffR - -0.15) < 0.30, `foot damped smoothly on stop (step=${Math.abs(fState.footOffR - -0.15).toFixed(3)})`)

  // Full-rig simulation across multiple packs: walk on a 25% sloped ramp & across a 1-voxel curb, then stop abruptly
  // at 12 different stride phases. Measure worst single-frame hip & knee displacement on the stop frame and after.
  let worstStopHip = 0
  let worstStopKnee = 0
  let sawCurbStepUp = false
  const slopeGround = (_x, z) => 0.25 * (-z)
  const curbBeside = (x, _z) => (Math.floor(x) >= 100 ? 1 : 0)
  const curbAcrossZ = (_x, z) => (z <= 93.0 ? 1 : 0)

  for (const slug of ['style-c', 'resident-01-tech-founder', 'npc-s01-sfpd-patrol']) {
    const asset = byName.get(slug)
    const rig = limbRigFor(asset)
    for (const [label, startX, ground] of [
      ['25% slope', 0, slopeGround],
      ['beside-curb', 99.6, curbBeside],
      ['step-up curb', 0, curbAcrossZ],
    ]) {
      for (let stopFrame = 25; stopFrame < 73; stopFrame += 4) {
        const inst = createAnimInstance(asset)
        let z = 100.5
        let minPy = Infinity
        let maxPy = -Infinity
        let prevHip = null
        let prevKneeL = null
        let prevKneeR = null
        for (let f = 0; f < stopFrame + 25; f++) {
          const walking = f < stopFrame ? 1 : 0
          if (walking) z -= 14.5 * DT
          const py = ground(startX, z)
          if (py < minPy) minPy = py
          if (py > maxPy) maxPy = py
          stepCharacterAnim(
            inst,
            { at: [startX, py, z], yaw: 0, seed: 1, walking, pace: walking ? 14.5 : 0, footGround: ground },
            [0, 0, 0],
            f * DT,
          )
          const hip = worldPos(inst, rig.hips)
          const kneeL = worldPos(inst, rig.legL[1])
          const kneeR = worldPos(inst, rig.legR[1])
          if (f >= stopFrame && prevHip && prevKneeL && prevKneeR) {
            const dh = Math.hypot(hip[0] - prevHip[0], hip[1] - prevHip[1], hip[2] - prevHip[2])
            const dkl = Math.hypot(kneeL[0] - prevKneeL[0], kneeL[1] - prevKneeL[1], kneeL[2] - prevKneeL[2])
            const dkr = Math.hypot(kneeR[0] - prevKneeR[0], kneeR[1] - prevKneeR[1], kneeR[2] - prevKneeR[2])
            if (dh > worstStopHip) worstStopHip = dh
            if (dkl > worstStopKnee) worstStopKnee = dkl
            if (dkr > worstStopKnee) worstStopKnee = dkr
          }
          prevHip = hip
          prevKneeL = kneeL
          prevKneeR = kneeR
          for (const v of inst.worldMats) assert.ok(Number.isFinite(v), `${slug} ${label}: finite worldMats`)
        }
        if (label === 'step-up curb' && maxPy - minPy >= 0.9) sawCurbStepUp = true
      }
    }
  }
  assert.ok(sawCurbStepUp, 'step-up curb fixture actually crosses the 1-voxel Z rise (py 0 -> 1)')
  // Old 1-frame snap jumped hips by ~0.7–1.2 cells and knees by >1.1 cells on stopFrame.
  assert.ok(worstStopHip < 0.45, `walk->stop hip jump on slopes/curbs too large (${worstStopHip.toFixed(3)} cells >= 0.45)`)
  assert.ok(worstStopKnee < 0.65, `walk->stop knee jump on slopes/curbs too large (${worstStopKnee.toFixed(3)} cells >= 0.65)`)
  ok(`walk->stop on slopes & curbs has zero 1-frame hip/knee IK snap (worst hip ${(worstStopHip * 10).toFixed(1)} cm, knee ${(worstStopKnee * 10).toFixed(1)} cm)`)
}

// ── (b) Foot-phase continuity across walk -> run -> sprint -> run -> walk & strafe transitions ──
{
  const phaseDist = (a, b) => {
    const d = Math.abs(a - b)
    return Math.min(d, 1 - d)
  }
  let worstPhaseJump = 0
  let transitions = 0

  for (const slug of ['style-c', 'resident-03-marina-runner', 'npc-s01-sfpd-patrol']) {
    const asset = byName.get(slug)
    const inst = createAnimInstance(asset)
    let z = 0
    let x = 0
    let t = 0
    let lastClip = -1
    let lastPhase = 0
    const segments = [
      { frames: 45, pace: 14.5, running: 0, lateral: 0, armed: false }, // walk
      { frames: 45, pace: 32, running: 1, lateral: 0, armed: false },   // walk -> run
      { frames: 45, pace: 52, running: 1, lateral: 0, armed: true },    // run -> armed sprint
      { frames: 12, pace: 32, running: 1, lateral: 1, armed: true },    // sprint -> strafe run (interrupting!)
      { frames: 45, pace: 14.5, running: 0, lateral: 0, armed: true },  // strafe run -> walk
      { frames: 5, pace: 32, running: 1, lateral: 0, armed: true },     // rapid mid-blend walk -> run
      { frames: 40, pace: 52, running: 1, lateral: 0, armed: true },    // rapid mid-blend run -> sprint
    ]
    for (const seg of segments) {
      for (let i = 0; i < seg.frames; i++) {
        if (seg.lateral) x += seg.lateral * seg.pace * DT
        else z -= seg.pace * DT
        const pose = stepCharacterAnim(
          inst,
          {
            at: [x, 0, z],
            yaw: 0,
            seed: 1,
            walking: 1,
            running: seg.running,
            pace: seg.pace,
            weaponAnim: seg.armed ? { tool: 'ak47', ads: false, fireAge: Infinity } : undefined,
          },
          [0, 0, 0],
          t,
        )
        const ph = gaitPhase(asset, pose.activeClipIndex, pose.activeTime)
        if (lastClip >= 0 && pose.activeClipIndex !== lastClip) {
          // One 60 fps frame of stride advances at most ~0.04 of a cycle; phase must stay continuous across gait switch.
          const dp = phaseDist(ph, lastPhase)
          worstPhaseJump = Math.max(worstPhaseJump, dp)
          transitions++
          assert.ok(dp < 0.08, `${slug}: stride phase jumped ${(dp * 100).toFixed(1)}% on clip ${lastClip} -> ${pose.activeClipIndex}`)
        }
        assert.ok(Number.isFinite(inst.loco.stridePhase), 'tracked loco.stridePhase is finite')
        lastClip = pose.activeClipIndex
        lastPhase = ph
        t += DT
      }
    }
  }
  assert.ok(transitions >= 12, `exercised >= 12 gait transitions (got ${transitions})`)
  ok(`foot-phase synchronization holds across ${transitions} walk/run/sprint/strafe transitions (worst jump ${(worstPhaseJump * 100).toFixed(1)}% of stride)`)
}

// ── (c) Inertialized transition continuity without quaternion flips or NaNs ──
{
  // 1. Direct mathematical check of quaternion log/exp & antipodal hemisphere safety (q vs -q).
  const a = new Float32Array([0, 0, 0, 1])
  const bPos = new Float32Array([0, Math.sin(0.6), 0, Math.cos(0.6)])
  const bNeg = new Float32Array([0, -Math.sin(0.6), 0, -Math.cos(0.6)]) // same rotation, opposite hemisphere!
  const logPos = new Float32Array(3)
  const logNeg = new Float32Array(3)
  quatLogDelta(bPos, a, 0, logPos, 0)
  quatLogDelta(bNeg, a, 0, logNeg, 0)
  for (let k = 0; k < 3; k++) {
    assert.ok(Math.abs(logPos[k] - logNeg[k]) < 1e-5, `antipodal quaternion log agrees on axis ${k}`)
  }
  const recon = new Float32Array(a)
  quatExpPreMul(logNeg[0], logNeg[1], logNeg[2], recon, 0)
  const dotRecon = Math.abs(recon[0] * bPos[0] + recon[1] * bPos[1] + recon[2] * bPos[2] + recon[3] * bPos[3])
  assert.ok(dotRecon > 0.99999, `quatExpPreMul(quatLogDelta) reconstructs rotation (dot=${dotRecon.toFixed(6)})`)

  // 2. Direct C0 position + C1 velocity continuity & finite-time settle of PoseInertializer.
  const inert = createPoseInertializer(2)
  const prevT = new Float32Array([0, 0, 0, 0, 1, 0])
  const currT = new Float32Array([0.1, 0, 0, 0, 1.05, 0])
  const prevR = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1])
  const currR = new Float32Array([0, Math.sin(0.05), 0, Math.cos(0.05), 0, 0, 0, 1])
  const oneS = new Float32Array([1, 1, 1, 1, 1, 1])
  recordPoseVelocity(inert, prevT, prevR, oneS, currT, currR, oneS, DT)
  requestPoseInertialize(inert, currT, currR, oneS, CLIP_BLEND_SECONDS, null, false)
  const targetT = new Float32Array([1.0, 0, 0, 0, 2.0, 0])
  const targetR = new Float32Array([0, -Math.sin(0.9), 0, -Math.cos(0.9), 0, 0, 0, 1]) // intentionally negative w!
  commitPoseInertializer(inert, targetT, targetR, oneS)

  const evalT = new Float32Array(targetT)
  const evalR = new Float32Array(targetR)
  const evalS = new Float32Array(oneS)
  // At dt = 0: exact C0 match to departure pose `currT/currR`!
  stepPoseInertializer(inert, 0, evalT, evalR, evalS)
  assert.ok(Math.abs(evalT[0] - currT[0]) < 1e-5, `C0 position match at t=0 (got ${evalT[0]} vs ${currT[0]})`)
  const dot0 = Math.abs(evalR[0] * currR[0] + evalR[1] * currR[1] + evalR[2] * currR[2] + evalR[3] * currR[3])
  assert.ok(dot0 > 0.99999, `C0 rotation match at t=0 despite opposite hemisphere target (dot=${dot0.toFixed(6)})`)

  // Sweep through full duration: unit quaternions, finite numbers, bounded frame-to-frame angular step, exact settle.
  let lastQ = evalR.slice(0, 4)
  let maxAngStep = 0
  for (let i = 1; i <= 12; i++) {
    evalT.set(targetT)
    evalR.set(targetR)
    evalS.set(oneS)
    stepPoseInertializer(inert, DT, evalT, evalR, evalS)
    for (let k = 0; k < evalT.length; k++) assert.ok(Number.isFinite(evalT[k]), 'finite inertial T')
    for (let k = 0; k < evalR.length; k++) assert.ok(Number.isFinite(evalR[k]), 'finite inertial R')
    const len = Math.hypot(evalR[0], evalR[1], evalR[2], evalR[3])
    assert.ok(Math.abs(len - 1) < 1e-4, `unit quaternion length preserved (len=${len.toFixed(6)})`)
    const d = Math.min(1, Math.abs(lastQ[0] * evalR[0] + lastQ[1] * evalR[1] + lastQ[2] * evalR[2] + lastQ[3] * evalR[3]))
    const ang = 2 * Math.acos(d)
    if (ang > maxAngStep) maxAngStep = ang
    lastQ = evalR.slice(0, 4)
  }
  assert.equal(inert.active, false, 'inertializer deactivates cleanly after duration')
  assert.ok(maxAngStep < 0.45, `no quaternion flip during inertialized arc (max step ${(maxAngStep * 180 / Math.PI).toFixed(1)} deg)`)

  // 2b. Moving-target C1 continuity: departure velocity `v_src` into a target moving at `v_tgt` (linear + exact SO(3) angular).
  {
    const mInert = createPoseInertializer(1)
    const pT = new Float32Array([0, 0, 0])
    const cT = new Float32Array([0.05, 0, 0]) // srcVelT = +3.0 cells/s along X
    const pR = new Float32Array([0, 0, 0, 1])
    const cR = new Float32Array([0, Math.sin(0.005), 0, Math.cos(0.005)]) // srcVelR = +0.6 rad/s about Y (inside anti-spin clamp)
    const sOne = new Float32Array([1, 1, 1])
    recordPoseVelocity(mInert, pT, pR, sOne, cT, cR, sOne, DT)
    requestPoseInertialize(mInert, cT, cR, sOne, 0.2, null, false)

    // Target starts at x=1.0 moving at -1.0 cells/s and rotated around X by +0.8 rad spinning around Z at +0.7 rad/s.
    const tgtT0 = new Float32Array([1.0, 0, 0])
    const tgtVelT = new Float32Array([-1.0, 0, 0])
    const tgtR0 = new Float32Array([Math.sin(0.4), 0, 0, Math.cos(0.4)])
    const tgtVelR = new Float32Array([0, 0, 0.7])
    const zeroS = new Float32Array([0, 0, 0])
    commitPoseInertializer(mInert, tgtT0, tgtR0, sOne, tgtVelT, tgtVelR, zeroS)

    // After tiny step eps: displayed(eps) must match exact departure velocity on both translation and all 3 SO(3) axes!
    const eps = 1e-4
    const tEps = new Float32Array([tgtT0[0] + tgtVelT[0] * eps, 0, 0])
    const rEps = new Float32Array(tgtR0)
    quatExpPreMul(tgtVelR[0] * eps, tgtVelR[1] * eps, tgtVelR[2] * eps, rEps, 0)
    const sEps = new Float32Array(sOne)
    stepPoseInertializer(mInert, eps, tEps, rEps, sEps)
    const measuredVelX = (tEps[0] - cT[0]) / eps
    assert.ok(Math.abs(measuredVelX - 3.0) < 0.05, `moving-target linear C1 velocity matches srcVel (${measuredVelX.toFixed(3)} vs 3.000)`)
    const angDelta = new Float32Array(3)
    quatLogDelta(rEps, cR, 0, angDelta, 0)
    const wx = angDelta[0] / eps, wy = angDelta[1] / eps, wz = angDelta[2] / eps
    assert.ok(
      Math.hypot(wx - 0, wy - 0.6, wz - 0) < 0.03,
      `moving-target SO(3) C1 angular velocity matches srcVel ([${wx.toFixed(3)}, ${wy.toFixed(3)}, ${wz.toFixed(3)}] vs [0, 0.600, 0])`,
    )
  }

  // 3. Full-character rapid stress torture: interrupt locomotion -> aim -> vault -> carEntry -> stop -> backwards -> jump every 4 frames!
  const inst = createAnimInstance(player)
  const states = [
    { pace: 48, make: () => ({ walking: 1, running: 1, pace: 48, weaponAnim: { tool: 'ak47', ads: false, fireAge: Infinity } }) },
    { pace: 14, make: () => ({ walking: 1, pace: 14, weaponAnim: { tool: 'ak47', ads: true, fireAge: Infinity } }) },
    { pace: 10, make: (f) => ({ vaulting: { t: f * DT, duration: 1.1 } }) },
    { pace: 0, make: (f) => ({ carEntry: { phase: 'open', t: f * DT, duration: 1.37 } }) },
    { pace: 0, make: () => ({ walking: 0, pace: 0 }) },
    { pace: -16, frames: 4, make: () => ({ walking: 1, pace: 16, weaponAnim: { tool: 'sixSeven', ads: false, fireAge: Infinity } }) },
    // Stay aloft past ALOFT_GRACE_SECONDS (0.14 s = 9 frames at 60 Hz) so the graph actually enters `airborne` before interruption.
    { pace: 14, frames: 11, expectAirborne: true, make: () => ({ aloft: true }) },
  ]
  let t = 0
  let zPos = 0
  let prevJoints = null
  let worstJointStep = 0
  let sawAirborne = false
  for (let round = 0; round < 2; round++) {
    for (const s of states) {
      const nFrames = s.frames ?? 4
      for (let f = 0; f < nFrames; f++) {
        zPos -= s.pace * DT
        const res = stepCharacterAnim(inst, { at: [0, 0, zPos], yaw: 0, seed: 1, ...s.make(f) }, [0, 0, 0], t)
        if (s.expectAirborne && res.activeState === 'airborne') sawAirborne = true
        t += DT
        for (let i = 0; i < inst.localR.length; i += 4) {
          const l = Math.hypot(inst.localR[i], inst.localR[i + 1], inst.localR[i + 2], inst.localR[i + 3])
          assert.ok(Number.isFinite(l) && Math.abs(l - 1) < 1e-3, `every bone quaternion finite & unit (len=${l})`)
        }
        for (const v of inst.currJoints) assert.ok(Number.isFinite(v), 'finite currJoints under rapid interruptions')
        const pts = Array.from(player.jointNodes, (n) => worldPos(inst, n))
        if (prevJoints) {
          for (let j = 0; j < pts.length; j++) {
            const d = Math.hypot(pts[j][0] - prevJoints[j][0], pts[j][1] - prevJoints[j][1], pts[j][2] - prevJoints[j][2])
            assert.ok(Number.isFinite(d), 'joint step delta is finite')
            if (d > worstJointStep) worstJointStep = d
          }
        }
        prevJoints = pts
      }
    }
  }
  assert.ok(sawAirborne, 'interruption stress test reached airborne state past aloft grace period')
  assert.ok(worstJointStep > 0.01 && worstJointStep < 2.7, `interrupted transitions stay continuous (worst step ${worstJointStep.toFixed(2)} cells < 2.7)`)

  // Verify authored negative scale (e.g. mirrored GLB X-scale = -1) is preserved through inertialization.
  {
    const inertS = createPoseInertializer(1)
    const srcT = new Float32Array([0, 0, 0]), srcR = new Float32Array([0, 0, 0, 1]), srcS = new Float32Array([-1, 1, 1])
    const tgtT = new Float32Array([1, 0, 0]), tgtR = new Float32Array([0, 0, 0, 1]), tgtS = new Float32Array([-1, 1, 1])
    requestPoseInertialize(inertS, srcT, srcR, srcS, 0.16, null, false)
    commitPoseInertializer(inertS, tgtT, tgtR, tgtS)
    stepPoseInertializer(inertS, 0.04, tgtT, tgtR, tgtS)
    assert.ok(Math.abs(tgtS[0] - (-1)) < 1e-5, `negative authored scale (-1) preserved during inertialization (got ${tgtS[0]})`)
  }
  // Also interrupt with live rifle gunfire recoil and verify finite, unit quaternions and bounded recoil velocity.
  let worstRecoilStep = 0
  for (let f = 0; f < 6; f++) {
    zPos -= 14 * DT
    stepCharacterAnim(inst, { at: [0, 0, zPos], yaw: 0, seed: 1, walking: 1, pace: 14, weaponAnim: { tool: 'ak47', ads: true, fireAge: f * DT, fireSeq: 1 } }, [0, 0, 0], t)
    t += DT
    for (const v of inst.currJoints) assert.ok(Number.isFinite(v), 'finite currJoints during rifle recoil interruption')
    const pts = Array.from(player.jointNodes, (n) => worldPos(inst, n))
    for (let j = 0; j < pts.length; j++) {
      const d = Math.hypot(pts[j][0] - prevJoints[j][0], pts[j][1] - prevJoints[j][1], pts[j][2] - prevJoints[j][2])
      if (d > worstRecoilStep) worstRecoilStep = d
    }
    prevJoints = pts
  }
  assert.ok(worstRecoilStep < 3.0, `gunfire recoil interruption stays bounded (worst step ${worstRecoilStep.toFixed(2)} cells < 3.0)`)
  ok(`inertializer guarantees C0/C1 continuity, hemisphere safety, unit quaternions, and zero NaNs under rapid interruptions (worst step ${worstJointStep.toFixed(2)} cells)`)
}

// ── (d) Knockdown sub-graph never scrubs `getUpProne` backwards during a fall ──
{
  const loco = { gait: 0, aloftFor: 0, backwards: false, prevDown: 0, downPhase: 'none' }
  const gp = player.clipAliases.getUpProne
  assert.notEqual(gp, undefined, 'style-c has getUpProne')

  // Falling phase: `down` rises 0 -> 0.8 (must NOT play `getUpProne` backwards!)
  for (const down of [0.15, 0.35, 0.55, 0.75]) {
    const plan = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 1, down }, null, loco)
    assert.equal(plan.state, 'knockdownFall', `down=${down} rising enters knockdownFall`)
    assert.notEqual(plan.base.clip, gp, `falling (down=${down}) must NOT scrub getUpProne backwards`)
    assert.ok(plan.base.rate > 0, `falling clip plays forward (rate=${plan.base.rate})`)
  }

  // Fully prone hold (`down >= 0.85`): holds frame 0 of `getUpProne`
  const prone = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 1, down: 0.95 }, null, loco)
  assert.equal(prone.state, 'knockdownProne')
  assert.equal(prone.base.clip, gp)
  assert.equal(prone.base.drivenTime, 0)

  // Rising phase: `down` falls 0.8 -> 0.1 -> `getUpProne` scrubs strictly FORWARD (`drivenTime` monotonically increasing)
  let prevDriven = -1
  for (const down of [0.75, 0.55, 0.35, 0.15]) {
    const rise = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 1, down }, null, loco)
    assert.equal(rise.state, 'knockdownRise', `down=${down} falling enters knockdownRise`)
    assert.equal(rise.base.clip, gp)
    assert.ok((rise.base.drivenTime ?? -1) > prevDriven, `getUpProne scrubs strictly forward on recovery (${rise.base.drivenTime} > ${prevDriven})`)
    prevDriven = rise.base.drivenTime
  }

  // Second knockdown mid-recovery (`down` jumps UP from 0.15 -> 0.55 while rising): MUST re-enter `knockdownFall`, never reversing `getUpProne`!
  const reFall = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 1, down: 0.55 }, null, loco)
  assert.equal(reFall.state, 'knockdownFall', 'second knockdown mid-recovery re-enters knockdownFall')
  assert.notEqual(reFall.base.clip, gp, 'second knockdown mid-recovery must NOT scrub getUpProne backwards')
  assert.ok(reFall.base.rate > 0, 'second knockdown plays fall/hit clip forward')

  // Recovered while an override is active: knockdown history must still clear so a later fall enters `knockdownFall`.
  chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 1, down: 0.95 }, null, loco)
  chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 1, down: 0 }, { clip: 'idle' }, loco)
  const freshFall = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 1, down: 0.2 }, null, loco)
  assert.equal(freshFall.state, 'knockdownFall', 'recovery during clip override clears knockdown history')
  assert.notEqual(freshFall.base.clip, gp, 'fresh fall after override recovery must NOT play getUpProne')

  // Verify full animator (`stepCharacterAnim`) ALSO clears knockdown history when recovery happens under a clip override.
  {
    const animInst = createAnimInstance(player)
    stepCharacterAnim(animInst, { at: [0, 0, 0], yaw: 0, seed: 1, down: 0.95 }, [0, 0, 0], 0)
    stepCharacterAnim(animInst, { at: [0, 0, 0], yaw: 0, seed: 1, down: 0 }, [0, 0, 0], DT, { clip: 'idle' })
    const res = stepCharacterAnim(animInst, { at: [0, 0, 0], yaw: 0, seed: 1, down: 0.2 }, [0, 0, 0], 2 * DT)
    assert.equal(res.activeState, 'knockdownFall', 'stepCharacterAnim recovery under override clears knockdown history')
    assert.notEqual(res.activeClipIndex, gp, 'stepCharacterAnim fresh fall after override recovery does not play getUpProne')
  }

  // Recovered: returns to locomotion
  const stand = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 1, down: 0 }, null, loco)
  assert.equal(stand.state, 'locomotion')
  ok('knockdown sub-graph plays fall/hit forward while falling (including mid-recovery re-knockdown & override recovery), holds prone frame 0, and scrubs getUpProne strictly forward on recovery')
}

// ── (e) Graceful crowd distance scaling (no 1-frame pop-out when NPC_DRAW_BUDGET tightens) ──
{
  const wanted = new Float32Array(256)
  // 92 NPCs spread from 100 to 1010 cells (exceeds NPC_DRAW_BUDGET=86, inside MAX_NPC_SLOTS=94)
  for (let i = 0; i < 92; i++) wanted[i] = 100 + i * 10
  let radius = MAX_SKINNED_NPC_DIST
  const radiusHistory = [radius]
  const outerDist = wanted[90] // 1000 cells: would have popped out in 1 frame under old instant-shrink!
  const fadeSamples = []
  for (let f = 0; f < 90; f++) {
    radius = stepCrowdDrawRadius(radius, wanted, 92, 0.5774, DT)
    radiusHistory.push(radius)
    if (outerDist < radius) {
      fadeSamples.push(Math.max(0, Math.min(1, (radius - outerDist) / (0.15 * radius))))
    }
  }
  // Must NOT collapse in a single frame: frame-1 shrink must be bounded.
  const firstStep = radiusHistory[0] - radiusHistory[1]
  assert.ok(firstStep > 0 && firstStep < 60, `drawRadius shrinks smoothly on frame 1 (${firstStep.toFixed(1)} cells, not an instant collapse)`)
  // The outer NPC at 1000 cells must glide through intermediate fade values (0 < fade < 1) before being culled.
  const midFades = fadeSamples.filter((f) => f > 0.05 && f < 0.95)
  assert.ok(midFades.length >= 3, `outer NPC dithers across >= 3 frames before culling (got ${midFades.length} intermediate fade frames)`)
  // Converges smoothly within the 1.5% hysteresis deadband of the 86th+1 budget distance (~960 cells).
  assert.ok(
    Math.abs(radius - wanted[NPC_DRAW_BUDGET]) <= wanted[NPC_DRAW_BUDGET] * 0.02,
    `converges within hysteresis deadband of soft budget distance (got ${radius.toFixed(1)} vs ${wanted[NPC_DRAW_BUDGET]})`,
  )

  // Sudden large burst (180 NPCs): hardCap at MAX_NPC_SLOTS prevents slot overflow immediately, then eases to NPC_DRAW_BUDGET.
  for (let i = 0; i < 180; i++) wanted[i] = 80 + i * 5
  const afterBurst1 = stepCrowdDrawRadius(MAX_SKINNED_NPC_DIST, wanted, 180, 0.5774, DT)
  assert.ok(afterBurst1 <= wanted[MAX_NPC_SLOTS] + 1e-4, `burst caps at MAX_NPC_SLOTS (${afterBurst1} <= ${wanted[MAX_NPC_SLOTS]})`)
  assert.ok(afterBurst1 > wanted[NPC_DRAW_BUDGET], `burst retains spare headroom above NPC_DRAW_BUDGET for smooth fade-out (${afterBurst1} > ${wanted[NPC_DRAW_BUDGET]})`)

  // Distance tie straddling MAX_NPC_SLOTS: hard cutoff must exclude the tied distance (500) so nearer NPCs keep slots.
  const tiedWanted = new Float32Array(256)
  for (let i = 0; i < 85; i++) tiedWanted[i] = 300 + i
  for (let i = 0; i < 9; i++) tiedWanted[85 + i] = 500
  tiedWanted[94] = 150
  const tiedR = stepCrowdDrawRadius(1200, tiedWanted, 95, 0.55, DT)
  assert.ok(tiedR <= 500, `hard cutoff excludes tied distance straddling MAX_NPC_SLOTS (r=${tiedR.toFixed(1)} <= 500)`)

  // Narrowing projection cutoff (e.g. slight FOV widen inside 1.5% deadband) must take effect immediately.
  const fovR0 = stepCrowdDrawRadius(1200, wanted, 0, Math.tan((45 * Math.PI) / 180), DT)
  const fovR1 = stepCrowdDrawRadius(fovR0, wanted, 0, Math.tan((45.25 * Math.PI) / 180), DT)
  assert.ok(fovR1 < fovR0, `tighter projection cutoff bypasses crowd deadband (${fovR1.toFixed(2)} < ${fovR0.toFixed(2)})`)
  ok(`graceful crowd radius scaling shrinks smoothly (${firstStep.toFixed(1)} cells/frame, ${midFades.length} fade frames) and enforces MAX_NPC_SLOTS on bursts`)
}

// ── (f) Real skeletal mesh LOD builder, LOD tier hysteresis, and 60 Hz root-only stepping ──
{
  // Hysteresis check: player always LOD 0; NPCs never flicker at boundary.
  assert.equal(selectCharacterLod(900, 0, true), 0, 'player stays LOD 0 at any distance')
  assert.equal(selectCharacterLod(CHAR_LOD1_DIST, 0, false), 0, 'LOD 0 holds across nominal LOD1 threshold inside hysteresis')
  assert.equal(selectCharacterLod(CHAR_LOD1_DIST + CHAR_LOD_HYST + 1, 0, false), 1, 'steps up to LOD 1 past hysteresis')
  assert.equal(selectCharacterLod(CHAR_LOD1_DIST, 1, false), 1, 'LOD 1 holds back across nominal LOD1 threshold')
  assert.equal(selectCharacterLod(CHAR_LOD1_DIST - CHAR_LOD_HYST - 1, 1, false), 0, 'returns to LOD 0 below hysteresis')
  assert.equal(selectCharacterLod(CHAR_LOD2_DIST + CHAR_LOD_HYST + 1, 1, false), 2, 'steps up to LOD 2 past hysteresis')
  assert.equal(selectCharacterLod(CHAR_LOD2_DIST, 2, false), 2, 'LOD 2 holds across nominal LOD2 threshold')
  assert.equal(selectCharacterLod(CHAR_LOD2_DIST - CHAR_LOD_HYST - 1, 2, false), 1, 'returns to LOD 1 below hysteresis')

  // Build skeletal LOD 2 indices across every shipped pack that has no levels of its own, and verify geometry integrity, reduction, and speed.
  let totalFull = 0
  let totalLod = 0
  let worstMs = 0, built = 0
  for (const asset of raw) {
    // A pack with lighter levels of its own is drawn from those (characters.ts builds none for it): character-dress.mjs reads them.
    if (asset.levels?.length) continue
    built++
    const t0 = performance.now()
    const lod = buildSkeletalLodIndices(asset)
    const ms = performance.now() - t0
    if (ms > worstMs) worstMs = ms
    assert.ok(lod !== null, `${asset.name}: built skeletal LOD (${asset.triangleCount} tris)`)
    assert.equal(lod.indices.length % 3, 0, `${asset.name}: LOD index count divisible by 3`)
    assert.equal(lod.triangleCount, lod.indices.length / 3)
    assert.ok(
      lod.triangleCount < asset.triangleCount * 0.88 && lod.triangleCount >= asset.triangleCount * 0.2,
      `${asset.name}: LOD reduced ${asset.triangleCount} -> ${lod.triangleCount} tris`,
    )
    let minY = Infinity, maxY = -Infinity
    for (let i = 0; i < lod.indices.length; i += 3) {
      const a = lod.indices[i], b = lod.indices[i + 1], c = lod.indices[i + 2]
      assert.ok(a < asset.vertexCount && b < asset.vertexCount && c < asset.vertexCount, `${asset.name}: valid vertex index`)
      assert.ok(a !== b && b !== c && a !== c, `${asset.name}: non-degenerate LOD triangle`)
      for (const v of [a, b, c]) {
        const y = asset.staticVertices[v * CHR_STATIC_FLOATS + 1]
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
    assert.ok(maxY > minY, `${asset.name}: LOD preserves silhouette height`)
    let primSum = 0
    for (const pr of lod.primitives) primSum += pr.indexCount
    assert.equal(primSum, lod.indices.length, `${asset.name}: LOD primitives cover all indices`)
    totalFull += asset.triangleCount
    totalLod += lod.triangleCount
  }
  const reductionPct = ((1 - totalLod / totalFull) * 100).toFixed(1)

  // Verify stepCharacterRootOnly updates root model & TAA prevModel smoothly, rebuilds p.handR, shares ADS facing,
  // integrates slope grade, advances BOTH base & upper clip clocks, and does NOT inflate recorded pose velocity.
  const inst = createAnimInstance(player, crowdVariety(42, player.name))
  const handR = new Float32Array(12)
  const armedWalk = (z, y = 0, yaw = 0) => ({
    at: [0, y, z],
    yaw,
    seed: 42,
    walking: 1,
    pace: 14.5,
    handR,
    weaponAnim: { tool: 'ak47', ads: true, fireAge: Infinity },
  })
  stepCharacterAnim(inst, armedWalk(0, 0, 0), [0, 0, 0], 0, null, 2)
  const hand0 = [handR[9], handR[10], handR[11]]
  const time0 = inst.activeTime
  const upperTime0 = inst.upperTime
  for (let f = 1; f <= 3; f++) {
    stepCharacterRootOnly(inst, armedWalk(-f * 0.5, f * 0.2, 0.4), [0, 0, 0], f * DT)
  }
  assert.equal(inst.prevModel[14], -1.0, 'root-only step preserves prevModel Z for TAA')
  assert.equal(inst.model[14], -1.5, 'root-only step updates model Z at 60 Hz')
  assert.ok(Math.abs(inst.facing - 0.4) < 1e-6, 'root-only step shares ADS snap facing rule')
  assert.ok(inst.grade > 0.01, `root-only step integrates uphill grade across skipped frames (grade=${inst.grade})`)
  const handMove = Math.hypot(handR[9] - hand0[0], handR[10] - hand0[1], handR[11] - hand0[2])
  assert.ok(handMove > 1.2, `root-only step rebuilds p.handR world origin with root motion (${handMove.toFixed(2)} cells)`)
  assert.notEqual(inst.activeTime, time0, 'root-only step advances activeTime smoothly')
  assert.notEqual(inst.upperTime, upperTime0, 'root-only step advances upperTime smoothly')
  // Told to aim behind itself, a body comes round over a few frames (#2590); once round, it keeps to the aim to the frame.
  {
    const turn = createAnimInstance(player, crowdVariety(42, player.name))
    const stand = (yaw, ads) => ({ at: [0, 0, 0], yaw, seed: 42, handR, weaponAnim: { tool: 'ak47', ads, fireAge: Infinity } })
    for (let f = 0; f < 4; f++) stepCharacterAnim(turn, stand(0, false), [0, 0, 0], f * DT, null, 2)
    let was = turn.facing, most = 0, t = 4 * DT
    const wrap = (a) => a - Math.round(a / (2 * Math.PI)) * 2 * Math.PI
    for (let f = 0; f < 18; f++, t += DT) {
      stepCharacterAnim(turn, stand(3, true), [0, 0, 0], t, null, 2)
      most = Math.max(most, Math.abs(wrap(turn.facing - was)))
      was = turn.facing
      if (f === 5) assert.ok(Math.abs(wrap(turn.facing - 3)) < 0.35, `a tenth of a second on, most of the turn is done (${turn.facing.toFixed(2)})`)
    }
    assert.ok(most < 1.2, `the turn to the aim is no snap (${most.toFixed(2)} rad in one frame)`)
    assert.ok(Math.abs(wrap(turn.facing - 3)) < 1e-6, 'and it ends on the aim')
    stepCharacterAnim(turn, stand(2.2, true), [0, 0, 0], t, null, 2)
    assert.ok(Math.abs(wrap(turn.facing - 2.2)) < 1e-6, 'an aim it already has is followed to the frame')
  }
  // Verify standing-loop wrap on a root-only frame increments cycles and updates cadence.
  {
    const standInst = createAnimInstance(player, crowdVariety(77, player.name))
    stepCharacterAnim(standInst, { at: [0, 0, 0], yaw: 0, seed: 77 }, [0, 0, 0], 0, null, 1)
    const idleClip = player.clips[standInst.activeClip]
    standInst.activeTime = idleClip.duration - 0.005
    const cyclesBefore = standInst.cycles
    stepCharacterRootOnly(standInst, { at: [0, 0, 0], yaw: 0, seed: 77 }, [0, 0, 0], DT)
    assert.equal(standInst.cycles, cyclesBefore + 1, 'root-only wrap increments standing loop cycles')
  }
  // Verify hasGroundChangedForLod detects a dynamic ground step beneath a standing tier-1 character,
  // and hasPendingTeleport flags >30-cell teleports before a hold frame can swallow them.
  {
    const gInst = createAnimInstance(player, crowdVariety(78, player.name))
    stepCharacterAnim(gInst, { at: [0, 0, 0], yaw: 0, seed: 78, footGroundL: 0, footGroundR: 0 }, [0, 0, 0], 0, null, 1)
    assert.equal(hasGroundChangedForLod(gInst, { at: [0, 0, 0], yaw: 0, seed: 78, footGroundL: 0, footGroundR: 0 }), false)
    assert.equal(hasGroundChangedForLod(gInst, { at: [0, 0, 0], yaw: 0, seed: 78, footGroundL: 1.0, footGroundR: 0 }), true)
    assert.equal(hasPendingTeleport(gInst, { at: [0, 0, 1], yaw: 0, seed: 78 }), false)
    assert.equal(hasPendingTeleport(gInst, { at: [0, 0, 40], yaw: 0, seed: 78 }), true)
  }
  // Next full eval after 3 hold frames (total elapsed = 4 * DT): compare recorded velocity magnitude against a 60 Hz baseline.
  stepCharacterAnim(inst, armedWalk(-2.0, 0.8, 0.4), [0, 0, 0], 4 * DT, null, 2)
  const refInst = createAnimInstance(player, crowdVariety(42, player.name))
  for (let f = 0; f <= 4; f++) stepCharacterAnim(refInst, armedWalk(-f * 0.5, f * 0.2, f === 0 ? 0 : 0.4), [0, 0, 0], f * DT, null, 2)
  let maxLodVel = 0, maxRefVel = 0
  for (let i = 0; i < inst.inertializer.lastVelR.length; i++) {
    maxLodVel = Math.max(maxLodVel, Math.abs(inst.inertializer.lastVelR[i]))
    maxRefVel = Math.max(maxRefVel, Math.abs(refInst.inertializer.lastVelR[i]))
  }
  assert.ok(maxLodVel <= Math.max(maxRefVel * 1.6, 0.5), `LOD hold frames do not inflate pose velocity (${maxLodVel.toFixed(2)} vs 60Hz ref ${maxRefVel.toFixed(2)})`)

  // Verify UV seam (u=0 vs u=1 vs u=1.999 vs u=2), material boundary (mat 0 vs mat 128), and overlapping-primitive range safety in buildSkeletalLodIndices.
  {
    const W = 24, H = 24
    const nVerts = 5 + W * H
    const uvVerts = new Float32Array(nVerts * CHR_STATIC_FLOATS)
    const uvJoints = new Uint16Array(nVerts * 4)
    const uvWeights = new Uint16Array(nVerts * 4)
    for (let v = 0; v < nVerts; v++) uvWeights[v * 4] = 65535
    // Coincident vertices at (0,0,0): v0 (u=0, mat 0), v1 (u=1, mat 0), v2 (u=2, mat 0), v3 (u=0, mat 128), v4 (u=1.999, mat 0).
    const setVert = (v, u) => {
      const o = v * CHR_STATIC_FLOATS
      uvVerts[o] = 0; uvVerts[o + 1] = 0; uvVerts[o + 2] = 0
      uvVerts[o + 10] = u; uvVerts[o + 11] = 0.5
    }
    setVert(0, 0.0)
    setVert(1, 1.0)
    setVert(2, 2.0)
    setVert(3, 0.0)
    setVert(4, 1.999)
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const v = 5 + y * W + x
        const o = v * CHR_STATIC_FLOATS
        uvVerts[o] = (x / (W - 1)) * 6
        uvVerts[o + 1] = (y / (H - 1)) * 17.6
        uvVerts[o + 2] = 0
        uvVerts[o + 10] = 0.1 + 0.8 * (x / (W - 1))
        uvVerts[o + 11] = 0.1 + 0.8 * (y / (H - 1))
      }
    }
    const idxMat0 = [0, 1, 2, 2, 4, 5 + W + 1]
    for (let y = 0; y < H - 1; y++) {
      for (let x = 0; x < W - 1; x++) {
        const a = 5 + y * W + x
        const b = a + 1
        const c = a + W
        const d = c + 1
        idxMat0.push(a, b, c, b, d, c)
      }
    }
    const idxMat128 = [3, 5 + W + 2, 5 + W + 3]
    const fullIdx = Uint32Array.from([...idxMat0, ...idxMat128])
    const seamAsset = {
      ...raw[0],
      vertexCount: nVerts,
      triangleCount: fullIdx.length / 3,
      staticVertices: uvVerts,
      skinJoints: uvJoints,
      skinWeights: uvWeights,
      indices: fullIdx,
      primitives: [
        { firstIndex: 0, indexCount: idxMat0.length, materialIndex: 0 },
        { firstIndex: idxMat0.length, indexCount: idxMat128.length, materialIndex: 128 },
      ],
    }
    const seamLod = buildSkeletalLodIndices(seamAsset)
    assert.ok(seamLod !== null, 'built LOD on synthetic seam/material mesh')
    assert.equal(seamLod.indices[0], 0, 'u=0 seam vertex preserved')
    assert.equal(seamLod.indices[1], 1, 'u=1 seam vertex not welded onto u=0')
    assert.equal(seamLod.indices[2], 2, 'u=2 tile seam vertex not welded onto u=0')
    assert.equal(seamLod.indices[3], 2, 'u=2 preserved in tile-boundary triangle')
    assert.equal(seamLod.indices[4], 4, 'u=1.999 not welded onto u=2.0 across tile boundary')
    const prim128 = seamLod.primitives.find((p) => p.materialIndex === 128)
    assert.ok(prim128, 'material 128 primitive preserved')
    assert.equal(seamLod.indices[prim128.firstIndex], 3, 'material 128 vertex not welded onto material 0')
    // Overlapping primitive ranges must never exceed the emitted index buffer length.
    const overlapAsset = {
      ...seamAsset,
      primitives: [
        { firstIndex: 0, indexCount: idxMat0.length, materialIndex: 0 },
        { firstIndex: 0, indexCount: idxMat0.length, materialIndex: 1 },
      ],
    }
    const overlapLod = buildSkeletalLodIndices(overlapAsset)
    if (overlapLod) {
      for (const p of overlapLod.primitives) {
        assert.ok(p.firstIndex + p.indexCount <= overlapLod.indices.length, 'overlapping primitive ranges stay within LOD buffer')
      }
    }
  }
  ok(`skeletal mesh LODs built for ${built} packs, ${raw.length - built} with their own (${reductionPct}% triangle reduction, worst ${worstMs.toFixed(1)} ms), UV/material seams, LOD hysteresis & 60 Hz root-only stepping verified`)
}

// ── (g) Open-world animation graph: airborne -> falling -> landing, crouch, living street states, melee & idle fidgets ──
{
  const resident = byName.get('resident-01-tech-founder')
  assert.ok(resident, 'resident-01-tech-founder ships')

  // 1. All 13 new open-world clips resolve on style-c, borrow cleanly onto street residents, and never pollute the emote wheel.
  for (const slot of ['crouch', 'crouchWalk', 'fall', 'land', 'cower', 'startle', 'film', 'yell', 'hitUnarmed', 'idleFidget1', 'idleFidget2']) {
    assert.notEqual(player.clipAliases[slot], undefined, `style-c resolves ${slot}`)
    assert.notEqual(resident.clipAliases[slot], undefined, `resident-01 borrows ${slot}`)
  }
  for (const slot of ['strike', 'kick']) {
    assert.notEqual(player.clipAliases[slot], undefined, `style-c resolves combat slot ${slot}`)
  }
  const wheelEmotes = learnEmotes(player.clips).map((e) => e.name)
  for (const nonEmote of ['crouch idle', 'crouch walk', 'soft landing', 'cower', 'startle', 'film phone', 'yell confront', 'unarmed hit', 'melee punch', 'front kick', 'idle look around', 'idle stretch', 'fall loop', 'jet hover', 'jet cruise']) {
    assert.ok(!wheelEmotes.includes(nonEmote), `gameplay clip "${nonEmote}" stays off the emote wheel`)
  }

  // A lit jetpack hangs its wearer from it, draws them out at cruise and lets them fall when it goes out; a rig without
  // those clips takes them from the donor.
  for (const rig of [player, resident]) {
    const inst = createAnimInstance(rig), named = (slot) => rig.clipAliases[slot], seen = []
    let t = 0
    for (let f = 0; f <= 120; f++, t += DT) {
      const jet = f < 40 ? 0 : f < 80 ? 0.9 : undefined
      const res = stepCharacterAnim(inst, { at: [0, 300, -f], yaw: 0, seed: 3, walking: 0, aloft: true, jet }, [0, 0, 0], t)
      if (f === 39 || f === 79 || f === 120) seen.push([res.activeState, res.activeClipIndex])
    }
    assert.notEqual(named('jetHover'), undefined, `${rig.name} has the hover`)
    assert.deepEqual(seen.slice(0, 2), [['jet', named('jetHover')], ['jet', named('jetCruise')]], `${rig.name}: lit, then at cruise`)
    assert.notEqual(seen[2][0], 'jet', `${rig.name}: out, it is no longer flown`)
  }

  // 2. Airborne -> sustained freefall loop -> weighty landing -> running landing beat -> sprint interrupt without replay.
  {
    const inst = createAnimInstance(player)
    let t = 0
    // Grounded frame 0
    stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 3, walking: 0, aloft: false }, [0, 0, 0], t)
    // Stay aloft rising/apex (dy >= 0) so initial hop plays Jump, then prolong past jumpSpan into Fall Loop
    let sawAirborne = false, sawFalling = false
    for (let f = 1; f <= 70; f++) {
      t += DT
      const y = f < 25 ? f * 0.15 : 3.75 - (f - 25) * 0.05
      const res = stepCharacterAnim(inst, { at: [0, y, 0], yaw: 0, seed: 3, walking: 0, aloft: true }, [0, 0, 0], t)
      if (res.activeState === 'airborne' && res.activeClipIndex === player.clipAliases.jump) sawAirborne = true
      if (res.activeState === 'falling' && res.activeClipIndex === player.clipAliases.fall) sawFalling = true
    }
    assert.ok(sawAirborne, 'initial upward jump enters airborne Jump')
    assert.ok(sawFalling, 'prolonged aloft transitions into looping Fall Loop')
    // Touchdown while holding sprint (45 cells/s) keeps Run on base legs (zero skating) + layers Soft Landing upper brace + pelvis dip,
    // then finishes cleanly without replaying landing when stopping right after.
    const rig = limbRigFor(player)
    const worldPt = (ci, nodeIdx) => {
      const m = ci.model, w = ci.worldMats, o = nodeIdx * 16
      const lx = w[o + 12], ly = w[o + 13], lz = w[o + 14]
      return [
        m[0] * lx + m[4] * ly + m[8] * lz + m[12],
        m[1] * lx + m[5] * ly + m[9] * lz + m[13],
        m[2] * lx + m[6] * ly + m[10] * lz + m[14],
      ]
    }
    let upperBraceFrames = 0
    let prevAnkleL = null, prevAnkleR = null
    let slowerAnkleSum = 0, slowerAnkleN = 0
    for (let f = 0; f < 22; f++) {
      t += DT
      const res = stepCharacterAnim(inst, { at: [0, 0, -f * 0.75], yaw: 0, seed: 3, walking: 1, running: 1, pace: 45, aloft: false }, [0, 0, 0], t)
      assert.equal(res.activeState, 'locomotion', 'sprinting landing stays on locomotion legs (no stationary squat skate)')
      if (res.upperClipName === player.clips[player.clipAliases.land].name) upperBraceFrames++
      const aL = worldPt(inst, rig.legL[2]), aR = worldPt(inst, rig.legR[2])
      if (prevAnkleL && prevAnkleR && f >= 1 && f <= 13) {
        const vL = Math.hypot(aL[0] - prevAnkleL[0], aL[2] - prevAnkleL[2]) / DT
        const vR = Math.hypot(aR[0] - prevAnkleR[0], aR[2] - prevAnkleR[2]) / DT
        slowerAnkleSum += Math.min(vL, vR)
        slowerAnkleN++
      }
      prevAnkleL = aL; prevAnkleR = aR
    }
    const meanSlowerAnkleSpeed = slowerAnkleSum / Math.max(1, slowerAnkleN)
    assert.ok(upperBraceFrames >= 8 && upperBraceFrames <= 16, `sprinting landing layers crisp Soft Landing upper brace (got ${upperBraceFrames} frames)`)
    assert.ok(meanSlowerAnkleSpeed < 24, `sprinting landing does not skate ankles across the ground (mean slower ankle ${meanSlowerAnkleSpeed.toFixed(1)} cells/s vs 42 cells/s skating)`)
    t += DT
    const stopAfterSprint = stepCharacterAnim(inst, { at: [0, 0, -16.5], yaw: 0, seed: 3, walking: 0, pace: 0, aloft: false }, [0, 0, 0], t)
    assert.equal(stopAfterSprint.activeState, 'locomotion', 'stopping after sprinting landing never replays full-body landing')

    // Real parabolic flat-ground jump (vy0 = 38 cells/s, g = 98 cells/s^2, ~0.78 s airtime) plays Jump -> Soft Landing with ZERO Fall Loop flash
    const flatJumpInst = createAnimInstance(player)
    let ft = 0, fy = 0, fvy = 38
    stepCharacterAnim(flatJumpInst, { at: [0, 0, 0], yaw: 0, seed: 4, aloft: false }, [0, 0, 0], ft)
    let flatSawJump = false, flatSawFall = false
    for (let f = 1; f <= 52; f++) {
      ft += DT
      fy += fvy * DT
      fvy -= 98 * DT
      const aloft = fy > 0
      const res = stepCharacterAnim(flatJumpInst, { at: [0, Math.max(0, fy), 0], yaw: 0, seed: 4, aloft }, [0, 0, 0], ft)
      if (aloft) {
        if (res.activeState === 'airborne') flatSawJump = true
        if (res.activeState === 'falling') flatSawFall = true
      } else {
        assert.equal(res.activeState, 'landing', 'real 0.78 s flat-ground jump triggers Soft Landing on touchdown')
        break
      }
    }
    assert.ok(flatSawJump, 'real flat-ground jump plays Jump')
    assert.equal(flatSawFall, false, 'real flat-ground jump never flashes Fall Loop right before landing')

    // Walking off a ledge (rapid downward drop velY < -18 cells/s) enters Fall Loop directly past grace without 0.67 s of upward Jump
    const dropInst = createAnimInstance(player)
    let dtSec = 0, dropY = 60
    stepCharacterAnim(dropInst, { at: [0, dropY, 0], yaw: 0, seed: 5, aloft: false }, [0, 0, 0], dtSec)
    let dropEnteredFallAt = -1
    for (let f = 1; f <= 18; f++) {
      dtSec += DT
      dropY -= 0.7 // -42 cells/s downward drop
      const res = stepCharacterAnim(dropInst, { at: [0, dropY, 0], yaw: 0, seed: 5, aloft: true }, [0, 0, 0], dtSec)
      if (res.activeState === 'falling') { dropEnteredFallAt = dtSec; break }
    }
    assert.ok(dropEnteredFallAt > 0 && dropEnteredFallAt <= 0.25, `rapid ledge drop enters Fall Loop promptly (${dropEnteredFallAt.toFixed(2)}s)`)

    // Teleporting while airborne resets continuous airtime so destination does not immediately fall or trigger landing.
    const tpInst = createAnimInstance(player)
    let tpT = 0
    stepCharacterAnim(tpInst, { at: [0, 0, 0], yaw: 0, seed: 3, aloft: false }, [0, 0, 0], tpT)
    for (let f = 1; f <= 60; f++) {
      tpT += DT
      stepCharacterAnim(tpInst, { at: [0, 10, 0], yaw: 0, seed: 3, aloft: true }, [0, 0, 0], tpT)
    }
    assert.ok(tpInst.loco.aloftFor > 0.8, 'pre-teleport airborne accumulated airtime')
    tpT += DT
    const tpAir = stepCharacterAnim(tpInst, { at: [500, 10, 500], yaw: 0, seed: 3, aloft: true }, [0, 0, 0], tpT)
    assert.equal(tpInst.loco.aloftFor, 0, 'teleport while airborne resets accumulated aloftFor')
    assert.notEqual(tpAir.activeState, 'falling', 'teleport while airborne does not immediately enter falling')
    tpT += DT
    const tpLand = stepCharacterAnim(tpInst, { at: [500, 10, 500], yaw: 0, seed: 3, aloft: false }, [0, 0, 0], tpT)
    assert.notEqual(tpLand.activeState, 'landing', 'landing right after airborne teleport does not trigger stale drop landing')
  }

  // 3. Crouch idle & crouch walk + Living street reactive states (cower, startle, filming standing & walking, yell, unarmed hit, melee).
  {
    const cIdle = chooseClipPlanForPerson(resident, { at: [0, 0, 0], yaw: 0, seed: 5, crouching: true, walking: 0 })
    assert.equal(cIdle.base.clip, resident.clipAliases.crouch, 'crouching stationary selects Crouch Idle')
    const cWalk = chooseClipPlanForPerson(resident, { at: [0, 0, 0], yaw: 0, seed: 5, crouching: true, walking: 1, pace: 10 })
    assert.equal(cWalk.base.clip, resident.clipAliases.crouchWalk, 'crouching moving selects Crouch Walk')

    const cower = chooseClipPlanForPerson(resident, { at: [0, 0, 0], yaw: 0, seed: 5, move: { move: NAMED.duck, t: 0.4 } })
    assert.equal(cower.state, 'cower')
    assert.equal(cower.base.clip, resident.clipAliases.cower, 'sheltering NAMED.duck plays Cower loop')

    const yell = chooseClipPlanForPerson(resident, { at: [0, 0, 0], yaw: 0, seed: 5, move: { move: NAMED.yell, t: 0.5 } })
    assert.equal(yell.state, 'namedPose')
    assert.equal(yell.base.clip, resident.clipAliases.yell, 'angry bystander NAMED.yell plays Yell Confront')

    const filmStand = chooseClipPlanForPerson(resident, { at: [0, 0, 0], yaw: 0, seed: 5, filming: 0.9, walking: 0 })
    assert.equal(filmStand.state, 'filming')
    assert.equal(filmStand.base.clip, resident.clipAliases.film, 'standing bystander filming plays Film Phone')

    const filmWalk = chooseClipPlanForPerson(resident, { at: [0, 0, 0], yaw: 0, seed: 5, filming: 0.9, walking: 0.6, pace: 12 })
    assert.equal(filmWalk.state, 'locomotion')
    assert.equal(filmWalk.base.clip, resident.clipAliases.walk, 'walking bystander filming keeps walking legs')
    assert.equal(filmWalk.upper?.clip, resident.clipAliases.film, 'walking bystander filming layers Film Phone on upper body')

    const startle = chooseClipPlanForPerson(resident, { at: [0, 0, 0], yaw: 0, seed: 5, flinch: 0.7, walking: 0 })
    assert.equal(startle.state, 'startle')
    assert.equal(startle.base.clip, resident.clipAliases.startle, 'startled stationary NPC plays Startle')

    const flee = chooseClipPlanForPerson(resident, { at: [0, 0, 0], yaw: 0, seed: 5, flinch: 0.7, walking: 1, running: 1, pace: 32 })
    assert.equal(flee.state, 'locomotion', 'fleeing/evading NPC keeps responsive running legs')
    assert.equal(flee.upper?.clip, resident.clipAliases.startle, 'evading NPC layers Startle upper-body flinch over running legs')

    // Harmless pass: glance without flinch keeps calm locomotion and turns the skinned head bone toward the car
    const calmPass = chooseClipPlanForPerson(resident, { at: [0, 0, 0], yaw: 0, seed: 5, flinch: 0, glance: 0.5, walking: 0 })
    assert.equal(calmPass.state, 'locomotion')
    assert.equal(calmPass.upper, null, 'harmless pass does not raise defensive flinch arms')
    const glanceInst = createAnimInstance(resident)
    stepCharacterAnim(glanceInst, { at: [0, 0, 0], yaw: 0, seed: 5, glance: 0 }, [0, 0, 0], 0)
    for (let f = 1; f <= 12; f++) stepCharacterAnim(glanceInst, { at: [0, 0, 0], yaw: 0, seed: 5, glance: 0.6 }, [0, 0, 0], f * DT)
    assert.ok(glanceInst.glanceYaw > 0.35, `skinned character smoothly applies p.glance head turn (got ${glanceInst.glanceYaw.toFixed(2)} rad)`)

    // Car-yield pre-impact flinch mapping using real evaluateRollingCarYield (#1812):
    // 1. Slow passing car (1.5 m/s = 15 cells/s) at safe side gaps 1.2..2.8 m must NEVER startle calm waiting walkers
    for (const gapCells of [12, 18, 24, 28]) {
      const car = { id: 1, cx: 0, cy: 0, cz: 0, mx: 0, mz: 1, travelSign: 1, hl: 22, hw: 9.5, speed: 15 }
      const pedX = car.hw + 3 + gapCells
      const cy = evaluateRollingCarYield(pedX, 0, 2, -5, 0, 3, [car])
      assert.equal(carYieldFlinch(cy), 0, `slow 1.5 m/s car at ${(gapCells / 10).toFixed(1)} m side gap does not startle waiting walker`)
    }
    // 2. Brisk car (3.5 m/s = 35 cells/s) directly in pedestrian's path -> step evade with defensive Startle flinch
    {
      const car = { id: 2, cx: 0, cy: 0, cz: 0, mx: 0, mz: 1, travelSign: 1, hl: 22, hw: 9.5, speed: 35 }
      const cy = evaluateRollingCarYield(3, 0, 32, 0, 0, 3, [car])
      assert.equal(cy?.action, 'step')
      assert.ok(carYieldFlinch(cy) > 0.5, `brisk oncoming car in path triggers defensive flinch (got ${carYieldFlinch(cy).toFixed(2)})`)
    }
    // 3. Fast close-shave wait (< 0.4 m side gap, 3.6 m/s) flinches mildly; null returns 0
    assert.ok(carYieldFlinch({ action: 'wait', urgency: 0.95, sideGap: 2, speed: 36 }) > 0.25, 'fast close-shave wait triggers mild flinch')
    assert.equal(carYieldFlinch(null), 0, 'no carYield produces zero flinch')

    // Sustained flinch must NEVER freeze standing Startle or shelter/flee runner arms past the clip burst
    {
      const stStand = createAnimInstance(resident)
      let stT = 0, sawStartleStand = false, exitedStartleStand = false
      for (let f = 0; f < 240; f++) {
        const res = stepCharacterAnim(stStand, { at: [0, 0, 0], yaw: 0, seed: 5, flinch: 0.7, walking: 0 }, [0, 0, 0], stT)
        if (res.activeState === 'startle') sawStartleStand = true
        else if (sawStartleStand && res.activeState === 'locomotion') { exitedStartleStand = true; break }
        stT += DT
      }
      assert.ok(sawStartleStand && exitedStartleStand, 'standing Startle finishes cleanly instead of freezing on its last frame')

      // The fright is over halfway through the clip: its own recovery plays on, once, and walking on cuts it short softly.
      const dur = resident.clips[resident.clipAliases.startle].duration
      for (const walksOn of [false, true]) {
        const inst = createAnimInstance(resident)
        let out = NaN, again = 0
        for (let f = 0; f < 240; f++) {
          const t = f * DT, p = { at: [0, 0, 0], yaw: 0, seed: 5, flinch: t < 0.9 ? 0.5 : 0, walking: walksOn && t > 1.2 ? 1 : 0, pace: 14 }
          const state = stepCharacterAnim(inst, p, [0, 0, 0], t).activeState
          if (Number.isNaN(out) && t > 0.5 && state !== 'startle') { out = t; if (walksOn) assert.ok(inst.inertializer.duration >= 0.35, `walking on out of a brace blends over ${inst.inertializer.duration} s`) }
          else if (!Number.isNaN(out) && state === 'startle') again++
        }
        assert.ok(walksOn ? Math.abs(out - 1.2) < 0.1 : Math.abs(out - dur) < 0.1, `the brace ends at ${out.toFixed(2)} s of ${dur.toFixed(2)}${walksOn ? ', walking on at 1.2' : ''}`)
        assert.equal(again, 0, 'and does not start again')
      }

      const stRun = createAnimInstance(resident)
      let rt = 0, sawUpperStartle = false, clearedUpperStartle = false
      for (let f = 0; f < 160; f++) {
        const res = stepCharacterAnim(stRun, { at: [0, 0, -f * 0.5], yaw: 0, seed: 5, flinch: 0.7, walking: 1, running: 1, pace: 32 }, [0, 0, 0], rt)
        if (res.upperClipName === resident.clips[resident.clipAliases.startle].name) sawUpperStartle = true
        else if (sawUpperStartle && res.upperClipName === null) { clearedUpperStartle = true; break }
        rt += DT
      }
      assert.ok(sawUpperStartle && clearedUpperStartle, 'running Startle upper burst returns cleanly to normal running arms instead of freezing')
    }

    // Impact force differentiation (#1812, #1131):
    // - Light shove (`force < 55` or omitted) keeps locomotion + directional spine reel without flinging hands up.
    // - Heavy non-knockdown blow (`force >= 55`) plays Unarmed Hit full-body standing or upper-body while moving.
    const lightShove = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 5, struck: { t: 0.15, way: [0, 0, 1], force: 32 }, walking: 0 })
    assert.equal(lightShove.state, 'locomotion', 'light shove stays on locomotion + directional spine reel (#1131)')
    assert.equal(lightShove.upper, null)
    const heavyHitStand = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 5, struck: { t: 0.15, way: [0, 0, 1], force: 70 }, walking: 0 })
    assert.equal(heavyHitStand.state, 'struck')
    assert.equal(heavyHitStand.base.clip, player.clipAliases.hitUnarmed, 'heavy unarmed hit standing enters struck Unarmed Hit')
    const heavyHitMove = chooseClipPlanForPerson(player, {
      at: [0, 0, 0], yaw: 0, seed: 5, own: true,
      struck: { t: 0.15, way: [0, 0, 1], force: 70 },
      walking: 1, pace: 14.5,
      footMotion: { requested: 14.5, measured: 14.5 },
      weaponAnim: { tool: 'sixSeven', ads: false, fireAge: Infinity },
    })
    assert.equal(heavyHitMove.state, 'locomotion', 'heavy hit while moving preserves responsive legs')
    assert.equal(heavyHitMove.upper?.clip, player.clipAliases.hitUnarmed, 'heavy hit while moving with low-carried pistol layers Unarmed Hit instead of low-carry Idle')

    // Knockback slide from a heavy blow while standing (requested=0, physics walking=0.45) stays in full-body struck instead of snapping to Idle
    const heavyKnockSlide = chooseClipPlanForPerson(player, {
      at: [0, 0, 0], yaw: 0, seed: 5, own: true,
      struck: { t: 0.12, way: [0, 0, 1], force: 70 },
      walking: 0.45, pace: 30,
      footMotion: { requested: 0, measured: 30 },
      weaponAnim: { tool: 'sixSeven', ads: false, fireAge: Infinity },
    })
    assert.equal(heavyKnockSlide.state, 'struck', 'knockback slide from heavy blow with no movement input stays in full-body struck')
    assert.equal(heavyKnockSlide.base.clip, player.clipAliases.hitUnarmed)

    // Finding 5: crouched and strafing characters have footMotion=undefined; moveInput=false keeps them in full-body struck during knockback slide
    const crouchedKnock = chooseClipPlanForPerson(player, {
      at: [0, 0, 0], yaw: 0, seed: 5, own: true, crouching: true, moveInput: false,
      struck: { t: 0.15, way: [0, 0, 1], force: 70 }, walking: 0.5, pace: 20,
    })
    assert.equal(crouchedKnock.state, 'struck', 'crouched knockback slide without moveInput stays in struck instead of Crouch Walk')
    const strafeKnock = chooseClipPlanForPerson(player, {
      at: [0, 0, 0], yaw: 0, seed: 5, own: true, moveInput: false,
      struck: { t: 0.15, way: [0, 0, 1], force: 70 }, walking: 0.5, pace: 20,
      weaponAnim: { tool: 'ak47', ads: true, fireAge: Infinity },
    })
    assert.equal(strafeKnock.state, 'struck', 'strafing knockback slide without moveInput stays in struck instead of running in place')

    // Finding 6: vaulting outranks struck so a heavy shove mid-vault never breaks into a standing stagger
    const midVaultHit = chooseClipPlanForPerson(player, {
      at: [0, 0, 0], yaw: 0, seed: 5,
      vaulting: { t: 0.5, duration: 1.15 },
      struck: { t: 0.15, way: [0, 0, 1], force: 70 },
    })
    assert.equal(midVaultHit.state, 'vault', 'vaulting outranks heavy struck')

    // Findings 1 & 4: exiting heavy struck (at 0.78 s) AND taking a second heavy hit (at 0.50 s) both inertialize cleanly without joint snaps
    {
      const pRig = limbRigFor(player)
      const tracked = [pRig.head, pRig.armL[2], pRig.armR[2], pRig.legL[2], pRig.legR[2]]
      const maxJointStep = (runFrames) => {
        const ci = createAnimInstance(player)
        let prev = null, worst = 0
        for (const frame of runFrames) {
          stepCharacterAnim(ci, frame.p, [0, 0, 0], frame.t)
          const cur = tracked.map((n) => {
            const w = ci.worldMats, o = n * 16
            return [w[o + 12], w[o + 13], w[o + 14]]
          })
          if (prev && frame.measure) {
            for (let i = 0; i < cur.length; i++) {
              const d = Math.hypot(cur[i][0] - prev[i][0], cur[i][1] - prev[i][1], cur[i][2] - prev[i][2])
              if (d > worst) worst = d
            }
          }
          prev = cur
        }
        return worst
      }
      // 1a: heavy hit exit at t = 0.78 s (at rest with footMotion=0)
      const exitFrames = []
      for (let f = 0; f < 70; f++) {
        const ft = f * DT
        exitFrames.push({
          t: ft,
          measure: f >= 42 && f <= 58,
          p: {
            at: [0, 0, 0], yaw: 0, seed: 5, own: true, moveInput: false,
            footMotion: { requested: 0, measured: 0 },
            struck: ft < 0.85 ? { t: ft, way: [0, 0, 1], force: 70, seq: 1 } : undefined,
          },
        })
      }
      const exitSnap = maxJointStep(exitFrames)
      assert.ok(exitSnap < 1.3, `heavy struck exit blends smoothly without joint snap (max ${exitSnap.toFixed(2)} cells/frame)`)

      // 4: repeat heavy hit at t = 0.50 s (without explicit seq, testing automatic restart detection + inertialization)
      const rehitFrames = []
      for (let f = 0; f < 55; f++) {
        const ft = f * DT
        const st = ft < 0.50 ? ft : ft - 0.50
        rehitFrames.push({
          t: ft,
          measure: f >= 28 && f <= 36,
          p: {
            at: [0, 0, 0], yaw: 0, seed: 5, own: true, moveInput: false,
            footMotion: { requested: 0, measured: 0 },
            struck: { t: st, way: [0, 0, 1], force: 70 },
          },
        })
      }
      const rehitSnap = maxJointStep(rehitFrames)
      assert.ok(rehitSnap < 1.3, `repeat heavy hit inertializes smoothly without joint snap (max ${rehitSnap.toFixed(2)} cells/frame)`)
    }

    // Wall-push anti-flicker regression (#1812): sprinting into a wall (`requested=43.2`, `measured` jittering 0.8..1.6)
    // must settle calmly in Idle instead of flickering Idle <-> Run every frame.
    {
      const wallInst = createAnimInstance(player)
      let t = 0
      let runFramesAfterBlock = 0
      let clipChangesAfterBlock = 0
      let prevClip = -1
      for (let f = 0; f < 90; f++) {
        const measured = f % 3 === 0 ? 0.85 : 1.45
        const xJitter = (f % 2) * 0.02
        const res = stepCharacterAnim(wallInst, {
          at: [xJitter, 0, 0], yaw: 0, seed: 5, own: true,
          walking: 0.15, pace: measured,
          footMotion: { requested: 43.2, measured },
        }, [0, 0, 0], t)
        if (f >= 15) {
          if (res.activeClipIndex === player.clipAliases.run || res.activeClipIndex === player.clipAliases.sprint) runFramesAfterBlock++
          if (prevClip >= 0 && res.activeClipIndex !== prevClip) clipChangesAfterBlock++
          prevClip = res.activeClipIndex
        }
        t += DT
      }
      assert.equal(runFramesAfterBlock, 0, `sprinting against a wall must never flicker into Run/Sprint (saw ${runFramesAfterBlock} frames)`)
      assert.equal(clipChangesAfterBlock, 0, `sprinting against a wall must hold steady Idle without clip flicker (saw ${clipChangesAfterBlock} switches)`)
    }

    // Knockdown with low-carried pistol does NOT flash Hit Reaction Armed on frame 1 and stays locked if weaponAnim clears mid-fall
    const kdLoco = { gait: 0, aloftFor: 0, backwards: false, prevDown: 0, downPhase: 'none' }
    const kd1 = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 5, down: 0.2, weaponAnim: { tool: 'sixSeven', ads: false, fireAge: Infinity } }, null, kdLoco)
    assert.equal(kd1.base.clip, player.clipAliases.hitUnarmed, 'low-carried pistol knockdown uses Unarmed Hit without 1-frame armed flash')
    const kd2 = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 5, down: 0.45 }, null, kdLoco)
    assert.equal(kd2.base.clip, kd1.base.clip, 'knockdown fall clip stays locked if weaponAnim clears mid-fall')

    const unarmedFall = chooseClipPlanForPerson(resident, { at: [0, 0, 0], yaw: 0, seed: 5, down: 0.25 }, null, { gait: 0, aloftFor: 0, backwards: false, prevDown: 0, downPhase: 'none' })
    assert.equal(unarmedFall.base.clip, resident.clipAliases.hitUnarmed, 'unarmed knockdown plays Unarmed Hit instead of rifle hit')

    const punch = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 5, move: { move: NAMED.strike, t: 0.2 } })
    assert.equal(punch.state, 'melee')
    assert.equal(punch.base.clip, player.clipAliases.strike, 'NAMED.strike plays Melee Punch')

    const kick = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 5, move: { move: NAMED.kick, t: 0.2 } })
    assert.equal(kick.state, 'melee')
    assert.equal(kick.base.clip, player.clipAliases.kick, 'NAMED.kick plays Front Kick')
  }

  // 4. Deterministic idle fidget cycling (including under LOD 2 hold frames) & immediate interruption on movement.
  {
    const runFidgetClock = (lodStride) => {
      const inst = createAnimInstance(resident)
      let startAt = -1, endAt = -1, t = 0
      for (let f = 0; f < 1300; f++) {
        const res = f > 0 && f % lodStride !== 0
          ? stepCharacterRootOnly(inst, { at: [0, 0, 0], yaw: 0, seed: 11, walking: 0 }, [0, 0, 0], t)
          : stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 11, walking: 0 }, [0, 0, 0], t)
        const isFidget = res.activeClipIndex === resident.clipAliases.idleFidget1 || res.activeClipIndex === resident.clipAliases.idleFidget2
        if (isFidget && startAt < 0) startAt = t
        else if (startAt >= 0 && !isFidget && res.activeClipIndex === resident.clipAliases.idle) { endAt = t; break }
        t += DT
      }
      return { startAt, endAt }
    }
    const full = runFidgetClock(1)
    const lod2 = runFidgetClock(4)
    assert.ok(full.startAt > 0 && full.endAt > full.startAt, 'calm standing character triggers real idle fidget and returns to idle')
    assert.ok(lod2.startAt > 0 && lod2.endAt > lod2.startAt, 'LOD 2 hold frames still trigger and finish idle fidget cleanly')
    assert.ok(Math.abs(lod2.startAt - full.startAt) < 0.15, `LOD 2 fidget start stays in real time (${lod2.startAt.toFixed(2)}s vs ${full.startAt.toFixed(2)}s)`)
    assert.ok(Math.abs(lod2.endAt - full.endAt) < 0.15, `LOD 2 fidget finish stays in real time (${lod2.endAt.toFixed(2)}s vs ${full.endAt.toFixed(2)}s)`)
  }

  ok('open-world graph drives airborne->fall->land, crouch, cower, startle, standing/walking film, yell, unarmed hit, melee strike/kick, and deterministic idle fidgets across player & borrowed rigs')
}

// ── (h) Prompt jump launch, velocity-scaled landing, layered look-at & non-planar ankle pitch ──
{
  const quatAngleDeg = (a, ao, b, bo) => {
    const d = Math.min(1, Math.abs(a[ao] * b[bo] + a[ao + 1] * b[bo + 1] + a[ao + 2] * b[bo + 2] + a[ao + 3] * b[bo + 3]))
    return (2 * Math.acos(d) * 180) / Math.PI
  }

  // 1. Intentional jump enters airborne within <= 3 frames; 1-frame aloft flicker stays grounded.
  {
    const flicker = createAnimInstance(player)
    stepCharacterAnim(flicker, { at: [0, 0, 0], yaw: 0, seed: 2, walking: 1, pace: 32, aloft: false }, [0, 0, 0], 0)
    const rFlick = stepCharacterAnim(flicker, { at: [0, 0.8, -0.5], yaw: 0, seed: 2, walking: 1, pace: 32, aloft: true }, [0, 0, 0], DT)
    assert.equal(rFlick.activeState, 'locomotion', '1-frame aloft flicker stays in locomotion')

    const jumper = createAnimInstance(player)
    let jt = 0, jy = 0, jvy = 38, enteredAt = -1
    stepCharacterAnim(jumper, { at: [0, 0, 0], yaw: 0, seed: 2, aloft: false }, [0, 0, 0], jt)
    for (let f = 1; f <= 8; f++) {
      jt += DT
      jy += jvy * DT
      jvy -= 98 * DT
      const res = stepCharacterAnim(jumper, { at: [0, jy, 0], yaw: 0, seed: 2, aloft: true }, [0, 0, 0], jt)
      if (res.activeState === 'airborne') { enteredAt = f; break }
    }
    assert.ok(enteredAt > 0 && enteredAt <= 3, `intentional jump enters airborne in <= 3 frames (got frame ${enteredAt})`)
    ok(`intentional jump launches airborne on frame ${enteredAt} while 1-frame flicker stays grounded`)
  }

  // 2. Velocity-scaled landing: heavy drop yields larger landingImpact and longer standing recovery than light hop.
  {
    const runDrop = (vy0, frames) => {
      const ci = createAnimInstance(player)
      let t = 0, y = 40
      stepCharacterAnim(ci, { at: [0, y, 0], yaw: 0, seed: 2, aloft: false }, [0, 0, 0], t)
      for (let f = 1; f <= frames; f++) {
        t += DT
        y += vy0 * DT
        stepCharacterAnim(ci, { at: [0, y, 0], yaw: 0, seed: 2, aloft: true }, [0, 0, 0], t)
      }
      t += DT
      stepCharacterAnim(ci, { at: [0, y, 0], yaw: 0, seed: 2, aloft: false }, [0, 0, 0], t)
      return { impact: ci.loco.landingImpact ?? 0, dur: ci.loco.landingDur ?? 0 }
    }
    const light = runDrop(-22, 18)
    const heavy = runDrop(-75, 24)
    assert.ok(heavy.impact > light.impact + 0.3, `heavy impact (${heavy.impact.toFixed(2)}) > light (${light.impact.toFixed(2)})`)
    assert.ok(heavy.dur > light.dur + 0.15, `heavy landingDur (${heavy.dur.toFixed(2)}s) > light (${light.dur.toFixed(2)}s)`)

    // Long free-fall followed by gentle canopy descent must produce a light landing, not a heavy impact.
    const canopyCi = createAnimInstance(player)
    let ct = 0, cy = 200
    stepCharacterAnim(canopyCi, { at: [0, cy, 0], yaw: 0, seed: 2, aloft: false }, [0, 0, 0], ct)
    for (let f = 1; f <= 30; f++) {
      ct += DT; cy -= 120 * DT
      stepCharacterAnim(canopyCi, { at: [0, cy, 0], yaw: 0, seed: 2, aloft: true }, [0, 0, 0], ct)
    }
    for (let f = 1; f <= 60; f++) {
      ct += DT; cy -= 12 * DT
      stepCharacterAnim(canopyCi, { at: [0, cy, 0], yaw: 0, seed: 2, aloft: true, canopy: 1 }, [0, 0, 0], ct)
    }
    ct += DT
    stepCharacterAnim(canopyCi, { at: [0, cy, 0], yaw: 0, seed: 2, aloft: false }, [0, 0, 0], ct)
    const canopyImpact = canopyCi.loco.landingImpact ?? 0
    assert.ok(canopyImpact < 0.2, `canopy descent after free-fall lands softly (impact=${canopyImpact.toFixed(2)})`)

    // Ultra-slow 3 s canopy/jetpack touchdown (0.5 cells/s) must score impact 0 and stay short, never falling back to wasAloft * 45.
    const slowCi = createAnimInstance(player)
    let st = 0, sy = 100
    stepCharacterAnim(slowCi, { at: [0, sy, 0], yaw: 0, seed: 2, aloft: false }, [0, 0, 0], st)
    for (let f = 1; f <= 180; f++) {
      st += DT; sy -= 0.5 * DT
      stepCharacterAnim(slowCi, { at: [0, sy, 0], yaw: 0, seed: 2, aloft: true, canopy: 1 }, [0, 0, 0], st)
    }
    st += DT
    stepCharacterAnim(slowCi, { at: [0, sy, 0], yaw: 0, seed: 2, aloft: false }, [0, 0, 0], st)
    assert.equal(slowCi.loco.landingImpact, 0, `ultra-slow canopy touchdown has zero impact (got ${slowCi.loco.landingImpact})`)
    assert.ok((slowCi.loco.landingDur ?? 0) < 0.40, `ultra-slow canopy touchdown stays short (dur=${(slowCi.loco.landingDur ?? 0).toFixed(2)}s)`)
    ok(`velocity-scaled landing scales recovery (${light.dur.toFixed(2)}s light -> ${heavy.dur.toFixed(2)}s heavy, canopy ${canopyImpact.toFixed(2)}, slow ${(slowCi.loco.landingDur ?? 0).toFixed(2)}s)`)
  }

  // 3. Multi-bone look-at (spine + neck + head unarmed, neck + head only when armed) and zero-dt idempotency.
  {
    const rig = limbRigFor(player)
    const chest = rig.spine[rig.spine.length - 1]
    const base = createAnimInstance(player), look = createAnimInstance(player)
    const armedBase = createAnimInstance(player), armedLook = createAnimInstance(player)
    const gun = { tool: 'ak47', ads: false, fireAge: Infinity }
    for (let f = 0; f < 24; f++) {
      const t = f * DT
      stepCharacterAnim(base, { at: [0, 0, 0], yaw: 0, seed: 3, glance: 0, lookPitch: 0 }, [0, 0, 0], t)
      stepCharacterAnim(look, { at: [0, 0, 0], yaw: 0, seed: 3, glance: 0.6, lookPitch: 0.3 }, [0, 0, 0], t)
      stepCharacterAnim(armedBase, { at: [0, 0, 0], yaw: 0, seed: 3, weaponAnim: gun, glance: 0, lookPitch: 0 }, [0, 0, 0], t)
      stepCharacterAnim(armedLook, { at: [0, 0, 0], yaw: 0, seed: 3, weaponAnim: gun, glance: 0.6, lookPitch: 0.3 }, [0, 0, 0], t)
    }
    const chestDeg = quatAngleDeg(base.localR, chest * 4, look.localR, chest * 4)
    const neckDeg = quatAngleDeg(base.localR, rig.neck * 4, look.localR, rig.neck * 4)
    const headDeg = quatAngleDeg(base.localR, rig.head * 4, look.localR, rig.head * 4)
    const armedChestDeg = quatAngleDeg(armedBase.localR, chest * 4, armedLook.localR, chest * 4)
    const armedHeadDeg = quatAngleDeg(armedBase.localR, rig.head * 4, armedLook.localR, rig.head * 4)
    assert.ok(chestDeg > 4 && neckDeg > 8 && headDeg > 10, `unarmed look-at splits across spine/neck/head (${chestDeg.toFixed(1)}/${neckDeg.toFixed(1)}/${headDeg.toFixed(1)} deg)`)
    assert.ok(armedChestDeg < 0.05 && armedHeadDeg > 8, `armed look-at locks spine (${armedChestDeg.toFixed(2)} deg) while turning head (${armedHeadDeg.toFixed(1)} deg)`)
    const snap = look.currJoints.slice()
    stepCharacterAnim(look, { at: [0, 0, 0], yaw: 0, seed: 3, glance: 0.6, lookPitch: 0.3 }, [0, 0, 0], 23 * DT)
    let moved = 0
    for (let i = 12; i < snap.length; i += 16) moved = Math.max(moved, 10 * Math.hypot(snap[i] - look.currJoints[i], snap[i + 1] - look.currJoints[i + 1], snap[i + 2] - look.currJoints[i + 2]))
    assert.ok(moved < 0.1, `look-at zero-dt redraw moved joint ${moved.toFixed(3)} cm`)
    ok(`layered look-at tracks yaw+pitch across spine/neck/head (unarmed ${chestDeg.toFixed(1)}/${neckDeg.toFixed(1)}/${headDeg.toFixed(1)} deg, armed spine locked)`)
  }

  // 4. Non-planar ankle pitch fallback pitches on a 20% slope without footMotion and stays flat on a sheer 1-cell kerb lip.
  {
    const slopeInst = createAnimInstance(player)
    const slopeFn = (_x, z) => 0.2 * (-z)
    for (let f = 0; f < 30; f++) {
      stepCharacterAnim(slopeInst, { at: [0, 0, 0], yaw: 0, seed: 4, footGround: slopeFn }, [0, 0, 0], f * DT)
    }
    const maxSlopeDeg = (Math.max(Math.abs(slopeInst.footPitchL), Math.abs(slopeInst.footPitchR)) * 180) / Math.PI
    assert.ok(maxSlopeDeg > 4, `ankle pitches on 20% slope without footMotion (got ${maxSlopeDeg.toFixed(1)} deg)`)

    const kerbInst = createAnimInstance(player)
    const kerbFn = (_x, z) => (z < -0.5 ? 1.0 : 0)
    for (let f = 0; f < 30; f++) {
      stepCharacterAnim(kerbInst, { at: [0, 0, 0], yaw: 0, seed: 4, footGround: kerbFn }, [0, 0, 0], f * DT)
    }
    const maxKerbDeg = (Math.max(Math.abs(kerbInst.footPitchL), Math.abs(kerbInst.footPitchR)) * 180) / Math.PI
    assert.ok(maxKerbDeg < 0.5, `ankle stays flat over sheer 1-cell kerb lip (got ${maxKerbDeg.toFixed(1)} deg)`)
    ok(`non-planar ankle pitch follows 20% slope (${maxSlopeDeg.toFixed(1)} deg) and ignores sheer kerb lip (${maxKerbDeg.toFixed(1)} deg)`)
  }
}

console.log(`character-graph: ${passed} checks passed`)
