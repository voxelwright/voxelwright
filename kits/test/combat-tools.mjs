// Live combat and sports tools (#166): the melee arena's wasm exports (engine/core/src/melee_ffi.rs) on the
// real core.wasm, the tool state machines in kits/combat/combat-tools.ts (saber, rifle, rocket, laser,
// grapple, tennis) with a recorded world and sound, and in headless Chrome the tools' WebGPU pass: its
// shader compiles, a lit blade lights pixels in front of a depth wall and none behind it, an idle draw
// changes nothing, and the device reports no fault.
//
//   node kits/test/combat-tools.mjs        (after `npm --prefix engine run core`)
import { readFileSync } from 'node:fs'
import { start } from '../../engine/test/kit.mjs'
import { MeleeWasm, createCombatTools, decodeMeleeEvents, eyeFrame, quatTurn } from '../combat/combat-tools.ts'
import { createAnimInstance, stepCharacterAnim } from '../characters/character-anim.ts'
import { parseCharacterPack } from '../../engine/page/character-format.ts'
import { weaponPose, weaponWorks } from '../../engine/page/weapon-pose.ts'
import { WEAPON_MESHES } from '../../engine/page/weapon-mesh.ts'

const bytes = readFileSync(new URL('../../engine/page/core.wasm', import.meta.url))
const fresh = async () => (await WebAssembly.instantiate(bytes, {})).instance

// --headless runs the real Wasm and combat assertions without launching a browser.
const headless = process.argv.includes('--headless')
const localFailures = []
const harness = headless ? {
  failures: localFailures,
  check(ok, what) { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) localFailures.push(what) },
  finish(name) {
    if (localFailures.length) {
      console.error(localFailures.join('\n'))
      process.exitCode = 1
    } else console.log(`${name}: headless checks passed`)
  },
} : await start()
const { url, page: openPage, failures, finish } = harness
let passed = 0
const check = (ok, what) => {
  harness.check(ok, what)
  if (ok) passed++
}
const near = (a, b, eps) => Math.abs(a - b) <= eps
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const unit = (v) => { const l = Math.hypot(...v); return v.map((c) => c / l) }

/** Every call a mock makes, by name. */
function recorder() {
  const calls = {}
  const proxy = new Proxy({}, { get: (_, name) => (...args) => { (calls[name] ??= []).push(args); return name === 'saberIgnite' || name.startsWith('tennis') ? true : undefined } })
  return { calls, proxy }
}

try {
  // ── 1. The melee arena's exports on the real core.wasm ──
  {
    const melee = new MeleeWasm(await fresh())
    melee.reset()
    melee.setGround('none')
    check(melee.spawn('lightsaber', [0, 10, 0]) === 1 && melee.count() === 1, 'melee_spawn makes a lightsaber with id 1')
    check(melee.ignite(1, true) === 0, 'melee_ignite: a saber spawns retracted (extension 0)')
    for (let i = 0; i < 20; i++) melee.step(1 / 60)
    const pose = melee.pose(1)
    check(pose?.extension === 1 && near(pose.pos[1], 10, 0.5), `melee_pose after 1/3 s: extension ${pose?.extension}, held at y ${pose?.pos[1].toFixed(2)}`)
    const blade = melee.blade(1)
    check(blade?.lit && near(blade.tip[1] - blade.emitter[1], 10, 0.1), 'melee_blade: a lit 10-cell plasma blade')
    check(melee.driveHand(99, [0, 0, 0], [0, 0, 0, 1], 1 / 60) === null, 'melee_drive_hand refuses a weapon that is not there')

    // Plunge the blade point-down into a plane of earth and drag it: a kerf, carved once, glowing, then cooling.
    melee.reset()
    melee.setGround('plane', 0)
    const down = [1, 0, 0, 0] // half a turn about X: blade points -Y
    const id = melee.spawn('lightsaber', [0, 14, 0], down)
    melee.ignite(id, true)
    for (let i = 0; i < 20; i++) melee.driveHand(id, [0, 30, 0], down, 1 / 60)
    const carved = new Set()
    let twice = 0, kerfs = 0
    for (let f = 1; f <= 60; f++) {
      const t = f / 60
      const events = melee.driveHand(id, [12 * Math.min(1, Math.max(0, (t - 0.33) / 0.67)), 14 + 16 * Math.max(0, 1 - t * 6) - 6 * Math.min(1, t * 3), 0], down, 1 / 60)
      for (const e of events) if (e.type === 'kerf') {
        kerfs++
        for (let k = 0; k < e.cells.length; k += 3) {
          const key = `${e.cells[k]},${e.cells[k + 1]},${e.cells[k + 2]}`
          if (carved.has(key)) twice++
          carved.add(key)
        }
      }
    }
    check(kerfs > 3 && carved.size >= 12 && twice === 0, `melee_drive_hand kerf: ${kerfs} kerf records, ${carved.size} cells, ${twice} cut twice`)
    const hot = melee.glow()
    check(hot.length / 4 > 0 && Math.max(...hot.filter((_, i) => i % 4 === 3)) > 0.9, `melee_glow_count: ${hot.length / 4} glowing cells, hottest near 1`)
    melee.ignite(id, false)
    for (let i = 0; i < 150; i++) melee.step(1 / 30)
    check(melee.glow().length === 0, 'kerf glow cools away within five seconds')

    // The decoder skips records it does not know by their length.
    const words = new Uint32Array([0x63 | (2 << 8), 1, 2, 8 | (3 << 8), 4, 5, 6])
    const decoded = decodeMeleeEvents(words)
    check(decoded.length === 1 && decoded[0].type === 'ignite' && decoded[0].cell.join() === '4,5,6', 'event decoder skips an unknown record by its length')

    // The default ground: the solver's own cells in this instance (the city's rule here; no edits told).
    const inst = await fresh()
    const w = new MeleeWasm(inst)
    w.reset()
    w.setGround('world')
    const [gx, gz] = [705, 4070]
    const top = inst.exports.ground_at(gx, gz)
    const wid = w.spawn('lightsaber', [gx, top + 20, gz], down)
    w.ignite(wid, true)
    let worldKerf = 0, worst = 0
    const t0 = performance.now()
    for (let f = 1; f <= 60; f++) {
      const t = f / 60, s0 = performance.now()
      const ev = w.driveHand(wid, [gx + 10 * Math.max(0, t - 0.4), top + 20 - 14 * Math.min(1, t * 2.5), gz], down, 1 / 60)
      worst = Math.max(worst, performance.now() - s0)
      worldKerf += ev.filter((e) => e.type === 'kerf').length
    }
    const mean = (performance.now() - t0) / 60
    check(worldKerf > 0, `ground 'world': a saber cuts the solver's cells at (${gx}, ${top}, ${gz}) (${worldKerf} kerf records)`)
    console.log(`  ground 'world' frame: mean ${mean.toFixed(3)} ms, worst ${worst.toFixed(2)} ms (first touch builds the sector)`)
  }

  // ── 2. The tools' state machines, with a recorded world and sound ──
  const eye = [100, 16, 100]
  {
    const melee = new MeleeWasm(await fresh())
    melee.reset()
    const audio = recorder(), carves = []
    const tools = await createCombatTools(null, 'rgba16float', {
      melee, meleeGround: 'plane', groundAt: () => 8, combatAudio: audio.proxy,
      carveCells: (cells) => carves.push(cells.length / 3),
    })
    check(tools.drawList(eye, [0, 0, -1]).count === 0, 'fresh tools draw nothing')
    tools.select('saber')
    const aim = unit([0, -0.35, -1])
    tools.update(1 / 60, eye, aim)
    tools.primary(eye, aim, true)
    check(tools.state().saber.ignited && audio.calls.saberIgnite?.length === 1, 'saber: a click ignites it (saberIgnite)')
    check(weaponWorks(tools.action()), 'saber: lit, it is at work in the hand')
    let midDot = -1, sawSwing = false
    for (let f = 0; f < 60; f++) {
      tools.update(1 / 60, eye, aim)
      const s = tools.state().saber
      if (s.swinging) sawSwing = true
      if (f === 8) {
        const b = melee.blade(s.id)
        midDot = dot(unit([b.tip[0] - b.emitter[0], b.tip[1] - b.emitter[1], b.tip[2] - b.emitter[2]]), aim)
      }
    }
    const s = tools.state().saber
    check(sawSwing && !s.swinging && s.extension === 1, `saber: swing runs and returns to ready, extension ${s.extension}`)
    check(midDot > 0.6, `saber: mid-swing the blade sweeps through the aim (cos ${midDot.toFixed(2)})`)
    check(audio.calls.saberUpdate?.length > 30, 'saber: hum follows the blade every frame (saberUpdate)')
    // Swing at the ground a metre below the hand: the blade cuts it.
    for (let k = 0; k < 4; k++) {
      tools.swing()
      for (let f = 0; f < 30; f++) tools.update(1 / 60, eye, unit([0, -0.9, -0.5]))
    }
    const after = tools.state()
    check(after.saber.carved > 0 && carves.length > 0 && after.glowCells > 0, `saber: cuts the ground (${after.saber.carved} cells to carveCells, ${after.glowCells} glowing)`)
    const blade = melee.blade(after.saber.id)
    const { fwd } = eyeFrame(unit([0, -0.9, -0.5]))
    check(dot([blade.tip[0] - eye[0], blade.tip[1] - eye[1], blade.tip[2] - eye[2]], fwd) > 0, 'saber: the blade is in front of the eye')
    check(tools.drawList(eye, fwd).count >= 3, 'saber: blade, core and hilt are drawn')
    // A second lit blade held across the aim: the swing meets it in a plasma clash.
    const across = [0, 0, -Math.SQRT1_2, Math.SQRT1_2] // -90° about Z: blade along +X
    const foe = melee.spawn('lightsaber', [eye[0] - 5, eye[1] - 1.5, eye[2] - 8], across)
    melee.ignite(foe, true)
    const clashesBefore = tools.state().saber.clashes
    for (let k = 0; k < 3; k++) {
      tools.swing()
      for (let f = 0; f < 30; f++) tools.update(1 / 60, eye, unit([0, -0.1, -1]))
    }
    check(tools.state().saber.clashes > clashesBefore && audio.calls.saberClash?.length > 0, `saber: meets another blade in a plasma clash (${tools.state().saber.clashes - clashesBefore} clashes, saberClash)`)
    melee.remove(foe)

    // Put away, walk 300 cells, take it up again: it comes back in the hand, cutting nothing on the way.
    tools.select('rifle')
    check(melee.count() === 0, 'saber: put away leaves the arena')
    const far = [eye[0] + 300, eye[1], eye[2]]
    for (let f = 0; f < 10; f++) tools.update(1 / 60, far, [0, 0, -1])
    const carvesBefore = carves.length
    tools.select('saber')
    tools.ignite(true)
    for (let f = 0; f < 10; f++) tools.update(1 / 60, far, [0, 0, -1])
    const back = melee.pose(tools.state().saber.id)
    const gap = Math.hypot(back.pos[0] - far[0], back.pos[1] - far[1], back.pos[2] - far[2])
    check(melee.count() === 1 && gap < 8 && carves.length === carvesBefore, `saber: taken up 300 cells away it is in the hand (${gap.toFixed(1)} cells from the eye), nothing carved in transit`)
    // Run at 60 cells/s (6 m/s): the hilt keeps up with the hand.
    let lo = Infinity, hi = 0
    for (let f = 0; f < 90; f++) {
      const at = [far[0] + f, far[1], far[2]]
      tools.update(1 / 60, at, [0, 0, -1])
      if (f > 10) {
        const p = melee.pose(tools.state().saber.id)
        const d = Math.hypot(p.pos[0] - at[0], p.pos[1] - at[1], p.pos[2] - at[2])
        lo = Math.min(lo, d); hi = Math.max(hi, d)
      }
    }
    check(hi - lo < 2, `saber: running at 60 cells/s the hilt stays with the hand (distance to eye ${lo.toFixed(2)}..${hi.toFixed(2)})`)
    tools.secondary(far, [0, 0, -1])
    check(!tools.state().saber.ignited && audio.calls.saberRetract?.length >= 1, 'saber: secondary retracts it (saberRetract)')
    tools.destroy()
    check(melee.count() === 0, 'destroy removes the saber from the arena')
  }
  {
    // Ranged tools against a steel floor at y = 0 and, for the laser, a mirror at z = 50 facing +Z, then a wall at x = 60.
    const audio = recorder(), world = recorder()
    const raycast = (o, d, max) => {
      const hits = []
      if (d[1] < -1e-6) { const t = -o[1] / d[1]; if (t > 0) hits.push({ t, normal: [0, 1, 0], hard: true }) }
      if (d[2] < -1e-6) { const t = (50 - o[2]) / d[2]; const y = o[1] + d[1] * t; if (t > 0 && y > 0) hits.push({ t, normal: [0, 0, 1], mirror: true, hard: true }) }
      if (d[0] < -1e-6) { const t = (60 - o[0]) / d[0]; if (t > 0) hits.push({ t, normal: [1, 0, 0] }) }
      hits.sort((a, b) => a.t - b.t)
      const h = hits[0]
      if (!h || h.t > max) return null
      return { pos: [o[0] + d[0] * h.t, o[1] + d[1] * h.t, o[2] + d[2] * h.t], normal: h.normal, dist: h.t, hard: h.hard, mirror: h.mirror }
    }
    let rope = 7
    const tools = await createCombatTools(null, 'rgba16float', {
      raycast, combatAudio: audio.proxy,
      ballisticsFire: (...a) => { world.proxy.ballisticsFire(...a); return 1 },
      shockwaveBlast: (...a) => { world.proxy.shockwaveBlast(...a); return 1 },
      beamsFire: (...a) => { world.proxy.beamsFire(...a); return 2 },
      jointsAddRope: (...a) => { world.proxy.jointsAddRope(...a); return rope },
      jointsSetWinch: (...a) => { world.proxy.jointsSetWinch(...a); return 1 },
    })
    tools.select('rifle')
    const graze = unit([0, -0.12, 1]) // away from the mirror, low along the floor
    tools.primary(eye, graze, true)
    const r = tools.state().rifle
    check(world.calls.ballisticsFire?.[0]?.[0] === 1 && audio.calls.bulletCrack?.length === 1, 'rifle: fires a 5.56 round (ballisticsFire caliber 1, bulletCrack)')
    check(r.ricochets === 1 && audio.calls.ricochet?.length === 1, `rifle: a grazing shot off steel ricochets (${r.ricochets})`)
    check(tools.drawList(eye, graze).count > 0, 'rifle: tracer drawn')
    // The flash burns half a metre from the shooter's own arm: lit with a lamp's gloss it left a white spot on the sleeve (#2590).
    const flash = []
    tools.emitLights({ addPoint: (...l) => flash.push(l) })
    check(flash.length === 1 && flash[0][3] > 1 && flash[0][8] <= 0.4, `rifle: the flash lights what is near without a glint (${flash.map((l) => `power ${l[3].toFixed(1)}, gloss ${l[8]}`)})`)
    for (let f = 0; f < 30; f++) tools.update(1 / 60, eye, graze)
    check(tools.state().rifle.tracers === 0, 'rifle: tracers fade within half a second')

    tools.select('rocket')
    const steep = unit([0, -0.5, -1])
    tools.primary(eye, steep, true)
    check(tools.state().rocket.inFlight === 1 && !world.calls.shockwaveBlast, 'rocket: in flight, no blast yet')
    tools.update(1 / 60, eye, steep)
    check(tools.drawList(eye, steep).count > 0, 'rocket: drawn in flight')
    for (let f = 0; f < 30; f++) tools.update(1 / 60, eye, steep)
    const blast = world.calls.shockwaveBlast?.[0]
    check(blast && near(blast[0][1], 0, 0.01) && tools.state().rocket.blasts === 1 && audio.calls.shockwaveBoom?.length === 1, `rocket: blasts on the floor (shockwaveBlast at y ${blast?.[0][1].toFixed(2)}, shockwaveBoom)`)

    tools.select('laser')
    const level = unit([0, -0.02, -1])
    tools.primary(eye, level, true)
    for (let f = 0; f < 5; f++) tools.update(1 / 60, eye, level)
    const l = tools.state().laser
    check(l.firing && l.reflections >= 1 && world.calls.beamsFire?.length >= 5, `laser: beamsFire each frame, reflects off the mirror (${l.segments} segments)`)
    check(audio.calls.laserSizzle?.[0]?.[0]?.active === true, 'laser: sizzle held while firing')
    tools.primary(eye, level, false)
    check(!tools.state().laser.firing && audio.calls.laserSizzle.at(-1)[0].active === false, 'laser: release stops beam and sizzle')

    tools.select('grapple')
    check(tools.grappleClick(eye, [0, 1, 0]) === 'missed', 'grapple: a click at the sky anchors nothing')
    check(tools.grappleClick(eye, unit([0, -1, -0.2])) === 'anchored' && tools.action().trails && weaponWorks(tools.action()), 'grapple: first click anchors A, and its cable hangs from the hand')
    check(tools.grappleClick(eye, unit([0, -1, 0.6])) === 'linked' && world.calls.jointsAddRope?.length === 1, 'grapple: second click links A to B (jointsAddRope)')
    check(!tools.action().trails, 'grapple: linked, nothing hangs from the hand')
    tools.reel(1)
    tools.update(1 / 60, eye, level)
    check(world.calls.jointsSetWinch?.[0]?.join() === '7,30' && tools.state().grapple.winch === 30, 'grapple: reel winds the winch in (jointsSetWinch 7, 30)')
    for (let f = 0; f < 30; f++) tools.update(1 / 60, eye, level)
    check(world.calls.jointsSetWinch.at(-1).join() === '7,0' && tools.state().grapple.winch === 0, 'grapple: one notch winds for a moment, then the winch stops (jointsSetWinch 7, 0)')
    rope = 0
    tools.grappleClick(eye, unit([0, -1, -0.2]))
    check(tools.grappleClick(eye, unit([0, -1, 0.6])) === 'refused' && tools.state().grapple.cables === 1, 'grapple: a cable the solver refuses is not drawn as made')
    check(tools.drawList(eye, [0, -1, 0]).count >= 16, 'grapple: the cable is drawn as a sagging line')
    tools.destroy()
  }

  // ── 2b. Third-person character holding & swinging weapons ──
  {
    const melee = new MeleeWasm(await fresh())
    melee.reset()
    const audio = recorder(), world = recorder()
    const feet = [100, 0, 100]
    const camEye = [100, 18.5, 146] // 46 cells behind the character (standard third-person desk offset)
    const camDir = [0, 0, -1]
    const wallZ = 40 // wall 60 cells ahead of the character (106 cells ahead of camera)
    const raycast = (o, d, max) => {
      if (d[2] < -1e-6) {
        const t = (wallZ - o[2]) / d[2]
        if (t > 0 && t <= max) return { pos: [o[0] + d[0] * t, o[1] + d[1] * t, wallZ], normal: [0, 0, 1], dist: t, hard: true }
      }
      return null
    }
    const styleCBytes = readFileSync(new URL('../../engine/sf/characters/style-c.chr', import.meta.url))
    const animInst = createAnimInstance(parseCharacterPack(styleCBytes.buffer.slice(styleCBytes.byteOffset, styleCBytes.byteOffset + styleCBytes.byteLength)))
    let animTime = 1
    const handR = new Float64Array(12)
    let activeHolder = null
    const tools = await createCombatTools(null, 'rgba16float', {
      holder: () => activeHolder,
      melee,
      meleeGround: 'none',
      raycast,
      groundAt: () => 0,
      combatAudio: audio.proxy,
      ballisticsFire: (...a) => { world.proxy.ballisticsFire(...a); return 1 },
      beamsFire: (...a) => { world.proxy.beamsFire(...a); return undefined },
      jointsAddRope: (...a) => { world.proxy.jointsAddRope(...a); return 1 },
    })
    const syncAndStep = (dt, aim = camDir, target = [100, 18.5, wallZ], heldFor = 0.5) => {
      animTime += dt
      const act = tools.action(dt)
      const wp = weaponPose(act, feet, 0, aim, target, heldFor)
      const p = {
        at: feet, yaw: 0, seed: 7, own: true, handR, weaponMesh: wp?.model, move: wp?.move,
        weaponAnim: act.tool ? { tool: act.tool, ads: true, fireAge: act.lastFireAge } : undefined,
      }
      stepCharacterAnim(animInst, p, [0, 0, 0], animTime)
      activeHolder = {
        feet,
        handPos: [handR[9], handR[10], handR[11]],
        handRight: [handR[0], handR[1], handR[2]],
        handUp: [handR[3], handR[4], handR[5]],
        handBack: [handR[6], handR[7], handR[8]],
        yaw: 0,
      }
      tools.update(dt, camEye, aim)
      return wp
    }

    // Lightsaber: hilt carried in character's hand, blade anchored to character (NOT near camera), sweeps across during swing.
    tools.select('saber')
    const wpRetracted = syncAndStep(1 / 60)
    check(wpRetracted && wpRetracted.model === WEAPON_MESHES.saber && wpRetracted.strafe === true, '3p saber: character carries hilt model and strafes facing aim')
    tools.primary(camEye, camDir, true)
    const tipXs = []
    let maxHandGap = 0, minCamDist = Infinity
    for (let f = 0; f < 35; f++) {
      syncAndStep(1 / 60)
      const dl = tools.drawList(camEye, camDir)
      if (dl.count >= 2) {
        // Primitive 0 is blade halo: endpoints are relative to camEye.
        const ex = camEye[0] + dl.data[0], ey = camEye[1] + dl.data[1], ez = camEye[2] + dl.data[2]
        const tx = camEye[0] + dl.data[4]
        const expectedEmitter = [
          activeHolder.handPos[0] + activeHolder.handUp[0] * WEAPON_MESHES.saber.muzzle[1],
          activeHolder.handPos[1] + activeHolder.handUp[1] * WEAPON_MESHES.saber.muzzle[1],
          activeHolder.handPos[2] + activeHolder.handUp[2] * WEAPON_MESHES.saber.muzzle[1],
        ]
        maxHandGap = Math.max(maxHandGap, Math.hypot(ex - expectedEmitter[0], ey - expectedEmitter[1], ez - expectedEmitter[2]))
        minCamDist = Math.min(minCamDist, Math.hypot(ex - camEye[0], ey - camEye[1], ez - camEye[2]))
        tipXs.push(tx)
      }
    }
    const sweepSpan = tipXs.length ? Math.max(...tipXs) - Math.min(...tipXs) : 0
    check(maxHandGap < 0.05, `3p saber: blade emitter stays locked to character hilt (${maxHandGap.toFixed(3)} cells gap)`)
    check(minCamDist > 30, `3p saber: blade is at the character, not floating in front of the camera (${minCamDist.toFixed(1)} cells from camera)`)
    check(sweepSpan > 6, `3p saber: character arm swings the blade across a wide arc (${sweepSpan.toFixed(1)} cells X sweep)`)

    // Rifle: shoots from the character's rifle muzzle toward the crosshair target on the wall.
    tools.select('rifle')
    const wpRifle = syncAndStep(1 / 60)
    check(wpRifle && wpRifle.model === WEAPON_MESHES.rifle && !!wpRifle.move.aim, '3p rifle: character holds rifle and aims at target')
    tools.primary(camEye, camDir, true)
    const rifleCall = world.calls.ballisticsFire?.[0]
    const rifleOriginDistToChar = rifleCall ? Math.hypot(rifleCall[1][0] - feet[0], rifleCall[1][2] - feet[2]) : Infinity
    const rifleOriginDistToCam = rifleCall ? Math.hypot(rifleCall[1][0] - camEye[0], rifleCall[1][2] - camEye[2]) : 0
    check(rifleOriginDistToChar < 18 && rifleOriginDistToCam > 35, `3p rifle: shot fires from character muzzle (${rifleOriginDistToChar.toFixed(1)} cells from char, ${rifleOriginDistToCam.toFixed(1)} from cam)`)
    // The figure is posed after the shot is worked out. The streak and the flash start at the barrel as it is in the picture, not as it was (#2590).
    {
      const was = activeHolder
      activeHolder = { ...was, handPos: [was.handPos[0], was.handPos[1] + 6, was.handPos[2]] }
      const before = rifleCall[1], list = tools.drawList(camEye, camDir)
      let nearest = Infinity, stale = Infinity
      for (let i = 0; i < list.count; i++) {
        const at = [0, 1, 2].map((k) => camEye[k] + list.data[i * 16 + k])
        nearest = Math.min(nearest, Math.hypot(at[0] - before[0], at[1] - before[1] - 6, at[2] - before[2]))
        stale = Math.min(stale, Math.hypot(at[0] - before[0], at[1] - before[1], at[2] - before[2]))
      }
      check(nearest < 0.5 && stale > 2, `3p rifle: streak and flash start at the drawn barrel (${nearest.toFixed(2)} cells off it, ${stale.toFixed(1)} from where it was)`)
      activeHolder = was
    }
    const rifleAction = tools.action(0.05)
    check(rifleAction.lastFireTool === 'rifle' && rifleAction.lastFireAge < 0.1, '3p rifle: records fire recoil age for character animation')

    // Rocket: launches from the character's shoulder launcher toward the crosshair target.
    tools.select('rocket')
    syncAndStep(1 / 60)
    tools.primary(camEye, camDir, true)
    const rocketList = tools.drawList(camEye, camDir)
    check(tools.state().rocket.inFlight === 1 && rocketList.count > 0, '3p rocket: launches from character shoulder tube')
    // Muzzle flash is the last sprite before rocket; verify rocket body is near the character, not the camera.
    let rocketNearChar = false
    for (let i = 0; i < rocketList.count; i++) {
      const az = camEye[2] + rocketList.data[i * 16 + 2]
      if (Math.abs(az - feet[2]) < 20) { rocketNearChar = true; break }
    }
    check(rocketNearChar, '3p rocket: rocket spawns at character launcher, not camera eye')

    // Laser: beam originates from the character's held laser cannon and reaches the crosshair wall.
    tools.select('laser')
    syncAndStep(1 / 60)
    tools.primary(camEye, camDir, true)
    const laserCall = world.calls.beamsFire?.[0]
    const laserOriginDistToChar = laserCall ? Math.hypot(laserCall[0][0] - feet[0], laserCall[0][2] - feet[2]) : Infinity
    check(laserOriginDistToChar < 18, `3p laser: beam fires from character emitter (${laserOriginDistToChar.toFixed(1)} cells from char)`)
    tools.primary(camEye, camDir, false)

    // Grapple: preview cable runs from the anchor to the character's grapple gun, not to the camera eye.
    tools.select('grapple')
    syncAndStep(1 / 60)
    check(tools.grappleClick(camEye, camDir) === 'anchored', '3p grapple: anchors at crosshair target')
    const gList = tools.drawList(camEye, camDir)
    let previewToChar = false
    for (let i = 0; i < gList.count; i++) {
      const bz = camEye[2] + gList.data[i * 16 + 6]
      if (Math.abs(bz - feet[2]) < 15) { previewToChar = true; break }
    }
    check(previewToChar, '3p grapple: pending cable connects to character hand, not camera eye')

    tools.destroy()
  }

  if (!headless) await checkDrawing()
} catch (e) {
  failures.push(String(e?.stack ?? e))
}

await finish(`combat-tools (${passed} checks)`)

async function checkDrawing() {
  // ── 3. The WebGPU pass in headless Chrome ──
  const page = await openPage({ size: [640, 360], dpr: 1 })
  await page.route('**/probe-combat-tools', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }))
  await page.goto(`${url}/probe-combat-tools`)
  const gpu = await page.evaluate(async () => {
    const { shader, camera, NEAR, FAR, DEPTH } = await import('/probe/gpu.ts')
    const { createCombatTools, MeleeWasm } = await import('/kits/combat/combat-tools.ts')
    const adapter = await navigator.gpu.requestAdapter()
    const device = await adapter.requestDevice()
    const faults = []
    device.addEventListener('uncapturederror', (e) => faults.push(e.error.message))
    const W = 256, H = 192, FORMAT = 'rgba16float'
    const color = device.createTexture({ size: [W, H], format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    const depth = device.createTexture({ size: [W, H], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    const to = { color: color.createView(), depth: depth.createView(), size: [W, H] }
    const wallMod = await shader(device, 'wall', `
struct WallU { wallZ: f32, nearZ: f32, farZ: f32, pad: f32 }
@group(0) @binding(0) var<uniform> w: WallU;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}
@fragment fn fs() -> @builtin(frag_depth) f32 {
  if (w.wallZ >= w.farZ) { return 0.0; }
  return clamp(w.nearZ / max(w.wallZ, w.nearZ), 0.0, 1.0);
}`)
    const wallPipe = await device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: wallMod, entryPoint: 'vs' }, fragment: { module: wallMod, entryPoint: 'fs', targets: [] }, depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' } })
    const wallU = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const wallBG = device.createBindGroup({ layout: wallPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: wallU } }] })
    const readMod = await shader(device, 'read', `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> outBuf: array<vec4f>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
  let size = textureDimensions(src);
  if (g.x >= size.x || g.y >= size.y) { return; }
  outBuf[g.y * size.x + g.x] = textureLoad(src, vec2i(g.xy), 0);
}`)
    const readPipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: readMod, entryPoint: 'main' } })
    const outBuf = device.createBuffer({ size: W * H * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const readBG = device.createBindGroup({ layout: readPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: color.createView() }, { binding: 1, resource: { buffer: outBuf } }] })

    const core = (await WebAssembly.instantiateStreaming(fetch('/page/core.wasm'), {})).instance
    const melee = new MeleeWasm(core)
    melee.reset()
    const tools = await createCombatTools(device, FORMAT, { melee, meleeGround: 'none' })
    const eye = [0, 16, 0], dir = [0, 0, -1]
    const view = camera(eye, [0, 16, -100], 60)

    const frame = async (wallZ, draw) => {
      device.queue.writeBuffer(wallU, 0, new Float32Array([wallZ, NEAR, FAR, 0]))
      const enc = device.createCommandEncoder()
      enc.beginRenderPass({ colorAttachments: [{ view: to.color, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' }] }).end()
      const wall = enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: to.depth, depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' } })
      wall.setPipeline(wallPipe); wall.setBindGroup(0, wallBG); wall.draw(3); wall.end()
      if (draw) tools.draw(enc, to, view, 0)
      const c = enc.beginComputePass(); c.setPipeline(readPipe); c.setBindGroup(0, readBG); c.dispatchWorkgroups(W / 8, H / 8); c.end()
      const staging = device.createBuffer({ size: W * H * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      enc.copyBufferToBuffer(outBuf, 0, staging, 0, W * H * 16)
      device.queue.submit([enc.finish()])
      await staging.mapAsync(GPUMapMode.READ)
      const px = new Float32Array(staging.getMappedRange().slice(0))
      staging.destroy()
      let lit = 0, peak = 0, bad = 0
      for (let i = 0; i < px.length; i += 4) {
        const l = px[i] + px[i + 1] + px[i + 2]
        if (!Number.isFinite(l) || !Number.isFinite(px[i + 3])) bad++
        else { if (l > 0.02) lit++; peak = Math.max(peak, l) }
      }
      return { lit, peak, bad }
    }

    const idle = await frame(50, true)
    tools.select('saber')
    tools.ignite(true)
    for (let i = 0; i < 30; i++) tools.update(1 / 60, eye, dir)
    const prims = tools.drawList(eye, dir).count
    const before = await frame(50, true)
    const behind = await frame(2, true)
    // Everything at once: a tracer, a laser, sparks, a pending grapple marker.
    const ray = (o, d, max) => ({ pos: [o[0] + d[0] * 40, o[1] + d[1] * 40, o[2] + d[2] * 40], normal: [0, 0, 1], dist: 40, hard: true })
    const busy = await createCombatTools(device, FORMAT, { raycast: ray })
    busy.select('rifle'); busy.fireRifle(eye, [0.05, -0.02, -1])
    busy.select('laser'); busy.fireLaser(eye, [-0.05, 0.03, -1], 1 / 60)
    busy.select('grapple'); busy.grappleClick(eye, [0.1, -0.1, -1])
    busy.update(1 / 120, eye, dir)
    const enc = device.createCommandEncoder()
    busy.draw(enc, to, view, 0)
    device.queue.submit([enc.finish()])
    await device.queue.onSubmittedWorkDone()
    const busyPrims = busy.drawList(eye, dir).count
    tools.destroy(); busy.destroy()
    await device.queue.onSubmittedWorkDone()
    return { idle, before, behind, prims, busyPrims, faults }
  })
  check(gpu.idle.lit === 0 && gpu.idle.bad === 0, `idle draw changes nothing (${gpu.idle.lit} lit pixels)`)
  check(gpu.prims >= 3, `lit saber is ${gpu.prims} primitives`)
  check(gpu.before.lit > 150 && gpu.before.peak > 3, `blade in front of a wall at 5 m lights ${gpu.before.lit} pixels, peak ${gpu.before.peak.toFixed(1)} (HDR)`)
  check(gpu.behind.lit === 0, `blade behind a wall at 0.2 m is hidden (${gpu.behind.lit} lit pixels)`)
  check(gpu.before.bad === 0 && gpu.behind.bad === 0, 'no NaN or Inf in the picture')
  check(gpu.busyPrims > 10, `tracer, laser, sparks and marker drawn (${gpu.busyPrims} primitives)`)
  check(gpu.faults.length === 0, `no GPU faults${gpu.faults.length ? `: ${gpu.faults.join('; ')}` : ''}`)
}
