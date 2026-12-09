// A generated car's HSK1 mesh drawn on the street in place of its voxel record (#961), development only, imported by
// stage-boot.ts only when `?huskCar=<name>` asks (husk-car.ts holds the switch, the pose maths and the slot). Each
// frame `collect` takes the street's cars of the model (street.ts `huskCars`), gives every one a level of detail by
// its height on screen (husk-car.ts `planHuskLevels`: hysteresis, at most two cars at level 0), and hides all their voxel
// looks from the colour passes (`Piece.meshDrawn`: they still cast the sun's shadow and keep their wheels, physics, seats
// and picks). `prepare` writes one small uniform per car in the frustum (its model matrix this frame and
// last, for motion vectors under TAA) and `record`/`recordGlass`/`recordAux` draw the pack at the car's level with husk-view.ts's lit
// shader in the overlay pass. The world's light reaches it as it reaches the voxel pieces (#948, husk-view.ts
// `HUSK_WORLD_WGSL`): the sun's maps shade each pixel, so a building's shadow edge crosses the body as it crosses the
// road, and the local lights (street lamps, shop fronts, other cars' lamps) light its paint and glass. What it lacks:
// reflections and dents. Its lamps (#961): the pack's mask map makes its head and tail lamps glow as the
// street's lamp state for the car says (`HuskCarPose.lamps`, words 90 and 91) and its glass dark and glossy, and the
// beams the street casts for the car's model start at the mask's lamp centres (`lampAt`, lights.ts `addVehicle`).
import { LIT_WORDS, writeLitViewProj, type SourceDisplayInput } from './oracle-glb.ts'
import { VIS_NORMAL_FORMAT } from './march.ts'
import { createHuskGpu, type HuskLoaded, type HuskTextureSet, type HuskWorld } from './husk-view.ts'
import { HUSK_LEVEL_COUNT, huskLampAt, huskModelMatrix, planHuskLevels, type HuskCamera, type HuskCarPose, type HuskPlanned, type HuskStreetPass } from './husk-car.ts'
import type { VehicleLampAt } from './lights.ts'
import type { Piece } from './pieces.ts'
import { FAR, NEAR } from '../probe/gpu.ts'

type V3 = readonly [number, number, number]
export type HuskStreetInput = Pick<SourceDisplayInput, 'width' | 'height' | 'format' | 'view' | 'prevView' | 'prevAspect' | 'ndcJitter' | 'writeVelocity' | 'cameraCut' | 'sun' | 'sunColour' | 'ambient' | 'tubeLights' | 'knobs'> & { world: HuskWorld }

export interface HuskStreet extends HuskStreetPass {
  load(url: string): Promise<{ bytes: number; triangles: number; levelTriangles: number[]; uploadMs: number }>
  prepare(input: HuskStreetInput): boolean
  record(pass: GPURenderPassEncoder): void
  recordGlass(pass: GPURenderPassEncoder): void
  recordAux(pass: GPURenderPassEncoder): void
  /** Resolves once every level is on the GPU (a whole-pack load resolves at once). */
  whenReady?(): Promise<void>
  /** Shows the voxel looks again and lets go of the GPU side. */
  unload(): void
}

interface Slot { uniform: GPUBuffer; groups: Map<HuskTextureSet, GPUBindGroup>; tube: GPUBuffer | null; knobs: GPUBuffer | null }
interface Last { pos: [number, number, number]; rot: [number, number, number, number]; off: [number, number, number]; size: V3; seen: number }

export function createHuskStreet(device: GPUDevice, name: string): HuskStreet {
  const gpu = createHuskGpu(device)
  let loaded: HuskLoaded | null = null
  let lampAt: VehicleLampAt | null = null
  const slots: Slot[] = []
  const planned: HuskPlanned[] = []
  /** The cars in the frustum this frame, with their level; slot i is shown[i]'s uniform. */
  const shown: HuskPlanned[] = []
  const levelOf = new Map<number, number>()
  const byLevel = new Array<number>(HUSK_LEVEL_COUNT).fill(0)
  let carsSeen = 0, carsMeshed = 0
  const hidden = new Set<Piece>()
  const last = new Map<number, Last>()
  let frameNo = 0
  let velocity = false, auxFrames = 0
  let drawsNow = 0, trianglesNow = 0
  let active: { count: number; lit: GPURenderPipeline; glass: GPURenderPipeline; world: GPUBindGroup } | null = null
  const words = new Float32Array(LIT_WORDS)
  const vp = new Float32Array(16), prevVp = new Float32Array(16), world = new Float32Array(16), prevWorld = new Float32Array(16)
  const eye: [number, number, number] = [0, 0, 0], prevEye: [number, number, number] = [0, 0, 0], origin: [number, number, number] = [0, 0, 0]

  const slotAt = (i: number): Slot => {
    while (slots.length <= i) slots.push({ uniform: device.createBuffer({ label: `husk-street-u-${slots.length}`, size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), groups: new Map(), tube: null, knobs: null })
    return slots[i]
  }

  function collect(cars: readonly HuskCarPose[], cam: HuskCamera, width: number, height: number) {
    for (const p of hidden) p.meshDrawn = false
    hidden.clear()
    shown.length = 0
    carsSeen = cars.length
    carsMeshed = 0
    byLevel.fill(0)
    if (!loaded) return
    planHuskLevels(cars, cam, width, height, loaded.header.lengthMm / 100, levelOf, planned)
    // Every car of the model is the mesh (its voxel look hidden), so none flickers back to voxels as it crosses the frustum.
    for (const p of planned) {
      carsMeshed++
      for (const piece of p.car.hide) { piece.meshDrawn = true; hidden.add(piece) }
      if (!p.visible) continue
      shown.push(p)
      byLevel[p.level]++
    }
  }

  function prepare(input: HuskStreetInput): boolean {
    active = null
    if (!loaded || !shown.length) return false
    frameNo++
    const v = input.view
    // The march's anchor (march.ts): the world hooks (husk-view.ts) read `in.world` as the sun maps and lights do, from it.
    origin[0] = Math.floor(v.eye[0] / 64) * 64; origin[1] = Math.floor(v.eye[1] / 64) * 64; origin[2] = Math.floor(v.eye[2] / 64) * 64
    eye[0] = v.eye[0] - origin[0]; eye[1] = v.eye[1] - origin[1]; eye[2] = v.eye[2] - origin[2]
    const aspect = input.width / input.height
    writeLitViewProj(vp, eye, v, aspect, NEAR, FAR)
    const usePrev = !input.cameraCut && input.prevView !== undefined
    if (usePrev && input.prevView) {
      const pv = input.prevView
      // The previous view against this frame's origin, as the previous model matrix is: both absolute, one rebase.
      prevEye[0] = pv.eye[0] - origin[0]; prevEye[1] = pv.eye[1] - origin[1]; prevEye[2] = pv.eye[2] - origin[2]
      writeLitViewProj(prevVp, prevEye, pv, input.prevAspect ?? aspect, NEAR, FAR)
    } else prevVp.set(vp)
    for (let i = 0; i < shown.length; i++) {
      const car = shown[i].car
      const slot = slotAt(i)
      if (slot.tube !== input.tubeLights || slot.knobs !== input.knobs) { slot.groups.clear(); slot.tube = input.tubeLights; slot.knobs = input.knobs }
      // A bind group per texture set, made the first time this slot draws it: levels that draw a part alike share it.
      for (const d of loaded.levels[shown[i].level].draws) {
        if (slot.groups.has(d.set)) continue
        slot.groups.set(d.set, device.createBindGroup({ label: 'husk-street-bg', layout: gpu.bindLayout, entries: [
          { binding: 0, resource: { buffer: slot.uniform } }, { binding: 1, resource: d.colour }, { binding: 2, resource: gpu.sampler },
          { binding: 3, resource: { buffer: input.tubeLights } }, { binding: 4, resource: { buffer: input.knobs } }, { binding: 5, resource: d.normal },
          { binding: 6, resource: d.mask },
        ] }))
      }
      huskModelMatrix(world, car, origin)
      // Last frame's pose, absolute, rebased on this frame's origin; a car first seen (or after a cut) has no motion.
      const was = last.get(car.key)
      if (was && usePrev && was.seen === frameNo - 1) huskModelMatrix(prevWorld, was, origin)
      else prevWorld.set(world)
      if (was) {
        was.pos[0] = car.pos[0]; was.pos[1] = car.pos[1]; was.pos[2] = car.pos[2]
        was.rot[0] = car.rot[0]; was.rot[1] = car.rot[1]; was.rot[2] = car.rot[2]; was.rot[3] = car.rot[3]
        was.off[0] = car.off[0]; was.off[1] = car.off[1]; was.off[2] = car.off[2]; was.size = car.size; was.seen = frameNo
      } else last.set(car.key, { pos: [...car.pos], rot: [...car.rot], off: [...car.off], size: car.size, seen: frameNo })
      words.set(vp, 0); words.set(world, 16); words.set(prevVp, 32); words.set(prevWorld, 48)
      words[64] = input.ndcJitter[0]; words[65] = input.ndcJitter[1]; words[66] = input.width; words[67] = input.height
      words[68] = eye[0]; words[69] = eye[1]; words[70] = eye[2]; words[71] = usePrev ? 1 : 0
      words.set(input.sun, 72); words.set(input.sunColour, 76); words.set(input.ambient, 80)
      words[84] = -1e9; words[85] = 0.35; words[86] = 1.0; words[87] = 0.04
      // Its lamps as the street drives its voxel look's (#961): the mask map's head lamps and tail lamps glow with them.
      words[88] = 1; words[89] = 1; words[90] = car.lamps ? Math.max(0, car.lamps[2]) : 0; words[91] = car.lamps ? Math.max(0, car.lamps[0]) : 0
      device.queue.writeBuffer(slot.uniform, 0, words)
    }
    if (last.size > 2 * carsSeen + 8) for (const [k, l] of last) if (l.seen < frameNo - 2) last.delete(k)
    velocity = input.writeVelocity
    drawsNow = 0; trianglesNow = 0
    for (const p of shown) { const L = loaded.levels[p.level]; drawsNow += L.draws.length; trianglesNow += L.triangles }
    active = { count: shown.length, lit: gpu.pipelineFor('lit', input.format, input.writeVelocity), glass: gpu.pipelineFor('glass', input.format, input.writeVelocity), world: gpu.worldGroup(input.world) }
    return true
  }

  function draw(pass: GPURenderPassEncoder, glass: boolean, count: number) {
    if (!loaded || !active) return
    pass.setBindGroup(1, active.world)
    pass.setVertexBuffer(0, loaded.vertex)
    pass.setVertexBuffer(1, loaded.frame)
    pass.setIndexBuffer(loaded.index, 'uint32')
    for (let i = 0; i < count; i++) {
      const groups = slots[i].groups
      for (const d of loaded.levels[shown[i].level].draws) {
        if (d.glass !== glass) continue
        const group = groups.get(d.set)
        if (!group) continue
        pass.setBindGroup(0, group)
        pass.drawIndexed(d.indexCount, 1, d.firstIndex)
      }
    }
  }

  function unload() {
    for (const p of hidden) p.meshDrawn = false
    hidden.clear()
    shown.length = 0
    active = null
    if (loaded) gpu.destroy(loaded)
    loaded = null
    lampAt = null
    for (const s of slots) s.uniform.destroy()
    slots.length = 0
    levelOf.clear(); planned.length = 0
  }

  return {
    name,
    async load(url) {
      const { loaded: next, bytes, triangles: tris, levelTriangles, uploadMs } = await gpu.load(url)
      if (loaded) gpu.destroy(loaded)
      loaded = next
      lampAt = huskLampAt(next.header.lamps)
      return { bytes, triangles: tris, levelTriangles, uploadMs }
    },
    collect,
    prepare,
    record(pass) {
      if (!active) return
      pass.setPipeline(active.lit)
      draw(pass, false, active.count)
    },
    recordGlass(pass) {
      if (!active || !loaded?.levels.some((l) => l.draws.some((d) => d.glass))) return
      pass.setPipeline(active.glass)
      draw(pass, true, active.count)
    },
    recordAux(pass) {
      if (!active) return
      auxFrames++
      pass.setPipeline(gpu.pipelineFor('aux', VIS_NORMAL_FORMAT, false))
      draw(pass, false, active.count)
    },
    stats() {
      return { cars: carsSeen, drawn: carsMeshed, visible: shown.length, culled: carsMeshed - shown.length, byLevel: [...byLevel], levels: shown.map((p) => [p.car.key, p.level, Math.round(p.px)]), draws: drawsNow, pipelines: gpu.pipelines.size, triangles: trianglesNow, velocity, auxFrames }
    },
    get lampAt() { return lampAt },
    unload,
  }
}
