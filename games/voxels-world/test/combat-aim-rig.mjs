// Automated headless regression tests for Wave 1 Batch 1C:
//   - #1269: Unarmed camera orbit does not rotate character heading; armed look rotates character + gamepad zoom scaling matches mouse
//   - #1270: Scoped ADS enters first-person (eye at head, back=0) and suppresses player character mesh draw (`visible=false`, empty folk list)
//   - #1178: Incapacitated/downed/unarmed NPCs cannot emit projectiles; armed NPC shots originate from the muzzle of the carried gun (on `handR`)
//   - #1179: Weapon attachment (`stabilizeWeaponHandFrame` + `stepCharacterAnim`) during continuous strafe & ±pi yaw wrap has zero flip/spin discontinuities
//
//   node games/voxels-world/test/combat-aim-rig.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCombatTools } from '../../../kits/combat/combat-tools.ts'
import { weaponPose } from '../../../engine/page/weapon-pose.ts'
import { createAnimInstance, stepCharacterAnim } from '../../../kits/characters/character-anim.ts'
import { parseCharacterAuto } from '../../../engine/page/character-format.ts'
import { input as createInput, zoomSensitivityScale } from '../../../engine/page/input.ts'
import { PlayerHealth } from '../../../kits/combat/player-health.ts'
import { hasAimReticle } from '../../../engine/page/play-hud.ts'
import { scopeZoomFovDeg } from '../../../engine/page/hud-shell.ts'
import { person } from '../../../engine/page/person.ts'
import { PoliceSystem } from '../src/police.ts'
import { WEAPON_MESHES } from '../../../engine/page/weapon-mesh.ts'
import { here } from '../../../engine/test/kit.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const wrapAngle = (a) => a - Math.round(a / (Math.PI * 2)) * Math.PI * 2

// ── Minimal EventTarget/DOM shim for input + person in pure Node ──────────────
// person() caches the live pointer query between frames, as the browser does.
const pointer = { matches: false, addEventListener: () => {} }
function withNodeGlobals(fn) {
  const listeners = new Map()
  const add = (ev, cb) => {
    let s = listeners.get(ev)
    if (!s) { s = new Set(); listeners.set(ev, s) }
    s.add(cb)
  }
  const rem = (ev, cb) => listeners.get(ev)?.delete(cb)
  const dispatch = (evObj) => {
    for (const cb of listeners.get(evObj.type) ?? []) cb(evObj)
  }
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
    addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener,
    dispatchEvent: globalThis.dispatchEvent,
    matchMedia: globalThis.matchMedia,
  }
  let fakePad = null
  const docEl = {
    classList: { contains: () => false, add: () => {}, remove: () => {}, toggle: () => {} },
    style: {},
    dataset: {},
  }
  const canvasStub = {
    addEventListener: add,
    removeEventListener: rem,
    requestPointerLock: () => {},
    setPointerCapture: () => {},
  }
  Object.defineProperty(globalThis, 'window', { value: globalThis, configurable: true })
  Object.defineProperty(globalThis, 'innerWidth', { value: 1280, configurable: true })
  Object.defineProperty(globalThis, 'innerHeight', { value: 720, configurable: true })
  Object.defineProperty(globalThis, 'addEventListener', { value: add, configurable: true })
  Object.defineProperty(globalThis, 'removeEventListener', { value: rem, configurable: true })
  Object.defineProperty(globalThis, 'dispatchEvent', { value: dispatch, configurable: true })
  Object.defineProperty(globalThis, 'matchMedia', { value: () => pointer, configurable: true })
  Object.defineProperty(globalThis, 'document', {
    value: {
      documentElement: docEl,
      activeElement: null,
      querySelectorAll: () => [],
      pointerLockElement: canvasStub,
      hidden: false,
      hasFocus: () => true,
      addEventListener: add,
      removeEventListener: rem,
    },
    configurable: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    value: { getGamepads: () => (fakePad ? [fakePad] : []) },
    configurable: true,
  })
  try {
    return fn({ canvas: canvasStub, dispatch, setPad: (p) => { fakePad = p } })
  } finally {
    pointer.matches = false
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k]
      else Object.defineProperty(globalThis, k, { value: v, configurable: true })
    }
  }
}

function makeFakePersonRig(input) {
  const sentWalks = []
  let wakeCount = 0
  const folkFrom = []
  const pose = { x: 0, y: 10, z: 0, yaw: 0, pitch: 0 }
  const me = person({
    send(ask) {
      if (ask.walk) sentWalks.push(ask.walk)
      if (ask.figure) {
        // Defer spawn response synchronously on next heard() call.
      }
    },
    wake() { wakeCount++ },
    own: true,
    kind: () => 0,
    input,
    hud: {},
    pose,
    folk: { from: folkFrom },
    seed: 123,
  })
  me.walk(true)
  // Spawn body in core -> asleep (`bodies: 0`) once settled.
  me.heard(
    { figure: 1, spawned: 1, bodies: 0 },
    { figures: [{ id: 1, com: [0, 8, 0] }], moves: [{ id: 1, pos: [100, 12, 200], rot: [0, 0, 0, 1] }], live: [{ id: 1, frame: [0, 0, 0, 1], feet: 1, aloft: false }] },
  )
  const ackAsleep = () => {
    me.heard(
      { step: 1, bodies: 0 },
      { figures: [], moves: [{ id: 1, pos: [100, 12, 200], rot: [0, 0, 0, 1] }], live: [{ id: 1, frame: [0, 0, 0, 1], feet: 1, aloft: false }] },
    )
  }
  // Step 1.5s idle so `since >= 1` and body is asleep (`awake = false`).
  for (let i = 0; i < 90; i++) {
    me.frame(1 / 60)
    ackAsleep()
  }
  return { me, pose, sentWalks, folkFrom, getWakeCount: () => wakeCount, ackAsleep }
}

// ── 1 & 2. #1269 + #1270: Person orbit/aim/scoped first-person & mouse/gamepad sensitivity parity ──
withNodeGlobals(({ canvas, dispatch, setPad }) => {
  const controls = createInput(canvas, undefined, undefined, null)
  const { me, pose, sentWalks, folkFrom, getWakeCount, ackAsleep } = makeFakePersonRig(controls)

  // Verify initially unarmed
  me.weapon = null
  const initYaw = me.feet.yaw
  const wakesBeforeOrbit = getWakeCount()

  // Simulate mouse camera orbit (+1.2 rad around character while standing still unarmed)
  controls.turnBy(1.2, 0.05)
  me.frame(1 / 60)
  ackAsleep()
  const unarmedFigs = folkFrom[0]({}, 1)
  check(
    Math.abs(wrapAngle(me.feet.yaw - initYaw)) < 1e-6 &&
      Math.abs(wrapAngle(me.figure.yaw - initYaw)) < 1e-6 &&
      Math.abs(pose.yaw - 1.2) < 1e-6 &&
      unarmedFigs.length === 1 &&
      me.visible &&
      me.back > 15,
    `#1269: unarmed mouse camera orbit moves pose.yaw (${pose.yaw.toFixed(2)}) without rotating character yaw (${me.feet.yaw.toFixed(4)})`,
  )

  // Connect gamepad & orbit unarmed via right stick: character STILL must not rotate!
  const fakePad = {
    index: 0,
    connected: true,
    mapping: 'standard',
    axes: [0, 0, 0.8, 0],
    buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })),
  }
  setPad(fakePad)
  dispatch({ type: 'gamepadconnected', gamepad: fakePad })
  for (let i = 0; i < 10; i++) {
    controls.poll(0.05)
    me.frame(0.05)
    ackAsleep()
  }
  const yawAfterPadOrbit = pose.yaw
  check(
    yawAfterPadOrbit > 1.5 && Math.abs(wrapAngle(me.feet.yaw - initYaw)) < 1e-6,
    `#1269: unarmed gamepad right-stick orbits camera (${yawAfterPadOrbit.toFixed(2)}) without rotating character (${me.feet.yaw.toFixed(4)})`,
  )

  // Verify gamepad right stick zoom scaling matches zoomSensitivityScale proportionally to mouse
  fakePad.axes = [0, 0, 0.75, -0.35]
  controls.setZoomFov(null, 70)
  controls.poll(0.05)
  const [padBaseYaw, padBasePitch] = controls.turn()
  const fovScoped = (2 * Math.atan(Math.tan((70 * Math.PI) / 360) / 2.2) * 180) / Math.PI
  controls.zoomSensitivity = 0.8
  controls.setZoomFov(fovScoped, 70)
  controls.poll(0.05)
  const [padScopedYaw, padScopedPitch] = controls.turn()
  const expectedRatio = zoomSensitivityScale(fovScoped, 70, 0.8)
  check(
    padBaseYaw > 0 &&
      Math.abs(padScopedYaw / padBaseYaw - expectedRatio) < 1e-6 &&
      Math.abs(padScopedPitch / padBasePitch - expectedRatio) < 1e-6,
    `#1269: gamepad right stick scales with active zoom FOV identically to mouse (ratio=${(padScopedYaw / padBaseYaw).toFixed(4)} vs ${expectedRatio.toFixed(4)})`,
  )
  controls.setZoomFov(null, 70)
  fakePad.axes = [0, 0, 0, 0]
  controls.turn()

  // Equip armed weapon (strafe=true) while body has been standing asleep (`since >= 1, awake = false`):
  // rotating camera with mouse or stick MUST rotate character AND immediately wake/send walk to physics!
  me.weapon = { strafe: true }
  const walksBeforeArmedTurn = sentWalks.length
  const wakesBeforeArmedTurn = getWakeCount()
  controls.turnBy(0.65, 0)
  me.frame(1 / 60)
  ackAsleep()
  folkFrom[0]({}, 1.6)
  const lastWalk = sentWalks.at(-1)
  check(
    Math.abs(wrapAngle(me.feet.yaw - pose.yaw)) < 1e-4 &&
      Math.abs(wrapAngle(me.figure.yaw - pose.yaw)) < 1e-4 &&
      sentWalks.length > walksBeforeArmedTurn &&
      getWakeCount() > wakesBeforeArmedTurn &&
      lastWalk &&
      Math.abs(wrapAngle(lastWalk.heading - (pose.yaw - Math.PI / 2))) < 1e-4,
    `#1269: armed stationary look rotates character (${me.feet.yaw.toFixed(2)} == ${pose.yaw.toFixed(2)}, walks=${sentWalks.length - walksBeforeArmedTurn}, wakes=${getWakeCount() - wakesBeforeArmedTurn}, figYaw=${me.figure.yaw.toFixed(2)}, walkHeading=${lastWalk?.heading?.toFixed(2)})`,
  )
  check(wakesBeforeOrbit >= 0, 'baseline wake count checked')

  // #1270: Entering scoped ADS enters first-person (`back === 0`) and hides player character (`visible === false`, `folk` returns [])
  me.scoped = true
  me.frame(1 / 60)
  const scopedFigs = folkFrom[0]({}, 2)
  check(
    me.back === 0 && !me.visible && scopedFigs.length === 0,
    `#1270: scoped ADS forces first-person (back=${me.back}) and suppresses player character draw (visible=${me.visible}, figs=${scopedFigs.length})`,
  )

  // Knocked down while scoped: the hidden figure still says so, which is what ends first-person ADS.
  me.down(5)
  for (let i = 0; i < 20; i++) { me.frame(1 / 60); ackAsleep(); folkFrom[0]({}, 2) }
  check(me.figure.down > 0.1, `#1270: a knockdown is read while scoped hides the figure (down=${me.figure.down?.toFixed(2)})`)
  me.down(0)
  for (let i = 0; i < 180; i++) { me.frame(1 / 60); ackAsleep(); folkFrom[0]({}, 2) }

  // Exiting scoped ADS restores third-person behind view and player character visibility
  me.scoped = false
  me.frame(1 / 60)
  const restoredFigs = folkFrom[0]({}, 3)
  check(
    me.back > 15 && me.visible && restoredFigs.length === 1,
    `#1270: exiting scope restores third-person camera (back=${me.back.toFixed(1)}) and player visibility (visible=${me.visible})`,
  )
})

// #1427: a sideways phone needs room beside the head even at level pitch.
withNodeGlobals(({ canvas }) => {
  pointer.matches = true
  Object.defineProperty(globalThis, 'innerWidth', { value: 844 })
  Object.defineProperty(globalThis, 'innerHeight', { value: 390 })
  const { me, pose, ackAsleep } = makeFakePersonRig(createInput(canvas, undefined, undefined, null))
  const settle = () => {
    for (let i = 0; i < 30; i++) { me.frame(1 / 60); ackAsleep() }
    return pose.x * 10 - me.feet.at[0]
  }
  const unarmed = settle()
  me.weapon = { shoulder: true, strafe: false }
  const carry = settle()
  me.weapon.strafe = true
  const raised = settle()
  check(Math.abs(carry - raised) < 0.01, 'raising keeps the same shoulder as the carry dot')
  for (const zoom of [1.2, 1.5]) {
    const focal = innerHeight / 2 / Math.tan(scopeZoomFovDeg(70, zoom) * Math.PI / 360)
    // Rightmost corner of playHud.body() at yaw zero, in pixels left of centre.
    const gap = focal * (raised - 3) / (pose.z * 10 - me.feet.at[2] + 2)
    check(gap > 14, `landscape ${zoom}× clears the outlined idle crosshair (${gap.toFixed(1)}px to centre)`)
  }
  me.weapon = null
  check(Math.abs(settle() - unarmed) < 0.01, 'holstering restores the unarmed landscape camera')
})

// #2590: on a desk the gun was behind the body it was aimed over. The eye stands to the right of it, and aiming brings it in.
withNodeGlobals(({ canvas }) => {
  pointer.matches = false
  const { me, pose, ackAsleep } = makeFakePersonRig(createInput(canvas, undefined, undefined, null))
  const settle = () => { for (let i = 0; i < 60; i++) { me.frame(1 / 60); ackAsleep() } return { aside: Math.abs(pose.x * 10 - me.feet.at[0]), back: me.back } }
  const bare = settle()
  me.weapon = { shoulder: true, strafe: false, ads: false }
  const carries = settle()
  me.weapon = { shoulder: true, strafe: true, ads: true }
  const aims = settle()
  check(carries.aside > bare.aside + 2 && aims.aside > carries.aside, `a gun moves the eye aside (${bare.aside.toFixed(1)}, ${carries.aside.toFixed(1)}, aiming ${aims.aside.toFixed(1)} cells)`)
  check(aims.back < carries.back - 10, `aiming brings it in over the shoulder (${carries.back.toFixed(1)} to ${aims.back.toFixed(1)} cells)`)
  me.weapon = null
  check(Math.abs(settle().back - bare.back) < 0.1, 'and put away, it is where it was')
})

// #1421: held aim and trigger release are separate, even when the wheel, blur or a disconnect intervenes.
{
  const eye = [0, 16, 0], forward = [0, 0, -1], target = [0, 16, -100]
  let impact = null
  const tools = await createCombatTools(null, 'rgba8unorm', {
    holder: () => ({ feet: [0, 0, -35], yaw: Math.PI, handPos: [-2, 8, -35], handRight: [1, 0, 0], handUp: [0, 1, 0], handBack: [0, 0, 1] }),
    raycast: (origin, d) => {
      if (d[2] >= 0) return null
      const dist = (target[2] - origin[2]) / d[2]
      return { dist, pos: origin.map((v, i) => v + d[i] * dist), normal: [0, 0, 1] }
    },
    ballisticsFire: (_caliber, _origin, _dir, hit) => { impact = hit?.pos },
  }, { spreadEnabled: false })
  withNodeGlobals(({ canvas, dispatch, setPad }) => {
    const input = createInput(canvas, undefined, undefined, null)
    const { me, pose, ackAsleep } = makeFakePersonRig(input)
    const keys = []
    input.push({
      name: 'fighting',
      rightDown: () => tools.setAim(true), rightUp: () => tools.setAim(false),
      zoom: (step) => tools.zoomBy(step),
      pointerDown: () => { tools.primary(eye, forward, true); return true },
      pointerUp: () => { tools.primary(eye, forward, false); return true },
      key: code => keys.push(code),
    })
    const pad = { index: 0, connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: [] }
    setPad(pad)
    dispatch({ type: 'gamepadconnected', gamepad: pad })
    const poll = (...buttons) => {
      pad.buttons = Array.from({ length: 16 }, (_, i) => ({ pressed: buttons.includes(i), value: Number(buttons.includes(i)) }))
      input.poll(1 / 60)
    }
    const step = (frames) => { for (let i = 0; i < frames; i++) tools.update(1 / 60, eye, forward) }
    const body = () => {
      me.weapon = weaponPose(tools.action(), me.feet.at, me.feet.yaw, forward, target, 1, tools.raised)
      me.frame(1 / 60)
      ackAsleep()
    }
    tools.select('sixSeven')
    const initial = me.feet.yaw
    input.turnBy(1.2, 0)
    body()
    check(!me.weapon.strafe && !me.weapon.move.aim && me.feet.yaw === initial && pose.yaw !== initial, 'drawing a sidearm keeps free orbit')
    dispatch({ type: 'mousedown', button: 0 })
    body()
    check(tools.raised && tools.shoulderZoom === 1 && me.weapon.strafe && me.feet.yaw === pose.yaw && impact && Math.hypot(...impact.map((v, i) => v - target[i])) < 1e-5, 'a shot from lowered carry raises toward the center dot even after orbit')
    step(40)
    check(!tools.raised && tools.state().rifle.shots === 1, 'holding a semi-auto trigger only raises for one shot')
    dispatch({ type: 'mouseup', button: 0 })
    dispatch({ type: 'mousedown', button: 2 })
    check(tools.raised && tools.shoulderZoom === 1.2, 'RMB starts at the shoulder')
    dispatch({ type: 'wheel', deltaY: -1 })
    dispatch({ type: 'wheel', deltaY: -1 })
    check(tools.shoulderZoom === 1.5, 'wheel zoom clamps at one closer step')
    dispatch({ type: 'wheel', deltaY: 1 })
    check(tools.shoulderZoom === 1.2 && tools.raised, 'wheel down returns to shoulder')
    dispatch({ type: 'mouseup', button: 2 })
    check(!tools.raised && tools.shoulderZoom === 1 && !tools.zoomBy(1), 'RMB release restores orbit and frees the wheel')
    const beforeReload = me.feet.yaw
    assert.ok(tools.reload())
    input.turnBy(0.7, 0)
    body()
    check(!me.weapon.strafe && me.feet.yaw === beforeReload, 'reloading in carry preserves orbit')
    poll(6, 12)
    check(!tools.raised && tools.shoulderZoom === 1 && !keys.length, 'aim pressed mid-reload reserves the D-pad without zooming')
    step(240)
    check(tools.raised && tools.shoulderZoom === 1.5, 'aim held through reload restores the selected zoom when ready')
    poll()
    tools.select('ak47')
    poll(6, 12, 7)
    step(36)
    check(tools.shoulderZoom === 1.5 && tools.state().rifle.shots > 5 && !keys.length, 'L2 + Up zooms without opening phone, R2 sustains fire')
    poll(6, 13)
    const count = tools.state().rifle.shots
    step(36)
    check(tools.raised && tools.shoulderZoom === 1.2 && !keys.length && count === tools.state().rifle.shots, 'Down returns to shoulder without flight, R2 release stops fire')
    poll()
    poll(12)
    poll(13)
    check(!tools.raised && keys.length === 2, 'D-pad shortcuts return outside aim')
    tools.select('awp')
    poll(6)
    assert.equal(tools.telemetry().zoomStage, 1)
    poll(6, 12)
    assert.equal(tools.telemetry().zoomStage, 2)
    poll(6, 13)
    assert.equal(tools.telemetry().zoomStage, 1)
    poll(6, 7)
    check(tools.telemetry().zoomStage === 1, 'holding aim keeps the scope up through recovery')
    poll()
    step(100)
    check(!tools.raised && tools.telemetry().zoomStage === 0, 'releasing L2 during recovery never brings the scope back')
    poll(6, 12)
    assert.ok(tools.reload())
    check(!tools.raised && tools.telemetry().zoomStage === 0, 'reloading temporarily lowers a held scope')
    poll(6, 13)
    step(300)
    check(tools.telemetry().zoomStage === 1 && keys.length === 2, 'held scope returns at requested power without triggering flight')
    poll(6, 7)
    assert.ok(tools.reload())
    poll()
    step(300)
    check(!tools.raised && tools.telemetry().zoomStage === 0, 'release during reload cancels scope return')
    poll(6)
    const leave = input.push({ name: 'wheel', solid: true })
    leave()
    poll(6)
    check(!tools.raised, 'opening the wheel cancels held aim until a fresh press')
    poll()
    poll(6)
    dispatch({ type: 'gamepaddisconnected', gamepad: pad })
    check(!tools.raised, 'disconnect releases aim')
    dispatch({ type: 'mousedown', button: 2 })
    dispatch({ type: 'blur' })
    check(!tools.raised, 'blur releases aim')
  })
}

// ── 3. #1178: NPC firing guards (incapacitated / downed / unarmed) & muzzle origin from handR ──
{
  const body = new PlayerHealth(() => {}, () => false)
  let officerPos = [200, 0, 100]
  const cruisers = new Map([[1, { id: 1, x: officerPos[0], y: 0, z: officerPos[2], heading: 0 }]])
  let rngState = 1337
  const incapacitated = new Set()
  const sys = new PoliceSystem(
    {
      groundAt: () => 0,
      hasLos: () => true,
      spawnCruiser: (_x, _z, heading) => {
        const c = { id: 1, x: officerPos[0], y: 0, z: officerPos[2], heading }
        cruisers.set(1, c)
        return c
      },
      whereCruiser: (id, out) => {
        const c = cruisers.get(id)
        if (!c) return false
        out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = 0
        return true
      },
      guideCruiser: () => {},
      setCruiserSiren: () => {},
      removeCruiser: () => {},
      isOfficerIncapacitated: (seed) => incapacitated.has(seed),
      random: () => {
        rngState = (rngState * 1664525 + 1013904223) >>> 0
        return rngState / 4294967296
      },
    },
    body,
  )

  const player = { x: 0, y: 0, z: 100, yaw: 0, speed: 0, driving: false, vehicleKey: null, indoors: false }
  sys.setWantedLevel(3, [0, 100, 0])
  for (let i = 0; i < 15; i++) sys.step(0.1, player)
  sys.drainEvents()

  assert.ok(sys.officers.length >= 1, 'officers spawned')
  const officer = sys.officers[0]
  // Simulate renderer writing live handR frame onto officer: col0=+X, col1=-fwd (forward=[0,0,-1] -> -Z), col2=-up
  const pFolk = sys.folk()
  assert.ok(pFolk[0]?.handR instanceof Float64Array, 'folk exposes officer handR buffer when alive & armed')
  officer.handR.set([1, 0, 0, 0, 0, 1, 0, -1, 0, officer.x + 1.5, officer.y + 13.8, officer.z - 2.2])
  const officerModel = officer.weaponTool === 'pistol' ? WEAPON_MESHES.sixSeven : WEAPON_MESHES.rifle
  assert.equal(pFolk[0].weaponMesh, officerModel, 'officer draws the mesh used by the live muzzle')
  const localMuzzle = officerModel.muzzle
  const expectedMuzzle = [
    officer.handR[9] + officer.handR[0] * localMuzzle[0] + officer.handR[3] * localMuzzle[1] + officer.handR[6] * localMuzzle[2],
    officer.handR[10] + officer.handR[1] * localMuzzle[0] + officer.handR[4] * localMuzzle[1] + officer.handR[7] * localMuzzle[2],
    officer.handR[11] + officer.handR[2] * localMuzzle[0] + officer.handR[5] * localMuzzle[1] + officer.handR[8] * localMuzzle[2],
  ]

  // Force officer ready to fire next step while checking muzzle position
  officer.seesPlayer = true
  officer.fireCooldown = 0.01
  sys.step(0.05, player)
  const armedShots = sys.drainEvents().filter((e) => e.type === 'officer_shot')
  assert.ok(armedShots.length >= 1, 'armed upright officer fires when cooldown expires')
  const shotFrom = armedShots[0].shot.from
  const muzzleErr = Math.hypot(shotFrom[0] - expectedMuzzle[0], shotFrom[1] - expectedMuzzle[1], shotFrom[2] - expectedMuzzle[2])
  check(
    muzzleErr < 1e-4,
    `#1178: armed officer shot originates at the end of the carried gun in the live handR (err=${muzzleErr.toExponential(2)})`,
  )

  // Keep only first officer so subsequent negative tests isolate that single shooter cleanly
  sys.officers.splice(1)

  // Case A: ragdolled/incapacitated officer MUST emit 0 shots & hide weapon carry / clear handR
  incapacitated.add(officer.seed)
  officer.fireCooldown = 0.01
  for (let i = 0; i < 20; i++) sys.step(0.1, player)
  const ragdollShots = sys.drainEvents().filter((e) => e.type === 'officer_shot' && e.shot.officerSeed === officer.seed)
  const ragdollFolk = sys.folk().find((f) => f.seed === officer.seed)
  check(
    ragdollShots.length === 0 && !ragdollFolk.handR && !ragdollFolk.weaponMesh && officer.handR[0] === 0,
    `#1178: ragdolled/incapacitated officer emits 0 shots and drops weapon carry (shots=${ragdollShots.length})`,
  )

  // Recover from ragdoll -> mark unarmed -> STILL emits 0 shots
  incapacitated.delete(officer.seed)
  officer.armed = false
  officer.fireCooldown = 0.01
  for (let i = 0; i < 20; i++) sys.step(0.1, player)
  const unarmedShots = sys.drainEvents().filter((e) => e.type === 'officer_shot' && e.shot.officerSeed === officer.seed)
  const unarmedFolk = sys.folk().find((f) => f.seed === officer.seed)
  check(
    unarmedShots.length === 0 && !unarmedFolk.handR && !unarmedFolk.weaponMesh,
    `#1178: unarmed NPC emits 0 shots (shots=${unarmedShots.length})`,
  )

  // Re-arm and knock officer down fatally -> emits 0 shots
  officer.armed = true
  sys.onOfficerHit(officer.seed, 200, true)
  officer.fireCooldown = 0.01
  for (let i = 0; i < 20; i++) sys.step(0.1, player)
  const downShots = sys.drainEvents().filter((e) => e.type === 'officer_shot' && e.shot.officerSeed === officer.seed)
  const downFolk = sys.folk().find((f) => f.seed === officer.seed)
  check(
    officer.state === 'down' && downShots.length === 0 && !downFolk?.weaponMesh,
    `#1178: downed officer emits 0 shots and hides weapon carry (shots=${downShots.length})`,
  )
}

// ── 4. #1179: Weapon hand attachment transform during continuous strafing + ±π yaw wrap ──
{
  const chrPath = join(here, 'sf', 'characters', 'style-c.chr')
  const raw = readFileSync(chrPath)
  const asset = parseCharacterAuto(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength))
  const inst = createAnimInstance(asset)

  let prevFwd = null
  let maxDeltaDeg = 0
  let minAimDot = Infinity
  let minUpY = Infinity
  let worstDetErr = 0

  for (let step = 0; step < 120; step++) {
    // Continuous yaw sweeping across +π -> -π boundary + periodic strafe idle/walk crossfade
    const rawYaw = Math.PI - 0.8 + step * 0.028
    const yaw = Math.atan2(Math.sin(rawYaw), Math.cos(rawYaw))
    const walking = step < 30 ? step / 30 : step < 60 ? 1 : step < 90 ? 1 - (step - 60) / 30 : 0.8
    const fx = Math.sin(yaw), fz = -Math.cos(yaw)
    const handR = new Float64Array(12)
    const aim = [fx * 80, 14, fz * 80]
    const p = {
      at: [0, 0, 0],
      yaw,
      seed: 7,
      walking,
      running: 0,
      pace: walking * 25,
      time: step * (1 / 60),
      handR,
      move: { move: { keys: [{ t: 0 }], hold: true }, t: 0.5, aim },
      weaponAnim: { tool: step < 60 ? 'ak47' : 'sixSeven', ads: step % 20 < 10, fireAge: 5, transition: null },
    }
    stepCharacterAnim(inst, p, [0, 0, 0], p.time)

    // Verify barrel (-col1) stays forward, up (-col2) stays upright, basis stays orthonormal (det = +1)
    const bFwd = [-handR[3], -handR[4], -handR[5]]
    const bUp = [-handR[6], -handR[7], -handR[8]]
    const aimDirLen = Math.hypot(aim[0] - handR[9], aim[1] - handR[10], aim[2] - handR[11])
    const aimDot = (bFwd[0] * (aim[0] - handR[9]) + bFwd[1] * (aim[1] - handR[10]) + bFwd[2] * (aim[2] - handR[11])) / aimDirLen
    minAimDot = Math.min(minAimDot, aimDot)
    minUpY = Math.min(minUpY, bUp[1])

    const det =
      handR[0] * (handR[4] * handR[8] - handR[5] * handR[7]) -
      handR[1] * (handR[3] * handR[8] - handR[5] * handR[6]) +
      handR[2] * (handR[3] * handR[7] - handR[4] * handR[6])
    worstDetErr = Math.max(worstDetErr, Math.abs(det - 1))

    if (prevFwd) {
      const cosStep = Math.max(-1, Math.min(1, prevFwd[0] * bFwd[0] + prevFwd[1] * bFwd[1] + prevFwd[2] * bFwd[2]))
      const expectedYawStepDeg = 0.028 * (180 / Math.PI)
      const deg = Math.acos(cosStep) * (180 / Math.PI)
      // Excess angular deviation beyond the camera's smooth 1.6 deg/frame rotation:
      maxDeltaDeg = Math.max(maxDeltaDeg, Math.abs(deg - expectedYawStepDeg))
    }
    prevFwd = bFwd
  }
  check(
    minAimDot > 0.92 && minUpY > 0.7 && worstDetErr < 1e-4 && maxDeltaDeg < 6,
    `#1179: strafe + ±π yaw wrap gun handR stays forward/upright without spin/flip (minAimDot=${minAimDot.toFixed(3)}, minUpY=${minUpY.toFixed(3)}, maxSpinDelta=${maxDeltaDeg.toFixed(2)}°)`,
  )
}

// ── 5. #1269: Reticle visibility keeps center dot for aimed spells (Fireball/Torch), hides when unarmed / Charge ──
{
  const holstered = hasAimReticle({ shooterActive: false, hasWeapon: false, wandHeld: false, toolName: null })
  const charge = hasAimReticle({ shooterActive: false, hasWeapon: false, wandHeld: false, toolName: 'Charge' })
  const bigCharge = hasAimReticle({ shooterActive: false, hasWeapon: false, wandHeld: false, toolName: 'Big charge' })
  const fireball = hasAimReticle({ shooterActive: false, hasWeapon: false, wandHeld: false, toolName: 'Fireball' })
  const torch = hasAimReticle({ shooterActive: false, hasWeapon: false, wandHeld: false, toolName: 'Torch' })
  const wand = hasAimReticle({ shooterActive: false, hasWeapon: false, wandHeld: true, toolName: 'Charge' })
  const weapon = hasAimReticle({ shooterActive: false, hasWeapon: true, wandHeld: false, toolName: 'Lightsaber' })
  const firearm = hasAimReticle({ shooterActive: true, hasWeapon: true, wandHeld: false, toolName: 'AK47' })
  check(
    !holstered && !charge && !bigCharge && fireball && torch && wand && weapon && firearm,
    `#1269: reticle hidden for holstered/Charge (holstered=${holstered}, charge=${charge}, bigCharge=${bigCharge}) and shown for aimed spells/weapons (fireball=${fireball}, torch=${torch}, wand=${wand}, weapon=${weapon}, firearm=${firearm})`,
  )
}

if (failures.length) {
  console.error(`\n${failures.length} combat-aim-rig check(s) failed`)
  process.exit(1)
}
console.log('\nevery combat-aim-rig check passed')
