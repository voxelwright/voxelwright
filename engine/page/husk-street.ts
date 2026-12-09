// A generated car's HSK1 mesh drawn on the street in place of its voxel record (#961), development only, imported by
// stage-boot.ts only when `?huskCar=<name>` asks (husk-car.ts holds the switch, the pose maths and the slot). Each
// frame `collect` takes the street's cars of the model (street.ts `huskCars`), keeps the nearest HUSK_MAX, and hides
// their voxel looks from the colour passes (`Piece.meshDrawn`: they still cast the sun's shadow and keep their
// wheels, physics, seats and picks). `prepare` writes one small uniform per car (its model matrix this frame and
// last, for motion vectors under TAA) and `record`/`recordGlass`/`recordAux` draw the pack with husk-view.ts's lit
// shader in the overlay pass. The world's light reaches it as it reaches the voxel pieces (#948, husk-view.ts
// `HUSK_WORLD_WGSL`): the sun's maps shade each pixel, so a building's shadow edge crosses the body as it crosses the
// road, and the local lights (street lamps, shop fronts, other cars' lamps) light its paint and glass. What it lacks:
// reflections, dents and levels of detail. Its lamps (#961): the pack's mask map makes its head and tail lamps glow as the
// street's lamp state for the car says (`HuskCarPose.lamps`, words 90 and 91) and its glass dark and glossy, and the
// beams the street casts for the car's model start at the mask's lamp centres (`lampAt`, lights.ts `addVehicle`).
import { LIT_WORDS, writeLitViewProj, type SourceDisplayInput } from './oracle-glb.ts'
import { VIS_NORMAL_FORMAT } from './march.ts'
import { createHuskGpu, type HuskLoaded, type HuskWorld } from './husk-view.ts'
import { huskLampAt, huskModelMatrix, type HuskCarPose, type HuskStreetPass } from './husk-car.ts'
import type { VehicleLampAt } from './lights.ts'
import type { Piece } from './pieces.ts'
import { FAR, NEAR } from '../probe/gpu.ts'

/** The nearest cars of the model drawn as the mesh; the rest stay their voxel look. */
export const HUSK_MAX = 4
/** `?huskMax=<n>` (development, #961 levels): how many cars of the model draw as the mesh; default HUSK_MAX. */
const huskMaxParam = () => {
  const raw = new URLSearchParams(globalThis.location?.search ?? '').get('huskMax')
  const n = raw === null || raw === '' ? NaN : Number(raw)
  return Number.isInteger(n) && n >= 0 && n <= 1024 ? n : HUSK_MAX
}

type V3 = readonly [number, number, number]
export type HuskStreetInput = Pick<SourceDisplayInput, 'width' | 'height' | 'format' | 'view' | 'prevView' | 'prevAspect' | 'ndcJitter' | 'writeVelocity' | 'cameraCut' | 'sun' | 'sunColour' | 'ambient' | 'tubeLights' | 'knobs'> & { world: HuskWorld }

export interface HuskStreet extends HuskStreetPass {
  load(url: string): Promise<{ bytes: number; triangles: number; uploadMs: number }>
  prepare(input: HuskStreetInput): boolean
  record(pass: GPURenderPassEncoder): void
  recordGlass(pass: GPURenderPassEncoder): void
  recordAux(pass: GPURenderPassEncoder): void
  /** Shows the voxel looks again and lets go of the GPU side. */
  unload(): void
}

interface Slot { uniform: GPUBuffer; groups: GPUBindGroup[]; tube: GPUBuffer | null; knobs: GPUBuffer | null }
interface Last { pos: [number, number, number]; rot: [number, number, number, number]; off: [number, number, number]; size: V3; seen: number }

export function createHuskStreet(device: GPUDevice, name: string): HuskStreet {
  const cap = huskMaxParam()
  const gpu = createHuskGpu(device)
  let loaded: HuskLoaded | null = null
  let triangles = 0
  let lampAt: VehicleLampAt | null = null
  const slots: Slot[] = []
  const shown: HuskCarPose[] = []
  let carsSeen = 0
  const hidden = new Set<Piece>()
  const last = new Map<number, Last>()
  let frameNo = 0
  let velocity = false, auxFrames = 0
  let active: { count: number; lit: GPURenderPipeline; glass: GPURenderPipeline; world: GPUBindGroup } | null = null
  const words = new Float32Array(LIT_WORDS)
  const vp = new Float32Array(16), prevVp = new Float32Array(16), world = new Float32Array(16), prevWorld = new Float32Array(16)
  const eye: [number, number, number] = [0, 0, 0], prevEye: [number, number, number] = [0, 0, 0], origin: [number, number, number] = [0, 0, 0]
  const byDist: { car: HuskCarPose; d: number }[] = []

  const slotAt = (i: number): Slot => {
    while (slots.length <= i) slots.push({ uniform: device.createBuffer({ label: `husk-street-u-${slots.length}`, size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), groups: [], tube: null, knobs: null })
    return slots[i]
  }

  function collect(cars: readonly HuskCarPose[], at: V3) {
    for (const p of hidden) p.meshDrawn = false
    hidden.clear()
    shown.length = 0
    carsSeen = cars.length
    if (!loaded) return
    byDist.length = 0
    for (const car of cars) byDist.push({ car, d: (car.pos[0] - at[0]) ** 2 + (car.pos[1] - at[1]) ** 2 + (car.pos[2] - at[2]) ** 2 })
    byDist.sort((a, b) => a.d - b.d)
    for (let i = 0; i < byDist.length && shown.length < cap; i++) {
      const car = byDist[i].car
      shown.push(car)
      for (const p of car.hide) { p.meshDrawn = true; hidden.add(p) }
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
      const car = shown[i]
      const slot = slotAt(i)
      if (slot.tube !== input.tubeLights || slot.knobs !== input.knobs || slot.groups.length !== loaded.draws.length) {
        slot.groups = loaded.draws.map((d) => device.createBindGroup({ label: 'husk-street-bg', layout: gpu.bindLayout, entries: [
          { binding: 0, resource: { buffer: slot.uniform } }, { binding: 1, resource: d.colour }, { binding: 2, resource: gpu.sampler },
          { binding: 3, resource: { buffer: input.tubeLights } }, { binding: 4, resource: { buffer: input.knobs } }, { binding: 5, resource: d.normal },
          { binding: 6, resource: d.mask },
        ] }))
        slot.tube = input.tubeLights; slot.knobs = input.knobs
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
    if (last.size > 4 * Math.max(cap, 1)) for (const [k, l] of last) if (l.seen < frameNo - 2) last.delete(k)
    velocity = input.writeVelocity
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
      for (let j = 0; j < loaded.draws.length; j++) {
        const d = loaded.draws[j]
        if (d.glass !== glass) continue
        pass.setBindGroup(0, groups[j])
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
  }

  return {
    name,
    async load(url) {
      const { loaded: next, bytes, triangles: tris, uploadMs } = await gpu.load(url)
      if (loaded) gpu.destroy(loaded)
      loaded = next; triangles = tris
      lampAt = huskLampAt(next.header.lamps)
      return { bytes, triangles: tris, uploadMs }
    },
    collect,
    prepare,
    record(pass) {
      if (!active) return
      pass.setPipeline(active.lit)
      draw(pass, false, active.count)
    },
    recordGlass(pass) {
      if (!active || !loaded?.draws.some((d) => d.glass)) return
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
      const per = loaded?.draws.length ?? 0
      return { cars: carsSeen, drawn: shown.length, draws: per * shown.length, pipelines: gpu.pipelines.size, triangles: triangles * shown.length, velocity, auxFrames }
    },
    get lampAt() { return lampAt },
    unload,
  }
}
