// Headless regression check for #1279 car-entry skeletal clips packed into `engine/sf/characters/style-c.chr`:
//   - Verifies `style-c.chr` and `manifest.json` retain all 28 original clips and carry `car_open`, `car_pull`, `car_enter`
//   - Verifies channel integrity (strictly finite monotonic timestamps, finite values, unit-length quaternion keyframes)
//   - Evaluates each clip through `createAnimInstance` + `stepCharacterAnim` and checks:
//       * zero NaN/Inf across all joint matrices
//       * valid gameplay durations and non-degenerate hand motion
//       * in-place horizontal root bounds (< 0.5 cells drift) so gameplay owns exact door/seat alignment
//       * pelvis height bounds (`car_open` / `car_pull` standing, `car_enter` smoothly dropping from standing to `Driving` seat height)
//       * foot sole grounding bounds and 60 fps joint-continuity (< 2.5 cells/frame, no bone teleports)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CHR_STATIC_FLOATS, parseCharacterPack } from '../../engine/page/character-format.ts'
import { createAnimInstance, stepCharacterAnim } from '../characters/character-anim.ts'

const CHAR_DIR = new URL('../../engine/sf/characters/', import.meta.url).pathname
const DONOR_CHR_PATH = join(CHAR_DIR, 'style-c.chr')
const MANIFEST_PATH = join(CHAR_DIR, 'manifest.json')

const ORIGINAL_28_CLIPS = [
  'Jump',
  'Idle',
  'Walk',
  'Run',
  'Wave',
  'Driving',
  'Sprint',
  'Pistol Hold Two Hand',
  'Pistol Aim Two Hand',
  'Pistol Lower and Stow',
  'Rifle Hold',
  'Rifle Aim',
  'Hit Reaction Armed',
  'Pistol Draw',
  'Rifle Draw',
  'Pistol Holster',
  'Rifle Holster',
  'Pistol Swap',
  'Pistol Aim Right Hand',
  'Pistol Fire Right Hand',
  'Vault Low Cover',
  'Get Up Prone',
  '6-7 Fire Two Hand',
  'Deagle Fire Two Hand',
  'Rifle Fire',
  'AWP Fire',
  'Rifle To Pistol',
  'Pistol To Rifle',
]

const CAR_ENTRY_SPECS = [
  {
    name: 'car_open',
    minDur: 1.0,
    maxDur: 1.6,
    minHandMoveCells: 2.5,
    minHipY: 7.5,
    maxHipY: 10.5,
    maxEndHipY: 10.5,
    minHipDrop: 0,
    maxSoleY: 1.0,
  },
  {
    name: 'car_pull',
    minDur: 1.4,
    maxDur: 2.1,
    minHandMoveCells: 4.0,
    minHipY: 7.5,
    maxHipY: 10.5,
    maxEndHipY: 10.5,
    minHipDrop: 0,
    maxSoleY: 1.0,
  },
  {
    name: 'car_enter',
    minDur: 1.4,
    maxDur: 2.1,
    minHandMoveCells: 3.0,
    minHipY: 4.8,
    maxHipY: 10.5,
    maxEndHipY: 6.5,
    minHipDrop: 2.5,
    maxSoleY: null,
  },
]

let passed = 0
const ok = (msg) => {
  passed++
  console.log(`  ok  ${msg}`)
}

const rawBytes = readFileSync(DONOR_CHR_PATH)
const asset = parseCharacterPack(rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength))
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
const styleEntry = manifest.characters.find((c) => c.name === 'style-c')
assert.ok(styleEntry, 'manifest.json must include style-c')

// 1. All 28 existing clips preserved + 3 new car-entry clips present in both pack and manifest
const packClipNames = asset.clips.map((c) => c.name)
for (const name of ORIGINAL_28_CLIPS) {
  assert.ok(packClipNames.includes(name), `style-c.chr missing original clip "${name}"`)
  assert.ok(styleEntry.clips.includes(name), `manifest.json missing original clip "${name}"`)
}
for (const spec of CAR_ENTRY_SPECS) {
  assert.ok(packClipNames.includes(spec.name), `style-c.chr missing car-entry clip "${spec.name}"`)
  assert.ok(styleEntry.clips.includes(spec.name), `manifest.json missing car-entry clip "${spec.name}"`)
}
assert.equal(packClipNames.length, styleEntry.clips.length, 'pack and manifest clip counts match')
assert.ok(packClipNames.length >= 31, `expected >= 31 clips in style-c.chr, got ${packClipNames.length}`)
ok(`style-c.chr and manifest.json preserve all 28 original clips and carry car_open, car_pull, car_enter (${packClipNames.length} clips total)`)

// 2. Raw channel integrity (zero NaN/Inf, monotonic timestamps, unit quaternions)
for (const spec of CAR_ENTRY_SPECS) {
  const clip = asset.clips.find((c) => c.name === spec.name)
  assert.ok(clip, `clip ${spec.name} exists`)
  assert.ok(
    clip.duration >= spec.minDur && clip.duration <= spec.maxDur,
    `${spec.name}: duration ${clip.duration.toFixed(3)}s outside [${spec.minDur}, ${spec.maxDur}]s`,
  )
  assert.ok(clip.channels.length >= 16, `${spec.name}: expected full-body channels (>=16), got ${clip.channels.length}`)
  for (const ch of clip.channels) {
    assert.ok(ch.times.length >= 2, `${spec.name}: channel node ${ch.node} has >= 2 keyframes`)
    for (let i = 0; i < ch.times.length; i++) {
      assert.ok(Number.isFinite(ch.times[i]), `${spec.name}: non-finite time at node ${ch.node} key ${i}`)
      if (i > 0) {
        assert.ok(ch.times[i] >= ch.times[i - 1], `${spec.name}: non-monotonic time at node ${ch.node} key ${i}`)
      }
    }
    for (let i = 0; i < ch.values.length; i++) {
      assert.ok(Number.isFinite(ch.values[i]), `${spec.name}: non-finite value at node ${ch.node} idx ${i}`)
    }
    if (ch.path === 'rotation' && ch.interpolation !== 'CUBICSPLINE') {
      for (let i = 0; i < ch.values.length; i += 4) {
        const norm = Math.hypot(ch.values[i], ch.values[i + 1], ch.values[i + 2], ch.values[i + 3])
        assert.ok(Math.abs(norm - 1) < 1e-2, `${spec.name}: non-unit quaternion (|q|=${norm.toFixed(4)}) at node ${ch.node}`)
      }
    }
  }
}
ok('channel integrity: valid durations, >= 16 full-body channels, strictly finite monotonic keys, and unit quaternions')

// 3. Evaluated pose bounds, non-degenerate motion, grounding, and 60 fps joint continuity
const footJoints = new Set()
asset.jointNodes.forEach((n, j) => {
  if (/foot|toe/i.test(asset.nodes[n].name)) footJoints.add(j)
})
assert.ok(footJoints.size >= 2, 'style-c has foot joints')

const nodePos = (inst, node) => [
  inst.worldMats[node * 16 + 12],
  inst.worldMats[node * 16 + 13],
  inst.worldMats[node * 16 + 14],
]

function lowestFootSoleY(inst) {
  const J = inst.currJoints
  const V = asset.staticVertices
  let sole = Infinity
  for (let v = 0; v < asset.vertexCount; v++) {
    const o = v * CHR_STATIC_FLOATS
    const x = V[o]
    const y = V[o + 1]
    const z = V[o + 2]
    let wy = 0
    let footW = 0
    for (let i = 0; i < 4; i++) {
      const w = asset.skinWeights[v * 4 + i] / 65535
      if (!w) continue
      const j = asset.skinJoints[v * 4 + i]
      wy += w * (J[j * 16 + 1] * x + J[j * 16 + 5] * y + J[j * 16 + 9] * z + J[j * 16 + 13])
      if (footJoints.has(j)) footW += w
    }
    if (footW >= 0.5 && wy < sole) sole = wy
  }
  return sole
}

const person = { at: [0, 0, 0], yaw: 0, seed: 1 }

for (const spec of CAR_ENTRY_SPECS) {
  const clip = asset.clips.find((c) => c.name === spec.name)
  const inst = createAnimInstance(asset)
  const steps = Math.max(30, Math.round(clip.duration * 60))
  const maxT = clip.duration * 0.999
  let firstHip = null
  let lastHip = null
  let firstLH = null
  let firstRH = null
  let minHipY = Infinity
  let maxHipY = -Infinity
  let maxHipXZ = 0
  let maxHandMove = 0
  let minSole = Infinity
  let maxSole = -Infinity
  let maxJointJump = 0
  let prevJointPos = null

  for (let s = 0; s <= steps; s++) {
    const t = (maxT * s) / steps
    stepCharacterAnim(inst, person, [0, 0, 0], t, { clip: spec.name, time: t })
    for (let i = 0; i < inst.currJoints.length; i++) {
      assert.ok(Number.isFinite(inst.currJoints[i]), `${spec.name}: NaN/Inf in currJoints at t=${t.toFixed(3)}`)
    }
    for (let i = 0; i < inst.worldMats.length; i++) {
      assert.ok(Number.isFinite(inst.worldMats[i]), `${spec.name}: NaN/Inf in worldMats at t=${t.toFixed(3)}`)
    }

    const hip = nodePos(inst, asset.bones.hips)
    const lh = nodePos(inst, asset.bones.leftHand)
    const rh = nodePos(inst, asset.bones.rightHand)
    if (!firstHip) {
      firstHip = hip
      firstLH = lh
      firstRH = rh
    }
    lastHip = hip
    if (hip[1] < minHipY) minHipY = hip[1]
    if (hip[1] > maxHipY) maxHipY = hip[1]
    const xzDrift = Math.hypot(hip[0] - firstHip[0], hip[2] - firstHip[2])
    if (xzDrift > maxHipXZ) maxHipXZ = xzDrift

    const lhMove = Math.hypot(lh[0] - firstLH[0], lh[1] - firstLH[1], lh[2] - firstLH[2])
    const rhMove = Math.hypot(rh[0] - firstRH[0], rh[1] - firstRH[1], rh[2] - firstRH[2])
    // Check the source reach before contact fitting can hide a wrong-handed take.
    if (spec.name === 'car_open' && s >= steps * 0.3 && s <= steps * 0.5) {
      assert.ok(lh[2] < hip[2] && lhMove > 2 * rhMove,
        `outside reach should lead with the left and leave the right relaxed (left depth ${hip[2]-lh[2]}, right travel ${rhMove})`)
    }
    if (lhMove > maxHandMove) maxHandMove = lhMove
    if (rhMove > maxHandMove) maxHandMove = rhMove

    // Check continuity across every skinned joint at 60 fps
    const currJointPos = []
    for (let j = 0; j < asset.jointNodes.length; j++) {
      const p = nodePos(inst, asset.jointNodes[j])
      currJointPos.push(p)
      if (prevJointPos) {
        const d = Math.hypot(p[0] - prevJointPos[j][0], p[1] - prevJointPos[j][1], p[2] - prevJointPos[j][2])
        if (d > maxJointJump) maxJointJump = d
      }
    }
    prevJointPos = currJointPos

    // Sample foot sole grounding every 5th step + endpoints
    if (s === 0 || s === steps || s % 5 === 0) {
      const sole = lowestFootSoleY(inst)
      if (sole < minSole) minSole = sole
      if (sole > maxSole) maxSole = sole
    }
  }

  assert.ok(
    maxHandMove >= spec.minHandMoveCells,
    `${spec.name}: degenerate hand motion (${maxHandMove.toFixed(2)} < ${spec.minHandMoveCells} cells)`,
  )
  assert.ok(
    maxHipXZ <= 0.5,
    `${spec.name}: horizontal root drift ${maxHipXZ.toFixed(2)} cells exceeds in-place bound 0.5`,
  )
  assert.ok(
    minHipY >= spec.minHipY && maxHipY <= spec.maxHipY,
    `${spec.name}: pelvis Y [${minHipY.toFixed(2)}, ${maxHipY.toFixed(2)}] outside [${spec.minHipY}, ${spec.maxHipY}] cells`,
  )
  assert.ok(
    lastHip[1] <= spec.maxEndHipY,
    `${spec.name}: final pelvis Y ${lastHip[1].toFixed(2)} exceeds ${spec.maxEndHipY} cells`,
  )
  const drop = firstHip[1] - lastHip[1]
  if (spec.minHipDrop > 0) {
    assert.ok(drop >= spec.minHipDrop, `${spec.name}: pelvis drop ${drop.toFixed(2)} < ${spec.minHipDrop} cells`)
    assert.ok(
      Math.abs(lastHip[1] - asset.bounds.seatHipYCells) <= 1.0,
      `${spec.name}: final seated pelvis Y ${lastHip[1].toFixed(2)} diverges from seatHipYCells ${asset.bounds.seatHipYCells.toFixed(2)}`,
    )
  }
  assert.ok(minSole >= -1.0, `${spec.name}: sole sinks below floor (${minSole.toFixed(2)} cells)`)
  if (spec.maxSoleY !== null) {
    assert.ok(maxSole <= spec.maxSoleY, `${spec.name}: standing sole floats too high (${maxSole.toFixed(2)} cells)`)
  }
  assert.ok(maxJointJump <= 2.5, `${spec.name}: joint jump ${maxJointJump.toFixed(2)} cells/frame exceeds 2.5`)

  ok(
    `${spec.name}: dur=${clip.duration.toFixed(2)}s hipY=[${minHipY.toFixed(2)},${maxHipY.toFixed(2)}] ` +
      `endY=${lastHip[1].toFixed(2)} xzDrift=${maxHipXZ.toFixed(2)} handMove=${maxHandMove.toFixed(2)} ` +
      `sole=[${minSole.toFixed(2)},${maxSole.toFixed(2)}] maxJump=${maxJointJump.toFixed(2)}`,
  )
}

console.log(`car-entry-clips: ${passed} checks passed`)
