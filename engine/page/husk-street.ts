// Generated cars' HSK1 meshes drawn on the street in place of their voxel records (#961), imported by tier2.ts only
// when `?huskCar=<name>`, `?huskCars=a,b,c`, or `HUSK_STREET_MODELS` enables one or more models (husk-car.ts holds the
// switches, phone variant rules, pose maths, global LOD planner, damage handoff predicate, and the slot).
//
// Multi-model instancing & sliced upload budget:
// - All loaded models share one `createHuskGpu(device)`, one per-frame view/sun uniform, and one world bind group.
// - Each frame `collectAll` gathers each model's street cars, hands any damaged car (`huskCarDamaged`) back to its
//   deformable voxel body (`Piece.meshDrawn = false`), plans LODs across all intact cars with one global L0 limit
//   (2 on desktop, 0 on phone), and hides the intact cars' voxel looks (`Piece.meshDrawn = true`).
// - `prepare` advances AT MOST ONE GPU upload slice per frame across all loaded models (coarsest levels first, round-
//   robin across models needing that level), then packs one instance storage buffer per model in level order.
// - `record` / `recordGlass` / `recordAux` bind pipeline + world once and issue one `drawIndexed` per model, level, and
//   texture set with all cars of that model/level as its instances.
import { CAR_REC_WORDS, LIT_WORDS, writeLitViewProj, type SourceDisplayInput } from './oracle-glb.ts'
import { writeCarPaintRec, type HuskPaintOverride } from './husk-materials.ts'
import { VIS_NORMAL_FORMAT } from './march.ts'
import { createHuskGpu, type HuskLoaded, type HuskSlices, type HuskTextureSet, type HuskWorld } from './husk-view.ts'
import {
  HUSK_LEVEL_COUNT, HUSK_MAX_L0, HUSK_PHONE_MAX_BYTES, huskCarDamaged, huskLampAt, huskModelMatrix, planHuskLevelsMulti,
  type HuskCamera, type HuskCarPose, type HuskModelStats, type HuskPlanGroup, type HuskPlanned,
  type HuskStreetPass, type HuskStreetStats, type HuskVariant,
} from './husk-car.ts'
import type { VehicleLampAt } from './lights.ts'
import type { Piece } from './pieces.ts'
import { FAR, NEAR } from '../probe/gpu.ts'

type V3 = readonly [number, number, number]
export type HuskStreetInput = Pick<SourceDisplayInput, 'width' | 'height' | 'format' | 'view' | 'prevView' | 'prevAspect' | 'ndcJitter' | 'writeVelocity' | 'cameraCut' | 'sun' | 'sunColour' | 'ambient' | 'tubeLights' | 'knobs'> & { world: HuskWorld }

export interface HuskLoadResult {
  name: string
  url: string
  variant: HuskVariant
  bytes: number
  gpuBytes: number
  triangles: number
  levelTriangles: number[]
  uploadMs: number
}

export interface HuskStreet extends HuskStreetPass {
  /** Loads the first model from one URL (backwards-compatible single-model API). */
  load(url: string): Promise<HuskLoadResult>
  /** Loads a named model from the first succeeding candidate URL (e.g. `.phone.bin` then `.bin`). */
  loadModel(name: string, urls: string | readonly string[]): Promise<HuskLoadResult>
  /** Resolves once every level of every loaded model is on the GPU. */
  whenReady(): Promise<void>
  /** Resolves once every level of one named model is on the GPU. */
  whenModelReady(name: string): Promise<void>
  /** Pre-warms lit, glass, and aux pipelines one per turn at boot so neither boot nor first visible mesh draw stalls mid-frame. */
  warm(format: GPUTextureFormat): Promise<void>
  prepare(input: HuskStreetInput): boolean
  record(pass: GPURenderPassEncoder): void
  recordGlass(pass: GPURenderPassEncoder): void
  recordAux(pass: GPURenderPassEncoder): void
  /** Sets or clears a per-car paint colour & finish override by stable `HuskCarPose.key` (`null` restores pose/baked livery). */
  setCarPaint(key: number, paint: HuskPaintOverride | null): void
  /** True when at least one ready mesh car is visible in the frustum this frame (zero-allocation check for envProbe gating). */
  readonly hasVisible: boolean
  /** Shows the voxel looks again and lets go of every model's GPU resources. */
  unload(): void
}

interface Last { pos: [number, number, number]; rot: [number, number, number, number]; off: [number, number, number]; size: V3; seen: number }

interface ModelSlot {
  readonly name: string
  slice: HuskSlices | null
  loaded: HuskLoaded | null
  lampAt: VehicleLampAt | null
  url: string | null
  packVariant: HuskVariant
  gpuBytes: number
  readonly intact: HuskCarPose[]
  readonly planned: HuskPlanned[]
  readonly shown: HuskPlanned[]
  readonly levelOf: Map<number, number>
  readonly byLevel: number[]
  readonly firstOf: number[]
  readonly countOf: number[]
  readonly cursor: number[]
  carsSeen: number
  carsMeshed: number
  carsDamaged: number
  drawsNow: number
  trianglesNow: number
  queueBytes: number
  readonly last: Map<number, Last>
  cars: GPUBuffer | null
  carCap: number
  recs: Float32Array
  readonly groups: Map<HuskTextureSet, { group: GPUBindGroup; version: number }>
  readonly planGroup: HuskPlanGroup
}

/** Exact GPU allocation of a loaded pack's buffers, mipped RGBA8 textures, and 1x1 glass tint textures (bytes, matching sf/husk-pack.mjs `huskGpuBytes`). */
function loadedGpuBytes(loaded: HuskLoaded): number {
  let total = loaded.vertex.size + loaded.frame.size + loaded.index.size
  for (let i = 0; i < loaded.textures.length; i++) {
    const t = loaded.textures[i]
    total += t.width === 1 && t.height === 1 ? 4 : Math.round(t.width * t.height * 4 * 4 / 3)
  }
  // `husk-view.ts` `solid()` allocates a 1x1 (4 B) texture per unique glass tint outside `loaded.textures`.
  const tints = new Set<string>()
  const parts = loaded.header.parts
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (p.kind !== 'glass') continue
    if (loaded.levels.some((L) => L.triangles > 0 && loaded.header.levels?.find((hl) => hl.level === L.level)?.parts.some((lp) => lp.name === p.name))) {
      tints.add(JSON.stringify(p.tint ?? null))
    }
  }
  total += tints.size * 4
  return total
}

function hasLevelNo(levels: readonly { level: number }[], targetLevel: number): boolean {
  for (let i = 0; i < levels.length; i++) if (levels[i].level === targetLevel) return true
  return false
}

export function createHuskStreet(device: GPUDevice, nameOrNames: string | readonly string[], opts: { variant?: HuskVariant } = {}): HuskStreet {
  const gpu = createHuskGpu(device)
  const variant: HuskVariant = opts.variant ?? 'desktop'
  const maxL0 = variant === 'phone' ? 0 : HUSK_MAX_L0
  const initialNames = typeof nameOrNames === 'string' ? [nameOrNames] : [...nameOrNames]
  const models: ModelSlot[] = []
  const byName = new Map<string, ModelSlot>()

  const makeSlot = (modelName: string): ModelSlot => {
    const intact: HuskCarPose[] = []
    const planned: HuskPlanned[] = []
    const levelOf = new Map<number, number>()
    const slot: ModelSlot = {
      name: modelName,
      slice: null,
      loaded: null,
      lampAt: null,
      url: null,
      packVariant: variant,
      gpuBytes: 0,
      intact,
      planned,
      shown: [],
      levelOf,
      byLevel: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      firstOf: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      countOf: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      cursor: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      carsSeen: 0,
      carsMeshed: 0,
      carsDamaged: 0,
      drawsNow: 0,
      trianglesNow: 0,
      queueBytes: 0,
      last: new Map<number, Last>(),
      cars: null,
      carCap: 0,
      recs: new Float32Array(0),
      groups: new Map(),
      planGroup: { cars: intact, lengthCells: 44, last: levelOf, out: planned },
    }
    models.push(slot)
    byName.set(modelName, slot)
    return slot
  }
  for (const n of initialNames) if (!byName.has(n)) makeSlot(n)

  const hidden = new Set<Piece>()
  const byLevel = new Array<number>(HUSK_LEVEL_COUNT).fill(0)
  const poseScratch: HuskCarPose[] = []
  const activePlanGroups: HuskPlanGroup[] = []
  const paintOverrides = new Map<number, HuskPaintOverride>()
  let carsSeen = 0, carsMeshed = 0, carsDamaged = 0, totalVisible = 0
  let frameNo = 0
  let velocity = false, auxFrames = 0
  let drawsNow = 0, trianglesNow = 0, queueBytes = 0
  let uploadCursor = 0
  let unloaded = false
  let active: { lit: GPURenderPipeline; glass: GPURenderPipeline; world: GPUBindGroup } | null = null
  let drawInput: HuskStreetInput | null = null

  const words = new Float32Array(LIT_WORDS)
  const vp = new Float32Array(16), prevVp = new Float32Array(16), world = new Float32Array(16), prevWorld = new Float32Array(16)
  const eye: [number, number, number] = [0, 0, 0], prevEye: [number, number, number] = [0, 0, 0], origin: [number, number, number] = [0, 0, 0]
  // One shared uniform for the view and the sun; each model owns its own storage buffer of per-car records read by `instance_index`.
  const uniform = device.createBuffer({ label: 'husk-street-u', size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  let tube: GPUBuffer | null = null, knobs: GPUBuffer | null = null

  const groupFor = (m: ModelSlot, set: HuskTextureSet, input: HuskStreetInput) => {
    const g = m.groups.get(set)
    if (g && g.version === set.version) return g.group
    const group = device.createBindGroup({ label: `husk-street-bg-${m.name}`, layout: gpu.bindLayout, entries: [
      { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: set.colour }, { binding: 2, resource: gpu.sampler },
      { binding: 3, resource: { buffer: input.tubeLights } }, { binding: 4, resource: { buffer: input.knobs } }, { binding: 5, resource: set.normal },
      { binding: 6, resource: set.mask }, { binding: 7, resource: { buffer: m.cars! } }, { binding: 8, resource: set.material },
    ] })
    m.groups.set(set, { group, version: set.version })
    return group
  }

  /** The best level on the GPU at or below (coarser than) the one asked for; -1 while none is. */
  const readyFrom = (m: ModelSlot, level: number) => {
    for (let l = level; l < HUSK_LEVEL_COUNT; l++) if (m.slice?.ready(l)) return l
    return -1
  }

  /** Advances strictly at most ONE model's upload slice per frame (coarsest unready level first, round-robin; zero allocations). */
  function stepUploads() {
    let stepped = false
    // Prioritise coarsest unready levels across all models so every model switches to a mesh within a few frames.
    // Always break after stepping one model so multi-model loads never execute >1 GPU upload slice in a single frame.
    for (let targetLevel = HUSK_LEVEL_COUNT - 1; targetLevel >= 0 && !stepped; targetLevel--) {
      for (let i = 0; i < models.length; i++) {
        const idx = (uploadCursor + i) % models.length
        const m = models[idx]
        if (!m.slice || !m.loaded) continue
        if (!hasLevelNo(m.loaded.levels, targetLevel) || m.slice.ready(targetLevel) || m.slice.failed()) continue
        m.slice.step()
        uploadCursor = (idx + 1) % models.length
        stepped = true
        break
      }
    }
    // Refresh queue byte counts for all models (cheap arithmetic).
    let totalQueue = 0
    for (let i = 0; i < models.length; i++) {
      const m = models[i]
      if (m.slice) m.queueBytes = m.slice.queueBytes()
      totalQueue += m.queueBytes
    }
    queueBytes = totalQueue
  }

  function collectAll(carsOf: (id: string, out: HuskCarPose[]) => readonly HuskCarPose[], cam: HuskCamera, width: number, height: number) {
    for (const p of hidden) p.meshDrawn = false
    hidden.clear()
    carsSeen = 0; carsMeshed = 0; carsDamaged = 0; totalVisible = 0
    byLevel.fill(0)
    activePlanGroups.length = 0

    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      m.shown.length = 0
      m.intact.length = 0
      m.byLevel.fill(0)
      m.carsSeen = 0; m.carsMeshed = 0; m.carsDamaged = 0
      if (!m.loaded) continue
      const list = carsOf(m.name, poseScratch)
      m.carsSeen = list.length
      carsSeen += list.length
      // Crash-damage handoff (#961): damaged cars stay on their deformable voxel body; intact cars take the mesh.
      for (let i = 0; i < list.length; i++) {
        const car = list[i]
        if (huskCarDamaged(car)) { m.carsDamaged++; carsDamaged++; continue }
        m.intact.push(car)
      }
      if (!m.intact.length) continue
      ;(m.planGroup as { lengthCells: number }).lengthCells = m.loaded.header.lengthMm / 100
      activePlanGroups.push(m.planGroup)
    }

    if (!activePlanGroups.length) return
    planHuskLevelsMulti(activePlanGroups, cam, width, height, maxL0)

    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      if (!m.loaded || !m.intact.length) continue
      // Every intact car of the model is the mesh (its voxel look hidden) as soon as any level is on the GPU, at the
      // best level that is, so none flickers back to voxels as it crosses the frustum, and a loading level is never a hole.
      for (let i = 0; i < m.planned.length; i++) {
        const p = m.planned[i]
        const level = readyFrom(m, p.level)
        if (level < 0) continue
        p.level = level
        m.carsMeshed++
        carsMeshed++
        for (let h = 0; h < p.car.hide.length; h++) { const piece = p.car.hide[h]; piece.meshDrawn = true; hidden.add(piece) }
        if (!p.visible) continue
        m.shown.push(p)
        m.byLevel[level]++
        byLevel[level]++
        totalVisible++
      }
    }
  }

  let singleCarsRef: readonly HuskCarPose[] = []
  const singleCarsLookup = (id: string, out: HuskCarPose[]) => {
    if (models.length && id === models[0].name) return singleCarsRef
    out.length = 0
    return out
  }
  function collect(carList: readonly HuskCarPose[], cam: HuskCamera, width: number, height: number) {
    singleCarsRef = carList
    collectAll(singleCarsLookup, cam, width, height)
  }

  function prepare(input: HuskStreetInput): boolean {
    active = null
    // Upload at most one slice per frame across all models (before early return so loads with no cars in view finish).
    stepUploads()
    if (!totalVisible) return false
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

    const globalsChanged = tube !== input.tubeLights || knobs !== input.knobs
    if (globalsChanged) { tube = input.tubeLights; knobs = input.knobs }

    drawsNow = 0; trianglesNow = 0
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      m.drawsNow = 0; m.trianglesNow = 0
      if (globalsChanged) m.groups.clear()
      if (!m.loaded || !m.shown.length) continue
      if (m.shown.length > m.carCap || !m.cars) {
        m.cars?.destroy()
        m.carCap = Math.max(64, 1 << Math.ceil(Math.log2(m.shown.length)))
        m.cars = device.createBuffer({ label: `husk-street-cars-${m.name}`, size: m.carCap * CAR_REC_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        m.recs = new Float32Array(m.carCap * CAR_REC_WORDS)
        m.groups.clear()
      }
      // Cars in level order so each level's cars are the instances of one draw: firstInstance = where its run starts.
      let at = 0
      for (let l = 0; l < HUSK_LEVEL_COUNT; l++) { m.firstOf[l] = at; m.cursor[l] = at; m.countOf[l] = m.byLevel[l]; at += m.byLevel[l] }
      for (let i = 0; i < m.shown.length; i++) {
        const p = m.shown[i], car = p.car
        const o = m.cursor[p.level]++ * CAR_REC_WORDS
        huskModelMatrix(world, car, origin)
        // Last frame's pose, absolute, rebased on this frame's origin; a car first seen (or after a cut) has no motion.
        const was = m.last.get(car.key)
        if (was && usePrev && was.seen === frameNo - 1) huskModelMatrix(prevWorld, was, origin)
        else prevWorld.set(world)
        if (was) {
          was.pos[0] = car.pos[0]; was.pos[1] = car.pos[1]; was.pos[2] = car.pos[2]
          was.rot[0] = car.rot[0]; was.rot[1] = car.rot[1]; was.rot[2] = car.rot[2]; was.rot[3] = car.rot[3]
          was.off[0] = car.off[0]; was.off[1] = car.off[1]; was.off[2] = car.off[2]; was.size = car.size; was.seen = frameNo
        } else m.last.set(car.key, { pos: [...car.pos], rot: [...car.rot], off: [...car.off], size: car.size, seen: frameNo })
        m.recs.set(world, o); m.recs.set(prevWorld, o + 16)
        // Its lamps as the street drives its voxel look's (#961): the mask map's head lamps and tail lamps glow with them.
        m.recs[o + 32] = car.lamps ? Math.max(0, car.lamps[2]) : 0
        m.recs[o + 33] = car.lamps ? Math.max(0, car.lamps[0]) : 0
        m.recs[o + 34] = 0; m.recs[o + 35] = 0
        writeCarPaintRec(m.recs, o, paintOverrides.get(car.key) ?? car.paint ?? null, m.loaded.paintRefLum)
      }
      device.queue.writeBuffer(m.cars, 0, m.recs.buffer, 0, m.shown.length * CAR_REC_WORDS * 4)
      if (m.last.size > 2 * m.carsSeen + 8) for (const [k, l] of m.last) if (l.seen < frameNo - 2) m.last.delete(k)
      for (let li = 0; li < m.loaded.levels.length; li++) {
        const L = m.loaded.levels[li]
        const n = m.countOf[L.level]
        if (!n) continue
        m.drawsNow += L.draws.length
        m.trianglesNow += L.triangles * n
      }
      drawsNow += m.drawsNow
      trianglesNow += m.trianglesNow
    }
    words.set(vp, 0); words.set(prevVp, 32)
    words[64] = input.ndcJitter[0]; words[65] = input.ndcJitter[1]; words[66] = input.width; words[67] = input.height
    words[68] = eye[0]; words[69] = eye[1]; words[70] = eye[2]; words[71] = usePrev ? 1 : 0
    words.set(input.sun, 72); words.set(input.sunColour, 76); words.set(input.ambient, 80)
    words[84] = -1e9; words[85] = 0.35; words[86] = 1.0; words[87] = 0.04
    words[88] = 1; words[89] = 1
    device.queue.writeBuffer(uniform, 0, words)
    velocity = input.writeVelocity
    active = { lit: gpu.pipelineFor('lit', input.format, input.writeVelocity), glass: gpu.pipelineFor('glass', input.format, input.writeVelocity), world: gpu.worldGroup(input.world) }
    drawInput = input
    return true
  }

  /** One drawIndexed per model, level, and texture set, with all that model/level's cars as its instances. */
  function draw(pass: GPURenderPassEncoder, glass: boolean) {
    if (!active || !drawInput) return
    pass.setBindGroup(1, active.world)
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      if (!m.loaded || !m.shown.length) continue
      pass.setVertexBuffer(0, m.loaded.vertex)
      pass.setVertexBuffer(1, m.loaded.frame)
      pass.setIndexBuffer(m.loaded.index, 'uint32')
      for (let li = 0; li < m.loaded.levels.length; li++) {
        const L = m.loaded.levels[li]
        const n = m.countOf[L.level]
        if (!n) continue
        for (let di = 0; di < L.draws.length; di++) {
          const d = L.draws[di]
          if (d.glass !== glass) continue
          pass.setBindGroup(0, groupFor(m, d.set, drawInput))
          pass.drawIndexed(d.indexCount, n, d.firstIndex, 0, m.firstOf[L.level])
        }
      }
    }
  }

  async function loadModel(modelName: string, urls: string | readonly string[]): Promise<HuskLoadResult> {
    const candidates = typeof urls === 'string' ? [urls] : urls
    let next: HuskSlices | null = null
    let chosenUrl = ''
    let lastErr: unknown = null
    for (const url of candidates) {
      try { next = await gpu.loadSliced(url); chosenUrl = url; break } catch (e) { lastErr = e }
    }
    if (!next) throw lastErr instanceof Error ? lastErr : new Error(`husk pack load failed for ${modelName}`)
    const gpuBytes = loadedGpuBytes(next.loaded)
    // Defensive runtime safety net (packHusk enforces <= 30 MB at build time and huskPackUrls requests `.phone.bin`
    // only on phone; because `husk-view.ts` `loadSliced` allocates before returning, reject and immediately destroy
    // buffers/textures if an over-budget pack somehow arrives on phone).
    if (variant === 'phone' && gpuBytes > HUSK_PHONE_MAX_BYTES) {
      gpu.destroy(next.loaded)
      throw new Error(`husk pack ${modelName} (${chosenUrl}) allocates ${(gpuBytes / 1e6).toFixed(2)} MB GPU, over ${(HUSK_PHONE_MAX_BYTES / 1e6).toFixed(0)} MB phone budget`)
    }
    const slot = byName.get(modelName) ?? makeSlot(modelName)
    if (slot.loaded) gpu.destroy(slot.loaded)
    slot.shown.length = 0
    slot.intact.length = 0
    slot.planned.length = 0
    slot.levelOf.clear()
    slot.last.clear()
    slot.slice = next
    slot.loaded = next.loaded
    slot.lampAt = huskLampAt(next.loaded.header.lamps)
    slot.url = chosenUrl
    slot.packVariant = (next.loaded.header as { variant?: HuskVariant }).variant ?? (next.loaded.levels.some((l) => l.level === 0) ? 'desktop' : 'phone')
    slot.gpuBytes = gpuBytes
    slot.queueBytes = next.queueBytes()
    slot.groups.clear()
    queueBytes = models.reduce((a, m) => a + m.queueBytes, 0)
    const top = next.loaded.levels.find((l) => l.level === 0) ?? next.loaded.levels[0]
    return {
      name: modelName,
      url: chosenUrl,
      variant: slot.packVariant,
      bytes: next.bytes,
      gpuBytes: slot.gpuBytes,
      triangles: top.triangles,
      levelTriangles: next.loaded.levels.map((l) => l.triangles),
      uploadMs: 0,
    }
  }

  function unload() {
    unloaded = true
    for (const p of hidden) p.meshDrawn = false
    hidden.clear()
    active = null
    for (const m of models) {
      m.shown.length = 0
      m.intact.length = 0
      m.planned.length = 0
      m.levelOf.clear()
      m.last.clear()
      if (m.loaded) gpu.destroy(m.loaded)
      m.loaded = null
      m.slice = null
      m.lampAt = null
      m.cars?.destroy(); m.cars = null; m.carCap = 0
      m.groups.clear()
      m.queueBytes = 0
      m.gpuBytes = 0
    }
    uniform.destroy()
    queueBytes = 0
    totalVisible = 0
    paintOverrides.clear()
  }

  return {
    get name() { return (models.find((m) => m.loaded !== null) ?? models[0])?.name ?? '' },
    get names() { return models.filter((m) => m.loaded !== null).map((m) => m.name) },
    get hasVisible() { return totalVisible > 0 },
    setCarPaint(key, paint) {
      if (paint) paintOverrides.set(key, paint)
      else paintOverrides.delete(key)
    },
    load(url) {
      const target = models[0]?.name ?? ''
      if (!target) return Promise.reject(new Error('husk street has no model name'))
      return loadModel(target, url)
    },
    loadModel,
    whenReady: () => Promise.all(models.map((m) => m.slice?.whenReady() ?? Promise.resolve())).then(() => undefined),
    whenModelReady: (modelName) => byName.get(modelName)?.slice?.whenReady() ?? Promise.resolve(),
    async warm(format) {
      const steps: readonly [kind: 'lit' | 'glass' | 'aux', fmt: GPUTextureFormat, vel: boolean][] = [
        ['lit', format, true],
        ['aux', VIS_NORMAL_FORMAT, false],
        ['lit', format, false],
        ['glass', format, true],
        ['glass', format, false],
      ]
      for (let i = 0; i < steps.length; i++) {
        if (unloaded) return
        const [kind, fmt, vel] = steps[i]
        gpu.pipelineFor(kind, fmt, vel)
        if (i + 1 < steps.length) await new Promise<void>((r) => setTimeout(r, 0))
      }
    },
    collect,
    collectAll,
    prepare,
    record(pass) {
      if (!active) return
      pass.setPipeline(active.lit)
      draw(pass, false)
    },
    recordGlass(pass) {
      if (!active || !models.some((m) => m.shown.length > 0 && m.loaded?.levels.some((l) => l.draws.some((d) => d.glass)))) return
      pass.setPipeline(active.glass)
      draw(pass, true)
    },
    recordAux(pass) {
      if (!active) return
      auxFrames++
      pass.setPipeline(gpu.pipelineFor('aux', VIS_NORMAL_FORMAT, false))
      draw(pass, false)
    },
    stats(): HuskStreetStats {
      const loadedModels = models.filter((m) => m.loaded !== null)
      const levels: number[][] = []
      const modelStats: Record<string, HuskModelStats> = {}
      let uploadError: string | null = null
      let totalGpuBytes = 0
      for (const m of models) {
        totalGpuBytes += m.gpuBytes
        const err = m.slice?.failed() ?? null
        if (err && !uploadError) uploadError = `${m.name}: ${err}`
        for (const p of m.shown) levels.push([p.car.key, p.level, Math.round(p.px), ...p.car.pos, ...p.car.rot])
        modelStats[m.name] = {
          cars: m.carsSeen,
          drawn: m.carsMeshed,
          damaged: m.carsDamaged,
          visible: m.shown.length,
          culled: m.carsMeshed - m.shown.length,
          byLevel: [...m.byLevel],
          draws: m.drawsNow,
          triangles: m.trianglesNow,
          uploadQueueBytes: m.queueBytes,
          levelsReady: Array.from({ length: HUSK_LEVEL_COUNT }, (_, l) => m.slice?.ready(l) ?? false),
          uploadError: err,
          gpuBytes: m.gpuBytes,
          variant: m.packVariant,
          url: m.url,
        }
      }
      const levelsReady = Array.from({ length: HUSK_LEVEL_COUNT }, (_, l) => {
        const withLevel = loadedModels.filter((m) => m.loaded!.levels.some((L) => L.level === l))
        return withLevel.length > 0 && withLevel.every((m) => m.slice?.ready(l) ?? false)
      })
      return {
        cars: carsSeen,
        drawn: carsMeshed,
        damaged: carsDamaged,
        visible: totalVisible,
        culled: carsMeshed - totalVisible,
        byLevel: [...byLevel],
        levels,
        draws: drawsNow,
        pipelines: gpu.pipelines.size,
        triangles: trianglesNow,
        velocity,
        auxFrames,
        uploadQueueBytes: queueBytes,
        levelsReady,
        uploadError,
        gpuBytes: totalGpuBytes,
        variant,
        models: modelStats,
      }
    },
    get lampAt() { return (models.find((m) => m.loaded !== null) ?? models[0])?.lampAt ?? null },
    lampAtFor: (modelName) => byName.get(modelName)?.lampAt ?? null,
    unload,
  }
}
