// Draw data and live firearm paths in Node, including the camera-to-muzzle cover disagreement.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCombatTools, PRIM_FLOATS, TOOLS } from '../combat/combat-tools.ts'
import { packWeaponFrame, people as peoplePass } from '../../engine/page/people.ts'
import { BONE } from '../../engine/page/ragdoll-bridge.ts'
import { resolveShotImpact } from '../../engine/page/ragdoll-live.ts'
import { intersectRayObb, MAT, traceFirearmImpact } from '../../engine/page/ray-hit.ts'
import { ACTIVE_WEAPONS, parseWeaponGlb, syncWeaponMuzzle, WEAPON_GLB_VERTEX_FLOATS, WEAPON_MESHES } from '../../engine/page/weapon-mesh.ts'

let passed = 0
function check(message) {
  passed++
  console.log(`  ok   ${message}`)
}

const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
const near = (a, b, eps = 1e-5) => Math.abs(a - b) < eps
const plus = (a, b) => a.map((n, i) => n + b[i])
const delta = (a, b) => a.map((n, i) => n - b[i])
const scale = (v, k) => v.map((n) => n * k)
const dot = (a, b) => a.reduce((sum, n, i) => sum + n * b[i], 0)

const weaponsDir = fileURLToPath(new URL('../../engine/sf/weapons/', import.meta.url))
const seen = new Set()
assert.equal(WEAPON_MESHES.rifle, WEAPON_MESHES.ak47)
check('legacy rifle shares the AK47 GLB descriptor and muzzle')

for (const id of ACTIVE_WEAPONS) {
  const mesh = WEAPON_MESHES[id]
  assert.ok(mesh.glbUrl && mesh.glbUrl.endsWith(`${id}.glb`), `${id} has glbUrl`)
  const glbPath = join(weaponsDir, `${id}.glb`)
  const parsed = parseWeaponGlb(readFileSync(glbPath))
  assert.ok(parsed.triangles >= 1000 && parsed.primitives.length >= 1, `${id} has real GLB triangles (${parsed.triangles})`)
  assert.ok(parsed.muzzle, `${id} GLB contains Muzzle anchor node`)
  for (let axis = 0; axis < 3; axis++) {
    assert.ok(near(parsed.muzzle[axis], mesh.muzzle[axis], 0.02), `${id} muzzle axis ${axis} matches descriptor (${parsed.muzzle[axis]} vs ${mesh.muzzle[axis]})`)
  }
  assert.ok(mesh.muzzle[1] < -1.0, `${id} muzzle points forward along handR -Y`)
  const hash = createHash('sha256')
  let minY = Infinity, maxY = -Infinity
  for (const prim of parsed.primitives) {
    assert.ok(prim.vertices.length % WEAPON_GLB_VERTEX_FLOATS === 0 && prim.vertices.every(Number.isFinite), `${id} finite GLB vertices`)
    const vCount = prim.vertices.length / WEAPON_GLB_VERTEX_FLOATS
    assert.ok(prim.indices.length >= 3 && prim.indices.length % 3 === 0, `${id} valid triangle indices`)
    for (let k = 0; k < prim.indices.length; k++) {
      assert.ok(prim.indices[k] < vCount, `${id} index[${k}]=${prim.indices[k]} < vertexCount(${vCount})`)
    }
    for (let i = 0; i < prim.vertices.length; i += WEAPON_GLB_VERTEX_FLOATS) {
      const y = prim.vertices[i + 1]
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      const nLen = Math.hypot(prim.vertices[i + 3], prim.vertices[i + 4], prim.vertices[i + 5])
      assert.ok(nLen > 0.9 && nLen < 1.1, `${id} unit vertex normal`)
    }
    hash.update(Buffer.from(prim.vertices.buffer, prim.vertices.byteOffset, prim.vertices.byteLength))
  }
  if (id === 'saber') {
    assert.ok(parsed.primitives.some((p) => p.material.emissiveFactor.some((v) => v > 1.5)), 'saber preserves KHR_materials_emissive_strength')
  }
  if (id === 'laser') {
    assert.ok(parsed.primitives.some((p) => p.material.alphaMode === 'BLEND'), 'laser preserves BLEND alphaMode for transparent shell')
  }
  const digest = hash.digest('hex')
  assert.ok(!seen.has(digest), `${id} has distinct GLB geometry`)
  seen.add(digest)
  assert.ok(minY <= mesh.muzzle[1] + 0.15 && maxY > minY + 2.0, `${id} GLB spans grip-to-muzzle cleanly (${minY.toFixed(2)}..${maxY.toFixed(2)} cells)`)
  check(`${id} loads normalized GLB (${parsed.triangles} tris, ${parsed.primitives.length} prims, ${parsed.images.length} images, muzzle [${mesh.muzzle.join(', ')}])`)
}
for (const retired of ['grapple', 'tennis']) {
  assert.ok(TOOLS.includes(retired) && WEAPON_MESHES[retired].glbUrl === null, `${retired} retired from GLB roster`)
}
{
  const dummy = { id: 'sixSeven', glbUrl: '/weapons/sixSeven.glb', muzzle: [0, -2.184, -1.0511], vertices: new Float32Array(0) }
  syncWeaponMuzzle(dummy, [0, -3.0, -1.05])
  assert.deepEqual(dummy.muzzle, [0, -3.0, -1.05])
  check('syncWeaponMuzzle updates descriptor muzzle in place for local GLB overrides')
}

const eye = [0, 16, 8]
const aim = [0, 0, -1]
const hand = { feet: [0, 0, 3], handPos: [1.25, 15, 2], handRight: [1, 0, 0], handUp: [0, 0, 1], handBack: [0, -1, 0], yaw: 0 }
const mesh = WEAPON_MESHES.sixSeven
const person = { at: hand.feet, seed: 17, yaw: 0, weaponMesh: mesh, handR: new Float64Array([
  ...hand.handRight, ...hand.handUp, ...hand.handBack, ...hand.handPos,
]) }
const packed = new Float32Array(12)
assert.ok(packWeaponFrame(person, packed, 0, [0, 0, 0]))
const renderedMuzzle = [0, 1, 2].map((a) => packed[4 * a + 3] + packed[a] * mesh.muzzle[0] + packed[4 + a] * mesh.muzzle[1] + packed[8 + a] * mesh.muzzle[2])
const npc = { seed: 3, at: [0, 0, -24], yaw: 0 }
const farWall = (x, y, z) => z === -32 ? MAT.BRICK : 0
const car = (from, dir, max) => {
  const hit = intersectRayObb(from, dir, max, { center: [0, 15, -16], axes, half: [6, 3, 4] })
  return hit && { ...hit, id: 24, kind: 'parked', living: false, material: MAT.STEEL }
}

async function shoot(worldKind, people, streetRaycast, from = eye, holder = hand) {
  const shots = [], sounds = [], sparks = []
  const ray = (o, d, max) => traceFirearmImpact(o, d, max, { worldKind, streetRaycast }, people)
  const tools = await createCombatTools(null, 'rgba16float', {
    holder: () => holder,
    raycast: ray,
    firearmRaycast: ray,
    ballisticsFire: (caliber, origin, dir, hit) => { shots.push({ caliber, origin, dir, hit }); return 1 },
    combatAudio: { bulletImpact: (material, impact) => sounds.push({ material, ...impact }) },
    emitSparks: (...args) => sparks.push(args),
  }, { spreadEnabled: false })
  tools.select('sixSeven')
  tools.primary(from, aim, true)
  assert.equal(shots.length, 1, 'each shot reaches the physical dispatch once')
  const { data, count } = tools.drawList(from, aim)
  const prims = Array.from({ length: count }, (_, i) => data.slice(i * PRIM_FLOATS, (i + 1) * PRIM_FLOATS))
  tools.destroy()
  if (shots[0].hit) {
    assert.equal(sounds.length, 1, 'one spatial impact cue per confirmed contact')
    assert.deepEqual(sounds[0].at, shots[0].hit.pos)
    assert.deepEqual(sounds[0].dist, shots[0].hit.dist)
  }
  return { ...shots[0], sounds, sparks, prims }
}

{
  const shot = await shoot(farWall, [npc])
  assert.deepEqual(shot.origin, renderedMuzzle, 'physics and the rendered muzzle use the same transform')
  assert.equal(shot.hit.npcSeed, npc.seed)
  assert.equal(shot.hit.npcBone, BONE.Head)
  assert.equal(shot.sounds[0].material, 'headshot')
  const impact = resolveShotImpact(shot.hit.npcBone, shot.dir, 'rifle', { caliber: shot.caliber })
  assert.ok(impact.damage > 0 && dot(impact.impulse, shot.dir) > 0, 'head hit carries a forward, damaging impulse')
  assert.equal(shot.sparks.length, 0, 'flesh does not emit metal sparks')
  assert.ok(shot.prims.some((row) => row[11] > 0.5 && row[12] === 0 && row[8] > row[9] * 4), 'flesh emits red droplets')
  check('head hit uses the rendered muzzle, exact bone, red particles, positional foley and directional impulse')
}

{
  const shot = await shoot(farWall, [npc], car)
  assert.equal(shot.hit.car.id, 24)
  assert.equal(shot.hit.npcSeed, undefined)
  assert.equal(shot.sounds[0].material, MAT.STEEL)
  assert.deepEqual(shot.sparks[0][0], shot.hit.pos)
  check('parked steel car occludes the pedestrian and emits sparks and steel foley at its hit point')
}

{
  const shot = await shoot(farWall, [{ ...npc, inCar: true }])
  assert.equal(shot.hit.bodyId, 0)
  assert.equal(shot.hit.material, MAT.BRICK)
  assert.equal(shot.hit.npcSeed, undefined)
  assert.equal(shot.sounds[0].material, MAT.BRICK)
  assert.equal(shot.sparks.length, 0)
  assert.ok(shot.prims.some((row) => row[11] > 0.25 && row[11] < 0.4 && row[12] === 0))
  check('brick wall receives the voxel hit request, brick audio and dust instead of metallic sparks')
}

{
  const cover = (x, y, z) => x === 1 && y >= 13 && y <= 17 && z === 0 ? MAT.BRICK : farWall(x, y, z)
  const seen = traceFirearmImpact(eye, aim, 40, { worldKind: cover }, [npc])
  assert.equal(seen.npcSeed, npc.seed, 'camera can see the target around the edge of cover')
  const shot = await shoot(cover, [npc])
  assert.deepEqual(shot.origin, hand.handPos, 'physical round starts before the wall that clips the barrel')
  assert.equal(shot.hit.pos[2], 1)
  assert.equal(shot.hit.npcSeed, undefined)
  assert.equal(shot.sounds[0].material, MAT.BRICK)
  check('near cover blocks a muzzle that clips through it even when the camera sees a pedestrian')
}

{
  // The camera sees a cell above the barrel. The gun sight and its shot resolver deliberately
  // report different results, as can happen if a cheap aim provider projects a proxy silhouette.
  const cameraHit = { pos: plus(eye, scale(aim, 20)), dist: 20, normal: [0, 0, 1], npcSeed: npc.seed, material: 'flesh' }
  const events = []
  const tools = await createCombatTools(null, 'rgba16float', {
    holder: () => hand,
    firearmRaycast: (from) => from === eye ? cameraHit : null,
    ballisticsFire: (_cal, _from, _dir, hit) => { events.push(hit); return 1 },
    combatAudio: { bulletImpact: () => events.push('false impact') },
  }, { spreadEnabled: false })
  tools.select('sixSeven')
  tools.primary(eye, aim, true)
  assert.deepEqual(events, [null])
  tools.destroy()
  check('a sight-only hit never becomes a muzzle hit or plays impact audio')
}

{
  const tools = await createCombatTools(null, 'rgba16float', { viewWeaponMesh: () => true })
  tools.select('saber')
  const idle = tools.viewWeapon(eye, aim, 0)
  assert.equal(idle.weaponMesh, WEAPON_MESHES.saber)
  assert.equal(tools.drawList(eye, aim).count, 0, 'drawn hilt is a mesh even before ignition')
  tools.primary(eye, aim, true)
  const dt = 0.06
  const mount = tools.viewWeapon(eye, aim, dt)
  const emitter = mount.handR.slice(9, 12).map((x, i) => x + mount.handR[3 + i] * mount.weaponMesh.muzzle[1])
  tools.update(dt, eye, aim)
  const blade = tools.drawList(eye, aim)
  assert.equal(blade.count, 3, 'blade halo, core and emitter light use the effects pass')
  for (let axis = 0; axis < 3; axis++) assert.ok(near(blade.data[axis], emitter[axis] - eye[axis]))
  tools.select('tennis')
  assert.equal(tools.viewWeapon(eye, aim, 0).weaponMesh, WEAPON_MESHES.tennis)
  tools.select(null)
  assert.equal(tools.viewWeapon(eye, aim, 0), null)
  tools.destroy()
  check('first-person hilt mesh stays on the saber emitter during the swing and the racket has its own mesh')
}

{
  // A device that rejects only the held-weapon pipelines: the people pass must still draw, and still ask who is there
  // (that is where the page learns whom a shot can hit).
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage ??= { COPY_DST: 8, VERTEX: 32, UNIFORM: 64, STORAGE: 128 }
  globalThis.GPUTextureUsage ??= { COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 }
  const device = {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipelineAsync: async ({ label }) => {
      if (label.startsWith('held weapon')) throw new Error('rejected for the check')
      return { label }
    },
    createSampler: () => ({}),
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createBuffer: () => ({ destroy() {} }),
    createBindGroup: () => ({}),
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, copyExternalImageToTexture() {} },
  }
  const logged = []
  const error = console.error
  console.error = (...args) => logged.push(args.join(' '))
  let asked = 0
  try {
    const pass = await peoplePass(device, 'rgba16float', { sun: { s: [0, 1, 0] } }, { painter: { paint: () => new Promise(() => {}) } })
    pass.from.push(() => { asked++; return [] })
    pass.prepare({ size: [64, 64] }, { eye, forward: aim, right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }, 1)
  } finally {
    console.error = error
  }
  assert.equal(asked, 1, 'the people sources are still asked')
  assert.ok(logged.some((line) => line.includes('weapon pipeline failed')), 'the failure is reported')
  check('a rejected weapon pipeline leaves people drawn and shootable')
}

console.log(`weapon-mesh-impacts: ${passed} checks passed`)
