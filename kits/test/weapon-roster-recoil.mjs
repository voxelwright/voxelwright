// Tactical weapon roster (6.7 Pistol, Deagle .50, Mac-10, AK47, AWP), 1:1 angular recoil control,
// inaccuracy & 34% counter-strafing threshold, reload/bolt/2-stage zoom state machines, voxel carry
// silhouettes, and live core.wasm counter-strafe deceleration timing (#863).
//
//   node kits/test/weapon-roster-recoil.mjs
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import {
  ACCURATE_SPEED_RATIO,
  FIREARM_IDS,
  WEAPONS,
  applyAngularOffset,
  computeWeaponInaccuracy,
  createCombatTools,
  firearmIdOf,
  getWeaponDef,
  registerWeapon,
  sampleRecoilPattern,
} from '../combat/combat-tools.ts'
import { MOUSE_YAW_DEG, mouseDeltaRad } from '../../engine/page/input.ts'
import { BONE } from '../../engine/page/ragdoll-bridge.ts'
import { resolveShotImpact } from '../../engine/page/ragdoll-live.ts'
import { weaponPose } from '../../engine/page/weapon-pose.ts'
import { WEAPON_MESHES, WEAPON_VERTEX_FLOATS } from '../../engine/page/weapon-mesh.ts'
import { numbers } from '../../engine/page/living.ts'
import { BODY, ON_FOOT } from '../../engine/page/person.ts'
import { read } from '../../engine/page/told.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const unit = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1
  return [v[0] / l, v[1] / l, v[2] / l]
}
const dirFromAngles = (yawRad, pitchRad) => {
  const cp = Math.cos(pitchRad)
  return [Math.sin(yawRad) * cp, Math.sin(pitchRad), -Math.cos(yawRad) * cp]
}
const anglesFromDir = (d) => {
  const u = unit(d)
  return {
    yawDeg: (Math.atan2(u[0], -u[2]) * 180) / Math.PI,
    pitchDeg: (Math.asin(Math.max(-1, Math.min(1, u[1]))) * 180) / Math.PI,
  }
}

function recorder() {
  const calls = {}
  const proxy = new Proxy(
    {},
    {
      get: (_, name) => (...args) => {
        ;(calls[name] ??= []).push(args)
        return true
      },
    },
  )
  return { calls, proxy }
}

console.log('1. Extensible WEAPONS registry & distinct firearm meshes')
{
  const expected = [
    ['sixSeven', '6.7 Pistol', 20, 'semi', 400, 5],
    ['deagle', 'Deagle .50', 7, 'semi', 267, 2],
    ['mac10', 'Mac-10', 30, 'auto', 800, 0],
    ['ak47', 'AK47', 30, 'auto', 600, 1],
    ['awp', 'AWP', 5, 'bolt', 60 / 1.45, 6],
  ]
  for (const [id, name, mag, mode, rpm, cal] of expected) {
    const w = WEAPONS[id]
    check(
      w &&
        w.name === name &&
        w.magSize === mag &&
        w.fireMode === mode &&
        Math.abs(w.rpm - rpm) < 0.05 &&
        w.ballisticCaliber === cal &&
        w.sprayPattern.length === mag &&
        w.sprayPattern[0][0] === 0 &&
        w.sprayPattern[0][1] === 0,
      `WEAPONS.${id} spec (${name}, ${mag}-rd ${mode}, ${w?.rpm.toFixed(1)} RPM, caliber ${cal})`,
    )
    const mesh = WEAPON_MESHES[id]
    const muzzle = mesh.muzzle
    const pose = weaponPose(
      {
        tool: id,
        now: 1,
        saberIgnited: false,
        saberSwinging: false,
        saberSwingT: -1,
        saberSwingSide: 1,
        saberSwingTime: 0.26,
        saberRecoverTime: 0.22,
        laserFiring: false,
        lastFireTool: id,
        lastFireAge: 0.04,
      },
      [0, 0, 0],
      0,
      [0, 0, -1],
      [0, 14, -100],
      0.5,
    )
    check(
      Boolean(mesh.glbUrl) && pose?.model === mesh && pose.strafe === true,
      `${id}: GLB mesh (${mesh.glbUrl}), muzzle [${muzzle?.join(', ')}], and aim pose`,
    )
  }
  check(
    -WEAPON_MESHES.sixSeven.muzzle[1] < -WEAPON_MESHES.deagle.muzzle[1] &&
      -WEAPON_MESHES.mac10.muzzle[1] < -WEAPON_MESHES.ak47.muzzle[1] &&
      -WEAPON_MESHES.ak47.muzzle[1] < -WEAPON_MESHES.awp.muzzle[1],
    'muzzle lengths scale monotonically (6.7 < Deagle < AK47 < AWP)',
  )
  // The wheel's picture, its bay (#2407) and the shooter HUD find a weapon by its shown name, so a rename that misses
  // one leaves the weapon half there (#1302). The SF tool table moved into the game and is held by
  // games/voxels-world/test/weapon-names.mjs.
  const byName = ['weapon-silhouettes.ts', 'weapon-roster.ts', 'hud-shell.ts']
  const tables = byName.map((f) => readFileSync(new URL(`../../engine/page/${f}`, import.meta.url), 'utf8'))
  for (const [id] of expected) {
    const key = new RegExp(`(^|[\\s{[(:])'?${WEAPONS[id].name.replace(/[.]/g, '\\.')}'?\\s*[:,}]`, 'm')
    const missing = byName.filter((_, i) => !key.test(tables[i]))
    check(missing.length === 0, `${WEAPONS[id].name} is known by that name to the wheel and HUD${missing.length ? ` (not in ${missing.join(', ')})` : ''}`)
  }
  // The pistol's old name, spelled in two halves so this file does not hold it.
  const old = new RegExp(['six', 'seven pistol'].join('[- ]'), 'i')
  const stale = ['../../engine/page', '../../engine/core/src', '../../engine/test', '..', '../../guide'].flatMap((dir) =>
    readdirSync(new URL(`${dir}/`, import.meta.url), { recursive: true })
      .filter((f) => /\.(ts|mjs|rs|md|json|html)$/.test(f))
      .filter((f) => old.test(readFileSync(new URL(`${dir}/${f}`, import.meta.url), 'utf8')))
      .map((f) => `${dir}/${f}`))
  check(stale.length === 0, `the pistol is the 6.7 Pistol everywhere${stale.length ? ` (old name in ${stale.join(', ')})` : ''}`)
  check(firearmIdOf('rifle') === 'ak47' && getWeaponDef('rifle')?.id === 'ak47' && firearmIdOf('saber') === null, 'legacy rifle alias maps cleanly to ak47')

  // Verify registry extensibility with a runtime-added weapon definition.
  registerWeapon({
    ...WEAPONS.ak47,
    id: 'testCarbine',
    name: 'Test Carbine',
  })
  check(getWeaponDef('testCarbine')?.name === 'Test Carbine', 'registerWeapon extends registry cleanly at runtime')
}

console.log('2. AK47 30-shot spray determinism & 1:1 inverse-mouse compensation (m_yaw = 0.022°)')
{
  const eye = [0, 16, 0]
  const baseDir = [0, 0, -1]
  const runUncompensated = async (spreadEnabled) => {
    const shots = []
    const tools = await createCombatTools(
      null,
      'rgba16float',
      {
        ballisticsFire: (_cal, _from, dir) => {
          shots.push(anglesFromDir(dir))
          return shots.length
        },
      },
      { seed: 123456, spreadEnabled },
    )
    tools.select('ak47')
    tools.setMovement({ speed: 0, airborne: false, crouching: false })
    tools.primary(eye, baseDir, true)
    // Hold trigger at 60 Hz for 3.2 s -> should empty all 30 rounds in ~2.9 s (600 RPM).
    for (let f = 0; f < 192; f++) tools.update(1 / 60, eye, baseDir)
    tools.primary(eye, baseDir, false)
    const tel = tools.telemetry()
    tools.destroy()
    return { shots, tel }
  }

  const runA = await runUncompensated(true)
  const runB = await runUncompensated(true)
  const exact = await runUncompensated(false)
  check(runA.shots.length === 30 && runA.tel?.mag === 0, `AK47 full-auto empties all 30 rounds cleanly (fired=${runA.shots.length}, mag=${runA.tel?.mag})`)
  const maxDiff = runA.shots.reduce(
    (m, s, i) => Math.max(m, Math.abs(s.pitchDeg - runB.shots[i].pitchDeg), Math.abs(s.yawDeg - runB.shots[i].yawDeg)),
    0,
  )
  check(maxDiff === 0, `AK47 30-shot spray is bit-identical across runs (maxDiff=${maxDiff})`)

  // Verify iconic inverted-7/T shape on pattern-exact spray: climb >= 10 deg, sweeps right -> left -> right.
  const maxPitch = Math.max(...exact.shots.map((s) => s.pitchDeg))
  const minYaw = Math.min(...exact.shots.map((s) => s.yawDeg))
  const maxYaw = Math.max(...exact.shots.map((s) => s.yawDeg))
  const patErr = exact.shots.reduce((m, s, i) => {
    const [pp, py] = sampleRecoilPattern(WEAPONS.ak47, i)
    return Math.max(m, Math.abs(s.pitchDeg - pp), Math.abs(s.yawDeg - py))
  }, 0)
  check(
    maxPitch >= 10.5 && minYaw <= -3.0 && maxYaw >= 3.0 && patErr < 1e-4,
    `AK47 spray follows exact 30-round pattern (maxPitch=${maxPitch.toFixed(2)}°, yaw=[${minYaw.toFixed(2)}°, ${maxYaw.toFixed(2)}°], err=${patErr.toExponential(2)})`,
  )

  // Inverse-mouse spray control via exact m_yaw = 0.022° sensitivity formula!
  const runCompensated = async (spreadEnabled) => {
    const shots = []
    const sens = 1.5
    const tools = await createCombatTools(
      null,
      'rgba16float',
      {
        ballisticsFire: (_cal, _from, dir) => {
          shots.push(anglesFromDir(dir))
          return shots.length
        },
      },
      { seed: 777, spreadEnabled },
    )
    tools.select('ak47')
    tools.setMovement({ speed: 0, airborne: false, crouching: false })
    let curYaw = 0
    let curPitch = 0
    const aimNow = () => dirFromAngles(curYaw, curPitch)
    tools.primary(eye, aimNow(), true)
    for (let f = 0; f < 192; f++) {
      // Read live recoilDeg and pull mouse by exact inverse counts using m_yaw = 0.022°!
      const [recPitchDeg, recYawDeg] = tools.telemetry().recoilDeg
      const targetYawDeg = -recYawDeg
      const targetPitchDeg = -recPitchDeg
      const curYawDeg = (curYaw * 180) / Math.PI
      const curPitchDeg = (curPitch * 180) / Math.PI
      const countsX = (targetYawDeg - curYawDeg) / (MOUSE_YAW_DEG * sens)
      const countsY = -(targetPitchDeg - curPitchDeg) / (MOUSE_YAW_DEG * sens)
      curYaw += mouseDeltaRad(countsX, sens)
      curPitch += mouseDeltaRad(-countsY, sens)
      tools.update(1 / 60, eye, aimNow())
    }
    tools.primary(eye, aimNow(), false)
    tools.destroy()
    return shots
  }

  const compExact = await runCompensated(false)
  const compSpread = await runCompensated(true)
  const maxCompExactErr = compExact.reduce((m, s) => Math.max(m, Math.hypot(s.pitchDeg, s.yawDeg)), 0)
  const meanCompSpreadErr = compSpread.reduce((sum, s) => sum + Math.hypot(s.pitchDeg, s.yawDeg), 0) / compSpread.length
  const meanRawErr = runA.shots.reduce((sum, s) => sum + Math.hypot(s.pitchDeg, s.yawDeg), 0) / runA.shots.length
  check(
    compExact.length === 30 && maxCompExactErr < 1e-3,
    `1:1 inverse mouse compensation (m_yaw=0.022°) cancels all 30 AK47 recoil offsets exactly (maxErr=${maxCompExactErr.toExponential(2)}°)`,
  )
  check(
    compSpread.length === 30 && meanCompSpreadErr < 0.7 && meanCompSpreadErr < meanRawErr * 0.12,
    `compensated spray stays tight under live spread (mean ${meanCompSpreadErr.toFixed(2)}° vs uncompensated ${meanRawErr.toFixed(2)}°)`,
  )
}

console.log('3. Inaccuracy model: stationary, crouch, 34% counter-strafe threshold, running, airborne')
{
  const ak = WEAPONS.ak47
  const thresh = ACCURATE_SPEED_RATIO * ak.maxMoveSpeed
  const stand = computeWeaponInaccuracy(ak, { moveSpeed: 0, airborne: false, crouching: false, scoped: false, fireInaccuracyRad: 0 })
  const crouch = computeWeaponInaccuracy(ak, { moveSpeed: 0, airborne: false, crouching: true, scoped: false, fireInaccuracyRad: 0 })
  const counterStrafed = computeWeaponInaccuracy(ak, { moveSpeed: thresh * 0.95, airborne: false, crouching: false, scoped: false, fireInaccuracyRad: 0 })
  const moving = computeWeaponInaccuracy(ak, { moveSpeed: ak.maxMoveSpeed, airborne: false, crouching: false, scoped: false, fireInaccuracyRad: 0 })
  const airborne = computeWeaponInaccuracy(ak, { moveSpeed: 0, airborne: true, crouching: false, scoped: false, fireInaccuracyRad: 0 })
  check(
    stand.accurate &&
      stand.movePenaltyRad === 0 &&
      crouch.spreadRad < stand.spreadRad &&
      counterStrafed.movePenaltyRad === 0 &&
      counterStrafed.spreadRad === stand.spreadRad &&
      counterStrafed.accurate,
    `AK47 accurate when stationary (${stand.spreadRad.toFixed(4)}), crouched (${crouch.spreadRad.toFixed(4)}), and <=34% counter-strafed (${counterStrafed.spreadRad.toFixed(4)})`,
  )
  check(
    !moving.accurate && moving.movePenaltyRad > 0.05 && !airborne.accurate && airborne.airPenaltyRad >= 0.1,
    `AK47 severely penalized while running (${moving.spreadRad.toFixed(4)} rad) and airborne (${airborne.spreadRad.toFixed(4)} rad)`,
  )

  // Moving accuracy comparison: 6.7 Pistol & Mac-10 stay tight vs AK47 & AWP.
  const p57Move = computeWeaponInaccuracy(WEAPONS.sixSeven, { moveSpeed: WEAPONS.sixSeven.maxMoveSpeed, airborne: false, crouching: false, scoped: false, fireInaccuracyRad: 0 })
  const macMove = computeWeaponInaccuracy(WEAPONS.mac10, { moveSpeed: WEAPONS.mac10.maxMoveSpeed, airborne: false, crouching: false, scoped: false, fireInaccuracyRad: 0 })
  check(
    p57Move.movePenaltyRad < moving.movePenaltyRad * 0.25 && macMove.movePenaltyRad < moving.movePenaltyRad * 0.25,
    `6.7 Pistol (${p57Move.movePenaltyRad.toFixed(4)}) and Mac-10 (${macMove.movePenaltyRad.toFixed(4)}) maintain tight run-and-gun moving accuracy vs AK47 (${moving.movePenaltyRad.toFixed(4)})`,
  )
}

console.log('4. Semi-auto trigger discipline, Deagle .50 spam penalty & recovery, Mac-10 800 RPM')
{
  const eye = [0, 16, 0]
  const dir = [0, 0, -1]
  const audio = recorder()
  const tools = await createCombatTools(null, 'rgba16float', { combatAudio: audio.proxy }, { seed: 42 })

  // Deagle: holding trigger fires only 1 round (semi-auto), spamming builds bloom, waiting ~0.55 s recovers.
  tools.select('deagle')
  tools.primary(eye, dir, true)
  for (let i = 0; i < 30; i++) tools.update(1 / 60, eye, dir)
  check(tools.telemetry().mag === 6 && audio.calls.deagle?.length === 1, `Deagle semi-auto fires once while held (mag=${tools.telemetry().mag})`)
  tools.primary(eye, dir, false)

  // Spam 3 rapid shots (0.24 s apart) -> severe bloom; then wait 0.6 s -> recovers cleanly.
  for (let s = 0; s < 3; s++) {
    tools.primary(eye, dir, true)
    tools.primary(eye, dir, false)
    for (let f = 0; f < 15; f++) tools.update(1 / 60, eye, dir)
  }
  const spamSpread = tools.telemetry().spreadRad
  const spamRecoil = tools.telemetry().recoilDeg[0]
  for (let f = 0; f < 90; f++) tools.update(1 / 60, eye, dir) // 1.5 s recovery
  const recoveredSpread = tools.telemetry().spreadRad
  const recoveredRecoil = tools.telemetry().recoilDeg[0]
  check(
    spamSpread > 0.04 && recoveredSpread < 0.01 && recoveredRecoil < 0.5 && spamRecoil > recoveredRecoil * 4,
    `Deagle spam punishes spread (${spamSpread.toFixed(4)} -> ${recoveredSpread.toFixed(4)} rad) and recovers smoothly`,
  )

  // Crouch recovers Deagle faster than standing.
  const measureRecovery = async (crouching) => {
    const t = await createCombatTools(null, 'rgba16float', {}, { seed: 42 })
    t.select('deagle')
    t.setMovement({ speed: 0, airborne: false, crouching })
    t.primary(eye, dir, true)
    t.primary(eye, dir, false)
    for (let f = 0; f < 24; f++) t.update(1 / 60, eye, dir) // 0.40 s
    const sp = t.telemetry().spreadRad
    t.destroy()
    return sp
  }
  const recStand = await measureRecovery(false)
  const recCrouch = await measureRecovery(true)
  check(recCrouch < recStand, `Deagle crouching recovers faster than standing (${recCrouch.toFixed(4)} vs ${recStand.toFixed(4)} rad at 0.40 s)`)

  // Mac-10: 800 RPM full-auto empties 30 rounds in ~2.25 s.
  tools.select('mac10')
  tools.primary(eye, dir, true)
  for (let f = 0; f < 138; f++) tools.update(1 / 60, eye, dir) // 2.30 s
  tools.primary(eye, dir, false)
  check(
    tools.telemetry().mag === 0 && audio.calls.mac10?.length === 30,
    `Mac-10 800 RPM empties 30-rd mag in ~2.25 s (mag=${tools.telemetry().mag}, audio=${audio.calls.mac10?.length})`,
  )
  tools.destroy()
}

console.log('5. Magazine, KeyR reload, dry-fire clicks, swap cancellation, and Reset clear')
{
  const eye = [0, 16, 0]
  const dir = [0, 0, -1]
  const audio = recorder()
  const tools = await createCombatTools(null, 'rgba16float', { combatAudio: audio.proxy }, { seed: 99 })

  tools.select('deagle') // 7 rounds, infinite reserve
  for (let i = 0; i < 7; i++) {
    tools.primary(eye, dir, true)
    tools.primary(eye, dir, false)
    for (let f = 0; f < 15; f++) tools.update(1 / 60, eye, dir)
  }
  check(tools.telemetry().mag === 0, 'Deagle mag reaches 0 after 7 shots')
  // Trigger on empty mag emits dry-fire click.
  tools.primary(eye, dir, true)
  tools.primary(eye, dir, false)
  check(audio.calls.dryFire?.length === 1 && tools.telemetry().mag === 0, 'empty mag emits dryFire click without firing')

  // Start reload -> blocks firing, does not advance on dt=0, completes at reloadSec.
  check(tools.reload() === true && tools.telemetry().reloading === true && audio.calls.reload?.length === 1, 'reload() starts reload and plays reload audio')
  tools.update(0, eye, dir)
  check(tools.telemetry().reloadProgress === 0, 'paused frame (dt=0) does not advance reload timer')
  // Cancel mid-reload by switching to the 6.7 Pistol and back.
  for (let f = 0; f < 60; f++) tools.update(1 / 60, eye, dir) // 1.0 s < 2.2 s
  tools.select('sixSeven')
  tools.select('deagle')
  check(!tools.telemetry().reloading && tools.telemetry().mag === 0 && tools.telemetry().reserve === Infinity, 'weapon swap cancels reload cleanly with infinite reserve')

  // Full reload completes cleanly without depleting infinite reserve.
  check(tools.reload() === true, 're-starting reload succeeds')
  for (let f = 0; f < 140; f++) tools.update(1 / 60, eye, dir) // 2.33 s > 2.2 s
  check(!tools.telemetry().reloading && tools.telemetry().mag === 7 && tools.telemetry().reserve === Infinity, `reload refills mag with infinite reserve (mag=${tools.telemetry().mag}, reserve=${tools.telemetry().reserve})`)

  // Clear (world Reset) refills all magazines and keeps infinite reserves.
  tools.clear()
  check(tools.telemetry().mag === 7 && tools.telemetry().reserve === Infinity, 'clear() resets firearm mag & infinite reserve on world Reset')
  tools.destroy()
}

console.log('6. AWP bolt-action cycle (1.45 s), 2-stage zoom (2.2x / 4.5x), scoped accuracy & knockdown')
{
  const eye = [0, 16, 0]
  const dir = [0, 0, -1]
  const audio = recorder()
  const calibers = []
  const tools = await createCombatTools(
    null,
    'rgba16float',
    {
      combatAudio: audio.proxy,
      ballisticsFire: (cal) => {
        calibers.push(cal)
        return calibers.length
      },
    },
    { seed: 7 },
  )

  tools.select('awp')
  tools.setMovement({ speed: 0, airborne: false, crouching: false })
  const unscoped = tools.telemetry()
  check(unscoped.hasScope && unscoped.zoomStage === 0 && unscoped.spreadRad > 0.045 && !unscoped.accurate, `AWP hipfire has severe unscoped spread (${unscoped.spreadRad.toFixed(4)} rad)`)

  // Right-click cycles 0 -> 1 (2.2x) -> 2 (4.5x) -> 0 (1x).
  tools.secondary(eye, dir)
  const z1 = tools.telemetry()
  tools.secondary(eye, dir)
  const z2 = tools.telemetry()
  tools.secondary(eye, dir)
  const z0 = tools.telemetry()
  check(
    z1.zoomStage === 1 &&
      z1.zoomFactor === 2.2 &&
      z1.spreadRad < 0.001 &&
      z1.accurate &&
      z2.zoomStage === 2 &&
      z2.zoomFactor === 4.5 &&
      z0.zoomStage === 0 &&
      audio.calls.awpZoom?.length === 3,
    `AWP 2-stage zoom cycles 1x -> 2.2x -> 4.5x -> 1x with pinpoint scoped accuracy (${z1.spreadRad.toFixed(5)} rad)`,
  )

  // Scoped while moving -> severely inaccurate.
  tools.secondary(eye, dir) // stage 1
  tools.setMovement({ speed: WEAPONS.awp.scopedMoveSpeed, airborne: false, crouching: false })
  const scopedMove = tools.telemetry()
  check(!scopedMove.accurate && scopedMove.spreadRad > 0.05, `AWP moving while scoped is inaccurate (${scopedMove.spreadRad.toFixed(4)} rad)`)

  // Fire scoped AWP -> fires .338 (caliber 6), plays awp + awpBolt, unscopes during 1.45 s bolt, blocks premature shot, auto-rescopes after bolt.
  tools.setMovement({ speed: 0, airborne: false, crouching: false })
  tools.primary(eye, dir, true)
  tools.primary(eye, dir, false)
  const midBolt = tools.telemetry()
  check(
    calibers[0] === 6 &&
      midBolt.mag === 4 &&
      midBolt.zoomStage === 0 &&
      audio.calls.awp?.length === 1 &&
      audio.calls.awpBolt?.length === 1,
    'AWP fires caliber 6 (.338), plays awp + awpBolt audio, and drops scope during bolt cycle',
  )
  // Attempt premature shot at 0.8 s (< 1.45 s) -> blocked!
  for (let f = 0; f < 48; f++) tools.update(1 / 60, eye, dir)
  tools.primary(eye, dir, true)
  tools.primary(eye, dir, false)
  check(tools.telemetry().mag === 4 && tools.telemetry().zoomStage === 0, 'AWP blocks firing during 1.45 s bolt cycle')
  // Finish bolt cycle (total 1.50 s > 1.45 s) -> auto-rescopes to stage 1 and allows next shot!
  for (let f = 0; f < 45; f++) tools.update(1 / 60, eye, dir)
  const postBolt = tools.telemetry()
  check(postBolt.zoomStage === 1 && postBolt.boltProgress === 0, `AWP auto-rescopes to stage ${postBolt.zoomStage} once 1.45 s bolt finishes`)
  tools.primary(eye, dir, true)
  tools.primary(eye, dir, false)
  check(tools.telemetry().mag === 3, 'AWP fires cleanly after bolt cycle completes')

  // Verify lethal knockdown profiles: AK47 1-tap headshot, AWP 1-shot torso & massive knockdown.
  const akHead = resolveShotImpact(BONE.Head, [0, 0, -1], 'rifle', { caliber: 1 })
  const awpChest = resolveShotImpact(BONE.Chest, [0, 0, -1], 'rifle', { caliber: 6 })
  check(akHead.fatal && awpChest.fatal && Math.hypot(...awpChest.impulse) > 850, `AK47 1-tap headshot (fatal=${akHead.fatal}) and AWP torso knockdown (fatal=${awpChest.fatal}, |J|=${Math.hypot(...awpChest.impulse).toFixed(0)})`)

  tools.destroy()
}

console.log('7. Live core.wasm counter-strafe stop timing & ballistics_fire calibers 5 & 6')
{
  const wasmBytes = readFileSync(new URL('../../engine/page/core.wasm', import.meta.url))
  const wasmModule = new WebAssembly.Module(wasmBytes)
  const freshCore = () => new WebAssembly.Instance(wasmModule, {}).exports

  // Verify ballistics_fire accepts calibers 5 (5.7mm) and 6 (.338) without panic.
  {
    const core = freshCore()
    const pid5 = core.ballistics_fire(5, 705, 40, 4070, 1, 0, 0)
    const pid6 = core.ballistics_fire(6, 705, 40, 4070, 1, 0, 0)
    check(pid5 > 0 && pid6 > 0 && pid6 !== pid5, `core.wasm ballistics_fire spawns Pistol57 (id=${pid5}) and Sniper338 (id=${pid6})`)
  }

  // Measure on-foot counter-strafe vs coasting directly on compiled core.wasm!
  const measureWasm = (counter) => {
    const core = freshCore()
    const ground = core.ground_at(691, 4079)
    core.living_figure(691, ground + 5, 4079, ...BODY)
    const id = core.living_last()
    const motor = numbers(ON_FOOT)
    const ptr = core.edits_room(motor.length)
    new Float32Array(core.memory.buffer, ptr, motor.length).set(motor)
    core.living_motor(id, motor.length)

    let lastPos = null
    const step = (go, side, nSteps) => {
      for (let i = 0; i < nSteps; i++) {
        core.living_walk(id, 0, go, side, 0, 0)
        const words = core.bodies_advance(1 / 120)
        if (words > 0) {
          const told = read(new Uint32Array(core.memory.buffer, core.bodies_words(), words))
          const mv = told.moves.find((m) => m.id === id)
          if (mv) lastPos = mv.pos
        }
      }
      return lastPos
    }

    // Settle, then run sideways (+Z) for 0.5 s to reach the 45 cells/s a weapon in the hands allows (a sprint is 70).
    const armed = 45
    step(0, 0, 180)
    step(0, armed / ON_FOOT.top, 60)

    const thresh = ACCURATE_SPEED_RATIO * armed
    let prevZ = step(0, armed / ON_FOOT.top, 1)[2]
    let tAcc = Infinity
    let tStop = Infinity
    for (let k = 1; k <= 60; k++) {
      const cur = step(0, counter ? -1 : 0, 1)
      const vz = (cur[2] - prevZ) * 120
      prevZ = cur[2]
      const t = k / 120
      if (!Number.isFinite(tAcc) && Math.abs(vz) <= thresh) tAcc = t
      if (!Number.isFinite(tStop) && vz <= 1.5) {
        tStop = t
        break
      }
    }
    return { tAcc, tStop }
  }

  const strafe = measureWasm(true)
  const coast = measureWasm(false)
  check(
    strafe.tStop >= 0.07 && strafe.tStop <= 0.125 && strafe.tAcc < coast.tAcc * 0.55 && strafe.tStop < coast.tStop * 0.55,
    `core.wasm counter-strafe stops in ${(strafe.tStop * 1000).toFixed(1)} ms (accurate at ${(strafe.tAcc * 1000).toFixed(1)} ms) vs coast ${(coast.tStop * 1000).toFixed(1)} ms`,
  )
}

console.log('A shot from cover waits for the body to be out (#2568)')
{
  const eye = [0, 20, 0], ahead = [0, 0, -1]
  const tools = await createCombatTools(null, 'rgba16float', { raycast: (o, d, max) => ({ pos: o.map((v, a) => v + d[a] * max), normal: [0, 0, 1], dist: max, bodyId: 0 }), shockwaveBlast: () => 1 })
  const move = (covered) => tools.setMovement({ speed: 0, airborne: false, crouching: false, covered })
  const run = (n) => { for (let i = 0; i < n; i++) tools.update(1 / 60, eye, ahead) }
  for (const gun of ['deagle', 'ak47', 'rocket']) {
    tools.select(gun); move(false); run(30)
    const shots = () => gun === 'rocket' ? tools.state().rocket.fired : tools.telemetry().mag
    const full = shots()
    move(true)
    tools.primary(eye, ahead, true); tools.primary(eye, ahead, false)
    run(6)
    check(shots() === full && tools.raised, `${gun}: pulled behind cover it is raised and nothing is fired yet`)
    move(false); run(2)
    check(Math.abs(shots() - full) === 1, `${gun}: out, that one shot goes (${full} to ${shots()})`)
    run(60)
    check(Math.abs(shots() - full) === 1 && !tools.raised, `${gun}: and no other; the weapon comes down`)
    move(true)
    tools.primary(eye, ahead, true); tools.primary(eye, ahead, false)
    run(70); move(false); run(10)
    check(Math.abs(shots() - full) === 1, `${gun}: a pull that never got out is forgotten`)
  }
}

if (failures.length) {
  console.error(`\n${failures.length} weapon-roster-recoil check(s) failed`)
  process.exit(1)
}
console.log('\nevery weapon-roster-recoil check passed')
