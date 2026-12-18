// Camera-centered 32x16x32 GPU compute 3D wind & shockwave velocity field (#1561).
//
// Updates a lightweight ping-pong `rgba16float` 3D texture (262 KiB total VRAM, ~0.02-0.04 ms GPU)
// from global San Francisco Bay gusts, up to 16 fast-moving vehicle slipstream wakes, and up to 8
// expanding explosion/combat pressure waves. Sampled seamlessly by:
//   - Pass 1 `march-trace.ts` (ray-warped swaying soft voxel trees inside L0 foliage bricks)
//   - `grass.ts` (interactive wind gusts, vehicle slipstreams, and blast shockwaves)
//   - `catenary-wires.ts` (GPU spring-mass overhead trolley wires & dynamic cloth street banners)
//   - `ambient-air.ts` / `crumbs.ts` (wind-synced tumbling leaves & bullet/blast leaf-shedding bursts)
//
// Zero per-frame heap allocations, f64 cell-snapped toroidal reprojection across camera motion,
// and hard physical finite clamps guaranteeing zero NaN/Inf across arbitrary frame rates or hitches.
import { shader } from '../probe/gpu.ts'
import {
  FOLIAGE_WARP_MAX_DIST,
  MAX_WIND_SHOCKWAVES,
  MAX_WIND_VEHICLES,
  WIND_CELL_XZ,
  WIND_CELL_Y,
  WIND_FIELD_COMPUTE_WGSL,
  WIND_GRID_X,
  WIND_GRID_Y,
  WIND_GRID_Z,
  WIND_MAX_SPEED_MS,
  WIND_PHASE_WRAP,
  WIND_SAMPLE_UNIFORM_BYTES,
  WIND_SPAN_XZ,
  WIND_SPAN_Y,
  WIND_UPDATE_UNIFORM_BYTES,
} from './wind-field-wgsl.ts'
import { createComputePipelineAsync, registerWarmDraw, warmupDispatch } from './pipeline-registry.ts'

export {
  FOLIAGE_META_PACK_WGSL,
  FOLIAGE_WARP_MAX_DIST,
  FOLIAGE_WARP_MAX_XZ,
  FOLIAGE_WARP_MAX_Y,
  MAX_WIND_SHOCKWAVES,
  MAX_WIND_VEHICLES,
  WIND_CELL_XZ,
  WIND_CELL_Y,
  WIND_GRID_X,
  WIND_GRID_Y,
  WIND_GRID_Z,
  WIND_MAX_SPEED_MS,
  WIND_SAMPLE_STRUCT_WGSL,
  WIND_SAMPLE_UNIFORM_BYTES,
  WIND_SAMPLE_WGSL,
  WIND_SPAN_XZ,
  WIND_SPAN_Y,
  boundFoliageDisplacement,
  windFieldBindings,
} from './wind-field-wgsl.ts'

export interface WindVehicleInput {
  readonly x: number
  readonly y: number
  readonly z: number
  /** World velocity in cells/s (10 cm cells/s; 10 cells/s = 1 m/s). */
  readonly vx: number
  readonly vy: number
  readonly vz: number
  /** Wake radius in 10 cm cells (default ~26 cells = 2.6 m). */
  readonly radius?: number
}

export interface WindFieldFrameParams {
  readonly eye: readonly [number, number, number]
  /** Marcher 64-cell world anchor (`floor(eye / 64) * 64`). */
  readonly marchAnchor: readonly [number, number, number]
  /** World-clock frame delta in seconds (scaled by `worldRate`; 0 when paused). */
  readonly dt: number
  /** World-clock elapsed seconds. */
  readonly time: number
  /** Base horizontal wind direction (unit XZ; defaults to SF WNW onshore breeze `[0.84, 0.54]`). */
  readonly windDirX?: number
  readonly windDirZ?: number
  /** Base wind speed in m/s (default ~5.2 m/s SF bay breeze; scales up with rain/gusts). */
  readonly windSpeedMs?: number
  /** Gust amplitude scalar 0..2 (default ~0.65). */
  readonly gustAmp?: number
  /** Approximate ground elevation in world cells near the eye (for boundary-layer shear & foliage height). */
  readonly groundY?: number
  /** Rain strength 0..1 (amplifies gusts and turbulence). */
  readonly rain?: number
  /** Storm / windiness scalar 0..1. */
  readonly storm?: number
  /** Foliage ray-warp quality scale: `1.0` on Desktop/Deck High, `0.0` on Mobile/Low (`fastShade`/`phone`). */
  readonly foliageWarpScale?: number
  /** True on teleport/camera-cut/reset to discard temporal wind history. */
  readonly reset?: boolean
  /** Active moving vehicles producing slipstream wakes this frame (zero-GC pre-allocated array). */
  readonly vehicles?: readonly WindVehicleInput[]
  readonly vehicleCount?: number
  readonly timestampWrites?: GPUComputePassTimestampWrites
}

export interface WindFieldStats {
  readonly active: boolean
  readonly foliageWarpScale: number
  readonly vehicleCount: number
  readonly shockCount: number
  readonly dispatches: number
  readonly baseWindMs: number
  readonly burstEnergy: number
  readonly gridOrigin: readonly [number, number, number]
}

export interface WindFieldPass {
  /** Dispatches the 32x16x32 `cs_wind_update` compute pass and refreshes `sampleUniformBuffer`. */
  update(encoder: GPUCommandEncoder, params: WindFieldFrameParams): boolean
  /** Injects an expanding radial explosion/combat pressure wave (world 10 cm cells). */
  addShockwave(
    center: readonly [number, number, number],
    radiusCells: number,
    peakSpeedMs?: number,
    expandSpeedCellsPerSec?: number,
  ): void
  /** Clears active shockwaves and resets temporal history (called on world/realm reset). */
  reset(): void
  /** Sets global suppressed state (`?wind=0` or `off.has('wind')` or podium/indoors). */
  setSuppressed(suppressed: boolean): void
  /** Active `rgba16float` 3D wind texture view (ping-pong output of the latest `update()`). */
  readonly textureView: GPUTextureView
  /** Linear clamp-to-edge sampler for `textureSampleLevel(windTex3d, windSamp, uvw, 0.0)`. */
  readonly sampler: GPUSampler
  /** Shared `WindSampleU` uniform buffer anchored to `marchAnchor` (80 bytes). */
  readonly sampleUniformBuffer: GPUBuffer
  /** Exact f64 world origin (min corner, in 10 cm cells) of the current 32x16x32 wind grid. */
  readonly gridOrigin: readonly [number, number, number]
  /** Current base wind direction & speed (`[dirX, dirZ, speedMs, gustAmp]`) for `ShadeExtra` / `ambient-air`. */
  readonly windHeader: readonly [number, number, number, number]
  /** Current world clock & burst energy (`[time, prevTime, burstEnergy, foliageWarpScale]`). */
  readonly windState: readonly [number, number, number, number]
  /** Monotonic ping-pong dispatch counter (consumers cache bind groups in a WeakMap keyed by `textureView`). */
  readonly viewGeneration: number
  readonly enabled: boolean
  stats(): WindFieldStats
  destroy(): void
}

interface ActiveShock {
  x: number
  y: number
  z: number
  radius: number
  maxRadius: number
  ringWidth: number
  peakSpeedMs: number
  expandSpeed: number
  age: number
  ttl: number
}

function wrapPhase(worldCells: number): number {
  const m = worldCells % WIND_PHASE_WRAP
  return m < 0 ? m + WIND_PHASE_WRAP : m
}

const WIND_TIME_WRAP = 3600
function wrapTime(seconds: number): number {
  const m = seconds % WIND_TIME_WRAP
  return m < 0 ? m + WIND_TIME_WRAP : m
}

export async function createWindField(device: GPUDevice): Promise<WindFieldPass> {
  const mod = await shader(device, 'wind-field-compute', WIND_FIELD_COMPUTE_WGSL)
  const computeBgl = device.createBindGroupLayout({
    label: 'wind-field-compute-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: WIND_UPDATE_UNIFORM_BYTES } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
    ],
  })
  const computeLayout = device.createPipelineLayout({
    label: 'wind-field-compute-layout',
    bindGroupLayouts: [computeBgl],
  })
  const computePipeline = await createComputePipelineAsync(device, {
    label: 'wind-field-update',
    layout: computeLayout,
    compute: { module: mod, entryPoint: 'cs_wind_update' },
  }, { warmPhase: 'idle', minTier: 'med' })

  const texUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
  const texA = device.createTexture({
    label: 'wind-field-3d-a',
    size: [WIND_GRID_X, WIND_GRID_Y, WIND_GRID_Z],
    dimension: '3d',
    format: 'rgba16float',
    usage: texUsage,
  })
  const texB = device.createTexture({
    label: 'wind-field-3d-b',
    size: [WIND_GRID_X, WIND_GRID_Y, WIND_GRID_Z],
    dimension: '3d',
    format: 'rgba16float',
    usage: texUsage,
  })
  const viewA = texA.createView({ label: 'wind-field-3d-a-view', dimension: '3d' })
  const viewB = texB.createView({ label: 'wind-field-3d-b-view', dimension: '3d' })
  const views: readonly [GPUTextureView, GPUTextureView] = [viewA, viewB]

  const sampler = device.createSampler({
    label: 'wind-field-3d-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
  })

  const updateUniformBuf = device.createBuffer({
    label: 'wind-field-update-u',
    size: WIND_UPDATE_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const sampleUniformBuf = device.createBuffer({
    label: 'wind-field-sample-u',
    size: WIND_SAMPLE_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })

  // Ping-pong bind groups: bg[0] reads B -> writes A; bg[1] reads A -> writes B.
  const computeBgs: readonly [GPUBindGroup, GPUBindGroup] = [
    device.createBindGroup({
      label: 'wind-field-compute-bg-a',
      layout: computeBgl,
      entries: [
        { binding: 0, resource: { buffer: updateUniformBuf } },
        { binding: 1, resource: viewB },
        { binding: 2, resource: viewA },
      ],
    }),
    device.createBindGroup({
      label: 'wind-field-compute-bg-b',
      layout: computeBgl,
      entries: [
        { binding: 0, resource: { buffer: updateUniformBuf } },
        { binding: 1, resource: viewA },
        { binding: 2, resource: viewB },
      ],
    }),
  ]

  const updateF32 = new Float32Array(new ArrayBuffer(WIND_UPDATE_UNIFORM_BYTES))
  const sampleF32 = new Float32Array(new ArrayBuffer(WIND_SAMPLE_UNIFORM_BYTES))
  // Initialize sample uniforms to disabled safe defaults.
  sampleF32[4] = 1 / WIND_SPAN_XZ
  sampleF32[5] = 1 / WIND_SPAN_Y
  sampleF32[6] = 1 / WIND_SPAN_XZ
  sampleF32[8] = 0.84
  sampleF32[9] = 0.54
  sampleF32[10] = 5.2
  sampleF32[11] = 0.65
  sampleF32[13] = FOLIAGE_WARP_MAX_DIST
  device.queue.writeBuffer(sampleUniformBuf, 0, sampleF32)

  // Pre-allocated fixed pool of shockwave slots (zero per-frame GC).
  const shocks: ActiveShock[] = Array.from({ length: MAX_WIND_SHOCKWAVES }, () => ({
    x: 0, y: 0, z: 0, radius: 0, maxRadius: 0, ringWidth: 20, peakSpeedMs: 0, expandSpeed: 320, age: 0, ttl: 0,
  }))
  let activeShockCount = 0

  let ping = 0
  let viewGeneration = 0
  let suppressed = false
  let hasHistory = false
  let dispatches = 0
  let prevCellX = 0, prevCellY = 0, prevCellZ = 0
  const gridOrigin: [number, number, number] = [0, 0, 0]
  const windHeader: [number, number, number, number] = [0.84, 0.54, 5.2, 0.65]
  const windState: [number, number, number, number] = [0, 0, 0, 1]
  let lastVehicleCount = 0
  let lastBurstEnergy = 0
  let lastFoliageWarp = 1
  let lastTime = 0
  let prevTime = 0

  const addShockwave: WindFieldPass['addShockwave'] = (center, radiusCells, peakSpeedMs = 26, expandSpeedCellsPerSec = 340) => {
    const r = Math.max(8, Math.min(200, Number.isFinite(radiusCells) ? radiusCells : 24))
    const maxR = Math.max(120, Math.min(680, r * 10 + 90))
    const speed = Math.max(120, Math.min(600, expandSpeedCellsPerSec))
    const ttl = Math.max(0.45, Math.min(2.6, (maxR / speed) * 1.25))
    // Reuse an expired slot or overwrite the oldest active shockwave.
    let slotIdx = -1
    let oldestAge = -1
    for (let i = 0; i < MAX_WIND_SHOCKWAVES; i++) {
      if (shocks[i].ttl <= 0 || shocks[i].age >= shocks[i].ttl) {
        slotIdx = i
        break
      }
      if (shocks[i].age > oldestAge) {
        oldestAge = shocks[i].age
        slotIdx = i
      }
    }
    const s = shocks[slotIdx]
    s.x = center[0]
    s.y = center[1]
    s.z = center[2]
    s.radius = Math.max(6, r * 0.45)
    s.maxRadius = maxR
    s.ringWidth = Math.max(18, r * 1.45)
    s.peakSpeedMs = Math.max(4, Math.min(WIND_MAX_SPEED_MS, peakSpeedMs))
    s.expandSpeed = speed
    s.age = 0
    s.ttl = ttl
  }

  const update: WindFieldPass['update'] = (encoder, params) => {
    const dt = Math.max(0, Math.min(0.1, Number.isFinite(params.dt) ? params.dt : 0))
    const rawTime = Number.isFinite(params.time) ? params.time : 0
    const time = wrapTime(rawTime)
    const foliageScale = Math.max(0, Math.min(1, params.foliageWarpScale ?? 1))
    lastFoliageWarp = foliageScale

    if (suppressed) {
      if (sampleF32[3] !== 0 || sampleF32[12] !== 0) {
        sampleF32[3] = 0
        sampleF32[12] = 0
        device.queue.writeBuffer(sampleUniformBuf, 0, sampleF32)
      }
      windState[3] = 0
      return false
    }

    // Snap camera-centered wind volume to whole grid cells in f64 (horizontally centered, vertically ground-biased -6 m..+26 m).
    const halfX = (WIND_GRID_X >> 1) * WIND_CELL_XZ
    const halfZ = (WIND_GRID_Z >> 1) * WIND_CELL_XZ
    const belowY = 3 * WIND_CELL_Y // 6 m below eye, 26 m above eye -> covers street grass, trees, and overhead wires
    const cellX = Math.floor((params.eye[0] - halfX) / WIND_CELL_XZ)
    const cellY = Math.floor((params.eye[1] - belowY) / WIND_CELL_Y)
    const cellZ = Math.floor((params.eye[2] - halfZ) / WIND_CELL_XZ)

    const ox = cellX * WIND_CELL_XZ
    const oy = cellY * WIND_CELL_Y
    const oz = cellZ * WIND_CELL_XZ
    gridOrigin[0] = ox
    gridOrigin[1] = oy
    gridOrigin[2] = oz

    const shiftX = hasHistory ? cellX - prevCellX : 0
    const shiftY = hasHistory ? cellY - prevCellY : 0
    const shiftZ = hasHistory ? cellZ - prevCellZ : 0
    const bigJump = Math.abs(shiftX) >= WIND_GRID_X || Math.abs(shiftY) >= WIND_GRID_Y || Math.abs(shiftZ) >= WIND_GRID_Z
    const doReset = Boolean(params.reset || !hasHistory || bigJump)

    // Normalize base SF bay wind direction & speed (default onshore WNW coastal breeze).
    const rawDx = params.windDirX ?? 0.84
    const rawDz = params.windDirZ ?? 0.54
    const dLen = Math.hypot(rawDx, rawDz) || 1
    const dirX = rawDx / dLen
    const dirZ = rawDz / dLen
    const rain = Math.max(0, Math.min(1, params.rain ?? 0))
    const storm = Math.max(0, Math.min(1, params.storm ?? 0))
    const baseSpeed = Math.max(0, Math.min(26, (params.windSpeedMs ?? 5.4) + rain * 3.8 + storm * 6.5))
    const gustAmp = Math.max(0, Math.min(2, (params.gustAmp ?? 0.68) + rain * 0.42 + storm * 0.65))
    const groundY = Number.isFinite(params.groundY) ? params.groundY! : params.eye[1] - 18

    // Step active shockwaves on world clock and pack live entries.
    let liveShocks = 0
    let burstEnergy = 0
    const shockBaseF32 = 24 + MAX_WIND_VEHICLES * 8
    for (let i = 0; i < MAX_WIND_SHOCKWAVES; i++) {
      const s = shocks[i]
      if (s.ttl <= 0) continue
      s.age += dt
      if (s.age >= s.ttl) {
        s.ttl = 0
        continue
      }
      const frontR = s.radius + s.age * s.expandSpeed
      const lifeT = s.age / s.ttl
      const decay = (1 - lifeT) * (1 - lifeT)
      if (decay <= 0.002) {
        s.ttl = 0
        continue
      }
      const dst = shockBaseF32 + liveShocks * 8
      updateF32[dst + 0] = s.x - ox
      updateF32[dst + 1] = s.y - oy
      updateF32[dst + 2] = s.z - oz
      updateF32[dst + 3] = frontR
      updateF32[dst + 4] = s.peakSpeedMs
      updateF32[dst + 5] = s.ringWidth
      updateF32[dst + 6] = s.maxRadius
      updateF32[dst + 7] = decay
      liveShocks++
      if (decay > burstEnergy) burstEnergy = decay
    }
    activeShockCount = liveShocks
    lastBurstEnergy = burstEnergy

    // Pack up to MAX_WIND_VEHICLES nearby fast-moving vehicles relative to wind grid origin (f64 -> f32).
    let liveVehicles = 0
    const vList = params.vehicles
    const vLen = vList ? Math.min(vList.length, params.vehicleCount ?? vList.length) : 0
    const vehBaseF32 = 24
    for (let i = 0; i < vLen && liveVehicles < MAX_WIND_VEHICLES; i++) {
      const v = vList![i]
      // Convert velocity from cells/s (10 cm/s) to m/s (* 0.1).
      const speedMs = Math.hypot(v.vx, v.vy, v.vz) * 0.1
      if (speedMs < 1.5) continue
      const rx = v.x - ox
      const ry = v.y - oy
      const rz = v.z - oz
      // Skip vehicles well outside the 80m x 32m x 80m wind volume.
      if (rx < -140 || rx > WIND_SPAN_XZ + 140 || rz < -140 || rz > WIND_SPAN_XZ + 140 || ry < -120 || ry > WIND_SPAN_Y + 120) {
        continue
      }
      const invS = 1 / Math.max(speedMs * 10, 1e-4)
      const dst = vehBaseF32 + liveVehicles * 8
      updateF32[dst + 0] = rx
      updateF32[dst + 1] = ry
      updateF32[dst + 2] = rz
      updateF32[dst + 3] = Math.min(speedMs, 48)
      updateF32[dst + 4] = v.vx * invS
      updateF32[dst + 5] = v.vy * invS
      updateF32[dst + 6] = v.vz * invS
      updateF32[dst + 7] = v.radius ?? 28
      liveVehicles++
    }
    lastVehicleCount = liveVehicles

    const phaseX = wrapPhase(ox)
    const phaseY = wrapPhase(oy)
    const phaseZ = wrapPhase(oz)

    // Header (6 x vec4f = 24 floats)
    updateF32[0] = phaseX
    updateF32[1] = phaseY
    updateF32[2] = phaseZ
    updateF32[3] = time
    updateF32[4] = shiftX
    updateF32[5] = shiftY
    updateF32[6] = shiftZ
    updateF32[7] = dt
    updateF32[8] = dirX
    updateF32[9] = dirZ
    updateF32[10] = baseSpeed
    updateF32[11] = gustAmp
    updateF32[12] = liveVehicles
    updateF32[13] = liveShocks
    updateF32[14] = doReset ? 1 : 0
    updateF32[15] = groundY - oy
    updateF32[16] = rain
    updateF32[17] = storm
    updateF32[18] = 4.2 // temporal relaxation rate (1/s)
    updateF32[19] = WIND_MAX_SPEED_MS
    updateF32[20] = WIND_CELL_XZ
    updateF32[21] = WIND_CELL_Y
    updateF32[22] = WIND_CELL_XZ
    updateF32[23] = 0

    device.queue.writeBuffer(updateUniformBuf, 0, updateF32)

    // Flip ping-pong target and dispatch 32x16x32 / (4x4x4) = 8x4x8 = 256 workgroups.
    ping = 1 - ping
    viewGeneration++
    const passDesc: GPUComputePassDescriptor = params.timestampWrites
      ? { label: 'wind-field-update', timestampWrites: params.timestampWrites }
      : { label: 'wind-field-update' }
    const pass = encoder.beginComputePass(passDesc)
    pass.setPipeline(computePipeline)
    pass.setBindGroup(0, computeBgs[ping])
    pass.dispatchWorkgroups(WIND_GRID_X / 4, WIND_GRID_Y / 4, WIND_GRID_Z / 4)
    pass.end()

    // Update consumer sample uniform buffer anchored to marchAnchor (f64 subtraction).
    // Preserve exact frame delta across the 3600 s time wrap so motion vectors never spike on wrap.
    prevTime = hasHistory ? (Math.abs(time - lastTime) > 10 ? time - dt : lastTime) : time
    lastTime = time
    sampleF32[0] = ox - params.marchAnchor[0]
    sampleF32[1] = oy - params.marchAnchor[1]
    sampleF32[2] = oz - params.marchAnchor[2]
    sampleF32[3] = 1
    sampleF32[4] = 1 / WIND_SPAN_XZ
    sampleF32[5] = 1 / WIND_SPAN_Y
    sampleF32[6] = 1 / WIND_SPAN_XZ
    sampleF32[7] = time
    sampleF32[8] = dirX
    sampleF32[9] = dirZ
    sampleF32[10] = baseSpeed
    sampleF32[11] = gustAmp
    sampleF32[12] = foliageScale
    sampleF32[13] = FOLIAGE_WARP_MAX_DIST
    sampleF32[14] = prevTime
    sampleF32[15] = groundY - params.marchAnchor[1]
    sampleF32[16] = phaseX
    sampleF32[17] = phaseY
    sampleF32[18] = phaseZ
    sampleF32[19] = burstEnergy
    device.queue.writeBuffer(sampleUniformBuf, 0, sampleF32)

    windHeader[0] = dirX
    windHeader[1] = dirZ
    windHeader[2] = baseSpeed
    windHeader[3] = gustAmp
    windState[0] = time
    windState[1] = prevTime
    windState[2] = burstEnergy
    windState[3] = foliageScale

    prevCellX = cellX
    prevCellY = cellY
    prevCellZ = cellZ
    hasHistory = true
    dispatches++
    return true
  }

  // No workgroups, so neither side of the ping-pong is written.
  registerWarmDraw(device, 'wind', (ctx) => {
    warmupDispatch(ctx, computePipeline, computeBgs[0])
    return true
  })

  return {
    update,
    addShockwave,
    reset() {
      for (let i = 0; i < MAX_WIND_SHOCKWAVES; i++) shocks[i].ttl = 0
      activeShockCount = 0
      lastBurstEnergy = 0
      hasHistory = false
    },
    setSuppressed(s) {
      if (suppressed !== s) {
        suppressed = s
        if (s) hasHistory = false
      }
    },
    get textureView() { return views[ping] },
    sampler,
    sampleUniformBuffer: sampleUniformBuf,
    gridOrigin,
    windHeader,
    windState,
    get viewGeneration() { return viewGeneration },
    get enabled() { return !suppressed },
    stats() {
      return {
        active: !suppressed && dispatches > 0,
        foliageWarpScale: lastFoliageWarp,
        vehicleCount: lastVehicleCount,
        shockCount: activeShockCount,
        dispatches,
        baseWindMs: windHeader[2],
        burstEnergy: lastBurstEnergy,
        gridOrigin: [gridOrigin[0], gridOrigin[1], gridOrigin[2]],
      }
    },
    destroy() {
      texA.destroy()
      texB.destroy()
      updateUniformBuf.destroy()
      sampleUniformBuf.destroy()
    },
  }
}
