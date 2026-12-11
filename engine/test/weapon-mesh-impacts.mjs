// Draw data and live firearm paths in Node, including the camera-to-muzzle cover disagreement.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createCombatTools, PRIM_FLOATS, TOOLS } from '../page/combat-tools.ts'
import { packWeaponFrame, people as peoplePass } from '../page/people.ts'
import { BONE } from '../page/ragdoll-bridge.ts'
import { resolveShotImpact } from '../page/ragdoll-live.ts'
import { intersectRayObb, MAT, traceFirearmImpact } from '../page/ray-hit.ts'
import { WEAPON_MESHES, WEAPON_VERTEX_FLOATS } from '../page/weapon-mesh.ts'

let passed = 0
function check(message) {
  passed++
  console.log(`  ok   ${message}`)
}

const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
const near = (a, b) => Math.abs(a - b) < 1e-5
const plus = (a, b) => a.map((n, i) => n + b[i])
const delta = (a, b) => a.map((n, i) => n - b[i])
const scale = (v, k) => v.map((n) => n * k)
const dot = (a, b) => a.reduce((sum, n, i) => sum + n * b[i], 0)
const cross = ([x, y, z], [u, v, w]) => [y * w - z * v, z * u - x * w, x * v - y * u]

// The first depth along local +Y. The authored muzzle ring begins at its anchor and has an open centre.
function entryAlongY(vertices, x, z) {
  let entry = Infinity
  for (let i = 0; i < vertices.length; i += 3 * WEAPON_VERTEX_FLOATS) {
    if (vertices[i + 4] >= -1e-5) continue // The mesh pass culls back faces.
    const a = vertices.subarray(i, i + 3)
    const b = vertices.subarray(i + WEAPON_VERTEX_FLOATS, i + WEAPON_VERTEX_FLOATS + 3)
    const c = vertices.subarray(i + 2 * WEAPON_VERTEX_FLOATS, i + 2 * WEAPON_VERTEX_FLOATS + 3)
    const ab = delta([...b], a), ac = delta([...c], a)
    const det = ab[0] * ac[2] - ac[0] * ab[2]
    if (Math.abs(det) < 1e-9) continue
    const s = ((x - a[0]) * ac[2] - (z - a[2]) * ac[0]) / det
    const t = (ab[0] * (z - a[2]) - ab[2] * (x - a[0])) / det
    if (s >= -1e-6 && t >= -1e-6 && s + t <= 1 + 1e-6) entry = Math.min(entry, a[1] + s * ab[1] + t * ac[1])
  }
  return entry
}

const seen = new Set()
const facesAtMuzzle = { saber: 0.24, sixSeven: 0.11, deagle: 0.19, mac10: 0.17, ak47: 0.12, awp: 0.16, rocket: 0.52, laser: 0.29, grapple: 0.24 }
for (const id of TOOLS) {
  const mesh = WEAPON_MESHES[id]
  if (id === 'rifle') {
    assert.equal(mesh, WEAPON_MESHES.ak47)
    check('legacy rifle shares the automatic rifle model and its muzzle')
    continue
  }
  const { vertices, muzzle } = mesh
  const stride = WEAPON_VERTEX_FLOATS
  assert.ok(vertices.length % (3 * stride) === 0 && vertices.every(Number.isFinite), id)
  const positions = []
  const finishes = new Set()
  let angled = 0
  for (let i = 0; i < vertices.length; i += 3 * stride) {
    const a = [...vertices.slice(i, i + 3)]
    const b = [...vertices.slice(i + stride, i + stride + 3)]
    const c = [...vertices.slice(i + 2 * stride, i + 2 * stride + 3)]
    const n = [...vertices.slice(i + 3, i + 6)]
    const face = cross(delta(b, a), delta(c, a))
    assert.ok(Math.hypot(...face) > 1e-7 && dot(face, n) / Math.hypot(...face) > 0.99999, `${id} face ${i}`)
    if (n.filter((axis) => Math.abs(axis) > 0.05).length > 1) angled++
    positions.push(...a, ...b, ...c)
    finishes.add(vertices.slice(i + 6, i + 10).join(','))
  }
  const shape = createHash('sha256').update(new Float32Array(positions)).digest('hex')
  assert.ok(!seen.has(shape) && angled > 48 && finishes.size >= 3, `${id} silhouette and finish`)
  seen.add(shape)
  if (id in facesAtMuzzle) {
    const ring = entryAlongY(vertices, muzzle[0] + facesAtMuzzle[id], muzzle[2])
    const recess = entryAlongY(vertices, muzzle[0], muzzle[2])
    assert.ok(near(ring, muzzle[1]) && recess - ring > 0.06 && recess - ring < 0.4, `${id} muzzle crown and recess (${ring}, ${recess})`)
  } else if (id === 'tennis') {
    for (const side of [-1, 1]) {
      let visibleRim = false
      for (let i = 0; i < vertices.length; i += stride) {
        if (near(vertices[i], 1.23) && near(vertices[i + 2], side * 0.08) && vertices[i + 5] * side > 0.9) visibleRim = true
      }
      assert.ok(visibleRim, 'racket rim winds outward on both sides')
    }
  }
  check(`${id} has a distinct faceted mesh, valid triangle normals and intentional surface finishes`)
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
