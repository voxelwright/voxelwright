// Headless regression suite for #859 (Combat Phase 1B):
//   1. Per-bone capsule raycasting (`raycastFolkBones`): Head/Chest/Pelvis/arms/legs hit precision,
//      yaw rotation, bystander isolation, live fallen ragdoll pose raycasting, and severed limb exclusion.
//   2. Directional bone-scaled impulses (`resolveShotImpact` + real `core.wasm`): zero forced upward launch,
//      Head/center-mass knockdown (`FullRagdoll`) vs limb stagger (`HitReaction`), multi-shot follow-up hits
//      pushing already-downed ragdolls (Rifle/Laser/Cannon), and KO persistence (no 25 s pop-back).
//   3. Real `mover.ts` worker ragdoll reflex routing against real `core.wasm`:
//      `ragdollEnableReflexes`, `ragdollBlastCover`, `ragdollGrab`, `ragdollReleaseGrab`, `ragdollStandUp`
//      execute on the mover's live ragdoll instance (waking sleeping ragdolls for `GetUp`), and `pillars-loop.ts`
//      no longer hijacks `limbs` with main-thread `core` / `world.runPillars`.
//   4. Crowd & traffic panic on gunfire (`street.ts` + `residents.ts` + real `core.wasm`):
//      `kind: 'gunshot'` shocks trigger WASM panic flow & `{ flee, shelter, film, glance }` roles and brake
//      nearby traffic without blast-flopping unhit bystanders, tossing cars, or probing craters.
//
// Run: node kits/test/combat-bone-panic.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { BONE, POSE_TAG, RAGDOLL_MODE, packPoseWords, poseToLimbTransforms } from '../../engine/page/ragdoll-bridge.ts'
import {
  RAGDOLL_KNOCKDOWN_IMPULSE,
  RagdollLiveController,
  createWasmRagdollCallbacks,
  raycastFolkBones,
  resolveShotImpact,
} from '../../engine/page/ragdoll-live.ts'
import { residents } from '../../engine/page/residents.ts'
import { street } from '../open-world/street/index.ts'
import { read } from '../../engine/page/told.ts'
import { countReads } from '../../engine/test/lib/reads.ts'

const failures = []
const check = (cond, msg) => {
  if (cond) {
    console.log(`  ok   ${msg}`)
  } else {
    console.error(`  FAIL ${msg}`)
    failures.push(msg)
  }
}

const wasmBytes = await readFile(new URL('../../engine/page/core.wasm', import.meta.url))
async function freshCore() {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  return instance.exports
}

function advanceAndReadPoses(core, dt = 1 / 60) {
  const count = core.bodies_advance(dt)
  return read(new Uint32Array(core.memory.buffer, core.bodies_words(), count)).poses
}

// ── 1. Per-bone capsule raycasting & bystander precision ─────────────────────
console.log('1. Per-bone capsule raycasting & bystander precision')
{
  const target = { seed: 101, at: [0, 0, 0], yaw: 0 }
  const bystander = { seed: 102, at: [7, 0, 0], yaw: 0 } // 0.7 m beside target (old radial knock hit within 0.8 m!)
  const crowd = [target, bystander]

  const aimAt = (x, y, z = 0) => raycastFolkBones([x, y, 25], [0, 0, -1], 60, crowd)

  const head = aimAt(0, 16.65)
  check(head?.person.seed === 101 && head.bone === BONE.Head, `headshot resolves BONE.Head (got ${head?.bone})`)

  const chest = aimAt(0, 12.6)
  check(chest?.person.seed === 101 && chest.bone === BONE.Chest, `chest shot resolves BONE.Chest (got ${chest?.bone})`)

  const pelvis = aimAt(0, 9.45)
  check(pelvis?.person.seed === 101 && pelvis.bone === BONE.Pelvis, `pelvis shot resolves BONE.Pelvis (got ${pelvis?.bone})`)

  const armL = aimAt(-2.55, 12.9)
  const armR = aimAt(2.55, 12.9)
  const forearmL = aimAt(-2.55, 9.0)
  const thighR = aimAt(1.02, 6.75)
  const shinL = aimAt(-1.02, 2.5)
  check(
    armL?.bone === BONE.UpperArmL
      && armR?.bone === BONE.UpperArmR
      && forearmL?.bone === BONE.ForearmL
      && thighR?.bone === BONE.ThighR
      && shinL?.bone === BONE.ShinL,
    `limb shots resolve exact left/right bones (armL=${armL?.bone}, armR=${armR?.bone}, foreL=${forearmL?.bone}, thighR=${thighR?.bone}, shinL=${shinL?.bone})`,
  )

  // Shot 4.2 cells (0.42 m) off-center misses cleanly (old 6-cell cylinder hit up to 6 cells away).
  const wideMiss = raycastFolkBones([-4.2, 12.6, 25], [0, 0, -1], 60, [target])
  check(wideMiss === null, `shot 4.2 cells off-center misses cleanly (old 6-cell cylinder hit)`)

  // Bystander 0.7 m away is untouched when aiming at target.
  check(chest?.person.seed === 101 && chest.person.seed !== bystander.seed, 'aiming at target never selects bystander 0.7 m away')

  // Rotated NPC (yaw = +pi/2 faces East +X: local +X right maps to +Z south, local -X left maps to -Z north).
  const eastNpc = { seed: 103, at: [0, 0, 0], yaw: Math.PI / 2 }
  const eastArmR = raycastFolkBones([25, 12.9, 2.55], [-1, 0, 0], 60, [eastNpc])
  const eastArmL = raycastFolkBones([25, 12.9, -2.55], [-1, 0, 0], 60, [eastNpc])
  check(
    eastArmR?.bone === BONE.UpperArmR && eastArmL?.bone === BONE.UpperArmL,
    `yaw-rotated NPC maps right arm to +Z and left arm to -Z (R=${eastArmR?.bone}, L=${eastArmL?.bone})`,
  )
}

// ── 2. Directional impulses, HitReaction vs FullRagdoll, multi-shot on downed ragdoll & KO state ──
console.log('2. Directional bone impulses, HitReaction stagger, multi-shot downed ragdoll & KO persistence (core.wasm)')
{
  // Verify pure directional impulses (no forced upward launch).
  const horiz = [1, 0, 0]
  const rifleHead = resolveShotImpact(BONE.Head, horiz, 'rifle', { caliber: 1 })
  const rifleChest = resolveShotImpact(BONE.Chest, horiz, 'rifle', { caliber: 1 })
  const rifleForearm = resolveShotImpact(BONE.ForearmR, horiz, 'rifle', { caliber: 1 })
  const rifleThigh = resolveShotImpact(BONE.ThighL, horiz, 'rifle', { caliber: 1 })
  const downShot = resolveShotImpact(BONE.Chest, [0.6, -0.8, 0], 'rifle', { caliber: 1, alreadyDowned: true })
  const cannonChest = resolveShotImpact(BONE.Chest, horiz, 'cannon')

  check(
    Math.abs(rifleHead.impulse[1]) < 1e-6 && rifleHead.impulse[0] >= RAGDOLL_KNOCKDOWN_IMPULSE && rifleHead.fatal,
    `rifle headshot is purely horizontal (${rifleHead.impulse[0].toFixed(0)}, ${rifleHead.impulse[1].toFixed(0)}) >= knockdown & fatal KO`,
  )
  check(
    Math.abs(rifleChest.impulse[1]) < 1e-6 && rifleChest.impulse[0] >= RAGDOLL_KNOCKDOWN_IMPULSE && !rifleChest.fatal,
    `rifle single chest shot is horizontal (${rifleChest.impulse[0].toFixed(0)}) knockdown (non-KO on shot 1)`,
  )
  check(
    rifleForearm.impulseMag < RAGDOLL_KNOCKDOWN_IMPULSE && rifleThigh.impulseMag < RAGDOLL_KNOCKDOWN_IMPULSE && !rifleForearm.knocksDown,
    `rifle limb shots stay below knockdown_impulse (${rifleForearm.impulseMag}/${rifleThigh.impulseMag} < ${RAGDOLL_KNOCKDOWN_IMPULSE}) for HitReaction stagger`,
  )
  check(
    downShot.impulse[1] < -100 && cannonChest.impulse[0] > rifleHead.impulse[0] && Math.abs(cannonChest.impulse[1]) < 1e-6 && cannonChest.fatal,
    `downward follow-up shot pushes downward (iy=${downShot.impulse[1].toFixed(1)}) and cannon delivers heavy horizontal KO (${cannonChest.impulse[0].toFixed(0)})`,
  )

  // Real core.wasm verification: limb HitReaction vs chest FullRagdoll + follow-up shot pushing fallen ragdoll.
  const core = await freshCore()
  const bx = 60, bz = 1820
  const gy = core.ground_at(bx, bz) + 1
  let simMs = 0
  const settledIds = []
  const standUpCalls = []
  const callbacks = createWasmRagdollCallbacks(core, {
    onSettled: (npcId) => settledIds.push(npcId),
  })
  callbacks.ragdollRemove = (id) => { core.ragdoll_remove(id) }
  const origStandUp = callbacks.ragdollStandUp
  callbacks.ragdollStandUp = (id) => {
    standUpCalls.push(id)
    return origStandUp(id)
  }

  // 2a. Limb shot enters HitReaction (stays upright) and recovers cleanly to Locomotion.
  const ctrlStagger = new RagdollLiveController({ enableSurvivalReflexes: false, nowMs: () => simMs })
  const npcLimb = 201
  const limbImpact = resolveShotImpact(BONE.ForearmR, [1, 0, 0], 'rifle', { caliber: 1 })
  await ctrlStagger.onHitOrBlast(npcLimb, [bx, gy, bz], limbImpact.impulse, limbImpact.bone, callbacks, {
    damage: limbImpact.damage,
    ko: limbImpact.fatal,
    enableReflexes: false,
  })
  let sawHitReaction = false
  let maxPelvisJump = 0
  let basePelvisY = null
  for (let i = 0; i < 60; i++) {
    simMs += 1000 / 60
    const poses = advanceAndReadPoses(core, 1 / 60)
    ctrlStagger.ingestPoses(poses)
    const p = ctrlStagger.poseFor(npcLimb)
    if (p) {
      if (basePelvisY === null) basePelvisY = p.pelvisPos[1]
      maxPelvisJump = Math.max(maxPelvisJump, p.pelvisPos[1] - basePelvisY)
      if (p.mode === RAGDOLL_MODE.HitReaction) sawHitReaction = true
    }
  }
  check(
    sawHitReaction && maxPelvisJump < 1.5 && settledIds.includes(npcLimb),
    `rifle forearm shot triggers HitReaction stagger (maxJump=${maxPelvisJump.toFixed(2)} cells, no sky launch) and recovers to Locomotion`,
  )
  // Their ragdoll stood on there unseen for half a minute after that, and the next one made for them was pushed aside by it.
  const left = advanceAndReadPoses(core).length
  const staggers = async () => {
    const way = []
    await ctrlStagger.onHitOrBlast(npcLimb, [bx, gy, bz], limbImpact.impulse, limbImpact.bone, callbacks, { enableReflexes: false })
    for (let i = 0; i < 60; i++) {
      ctrlStagger.ingestPoses(advanceAndReadPoses(core))
      const p = ctrlStagger.poseFor(npcLimb)
      if (p) way.push([...p.pelvisPos])
    }
    return way
  }
  const once = await staggers(), again = await staggers()
  core.world_forget()
  const alone = await staggers()
  const apart = (a, b) => a.length !== b.length ? Infinity : Math.max(...a.map((p, i) => Math.hypot(p[0] - b[i][0], p[1] - b[i][1], p[2] - b[i][2])))
  check(
    left === 0 && alone.length > 5 && apart(once, alone) < 0.01 && apart(again, alone) < 0.01,
    `who has staggered leaves no body behind (${left}), and struck again there they stagger as if for the first time (${apart(once, alone).toFixed(2)} and ${apart(again, alone).toFixed(2)} cells apart)`,
  )

  // 2b. Center-mass knockdown + follow-up shot hitting actual fallen bone capsules and pushing the lying body.
  core.world_forget()
  const npcDown = 202
  const ctrl = new RagdollLiveController({ enableSurvivalReflexes: false, nowMs: () => simMs })
  const chest1 = resolveShotImpact(BONE.Chest, [1, 0, 0], 'rifle', { caliber: 1 })
  await ctrl.onHitOrBlast(npcDown, [bx, gy, bz], chest1.impulse, chest1.bone, callbacks, {
    damage: chest1.damage,
    ko: chest1.fatal,
    enableReflexes: false,
  })
  let peakY = -Infinity
  for (let i = 0; i < 90; i++) {
    simMs += 1000 / 60
    ctrl.ingestPoses(advanceAndReadPoses(core, 1 / 60))
    const p = ctrl.poseFor(npcDown)
    if (p) peakY = Math.max(peakY, p.pelvisPos[1])
  }
  const lyingPose = ctrl.poseFor(npcDown)
  check(
    lyingPose?.mode === RAGDOLL_MODE.FullRagdoll && peakY < gy + 12.5 && lyingPose.pelvisPos[1] < gy + 5.5,
    `rifle chest shot knocks NPC into FullRagdoll without upward sky-launch (peakY=${peakY.toFixed(1)} vs stand=${(gy + 9.45).toFixed(1)}, lyingY=${lyingPose?.pelvisPos[1].toFixed(1)})`,
  )

  // Raycast directly at the lying ragdoll's real chest position vs empty air above its old standing position.
  const lyingChestCom = lyingPose.limbs[BONE.Chest].com
  const standingMiss = raycastFolkBones([bx - 20, gy + 15, bz], [1, 0, 0], 50, [{ seed: npcDown, at: [bx, gy, bz], yaw: 0 }], (s) => ctrl.poseFor(s))
  // (From above: along the ground a foot or an arm may lie in front of it.)
  const downedHit = raycastFolkBones([lyingChestCom[0], lyingChestCom[1] + 20, lyingChestCom[2]], [0, -1, 0], 50, [{ seed: npcDown, at: [bx, gy, bz], yaw: 0 }], (s) => ctrl.poseFor(s))
  check(
    standingMiss === null && downedHit?.alreadyRagdoll === true && downedHit.person.seed === npcDown,
    `raycast misses empty air above fallen ragdoll and hits live lying bone (${downedHit?.bone})`,
  )

  // Follow-up shot 2 hits the already-fallen ragdoll, pushes it along +X, and escalates to KO.
  // (Once it lies still: a body that still rolls over its own hip goes as far by itself as the shot pushes it.)
  let xBeforeFollowUp = lyingPose.pelvisPos[0], still = 0
  for (let i = 0; i < 120 && still < 12; i++) {
    simMs += 1000 / 60
    ctrl.ingestPoses(advanceAndReadPoses(core, 1 / 60))
    const x = ctrl.poseFor(npcDown).pelvisPos[0]
    still = Math.abs(x - xBeforeFollowUp) < 0.005 ? still + 1 : 0
    xBeforeFollowUp = x
  }
  check(still >= 12, 'the body comes to rest before the second shot')
  const chest2 = resolveShotImpact(downedHit.bone, [1, 0, 0], 'rifle', {
    caliber: 1,
    alreadyDowned: true,
    prevDamage: ctrl.damageOf(npcDown),
  })
  assert.equal(chest2.fatal, true, '2nd center-mass rifle shot escalates to KO')
  await ctrl.onHitOrBlast(npcDown, [bx, gy, bz], chest2.impulse, chest2.bone, callbacks, {
    damage: chest2.damage,
    ko: chest2.fatal,
    enableReflexes: false,
  })
  for (let i = 0; i < 45; i++) {
    simMs += 1000 / 60
    ctrl.ingestPoses(advanceAndReadPoses(core, 1 / 60))
  }
  const afterFollowUp = ctrl.poseFor(npcDown)
  const dxPush = afterFollowUp.pelvisPos[0] - xBeforeFollowUp
  check(
    // (375 kg cells/s on some 70 kg that slides on the road at 0.72 of its weight comes to about 0.2 cells.)
    dxPush > 0.1 && ctrl.isKnockedOut(npcDown) && ctrl.hitCountOf(npcDown) === 2,
    `follow-up rifle shot physically pushes lying ragdoll (+X dx=${dxPush.toFixed(2)} cells) and transitions to KO`,
  )

  // Follow-up laser shot severs a limb on the already-KO'd ragdoll and severed limb is excluded from raycasts.
  const armCom = afterFollowUp.limbs[BONE.UpperArmL].com
  const laserArm = resolveShotImpact(BONE.UpperArmL, [1, 0, 0], 'laser', { dt: 1 / 30, alreadyDowned: true, prevDamage: ctrl.damageOf(npcDown) })
  await ctrl.onHitOrBlast(npcDown, [bx, gy, bz], laserArm.impulse, { bone: laserArm.bone, cutEnergy: laserArm.cutEnergy }, callbacks, {
    damage: laserArm.damage,
    ko: laserArm.fatal,
    enableReflexes: false,
  })
  ctrl.ingestPoses(advanceAndReadPoses(core, 1 / 60))
  const afterLaser = ctrl.poseFor(npcDown)
  check(
    (afterLaser.missingLimbs & (1 << BONE.UpperArmL)) !== 0 && afterLaser.limbs[BONE.UpperArmL].visible === false,
    `follow-up laser hit severs UpperArmL on already-KO'd ragdoll (missingLimbs=0x${afterLaser.missingLimbs.toString(16)})`,
  )
  // Verify ray strictly targeting the severed UpperArmL COM (shifted clear of torso if needed) never returns BONE.UpperArmL.
  const severedRay = raycastFolkBones([armCom[0], armCom[1] + 15, armCom[2]], [0, -1, 0], 30, [{ seed: npcDown, at: [bx, gy, bz], yaw: 0 }], (s) => ctrl.poseFor(s))
  check(
    severedRay?.bone !== BONE.UpperArmL && severedRay?.bone !== BONE.ForearmL,
    `raycast skips severed invisible bones (got bone=${severedRay?.bone ?? 'null'})`,
  )

  // KO persistence: refuses stand-up and ignores synthetic GetUp/Locomotion pop-back.
  const standRefused = await ctrl.requestStandUp(npcDown)
  const koStandCallsBefore = standUpCalls.length
  const synthBones = Array.from({ length: 13 }, () => [0, 0, 0, 1])
  const fakeStandRow = packPoseWords({ id: afterLaser.id, bones: synthBones, pelvisPos: [bx, gy + 9.45, bz], missingLimbs: 0, mode: RAGDOLL_MODE.Locomotion })
  ctrl.ingestPoses(read(Uint32Array.of(POSE_TAG, fakeStandRow.length, ...fakeStandRow)).poses)
  check(
    standRefused === false && standUpCalls.length === koStandCallsBefore && ctrl.poseFor(npcDown)?.mode === RAGDOLL_MODE.FullRagdoll,
    'KO ragdoll refuses stand-up and keeps FullRagdoll lying pose instead of popping back to walking',
  )
}

// ── 3. Real `mover.ts` worker ragdoll reflex routing against real `core.wasm` ──
console.log('3. mover.ts ragdoll reflex routing & pillars-loop ownership (real mover.ts + core.wasm)')
{
  const origSelf = globalThis.self
  const origDoc = globalThis.document
  const origLoc = globalThis.location
  const origFetch = globalThis.fetch
  const posted = []
  const fakeSelf = {
    onmessage: null,
    addEventListener() {},
    postMessage(msg) { posted.push(msg) },
  }
  globalThis.self = fakeSelf
  globalThis.document = undefined
  globalThis.location = new URL('http://localhost/page/mover.ts')
  globalThis.fetch = async (url) => {
    if (String(url).includes('core.wasm')) {
      return new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } })
    }
    return new Response('', { status: 404 })
  }
  try {
    await import(`../../engine/page/mover.ts?t=${Date.now()}_reflex`)
    const send = (ask) => fakeSelf.onmessage({ data: ask })
    const waitAnswer = async (pred, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const hit = posted.find(pred)
        if (hit) return hit
        await new Promise((r) => setTimeout(r, 10))
      }
      return null
    }

    const bx = 60, bz = 1820
    const refCore = await freshCore()
    const gy = refCore.ground_at(bx, bz) + 1

    // Spawn ragdoll on real mover.ts.
    send({ ragdoll: [bx, gy, bz, 1.3] })
    const spawned = await waitAnswer((m) => m.ragdoll !== undefined)
    const rid = spawned?.ragdoll ?? 0
    check(rid > 0, `mover.ts spawned live ragdoll id=${rid}`)

    // Route ragdollEnableReflexes + ragdollBlastCover through mover.ts, then knock into FullRagdoll and let it settle/sleep.
    send({ ragdollEnableReflexes: rid })
    send({ ragdollBlastCover: { id: rid, blastPos: [bx + 20, gy + 5, bz], intensity: 0.9 } })
    send({ tick: 1 / 60 })
    const coverAns = await waitAnswer((m) => m.step && m.words?.length > 0)
    const coverPoses = coverAns ? read(coverAns.words).poses : []
    check(
      !coverAns?.failed && coverPoses.some((p) => p.id === rid),
      `mover.ts executes ragdollEnableReflexes + ragdollBlastCover on live ragdoll id=${rid} with 0 errors`,
    )
    const faces = coverPoses.find((p) => p.id === rid), turned = faces ? poseToLimbTransforms(faces).yaw : NaN
    check(Math.abs(turned - 1.3) < 0.4, `mover.ts spawns them facing as they faced (1.30, not ${turned.toFixed(2)})`)

    // Spawn a second ragdoll WITHOUT auto_stand_up, knock it down, let it sleep, then wake it via mover.ts `ragdollStandUp`.
    posted.length = 0
    send({ ragdoll: [bx + 12, gy, bz, 0] })
    const spawned2 = await waitAnswer((m) => m.ragdoll !== undefined)
    const rid2 = spawned2?.ragdoll ?? 0
    send({ ragdollHit: { id: rid2, bone: BONE.Chest, impulse: [540, 0, 0], cut: 0 } })
    let lastPose2 = null
    for (let i = 0; i < 90; i++) {
      posted.length = 0
      send({ tick: 1 / 30 })
      const ans = await waitAnswer((m) => m.step)
      const p = read(ans.words).poses.find((r) => r.id === rid2)
      if (p) lastPose2 = p
    }
    check(lastPose2?.mode === RAGDOLL_MODE.FullRagdoll, `ragdoll id=${rid2} settled in FullRagdoll on mover`)

    // Send ragdollStandUp through mover.ts and confirm it wakes & enters GetUp / Locomotion.
    send({ ragdollStandUp: rid2 })
    let sawGetUp = false
    for (let i = 0; i < 45; i++) {
      posted.length = 0
      send({ tick: 1 / 30 })
      const ans = await waitAnswer((m) => m.step)
      const p = read(ans.words).poses.find((r) => r.id === rid2)
      if (p && (p.mode === RAGDOLL_MODE.GetUp || p.mode === RAGDOLL_MODE.Locomotion)) {
        sawGetUp = true
        break
      }
    }
    check(sawGetUp, `mover.ts ragdollStandUp wakes settled ragdoll id=${rid2} into GetUp/Locomotion`)

    // Verify pillars-loop.ts no longer monkey-patches limbs with main-thread core / world.runPillars.
    const pillarsSrc = readFileSync(new URL('../../engine/page/pillars-loop.ts', import.meta.url), 'utf8')
    check(
      !pillarsSrc.includes('limbs.ragdollEnableReflexes =')
        && !pillarsSrc.includes('limbs.ragdollBlastCover =')
        && !pillarsSrc.includes('limbs.ragdollStandUp ='),
      'pillars-loop.ts no longer overwrites limbs reflex hooks with main-thread core / runPillars',
    )
  } finally {
    globalThis.self = origSelf
    globalThis.document = origDoc
    globalThis.location = origLoc
    globalThis.fetch = origFetch
  }
}

// ── 4. Crowd & traffic panic on gunfire (`street.ts` + `residents.ts` + `core.wasm`) ──
console.log('4. Crowd & traffic panic on gunfire (no craters, no car toss, no blast-flopped bystanders)')
{
  const core = await freshCore()
  const cx = 700, cz = 4070
  const fy = core.feet_at(cx, cz)

  // 4a. Procedural town `residents()` flinches on gunshot shock without knocking anyone flat (`down === 0`).
  const townList = []
  const townShocks = [{ at: [cx, fy + 10, cz], radius: 22, t: 100.0, kind: 'gunshot' }]
  const townCount = residents(core, [cx, cz], 250, 100.4, 13, townList, townShocks)
  let townFlinched = 0, townDown = 0
  for (let i = 0; i < townCount; i++) {
    if (townList[i].flinch > 0.1) townFlinched++
    if (townList[i].down > 0.05) townDown++
  }
  check(
    townDown === 0 && (townCount === 0 || townFlinched > 0),
    `residents.ts gunshot shock startles town walkers without blast-flopping (count=${townCount}, flinched=${townFlinched}, down=${townDown})`,
  )

  // 4b. SF `street.ts` pedestrians + traffic under gunshot shock.
  const encodeSingleRun = (count) => {
    const out = []
    let rem = count
    while (rem > 0) {
      const n = Math.min(rem, 0x3fff)
      out.push(0x8000 | (1 << 14) | n)
      rem -= n
    }
    return Buffer.from(new Uint16Array(out).buffer).toString('base64')
  }
  const saloon = {
    name: 'saloon',
    size: [44, 15, 18],
    per: 1,
    body: { palette: [0, 12], runs: encodeSingleRun(44 * 15 * 18) },
    motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] },
    looks: [{ size: [44, 15, 18], per: 1, low: [0, 0, 0], palette: [0, 12], runs: encodeSingleRun(44 * 15 * 18) }],
    variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' },
  }
  const walk = []
  for (let k = 0; k < 6; k++) {
    const z = cz - 15 + k * 6
    walk.push([500 + k * 2, 501 + k * 2, 0, 100, cx - 220, z, cx + 220, z])
    walk.push([600 + k * 2, 601 + k * 2, 0, 100, cx + 220, z + 2, cx - 220, z + 2])
  }
  const roads = [
    [8100, 10, 11, 1, 0x30, [8101, 12], 0, cx - 400, cz + 60, cx + 400, cz + 60],
    [8101, 11, 12, 1, 0x30, [8102, 13], 0, cx + 400, cz + 60, cx + 400, cz + 460],
    [8102, 12, 13, 1, 0x30, [8103, 10], 0, cx + 400, cz + 460, cx - 400, cz + 460],
    [8103, 13, 10, 1, 0x30, [8100, 11], 0, cx - 400, cz + 460, cx - 400, cz + 60],
  ]
  const park = [
    [cx - 30, cz + 42, 0],
    [cx + 30, cz + 42, 0],
  ]
  const sq = { walk, roads, park, rail: [], heads: [] }

  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document
  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '500.0_4250.0': { path: 'sq.json' } } }), { status: 200 })
    if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(sq), { status: 200 })
    if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'saloon', kind: 'car' }] }), { status: 200 })
    if (s.endsWith('cars/saloon.json')) return new Response(JSON.stringify(saloon), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  const loaded = countReads()

  let clockSec = 1000
  const shocks = []
  let spawnedTossedCars = 0
  const noopPieces = { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} }
  const spyAlive = {
    things: [],
    riding: null,
    where: () => null,
    spawn: async () => { spawnedTossedCars++; return { alive: false } },
    place() {}, kick() {}, vanish() {}, hit() {}, mount() {},
  }
  const injuredSeeds = new Set()
  const noopHud = { cue: () => ({ remove() {} }), notice() {} }
  const noopInput = { held: () => false, always: () => () => {}, push: () => () => {} }

  try {
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: core,
      hour: () => 13,
      rain: () => 0,
      clock: () => clockSec,
      shocks,
      injured: (seed) => injuredSeeds.has(seed),
      bodies: () => [],
      settled: () => [],
      feet: () => null,
      pieces: noopPieces,
      alive: spyAlive,
      hud: noopHud,
      input: noopInput,
    })
    const view = { eye: [cx, fy + 16, cz], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    st.warmAt(cx, cz)
    st.frame(0.05, view)
    await loaded(120)
    st.frame(0.05, view)
    await loaded(60)

    // Spawn a cruising car on the adjacent road (~76 cells from shooter) so we can measure traffic braking reaction.
    const cruiser = st.spawnEmergency({ roadKey: '8100/10/11', s: 200, siren: false })
    for (let f = 0; f < 10; f++) {
      clockSec += 0.05
      st.frame(0.05, view)
      st.folk(view, clockSec)
    }
    const carBefore = cruiser ? st.snapshot(cx, cz, 800).find((c) => c.id === cruiser.id) : null
    const beforeStats = st.crowdAiStats()
    const beforeRoles = beforeStats.panicRoles
    check(
      !beforeStats.flowActive && beforeRoles.flee + beforeRoles.shelter + beforeRoles.film + beforeRoles.glance === 0,
      'baseline street before gunfire has 0 panicked pedestrians',
    )

    // Emit a rifle gunshot shock right beside the crowd and traffic.
    shocks.push({ at: [cx, fy + 10, cz], radius: 22, t: clockSec, kind: 'gunshot' })
    let list = []
    let maxDown = 0
    let minCarSpeedAfter = Infinity
    for (let f = 0; f < 25; f++) {
      clockSec += 0.05
      st.frame(0.05, view)
      list = st.folk(view, clockSec)
      for (const p of list) maxDown = Math.max(maxDown, p.down ?? 0)
      if (cruiser) {
        const snap = st.snapshot(cx, cz, 800).find((c) => c.id === cruiser.id)
        if (snap) minCarSpeedAfter = Math.min(minCarSpeedAfter, snap.v)
      }
    }
    const afterStats = st.crowdAiStats()
    const counts = st.count(view)
    const r = afterStats.panicRoles
    const totalPanicked = r.flee + r.shelter + r.film + r.glance
    check(
      afterStats.flowActive && r.flee > 0 && r.shelter > 0 && r.film > 0 && r.glance > 0,
      `gunshot shock activates WASM panic flow & all 4 roles (flee=${r.flee}, shelter=${r.shelter}, film=${r.film}, glance=${r.glance}, total=${totalPanicked})`,
    )
    check(
      maxDown <= 0.3,
      `gunshot shock never blast-flops unhit bystanders (max p.down=${maxDown.toFixed(2)} <= 0.3)`,
    )
    check(
      carBefore !== null && carBefore.v > 20 && minCarSpeedAfter < carBefore.v * 0.5,
      `nearby traffic brakes in response to gunfire (vBefore=${carBefore?.v?.toFixed(1)}, minVAfter=${minCarSpeedAfter.toFixed(1)})`,
    )
    check(
      spawnedTossedCars === 0 && counts.craters === 0 && counts.blockedRoads === 0,
      `gunshot shock never tosses cars or creates craters/blocked roads (tossed=${spawnedTossedCars}, craters=${counts.craters}, blocked=${counts.blockedRoads})`,
    )

    // Pedestrians who were shot/injured must NEVER calmly start filming (`filming === 0`).
    const initialFilmers = list.filter((p) => (p.filming ?? 0) > 0)
    check(initialFilmers.length > 0, `at least one unhit bystander films (${initialFilmers.length})`)
    for (const fPed of initialFilmers) injuredSeeds.add(fPed.seed)
    for (let f = 0; f < 4; f++) {
      clockSec += 0.05
      st.frame(0.05, view)
      list = st.folk(view, clockSec)
    }
    const stillFilmingShot = list.filter((p) => injuredSeeds.has(p.seed) && (p.filming ?? 0) > 0)
    check(
      stillFilmingShot.length === 0,
      `shot/injured pedestrians never film with a camera (stillFilming=${stillFilmingShot.length})`,
    )
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('\nPASS: combat-bone-panic (#859)')
