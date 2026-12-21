// Run with `node engine/factory/sculpt/test_pious.mjs <lod-directory>` for the five private GLBs.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { getSculptedCarManifest, resolveSculptedCarAssets, sculptedCarFit } from '../../page/sculpted-car-manifest.ts'
import { decodeSculptedGlb, SCULPTED_VERTEX_STRIDE } from '../../page/sculpted-car-decode.ts'
import {
  fillSculptedRig, SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS, sculptedDriverCabin, sculptedSteeringGripLocal,
} from '../../page/sculpted-car-rig.ts'

const manifest = getSculptedCarManifest('pious')
const lod = process.argv[2]
const car = { key: 1, size: [48, 17, 21], off: [24, 0, 10.5], pos: [0, 0, 0], rot: [0, 0, 0, 1], hide: [], lamps: [0.8, 0.4, 0.7, 0] }
const close = (a, b) => assert.ok(a.every((v, i) => Math.abs(v - b[i]) < 1e-6), a + ' vs ' + b)
const local = p => p.map((v, i) => (v - car.off[i]) / 10)
const at = (pose, bone, [x, y, z]) => [0, 1, 2].map(i => {
  const k = 16 * bone + i
  return (pose[k] * x + pose[k + 4] * y + pose[k + 8] * z + pose[k + 12]) / 10
})

test('Pious uses the fleet id, 1:1 scale and measured cabin', () => {
  assert.ok(manifest, 'missing pious registration')
  assert.equal(manifest.displayName, 'Kensho Pious')
  assert.equal(sculptedCarFit(manifest).fit, 1)
  const assets = resolveSculptedCarAssets(manifest)
  assert.deepEqual([assets.near, assets.traffic, ...assets.coarse].map(a => a.urls[0]),
    ['hi', 'traffic', 'L2', 'L3', 'L4'].map(s => 'sculpted/pious_' + s + '.glb'))
  const cabin = sculptedDriverCabin(car.size, {}, manifest)
  close(manifest.cabin.seatsMeters[0], [0.14, 0.535, -0.359])
  close(local(cabin.seat), [0.188, 0.294711, -0.364252])
  assert.ok(cabin.floorY < cabin.seat[1] && cabin.ceilY > 11.1)
  assert.equal(manifest.cabin.seatsMeters.length, 5)
})

for (let level = 0; level < 5; level++) test('Pious GLB L' + level, { skip: !lod }, async () => {
  const config = JSON.parse(readFileSync(join(lod, 'package/config.json')))
  const expected = config.levels[level]
  const bytes = readFileSync(join(lod, 'inputs', expected.file))
  const tierKind = level === 0 ? 'hero' : level === 1 ? 'traffic' : 'coarse'
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  const options = {
    tierKind, rig: manifest.rig, materials: manifest.materials, defaultDoorOpenDegrees: manifest.door.defaultOpenDegrees,
    expectedWheelbaseMeters: manifest.wheelbaseMeters, expectedSha256: expected.sha256,
  }
  const decoded = await decodeSculptedGlb(buffer, options)
  const { info, rig, parts, materials, mats, indices, geo } = decoded
  assert.equal(rig.length, 28)
  assert.deepEqual(info.missingBones, [])
  assert.equal(info.triangles, expected.triangles)
  assert.equal(info.vertices, expected.vertices)
  assert.equal(info.hasCabinControls, level < 2)
  assert.deepEqual(manifest.cabin.seatsMeters, config.seats)
  assert.deepEqual(manifest.cabin.eyeMeters, config.eye)
  assert.deepEqual(manifest.lamps.headMeters, config.lamps.head)
  assert.deepEqual(manifest.lamps.tailMeters, config.lamps.tail)
  assert.ok(materials.some(m => m.paint && m.name.startsWith('Argent')))
  const glass = materials.findIndex(m => m.name.startsWith('Glass |'))
  assert.equal(materials[glass].glass, level <= 2)
  if (level <= 2) {
    close([mats[glass * 32 + 3], mats[glass * 32 + 13]], [1, 0.851])
    assert.deepEqual(new Set(parts.filter(p => p.paneId).map(p => p.paneId)), new Set([1, 2, 3, 4, 5, 6, 7, 8]))
  }
  assert.ok(parts.every(p => !p.paneId || p.material === glass))
  // Count the roles as the shader reads them. The game groups projectors with headlamps,
  // stop and reverse with tails, and the indicators with amber markers.
  const ids = new Uint8Array(geo)
  const counts = Array(6).fill(0)
  const motion = Array(28).fill(0)
  for (const i of indices) {
    const offset = i * SCULPTED_VERTEX_STRIDE
    counts[ids[offset + 42]]++
    motion[ids[offset + 40]]++
  }
  // The source counts spinning discs with the rim and treats the two pedals as stationary.
  motion[0] += motion[14] + motion[15]
  for (let i = 0; i < 4; i++) motion[4 + i * 2] += motion[16 + i]
  for (const [name, triangles] of Object.entries(expected.motion)) {
    const bone = rig.find(b => b.name === name && b.present)
    assert.ok(bone, name)
    assert.equal(motion[bone.index], triangles * 3, name)
  }
  const r = expected.roles
  assert.deepEqual(counts.slice(1).map(n => n / 3), [r.head + r.projector, r.tail + r.reverse + r.highStop,
    (r.marker ?? 0) + r.turn, r.rotor ?? 0, r.fixedBrake])
  const reverse = parts.find(p => p.name === 'RL | reverse optics')
  assert.equal(materials[reverse.material].opticalRole, 5)
  assert.ok(parts.every(p => !/reflector|repeater boot|latch screw/i.test(p.name) || !p.role))
  const pose = (doors, steer = 0, lift = 0, detached = false) => {
    const out = new Float32Array(SCULPTED_POSE_WORDS)
    const wheels = Array(4).fill({ steer, roll: Math.PI / 2, susp: lift * 10, detached })
    const state = new Map([[1, { wheels, steer, surface: { speedKmh: 18 } }]])
    fillSculptedRig(out, 0, car, car.pos, rig, manifest, state, 0, doors, { throttle: 1, kmh: 18, gear: 1, rpm: 0.3 }, tierKind)
    return out
  }
  const swing = 67 * Math.PI / 180
  const doors = [1, 2, 26, 27]
  for (const [i, bone] of doors.entries()) {
    const src = config.doors.boneOrder[i]
    const suffix = config.seatOrder[i]
    const trim = parts.filter(p => p.name.startsWith('Trim_' + suffix))
    assert.equal(trim.reduce((n, p) => n + p.triangles, 0), expected.trim[src] ?? 0)
    assert.ok(trim.every(p => p.bone === bone && p.partId === 5 + i && materials[p.material].cabin))
    assert.equal(rig[bone].present, level <= 2)
    const moved = pose({ [['left', 'right', 'rearLeft', 'rearRight'][i]]: swing })
    for (const [j, other] of doors.entries()) {
      const [x, y, z] = config.rig[config.doors.boneOrder[j]].pivot
      const angle = i === j && level <= 2 ? (i % 2 ? swing : -swing) : 0
      close(at(moved, other, [x - 1, y, z]), [x - Math.cos(angle), y, z + Math.sin(angle)])
    }
  }
  for (const steer of [-33 * Math.PI / 180, 33 * Math.PI / 180]) for (const lift of config.wheels.travel) {
    const out = pose(null, steer, lift)
    close(out.slice(SCULPTED_POSE_LAYOUT.BULBS_OFFSET, SCULPTED_POSE_LAYOUT.BULBS_OFFSET + 3), [0.7, 0.8, 0.4])
    for (const [i, hub] of [3, 5, 7, 9].entries()) {
      const [x, y, z] = config.rig[hub].pivot
      const point = [x, y + 0.1, z]
      const angle = i < 2 ? steer : 0
      close(at(out, hub, point), [x, y + lift + 0.1, z])
      for (const bone of [hub + 1, 16 + i]) close(at(out, bone, point), [x + 0.1 * Math.cos(angle), y + lift, z + 0.1 * Math.sin(angle)])
    }
  }
  const detached = pose(null, 0, 0, true)
  for (const [i, hub] of [3, 5, 7, 9].entries()) {
    assert.ok(parts.some(p => p.bone === hub && p.role === 5 && p.partId === 32 + i))
    assert.ok(parts.some(p => p.bone === hub + 1 && p.partId === 24 + i))
    assert.ok(parts.some(p => p.bone === hub + 1 && p.partId === 28 + i))
    assert.ok(parts.some(p => p.bone === 16 + i && p.partId === 32 + i))
    for (const bone of [hub, hub + 1, 16 + i]) assert.equal(detached[bone * 16 + 15], bone === hub + 1 ? 0 : 1)
  }
  if (level <= 2) {
    close(rig[11].axis, config.rig[11].axis)
    for (const steer of [-0.06, 0, 0.06]) {
      const out = pose(null, steer)
      const grips = sculptedSteeringGripLocal(car.size, steer, manifest)
      close(at(out, 11, config.rig[11].pivot), config.rig[11].pivot)
      close(local(grips.left), at(out, 11, config.hands[0]))
      close(local(grips.right), at(out, 11, config.hands[1]))
    }
  }
  if (level < 2) {
    for (const [bone, pad] of [[14, [0.79, 0.366, -0.213]], [15, [0.769, 0.378, -0.338]]]) {
      close(at(detached, bone, rig[bone].pivot), rig[bone].pivot)
      assert.ok(at(detached, bone, pad)[0] > pad[0] + 0.02)
    }
  }
  if (level === 1) {
    const incomplete = { ...manifest.rig, doorNodes: { ...manifest.rig.doorNodes, rr: 'missing hinge' } }
    await assert.rejects(decodeSculptedGlb(buffer, { ...options, rig: incomplete }), /missing required rig bones: missing hinge/)
  }
})
