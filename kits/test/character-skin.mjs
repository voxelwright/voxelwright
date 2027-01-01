// Automated check for the skinned animated character pipeline:
//   - Synthetic rigged & animated glTF 2.0 GLB -> `parseGlbCharacter` -> `writeCharacterPack` (`CHR1`) -> `parseCharacterAuto`
//   - Canonical coordinate normalization: standing height = 17.6 cells, feet at Y=0, and facing -Z even when
//     animation clips bake a 90 deg Y-rotation on `mixamorigHips` differing from the bind T-pose (Just Add Z / Mixamo trap)
//   - Locomotion clip state machine (Idle, Walk, Run, Sprint, Jump/aloft, Crouch, Driving/inCar, Wave/moveName)
//   - Cross-fade quaternion hemisphere blending & previous-frame joint palette tracking for TAA velocity
//   - Right-hand bone attachment (`p.handR`) extraction & `inCar` cabin height scaling
//   - `character-pack.ts` meshoptimizer welding/decimation, manifest generation & `resolveCharacterUrl`
//   - Zero-cost default: `people.ts` never imports or constructs `characters.ts` unless an avatar is requested.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SF_PLAYER_SKIN, SF_SPECIALIST_SKINS, sfPackedRoster, sfResidentRosterComplete } from '../../engine/page/sf-resident-roster.ts'
import {
  CHR_MAGIC,
  CHR_STATIC_FLOATS,
  DEFAULT_CHARACTER_HEIGHT_CELLS,
  MAX_SKIN_JOINTS,
  detectRightHandBasis,
  parseCharacterAuto,
  parseCharacterPack,
  parseGlbCharacter,
  resolveClipAliases,
  writeCharacterPack,
} from '../../engine/page/character-format.ts'
import {
  CLIP_BLEND_SECONDS,
  RAGDOLL_OUT_SECONDS,
  cacheSupportSkin,
  chooseClipForPerson,
  chooseClipPlanForPerson,
  createAnimInstance,
  stepCharacterAnim,
} from '../characters/character-anim.ts'
import { listSculptedCarManifests } from '../../engine/page/sculpted-car-manifest.ts'
import { sculptedDriverCabin } from '../../engine/page/sculpted-car-rig.ts'
import { avatarParam, characterSurface, resolveCharacterUrl, shadowCascadeMask } from '../characters/characters.ts'
import { mulMat4Into } from '../characters/character-ik.ts'
import { ragdollRigFor } from '../characters/character-ragdoll.ts'
import { borrowClips, handsInSkin } from '../characters/character-borrow.ts'
import { createWalkBack, poseToLimbTransforms } from '../../engine/page/ragdoll-bridge.ts'
import { NAMED } from '../../engine/page/moves.ts'
import { createPlayClock } from '../../engine/page/play-clock.ts'
import { createWeaponAnimTracker, packWeaponFrame } from '../../engine/page/people.ts'
import { WEAPON_MESHES, parseWeaponGlb } from '../../engine/page/weapon-mesh.ts'
import { bodySolid } from './motion/solid.mjs'
import { plain } from '../../engine/player/serve.ts'
import { importCharacterGlb, listPackedCharacters, SHIPPED_CHARACTERS_DIR, slugifyCharacterName } from '../../engine/sf/character-pack.ts'
import { bakeFacetNormalMap, shadingNormalField } from '../../engine/sf/character-facets.ts'

let passed = 0
const ok = (msg) => { passed++; console.log(`  ok  ${msg}`) }

/**
 * Builds a minimal valid glTF 2.0 `.glb` containing a skinned box-humanoid with Mixamo bones,
 * unindexed triangle soup (so welding/decimation is exercised), and 4 animation clips (`Idle`, `Walk`, `Run`, `Driving`)
 * whose `mixamorigHips.rotation` is rotated +90 deg around Y relative to the bind pose (matching Just Add Z / Mixamo).
 */
function buildSyntheticCharacterGlb({ clipYawOffsetRad = Math.PI / 2, rawHeight = 1.0 } = {}) {
  const s = rawHeight
  // 2 stacked boxes (torso + legs) = 24 triangles = 72 unindexed vertices, feet at y = -0.5*s, head at y = +0.5*s
  const boxes = [
    { min: [-0.15 * s, -0.5 * s, -0.1 * s], max: [0.15 * s, 0.05 * s, 0.1 * s], joint: 0 }, // hips/legs
    { min: [-0.2 * s, 0.05 * s, -0.12 * s], max: [0.2 * s, 0.5 * s, 0.12 * s], joint: 1 }, // torso/head
  ]
  const posArr = [], nrmArr = [], uvArr = [], jntArr = [], wgtArr = []
  const pushQuad = (a, b, c, d, n, j) => {
    const verts = [a, b, c, a, c, d]
    const uvs = [[0, 0], [1, 0], [1, 1], [0, 0], [1, 1], [0, 1]]
    for (let i = 0; i < 6; i++) {
      posArr.push(...verts[i])
      nrmArr.push(...n)
      uvArr.push(...uvs[i])
      jntArr.push(j, 0, 0, 0)
      wgtArr.push(1, 0, 0, 0)
    }
  }
  for (const bx of boxes) {
    const [x0, y0, z0] = bx.min, [x1, y1, z1] = bx.max, j = bx.joint
    pushQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], j)
    pushQuad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1], j)
    pushQuad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0], j)
    pushQuad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], j)
    pushQuad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], j)
    pushQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], j)
  }
  const vCount = posArr.length / 3

  // Joints (all in bind pose facing +Z: LeftArm at +X, RightArm at -X in glTF right-handed +Z forward;
  // check: R = Right - Left = (-X), cross(+Y, -X) = +Z forward!)
  // Nodes:
  //   0: root (translation [0, 0.5*s, 0]) -> children [1, 7]
  //   1: mixamorigHips (t=[0, 0, 0]) -> children [2, 3, 4, 5, 6]
  //   2: mixamorigSpine -> [8]
  //   3: mixamorigLeftArm (t=[+0.2*s, 0.25*s, 0])
  //   4: mixamorigRightArm (t=[-0.2*s, 0.25*s, 0]) -> [9]
  //   5: mixamorigLeftFoot (t=[+0.08*s, -0.45*s, 0]) -> [10]
  //   6: mixamorigRightFoot (t=[-0.08*s, -0.45*s, 0])
  //   7: meshNode (mesh: 0, skin: 0)
  //   8: mixamorigHead (t=[0, 0.35*s, 0])
  //   9: mixamorigRightHand (t=[-0.18*s, -0.2*s, 0])
  //   10: mixamorigLeftToeBase (t=[0, -0.05*s, +0.12*s])
  const nodes = [
    { name: 'Root', translation: [0, 0.5 * s, 0], children: [1, 7] },
    { name: 'mixamorigHips', translation: [0, 0, 0], children: [2, 3, 4, 5, 6] },
    { name: 'mixamorigSpine', translation: [0, 0.1 * s, 0], children: [8] },
    { name: 'mixamorigLeftArm', translation: [0.2 * s, 0.25 * s, 0] },
    { name: 'mixamorigRightArm', translation: [-0.2 * s, 0.25 * s, 0], children: [9] },
    { name: 'mixamorigLeftFoot', translation: [0.08 * s, -0.45 * s, 0], children: [10] },
    { name: 'mixamorigRightFoot', translation: [-0.08 * s, -0.45 * s, 0] },
    { name: 'BodyMesh', mesh: 0, skin: 0 },
    { name: 'mixamorigHead', translation: [0, 0.35 * s, 0] },
    { name: 'mixamorigRightHand', translation: [-0.18 * s, -0.2 * s, 0] },
    { name: 'mixamorigLeftToeBase', translation: [0, -0.05 * s, 0.12 * s] },
  ]

  // Inverse bind matrices for joints [1 (Hips), 2 (Spine)] matching bind world positions
  // Bind world of Hips = [0, 0.5*s, 0], mesh node world = [0, 0.5*s, 0] -> IBM[0] = translate(0, 0, 0)
  // Bind world of Spine = [0, 0.6*s, 0] -> IBM[1] = translate(0, -0.1*s, 0)
  const ibms = new Float32Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -0.1 * s, 0, 1,
  ])

  const qClip = [0, Math.sin(clipYawOffsetRad * 0.5), 0, Math.cos(clipYawOffsetRad * 0.5)]
  const qTilt = [Math.sin(0.18), Math.sin(clipYawOffsetRad * 0.5) * Math.cos(0.18), 0, Math.cos(clipYawOffsetRad * 0.5) * Math.cos(0.18)]
  const ql = Math.hypot(...qTilt)
  for (let i = 0; i < 4; i++) qTilt[i] /= ql

  const times = new Float32Array([0, 0.5, 1.0])
  const hipsRotIdle = new Float32Array([...qClip, ...qClip, ...qClip])
  const hipsRotWalk = new Float32Array([...qClip, ...qTilt, ...qClip])
  // Simulate root motion drift on Walk to test root-motion stripping in character-pack.ts
  const hipsTransWalk = new Float32Array([0, 0, 0, 0, 0.02 * s, 0.5 * s, 0, 0, 1.0 * s])
  const hipsTransDrive = new Float32Array([0, -0.2 * s, 0, 0, -0.2 * s, 0, 0, -0.2 * s, 0])

  const chunks = []
  const bufferViews = []
  const accessors = []
  let byteOffset = 0
  const addAcc = (typed, type, compType, extras = {}) => {
    const raw = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength)
    const pad = (4 - (raw.byteLength % 4)) % 4
    const bvIdx = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: raw.byteLength })
    chunks.push(raw)
    if (pad) chunks.push(new Uint8Array(pad))
    byteOffset += raw.byteLength + pad
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type]
    const accIdx = accessors.length
    accessors.push({ bufferView: bvIdx, componentType: compType, count: typed.length / comps, type, ...extras })
    return accIdx
  }

  const posAcc = addAcc(new Float32Array(posArr), 'VEC3', 5126)
  const nrmAcc = addAcc(new Float32Array(nrmArr), 'VEC3', 5126)
  const uvAcc = addAcc(new Float32Array(uvArr), 'VEC2', 5126)
  const jntAcc = addAcc(new Uint16Array(jntArr), 'VEC4', 5123)
  const wgtAcc = addAcc(new Float32Array(wgtArr), 'VEC4', 5126)
  const ibmAcc = addAcc(ibms, 'MAT4', 5126)
  const timeAcc = addAcc(times, 'SCALAR', 5126)
  const idleRotAcc = addAcc(hipsRotIdle, 'VEC4', 5126)
  const walkRotAcc = addAcc(hipsRotWalk, 'VEC4', 5126)
  const walkTransAcc = addAcc(hipsTransWalk, 'VEC3', 5126)
  const driveTransAcc = addAcc(hipsTransDrive, 'VEC3', 5126)

  const gltf = {
    asset: { version: '2.0', generator: 'voxelwright-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes,
    meshes: [{ primitives: [{ attributes: { POSITION: posAcc, NORMAL: nrmAcc, TEXCOORD_0: uvAcc, JOINTS_0: jntAcc, WEIGHTS_0: wgtAcc }, material: 0 }] }],
    skins: [{ joints: [1, 2], inverseBindMatrices: ibmAcc }],
    materials: [{ name: 'suit', pbrMetallicRoughness: { baseColorFactor: [0.2, 0.7, 0.8, 1], metallicFactor: 0, roughnessFactor: 0.75 } }],
    animations: [
      { name: 'Idle', samplers: [{ input: timeAcc, output: idleRotAcc, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }] },
      { name: 'Walk', samplers: [{ input: timeAcc, output: walkRotAcc, interpolation: 'LINEAR' }, { input: timeAcc, output: walkTransAcc, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }, { sampler: 1, target: { node: 1, path: 'translation' } }] },
      { name: 'Run', samplers: [{ input: timeAcc, output: walkRotAcc, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }] },
      { name: 'Driving', samplers: [{ input: timeAcc, output: idleRotAcc, interpolation: 'LINEAR' }, { input: timeAcc, output: driveTransAcc, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }, { sampler: 1, target: { node: 1, path: 'translation' } }] },
      { name: 'Wave', samplers: [{ input: timeAcc, output: idleRotAcc, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }] },
      { name: 'Jump', samplers: [{ input: timeAcc, output: walkRotAcc, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }] },
    ],
    bufferViews,
    accessors,
    buffers: [{ byteLength: byteOffset }],
  }

  const binBuf = Buffer.concat(chunks)
  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8')
  const jsonPad = (4 - (jsonBuf.byteLength % 4)) % 4
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)])
  const totalLen = 12 + 8 + jsonBuf.byteLength + 8 + binBuf.byteLength
  const out = Buffer.alloc(totalLen)
  out.writeUInt32LE(0x46546c67, 0)
  out.writeUInt32LE(2, 4)
  out.writeUInt32LE(totalLen, 8)
  out.writeUInt32LE(jsonBuf.byteLength, 12)
  out.writeUInt32LE(0x4e4f534a, 16)
  jsonBuf.copy(out, 20)
  const binHdrOff = 20 + jsonBuf.byteLength
  out.writeUInt32LE(binBuf.byteLength, binHdrOff)
  out.writeUInt32LE(0x004e4942, binHdrOff + 4)
  binBuf.copy(out, binHdrOff + 8)
  return out
}

// ── 1. Direct GLB parse + CHR1 round-trip + auto-facing normalization under 90 deg clip rotation ──
{
  const glb = buildSyntheticCharacterGlb({ clipYawOffsetRad: Math.PI / 2, rawHeight: 1.0 })
  const ab = glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength)
  const asset = parseGlbCharacter(ab, { name: 'synth', source: 'synth.glb' })

  assert.equal(asset.vertexCount, 72)
  assert.equal(asset.triangleCount, 24)
  assert.equal(asset.jointNodes.length, 2)
  assert.equal(asset.clips.length, 6)
  assert.equal(asset.clipAliases.idle, 0)
  assert.equal(asset.clipAliases.walk, 1)
  assert.equal(asset.clipAliases.run, 2)
  assert.equal(asset.clipAliases.drive, 3)
  assert.equal(asset.clipAliases.wave, 4)
  assert.equal(asset.clipAliases.jump, 5)
  assert.ok(Math.abs(asset.bounds.heightCells - DEFAULT_CHARACTER_HEIGHT_CELLS) < 0.05)

  // Round-trip through CHR1 binary container
  const packed = writeCharacterPack(asset)
  assert.equal(String.fromCharCode(packed[0], packed[1], packed[2], packed[3]), CHR_MAGIC)
  const round = parseCharacterAuto(packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength))
  assert.equal(round.vertexCount, asset.vertexCount)
  assert.equal(round.triangleCount, asset.triangleCount)
  assert.equal(round.clips.length, asset.clips.length)
  assert.deepEqual(Array.from(round.rootNorm), Array.from(asset.rootNorm))

  // Evaluate Idle clip at yaw=0 and verify animated character faces -Z (LeftArm.x < 0, RightArm.x > 0, Toe z < Foot z)
  const inst = createAnimInstance(round)
  const person = { at: [100, 20, 300], yaw: 0, seed: 42, handR: new Float64Array(12) }
  stepCharacterAnim(inst, person, [64, 0, 256], 0, { clip: 'Idle', time: 0 })
  const wm = inst.worldMats
  const lArmX = wm[3 * 16 + 12], rArmX = wm[4 * 16 + 12]
  const lFootZ = wm[5 * 16 + 14], lToeZ = wm[10 * 16 + 14]
  assert.ok(lArmX < -1, `expected LeftArm at -X (got ${lArmX})`)
  assert.ok(rArmX > 1, `expected RightArm at +X (got ${rArmX})`)
  assert.ok(lToeZ < lFootZ - 0.5, `expected LeftToe forward (-Z) of LeftFoot (toe=${lToeZ}, foot=${lFootZ})`)

  // Verify world-space handR bone frame was populated near the character's world position
  assert.ok(Math.hypot(person.handR[9] - 100, person.handR[11] - 300) < 12, 'handR origin tracks world pose')
  assert.ok(person.handR[10] > 20 && person.handR[10] < 38, `handR Y within character height (${person.handR[10]})`)

  ok('GLB parse, CHR1 round-trip, 90 deg clip-rotation auto-facing (-Z), and handR bone extraction')
}

// ── 2. Locomotion state machine, cross-fade blending, TAA prevJoints & inCar cabin fit ──
{
  const glb = buildSyntheticCharacterGlb({ clipYawOffsetRad: 0, rawHeight: 2.0 })
  const asset = parseGlbCharacter(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength), { name: 'loco' })

  assert.equal(asset.clips[chooseClipForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, walking: 0 }).clip].name, 'Idle')
  assert.equal(asset.clips[chooseClipForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, walking: 0.9, running: 0, pace: 14 }).clip].name, 'Walk')
  assert.equal(asset.clips[chooseClipForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, walking: 1, running: 0.9, pace: 34 }).clip].name, 'Run')
  assert.equal(asset.clips[chooseClipForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, aloft: true }).clip].name, 'Jump')
  assert.equal(asset.clips[chooseClipForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, inCar: true }).clip].name, 'Driving')
  assert.equal(asset.clips[chooseClipForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, moveName: 'wave' }).clip].name, 'Wave')

  // Verify cross-fade & previous-frame joint/model tracking across frames
  const inst = createAnimInstance(asset)
  const p = { at: [10, 0, 20], yaw: 0, seed: 7, walking: 0 }
  const r0 = stepCharacterAnim(inst, p, [0, 0, 0], 1.0)
  assert.equal(r0.activeClipName, 'Idle')
  const firstModelX = inst.model[12]
  assert.equal(firstModelX, 10)

  // Transition to Walk and move forward: blendAlpha starts below 1 and prevModel keeps previous frame's position
  p.walking = 1; p.pace = 15; p.at = [10, 0, 18]
  const r1 = stepCharacterAnim(inst, p, [0, 0, 0], 1.0 + CLIP_BLEND_SECONDS * 0.5)
  assert.equal(r1.activeClipName, 'Walk')
  assert.ok(r1.blendAlpha > 0.2 && r1.blendAlpha < 0.8, `expected mid cross-fade (got ${r1.blendAlpha})`)
  assert.equal(inst.prevModel[14], 20, 'prevModel preserves last frame Z for TAA velocity')
  assert.equal(inst.model[14], 18, 'model tracks new Z')

  // Seated in car scales down cleanly to fit low cabin
  const seated = { at: [0, 0, 0], yaw: 0, seed: 7, inCar: true, cabinHeight: 9.5, cabinHalfW: 3.0 }
  stepCharacterAnim(inst, seated, [0, 0, 0], 2.0)
  const carScale = Math.hypot(inst.model[0], inst.model[1], inst.model[2])
  assert.ok(carScale > 0.6 && carScale < 0.96, `expected inCar cabin scale (got ${carScale})`)

  ok('locomotion state machine, cross-fade blending, TAA prevModel/prevJoints, and inCar cabin fit')
}

// ── 3. character-pack.ts end-to-end import: welding, root-motion stripping, CHR1 & manifest ──
{
  const scratch = mkdtempSync(join(tmpdir(), 'vw-char-test-'))
  try {
    const glbPath = join(scratch, 'Hero Character Test.glb')
    writeFileSync(glbPath, buildSyntheticCharacterGlb({ clipYawOffsetRad: -Math.PI / 2, rawHeight: 1.5 }))
    const outDir = join(scratch, 'out')
    const imported = await importCharacterGlb({ glbPath, outDir, targetTris: 16000, maxTexSize: 0 })
    assert.equal(imported.name, 'hero-character-test')
    assert.equal(imported.file, 'hero-character-test.chr')
    assert.ok(imported.vertices < 72, `welding reduced unindexed verts 72 -> ${imported.vertices}`)
    assert.equal(imported.triangles, 24)
    assert.equal(imported.joints, 2)

    // Verify Walk's synthetic horizontal root motion was stripped to in-place
    const chrBuf = readFileSync(imported.outPath)
    const packed = parseCharacterAuto(chrBuf.buffer.slice(chrBuf.byteOffset, chrBuf.byteOffset + chrBuf.byteLength))
    const walkClip = packed.clips.find((c) => c.name === 'Walk')
    const walkTrans = walkClip.channels.find((ch) => ch.path === 'translation')
    assert.ok(walkTrans, 'Walk translation channel kept')
    assert.equal(walkTrans.values[2], walkTrans.values[8], 'horizontal root motion Z stripped to in-place')
    assert.ok(walkTrans.values[4] > 0, 'vertical hip bounce preserved')

    // Manifest & catalog listing
    const list = listPackedCharacters({ localDir: outDir, shippedDir: join(scratch, 'empty') })
    assert.equal(list.length, 1)
    assert.equal(list[0].name, 'hero-character-test')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  ok('character-pack.ts welding, root-motion stripping, CHR1 output, and manifest listing')
}

// ── 3b. Facet bake (#1065): a source's facets baked onto a flat low mesh read back as the source's normals ──
{
  // Low: one flat quad facing +Z. Source: the same quad folded into a ridge along its diagonal, two planes 22 deg apart.
  const quad = [[0, 0], [1, 0], [1, 1], [0, 1]]
  const low = {
    pos: Float32Array.from(quad.flatMap(([x, y]) => [x, y, 0])),
    nrm: Float32Array.from(quad.flatMap(() => [0, 0, 1])),
    tan: Float32Array.from(quad.flatMap(() => [1, 0, 0, 1])),
    uv: Float32Array.from(quad.flatMap(([x, y]) => [x, y])),
    indices: Uint32Array.from([0, 1, 2, 0, 2, 3]),
  }
  const ridge = [[0, 0, 0], [1, 0, 0.2], [0, 1, 0.2], [1, 0, 0.2], [1, 1, 0], [0, 1, 0.2]]
  const faceNormal = (a, b, c) => {
    const u = [0, 1, 2].map((k) => b[k] - a[k]), v = [0, 1, 2].map((k) => c[k] - a[k])
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    const l = Math.hypot(...n)
    return n.map((x) => x / l)
  }
  const planes = [faceNormal(ridge[0], ridge[1], ridge[2]), faceNormal(ridge[3], ridge[4], ridge[5])]
  const source = {
    pos: Float32Array.from(ridge.flat()),
    nrm: Float32Array.from([planes[0], planes[0], planes[0], planes[1], planes[1], planes[1]].flat()),
    // The source's UV island sits a texel inside the low quad's, as decimated islands reach past their source's: the
    // border must still take the facet beside it, not the low surface's own normal (a dark line along every seam).
    uv: Float32Array.from(ridge.flatMap(([x, y]) => [0.5 + (x - 0.5) * 0.97, 0.5 + (y - 0.5) * 0.97])),
    indices: Uint32Array.from([0, 1, 2, 3, 4, 5]),
  }
  const size = 64
  const { rgba, stats } = bakeFacetNormalMap({ source: [source], low: [low], size })
  assert.equal(stats.sourceOverlap, 0)
  const staticVertices = new Float32Array(4 * CHR_STATIC_FLOATS)
  for (let v = 0; v < 4; v++) {
    staticVertices.set([...low.pos.subarray(v * 3, v * 3 + 3), ...low.nrm.subarray(v * 3, v * 3 + 3), ...low.tan.subarray(v * 4, v * 4 + 4), ...low.uv.subarray(v * 2, v * 2 + 2)], v * CHR_STATIC_FLOATS)
  }
  const asset = { staticVertices, vertexCount: 4, indices: low.indices, primitives: [{ firstIndex: 0, indexCount: 6, materialIndex: 0 }], materials: [{ normalImage: 0 }], images: [{}] }
  const field = shadingNormalField(asset, 0, { width: size, height: size, data: rgba }, size)
  let worst = 0
  for (const [u, v, plane] of [[0.2, 0.2, 0], [0.8, 0.8, 1], [0.3, 0.5, 0], [0.7, 0.5, 1], [0.001, 0.5, 0], [0.999, 0.5, 1]]) {
    const p = Math.floor(v * size) * size + Math.floor(u * size)
    const n = planes[plane]
    const d = field.normal[p * 3] * n[0] + field.normal[p * 3 + 1] * n[1] + field.normal[p * 3 + 2] * n[2]
    worst = Math.max(worst, (Math.acos(Math.min(1, d)) * 180) / Math.PI)
  }
  assert.ok(worst < 1.5, `baked map reads back the source planes through the shader's tangent frame (worst ${worst.toFixed(2)} deg)`)
  ok('facet bake round trip: a ridge baked onto a flat quad shades as the ridge (#1065)')
}

// ── 4. URL / slug helpers & zero-cost-when-off guard ──
{
  assert.equal(slugifyCharacterName('Voxelwright Style C - Player Animation Master.glb'), 'voxelwright-style-c-player-animation-master')
  assert.deepEqual(resolveCharacterUrl('style-c'), { id: 'style-c', url: '/characters/style-c.chr' })
  assert.deepEqual(resolveCharacterUrl('/custom/hero.glb'), { id: 'hero', url: '/custom/hero.glb' })
  assert.equal(avatarParam(new URLSearchParams('')), null)
  assert.equal(avatarParam(new URLSearchParams('avatar=0')), null)
  assert.equal(avatarParam(new URLSearchParams('avatar=style-c')), 'style-c')
  assert.throws(() => resolveCharacterUrl('../evil'), /invalid character id/)
  const aliases = resolveClipAliases([{ name: 'Breathing Idle' }, { name: 'Fast Run' }])
  assert.equal(aliases.idle, 0)
  assert.equal(aliases.sprint, 1)
  const downloaded = resolveClipAliases(['Shooting Pistol', 'Pistol Idle (1)', 'Firing Rifle', 'Rifle Idle', 'Idle'].map(name => ({ name })))
  assert.deepEqual(downloaded, { pistolFire1h: 0, pistolHold2h: 1, rifleFire: 2, rifleHold: 3, idle: 4 })

  // Verify `people.ts` has no runtime import of `characters.ts` (type-only import -> zero GPU cost until used)
  const peopleSrc = readFileSync(new URL('../../engine/page/people.ts', import.meta.url), 'utf8')
  assert.match(peopleSrc, /import type \{ CharacterRenderer \} from '\.\/character-renderer\.ts'/)
  assert.doesNotMatch(peopleSrc, /import \{[^}]*createCharacterRenderer/)

  // Verify static vertex stride matches shader expectations
  assert.equal(CHR_STATIC_FLOATS, 12)
  ok('URL/slug validation, clip aliases, and zero-cost-when-off wiring guard')
}

{
  const glb = buildSyntheticCharacterGlb()
  const baseline = parseGlbCharacter(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength))
  const clips = ['Idle', 'Sitting Idle', 'Texting While Standing'].map(name => ({ ...baseline.clips[0], name }))
  const asset = { ...baseline, clips, clipAliases: resolveClipAliases(clips) }
  const person = { at: [0, 0, 0], yaw: 0, seed: 1 }
  const seated = chooseClipPlanForPerson(asset, { ...person, move: { move: NAMED.sit, t: 5 } })
  const reading = { ...person, reading: .92 }
  assert.equal(clips[seated.base.clip].name, 'Sitting Idle')
  assert.equal(clips[chooseClipPlanForPerson(asset, reading).base.clip].name, 'Texting While Standing')
  assert.ok(seated.base.loop && seated.upper === null)
  ok('seated and phone poses use their fitted full-body loops')
}

// ── 5. Full 28-clip combat/weapon/vault/get-up alias resolution & upper-body layered blending ──
{
  const COMBAT_MASTER_CLIPS = [
    'Jump', 'Idle', 'Walk', 'Run', 'Wave', 'Driving', 'Sprint',
    'Pistol Hold Two Hand', 'Pistol Aim Two Hand', 'Pistol Lower and Stow',
    'Rifle Hold', 'Rifle Aim', 'Hit Reaction Armed',
    'Pistol Draw', 'Rifle Draw', 'Pistol Holster', 'Rifle Holster', 'Pistol Swap',
    'Pistol Aim Right Hand', 'Pistol Fire Right Hand', 'Vault Low Cover', 'Get Up Prone',
    '6-7 Fire Two Hand', 'Deagle Fire Two Hand', 'Rifle Fire', 'AWP Fire',
    'Rifle To Pistol', 'Pistol To Rifle',
  ]
  const aliases = resolveClipAliases(COMBAT_MASTER_CLIPS.map((name) => ({ name })))
  const expectedAliases = {
    jump: 'Jump', idle: 'Idle', walk: 'Walk', run: 'Run', wave: 'Wave', drive: 'Driving', sprint: 'Sprint',
    pistolHold2h: 'Pistol Hold Two Hand', pistolAim2h: 'Pistol Aim Two Hand', pistolLower: 'Pistol Lower and Stow',
    rifleHold: 'Rifle Hold', rifleAim: 'Rifle Aim', hitArmed: 'Hit Reaction Armed',
    pistolDraw: 'Pistol Draw', rifleDraw: 'Rifle Draw', pistolHolster: 'Pistol Holster', rifleHolster: 'Rifle Holster',
    pistolSwap: 'Pistol Swap', pistolAim1h: 'Pistol Aim Right Hand', pistolFire1h: 'Pistol Fire Right Hand',
    vaultLow: 'Vault Low Cover', getUpProne: 'Get Up Prone',
    pistolFire67: '6-7 Fire Two Hand', pistolFireDeagle: 'Deagle Fire Two Hand',
    rifleFire: 'Rifle Fire', awpFire: 'AWP Fire',
    rifleToPistol: 'Rifle To Pistol', pistolToRifle: 'Pistol To Rifle',
  }
  for (const [key, clipName] of Object.entries(expectedAliases)) {
    assert.equal(COMBAT_MASTER_CLIPS[aliases[key]], clipName, `alias ${key} -> ${clipName}`)
  }

  // Build a synthetic asset with all 28 clips & a Spine/RightArm upper-body hierarchy to test layered blending
  const baseGlb = buildSyntheticCharacterGlb({ clipYawOffsetRad: 0, rawHeight: 1.0 })
  const baseAsset = parseGlbCharacter(baseGlb.buffer.slice(baseGlb.byteOffset, baseGlb.byteOffset + baseGlb.byteLength), { name: 'combat' })
  // Make Walk have bladed Hips yaw (+45 deg) while Rifle Aim has Hips yaw (-45 deg) + Spine counter-rotation (+45 deg = 0 deg world yaw!).
  // Without spine world-space compensation, Walk + Rifle Aim would twist the spine 90 deg off-target!
  const qIdentity = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1])
  const qHipsWalk = new Float32Array([0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8), 0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)])
  const qHipsAim = new Float32Array([0, Math.sin(-Math.PI / 8), 0, Math.cos(-Math.PI / 8), 0, Math.sin(-Math.PI / 8), 0, Math.cos(-Math.PI / 8)])
  const qSpineAim = new Float32Array([0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8), 0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)])
  const t2 = new Float32Array([0, 2.0])
  const clips28 = COMBAT_MASTER_CLIPS.map((name) => {
    if (name === 'Walk') {
      return { name, duration: 1.0, channels: [{ node: 1, path: 'rotation', interpolation: 'LINEAR', times: t2, values: qHipsWalk }] }
    }
    if (name === 'Rifle Aim') {
      return {
        name,
        duration: 2.0,
        channels: [
          { node: 1, path: 'rotation', interpolation: 'LINEAR', times: t2, values: qHipsAim },
          { node: 2, path: 'rotation', interpolation: 'LINEAR', times: t2, values: qSpineAim },
        ],
      }
    }
    if (name === 'Vault Low Cover') {
      return {
        name,
        duration: 3.5,
        channels: [
          { node: 1, path: 'translation', interpolation: 'LINEAR', times: new Float32Array([0, 2.4, 3.5]), values: new Float32Array([0, 0, 0, 0, 0.3, -2.5, 0, 0, 0]) },
        ],
      }
    }
    return { name, duration: 2.0, channels: [{ node: 2, path: 'rotation', interpolation: 'LINEAR', times: t2, values: qIdentity }] }
  })
  const combatAsset = { ...baseAsset, clips: clips28, clipAliases: aliases }
  const nameOf = (idx) => combatAsset.clips[idx]?.name ?? null

  // Carry leaves the player's sidearm by the thigh and both hands on a longarm, even while walking.
  for (const tool of ['sixSeven', 'deagle', 'mac10', 'ak47', 'awp']) {
    const player = { at: [0, 0, 0], yaw: 0, seed: 1, own: true, weaponAnim: { tool, ads: false, fireAge: Infinity } }
    const stance = tool === 'ak47' || tool === 'awp' ? 'Rifle Hold' : 'Idle'
    assert.equal(nameOf(chooseClipPlanForPerson(combatAsset, player).base.clip), stance)
    const moving = chooseClipPlanForPerson(combatAsset, { ...player, walking: 1, pace: 14 })
    assert.equal(nameOf(moving.base.clip), 'Walk')
    assert.equal(nameOf(moving.upper.clip), stance)
  }
  // Standing weapon stances, ADS, fire, and all 7 transitions
  assert.equal(nameOf(chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, weaponAnim: { tool: 'sixSeven', ads: false, fireAge: 5 } }).base.clip), 'Pistol Hold Two Hand')
  assert.equal(nameOf(chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, weaponAnim: { tool: 'sixSeven', ads: true, fireAge: 5 } }).base.clip), 'Pistol Aim Two Hand')
  assert.equal(nameOf(chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, weaponAnim: { tool: 'sixSeven', ads: false, fireAge: 0.05, fireSeq: 1 } }).base.clip), '6-7 Fire Two Hand')
  assert.equal(nameOf(chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, weaponAnim: { tool: 'deagle', ads: false, fireAge: 0.05, fireSeq: 2 } }).base.clip), 'Deagle Fire Two Hand')
  assert.equal(nameOf(chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, weaponAnim: { tool: 'mac10', ads: true, fireAge: 5 } }).base.clip), 'Pistol Aim Right Hand')
  assert.equal(nameOf(chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, weaponAnim: { tool: 'mac10', ads: false, fireAge: 0.05, fireSeq: 3 } }).base.clip), 'Pistol Fire Right Hand')
  assert.equal(nameOf(chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, weaponAnim: { tool: 'ak47', ads: false, fireAge: 5 } }).base.clip), 'Rifle Hold')
  assert.equal(nameOf(chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, weaponAnim: { tool: 'ak47', ads: true, fireAge: 5 } }).base.clip), 'Rifle Aim')
  assert.equal(nameOf(chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, weaponAnim: { tool: 'ak47', ads: false, fireAge: 0.05, fireSeq: 4 } }).base.clip), 'Rifle Fire')
  assert.equal(nameOf(chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, weaponAnim: { tool: 'awp', ads: true, fireAge: 0.1, fireSeq: 5 } }).base.clip), 'AWP Fire')

  const trExpect = [
    ['pistolDraw', 'Pistol Draw'],
    ['rifleDraw', 'Rifle Draw'],
    ['pistolHolster', 'Pistol Holster'],
    ['rifleHolster', 'Rifle Holster'],
    ['pistolSwap', 'Pistol Swap'],
    ['rifleToPistol', 'Rifle To Pistol'],
    ['pistolToRifle', 'Pistol To Rifle'],
  ]
  for (const [kind, expectName] of trExpect) {
    const plan = chooseClipPlanForPerson(combatAsset, {
      at: [0, 0, 0], yaw: 0, seed: 1,
      weaponAnim: { tool: 'ak47', ads: false, fireAge: Infinity, transition: { kind, t: 0.3, duration: 0.9, prevTool: 'sixSeven' } },
    })
    assert.equal(nameOf(plan.base.clip), expectName, `transition ${kind} -> ${expectName}`)
  }

  // Walking + Rifle Aim -> Walk on base legs, Rifle Aim layered onto upper body (Spine + arms)
  const moveAimPlan = chooseClipPlanForPerson(combatAsset, {
    at: [0, 0, 0], yaw: 0, seed: 1, walking: 1, pace: 15,
    weaponAnim: { tool: 'ak47', ads: true, fireAge: Infinity },
  })
  assert.equal(nameOf(moveAimPlan.base.clip), 'Walk')
  assert.equal(nameOf(moveAimPlan.upper?.clip), 'Rifle Aim')

  const layeredInst = createAnimInstance(combatAsset)
  const layeredRes = stepCharacterAnim(layeredInst, {
    at: [0, 0, 0], yaw: 0, seed: 1, walking: 1, pace: 15,
    weaponAnim: { tool: 'ak47', ads: true, fireAge: Infinity },
  }, [0, 0, 0], 1.0)
  assert.equal(layeredRes.activeClipName, 'Walk')
  assert.equal(layeredRes.upperClipName, 'Rifle Aim')
  // Hips (node 1, lower body) must retain Walk's +45 deg Y rotation, while Spine's WORLD orientation (node 2)
  // must match Rifle Aim's forward-facing world rotation (HipsAim * SpineAim = identity, NOT twisted +90 deg by Walk's hips!).
  const standInst = createAnimInstance(combatAsset)
  stepCharacterAnim(standInst, {
    at: [0, 0, 0], yaw: 0, seed: 1, walking: 0,
    weaponAnim: { tool: 'ak47', ads: true, fireAge: Infinity },
  }, [0, 0, 0], 1.0)
  assert.ok(Math.abs(layeredInst.localR[1 * 4 + 1] - Math.sin(Math.PI / 8)) < 1e-4, 'hips keeps Walk rotation')
  // Spine world-space forward Z column (col 2 = indices 8,9,10) must match standing Rifle Aim to within 1e-3!
  const standSpineZx = standInst.worldMats[2 * 16 + 8], standSpineZz = standInst.worldMats[2 * 16 + 10]
  const walkSpineZx = layeredInst.worldMats[2 * 16 + 8], walkSpineZz = layeredInst.worldMats[2 * 16 + 10]
  const dotSpine = (standSpineZx * walkSpineZx + standSpineZz * walkSpineZz) / (Math.hypot(standSpineZx, standSpineZz) * Math.hypot(walkSpineZx, walkSpineZz))
  assert.ok(dotSpine > 0.999, `upper-body spine keeps exact Rifle Aim world facing while walking (dot=${dotSpine.toFixed(4)})`)

  // Hit reaction, Vault (with XZ hips pinned & end-clamped), Prone hold, and Get Up Prone
  // A push is reeled procedurally (#1131): the hit clip, which threw both hands before the face, is not played for it.
  const hitPlan = chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, struck: { t: 0.15, way: [0, 0, 1] } })
  assert.equal(nameOf(hitPlan.base.clip), 'Idle')
  assert.equal(hitPlan.upper, null)

  const vaultPlan = chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, vaulting: { t: 0.5, duration: 1.15 } })
  assert.equal(nameOf(vaultPlan.base.clip), 'Vault Low Cover')
  assert.equal(vaultPlan.base.pinHipsXZ, true)
  assert.ok((vaultPlan.base.maxTime ?? 99) < 2.5, 'vault clamps before Mixamo loop-back')
  const vaultInst = createAnimInstance(combatAsset)
  stepCharacterAnim(vaultInst, { at: [0, 0, 0], yaw: 0, seed: 1, vaulting: { t: 0.8, duration: 1.15 } }, [0, 0, 0], 1.0)
  assert.ok(Math.abs(vaultInst.localT[1 * 3 + 2]) < 1e-5, 'vault pins hips Z root translation so physics owns displacement')
  assert.ok(vaultInst.localT[1 * 3 + 1] > 0.1, 'vault preserves vertical hips hop')

  const pronePlan = chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, down: 0.9 })
  assert.equal(nameOf(pronePlan.base.clip), 'Get Up Prone')
  assert.equal(pronePlan.base.drivenTime, 0, 'prone holds frame 0 of Get Up Prone')

  const getUpPlan = chooseClipPlanForPerson(combatAsset, { at: [0, 0, 0], yaw: 0, seed: 1, gettingUp: { t: 0.8, duration: 1.65 } })
  assert.equal(nameOf(getUpPlan.base.clip), 'Get Up Prone')
  assert.ok((getUpPlan.base.drivenTime ?? 0) > 0.5 && (getUpPlan.base.maxTime ?? 99) < 1.7, 'get-up scrubs smoothly and clamps before loop-back')

  ok('all 28 combat/weapon/vault/get-up aliases, transitions, and upper-body layered blending')
}

// ── 6. Skinned character weapon transforms & handR right-handed basis ──
{
  const out = new Float32Array(12)
  const handR = new Float64Array([1, 0, 0, 0, 0, 1, 0, -1, 0, 100, 12, 200])
  const p = {
    at: [100, 0, 200], yaw: 0, seed: 9, handR, weaponMesh: WEAPON_MESHES.ak47,
    weaponAnim: { tool: 'ak47', ads: false, fireAge: Infinity, transition: null },
  }
  const anchor = [64, 0, 192]
  assert.equal(packWeaponFrame(p, out, 0, anchor), true, 'packs held mesh for armed character')
  assert.deepEqual([...out], [1, 0, 0, 36, 0, 0, 1, 12, 0, -1, 0, 8], 'uses live hand frame and camera-relative translation')
  const drawing = { kind: 'rifleDraw', t: 0.1, duration: 1, prevTool: null }
  const draw = { ...p, weaponAnim: { ...p.weaponAnim, transition: drawing } }
  assert.equal(packWeaponFrame(draw, out, 0, anchor), false, 'hides weapon while hand reaches for sling on early draw')
  drawing.t = 0.4
  assert.equal(packWeaponFrame(draw, out, 0, anchor), true, 'shows weapon once drawn past 28%')
  draw.weaponAnim.transition = { kind: 'rifleHolster', t: 0.7, duration: 1, prevTool: 'ak47' }
  assert.equal(packWeaponFrame(draw, out, 0, anchor), false, 'hides weapon once stowed past 62% of holster')
  assert.equal(packWeaponFrame({ ...p, inCar: true }, out, 0, anchor), false, 'suppresses carried mesh while seated in car')

  // Verify extracted handR from stepCharacterAnim is right-handed orthonormal (det ≈ +1)
  const glb = buildSyntheticCharacterGlb({ clipYawOffsetRad: 0, rawHeight: 1.0 })
  const asset = parseGlbCharacter(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength), { name: 'basis' })
  const inst = createAnimInstance(asset)
  const pBasis = { at: [0, 0, 0], yaw: 0, seed: 1, handR: new Float64Array(12) }
  stepCharacterAnim(inst, pBasis, [0, 0, 0], 0)
  const h = pBasis.handR
  const det =
    h[0] * (h[4] * h[8] - h[5] * h[7]) -
    h[1] * (h[3] * h[8] - h[5] * h[6]) +
    h[2] * (h[3] * h[7] - h[4] * h[6])
  assert.ok(Math.abs(det - 1) < 1e-4, `handR basis is right-handed orthonormal (det=${det})`)

  ok('weapon mesh hand transform, draw/holster visibility timing, and handR orthonormal basis')
}

// ── 7. Regression tests for Bug 1 (re-equipping last-fired weapon) & Regression 5 (voxel holster gating) ──
{
  const tr = createWeaponAnimTracker()
  // Equip AK47 -> starts rifleDraw
  let s = tr.step({ tool: 'ak47', fireAge: Infinity, ads: false, dt: 0.016, hasSkinnedPlayer: true })
  assert.equal(s.anim?.transition?.kind, 'rifleDraw')
  // Finish draw
  s = tr.step({ tool: 'ak47', fireAge: Infinity, ads: false, dt: 1.0, hasSkinnedPlayer: true })
  assert.equal(s.anim?.transition, null)
  // Fire AK47 -> bumps fireSeq from 0 to 1
  s = tr.step({ tool: 'ak47', fireAge: 0.03, ads: false, dt: 0.016, hasSkinnedPlayer: true })
  assert.equal(s.anim?.fireSeq, 1)
  // Switch to the 6.7 Pistol (rifleToPistol), then switch BACK to AK47 while act.lastFireAge for AK47 is still finite (2.5s)!
  s = tr.step({ tool: 'sixSeven', fireAge: Infinity, ads: false, dt: 0.016, hasSkinnedPlayer: true })
  assert.equal(s.anim?.transition?.kind, 'rifleToPistol')
  s = tr.step({ tool: 'ak47', fireAge: 2.5, ads: false, dt: 0.016, hasSkinnedPlayer: true })
  // Bug 1 regression: re-equipping previously-fired AK47 MUST keep pistolToRifle transition and NOT falsely bump fireSeq!
  assert.equal(s.anim?.transition?.kind, 'pistolToRifle', 're-equipping last-fired weapon must NOT cancel its draw/swap')
  assert.equal(s.anim?.fireSeq, 1, 're-equipping last-fired weapon must NOT falsely bump fireSeq')
  // Actually firing AK47 now (fireAge drops from 2.5 to 0.02) MUST bump fireSeq and cancel transition
  s = tr.step({ tool: 'ak47', fireAge: 0.02, ads: false, dt: 0.016, hasSkinnedPlayer: true })
  assert.equal(s.anim?.fireSeq, 2)
  assert.equal(s.anim?.transition, null)

  // Regression 5: without a skinned player (hasSkinnedPlayer: false), holster drops weapon carry immediately
  const trUnclaimed = createWeaponAnimTracker()
  trUnclaimed.step({ tool: 'ak47', fireAge: Infinity, ads: false, dt: 0.016, hasSkinnedPlayer: false })
  const holUnclaimed = trUnclaimed.step({ tool: null, fireAge: Infinity, ads: false, dt: 0.016, hasSkinnedPlayer: false })
  assert.equal(holUnclaimed.anim, null, 'unclaimed player drops weapon immediately on switching to unarmed')
  assert.equal(holUnclaimed.holsterCarryTool, null)

  // Skinned player keeps outgoing weapon carry for first 62% of holster, then drops it
  const trSkin = createWeaponAnimTracker()
  trSkin.step({ tool: 'ak47', fireAge: Infinity, ads: false, dt: 0.016, hasSkinnedPlayer: true })
  const holEarly = trSkin.step({ tool: null, fireAge: Infinity, ads: false, dt: 0.2, hasSkinnedPlayer: true })
  assert.equal(holEarly.anim?.transition?.kind, 'rifleHolster')
  assert.equal(holEarly.holsterCarryTool, 'ak47')
  const holLate = trSkin.step({ tool: null, fireAge: Infinity, ads: false, dt: 0.5, hasSkinnedPlayer: true })
  assert.equal(holLate.holsterCarryTool, null)

  ok('WeaponAnimTracker re-equip draw preservation (Bug 1) and voxel vs skinned holster gating (Regression 5)')
}

// ── 8. URL query security, non-Mixamo hand basis, parser bounds & concurrent manifest ──
{
  // Security: ?avatar= / ?npcAvatar= reject arbitrary URLs, schemes, protocol-relative hosts, data URIs, path traversal
  assert.equal(avatarParam(new URLSearchParams('avatar=https://evil.example/huge.glb')), null)
  assert.equal(avatarParam(new URLSearchParams('avatar=//evil.example/huge.glb')), null)
  assert.equal(avatarParam(new URLSearchParams('avatar=data:application/octet-stream;base64,AAAA')), null)
  assert.equal(avatarParam(new URLSearchParams('avatar=../secret')), null)
  assert.equal(avatarParam(new URLSearchParams('avatar=/characters/style-c.chr')), null)
  assert.equal(avatarParam(new URLSearchParams('npcAvatar=style-c'), 'npcAvatar'), 'style-c')

  // Non-Mixamo rig hand basis: finger child along +Z, thumb child along +Y (Rigify/Blender style)
  const rigifyNodes = [
    { name: 'RightHand', parent: -1, translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
    { name: 'RightHandIndex1', parent: 0, translation: [0, 0, 0.05], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
    { name: 'RightHandThumb1', parent: 0, translation: [0, 0.04, 0.01], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
  ]
  const rigifyHand = detectRightHandBasis(
    rigifyNodes,
    { hips: -1, spine: -1, head: -1, headTop: -1, leftHand: -1, rightHand: 0, leftFoot: -1, rightFoot: -1 },
    { heightCells: 17.6, minYCells: 0, maxYCells: 17.6, radiusCells: 4, seatHipYCells: 5, standHipYCells: 9 },
  )
  // -u must point along +Z (fingers), -b along +Y (thumb), det = +1
  const b = rigifyHand.basis
  assert.ok(Math.abs(-b[5] - 1) < 1e-4, `Rigify barrel (-u) aligns with +Z fingers (got [${-b[3]}, ${-b[4]}, ${-b[5]}])`)
  assert.ok(Math.abs(-b[7] - 1) < 1e-4, `Rigify gun-up (-b) aligns with +Y thumb (got [${-b[6]}, ${-b[7]}, ${-b[8]}])`)
  const detRig = b[0] * (b[4] * b[8] - b[5] * b[7]) - b[1] * (b[3] * b[8] - b[5] * b[6]) + b[2] * (b[3] * b[7] - b[4] * b[6])
  assert.ok(Math.abs(detRig - 1) < 1e-4, `Rigify hand basis det=+1 (got ${detRig})`)

  // Parser hardening: reject out-of-range triangle index & > MAX_SKIN_JOINTS in CHR1
  const validGlb = buildSyntheticCharacterGlb({ clipYawOffsetRad: 0, rawHeight: 1.0 })
  const validAsset = parseGlbCharacter(validGlb.buffer.slice(validGlb.byteOffset, validGlb.byteOffset + validGlb.byteLength))
  const badIndices = new Uint32Array(validAsset.indices)
  badIndices[0] = validAsset.vertexCount + 5
  const badPack = writeCharacterPack({ ...validAsset, indices: badIndices })
  assert.throws(() => parseCharacterPack(badPack.buffer.slice(badPack.byteOffset, badPack.byteOffset + badPack.byteLength)), /out of range/)

  const tooManyJoints = new Int32Array(MAX_SKIN_JOINTS + 1)
  const badJointPack = writeCharacterPack({ ...validAsset, jointNodes: tooManyJoints })
  assert.throws(() => parseCharacterPack(badJointPack.buffer.slice(badJointPack.byteOffset, badJointPack.byteOffset + badJointPack.byteLength)), /max/)

  // Concurrent imports to the same outDir keep manifest.json valid with all slugs + NaN tris guard
  const concDir = mkdtempSync(join(tmpdir(), 'vw-char-conc-'))
  try {
    const outDir = join(concDir, 'out')
    const [a, c, d] = await Promise.all([
      importCharacterGlb({ glbBytes: validGlb, name: 'alpha', outDir, targetTris: Number.NaN, maxTexSize: 0 }),
      importCharacterGlb({ glbBytes: validGlb, name: 'beta', outDir, targetTris: 16000, maxTexSize: 0 }),
      importCharacterGlb({ glbBytes: validGlb, name: 'gamma', outDir, targetTris: 16000, maxTexSize: 0 }),
    ])
    assert.equal(a.triangles, 24)
    const listed = listPackedCharacters({ localDir: outDir, shippedDir: join(concDir, 'none') }).map((x) => x.name)
    assert.deepEqual(listed, ['alpha', 'beta', 'gamma'])
    assert.ok(c.bytes > 0 && d.bytes > 0)
  } finally {
    rmSync(concDir, { recursive: true, force: true })
  }

  ok('claim guards (Regression 6), query slug security, non-Mixamo hand basis, parser bounds, and concurrent manifest')
}

// The SF preview serves character files through the static host used by Studio.
{
  const dist = mkdtempSync(join(tmpdir(), 'vw-char-host-'))
  const dir = join(dist, 'characters')
  mkdirSync(dir)
  const glb = buildSyntheticCharacterGlb()
  writeFileSync(join(dir, 'resident.glb'), glb)
  await importCharacterGlb({ glbBytes: glb, name: 'resident', outDir: dir, maxTexSize: 0 })
  const site = await plain(dist)
  try {
    for (const [ext, type] of [['chr', 'application/octet-stream'], ['glb', 'model/gltf-binary']]) {
      const response = await fetch(`${site.url}/characters/resident.${ext}`)
      assert.equal(response.status, 200, `static host serves resident.${ext}`)
      assert.equal(response.headers.get('content-type'), type)
      const character = parseCharacterAuto(await response.arrayBuffer())
      assert.equal(character.triangleCount, 24)
      assert.notEqual(character.clipAliases.walk, undefined)
    }
  } finally {
    site.stop()
    rmSync(dist, { recursive: true, force: true })
  }
  ok('static release host serves a decodable packed character and GLB')
}

{
  const founder = { name: 'resident-01-tech-founder', file: 'resident-01-tech-founder.chr' }
  const runner = { name: 'resident-03-marina-runner', file: 'resident-03-marina-runner.chr' }
  const { chef } = SF_SPECIALIST_SKINS
  assert.deepEqual(sfPackedRoster(null), { residents: [], specialists: [] })
  assert.deepEqual(sfPackedRoster({ characters: [
    runner, founder, founder,
    { name: chef, file: `${chef}.chr` },
    { name: SF_SPECIALIST_SKINS.clerk, file: `${SF_SPECIALIST_SKINS.clerk}.glb` },
    { name: 'style-c', file: 'style-c.chr' },
    { name: 'resident-02-ai-engineer', file: 'resident-02-ai-engineer.glb' },
    { name: 'resident-04-other', file: '../resident-04-other.chr' },
    { name: 'resident-16-other', file: 'resident-16-other.chr' },
  ] }), { residents: [founder.name, runner.name], specialists: [chef] })
  const all = Array.from({ length: 15 }, (_, i) => `resident-${String(i + 1).padStart(2, '0')}-test`)
  assert.equal(sfResidentRosterComplete(all), true)
  assert.equal(sfResidentRosterComplete([...all.slice(1), 'resident-16-test']), false)
  assert.equal(sfResidentRosterComplete([...all, 'resident-01-other']), false)
  ok('resident roster uses unique packed local slugs in stable order')
}

const shippedManifest = join(SHIPPED_CHARACTERS_DIR, 'manifest.json')
if (existsSync(shippedManifest)) {
  const manifest = JSON.parse(readFileSync(shippedManifest, 'utf8'))
  const { residents, specialists } = sfPackedRoster(manifest)
  const staff = new Set([SF_SPECIALIST_SKINS.barista, SF_SPECIALIST_SKINS.chef, SF_SPECIALIST_SKINS.clerk])
  for (const slug of [...residents, ...specialists]) {
    const bytes = readFileSync(join(SHIPPED_CHARACTERS_DIR, `${slug}.chr`))
    const entry = manifest.characters.find(c => c.name === slug)
    const asset = parseCharacterAuto(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
    assert.equal(bytes.byteLength, entry.bytes, `${slug} size matches its manifest`)
    assert.equal(asset.triangleCount, entry.triangles, `${slug} geometry matches its manifest`)
    assert.ok(asset.triangleCount > 0 && asset.triangleCount <= 8000, `${slug} fits the 8,000-triangle crowd budget`)
    assert.ok(asset.images.length > 0 && asset.jointNodes.length > 0, `${slug} has textures and a skeleton`)
    assert.ok(asset.materials.every(material => material.alphaMode === 'OPAQUE'), `${slug} keeps its opaque turnaround materials`)
    assert.notEqual(asset.clipAliases.idle, undefined, `${slug} has a standing idle`)
    if (!staff.has(slug)) {
      assert.notEqual(asset.clipAliases.walk, undefined, `${slug} has a walk cycle`)
      assert.notEqual(asset.clipAliases.run ?? asset.clipAliases.sprint, undefined, `${slug} has a running cycle`)
    }
    if (slug === SF_SPECIALIST_SKINS.courier) {
      // Read the back of the box in the packed bind pose. Mixamo originally attached it to the arms.
      const transform = (m, p) => [0, 1, 2].map(i => m[i] * p[0] + m[i + 4] * p[1] + m[i + 8] * p[2] + m[i + 12])
      const height = asset.bounds.heightCells
      let bagVertices = 0
      let spineWeight = 0
      for (let i = 0; i < asset.vertexCount; i++) {
        const p = i * CHR_STATIC_FLOATS
        const [, y, z] = transform(asset.rootNorm, transform(asset.bindMeshMatrix, asset.staticVertices.subarray(p, p + 3)))
        if (y < .52 * height || y > .765 * height || z < .08 * height) continue
        bagVertices++
        for (let j = i * 4; j < i * 4 + 4; j++) {
          const bone = asset.nodes[asset.jointNodes[asset.skinJoints[j]]]
          if (bone && /spine1$/i.test(bone.name)) spineWeight += asset.skinWeights[j]
        }
      }
      assert.ok(bagVertices > 100 && spineWeight >= .98 * bagVertices * 65535, 'the courier backpack stays on the torso')
    }
  }
  ok(`shipped SF packs carry the declared geometry, textures and locomotion (${residents.length + specialists.length} models)`)
}

// #1059: the player's own character ships with the release (it lived only on a builder's machine), stays out of the
// street roster, and carries every clip the player's moves ask for.
{
  const manifest = JSON.parse(readFileSync(shippedManifest, 'utf8'))
  const entry = manifest.characters.find(c => c.name === SF_PLAYER_SKIN)
  assert.ok(entry, `${SF_PLAYER_SKIN} is in the shipped manifest`)
  const { residents, specialists } = sfPackedRoster(manifest)
  assert.ok(![...residents, ...specialists].includes(SF_PLAYER_SKIN), 'the player character is not handed to the street')
  const bytes = readFileSync(join(SHIPPED_CHARACTERS_DIR, `${SF_PLAYER_SKIN}.chr`))
  assert.equal(bytes.byteLength, entry.bytes, 'player pack size matches its manifest')
  const asset = parseCharacterAuto(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  for (const key of ['idle', 'walk', 'run', 'sprint', 'jump', 'drive', 'rifleHold', 'rifleAim', 'rifleFire', 'pistolHold2h', 'pistolDraw', 'rifleDraw', 'hitArmed', 'vaultLow', 'getUpProne']) {
    assert.notEqual(asset.clipAliases[key], undefined, `player character has ${key}`)
  }
  const base = Buffer.from(asset.images[asset.materials[0].baseColorImage].bytes)
  // Shipped opaque WebP with a VP8 keyframe. Read its actual width and height.
  assert.equal(base.toString('ascii', 12, 16), 'VP8 ')
  for (const offset of [26, 28]) assert.ok((base.readUInt16LE(offset) & 0x3fff) >= 2048, 'keep the player colour map at source resolution')
  assert.equal(asset.triangleCount, entry.triangles)
  const authored = characterSurface({ ...asset, materialIds: undefined, materials: [{ ...asset.materials[0], metallicRoughnessImage: 1 }] })
  assert.ok(authored.every((x, i) => i % 4 === 0 || x === 0), 'an authored roughness map opts out of the painted fallback')
  ok(`the player character ${SF_PLAYER_SKIN} ships with ${asset.clips.length} clips and stays off the street roster`)
}


// ── #1059: the ragdoll drives every shipped skeleton, missing clips are lent, and transitions never jump ──
{
  const packs = readdirSync(SHIPPED_CHARACTERS_DIR).filter(f => f.endsWith('.chr'))
  const loadPack = (f) => { const b = readFileSync(join(SHIPPED_CHARACTERS_DIR, f)); return parseCharacterAuto(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)) }
  const assets = new Map(packs.map(f => [f.replace(/\.chr$/, ''), loadPack(f)]))
  /** World positions (cells, anchor at 0) of every joint node after a step. */
  const jointsWorld = (inst) => {
    const m = inst.model, w = inst.worldMats, out = []
    for (const j of inst.asset.jointNodes) {
      const x = w[j * 16 + 12], y = w[j * 16 + 13], z = w[j * 16 + 14]
      out.push([m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]])
    }
    return out
  }
  const nodeWorld = (inst, node) => {
    const m = inst.model, w = inst.worldMats, x = w[node * 16 + 12], y = w[node * 16 + 13], z = w[node * 16 + 14]
    return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]
  }
  const byName = (asset, name) => asset.nodes.findIndex(n => n.name.toLowerCase().replace(/^.*mixamorig:?/, '') === name)
  const q = (ax, ay, az, angle) => [ax * Math.sin(angle / 2), ay * Math.sin(angle / 2), az * Math.sin(angle / 2), Math.cos(angle / 2)]
  const qmul = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]]
  const ragdoll = (at, rot, pelvisY) => poseToLimbTransforms({ id: 1, pelvisPos: [at[0], pelvisY, at[2]], bones: Array.from({ length: 13 }, () => rot), missingLimbs: 0, mode: 2 })

  // 1. Every pack's skeleton takes the ragdoll: standing with the identity turn, the arms hang (hands below shoulders,
  // close to the body) and the feet stand on the ground; turned onto its back, the head lies by the hips.
  for (const [slug, asset] of assets) {
    assert.ok(ragdollRigFor(asset), `${slug}: the ragdoll finds hips, spine, head, arms and legs`)
    const stand = createAnimInstance(asset)
    const yaw = 0.7
    stepCharacterAnim(stand, { at: [40, 0, 60], yaw, seed: 3, ragdollPose: ragdoll([40, 0, 60], q(0, 1, 0, -yaw), 9.45) }, [0, 0, 0], 1)
    const hand = nodeWorld(stand, byName(asset, 'righthand')), shoulder = nodeWorld(stand, byName(asset, 'rightarm'))
    const foot = nodeWorld(stand, byName(asset, 'leftfoot')), head = nodeWorld(stand, byName(asset, 'head'))
    assert.ok(hand[1] < shoulder[1] - 3, `${slug}: standing ragdoll arms hang (hand ${hand[1].toFixed(1)} under shoulder ${shoulder[1].toFixed(1)})`)
    assert.ok(Math.hypot(hand[0] - shoulder[0], hand[2] - shoulder[2]) < 3, `${slug}: hanging arm stays by the body`)
    assert.ok(foot[1] > -1.5 && foot[1] < 3, `${slug}: ragdoll ankles at the ground (${foot[1].toFixed(2)})`)
    const hipsUp = nodeWorld(stand, asset.bones.hips)
    assert.ok(head[1] > hipsUp[1] + 4 && Math.hypot(head[0] - hipsUp[0], head[2] - hipsUp[2]) < 2, `${slug}: ragdoll head straight over the hips (${head[1].toFixed(1)} over ${hipsUp[1].toFixed(1)})`)
    const lying = createAnimInstance(asset)
    stepCharacterAnim(lying, { at: [0, 0, 0], yaw: 0, seed: 3, ragdollPose: ragdoll([0, 0, 0], q(1, 0, 0, Math.PI / 2), 1.6) }, [0, 0, 0], 1)
    const lh = nodeWorld(lying, byName(asset, 'head')), lp = nodeWorld(lying, byName(asset, 'hips'))
    assert.ok(Math.abs(lh[1] - lp[1]) < 3 && lh[1] < 5, `${slug}: lying ragdoll head on the ground (${lh[1].toFixed(1)}, hips ${lp[1].toFixed(1)})`)
    assert.ok(lh[2] > lp[2] + 4, `${slug}: lying on its back puts the head behind the hips`)
  }

  // A wrist is found through the whole inverse bind matrix: with the mesh squashed on one axis it is still in its hand (#1293).
  const squashed = (y) => [1, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1, 0, 0, -0.5 * y, 0, 1]
  const staticVertices = new Float32Array(CHR_STATIC_FLOATS)
  staticVertices[1] = 10
  assert.equal(handsInSkin({
    nodes: [{ name: 'LeftHand' }, { name: 'LeftForeArm' }], jointNodes: [0, 1], vertexCount: 1, staticVertices,
    inverseBindMatrices: new Float32Array([...squashed(10), ...squashed(8)]),
    skinJoints: new Uint16Array([0, 0, 0, 0]), skinWeights: new Uint16Array([0xffff, 0, 0, 0]),
  }), true, 'a wrist under a non-uniform bind scale is inside its hand')
  // And hand skin far from its wrist is told apart, as the clerk's was before #1319.
  const astray = new Float32Array(CHR_STATIC_FLOATS)
  astray[1] = 30
  assert.equal(handsInSkin({
    nodes: [{ name: 'LeftHand' }, { name: 'LeftForeArm' }], jointNodes: [0, 1], vertexCount: 1, staticVertices: astray,
    inverseBindMatrices: new Float32Array([...squashed(10), ...squashed(8)]),
    skinJoints: new Uint16Array([0, 0, 0, 0]), skinWeights: new Uint16Array([0xffff, 0, 0, 0]),
  }), false, 'hand skin ten forearm lengths from its wrist is outside the hand')

  // 2. Packs lend what a pack lacks: every street pack ends with a lying get-up, a phone clip and a drive. A lent
  // Get Up Prone starts lying (hips low) and ends standing.
  const donors = ['style-c', SF_SPECIALIST_SKINS.courier, 'resident-01-tech-founder'].map(slug => assets.get(slug))
  for (const [slug, asset] of assets) {
    if (slug === SF_PLAYER_SKIN) continue
    const lent = borrowClips(asset, donors)
    for (const key of ['getUpProne', 'drive', 'sit', 'hitArmed']) assert.notEqual(lent.clipAliases[key], undefined, `${slug} has ${key} (own or lent)`)
    // Every shipped pack's wrists are in its hands, so every one can be lent the phone (#1293, #1319).
    assert.equal(handsInSkin(asset), true, `${slug}: wrist joints inside the hands`)
    assert.notEqual(lent.clipAliases.phoneRead, undefined, `${slug}: has a phone clip (own or lent)`)
    // The page lends one slot a frame; a donor clip that fills two slots (hit, hitArmed) is baked once, not twice.
    let oneByOne = asset
    for (const key of ['hitArmed', 'hit']) oneByOne = borrowClips(oneByOne, donors, [key])
    assert.equal(oneByOne.clipAliases.hit, oneByOne.clipAliases.hitArmed, `${slug}: hit and hitArmed share one clip when lent a slot at a time`)
    if (asset.clipAliases.getUpProne === undefined) {
      const inst = createAnimInstance(lent)
      const gp = lent.clipAliases.getUpProne
      const hipsAt = (time) => { stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 5 }, [0, 0, 0], 0, { clip: lent.clips[gp].name, time }); return nodeWorld(inst, lent.bones.hips)[1] }
      const start = hipsAt(0), end = hipsAt(lent.clips[gp].duration * 0.79)
      assert.ok(start < lent.bounds.standHipYCells * 0.45, `${slug}: lent get-up starts lying (hips ${start.toFixed(1)})`)
      assert.ok(end > lent.bounds.standHipYCells * 0.8, `${slug}: lent get-up ends standing (hips ${end.toFixed(1)} of ${lent.bounds.standHipYCells.toFixed(1)})`)
    }
  }

  // 3. Continuity: no joint moves further in one 60 fps frame than a body can (15 m/s, 2.5 cells), through a walk,
  // run and stop changed every 0.05 s (each change interrupting the last blend), being shot (ragdoll in), lying, and
  // the ragdoll letting go where the person stands up and walks on.
  const STEP = 1 / 60, MOST = 2.5
  for (const slug of ['resident-03-marina-runner', 'npc-s01-sfpd-patrol', 'style-c']) {
    const asset = borrowClips(assets.get(slug), donors)
    const inst = createAnimInstance(asset)
    let t = 10, prev = null, worst = 0, where = ''
    const step = (p, label) => {
      stepCharacterAnim(inst, p, [0, 0, 0], t); t += STEP
      const now = jointsWorld(inst)
      if (prev) for (let j = 0; j < now.length; j++) {
        const d = Math.hypot(now[j][0] - prev[j][0], now[j][1] - prev[j][1], now[j][2] - prev[j][2])
        if (d > worst) { worst = d; where = label }
      }
      prev = now
    }
    const at = [0, 0, 0]
    const walker = (walking, running, pace) => ({ at: [at[0], 0, at[2]], yaw: 0, seed: 7, walking, running, pace })
    for (let i = 0; i < 60; i++) { at[2] -= 14.5 * STEP; step(walker(1, 0, 14.5), 'walk') }
    const flips = [[1, 1, 32], [0, 0, 0], [1, 0, 14.5], [1, 1, 45], [0, 0, 0], [1, 1, 32]]
    for (const [w, r, pace] of flips) for (let i = 0; i < 3; i++) { at[2] -= pace * STEP; step(walker(w, r, pace), `switch to pace ${pace}`) }
    for (let i = 0; i < 30; i++) step(walker(0, 0, 0), 'stop')
    // Shot: the ragdoll takes the body where it stands and tips it back over 0.6 s, then lies.
    for (let i = 0; i <= 90; i++) {
      const tip = Math.min(1, i / 36)
      step({ ...walker(0, 0, 0), ragdollPose: ragdoll([at[0], 0, at[2] + tip * 6], q(1, 0, 0, tip * Math.PI / 2), 9.45 - tip * 7.85) }, `ragdoll frame ${i}`)
    }
    // Up again: the physics get-up stands it upright a step from where it lay, then the ragdoll lets go.
    for (let i = 0; i <= 40; i++) {
      const up = Math.min(1, i / 36)
      step({ ...walker(0, 0, 0), at: [at[0], 0, at[2] + 6], ragdollPose: ragdoll([at[0], 0, at[2] + 6], q(1, 0, 0, (1 - up) * Math.PI / 2), 1.6 + up * 7.85) }, `get-up frame ${i}`)
    }
    for (let i = 0; i < 60; i++) step({ ...walker(0, 0, 0), at: [at[0], 0, at[2] + 6] }, 'ragdoll let go')
    // Thrown: an AK47 round threw one 10.8 m (live, Columbus Ave). The street still has them where they were, so after
    // getting up there they walk back to it (createWalkBack) instead of being drawn at their place on it at once.
    const walkBack = createWalkBack()
    let s = 100, drawn = null
    const far = [at[0] + 108, 0, at[2]]
    // The flight there is fast for real (26 m/s); measuring starts with the body lying where it landed.
    const thrown = ragdoll(far, q(1, 0, 0, Math.PI / 2), 1.6)
    for (let i = 0; i < 30; i++) { drawn = walkBack.step({ ...walker(0, 0, 0), ragdollPose: thrown }, thrown, s); s += STEP; stepCharacterAnim(inst, drawn, [0, 0, 0], t); t += STEP }
    prev = null
    for (let i = 0; i <= 40; i++) {
      const up = Math.min(1, i / 36)
      const pose = ragdoll(far, q(1, 0, 0, (1 - up) * Math.PI / 2), 1.6 + up * 7.85)
      drawn = walkBack.step({ ...walker(0, 0, 0), ragdollPose: pose }, pose, s); s += STEP
      step(drawn, `thrown get-up frame ${i}`)
    }
    for (let i = 0; i < 600; i++) { drawn = walkBack.step(walker(0, 0, 0), null, s); s += STEP; step(drawn, 'walk back to the street') }
    assert.ok(worst <= MOST, `${slug}: worst joint step ${worst.toFixed(2)} cells in one frame (${where}), at most ${MOST}`)
    assert.ok(Math.hypot(drawn.at[0] - at[0], drawn.at[2] - at[2]) < 1e-6 && !walkBack.active, `${slug}: back at their place on the street after walking (${drawn.at.map((v) => v.toFixed(1))})`)
  }
  ok(`the ragdoll drives all ${assets.size} shipped skeletons, lent clips fill every street pack, the phone included, and joints never jump (blends of ${RAGDOLL_OUT_SECONDS} s out of a ragdoll, a walk back after being thrown)`)

  // 4. #1136: an unarmed body swings its arms. Every shipped Sprint clip is an armed sprint (hands held at the chest,
  // 15-25 cm of travel), so the player sprinting with nothing in hand looked like it still carried a rifle. A person
  // walking or running swings each hand 35-55 cm fore and aft; at every on-foot pace, unarmed, the clip chosen must swing
  // each hand at least 30 cm (3 cells). Armed, the Sprint clip still carries the legs under the weapon layer.
  // Shop staff stand at their counters and never walk (interior-blueprint.ts), and the Chinatown elder's own Old Man Walk keeps
  // the hands still on purpose; those two are chosen gaits, not a weapon carry.
  const SWING = 3
  const standing = new Set([SF_SPECIALIST_SKINS.barista, SF_SPECIALIST_SKINS.chef, SF_SPECIALIST_SKINS.clerk])
  const gaits = new Set(['resident-10-chinatown-elder@14.5'])
  let swings = 0
  for (const [slug, own] of assets) {
    if (standing.has(slug)) continue
    const asset = slug === SF_PLAYER_SKIN ? own : borrowClips(own, donors)
    const inst = createAnimInstance(asset)
    for (const [walking, running, pace] of [[1, 0, 14.5], [1, 1, 34], [1, 1, 50]]) {
      if (gaits.has(`${slug}@${pace}`)) continue
      const unarmed = { at: [0, 0, 0], yaw: 0, seed: 3, walking, running, pace }
      const { base, upper } = chooseClipPlanForPerson(asset, unarmed)
      assert.equal(upper, null, `${slug}: nothing is layered over the arms unarmed at pace ${pace}`)
      const clip = asset.clips[base.clip]
      const z = [[], []]
      for (let k = 0; k < 48; k++) {
        stepCharacterAnim(inst, unarmed, [0, 0, 0], k / 60, { clip: clip.name, time: clip.duration * k / 48, paused: true })
        z[0].push(inst.worldMats[asset.bones.leftHand * 16 + 14]); z[1].push(inst.worldMats[asset.bones.rightHand * 16 + 14])
      }
      const swing = Math.min(...z.map((v) => Math.max(...v) - Math.min(...v)))
      assert.ok(swing >= SWING, `${slug}: unarmed at pace ${pace} plays ${clip.name}, whose hands swing ${(swing * 10).toFixed(0)} cm, at least ${SWING * 10} cm`)
      swings++
    }
  }
  const player = assets.get(SF_PLAYER_SKIN)
  const armedSprint = chooseClipPlanForPerson(player, { at: [0, 0, 0], yaw: 0, seed: 3, walking: 1, running: 1, pace: 50, weaponAnim: { tool: 'ak47', ads: false, fireAge: Infinity } })
  assert.equal(armedSprint.base.clip, player.clipAliases.sprint, 'armed, the player sprints on the Sprint clip')
  assert.equal(armedSprint.upper?.clip, player.clipAliases.rifleHold, 'armed, the rifle hold rides over the sprint')
  ok(`unarmed walking, running and sprinting swing each hand at least ${SWING * 10} cm (${swings} pace checks over ${assets.size - standing.size} walking skeletons); armed sprint keeps the Sprint legs`)
}

{
  // Which shadow cascades a skinned body is drawn into (#1066). Low sun from +Z: u = +X, v mostly up, so a standing
  // body's shadow climbs 21 cells up the map from its feet. Cascade radii and the cascade-0-alone radius are Ultra's.
  const sy = 0.15, sz = Math.sqrt(1 - sy * sy)
  const u = [1, 0, 0], v = [0, sz, -sy]
  const radii = [220, 1100], alone0 = 220 * (1 - 2.25 / 1024 - 0.15)
  const mask = (feet0, feet1 = feet0) => shadowCascadeMask(feet0, feet1, u, v, radii, alone0)
  // Feet 235 cells down the map from cascade 0's centre: the feet are outside, the chest and head inside.
  assert.equal(mask([0, -235 / sz, 0]) & 1, 1, 'a body whose feet stand just outside cascade 0 but whose head is inside is drawn into cascade 0')
  // Feet 170 cells up the map: the head reaches 191, past the start of the 0-to-1 cross-fade at 186.5.
  assert.equal(mask([0, 170 / sz, 0]), 3, 'a body whose head reaches into the cross-fade band is drawn into both cascades')
  assert.equal(mask([0, 0, 0]), 1, 'a body at the centre of cascade 0 is drawn into cascade 0 only')
  assert.equal(mask([400, 0, 0]), 2, 'a body outside cascade 0 and inside cascade 1 is drawn into cascade 1 only')
  assert.equal(mask([5000, 0, 0]), 0, 'a body outside both cascades is not drawn')
  // The cross-fade test reads cascade 0's own origin, not cascade 1's (they differ by up to a texel of cascade 1).
  assert.equal(mask([0, 0, 0], [0, 180 / sz, 0]), 1, "cascade 1's origin does not decide whether cascade 0 answers alone")
  ok('shadow cascades: a body is drawn wherever its feet-to-head footprint reaches, and into cascade 1 unless cascade 0 alone shades all of it')
}

// ── #1066: every shipped pack carries its bind-pose ambient occlusion, and the bake is the same every time ──
{
  const { bakeCharacterAo } = await import('../../engine/sf/character-ao.ts')
  const packs = readdirSync(SHIPPED_CHARACTERS_DIR).filter(f => f.endsWith('.chr')).sort()
  for (const f of packs) {
    const b = readFileSync(join(SHIPPED_CHARACTERS_DIR, f))
    const asset = parseCharacterAuto(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
    assert.ok(asset.ao && asset.ao.length >= asset.vertexCount, `${f}: has a baked ao section (node sf/character-ao.ts adds it)`)
    const surface = characterSurface(asset)
    const regions = new Set()
    const bind = new Float32Array(16)
    mulMat4Into(asset.rootNorm, 0, asset.bindMeshMatrix, 0, bind, 0)
    const forearms = /tech-founder|mission-muralist|coffee-barista|street-chef/.test(f)
    const shins = /ocean-beach-surfer|pier39-tourist/.test(f)
    let bare = 0
    for (let v = 0; v < asset.vertexCount; v++) {
      const i = v * 4
      if (forearms || shins) {
        const o = v * CHR_STATIC_FLOATS, sv = asset.staticVertices
        const x = Math.abs(bind[0] * sv[o] + bind[4] * sv[o + 1] + bind[8] * sv[o + 2] + bind[12])
        const y = bind[1] * sv[o] + bind[5] * sv[o + 1] + bind[9] * sv[o + 2] + bind[13]
        if ((forearms && x > 2.5 && y > 9 && y < 9.8) || (shins && y > 3.4 && y < 5.1)) {
          bare++
          assert.equal(surface[i + 1], 255, f + ': exposed limbs cannot take the garment dye')
        }
      }
      assert.equal(surface[i], asset.ao[v])
      // A pack that names its surfaces needs no guess at what is skin and what is cloth (#2498).
      if (asset.materialIds) { assert.deepEqual([...surface.subarray(i + 1, i + 4)], [asset.materialIds[v], 0, 0], `${f}: a named surface goes to the shader as it is`); continue }
      assert.equal(surface[i + 3], 255, `${f}: generated single-material pack needs a material response`)
      if (surface[i + 2] > 200) regions.add('head')
      else if (surface[i + 1] > 200) regions.add('hands or neck')
      else if (surface[i + 1] === 0) regions.add('cloth')
    }
    if (forearms || shins) assert.ok(bare > 0, f + ': sampled bare limbs')
    if (!asset.materialIds) assert.equal(regions.size, 3, `${f}: head, hands and clothing must shade separately`)
    let sum = 0, dark = 0, open = 0
    for (let v = 0; v < asset.vertexCount; v++) { const x = asset.ao[v] / 255; sum += x; if (x < 0.5) dark++; if (x > 0.85) open++ }
    const mean = sum / asset.vertexCount
    // A body has folds and open surfaces both: a flat bake (all open, all dark) is a broken one.
    assert.ok(mean > 0.45 && mean < 0.95, `${f}: mean ao ${mean.toFixed(2)} within 0.45..0.95`)
    assert.ok(dark / asset.vertexCount > 0.05 && open / asset.vertexCount > 0.3, `${f}: ${(100 * dark / asset.vertexCount).toFixed(0)}% of vertices in folds (> 5%), ${(100 * open / asset.vertexCount).toFixed(0)}% open (> 30%)`)
  }
  const b = readFileSync(join(SHIPPED_CHARACTERS_DIR, packs[0]))
  const asset = parseCharacterAuto(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
  const again = bakeCharacterAo(asset)
  assert.deepEqual(again, asset.ao.subarray(0, asset.vertexCount), `${packs[0]}: re-baking gives the shipped bytes`)
  ok(`all ${packs.length} shipped packs carry a bind-pose ambient occlusion bake with folds and open surfaces, and the bake is deterministic`)
}

// ── #1066: skinned people take their ambient light from the voxel GI, and the strong night fill is gone where it is live ──
{
  const { CHAR_WGSL, CHAR_GI_PROBE_WGSL, GI_PROBE_FACES } = await import('../characters/characters.ts')
  // The probe pass writes the buffer the colour pass reads: same faces per body, same binding.
  assert.match(CHAR_GI_PROBE_WGSL, /@compute @workgroup_size\(64\) fn cs_probe/, 'the GI probe pass has its compute entry')
  assert.match(CHAR_GI_PROBE_WGSL, /var<storage, read_write> probes: array<vec4f>/, 'the GI probe pass writes one vec4f per face')
  assert.match(CHAR_WGSL, /@group\(1\) @binding\(7\) var<storage, read> giProbes: array<vec4f>/, 'the colour pass reads the probes at group 1 binding 7')
  assert.ok(CHAR_WGSL.includes(`in.slot * ${GI_PROBE_FACES}u`) && CHAR_GI_PROBE_WGSL.includes(`pu.count * ${GI_PROBE_FACES}u`), 'both passes lay out GI_PROBE_FACES faces per body')
  // The GI goes through the march's own ambient rule, and only on frames whose probes were traced.
  assert.match(CHAR_WGSL, /if \(u\.giOn > 0\.5\) \{[^}]*giOverride = vec4f\(/s, 'the GI ambient is set through giOverride, gated on giOn')
  // The night fill that made a body glow against a black wall (0.14 to 0.18 against about 0, #1066) is off with the GI.
  const fill = CHAR_WGSL.split('\n').find((l) => l.includes('NIGHT_FILL *'))
  assert.ok(fill && fill.includes('(1.0 - u.giOn)'), 'the strong night fill is multiplied out where the GI ambient is live')
  ok('GI ambient: probe and colour passes agree on the probe layout, the GI goes through giOverride, and the night fill is off with it')
}

// ── #1135: the clock that animation reads stands still while a menu holds the game ──
{
  const clock = createPlayClock()
  assert.equal(clock.at(1000), 1000, 'never held, it is the wall clock')
  clock.hold(true, 2000)
  clock.hold(true, 2500) // every frame the menu is open says so again
  assert.equal(clock.at(9000), 2000, 'held, it stands where it was stopped')
  clock.hold(false, 9000)
  clock.hold(false, 9100)
  assert.equal(clock.at(9016), 2016, 'let go, it goes on from there with no jump')
  clock.hold(true, 10000)
  clock.hold(false, 10500)
  assert.equal(clock.at(10500), 3000, 'a second pause adds to the first')
  ok('play clock: stands still while held and resumes without a jump')
}

// ── #1319: every shipped pack's wrist joints sit inside its hand skin (bodega clerk had joints across the chest) ──
{
  const MAX_WRIST_TO_HAND_RATIO = 0.25
  const norm = (name) => name.toLowerCase().replace(/^.*mixamorig:?/, '').replace(/[^a-z0-9]/g, '')
  const jointInMesh = (asset, joint) => {
    const m = asset.inverseBindMatrices.subarray(joint * 16, joint * 16 + 16)
    const det3 = (a, b, c) =>
      m[a] * (m[b + 1] * m[c + 2] - m[b + 2] * m[c + 1])
      - m[a + 1] * (m[b] * m[c + 2] - m[b + 2] * m[c])
      + m[a + 2] * (m[b] * m[c + 1] - m[b + 1] * m[c])
    const det = det3(0, 4, 8) || 1
    return [-det3(12, 4, 8) / det, -det3(0, 12, 8) / det, -det3(0, 4, 12) / det]
  }
  const packs = readdirSync(SHIPPED_CHARACTERS_DIR).filter((f) => f.endsWith('.chr')).sort()
  let worstRatio = 0, worstAt = '', clerkSides = 0
  for (const f of packs) {
    const b = readFileSync(join(SHIPPED_CHARACTERS_DIR, f))
    const asset = parseCharacterAuto(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
    const isClerk = f === `${SF_SPECIALIST_SKINS.clerk}.chr`
    for (const side of ['left', 'right']) {
      const joint = (part) => asset.jointNodes.findIndex((n) => norm(asset.nodes[n].name) === side + part)
      const hand = joint('hand'), elbow = joint('forearm')
      if (hand < 0 || elbow < 0) continue
      let x = 0, y = 0, z = 0, n = 0
      for (let v = 0; v < asset.vertexCount; v++) {
        let weight = 0
        for (let i = 0; i < 4; i++) if (asset.skinJoints[v * 4 + i] === hand) weight += asset.skinWeights[v * 4 + i]
        if (weight < 0x8000) continue
        const o = v * CHR_STATIC_FLOATS
        x += asset.staticVertices[o]; y += asset.staticVertices[o + 1]; z += asset.staticVertices[o + 2]
        n++
      }
      if (!n) continue
      const wPos = jointInMesh(asset, hand), ePos = jointInMesh(asset, elbow)
      const forearmLen = Math.hypot(wPos[0] - ePos[0], wPos[1] - ePos[1], wPos[2] - ePos[2])
      assert.ok(forearmLen > 1e-4, `${f} ${side}: non-degenerate forearm length`)
      const ratio = Math.hypot(x / n - wPos[0], y / n - wPos[1], z / n - wPos[2]) / forearmLen
      assert.ok(
        ratio <= MAX_WRIST_TO_HAND_RATIO,
        `${f} ${side}: wrist joint is ${ratio.toFixed(3)} forearm lengths from hand skin (max ${MAX_WRIST_TO_HAND_RATIO})`,
      )
      if (ratio > worstRatio) { worstRatio = ratio; worstAt = `${f} ${side}` }
      if (isClerk) clerkSides++
    }
  }
  assert.equal(clerkSides, 2, `${SF_SPECIALIST_SKINS.clerk}: both left and right hands checked inside wrist skin`)
  ok(`#1319 all ${packs.length} shipped packs keep wrist joints inside their hand skin (worst ${worstRatio.toFixed(3)} forearm lengths on ${worstAt}, max ${MAX_WRIST_TO_HAND_RATIO})`)
}

// ── No entry point is called by another (#2447) ──
// WGSL has no such call: the whole module fails to compile, and everybody is drawn by boxes. The GPU checks see it too.
{
  const { CHAR_WGSL } = await import('../characters/characters.ts')
  const entries = [...CHAR_WGSL.matchAll(/@(?:fragment|vertex|compute)[^\n]*?\bfn (\w+)/g)].map((m) => m[1])
  assert.ok(entries.includes('fs_vel') && entries.includes('fs_ghost_vel') && entries.length >= 6, `the entry points are found (${entries})`)
  for (const name of entries) assert.equal(CHAR_WGSL.split(new RegExp(`\\b${name}\\(`)).length - 1, 1, `${name} is an entry point and is only written, never called`)
  ok('no entry point of the character shader is called by another')
  // What of a figure is left out near the eye and far away is left out of a ghost's depth as well, and by the one rule.
  const of = (name) => { const at = CHAR_WGSL.search(new RegExp(`fn ${name}\\(`)); return CHAR_WGSL.slice(at, CHAR_WGSL.indexOf('\n}', at)) }
  for (const name of ['evalCharacter', 'fs_under', 'fs_aux']) assert.match(of(name), /if \(fadedOut\(in\)\) \{ discard; \}/, `${name} leaves out what is faded`)
  ok("a ghost's depth is left out where its colour is")
}

// ── Seated drivers stay strictly above every sculpted car's floorpan (upright & overturned) ──
{
  const skinRangeAlongCarUp = (asset, inst, seatAt, carUp) => {
    const sv = asset.staticVertices, sj = asset.skinJoints, sw = asset.skinWeights
    const J = inst.currJoints, M = inst.model
    let minUp = Infinity, maxUp = -Infinity
    for (let v = 0; v < asset.vertexCount; v++) {
      const px = sv[v * CHR_STATIC_FLOATS], py = sv[v * CHR_STATIC_FLOATS + 1], pz = sv[v * CHR_STATIC_FLOATS + 2]
      let lx = 0, ly = 0, lz = 0
      for (let k = 0; k < 4; k++) {
        const w = sw[v * 4 + k] / 65535
        if (!w) continue
        const jo = sj[v * 4 + k] * 16
        lx += w * (J[jo] * px + J[jo + 4] * py + J[jo + 8] * pz + J[jo + 12])
        ly += w * (J[jo + 1] * px + J[jo + 5] * py + J[jo + 9] * pz + J[jo + 13])
        lz += w * (J[jo + 2] * px + J[jo + 6] * py + J[jo + 10] * pz + J[jo + 14])
      }
      const wx = M[0] * lx + M[4] * ly + M[8] * lz + M[12]
      const wy = M[1] * lx + M[5] * ly + M[9] * lz + M[13]
      const wz = M[2] * lx + M[6] * ly + M[10] * lz + M[14]
      const h = (wx - seatAt[0]) * carUp[0] + (wy - seatAt[1]) * carUp[1] + (wz - seatAt[2]) * carUp[2]
      if (h < minUp) minUp = h
      if (h > maxUp) maxUp = h
    }
    return { minUp, maxUp }
  }
  const loadPack = (file) => {
    const b = readFileSync(join(SHIPPED_CHARACTERS_DIR, file))
    return parseCharacterAuto(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
  }
  const donor = loadPack('style-c.chr')
  const playerOne = loadPack('player-one.chr')
  const enclosedCars = listSculptedCarManifests().filter((m) => m.id !== 'scooter' && m.id !== 'paymo')
  let worstFloorGap = Infinity
  for (const m of enclosedCars) {
    const size = [m.authoredLengthMeters * 10, 14, 20]
    const cab = sculptedDriverCabin(size, { seat: [0, 0, 0], floorY: 0, ceilY: 0, halfW: 0 }, m)
    const floorOffset = +(cab.floorY - cab.seat[1]).toFixed(2)
    for (const [label, frame, carUp] of [['upright', [0, 0, 0, 1], [0, 1, 0]], ['overturned', [1, 0, 0, 0], [0, -1, 0]]]) {
      const inst = createAnimInstance(playerOne)
      const p = {
        at: [cab.seat[0], cab.seat[1], cab.seat[2]],
        yaw: Math.PI / 2,
        frame,
        seed: 1,
        inCar: true,
        cabinHeight: +(cab.ceilY - cab.floorY).toFixed(2),
        cabinHalfW: cab.halfW,
        cabinFloorOffset: floorOffset,
        move: { move: NAMED.drive, t: 10 },
        time: 1,
      }
      stepCharacterAnim(inst, p, [0, 0, 0], 1.0)
      const { minUp, maxUp } = skinRangeAlongCarUp(playerOne, inst, cab.seat, carUp)
      const floorGap = cab.seat[1] + minUp - cab.floorY
      const roofGap = cab.ceilY - (cab.seat[1] + maxUp)
      assert.ok(floorGap >= 0.25, `${m.id} (${label}): driver shoe pokes below floorpan (gap=${floorGap.toFixed(2)} cells)`)
      assert.ok(roofGap >= 0.1, `${m.id} (${label}): driver head pokes above roof (gap=${roofGap.toFixed(2)} cells)`)
      if (floorGap < worstFloorGap) worstFloorGap = floorGap
    }
  }
  // Verify all 23 shipped packs (including borrowed Driving clips and disposed CPU vertex buffers) stay above steiner's low floorpan.
  const steiner = enclosedCars.find((m) => m.id === 'steiner')
  assert.ok(steiner, 'steiner manifest present')
  const sCab = sculptedDriverCabin([steiner.authoredLengthMeters * 10, 14, 20], { seat: [0, 0, 0], floorY: 0, ceilY: 0, halfW: 0 }, steiner)
  const sFloorOffset = +(sCab.floorY - sCab.seat[1]).toFixed(2)
  const allPacks = readdirSync(SHIPPED_CHARACTERS_DIR).filter((f) => f.endsWith('.chr')).sort()
  let worstCastGap = Infinity
  for (const file of allPacks) {
    const raw = loadPack(file)
    const asset = raw.clipAliases.drive !== undefined ? raw : borrowClips(raw, [donor])
    cacheSupportSkin(asset)
    // Simulate post-GPU-upload CPU vertex disposal: fitCabinFeet must rely solely on cached support skin.
    const slim = { ...asset, staticVertices: new Float32Array(), skinJoints: new Uint16Array(), skinWeights: new Uint16Array() }
    const inst = createAnimInstance(slim)
    const p = {
      at: [sCab.seat[0], sCab.seat[1], sCab.seat[2]],
      yaw: Math.PI / 2,
      frame: [1, 0, 0, 0],
      seed: 1,
      inCar: true,
      cabinHeight: +(sCab.ceilY - sCab.floorY).toFixed(2),
      cabinHalfW: sCab.halfW,
      cabinFloorOffset: sFloorOffset,
      move: { move: NAMED.drive, t: 10 },
      time: 1,
    }
    stepCharacterAnim(inst, p, [0, 0, 0], 1.0)
    const { minUp } = skinRangeAlongCarUp(asset, inst, sCab.seat, [0, -1, 0])
    const floorGap = sCab.seat[1] + minUp - sCab.floorY
    assert.ok(floorGap >= 0.25, `${file} on overturned steiner: shoe below floorpan (gap=${floorGap.toFixed(2)} cells)`)
    if (floorGap < worstCastGap) worstCastGap = floorGap
  }
  ok(`seated skinned drivers stay above every sculpted car floorpan upright & overturned (min gap +${worstFloorGap.toFixed(2)} cells across ${enclosedCars.length} vehicles; +${worstCastGap.toFixed(2)} across ${allPacks.length} packs after mesh disposal)`)
}

// ── #2590: bystanders and police cut the lowered long-gun look-around recording just like the player ──
{
  const loadPack = (file) => {
    const b = readFileSync(join(SHIPPED_CHARACTERS_DIR, file))
    return parseCharacterAuto(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
  }
  const donor = loadPack('style-c.chr')
  const withClips = (file) => {
    const a = loadPack(file)
    return a.clipAliases.rifleHold !== undefined ? a : borrowClips(a, [donor])
  }
  const chestYawDeg = (asset, inst) => {
    const c = asset.bones.chest * 16, w = inst.worldMats
    return Math.atan2(w[c + 8], -w[c + 10]) * 180 / Math.PI
  }
  const wrapDeg = (d) => { let a = d; while (a > 180) a -= 360; while (a < -180) a += 360; return a }

  for (const [slug, tool] of [
    [`${SF_SPECIALIST_SKINS.patrol}.chr`, 'rifle'],
    [`${SF_SPECIALIST_SKINS.pursuit}.chr`, 'rifle'],
    ['player-one.chr', 'ak47'],
  ]) {
    const asset = withClips(slug)
    // Standing: cycles 0 -> 3.6 s -> 0, never enters the late 70 deg twist (t = 3.6..10.6 s).
    const stand = createAnimInstance(asset)
    let baseYaw = 0, maxYawDelta = 0, maxStandT = 0, maxLooks = 0
    for (let i = 0; i < 660; i++) {
      const t = i / 60
      stepCharacterAnim(stand, {
        at: [0, 0, 0], yaw: 0, seed: 900000001,
        walking: 0, running: 0, pace: 0,
        weaponAnim: { tool, ads: false, fireAge: Infinity },
        handR: new Float64Array(12),
      }, [0, 0, 0], t)
      if (i === 0) baseYaw = chestYawDeg(asset, stand)
      maxStandT = Math.max(maxStandT, stand.activeTime)
      maxLooks = Math.max(maxLooks, stand.looks)
      if (t > 0.25) maxYawDelta = Math.max(maxYawDelta, Math.abs(wrapDeg(chestYawDeg(asset, stand) - baseYaw)))
    }
    assert.ok(maxLooks >= 3.5 && maxStandT <= 3.65, `${slug} standing NPC rifle hold must cut at 3.6 s (maxT=${maxStandT.toFixed(2)} s, maxLooks=${maxLooks.toFixed(2)} s)`)
    assert.ok(maxYawDelta < 56, `${slug} standing NPC rifle hold must not twist into late look-around (max chest yaw delta=${maxYawDelta.toFixed(1)} deg)`)

    // Moving: returns to straight ahead (0 s) and stays there while running, never playing the guard look-around.
    const move = createAnimInstance(asset)
    let z = 0, maxMoveT = 0
    for (let i = 0; i < 660; i++) {
      const t = i / 60
      // Stand for 2.5 s so inst.looks advances, then run forward for 8.5 s.
      const running = t >= 2.5
      if (running) z -= 42 / 60
      stepCharacterAnim(move, {
        at: [0, 0, z], yaw: 0, seed: 900000002,
        walking: running ? 1 : 0, running: running ? 1 : 0, pace: running ? 42 : 0,
        weaponAnim: { tool, ads: false, fireAge: Infinity },
        handR: new Float64Array(12),
      }, [0, 0, 0], t)
      if (t > 4.0) maxMoveT = Math.max(maxMoveT, move.upperTime)
    }
    assert.ok(maxMoveT <= 0.15 && move.looks === 0, `${slug} moving NPC rifle hold must settle back to 0 s (maxMoveT=${maxMoveT.toFixed(2)} s, looks=${move.looks.toFixed(2)} s)`)
  }
  ok('#2590 bystanders and police cut lowered long-gun look-around at 3.6 s standing and return to 0 s on the move')
}

// ── #2590: lowered pistols clear the right forearm across diverse shipped character packs ──
{
  const loadPack = (file) => {
    const b = readFileSync(join(SHIPPED_CHARACTERS_DIR, file))
    return parseCharacterAuto(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
  }
  const donor = loadPack('style-c.chr')
  const withClips = (file) => {
    const a = loadPack(file)
    return a.clipAliases.rifleHold !== undefined ? a : borrowClips(a, [donor])
  }
  const loadWeaponPts = (name) => {
    const glb = parseWeaponGlb(new Uint8Array(readFileSync(join(SHIPPED_CHARACTERS_DIR, '..', 'weapons', `${name}.glb`))))
    const pts = []
    for (const p of glb.primitives) for (let i = 0; i < p.vertices.length; i += 8) pts.push([p.vertices[i], p.vertices[i + 1], p.vertices[i + 2]])
    return pts
  }
  const out = (h, p) => [0, 1, 2].map((k) => h[9 + k] + h[k] * p[0] + h[3 + k] * p[1] + h[6 + k] * p[2])
  const ownArm = (part) => part === 'right forearm' || part === 'right upper arm'
  const weapons = [['sixSeven', loadWeaponPts('sixSeven')], ['deagle', loadWeaponPts('deagle')]]
  const packs = ['player-one.chr', 'style-c.chr', 'resident-12-streetwear-sneakerhead.chr', 'npc-s03-doorsmash-rider.chr']
  let worstCm = 0
  for (const slug of packs) {
    const asset = withClips(slug), body = bodySolid(asset)
    for (const [tool, pts] of weapons) {
      for (const [mode, spd, run, crouch] of [['stand', 0, 0, false], ['jog', 28, 0.5, false], ['sprint', 48, 1, false], ['crouch', 12, 0, true]]) {
        const inst = createAnimInstance(asset), handR = new Float64Array(12)
        let z = 0
        for (let i = 0; i < 180; i++) {
          const t = i / 60, v = crouch && t < 1.2 ? 0 : spd
          z -= v / 60
          const who = {
            at: [0, 0, z], yaw: 0, seed: 1, own: true,
            walking: v > 0 ? 1 : 0, running: run, pace: v, crouching: crouch,
            weaponAnim: { tool, ads: false, fireAge: Infinity },
            weaponMesh: WEAPON_MESHES[tool], handR,
          }
          stepCharacterAnim(inst, who, [0, 0, 0], t)
          if (i < 60 || i % 10 !== 0) continue
          body.pose(inst.currJoints, inst.outModel, [0, 0, 0])
          for (const p of pts) {
            const o = body.into(out(who.handDrawn ?? handR, p), ownArm)
            if (o.part) {
              const cm = o.deep * 10
              if (cm > worstCm) worstCm = cm
              assert.ok(cm <= 0.5, `${slug} ${tool} (${mode} @${t.toFixed(2)} s): lowered pistol clipped ${o.part} by ${cm.toFixed(2)} cm (max 0.5 cm)`)
            }
          }
        }
      }
    }
  }
  ok(`#2590 lowered pistols (sixSeven, deagle) clear the forearm across ${packs.length} shipped packs (worst ${worstCm.toFixed(2)} cm, max 0.50 cm)`)
}

console.log(`character-skin: ${passed} checks passed`)
