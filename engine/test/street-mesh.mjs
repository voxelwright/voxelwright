// A sleeping street car of a mesh model draws its hero mesh posed from the street (#584, page/street-mesh.ts). The rule
// and the pose without a GPU; engine/test/street-mesh-page.mjs reads drawn frames.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { heroInstance, heroSubMeshInstances, HERO_LOD1_DIST, selectHeroSkin } from '../page/hero-vehicle.ts'
import { nearestPosed, setStreetMesh, STREET_MESH_CONSTRAINED_DIST, STREET_MESH_DIST, streetMeshPose, streetMeshWanted } from '../page/street-mesh.ts'
import { wheelsFirst } from '../page/wheels.ts'

// street.ts `rotate`, as `show` places a car's look and `wake` places its body.
const rotate = (q, v) => {
  const [x, y, z, w] = q, ix = w * v[0] + y * v[2] - z * v[1], iy = w * v[1] + z * v[0] - x * v[2], iz = w * v[2] + x * v[1] - y * v[0], iw = -x * v[0] - y * v[1] - z * v[2]
  return [ix * w + iw * -x + iy * -z - iz * -y, iy * w + iw * -y + iz * -x - ix * -z, iz * w + iw * -z + ix * -y - iy * -x]
}
const turn = (yaw, pitch) => {
  const sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2), sp = Math.sin(pitch / 2), cp = Math.cos(pitch / 2)
  return [cy * 0 + sy * 0 * sp, sy * cp, cy * sp, cy * cp]
}

test('a sleeping car is posed where street.ts puts its look and living.ts wears it once awake', () => {
  const size = [47, 18, 23], look = { low: [-0.25, -0.5, 0.125], per: 4 }
  for (const [yaw, pitch] of [[0, 0], [1.1, 0.05], [-2.7, -0.08], [Math.PI, 0.02]]) {
    const q = turn(yaw, pitch), len = Math.hypot(...q), rot = q.map(n => n / len)
    const at = [1203.5, 47.25, -880.75]
    const want = rotate(rot, [look.low[0] - size[0] / 2, look.low[1], look.low[2] - size[2] / 2]).map((n, i) => n + at[i])
    const got = streetMeshPose(at, rot, size, look)
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(got[i] - want[i]) < 1e-9, `${yaw}/${pitch} axis ${i}: ${got[i]} vs ${want[i]}`)
  }
})

test('the switch, the type being ready and the distance decide whether a sleeping car is its mesh', () => {
  setStreetMesh(false)
  assert.equal(streetMeshWanted(true, 200), false, 'switch off: voxel look, as main has it')
  setStreetMesh(true)
  try {
    assert.equal(streetMeshWanted(true, 200), true, 'a parked car 20 m off is its mesh')
    assert.equal(streetMeshWanted(true, 600), true, 'and 60 m off')
    assert.equal(streetMeshWanted(false, 50), false, 'not while its skins load')
    assert.equal(streetMeshWanted(true, STREET_MESH_DIST + 1), false, 'beyond STREET_MESH_DIST its voxel look')
    assert.equal(streetMeshWanted(true, STREET_MESH_DIST + 1, STREET_MESH_DIST, true), true, 'already drawn stays mesh through hysteresis')
    assert.equal(streetMeshWanted(true, 950, STREET_MESH_CONSTRAINED_DIST, false), true, 'constrained (iOS/iPadOS/mobile) draws mesh within 100 m')
    assert.equal(streetMeshWanted(true, STREET_MESH_CONSTRAINED_DIST + 1, STREET_MESH_CONSTRAINED_DIST, true), true, 'constrained keeps mesh through hysteresis past 100 m')
  } finally { setStreetMesh(false) }
})

test('a street pose goes through the same hero path, with the full skin through 30 m', () => {
  const skin = { id: 'full' }, lod1 = { id: 'lod1' }
  const hero = { skin, lod1, subs: [{ sub: { slot: 'cockpit', id: 'interior' }, skin: { id: 'interior' } }], original: { kinds: new Uint16Array(1), size: [1, 1, 1], mechanical: () => false }, front: 0, planes: [] }
  const rot = [0, Math.sin(0.4), 0, Math.cos(0.4)]
  const posed = { hero, pos: [100, 20, 300], rot, cell: 0.25, born: { com: [0, 0, 0], size: [195, 58, 80] }, lamps: [0, 0, 0, 1] }
  const near = heroInstance(posed, [64, 0, 256], { cameraDistCells: 120 })
  assert.equal(near.skin, skin)
  assert.equal(near.opaqueGlass, false)
  assert.deepEqual(near.worldMat.slice(12, 15), [36, 20, 44], 'translation is the pose less the origin')
  const noCabin = heroInstance({ ...posed, hero: { ...hero, subs: undefined } }, [64, 0, 256], { cameraDistCells: 120 })
  assert.equal(noCabin.skin, skin)
  assert.equal(noCabin.opaqueGlass, true, 'a closed sleeping mesh car with no cockpit sub-mesh draws smoked opaque glass (#1137)')
  assert.equal(selectHeroSkin(hero, { cameraDistCells: 300 }), skin, 'keep full exterior at 30 m')
  const far = heroInstance(posed, [0, 0, 0], { cameraDistCells: HERO_LOD1_DIST + 1 })
  assert.equal(far.skin, lod1)
  assert.equal(far.opaqueGlass, true)
  const parked = heroInstance({ ...posed, parked: true, strobes: false }, [0, 0, 0], { cameraDistCells: 120 })
  assert.deepEqual(parked.lampMask, [0, 0, 0, 0], 'a parked sleeping mesh car has all lamps off')
  assert.equal(parked.strobes, false, 'a parked sleeping mesh car has patrol strobes off')
  assert.equal(selectHeroSkin(hero, { cameraDistCells: 600 }), lod1)
  assert.deepEqual(heroSubMeshInstances({ ...posed, hero: { ...hero, subs: undefined } }, [0, 0, 0], { cameraDistCells: 120 }), [])
})

test('wheels are kept for 64 cars, nearest first', () => {
  const feet = [0, 1, 2, 3].map(() => ({ at: [0, 0, 0], reach: 3 }))
  const cars = Array.from({ length: 80 }, (_, i) => ({ id: i, pos: [i * 50, 0, 0], feet, ridden: false }))
  const kept = wheelsFirst(cars, [0, 0, 0])
  assert.equal(kept.length, 64)
  assert.equal(kept.at(-1).id, 63)
})

test('the env probe follows the nearest sleeping mesh car when no awake hero is in sight', () => {
  assert.equal(nearestPosed([{ pos: [500, 0, 0] }, { pos: [40, 0, 3] }, { pos: [-90, 0, 0] }], [0, 0, 0]).pos[0], 40)
  assert.equal(nearestPosed([], [0, 0, 0]), undefined)
})
