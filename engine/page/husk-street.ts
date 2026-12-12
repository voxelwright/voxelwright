// Generated cars' HSK1 meshes drawn on the street in place of their voxel records (#961, #1141), imported by tier2.ts only
// when `?huskCar=<name>`, `?huskCars=a,b,c`, or `HUSK_STREET_MODELS` enables one or more models (husk-car.ts holds the
// switches, phone variant rules, pose maths, global LOD planner, damage classification, range visibility, and the slot).
//
// Multi-model instancing, unified mesh damage, Early-Z split & sliced upload budget (#1141):
// - All loaded models share one `createHuskGpu(device)`, one per-frame view/sun uniform, and one world bind group.
// - Each frame `collectAll` gathers EVERY street car of each loaded model (intact AND damaged — zero `huskCarDamaged`
//   voxel pop-back), plans LODs across all cars with one global L0 limit (2 desktop, 0 phone), and hides their voxel
//   looks (`Piece.meshDrawn = true`).
// - Intact and crumpled-only cars render through Early-Z-preserving solid pipelines (`fs_lit_solid`, `fs_lit_vel_solid`,
//   `fs_glass_solid`, `fs_aux` — zero `discard`, zero 3D occupancy fetches). Detached breakaway panels and shattered
//   window panes skip their HSK1 v3 `(part, pane)` ranges cleanly without leaving the Early-Z solid pipeline.
// - Only actively cleaved or non-planar carved cars bind the separate carved pipeline (`fs_lit`, `fs_lit_vel`,
//   `fs_glass`, `fs_aux_carved`) with analytic Cleave planes and optional coarse 10 cm `r8uint` occupancy.
import {
  CAR_REC_BOX_OFFSET, CAR_REC_CRASH_OFFSET, CAR_REC_DAMAGE_OFFSET, CAR_REC_OCC_OFFSET, CAR_REC_PLANES_OFFSET,
  CAR_REC_WORDS, LIT_WORDS, writeLitViewProj, type SourceDisplayInput,
} from './oracle-glb.ts'
import {
  buildCrashField, crashSettings, crashSettingsRevision, hideCrashGrid, showCrashGrid,
  type CrashGridShown, type DeformState,
} from './crash-field.ts'
import { upholsteryFor, writeCarPaintRec, type HuskPaintOverride } from './husk-materials.ts'
import { VIS_NORMAL_FORMAT } from './march.ts'
import { createHuskGpu, type HuskDraw, type HuskLoaded, type HuskSlices, type HuskTextureSet, type HuskWorld } from './husk-view.ts'
import { mipChainBytes } from './normal-oct.ts'
import {
  HUSK_ANIM_BODY, HUSK_ANIM_DOOR_FL, HUSK_LEVEL_COUNT, HUSK_MAX_L0, HUSK_PHONE_MAX_BYTES, huskCarHasDamage,
  huskCarHasHiddenRanges, huskCarHasOpenDoor, huskCarNeedsCarved, huskDoorModelMatrix, huskLampAt, huskModelMatrix,
  huskVisibleRanges, planHuskLevelsMulti,
  type HuskCamera, type HuskCarCoarseLive, type HuskCarPose, type HuskModelStats, type HuskPlanGroup, type HuskPlanned,
  type HuskStreetPass, type HuskStreetStats, type HuskVariant,
} from './husk-car.ts'
import type { VehicleLampAt } from './lights.ts'
import type { Piece } from './pieces.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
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
  /** Queues LOD2 (Cascade 0) and LOD3 (Cascade 1) instanced directional shadow casters for all meshed cars (#1141). */
  castShadows(shadows: DynamicShadows): boolean
  /** Records depth-only mesh shadow draws into the active cascade pass (#1141). */
  recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1): void
  /** Sets or clears a per-car paint colour & finish override by stable `HuskCarPose.key` (`null` restores pose/baked livery). */
  setCarPaint(key: number, paint: HuskPaintOverride | null): void
  /** True when at least one ready mesh car is visible in the frustum this frame (zero-allocation check for envProbe gating). */
  readonly hasVisible: boolean
  /** Reusable wheel asset ID recorded in a loaded HSK1 pack's header, if any (#1094). */
  wheelIdOf?(name: string): string | undefined
  /** Shows the voxel looks again and lets go of every model's GPU resources. */
  unload(): void
}

interface Last { pos: [number, number, number]; rot: [number, number, number, number]; off: [number, number, number]; size: V3; doorFL: number; seen: number }

interface SpecialDraw {
  readonly level: number
  readonly instance: number
  /** Extra instance slot carrying the rotated driver-door matrix when open at a door-enabled level, or -1 (#1409). */
  readonly doorInstance: number
  readonly partMask: number
  readonly shatteredGlass: number
  readonly occEntry: OccEntry | null
  readonly crashEntry: HuskCrashEntry | null
}

interface HuskCrashEntry {
  texture: GPUTexture | null
  view: GPUTextureView | null
  dims: readonly [number, number, number] | null
  revision: number
  repairEpoch: number
  settings: number
  texel: number
  seen: number
  built: number
  cpu: CrashGridShown | null
}

interface OccEntry {
  readonly texture: GPUTexture
  readonly view: GPUTextureView
  readonly size: readonly [number, number, number]
  revision: number
  planesKey: string
  seen: number
}

interface ShadowCascadePlan {
  level: number
  batchFirst: number
  batchCount: number
  readonly solidRanges: SpecialDraw[]
  readonly carvedDraws: SpecialDraw[]
}

interface ModelSlot {
  readonly name: string
  slice: HuskSlices | null
  loaded: HuskLoaded | null
  lampAt: VehicleLampAt | null
  url: string | null
  packVariant: HuskVariant
  gpuBytes: number
  readonly activeCars: HuskCarPose[]
  readonly planned: HuskPlanned[]
  readonly shown: HuskPlanned[]
  readonly levelOf: Map<number, number>
  readonly byLevel: number[]
  readonly batchedByLevel: number[]
  readonly firstOf: number[]
  readonly countOf: number[]
  readonly cursor: number[]
  readonly solidRangeDraws: SpecialDraw[]
  readonly carvedDrawsList: SpecialDraw[]
  carsSeen: number
  carsMeshed: number
  carsDamaged: number
  drawsNow: number
  solidDrawsNow: number
  carvedDrawsNow: number
  trianglesNow: number
  queueBytes: number
  readonly last: Map<number, Last>
  readonly occ: Map<number, OccEntry>
  readonly crash: Map<DeformState, HuskCrashEntry>
  cars: GPUBuffer | null
  carCap: number
  recs: Float32Array
  readonly groups: Map<HuskTextureSet, { group: GPUBindGroup; version: number }>
  specialGroups: WeakMap<GPUTextureView, WeakMap<GPUTextureView, Map<HuskTextureSet, { group: GPUBindGroup; version: number }>>>
  shadowCars: GPUBuffer | null
  shadowCarCap: number
  shadowRecs: Float32Array
  shadowSolidGroup: GPUBindGroup | null
  shadowSpecialGroups: WeakMap<GPUTextureView, WeakMap<GPUTextureView, GPUBindGroup>>
  readonly shadowCascades: readonly [ShadowCascadePlan, ShadowCascadePlan]
  readonly planGroup: HuskPlanGroup
}

/** Exact GPU allocation of a loaded pack's buffers, mipped RGBA8 textures, and 1x1 glass tint textures (bytes, matching sf/husk-pack.mjs `huskGpuBytes`). */
function loadedGpuBytes(loaded: HuskLoaded): number {
  let total = loaded.vertex.size + loaded.frame.size + loaded.index.size
  for (let i = 0; i < loaded.textures.length; i++) {
    const t = loaded.textures[i]
    total += mipChainBytes(t.width, t.height, 4)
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
    const activeCars: HuskCarPose[] = []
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
      activeCars,
      planned,
      shown: [],
      levelOf,
      byLevel: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      batchedByLevel: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      firstOf: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      countOf: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      cursor: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      solidRangeDraws: [],
      carvedDrawsList: [],
      carsSeen: 0,
      carsMeshed: 0,
      carsDamaged: 0,
      drawsNow: 0,
      solidDrawsNow: 0,
      carvedDrawsNow: 0,
      trianglesNow: 0,
      queueBytes: 0,
      last: new Map<number, Last>(),
      occ: new Map<number, OccEntry>(),
      crash: new Map<DeformState, HuskCrashEntry>(),
      cars: null,
      carCap: 0,
      recs: new Float32Array(0),
      groups: new Map(),
      specialGroups: new WeakMap(),
      shadowCars: null,
      shadowCarCap: 0,
      shadowRecs: new Float32Array(0),
      shadowSolidGroup: null,
      shadowSpecialGroups: new WeakMap(),
      shadowCascades: [
        { level: -1, batchFirst: 0, batchCount: 0, solidRanges: [], carvedDraws: [] },
        { level: -1, batchFirst: 0, batchCount: 0, solidRanges: [], carvedDraws: [] },
      ],
      planGroup: { cars: activeCars, lengthCells: 44, last: levelOf, out: planned },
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
  const rangeScratch: { firstIndex: number; indexCount: number }[] = []
  let carsSeen = 0, carsMeshed = 0, carsDamaged = 0, totalVisible = 0
  let frameNo = 0
  let occEpoch = 0
  let velocity = false, auxFrames = 0
  let drawsNow = 0, solidDrawsNow = 0, carvedDrawsNow = 0, trianglesNow = 0, queueBytes = 0
  let shadowCastersNow = 0, shadowDrawsNow = 0
  let shadowCascadeGroupsNow: readonly [GPUBindGroup, GPUBindGroup] | null = null
  const shadowAnchor: [number, number, number] = [0, 0, 0]
  let uploadCursor = 0
  let unloaded = false
  let active: {
    litSolid: GPURenderPipeline
    litCarved: GPURenderPipeline
    glassSolid: GPURenderPipeline
    glassCarved: GPURenderPipeline
    world: GPUBindGroup
  } | null = null
  let drawInput: HuskStreetInput | null = null

  const words = new Float32Array(LIT_WORDS)
  const vp = new Float32Array(16), prevVp = new Float32Array(16), world = new Float32Array(16), prevWorld = new Float32Array(16)
  const doorWorld = new Float32Array(16), doorPrevWorld = new Float32Array(16)
  const eye: [number, number, number] = [0, 0, 0], prevEye: [number, number, number] = [0, 0, 0], origin: [number, number, number] = [0, 0, 0]
  // One shared uniform for the view and the sun; each model owns its own storage buffer of per-car records read by `instance_index`.
  const uniform = device.createBuffer({ label: 'husk-street-u', size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  let tube: GPUBuffer | null = null, knobs: GPUBuffer | null = null

  const groupFor = (
    m: ModelSlot,
    set: HuskTextureSet,
    input: HuskStreetInput,
    occView: GPUTextureView | null = null,
    crashView: GPUTextureView | null = null,
  ) => {
    let cache: Map<HuskTextureSet, { group: GPUBindGroup; version: number }>
    if (!occView && !crashView) {
      cache = m.groups
    } else {
      const ov = occView ?? gpu.dummyOccView
      const cv = crashView ?? gpu.dummyCrashView
      let byCrash = m.specialGroups.get(ov)
      if (!byCrash) { byCrash = new WeakMap(); m.specialGroups.set(ov, byCrash) }
      let bySet = byCrash.get(cv)
      if (!bySet) { bySet = new Map(); byCrash.set(cv, bySet) }
      cache = bySet
    }
    const g = cache.get(set)
    if (g && g.version === set.version) return g.group
    const group = device.createBindGroup({ label: `husk-street-bg-${m.name}`, layout: gpu.bindLayout, entries: [
      { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: set.colour }, { binding: 2, resource: gpu.sampler },
      { binding: 3, resource: { buffer: input.tubeLights } }, { binding: 4, resource: { buffer: input.knobs } }, { binding: 5, resource: set.normal },
      { binding: 6, resource: set.mask }, { binding: 7, resource: { buffer: m.cars! } }, { binding: 8, resource: set.material },
      { binding: 9, resource: occView ?? gpu.dummyOccView },
      { binding: 10, resource: crashView ?? gpu.dummyCrashView },
      { binding: 11, resource: gpu.crashSampler },
    ] })
    cache.set(set, { group, version: set.version })
    return group
  }

  /** Pace subsequent per-car crash-field rebuilds to at most once every 4 frames (matching `hero-mesh.ts` `CRASH_FIELD_GAP`). */
  const HUSK_CRASH_GAP = 4
  /** Builds/reuses a per-car `crash_field.rs` 3D displacement texture and registers it for CPU readers (`showCrashGrid`, #1147). */
  const crashEntryFor = (m: ModelSlot, state: DeformState | undefined, allowRebuild: boolean): HuskCrashEntry | null => {
    if (!state || !state.impactCount) return null
    let entry = m.crash.get(state)
    const settingsRev = crashSettingsRevision()
    const repEpoch = state.repairEpoch ?? 0
    const needsRebuild = !entry || entry.settings !== settingsRev || entry.repairEpoch !== repEpoch
      || (entry.revision !== state.revision && occEpoch - entry.built >= HUSK_CRASH_GAP)
    if (needsRebuild && allowRebuild) {
      const built = buildCrashField(state, crashSettings().halfRes)
      let texture: GPUTexture | null = null
      let view: GPUTextureView | null = null
      let dims: readonly [number, number, number] | null = null
      let texel = 1
      let cpu: CrashGridShown | null = null
      if (built) {
        dims = [built.dims[0], built.dims[1], built.dims[2]]
        const canReuse = entry?.texture && entry.dims
          && entry.dims[0] === dims[0] && entry.dims[1] === dims[1] && entry.dims[2] === dims[2]
        if (canReuse) {
          texture = entry!.texture
          view = entry!.view
        } else {
          if (entry?.texture) {
            const oldTex = entry.texture
            void device.queue.onSubmittedWorkDone().then(() => oldTex.destroy(), () => oldTex.destroy())
          }
          texture = device.createTexture({
            label: `husk-crash-${m.name}`,
            size: built.dims,
            dimension: '3d',
            format: 'rgba16float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
          })
          view = texture.createView({ dimension: '3d' })
        }
        device.queue.writeTexture({ texture: texture! }, built.view, { bytesPerRow: built.dims[0] * 8, rowsPerImage: built.dims[1] }, built.dims)
        texel = built.texel
        cpu = showCrashGrid(state, built)
      } else if (entry?.texture && entry.repairEpoch === repEpoch) {
        texture = entry.texture
        view = entry.view
        dims = entry.dims
        texel = entry.texel
        cpu = entry.cpu
      } else {
        if (entry?.texture) {
          const oldTex = entry.texture
          void device.queue.onSubmittedWorkDone().then(() => oldTex.destroy(), () => oldTex.destroy())
        }
        hideCrashGrid(state, entry?.cpu ?? null)
      }
      entry = { texture, view, dims, revision: state.revision, repairEpoch: repEpoch, settings: settingsRev, texel, seen: occEpoch, built: occEpoch, cpu }
      m.crash.set(state, entry)
    }
    if (!entry) return null
    entry.seen = occEpoch
    // A grid the core refused leaves the car in its rest pose (legacy 6-dent fallback retired in #1147).
    return entry.view ? entry : null
  }
  const carDeformOf = (car: HuskCarPose): DeformState | undefined => {
    for (let h = 0; h < car.hide.length; h++) {
      const d = car.hide[h].deform
      if (d && d.impactCount > 0) return d
    }
    return undefined
  }

  /** Uploads or reuses a per-car coarse 10 cm `r8uint` occupancy texture ONLY when non-planar carving is active (#1141). */
  const occEntryFor = (
    m: ModelSlot,
    carKey: number,
    live: HuskCarCoarseLive,
    planes?: readonly (readonly [number, number, number, number])[],
  ): OccEntry => {
    const [w, h, d] = live.size
    let entry = m.occ.get(carKey)
    const sameDims = entry && entry.size[0] === w && entry.size[1] === h && entry.size[2] === d
    if (!entry || !sameDims) {
      if (entry) {
        const oldTex = entry.texture
        void device.queue.onSubmittedWorkDone().then(() => oldTex.destroy(), () => oldTex.destroy())
      }
      // Store y-z-x voxel array as WebGPU 3D texture [w, d, h] (x, z, y) so rowsPerImage = d and height = h match exact byte layout.
      const texture = device.createTexture({
        label: `husk-occ-${m.name}-${carKey}`,
        size: [w, d, h],
        dimension: '3d',
        format: 'r8uint',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      entry = { texture, view: texture.createView({ dimension: '3d' }), size: [w, h, d], revision: -1, planesKey: '', seen: occEpoch }
      m.occ.set(carKey, entry)
    }
    entry.seen = occEpoch
    const planesKey = planes && planes.length ? planes.map((p) => `${p[0]},${p[1]},${p[2]},${p[3]}`).join(';') : ''
    if (entry.revision !== live.revision || entry.planesKey !== planesKey) {
      const bytes = new Uint8Array(w * h * d)
      const kinds = live.kinds
      for (let i = 0; i < bytes.length; i++) bytes[i] = kinds[i] !== 0 ? 1 : 0
      // Tag live boundary cells bordering a REMOVED non-glass pristine solid cell with rim flag + 6-face mask
      // (`2 | (faceMask << 2)`, or `3 | (diagMask << 2)` for diagonal-only 26-connected neighbors) for continuous
      // distance-driven torn-metal / charred rims (skipping planar Cleave cuts and ordinary outside/cabin air, #1141, #1146).
      const pristine = live.pristine
      const pSize = live.pristineSize
      if (pristine && pSize) {
        const [pw, ph, pd] = pSize
        const [ox, oy, oz] = live.origin
        const wh = w * d
        const isRemovedSolid = (lx: number, ly: number, lz: number): boolean => {
          const px = Math.floor(lx + ox + 0.5)
          const py = Math.floor(ly + oy + 0.5)
          const pz = Math.floor(lz + oz + 0.5)
          if (px < 0 || px >= pw || py < 0 || py >= ph || pz < 0 || pz >= pd) return false
          const pk = pristine[(py * pd + pz) * pw + px]
          if (!pk || (pk & 15) === 11) return false
          if (lx >= 0 && lx < w && ly >= 0 && ly < h && lz >= 0 && lz < d && bytes[ly * wh + lz * w + lx] !== 0) return false
          if (planes && planes.length) {
            const rx = (lx + ox + 0.5) * 4, ry = (ly + oy + 0.5) * 4, rz = (lz + oz + 0.5) * 4
            for (let k = 0; k < planes.length; k++) {
              const pl = planes[k]
              if (pl[0] * rx + pl[1] * ry + pl[2] * rz + pl[3] < 4) return false
            }
          }
          return true
        }
        // Record the bounding box of removed non-glass solid cells directly so sparse shells with only diagonal
        // surviving neighbors still receive diagonal rim tags (`3 | (diagMask << 2)`) even with zero face neighbors.
        let hasRemoved = false
        let minX = w, minY = h, minZ = d, maxX = -1, maxY = -1, maxZ = -1
        for (let py = 0; py < ph; py++) {
          const ly = py - oy
          if (ly < -1 || ly > h) continue
          for (let pz = 0; pz < pd; pz++) {
            const lz = pz - oz
            if (lz < -1 || lz > d) continue
            const pRow = (py * pd + pz) * pw
            for (let px = 0; px < pw; px++) {
              const lx = px - ox
              if (lx < -1 || lx > w) continue
              const pk = pristine[pRow + px]
              if (!pk || (pk & 15) === 11) continue
              if (lx >= 0 && lx < w && ly >= 0 && ly < h && lz >= 0 && lz < d && bytes[ly * wh + lz * w + lx] !== 0) continue
              if (!isRemovedSolid(lx, ly, lz)) continue
              hasRemoved = true
              if (lx < minX) minX = lx; if (lx > maxX) maxX = lx
              if (ly < minY) minY = ly; if (ly > maxY) maxY = ly
              if (lz < minZ) minZ = lz; if (lz > maxZ) maxZ = lz
            }
          }
        }
        if (hasRemoved) {
          const dx0 = Math.max(0, minX - 1), dx1 = Math.min(w - 1, maxX + 1)
          const dy0 = Math.max(0, minY - 1), dy1 = Math.min(h - 1, maxY + 1)
          const dz0 = Math.max(0, minZ - 1), dz1 = Math.min(d - 1, maxZ + 1)
          for (let y = dy0; y <= dy1; y++) {
            for (let z = dz0; z <= dz1; z++) {
              for (let x = dx0; x <= dx1; x++) {
                const idx = y * wh + z * w + x
                if (bytes[idx] !== 1) continue
                let faceMask = 0
                if (isRemovedSolid(x - 1, y, z)) faceMask |= 1
                if (isRemovedSolid(x + 1, y, z)) faceMask |= 2
                if (isRemovedSolid(x, y - 1, z)) faceMask |= 4
                if (isRemovedSolid(x, y + 1, z)) faceMask |= 8
                if (isRemovedSolid(x, y, z - 1)) faceMask |= 16
                if (isRemovedSolid(x, y, z + 1)) faceMask |= 32
                if (faceMask !== 0) {
                  bytes[idx] = 2 | (faceMask << 2)
                } else {
                  let diagMask = 0
                  for (let oy2 = -1; oy2 <= 1; oy2++) {
                    for (let oz2 = -1; oz2 <= 1; oz2++) {
                      for (let ox2 = -1; ox2 <= 1; ox2++) {
                        if ((ox2 === 0 ? 0 : 1) + (oy2 === 0 ? 0 : 1) + (oz2 === 0 ? 0 : 1) < 2) continue
                        if (isRemovedSolid(x + ox2, y + oy2, z + oz2)) {
                          if (ox2 < 0) diagMask |= 1; else if (ox2 > 0) diagMask |= 2
                          if (oy2 < 0) diagMask |= 4; else if (oy2 > 0) diagMask |= 8
                          if (oz2 < 0) diagMask |= 16; else if (oz2 > 0) diagMask |= 32
                        }
                      }
                    }
                  }
                  if (diagMask !== 0) {
                    // Clear ambiguous opposite-sign masks (e.g. opposite carved corners on a sparse shell) so the decoder
                    // never combines signs from distinct diagonal neighbors into an uncarved corner.
                    if ((diagMask & 3) === 3 || (diagMask & 12) === 12 || (diagMask & 48) === 48) diagMask = 0
                    bytes[idx] = 3 | (diagMask << 2)
                  }
                }
              }
            }
          }
        }
      }
      device.queue.writeTexture({ texture: entry.texture }, bytes, { bytesPerRow: w, rowsPerImage: d }, [w, d, h])
      entry.revision = live.revision
      entry.planesKey = planesKey
    }
    return entry
  }

  /** The best level on the GPU at or below (coarser than) the one asked for; -1 while none is. */
  const readyFrom = (m: ModelSlot, level: number) => {
    for (let l = level; l < HUSK_LEVEL_COUNT; l++) if (m.slice?.ready(l)) return l
    return -1
  }
  /** Shadow LOD picker: prefers LOD2 (Cascade 0) or LOD3 (Cascade 1), falling back coarser then finer if absent. */
  const shadowLevelFor = (m: ModelSlot, preferred: number) => {
    const coarse = readyFrom(m, preferred)
    if (coarse >= 0) return coarse
    for (let l = preferred - 1; l >= 0; l--) if (m.slice?.ready(l)) return l
    return -1
  }
  const shadowGroupFor = (m: ModelSlot, occView: GPUTextureView | null, crashView: GPUTextureView | null = null) => {
    if (!occView && !crashView) return (m.shadowSolidGroup ??= gpu.shadowModelGroup(m.shadowCars!, null, null))
    const ov = occView ?? gpu.dummyOccView
    const cv = crashView ?? gpu.dummyCrashView
    let byCrash = m.shadowSpecialGroups.get(ov)
    if (!byCrash) { byCrash = new WeakMap(); m.shadowSpecialGroups.set(ov, byCrash) }
    let g = byCrash.get(cv)
    if (!g) { g = gpu.shadowModelGroup(m.shadowCars!, occView, crashView); byCrash.set(cv, g) }
    return g
  }
  /** Returns the driver door hinge pivot when `car` has an attached open door and `level` carries door `animRanges` (#1409). */
  const doorHingeFor = (m: ModelSlot, level: number, car: HuskCarPose): V3 | null => {
    if (!huskCarHasOpenDoor(car)) return null
    const hinge = m.loaded?.header.doors?.fl?.hinge
    if (!hinge) return null
    const L = m.loaded?.levels.find((x) => x.level === level)
    return L?.hasDoorFL ? hinge : null
  }
  /** Packs a car's shadow record (`world`, `lamps.w` = hasOcc, `damage.w` = planeCount, `boxOffset`, `planes`, `occOrigin`, `crashInfo`). */
  const writeShadowRec = (
    recs: Float32Array,
    slotIdx: number,
    car: HuskCarPose,
    hasOcc: boolean,
    crashEntry: HuskCrashEntry | null,
    doorSlotIdx = -1,
    doorHinge: V3 | null = null,
  ) => {
    const o = slotIdx * CAR_REC_WORDS
    huskModelMatrix(world, car, shadowAnchor)
    recs.set(world, o)
    recs[o + 32] = 0; recs[o + 33] = 0; recs[o + 34] = 0; recs[o + 35] = hasOcc ? 1 : 0
    const deform = carDeformOf(car)
    const planes = car.planes
    const planeCount = planes ? Math.min(4, planes.length) : 0
    const planeStart = planes ? planes.length - planeCount : 0
    recs[o + CAR_REC_DAMAGE_OFFSET] = 0
    recs[o + CAR_REC_DAMAGE_OFFSET + 1] = 0
    recs[o + CAR_REC_DAMAGE_OFFSET + 2] = 0
    recs[o + CAR_REC_DAMAGE_OFFSET + 3] = planeCount
    recs[o + CAR_REC_BOX_OFFSET] = car.size[0] * 2
    recs[o + CAR_REC_BOX_OFFSET + 1] = 0
    recs[o + CAR_REC_BOX_OFFSET + 2] = car.size[2] * 2
    recs[o + CAR_REC_BOX_OFFSET + 3] = deform && deform.front >= 2 ? 1 : 0
    for (let k = 0; k < 4; k++) {
      const po = o + CAR_REC_PLANES_OFFSET + k * 4
      if (planes && k < planeCount) {
        const pl = planes[planeStart + k]
        const len = Math.hypot(pl[0], pl[1], pl[2]) || 1
        recs[po] = pl[0] / len; recs[po + 1] = pl[1] / len; recs[po + 2] = pl[2] / len; recs[po + 3] = pl[3] / len
      } else {
        recs[po] = 0; recs[po + 1] = 0; recs[po + 2] = 0; recs[po + 3] = 0
      }
    }
    const occOrigin = car.coarseLive?.origin
    recs[o + CAR_REC_OCC_OFFSET] = occOrigin ? occOrigin[0] : 0
    recs[o + CAR_REC_OCC_OFFSET + 1] = occOrigin ? occOrigin[1] : 0
    recs[o + CAR_REC_OCC_OFFSET + 2] = occOrigin ? occOrigin[2] : 0
    recs[o + CAR_REC_OCC_OFFSET + 3] = 0.25
    recs[o + CAR_REC_CRASH_OFFSET] = crashEntry?.texel ?? 1
    recs[o + CAR_REC_CRASH_OFFSET + 1] = crashEntry ? 1 : 0
    recs[o + CAR_REC_CRASH_OFFSET + 2] = Number(crashSettings().detail)
    recs[o + CAR_REC_CRASH_OFFSET + 3] = 0
    if (doorSlotIdx >= 0 && doorHinge) {
      const doOff = doorSlotIdx * CAR_REC_WORDS
      recs.copyWithin(doOff, o, o + CAR_REC_WORDS)
      huskDoorModelMatrix(doorWorld, world, doorHinge, car.doorFL ?? 0)
      recs.set(doorWorld, doOff)
    }
  }

  function castShadows(shadows: DynamicShadows): boolean {
    shadowCastersNow = 0
    shadowDrawsNow = 0
    shadowCascadeGroupsNow = null
    if (unloaded || !carsMeshed) return false
    const st = shadows.stats()
    const [sx, sy, sz] = st.sunDir
    const across = Math.hypot(sz, sx)
    const ux = across > 1e-4 ? sz / across : 1
    const uz = across > 1e-4 ? -sx / across : 0
    const vx = sy * uz, vy = sz * ux - sx * uz, vz = -sy * ux
    const o0 = st.snappedOrigins[0], o1 = st.snappedOrigins[1]
    const r0 = st.cascadeRadii[0], r1 = st.cascadeRadii[1], alone0 = st.cascade0Alone
    shadowAnchor[0] = Math.floor(o0[0] / 64) * 64
    shadowAnchor[1] = Math.floor(o0[1] / 64) * 64
    shadowAnchor[2] = Math.floor(o0[2] / 64) * 64

    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      const c0Plan = m.shadowCascades[0], c1Plan = m.shadowCascades[1]
      c0Plan.level = -1; c0Plan.batchFirst = 0; c0Plan.batchCount = 0; c0Plan.solidRanges.length = 0; c0Plan.carvedDraws.length = 0
      c1Plan.level = -1; c1Plan.batchFirst = 0; c1Plan.batchCount = 0; c1Plan.solidRanges.length = 0; c1Plan.carvedDraws.length = 0
      if (!m.loaded || !m.carsMeshed) continue
      const lvl0 = shadowLevelFor(m, 2)
      const lvl1 = shadowLevelFor(m, 3)
      if (lvl0 < 0 && lvl1 < 0) continue
      c0Plan.level = lvl0
      c1Plan.level = lvl1

      const c0Batch: HuskCarPose[] = []
      const c1Batch: HuskCarPose[] = []
      const specials: { car: HuskCarPose; mask: number; carved: boolean; crashEntry: HuskCrashEntry | null; doorHinge: V3 | null }[] = []
      let extraDoorSlots = 0
      for (let i = 0; i < m.planned.length; i++) {
        const car = m.planned[i].car
        const [qx, qy, qz, qw] = car.rot
        const lx = car.size[0] * 0.5 - car.off[0], ly = car.size[1] * 0.5 - car.off[1], lz = car.size[2] * 0.5 - car.off[2]
        const cx = car.pos[0] + (1 - 2 * (qy * qy + qz * qz)) * lx + 2 * (qx * qy - qz * qw) * ly + 2 * (qx * qz + qy * qw) * lz
        const cy = car.pos[1] + 2 * (qx * qy + qz * qw) * lx + (1 - 2 * (qx * qx + qz * qz)) * ly + 2 * (qy * qz - qx * qw) * lz
        const cz = car.pos[2] + 2 * (qx * qz - qy * qw) * lx + 2 * (qy * qz + qx * qw) * ly + (1 - 2 * (qx * qx + qy * qy)) * lz
        const rad = Math.hypot(car.size[0], car.size[1], car.size[2]) * 0.5
        const d0x = cx - o0[0], d0y = cy - o0[1], d0z = cz - o0[2]
        const span0 = Math.max(Math.abs(d0x * ux + d0z * uz), Math.abs(d0x * vx + d0y * vy + d0z * vz))
        const d1x = cx - o1[0], d1y = cy - o1[1], d1z = cz - o1[2]
        const span1 = Math.max(Math.abs(d1x * ux + d1z * uz), Math.abs(d1x * vx + d1y * vy + d1z * vz))
        let mask = 0
        if (lvl0 >= 0 && span0 - rad <= r0) mask |= 1
        if (lvl1 >= 0 && span1 - rad <= r1 && !((mask & 1) && span0 + rad <= alone0)) mask |= 2
        if (!mask) continue
        shadowCastersNow++
        const needsCarved = huskCarNeedsCarved(car)
        const hasHidden = huskCarHasHiddenRanges(car)
        const crashEntry = crashEntryFor(m, carDeformOf(car), true)
        const doorHinge = ((mask & 1) ? doorHingeFor(m, lvl0, car) : null) ?? ((mask & 2) ? doorHingeFor(m, lvl1, car) : null)
        if (!needsCarved && !hasHidden && !crashEntry && !doorHinge) {
          if (mask & 1) c0Batch.push(car)
          if (mask & 2) c1Batch.push(car)
        } else {
          if (doorHinge) extraDoorSlots++
          specials.push({ car, mask, carved: needsCarved, crashEntry, doorHinge })
        }
      }
      const totalSlots = c0Batch.length + c1Batch.length + specials.length + extraDoorSlots
      if (!totalSlots) continue
      if (totalSlots > m.shadowCarCap || !m.shadowCars) {
        m.shadowCars?.destroy()
        m.shadowCarCap = Math.max(64, 1 << Math.ceil(Math.log2(totalSlots)))
        m.shadowCars = device.createBuffer({
          label: `husk-shadow-cars-${m.name}`,
          size: m.shadowCarCap * CAR_REC_WORDS * 4,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        })
        m.shadowRecs = new Float32Array(m.shadowCarCap * CAR_REC_WORDS)
        m.shadowSolidGroup = null
        m.shadowSpecialGroups = new WeakMap()
      }
      let cursor = 0
      c0Plan.batchFirst = cursor
      c0Plan.batchCount = c0Batch.length
      for (let i = 0; i < c0Batch.length; i++) writeShadowRec(m.shadowRecs, cursor++, c0Batch[i], false, null)
      c1Plan.batchFirst = cursor
      c1Plan.batchCount = c1Batch.length
      for (let i = 0; i < c1Batch.length; i++) writeShadowRec(m.shadowRecs, cursor++, c1Batch[i], false, null)
      for (let i = 0; i < specials.length; i++) {
        const s = specials[i]
        const slotIdx = cursor++
        const doorSlotIdx = s.doorHinge ? cursor++ : -1
        const occEntry = s.carved && s.car.coarseLive ? occEntryFor(m, s.car.key, s.car.coarseLive, s.car.planes) : null
        const crashEntry = s.crashEntry
        writeShadowRec(m.shadowRecs, slotIdx, s.car, occEntry !== null, crashEntry, doorSlotIdx, s.doorHinge)
        const partMask = (s.car.partMask ?? 0xffffffff) >>> 0
        const shatteredGlass = (s.car.shatteredGlass ?? 0) >>> 0
        if (s.mask & 1) {
          const item: SpecialDraw = { level: lvl0, instance: slotIdx, doorInstance: doorHingeFor(m, lvl0, s.car) ? doorSlotIdx : -1, partMask, shatteredGlass, occEntry, crashEntry }
          if (s.carved) c0Plan.carvedDraws.push(item); else c0Plan.solidRanges.push(item)
        }
        if (s.mask & 2) {
          const item: SpecialDraw = { level: lvl1, instance: slotIdx, doorInstance: doorHingeFor(m, lvl1, s.car) ? doorSlotIdx : -1, partMask, shatteredGlass, occEntry, crashEntry }
          if (s.carved) c1Plan.carvedDraws.push(item); else c1Plan.solidRanges.push(item)
        }
      }
      device.queue.writeBuffer(m.shadowCars, 0, m.shadowRecs.buffer, 0, totalSlots * CAR_REC_WORDS * 4)
    }

    if (!shadowCastersNow) return false
    gpu.writeShadowCascadeSel(0, shadowAnchor[0] - o0[0], shadowAnchor[1] - o0[1], shadowAnchor[2] - o0[2])
    gpu.writeShadowCascadeSel(1, shadowAnchor[0] - o1[0], shadowAnchor[1] - o1[1], shadowAnchor[2] - o1[2])
    shadowCascadeGroupsNow = gpu.shadowCascadeGroups(shadows.uniformBuffer)
    return true
  }

  function recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1) {
    if (unloaded || !shadowCastersNow || !shadowCascadeGroupsNow) return
    let boundPipe: GPURenderPipeline | null = null
    let cascadeBound = false
    const usePipe = (p: GPURenderPipeline) => {
      if (boundPipe !== p) {
        pass.setPipeline(p)
        boundPipe = p
        if (!cascadeBound) { pass.setBindGroup(0, shadowCascadeGroupsNow![cascade]); cascadeBound = true }
      }
    }
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      const plan = m.shadowCascades[cascade]
      if (!m.loaded || !m.shadowCars || plan.level < 0) continue
      if (!plan.batchCount && !plan.solidRanges.length && !plan.carvedDraws.length) continue
      const L = m.loaded.levels.find((x) => x.level === plan.level)
      if (!L) continue
      pass.setVertexBuffer(0, m.loaded.vertex)
      pass.setIndexBuffer(m.loaded.index, 'uint32')

      if (plan.batchCount > 0) {
        usePipe(gpu.shadowPipelineFor('solid'))
        pass.setBindGroup(1, shadowGroupFor(m, null))
        for (let di = 0; di < L.draws.length; di++) {
          const d = L.draws[di]
          pass.drawIndexed(d.indexCount, plan.batchCount, d.firstIndex, 0, plan.batchFirst)
          shadowDrawsNow++
        }
      }
      const drawShadowItem = (item: SpecialDraw, d: HuskDraw) => {
        if (item.doorInstance >= 0 && d.hasDoorFL && d.ranges && d.ranges.length > 0) {
          const bodySpans = huskVisibleRanges(d.ranges, item.partMask, item.shatteredGlass, rangeScratch, HUSK_ANIM_BODY)
          for (let s = 0; s < bodySpans.length; s++) {
            pass.drawIndexed(bodySpans[s].indexCount, 1, bodySpans[s].firstIndex, 0, item.instance)
            shadowDrawsNow++
          }
          const doorSpans = huskVisibleRanges(d.ranges, item.partMask, item.shatteredGlass, rangeScratch, HUSK_ANIM_DOOR_FL)
          for (let s = 0; s < doorSpans.length; s++) {
            pass.drawIndexed(doorSpans[s].indexCount, 1, doorSpans[s].firstIndex, 0, item.doorInstance)
            shadowDrawsNow++
          }
          return
        }
        if (d.ranges && d.ranges.length > 0 && (item.partMask !== 0xffffffff || item.shatteredGlass !== 0)) {
          const spans = huskVisibleRanges(d.ranges, item.partMask, item.shatteredGlass, rangeScratch)
          for (let s = 0; s < spans.length; s++) {
            pass.drawIndexed(spans[s].indexCount, 1, spans[s].firstIndex, 0, item.instance)
            shadowDrawsNow++
          }
        } else {
          pass.drawIndexed(d.indexCount, 1, d.firstIndex, 0, item.instance)
          shadowDrawsNow++
        }
      }
      if (plan.solidRanges.length > 0) {
        usePipe(gpu.shadowPipelineFor('solid'))
        for (let si = 0; si < plan.solidRanges.length; si++) {
          const item = plan.solidRanges[si]
          pass.setBindGroup(1, shadowGroupFor(m, null, item.crashEntry?.view ?? null))
          for (let di = 0; di < L.draws.length; di++) drawShadowItem(item, L.draws[di])
        }
      }
      if (plan.carvedDraws.length > 0) {
        usePipe(gpu.shadowPipelineFor('carved'))
        for (let ci = 0; ci < plan.carvedDraws.length; ci++) {
          const item = plan.carvedDraws[ci]
          pass.setBindGroup(1, shadowGroupFor(m, item.occEntry?.view ?? null, item.crashEntry?.view ?? null))
          for (let di = 0; di < L.draws.length; di++) drawShadowItem(item, L.draws[di])
        }
      }
    }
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

  function sweepExpiredOcc() {
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      for (const [k, e] of m.occ) {
        if (e.seen < occEpoch - 2) {
          e.texture.destroy()
          m.occ.delete(k)
        }
      }
      for (const [st, e] of m.crash) {
        if (e.seen < occEpoch - 600) {
          if (e.texture) {
            const oldTex = e.texture
            void device.queue.onSubmittedWorkDone().then(() => oldTex.destroy(), () => oldTex.destroy())
          }
          hideCrashGrid(st, e.cpu)
          m.crash.delete(st)
        }
      }
    }
  }

  function collectAll(carsOf: (id: string, out: HuskCarPose[]) => readonly HuskCarPose[], cam: HuskCamera, width: number, height: number) {
    for (const p of hidden) p.meshDrawn = false
    hidden.clear()
    occEpoch++
    carsSeen = 0; carsMeshed = 0; carsDamaged = 0; totalVisible = 0
    shadowCastersNow = 0; shadowDrawsNow = 0
    byLevel.fill(0)
    activePlanGroups.length = 0

    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      m.shown.length = 0
      m.activeCars.length = 0
      m.byLevel.fill(0)
      m.batchedByLevel.fill(0)
      m.solidRangeDraws.length = 0
      m.carvedDrawsList.length = 0
      m.carsSeen = 0; m.carsMeshed = 0; m.carsDamaged = 0
      if (!m.loaded) continue
      const list = carsOf(m.name, poseScratch)
      m.carsSeen = list.length
      carsSeen += list.length
      // Unified mesh damage (#1141): damaged cars NEVER pop back to voxel `pieces.ts` — all cars stay on their HSK1 mesh across all LODs.
      for (let i = 0; i < list.length; i++) {
        const car = list[i]
        if (huskCarHasDamage(car)) { m.carsDamaged++; carsDamaged++ }
        m.activeCars.push(car)
      }
      if (!m.activeCars.length) continue
      ;(m.planGroup as { lengthCells: number }).lengthCells = m.loaded.header.lengthMm / 100
      activePlanGroups.push(m.planGroup)
    }

    if (!activePlanGroups.length) return
    planHuskLevelsMulti(activePlanGroups, cam, width, height, maxL0)

    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      if (!m.loaded || !m.activeCars.length) continue
      // Every car of the model (intact or damaged) draws as its mesh (`Piece.meshDrawn = true`) as soon as any level is
      // on the GPU, at the best ready level, so none ever pops back to voxels (#1141).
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
    sweepExpiredOcc()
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

    drawsNow = 0; solidDrawsNow = 0; carvedDrawsNow = 0; trianglesNow = 0
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      m.drawsNow = 0; m.solidDrawsNow = 0; m.carvedDrawsNow = 0; m.trianglesNow = 0
      m.solidRangeDraws.length = 0
      m.carvedDrawsList.length = 0
      m.batchedByLevel.fill(0)
      if (globalsChanged) {
        m.groups.clear()
        m.specialGroups = new WeakMap()
      }
      if (!m.loaded || !m.shown.length) {
        for (const [k, e] of m.occ) if (e.seen < occEpoch - 2) { e.texture.destroy(); m.occ.delete(k) }
        continue
      }
      // Build per-car crash grids and open-door hinge lookups first so crumpled or open-door cars route to special draws
      // while closed intact cars keep contiguous 1-call instanced batches (#1147, #1409).
      const crashByCar: (HuskCrashEntry | null)[] = new Array(m.shown.length)
      const doorHingeByCar: (V3 | null)[] = new Array(m.shown.length)
      let openDoorCount = 0
      for (let i = 0; i < m.shown.length; i++) {
        const p = m.shown[i]
        const ce = crashEntryFor(m, carDeformOf(p.car), true)
        const dh = doorHingeFor(m, p.level, p.car)
        crashByCar[i] = ce
        doorHingeByCar[i] = dh
        if (dh) openDoorCount++
        if (!huskCarNeedsCarved(p.car) && !huskCarHasHiddenRanges(p.car) && !ce && !dh) m.batchedByLevel[p.level]++
      }
      const totalSlots = m.shown.length + openDoorCount
      if (totalSlots > m.carCap || !m.cars) {
        m.cars?.destroy()
        m.carCap = Math.max(64, 1 << Math.ceil(Math.log2(totalSlots)))
        m.cars = device.createBuffer({ label: `husk-street-cars-${m.name}`, size: m.carCap * CAR_REC_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        m.recs = new Float32Array(m.carCap * CAR_REC_WORDS)
        m.groups.clear()
        m.specialGroups = new WeakMap()
      }
      let at = 0
      for (let l = 0; l < HUSK_LEVEL_COUNT; l++) {
        m.firstOf[l] = at
        m.cursor[l] = at
        m.countOf[l] = m.batchedByLevel[l]
        at += m.batchedByLevel[l]
      }
      let specialCursor = at
      const writeRec = (
        slotIdx: number,
        car: HuskCarPose,
        hasOcc: boolean,
        crashEntry: HuskCrashEntry | null,
        doorSlotIdx = -1,
        doorHinge: V3 | null = null,
      ) => {
        const o = slotIdx * CAR_REC_WORDS
        huskModelMatrix(world, car, origin)
        const curDoorFL = doorHinge ? (car.doorFL ?? 0) : 0
        // Last frame's pose, absolute, rebased on this frame's origin; a car first seen (or after a cut) has no motion.
        const was = m.last.get(car.key)
        const hasPrev = Boolean(was && usePrev && was.seen === frameNo - 1)
        const prevDoorFL = hasPrev ? was!.doorFL : curDoorFL
        if (hasPrev) huskModelMatrix(prevWorld, was!, origin)
        else prevWorld.set(world)
        if (was) {
          was.pos[0] = car.pos[0]; was.pos[1] = car.pos[1]; was.pos[2] = car.pos[2]
          was.rot[0] = car.rot[0]; was.rot[1] = car.rot[1]; was.rot[2] = car.rot[2]; was.rot[3] = car.rot[3]
          was.off[0] = car.off[0]; was.off[1] = car.off[1]; was.off[2] = car.off[2]; was.size = car.size; was.doorFL = curDoorFL; was.seen = frameNo
        } else m.last.set(car.key, { pos: [...car.pos], rot: [...car.rot], off: [...car.off], size: car.size, doorFL: curDoorFL, seen: frameNo })
        const recs = m.recs, loaded = m.loaded!
        recs.set(world, o); recs.set(prevWorld, o + 16)
        // Its lamps as the street drives its voxel look's (#961): the mask map's head lamps and tail lamps glow with them.
        recs[o + 32] = car.lamps ? Math.max(0, car.lamps[2]) : 0
        recs[o + 33] = car.lamps ? Math.max(0, car.lamps[0]) : 0
        recs[o + 34] = 0; recs[o + 35] = hasOcc ? 1 : 0
        writeCarPaintRec(recs, o, paintOverrides.get(car.key) ?? car.paint ?? null, loaded.paintRefLum)
        // Extract unified damage state (crash field, scuff, glass cracks, charring, planes, coarse occupancy origin) (#1141, #1147).
        let deform: DeformState | undefined
        let charred = 0, scuff = 0, glassCrack = 0
        for (let h = 0; h < car.hide.length; h++) {
          const piece = car.hide[h]
          if (!deform && piece.deform && piece.deform.impactCount > 0) deform = piece.deform
          if (piece.deform) {
            scuff = Math.max(scuff, piece.deform.scuff)
            const gc = piece.deform.glassCrack
            if (gc) for (let g = 0; g < gc.length; g++) if (gc[g] > glassCrack) glassCrack = gc[g]
          }
          if (piece.charred && piece.charred > charred) charred = piece.charred
        }
        const planes = car.planes
        const planeCount = planes ? Math.min(4, planes.length) : 0
        const planeStart = planes ? planes.length - planeCount : 0
        recs[o + CAR_REC_DAMAGE_OFFSET] = charred
        recs[o + CAR_REC_DAMAGE_OFFSET + 1] = scuff
        recs[o + CAR_REC_DAMAGE_OFFSET + 2] = glassCrack
        recs[o + CAR_REC_DAMAGE_OFFSET + 3] = planeCount
        recs[o + CAR_REC_BOX_OFFSET] = car.size[0] * 2
        recs[o + CAR_REC_BOX_OFFSET + 1] = 0
        recs[o + CAR_REC_BOX_OFFSET + 2] = car.size[2] * 2
        recs[o + CAR_REC_BOX_OFFSET + 3] = deform && deform.front >= 2 ? 1 : 0
        for (let k = 0; k < 4; k++) {
          const po = o + CAR_REC_PLANES_OFFSET + k * 4
          if (planes && k < planeCount) {
            const pl = planes[planeStart + k]
            const len = Math.hypot(pl[0], pl[1], pl[2]) || 1
            recs[po] = pl[0] / len; recs[po + 1] = pl[1] / len; recs[po + 2] = pl[2] / len; recs[po + 3] = pl[3] / len
          } else {
            recs[po] = 0; recs[po + 1] = 0; recs[po + 2] = 0; recs[po + 3] = 0
          }
        }
        const occOrigin = car.coarseLive?.origin
        recs[o + CAR_REC_OCC_OFFSET] = occOrigin ? occOrigin[0] : 0
        recs[o + CAR_REC_OCC_OFFSET + 1] = occOrigin ? occOrigin[1] : 0
        recs[o + CAR_REC_OCC_OFFSET + 2] = occOrigin ? occOrigin[2] : 0
        recs[o + CAR_REC_OCC_OFFSET + 3] = 0.25
        recs[o + CAR_REC_CRASH_OFFSET] = crashEntry?.texel ?? 1
        recs[o + CAR_REC_CRASH_OFFSET + 1] = crashEntry ? 1 : 0
        recs[o + CAR_REC_CRASH_OFFSET + 2] = Number(crashSettings().detail)
        recs[o + CAR_REC_CRASH_OFFSET + 3] = upholsteryFor(car)
        if (doorSlotIdx >= 0 && doorHinge) {
          const doOff = doorSlotIdx * CAR_REC_WORDS
          recs.copyWithin(doOff, o, o + CAR_REC_WORDS)
          huskDoorModelMatrix(doorWorld, world, doorHinge, curDoorFL)
          huskDoorModelMatrix(doorPrevWorld, prevWorld, doorHinge, prevDoorFL)
          recs.set(doorWorld, doOff)
          recs.set(doorPrevWorld, doOff + 16)
        }
      }
      for (let i = 0; i < m.shown.length; i++) {
        const p = m.shown[i], car = p.car
        const needsCarved = huskCarNeedsCarved(car)
        const hasHidden = huskCarHasHiddenRanges(car)
        const crashEntry = crashByCar[i]
        const doorHinge = doorHingeByCar[i]
        if (!needsCarved && !hasHidden && !crashEntry && !doorHinge) {
          const slotIdx = m.cursor[p.level]++
          writeRec(slotIdx, car, false, null)
        } else {
          const slotIdx = specialCursor++
          const doorSlotIdx = doorHinge ? specialCursor++ : -1
          const occEntry = needsCarved && car.coarseLive ? occEntryFor(m, car.key, car.coarseLive, car.planes) : null
          writeRec(slotIdx, car, occEntry !== null, crashEntry, doorSlotIdx, doorHinge)
          const item: SpecialDraw = {
            level: p.level,
            instance: slotIdx,
            doorInstance: doorSlotIdx,
            partMask: (car.partMask ?? 0xffffffff) >>> 0,
            shatteredGlass: (car.shatteredGlass ?? 0) >>> 0,
            occEntry,
            crashEntry,
          }
          if (needsCarved) m.carvedDrawsList.push(item)
          else m.solidRangeDraws.push(item)
        }
      }
      device.queue.writeBuffer(m.cars, 0, m.recs.buffer, 0, totalSlots * CAR_REC_WORDS * 4)
      if (m.last.size > 2 * m.carsSeen + 8) for (const [k, l] of m.last) if (l.seen < frameNo - 2) m.last.delete(k)
      for (const [k, e] of m.occ) if (e.seen < occEpoch - 2) { e.texture.destroy(); m.occ.delete(k) }
      for (let li = 0; li < m.loaded.levels.length; li++) {
        const L = m.loaded.levels[li]
        const n = m.countOf[L.level]
        if (n) {
          m.drawsNow += L.draws.length
          m.solidDrawsNow += L.draws.length
          m.trianglesNow += L.triangles * n
        }
      }
      for (let si = 0; si < m.solidRangeDraws.length; si++) {
        const item = m.solidRangeDraws[si]
        const L = m.loaded.levels.find((x) => x.level === item.level)
        if (!L) continue
        const extra = item.doorInstance >= 0 ? L.draws.reduce((a, d) => a + (d.hasDoorFL ? 1 : 0), 0) : 0
        m.drawsNow += L.draws.length + extra
        m.solidDrawsNow += L.draws.length + extra
        m.trianglesNow += L.triangles
      }
      for (let ci = 0; ci < m.carvedDrawsList.length; ci++) {
        const item = m.carvedDrawsList[ci]
        const L = m.loaded.levels.find((x) => x.level === item.level)
        if (!L) continue
        const extra = item.doorInstance >= 0 ? L.draws.reduce((a, d) => a + (d.hasDoorFL ? 1 : 0), 0) : 0
        m.drawsNow += L.draws.length + extra
        m.carvedDrawsNow += L.draws.length + extra
        m.trianglesNow += L.triangles
      }
      drawsNow += m.drawsNow
      solidDrawsNow += m.solidDrawsNow
      carvedDrawsNow += m.carvedDrawsNow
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
    active = {
      litSolid: gpu.pipelineFor('lit-solid', input.format, input.writeVelocity),
      litCarved: gpu.pipelineFor('lit', input.format, input.writeVelocity),
      glassSolid: gpu.pipelineFor('glass-solid', input.format, input.writeVelocity),
      glassCarved: gpu.pipelineFor('glass', input.format, input.writeVelocity),
      world: gpu.worldGroup(input.world),
    }
    drawInput = input
    return true
  }

  /** Draws one special (crumpled, range-skipped, open-door, or carved) car using v3 `(part, pane, anim?)` ranges. */
  function drawSpecial(pass: GPURenderPassEncoder, m: ModelSlot, item: SpecialDraw, d: HuskDraw) {
    pass.setBindGroup(0, groupFor(m, d.set, drawInput!, item.occEntry?.view ?? null, item.crashEntry?.view ?? null))
    if (item.doorInstance >= 0 && d.hasDoorFL && d.ranges && d.ranges.length > 0) {
      const bodySpans = huskVisibleRanges(d.ranges, item.partMask, item.shatteredGlass, rangeScratch, HUSK_ANIM_BODY)
      for (let s = 0; s < bodySpans.length; s++) {
        pass.drawIndexed(bodySpans[s].indexCount, 1, bodySpans[s].firstIndex, 0, item.instance)
      }
      const doorSpans = huskVisibleRanges(d.ranges, item.partMask, item.shatteredGlass, rangeScratch, HUSK_ANIM_DOOR_FL)
      for (let s = 0; s < doorSpans.length; s++) {
        pass.drawIndexed(doorSpans[s].indexCount, 1, doorSpans[s].firstIndex, 0, item.doorInstance)
      }
      return
    }
    if (d.ranges && d.ranges.length > 0 && (item.partMask !== 0xffffffff || item.shatteredGlass !== 0)) {
      const spans = huskVisibleRanges(d.ranges, item.partMask, item.shatteredGlass, rangeScratch)
      for (let s = 0; s < spans.length; s++) {
        pass.drawIndexed(spans[s].indexCount, 1, spans[s].firstIndex, 0, item.instance)
      }
    } else {
      pass.drawIndexed(d.indexCount, 1, d.firstIndex, 0, item.instance)
    }
  }

  /** One drawIndexed per model, level, and texture set for Early-Z solid cars, plus separate carved/cleaved pass (#1141). */
  function draw(pass: GPURenderPassEncoder, glass: boolean, solidPipe: GPURenderPipeline, carvedPipe: GPURenderPipeline) {
    if (!active || !drawInput) return
    pass.setBindGroup(1, active.world)
    let bound: GPURenderPipeline | null = null
    const usePipe = (p: GPURenderPipeline) => { if (bound !== p) { pass.setPipeline(p); bound = p } }
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      if (!m.loaded || !m.shown.length) continue
      pass.setVertexBuffer(0, m.loaded.vertex)
      pass.setVertexBuffer(1, m.loaded.frame)
      pass.setIndexBuffer(m.loaded.index, 'uint32')
      // 1. Early-Z solid instanced batch (intact & crumpled cars with zero discard).
      for (let li = 0; li < m.loaded.levels.length; li++) {
        const L = m.loaded.levels[li]
        const n = m.countOf[L.level]
        if (!n) continue
        usePipe(solidPipe)
        for (let di = 0; di < L.draws.length; di++) {
          const d = L.draws[di]
          if (d.glass !== glass) continue
          pass.setBindGroup(0, groupFor(m, d.set, drawInput))
          pass.drawIndexed(d.indexCount, n, d.firstIndex, 0, m.firstOf[L.level])
        }
      }
      // 2. Early-Z solid per-range draws (detached breakaway panels & shattered windows, still zero discard).
      for (let si = 0; si < m.solidRangeDraws.length; si++) {
        const item = m.solidRangeDraws[si]
        const L = m.loaded.levels.find((x) => x.level === item.level)
        if (!L) continue
        usePipe(solidPipe)
        for (let di = 0; di < L.draws.length; di++) {
          const d = L.draws[di]
          if (d.glass !== glass) continue
          drawSpecial(pass, m, item, d)
        }
      }
      // 3. Carved/cleaved draws (analytic Cleave planes + optional coarse 10 cm occupancy).
      for (let ci = 0; ci < m.carvedDrawsList.length; ci++) {
        const item = m.carvedDrawsList[ci]
        const L = m.loaded.levels.find((x) => x.level === item.level)
        if (!L) continue
        usePipe(carvedPipe)
        for (let di = 0; di < L.draws.length; di++) {
          const d = L.draws[di]
          if (d.glass !== glass) continue
          drawSpecial(pass, m, item, d)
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
    slot.activeCars.length = 0
    slot.planned.length = 0
    slot.solidRangeDraws.length = 0
    slot.carvedDrawsList.length = 0
    slot.levelOf.clear()
    slot.last.clear()
    for (const e of slot.occ.values()) e.texture.destroy()
    slot.occ.clear()
    for (const [st, e] of slot.crash) { e.texture?.destroy(); hideCrashGrid(st, e.cpu) }
    slot.crash.clear()
    slot.specialGroups = new WeakMap()
    slot.shadowSpecialGroups = new WeakMap()
    slot.shadowSolidGroup = null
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
      m.activeCars.length = 0
      m.planned.length = 0
      m.solidRangeDraws.length = 0
      m.carvedDrawsList.length = 0
      m.levelOf.clear()
      m.last.clear()
      for (const e of m.occ.values()) e.texture.destroy()
      m.occ.clear()
      if (m.loaded) gpu.destroy(m.loaded)
      m.loaded = null
      m.slice = null
      m.lampAt = null
      m.cars?.destroy(); m.cars = null; m.carCap = 0
      m.shadowCars?.destroy(); m.shadowCars = null; m.shadowCarCap = 0
      m.shadowSolidGroup = null
      m.shadowSpecialGroups = new WeakMap()
      m.shadowCascades[0].solidRanges.length = 0; m.shadowCascades[0].carvedDraws.length = 0
      m.shadowCascades[1].solidRanges.length = 0; m.shadowCascades[1].carvedDraws.length = 0
      m.groups.clear()
      m.specialGroups = new WeakMap()
      for (const [st, e] of m.crash) { e.texture?.destroy(); hideCrashGrid(st, e.cpu) }
      m.crash.clear()
      m.queueBytes = 0
      m.gpuBytes = 0
    }
    gpu.destroyShadow()
    shadowCascadeGroupsNow = null
    uniform.destroy()
    queueBytes = 0
    totalVisible = 0
    paintOverrides.clear()
  }

  return {
    get name() { return (models.find((m) => m.loaded !== null) ?? models[0])?.name ?? '' },
    get names() { return models.filter((m) => m.loaded !== null).map((m) => m.name) },
    get hasVisible() { return totalVisible > 0 },
    ownsPiece(piece) { return hidden.has(piece) },
    clear() {
      for (const p of hidden) p.meshDrawn = false
      hidden.clear()
      totalVisible = 0
      carsSeen = 0; carsMeshed = 0; carsDamaged = 0
      shadowCastersNow = 0; shadowDrawsNow = 0
      byLevel.fill(0)
      for (let mi = 0; mi < models.length; mi++) {
        const m = models[mi]
        m.shown.length = 0; m.activeCars.length = 0
        m.carsSeen = 0; m.carsMeshed = 0; m.carsDamaged = 0
        m.byLevel.fill(0)
      }
    },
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
      const steps: readonly [kind: 'lit' | 'lit-solid' | 'glass' | 'glass-solid' | 'aux' | 'aux-carved', fmt: GPUTextureFormat, vel: boolean][] = [
        ['lit-solid', format, true],
        ['aux', VIS_NORMAL_FORMAT, false],
        ['lit-solid', format, false],
        ['glass-solid', format, true],
        ['glass-solid', format, false],
        ['lit', format, true],
        ['lit', format, false],
        ['glass', format, true],
        ['glass', format, false],
        ['aux-carved', VIS_NORMAL_FORMAT, false],
      ]
      for (let i = 0; i < steps.length; i++) {
        if (unloaded) return
        const [kind, fmt, vel] = steps[i]
        gpu.pipelineFor(kind, fmt, vel)
        await new Promise<void>((r) => setTimeout(r, 0))
      }
      if (unloaded) return
      gpu.shadowPipelineFor('solid')
      await new Promise<void>((r) => setTimeout(r, 0))
      if (unloaded) return
      gpu.shadowPipelineFor('carved')
    },
    collect,
    collectAll,
    castShadows,
    recordShadow,
    prepare,
    record(pass) {
      if (!active) return
      draw(pass, false, active.litSolid, active.litCarved)
    },
    recordGlass(pass) {
      if (!active || !models.some((m) => m.shown.length > 0 && m.loaded?.levels.some((l) => l.draws.some((d) => d.glass)))) return
      draw(pass, true, active.glassSolid, active.glassCarved)
    },
    recordAux(pass) {
      if (!active) return
      auxFrames++
      draw(pass, false, gpu.pipelineFor('aux', VIS_NORMAL_FORMAT, false), gpu.pipelineFor('aux-carved', VIS_NORMAL_FORMAT, false))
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
          solidDraws: m.solidDrawsNow,
          carvedDraws: m.carvedDrawsNow,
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
        solidDraws: solidDrawsNow,
        carvedDraws: carvedDrawsNow,
        shadowCasters: shadowCastersNow,
        shadowDraws: shadowDrawsNow,
        pipelines: gpu.pipelines.size,
        triangles: trianglesNow,
        velocity,
        auxFrames,
        uploadQueueBytes: queueBytes,
        decodes: gpu.decodeStats(),
        levelsReady,
        uploadError,
        gpuBytes: totalGpuBytes,
        variant,
        models: modelStats,
      }
    },
    get lampAt() { return (models.find((m) => m.loaded !== null) ?? models[0])?.lampAt ?? null },
    lampAtFor: (modelName) => byName.get(modelName)?.lampAt ?? null,
    driverDoorFor(name, size) {
      const door = byName.get(name)?.loaded?.driverDoor
      if (!door) return undefined
      const [x, y, z] = door.hinge
      return { ...door, hinge: [size[0] / 2 + x, y, size[2] / 2 + z] }
    },
    wheelIdOf: (modelName) => byName.get(modelName)?.loaded?.header.wheelId ?? undefined,
    unload,
  }
}
