// #3054. Run both renderers up to their actual uploads, with no GPU or private recordings.
import assert from 'node:assert/strict'
import type { CoreFullExports } from '../../engine/page/core-abi.d.ts'
import { rows } from '../../engine/page/edits.ts'
import { footGroundAt } from '../../engine/page/foot-ground.ts'
import type { Target } from '../../engine/probe/gpu.ts'
import type { Marcher, View } from '../../engine/page/march.ts'
import { ON_FOOT } from '../../engine/page/person.ts'
import { people, type Person, type ShoeContacts } from '../../engine/page/people.ts'
import { cacheSupportSkin } from '../characters/character-anim.ts'
import { createCharacterRenderer } from '../characters/characters.ts'
import { limbRigFor } from '../characters/character-ik.ts'
import { parseMotionSet } from '../characters/motion-set.ts'
import { sampleShoeContacts } from '../characters/shoe-contacts.ts'
import { file, player, roster } from './motion/cast.mjs'
import { course } from './motion/course.mjs'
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
        assert.ok(start + size <= data.length, label + ' upload fits its buffer')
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
  const patches: { x: number; y: number; z: number; radius: number; reach: number; ghost: number; ambient: number }[] = []
  for (let i = 0; i < shade.length; i += 8) {
    const [x, y, z, width, , , length, ghost] = shade.slice(i, i + 8)
    patches.push({ x: x + anchor[0], y: y + anchor[1] + 0.12, z: z + anchor[2],
      radius: Math.abs(width), reach: Math.max(0, length), ghost, ambient: width < 0 ? 0 : length < 0 ? -length : 1 })
  }
  return { m, joints, patches, anchor }
}

// The ordinary figure still uses the original body projection. Submit it
// at the same actor position and compare all eight floats before decoding.
// Only the sign bit selecting the ambient round should differ.
function sunlit(p: Person, t: number) {
  assert.ok(player)
  const twin: Person = { at: p.at, seed: 99, yaw: p.yaw, avatar: player.name, umbrella: p.umbrella }
  const frame = draw(p, t, false, [twin])
  const shade = uploads.get('people-shadows')
  assert.ok(shade && shade.length >= 16)
  const expected = shade.slice(0, 8)
  assert.equal(expected[3], Math.fround(p.umbrella ? 5 : 2.6))
  assert.ok(expected[6] > 0)
  expected[3] = -expected[3]
  assert.deepEqual(shade.slice(8, 16), expected, 'keep the original sun strip without its ambient round')
  frame.patches.shift()
  return frame
}

const sample: ShoeContacts = {
  known: false, sun: true, grounded: true, x: 0, y: NaN, z: 0, offMap: false,
  left: { x: 0, y: 0, z: 0, radius: 0, ambient: 0 }, right: { x: 0, y: 0, z: 0, radius: 0, ambient: 0 },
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
  const measure = ({ m, joints, patches, anchor }: ReturnType<typeof draw>, ground: NonNullable<Person['footGround']>) => {
    return shoes.map(vertices => {
      let gap = Infinity, covered = false, inRound = false
      for (const v of vertices) {
        const [a, b, c] = skinnedMiddle(mesh, joints, [v])
        const [x, y, z] = anchor.map((o, k) => o + m[12+k] + m[k]*a + m[4+k]*b + m[8+k]*c)
        const h = y - ground(x, z)
        gap = Math.min(gap, h)
        if (h <= 0.15) for (const q of patches) {
          const d = Math.hypot(x - q.x, z - q.z)
          if (q.ambient > 0 && d < q.radius) inRound = true
          if (q.ambient === 1 && d <= 0.65 * q.radius) covered = true
        }
      }
      return { gap, covered, inRound }
    })
  }
  const fps = 60
  let last!: Person & { footGround: NonNullable<Person['footGround']> }
  let single = 0, uncovered = 0, over = 0, rest = 0, invalid = 0
  let early = 0, late = 0, flying = 0, both = 0, missed = 0
  const options = { asset: mesh, slope: -0.15, carry: true, observe({ p, t }) {
    last = p
    // Make the player the second palette on alternate draws.
    const crowd = Math.round(t * fps) % 2 === 1
    const npc: Person = { at: [p.at[0] + 10, p.at[1], p.at[2]], seed: 99, yaw: 2, avatar: player!.name }
    const frame = draw(p, t, false, crowd ? [npc] : [])
    const { patches } = frame
    if (crowd) {
      const patch = patches.shift()
      assert.ok(patch && Math.abs(patch.radius - 2.6) < 1e-5 && Math.abs(patch.x - npc.at[0]) < 1e-5)
    }
    if (t < 2) return
    assert.ok(Number.isFinite(chars.playerTreads()), 'wear the motion set')
    const feet = measure(frame, p.footGround)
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
    if (patches.filter(q => q.ambient === 1).length > supported.length) over++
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
  const standing = draw(last, 4)
  const stopped = standing.patches
  assert.ok(stopped.length)
  const edge = Math.max(...stopped.map(q => q.x)) + 0.25
  for (const rise of [1, NaN]) {
    const footGround = (x, z) => last.footGround(x, z) + (x > edge ? rise : 0)
    const cut = draw({ ...last, footGround }, 4).patches
    assert.ok(cut.every(q => q.x + q.radius <= edge || q.x - q.radius >= edge), 'rim does not cross the edge')
  }

  // Exercise daylight handover and the ghost exception on the same stop.
  march.direct = 1
  const lit = sunlit(last, 4), day = lit.patches
  assert.equal(day.filter(q => q.reach > 0).length, 1)
  assert.equal(day.filter(q => q.ambient > 0).length, stopped.length)
  assert.ok(measure(lit, last.footGround).every(f => f.gap > 0.15 || f.covered), 'sunlit supporting shoes')
  sunlit({ ...last, umbrella: true }, 4)
  // Fill all but one shadow slot without having to load a thousand rigs.
  const claim = chars.claim
  chars.claim = (p, off) => p.own ? claim(p, off) : 'skinned'
  const crowd: Person = { at: last.at, seed: 99, yaw: 2 }
  const full = draw(last, 4, false, Array(1023).fill(crowd)).patches
  chars.claim = claim
  assert.equal(full.length, 1024)
  assert.ok(full[1023].reach > 0, 'the last slot still carries the strip')
  assert.equal(draw(last, 4, true).patches.length, 0)
  folk.ownGhost = () => 0.8
  const ghost = draw(last, 4, true).patches
  assert.ok(ghost[0].reach > 0 && !ghost[0].ambient && ghost[0].radius === day[0].radius)
  assert.ok(ghost.length && ghost.every(q => Math.abs(q.ghost - 0.8) < 0.001))
  assert.equal(draw({ ...last, aloft: true }, 4, true).patches.length, 0)
  folk.ownGhost = undefined
  assert.equal(draw({ ...last, aloft: true }, 4).patches.length, 0)
  assert.equal(draw({ ...last, footGround: () => NaN }, 4).patches.length, 0)
  assert.equal(draw({ ...last, footGround: (x, z, ref = 0) => ref }, 4).patches.length, 0, 'absent deck in sun')
  march.direct = 0
  assert.equal(draw({ ...last, aloft: true }, 4).patches.length, 0)
  assert.equal(draw({ ...last, footGround: () => NaN }, 4).patches.length, 0)
  assert.equal(draw({ ...last, footGround: (x, z, ref = NaN) => ref }, 4).patches.length, 0)
  assert.equal(draw({ ...last, footGround: (x, z, ref = 0) => ref }, 4).patches.length, 0, 'absent deck')

  // #3044 protects the last supporting shoe. Check that shoe under
  // direct sun at all three rates and report coverage of both feet.
  march.day = march.direct = 1
  for (const rate of [30, 60, 120]) {
    let supported = 0, covered = 0
    const braking = { ...options, observe({ p, t }) {
      const frame = sunlit({ ...p, seed: rate }, t)
      if (t < 2) return
      const feet = measure(frame, p.footGround)
      const closest = feet[0].gap < feet[1].gap ? feet[0] : feet[1]
      if (closest.gap <= 0.15) assert.ok(closest.covered, mesh.name + ' lit brake at ' + rate + ' Hz, t=' + t)
      for (const f of feet) if (f.gap <= 0.15) {
        // A fading patch on the other foot can overlap its vertices
        // without qualifying as a full-strength contact.
        assert.ok(f.inRound, 'a round overlaps each supporting shoe')
        supported++
        if (f.covered) covered++
      }
    } }
    const brake = street(rate, braking)
    for (let i = 0; i < 3 * rate; i++) brake(i < 2 * rate ? 1 : 0)
    assert.ok(supported >= rate / 2)
    console.log(mesh.name, 'sunlit brake', { rate, covered, supported })
  }
  march.day = 0.2
  march.direct = 0

  if (mesh !== player) continue
  const failures: string[] = []
  // A kerb rises under the displayed root before the actor follows it.
  // Keep the real standing palette and leave one shoe on the lower road.
  const lip = standing.anchor[0] + standing.m[12]
  const crossing = (rise: number) => {
    sampleShoeContacts(sample, cacheSupportSkin(mesh), standing.joints, 0, standing.m, standing.anchor,
      (x, z) => last.footGround(x, z) + (x >= lip ? rise : 0))
    return sample.y
  }
  assert.ok(Number.isFinite(crossing(1.1)), 'grounded body keeps its strip across a rising kerb')
  assert.ok(sample.left.radius || sample.right.radius, 'the lower shoe still fits')
  sample.grounded = false
  assert.ok(Number.isNaN(crossing(1.1)), 'no kerb extension in the air')
  sample.grounded = true
  for (const rise of [NaN, -1.1, 2.1]) assert.ok(Number.isNaN(crossing(rise)), 'hole, drop or distant surface')

  // At slower presentation rates a running pose can clear the road by
  // 16 cm. Lift a copy of the displayed palette's root over the same grade.
  for (const lift of [1.6, 2.2]) {
    const model = standing.m.slice()
    model[13] += lift
    sampleShoeContacts(sample, cacheSupportSkin(mesh), standing.joints, 0, model, standing.anchor, last.footGround)
    const strength = Math.max(sample.left.ambient, sample.right.ambient)
    if (lift === 1.6 && !(strength > 0 && strength < 0.4)) failures.push('weak shade between high running steps')
    assert.ok(Number.isNaN(sample.y), 'a distant fading shoe cannot extend the body projection')
    if (lift === 2.2) assert.equal(strength, 0, 'far above the receiver')
  }

  // A grounded sprint repeatedly lifts both treads clear. The projected sun
  // strip belongs to the body. A fading round never counts as a planted shoe.
  for (const daylight of [false, true]) {
    march.day = daylight ? 1 : 0.2
    march.direct = daylight ? 1 : 0
    let frames = 0, clear = 0, blank = 0, strips = 0, attachedInAir = 0
    let previous = NaN, maxChange = 0, faintest = 1
    // street() caps its stick at a jog. Feed the renderer a steady sprint
    // at the motor's top speed and let the worn motion set choose the poses.
    const pace = ON_FOOT.top
    const ground = (_x: number, z: number) => 513 - (daylight ? 0 : 0.15) * (4060 - z)
    for (let i = 0; i < 5 * fps; i++) {
      const t = i / fps, z = 4060 - pace * t
      const p: Person = { own: true, seed: daylight ? 12 : 11, yaw: 0, at: [700, ground(700, z), z],
        footGround: ground, aloft: false, pace, walking: 1, running: 1, weaponAnim: last.weaponAnim,
        footMotion: { requested: pace, measured: pace, goal: [0, -pace] } }
      const frame = daylight ? sunlit(p, t) : draw(p, t)
      if (t < 2) continue
      assert.ok(Number.isFinite(chars.playerTreads()), 'sprint uses the worn motion set')
      frames++
      const feet = measure(frame, ground)
      const rounds = frame.patches.filter(q => q.ambient > 0)
      const tails = frame.patches.filter(q => q.reach > 0)
      assert.ok(rounds.length <= 2 && tails.length <= 1)
      strips += tails.length
      // Only rounds follow the displayed pose and its 0.08-cell bias.
      // The body strip starts at the actor and gets the full 0.12 lift.
      for (const q of rounds) assert.ok(q.reach === 0 && Math.abs(q.y - ground(q.x, q.z)) < 0.1)
      for (const q of tails) assert.ok(!q.ambient && Math.abs(q.y - ground(q.x, q.z) - 0.12) < 0.001)
      const supported = feet.filter(f => f.gap <= 0.15).length
      if (!supported) clear++
      if (rounds.filter(q => q.ambient === 1).length > supported) attachedInAir++
      const strongest = Math.max(0, ...rounds.map(q => q.ambient))
      if (!strongest) blank++
      faintest = Math.min(faintest, strongest)
      if (Number.isFinite(previous)) maxChange = Math.max(maxChange, Math.abs(strongest - previous))
      previous = strongest
    }
    const light = daylight ? 'daylight' : 'dusk'
    console.log(light, { frames, clear, blank, strips, attachedInAir, maxChange, faintest })
    assert.ok(frames === 180 && clear > 10, 'exercise repeated flight phases within a grounded sprint')
    if (strips !== (daylight ? frames : 0)) failures.push(light + ' strip count')
    if (blank || maxChange > 0.55 || faintest < 0.2 || faintest > 0.6) failures.push(light + ' ambient fade')
    if (attachedInAir) failures.push(light + ' false contact')
  }

  // Unlike street(), this course puts the motor on the steps themselves.
  // Read the actual treads from the core and keep the raw suspension flag.
  march.day = march.direct = 1
  for (const { grade, expectedAloft, minShaded = 0, seed, riser = 1, rate = fps, jump = false, ledge = false } of [
    { grade: -0.15, expectedAloft: 22, minShaded: 20, seed: 13 },
    { grade: -0.25, expectedAloft: 77, minShaded: 45, seed: 14 },
    { grade: -1 / 6, riser: 2, expectedAloft: 47, minShaded: 35, seed: 17 },
    // On shorter treads one airborne sample has neither level in reach.
    { grade: -0.2, riser: 2, expectedAloft: 62, seed: 18 },
    { grade: 0, jump: true, rate: 30, expectedAloft: 19, seed: 19 },
    { grade: 0, jump: true, rate: 60, expectedAloft: 39, seed: 15 },
    { grade: 0, jump: true, rate: 120, expectedAloft: 78, seed: 20 },
    { grade: -1 / 6, riser: 2, jump: true, expectedAloft: 90, seed: 21 },
    { grade: 0, ledge: true, expectedAloft: 27, seed: 22 },
  ]) {
    const blocks: number[][] = []
    for (let d = -20; d < 300; d++) {
      const h = ledge && d >= 60 ? -12 : riser * Math.min(grade ? -1 : 0, Math.floor(grade * d / riser))
      blocks.push([-20, h - 6, d - 1, 20, h, d])
    }
    const { step, core, put } = course({ fps: rate, own: true, floor: -21, takes: false })
    put(blocks)
    const ground = (x: number, z: number) => core.world_under(Math.floor(x), 540, Math.floor(z), 150)
    for (let i = 0; i < 2 * rate; i++) step()
    let frames = 0, aloft = 0, top = 0, shaded = 0, strips = 0, high = 0
    let flight = 0, unsupported = 0, matched = 0, previousY = NaN, rising = 0, falling = 0
    for (let i = 1; i < 3.5 * rate; i++) {
      const p = step(jump && i === rate ? ['ShiftLeft', 'Space'] : ['ShiftLeft'], [0, -0.9]).p as Person | null
      assert.ok(p)
      // Each run gets its own animation instance, independent of the braking test.
      const frame = draw({ ...p, seed, footGround: ground, weaponAnim: last.weaponAnim }, i / rate)
      const dy = p.at[1] - previousY
      previousY = p.at[1]
      if (i < rate / 2) continue
      frames++
      top = Math.max(top, p.pace ?? 0)
      if (!p.aloft) continue
      aloft++
      const { m, anchor, patches } = frame
      const x = anchor[0] + m[12], y = anchor[1] + m[13], z = anchor[2] + m[14]
      const tails = patches.filter(q => q.reach > 0)
      const rounds = patches.filter(q => q.ambient > 0)
      strips += tails.length
      if (rounds.length) shaded++
      // The second after Space includes takeoff, descent and the last
      // aloft draw on landing. On stairs, other strides also lose contact.
      if (ledge || (jump && i > rate && i <= 2 * rate)) {
        flight++
        if (dy > 0) rising++
        if (dy < 0) falling++
        if (y - ground(x, z) > 6) high++
        if (jump) assert.equal(patches.length, 0, 'running jump clears both rounds and strip')
        if (tails.length) failures.push('sun strip on ledge fall at frame ' + i)
        continue
      }
      assert.ok(grade && p.running)
      const [ax, ay, az] = p.at
      if (ay - ground(ax, az) > 2 && ay - ground(ax, az + 6) > 2) {
        unsupported++
        assert.equal(patches.length, 0, 'both treads out of reach')
        continue
      }
      const feet = measure(frame, ground)
      assert.ok(rounds.length <= 2 && rounds.length <= feet.filter(f => f.gap < 2).length)
      assert.ok(rounds.filter(q => q.ambient === 1).length <= feet.filter(f => f.covered).length)
      for (const q of rounds) {
        assert.ok(q.ambient <= 1 && q.reach === 0 && Math.abs(q.y - ground(q.x, q.z)) < 0.1)
        for (const edge of [q.z - q.radius, q.z + q.radius]) {
          assert.equal(ground(q.x, edge), ground(q.x, q.z), 'round stays on one tread')
        }
      }
      // Independent ordinary projection for this sun (unit horizontal
      // direction, reach capped at 100). Only the ambient sign changes.
      const expected = Float32Array.of(ax - anchor[0], ay - anchor[1], az - anchor[2], -2.6, -0.6, -0.8, 100, 0)
      const actual = uploads.get('people-shadows')?.subarray(0, 8)
      if (tails.length === 1 && actual && expected.every((v, k) => Object.is(v, actual[k]))) matched++
    }
    console.log('motor', { grade, rate, frames, aloft, shaded, strips, matched, unsupported, flight, rising, falling, high })
    assert.equal(frames, 3 * rate)
    assert.equal(aloft, expectedAloft)
    assert.equal(unsupported, grade === -0.2 ? 1 : 0)
    assert.equal(flight, jump && grade ? 59 : grade ? 0 : aloft)
    assert.equal(Math.round(top), 70)
    if (jump) assert.ok(rising && falling && high, 'jump above 60 cm with takeoff and descent')
    const steps = aloft - flight - unsupported
    if (matched !== steps) failures.push(grade + ' actor strips ' + matched + '/' + steps)
    if (shaded < minShaded) failures.push('lost shoe shade on stairs ' + grade)
  }

  // A real laid floor above the map. The sampler finds its top (#3138), so the shoes are shaded as on a street.
  // Where the core has no cells under the body the sampler echoes its reference: keep a body shadow only.
  const core = new WebAssembly.Instance(new WebAssembly.Module(file('page/core.wasm')), {}).exports as unknown as CoreFullExports
  const pad: number[] = []
  for (let z = 4040; z < 4080; z++) pad.push(680, 720, 512, z, 8)
  const { words } = rows(pad, [680, 512, 4040, 720, 513, 4080])
  const room = core.edits_room(words.length)
  new Int32Array(core.memory.buffer, room, words.length).set(words)
  core.world_edit(-1)
  assert.equal(core.world_under(700, 514, 4060, 4), 513)
  assert.ok(core.feet_at(700, 4060) < 509)
  assert.equal(footGroundAt(core, 700, 4060, 513.25), 513)
  march.day = 0.2
  march.direct = 0
  const rounds: number[] = []
  folk.footGround = (x, z, ref) => footGroundAt(core, x, z, ref)
  const laidOptions = { asset: mesh, carry: true, observe({ p, t }) {
    const { patches } = draw({ ...p, footGround: undefined }, t)
    if (t >= 2) rounds.push(patches.filter(q => q.ambient === 1 && q.reach === 0 && Math.abs(q.y - 513) < 0.2).length)
  } }
  const onLaid = street(fps, laidOptions)
  for (let i = 0; i < 4 * fps; i++) onLaid(0)
  console.log('laid floor', { frames: rounds.length, both: rounds.filter(n => n === 2).length })
  if (!rounds.length || rounds.some(n => n !== 2)) failures.push('shoes on a laid floor')
  folk.footGround = (x, z, ref) => ref === undefined || Math.abs(ref - core.feet_at(Math.floor(x), Math.floor(z))) <= 4 ? footGroundAt(core, x, z, ref) : ref
  let shaded = 0
  const standOptions = { asset: mesh, carry: true, observe({ p, t }) {
    const onFloor = { ...p, footGround: undefined }
    const { patches } = draw(onFloor, t)
    if (t < 2) return
    if (t === 2) {
      assert.equal(draw({ ...onFloor, aloft: true }, t).patches.length, 0, 'jump above the laid floor')
      march.direct = 1
      const floor = sunlit(onFloor, t).patches
      assert.equal(floor.length, 2)
      assert.equal(floor[1].ambient, 0.5)
      assert.equal(draw({ ...onFloor, aloft: true }, t).patches.length, 0, 'sunlit jump above the laid floor')
      march.direct = 0
    }
    if (patches.length === 1 && patches[0].ambient > 0 && patches[0].ambient < 1 &&
      Math.abs(patches[0].y - 513) < 0.1 && patches[0].reach === 0) shaded++
  } }
  const stand = street(fps, standOptions)
  for (let i = 0; i < 4 * fps; i++) stand(0)
  folk.footGround = null
  console.log('upper floor', { shaded })
  if (shaded !== 120) failures.push('grounded upper floor')
  assert.deepEqual(failures, [])
}

// Clay Street. The suspended body trails changes in road height while the
// displayed legs fit the current grade. Reproduce the measured ±12 cm lag
// in both directions at a normal jog, including starts and releases.
const messenger = roster.find(a => a.name === 'resident-09-bike-messenger')
assert.ok(messenger)
assert.equal(messenger.jointNodes.length, 34)
await chars.loadBuffer(messenger.name, file('sf/characters/' + messenger.name + '.chr'))
await chars.setPlayerAvatar(messenger.name)
for (let i = 0; i < 2 * takes + 2; i++) chars.beginFrame([0, 0, 0], 0)
march.day = march.direct = 1
// 37 cells/s × 16/60 s × 12.067% reproduces 1.19 cells of vertical lag.
const lag = 16, heights: number[] = []
let above = 0, below = 0, strips = 0
const jogOptions = { asset: messenger, carry: true, slope: -0.12067, observe({ p, t }) {
  assert.equal(p.aloft, false)
  heights.push(p.at[1])
  const at: Person['at'] = [p.at[0], heights[Math.max(0, heights.length - 1 - lag)], p.at[2]]
  const { m, anchor, joints, patches } = sunlit({ ...p, seed: 16, at }, t)
  assert.ok(Number.isFinite(chars.playerTreads()), 'messenger wears the motion set')
  const x = anchor[0] + m[12], z = anchor[2] + m[14], y = p.footGround(x, z)
  const delta = anchor[1] + m[13] - y
  if (delta > 1 && !above) {
    // Keep this exact palette and interrupt just the receiving road.
    const project = (ground: NonNullable<Person['footGround']>) => {
      sampleShoeContacts(sample, cacheSupportSkin(messenger), joints, 0, m, anchor, ground)
      return sample.y
    }
    sample.grounded = false
    assert.ok(Number.isNaN(project(p.footGround)), 'airborne runner keeps the one-cell limit')
    sample.grounded = true
    for (const rise of [1, -10, NaN]) {
      const cut = project((a, b) => p.footGround(a, b) + (a > x + 1 ? rise : 0))
      assert.ok(Number.isNaN(cut), 'no extra projection across a step, cliff or hole')
    }
    assert.ok(Number.isNaN(project((a, b, ref = 0) => a > x + 1 ? ref : p.footGround(a, b))), 'missing deck')
  }
  if (delta > 1) above++
  if (delta < -1) below++
  const tails = patches.filter(q => q.reach > 0)
  assert.ok(tails.length <= 1)
  for (const q of tails) {
    // On a suspended grade the actor and displayed root can disagree
    // in all three axes. Snapping the strip to the road breaks parity.
    assert.ok(!q.ambient && Math.hypot(q.x - at[0], q.y - at[1] - 0.12, q.z - at[2]) < 0.001)
    strips++
  }
} }
const jog = street(60, jogOptions)
for (let i = 0; i < 420; i++) jog(i < 120 || i >= 246 && i < 366 ? 1 : 0, i < 246 ? 0 : Math.PI)
console.log('messenger daylight', { frames: heights.length, above, below, strips })
assert.ok(above && below, 'exercise both signs of grounded root lag')
assert.equal(strips, heights.length, 'one body strip on every grounded road draw')
