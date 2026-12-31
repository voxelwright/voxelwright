import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cacheSupportSkin } from '../../characters/character-anim.ts'
import { borrowClips, handsInSkin } from '../../characters/character-borrow.ts'
import { limbRigFor } from '../../characters/character-ik.ts'
import { donors, file, player, roster } from './cast.mjs'
import { probe } from './doctor.mjs'
import { skinnedMiddle } from './skin.mjs'
import { interruptions, street } from './street.mjs'

export const hash = data => createHash('sha256').update(data instanceof ArrayBuffer ? new Uint8Array(data) : data).digest('hex')
export const scenarios = ['stride', 'stroll', 'reverse', 'wall', 'late', 'fuzz']
/** Which shoes a sharp turn stands on (0 left, 1 right), without one that is being picked up. */
const held = (inst) => [0, 1].filter((k) => Number.isFinite(inst.pivotAge) && !Number.isNaN(inst.turnShoes[k].x) && inst.turnShoes[k].leaving <= 0)
/** A point of the tread this near the road is on it (cells). */
const TOUCHES = 0.15
const gaits = ['idle', 'stroll', 'briskWalk', 'walk', 'run', 'sprint']

const walk = 0.32
/** Each fixed scenario's keys, as [seconds, strength, yaw]. */
export const segmentsOf = {
  stride: [[0.5, 0], [1.6, walk], [0.9, 0]],
  stroll: [[0.5, 0], [2.5, 0.2], [0.9, 0]],
  reverse: [[0.5, 0], [1.2, 1], [1.2, 1, Math.PI], [0.9, 0]],
  wall: [[2, 1, -Math.PI / 9]],
  late: [[3, walk]],
}

function* script(scenario, fps, seed, own) {
  if (scenario === 'fuzz') return yield* interruptions(fps, seed)
  for (const [seconds, strength, yaw = 0] of own ?? segmentsOf[scenario]) {
    for (let i = 0; i < Math.round(seconds * fps); i++) {
      const late = scenario === 'late' && (i === fps / 2 || (i >= fps && (i + 1) % (fps / 10) !== 0))
      yield { strength, yaw, late }
    }
  }
}

function pack(name) {
  const asset = roster.find(a => a.name === name)
  if (!asset) throw new Error('Unknown rig ' + name)
  return asset
}

/** `segments`: the scenario's own keys, as [seconds, strength, yaw], for a turn at another point of the stride.
 * `slope`, `relief`, `kerb` and `skip`: the road, as `street` has it. */
export function replay({ rig = player.name, donor, scenario = 'stride', fps = 60, seed = 1405, segments, slope = 0, relief = 0, kerb, skip = 0 } = {}, hooks = {}) {
  assert.ok([30, 60, 120].includes(fps) && scenarios.includes(scenario), 'Expected 30/60/120 Hz and a known scenario')
  assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'Expected uint32 seed')
  const base = pack(rig)
  const pool = donor === undefined ? donors : [pack(donor)]
  // Tests can damage a private copy of a take, never the shared roster.
  const raw = hooks.source?.(base) ?? base
  const lent = borrowClips(raw, pool.filter(a => a.name !== rig), gaits)
  const mesh = hooks.baked?.(lent) ?? lent
  const clips = {}, frames = [], transitions = {}, palettes = []
  const inspect = probe(mesh)
  // Reproduce the renderer's post-upload view, retaining the independent
  // CPU geometry only on the measuring side of this boundary.
  handsInSkin(mesh)
  cacheSupportSkin(mesh)
  const asset = { ...mesh, staticVertices: new Float32Array(), skinJoints: new Uint16Array(),
    skinWeights: new Uint16Array(), indices: new Uint32Array(), images: [], ao: undefined }
  let sample, lastContacts, treads
  const feet = limbRigFor(asset)
  const plants = [0, 1].map(() => ({ points: new Map(), landed: 0, strayed: 0 }))
  const step = street(fps, { wall: scenario === 'wall', wide: scenario === 'fuzz', slope, relief, kerb, skip, mesh, asset, override: hooks.override,
    observe(state) { hooks.draw?.(state); sample = state } })
  let transition = 'start'
  for (const input of script(scenario, fps, seed, segments)) {
    const { clip, contacts, soles, speed, facing, rate } = step(input.strength, input.yaw, input.late)
    const { inst, pose, t, origin, p, shoes } = sample
    const name = mesh.clips[clip].name
    const slot = gaits.find(key => mesh.clipAliases[key] === clip)
    const key = slot === 'briskWalk' ? 'walk' : slot
    const source = clip < raw.clips.length ? raw : pool.find(a => {
      const take = a.clips[a.clipAliases[key]]
      return take && name === take.name + ' (from ' + a.name + ')'
    })
    assert.ok(source, 'Missing provenance for ' + name)
    const index = source === raw ? clip : source.clipAliases[key]
    clips[clip] ??= { name, slot, pack: source.name, index, take: source.clips[index].name,
      sha256: hash(file('sf/characters/' + source.name + '.chr')) }
    const previous = frames.at(-1)
    if (!previous || previous.clip !== clip) {
      transition = (previous ? clips[previous.clip].slot : 'start') + ' -> ' + slot
      transitions[transition] = (transitions[transition] ?? 0) + 1
    }
    const over = ([x, y, z]) => y - p.footGround(x, z)
    const model = Array.from(inst.model)
    for (let i = 0; i < 3; i++) model[12 + i] += origin[i]
    // The underside of each shoe, a few dozen points of it as the body first stands, with the edge that the toe leaves on.
    treads ??= shoes.map((vertices) => {
      const y = vertices.map((v) => skinnedMiddle(mesh, inst.currJoints, [v])[1]), least = Math.min(...y)
      const under = vertices.filter((v, k) => y[k] < least + 0.5), every = Math.ceil(under.length / 96)
      // And the ball of the foot, which no vertex need be near: the middle of the tread under the toe's joint.
      const at = (v) => skinnedMiddle(mesh, inst.currJoints, [v]), b = 16 * [feet.toeL, feet.toeR][shoes.indexOf(vertices)] + 12
      const near = under.map((v) => { const [x, , z] = at(v); return [Math.hypot(x - inst.worldMats[b], z - inst.worldMats[b+2]), v] }).sort((a, c) => a[0] - c[0])
      return [near.slice(0, 12).map(([, v]) => v), ...under.filter((v, k) => k % every === 0).map((v) => [v])]
    })
    const underside = treads.map((spots) => spots.map((vertices) => {
      const [x, y, z] = skinnedMiddle(mesh, inst.currJoints, vertices)
      return [0, 1, 2].map((k) => model[k]*x + model[4+k]*y + model[8+k]*z + model[12+k])
    }))
    const contact = shoes.map((vertices, i) => {
      const center = skinnedMiddle(mesh, inst.currJoints, vertices)
      const tip = skinnedMiddle(mesh, inst.currJoints, [contacts[i].vertex])
      const world = (k, [x, y, z]) => model[k]*x + model[4+k]*y + model[8+k]*z + model[12+k]
      // Track the same piece of tread between frames, even as the
      // lowest point rolls from the heel toward the toe.
      let slideCm = null, lateralCm = null
      if (previous && previous.shoes[i].heightCm < 1.5 && soles[i] < 0.15) {
        const prev = previous.shoes[i]
        const patch = skinnedMiddle(mesh, inst.currJoints, [lastContacts[i].vertex])
        if (over([0, 1, 2].map((k) => world(k, patch))) < 0.15) {
          const dx = world(0, patch) - prev.lowX, dz = world(2, patch) - prev.lowZ
          slideCm = 10 * Math.hypot(dx, dz)
          const vx = p.at[0] - previous.at[0], vz = p.at[2] - previous.at[2]
          if (speed >= 0.5) lateralCm = 10 * (dx*vz - dz*vx) / Math.hypot(vx, vz)
        }
      }
      // A shoe that turns on its ball sweeps its tip and its heel round one part of the tread that stays where it landed.
      // So follow the same points of the tread for as long as they touch the road: how far has the best of them strayed
      // from where it came down? One that skates takes them all along. New points take over as the shoe rolls, and start
      // from what the shoe has strayed by then: only a shoe that has left the road starts again. `landed` counts those.
      const plant = plants[i], heights = underside[i].map(over), least = () => Math.min(...[...plant.points.values()].map((spot) => spot.far))
      for (const [k, spot] of plant.points) spot.far = Math.max(spot.far, spot.from + 10 * Math.hypot(underside[i][k][0] - spot.x, underside[i][k][2] - spot.z))
      // A walk swings its shoe a centimetre and a half clear while the other one carries: it lands when it touches, or is the lower.
      const lands = soles[i] < 0.05 || soles[i] < soles[1 - i] + 0.05
      const down = heights.some((h) => h < TOUCHES) && (plant.points.size > 0 || lands)
      if (down && !plant.points.size) { plant.landed++; plant.strayed = 0 }
      else if (plant.points.size) plant.strayed = least()
      const strayCm = down ? plant.strayed : null
      if (!down) plant.points.clear()
      else heights.forEach((h, k) => {
        if (h >= TOUCHES) plant.points.delete(k)
        else if (!plant.points.has(k)) plant.points.set(k, { x: underside[i][k][0], z: underside[i][k][2], from: plant.strayed, far: plant.strayed })
      })
      return { slideCm, strayCm, landed: plant.landed, lateralCm, x: world(0, center), z: world(2, center), lowX: world(0, tip), lowZ: world(2, tip), heightCm: soles[i] * 10 }
    })
    lastContacts = contacts
    assert.ok(inst.currJoints.every(Number.isFinite) && model.every(Number.isFinite), 'Invalid pose at ' + t)
    palettes.push(Buffer.from(inst.currJoints.slice().buffer))
    frames.push({ frame: frames.length, time: t, input, at: [...p.at], speed, facing, clip, clipTime: pose.activeTime,
      rate, transition, blend: pose.blendAlpha, pivot: Number.isFinite(inst.pivotAge), held: held(inst), ...inspect(inst, source, index), shoes: contact, model })
  }
  return { trace: { rig, donor: donor ?? null, scenario, fps, seed, clips, transitions, frames },
    palettes: Buffer.concat(palettes), mesh }
}
