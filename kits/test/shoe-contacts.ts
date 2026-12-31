// #3054. Run both renderers up to their actual uploads, with no GPU or private recordings.
import assert from 'node:assert/strict'
import type { Target } from '../../engine/probe/gpu.ts'
import type { Marcher, View } from '../../engine/page/march.ts'
import { people, type Person } from '../../engine/page/people.ts'
import { createCharacterRenderer } from '../characters/characters.ts'
import { limbRigFor } from '../characters/character-ik.ts'
import { parseMotionSet } from '../characters/motion-set.ts'
import { file, player, roster } from './motion/cast.mjs'
import { street } from './motion/street.mjs'
import { shoeVertices, skinnedMiddle } from './motion/skin.mjs'

const motion = file('sf/characters/player.mot'), takes = parseMotionSet(motion).takes.length
Object.assign(globalThis, {
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  GPUBufferUsage: { COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 },
  GPUTextureUsage: { COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
  createImageBitmap: async () => ({ width: 1, height: 1, close() {} }),
  fetch: async url => url === '/characters/player.mot' ? new Response(motion) : new Response(null, { status: 404 }),
})
const uploads = new Map<string, Float32Array>()
const blank = () => ({})
const device = {
  features: new Set(), limits: { maxTextureDimension2D: 8192 },
  createBuffer: d => ({ ...d, destroy() {}, getMappedRange: () => new ArrayBuffer(d.size), unmap() {} }),
  createTexture: () => ({ createView: blank, destroy() {} }),
  createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
  createRenderPipelineAsync: async () => ({ getBindGroupLayout: blank }),
  createComputePipelineAsync: async () => ({ getBindGroupLayout: blank }),
  createBindGroupLayout: blank, createPipelineLayout: blank, createBindGroup: blank, createSampler: blank,
  pushErrorScope() {}, popErrorScope: async () => null,
  queue: {
    copyExternalImageToTexture() {}, writeTexture() {}, onSubmittedWorkDone: async () => {},
    writeBuffer({ label }, offset, data, start, size) {
      if (['people-shadows', 'char-instances', 'char-curr-joints'].includes(label)) {
        assert.equal(offset, 0)
        uploads.set(label, data.slice(start, start + size))
      }
    },
  },
} as unknown as GPUDevice
const march = { day: 0.2, direct: 0, sun: { s: [0.6, 0.05, 0.8] }, panes: blank, localLights: {}, dynShadowSource: blank }
const world = march as unknown as Marcher
const folk = await people(device, 'rgba8unorm', world)
const chars = folk.characters = createCharacterRenderer(device, world)
let actors: Person[] = []
folk.from.push(() => actors)
const target: Target = { size: [1280, 720], format: 'rgba8unorm', color: {} as GPUTextureView, depth: {} as GPUTextureView }
const view: View = { eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
function draw(p: Person, t: number, skip = false, ahead: Person[] = []) {
  uploads.clear()
  actors = [...ahead, p]
  view.eye = [p.at[0], p.at[1] + 14, p.at[2] + 40]
  assert.ok(folk.prepare(target, view, t, skip))
  const anchor = view.eye.map(v => Math.floor(v / 64) * 64)
  const instances = uploads.get('char-instances'), palette = uploads.get('char-curr-joints')
  assert.ok(instances && palette)
  const m = instances.slice(-44)
  const joints = palette.subarray(new Uint32Array(m.buffer)[32] * 16)
  const shade = uploads.get('people-shadows') ?? []
  const patches: { x: number; y: number; z: number; radius: number; reach: number; ghost: number }[] = []
  for (let i = 0; i < shade.length; i += 8) {
    const [x, y, z, radius, , , reach, ghost] = shade.slice(i, i + 8)
    patches.push({ x: x + anchor[0], y: y + anchor[1] + 0.12, z: z + anchor[2], radius, reach, ghost })
  }
  return { m, joints, patches, anchor }
}

for (const mesh of [player, roster.find(a => a.name === 'npc-s06-bodega-clerk')]) {
  assert.ok(mesh)
  await chars.loadBuffer(mesh.name, file('sf/characters/' + mesh.name + '.chr'))
  await chars.setPlayerAvatar(mesh.name)
  chars.beginFrame([0, 0, 0], 0)
  await new Promise(resolve => setImmediate(resolve))
  for (let i = 0; i < 2 * takes + 2; i++) chars.beginFrame([0, 0, 0], 0)
  // The dressed player has a separate indexed shoe material. On a single
  // material body use all vertices primarily weighted to a foot or toe.
  const shoe = mesh.primitives.find(p => mesh.materials[p.materialIndex].name === 'shoe')
  const indexed = shoe && [...new Set(mesh.indices.slice(shoe.firstIndex, shoe.firstIndex + shoe.indexCount))]
  const shoes = indexed ? ['Left', 'Right'].map(side => indexed.filter(v =>
    mesh.nodes[mesh.jointNodes[mesh.skinJoints[4*v]]].name.includes(side))) : shoeVertices(mesh, limbRigFor(mesh))
  if (mesh === player) assert.equal(shoes.flat().length, indexed?.length)
  const fps = 60
  let last!: Person & { footGround: NonNullable<Person['footGround']> }
  let single = 0, uncovered = 0, over = 0, rest = 0, invalid = 0
  let early = 0, late = 0, flying = 0, both = 0, missed = 0
  const options = { asset: mesh, slope: -0.15, carry: true, observe({ p, t }) {
    last = p
    // Make the player the second palette on alternate draws.
    const crowd = Math.round(t * fps) % 2 === 1
    const npc: Person = { at: [p.at[0] + 10, p.at[1], p.at[2]], seed: 99, yaw: 2, avatar: player!.name }
    const { m, joints, patches, anchor } = draw(p, t, false, crowd ? [npc] : [])
    if (crowd) {
      const patch = patches.shift()
      assert.ok(patch && Math.abs(patch.radius - 2.6) < 1e-5 && Math.abs(patch.x - npc.at[0]) < 1e-5)
    }
    if (t < 2) return
    assert.ok(Number.isFinite(chars.playerTreads()), 'wear the motion set')
    const feet = shoes.map(vertices => {
      let gap = Infinity, covered = false
      for (const v of vertices) {
        const [a, b, c] = skinnedMiddle(mesh, joints, [v])
        const [x, y, z] = anchor.map((o, k) => o + m[12+k] + m[k]*a + m[4+k]*b + m[8+k]*c)
        const h = y - p.footGround(x, z)
        gap = Math.min(gap, h)
        if (h <= 0.15 && patches.some(q => Math.hypot(x - q.x, z - q.z) <= 0.65 * q.radius)) covered = true
      }
      return { gap, covered }
    })
    if (patches.length > 2 || patches.some(q => q.reach !== 0 || !(q.radius > 0 &&
      Math.abs(q.y - p.footGround(q.x, q.z)) < 0.1))) invalid++
    if (t >= 3) {
      rest++
      assert.ok(Math.abs(Math.min(...feet.map(f => f.gap))) <= 0.15, 'one shoe within 1.5 cm at rest')
    }
    const supported = feet.filter(f => f.gap <= 0.15)
    if (supported.length) {
      if (t < 2.5) early++
      else if (t < 3) late++
      if (supported.length === 2) both++
      if (!supported.some(f => f.covered)) missed++
      if (!supported.every(f => f.covered)) uncovered++
      if (feet.some(f => f.gap > 0.35)) single++
    } else flying++
    if (patches.length > supported.length) over++
  } }
  const step = street(fps, options)
  for (let i = 0; i < 4 * fps; i++) step(i < 2 * fps ? 1 : 0)
  console.log(mesh.name, { early, late, both, flying, single, rest, missed, uncovered, over })
  assert.equal(missed, 0, 'braking support outside every half-strength round')
  assert.equal(uncovered, 0, 'each supporting shoe reaches half strength')
  assert.equal(invalid, 0, 'grounded dusk rounds only')
  assert.ok(early && late && both && rest && single)
  assert.equal(over, 0, 'no attached patch during a swing')

  // The temporary page sampler is visible during claim, then released.
  folk.footGround = last.footGround
  const local: Person = { ...last, footGround: undefined }
  assert.ok(draw(local, 4).patches.length)
  assert.equal(local.footGround, undefined)
  assert.equal(local.shoeContacts, undefined)
  folk.footGround = null

  // Keep the outer shoe from spilling over a step or a hole. Use the
  // standing contact as the survey point, then change the actual sampler.
  const stopped = draw(last, 4).patches
  assert.ok(stopped.length)
  const edge = Math.max(...stopped.map(q => q.x)) + 0.25
  for (const rise of [1, NaN]) {
    const footGround = (x, z) => last.footGround(x, z) + (x > edge ? rise : 0)
    const cut = draw({ ...last, footGround }, 4).patches
    assert.ok(cut.every(q => q.x + q.radius <= edge || q.x - q.radius >= edge), 'rim does not cross the edge')
  }

  // Exercise daylight handover and the ghost exception on the same stop.
  march.direct = 1
  const day = draw(last, 4).patches
  assert.equal(day.filter(q => q.reach > 0).length, 1)
  assert.equal(draw(last, 4, true).patches.length, 0)
  folk.ownGhost = () => 0.8
  const ghost = draw(last, 4, true).patches
  assert.ok(ghost.length && ghost.every(q => Math.abs(q.ghost - 0.8) < 0.001))
  assert.equal(draw({ ...last, aloft: true }, 4, true).patches.length, 0)
  folk.ownGhost = undefined
  march.direct = 0
  assert.equal(draw({ ...last, aloft: true }, 4).patches.length, 0)
  assert.equal(draw({ ...last, footGround: () => NaN }, 4).patches.length, 0)
  assert.equal(draw({ ...last, footGround: (x, z, ref = NaN) => ref }, 4).patches.length, 0)
}
