// Vehicle-agnostic per-car crash-grid 3D texture bridge for sculpted cars (#2179).
// Reuses `crash-field.ts` (`buildCrashField`, `showCrashGrid`, `hideCrashGrid`) and
// `vehicle-damage-map.ts` (`glbMetersToCrashFineCell`, `glbMetersDeltaToCrashFineCell`) with
// zero duplicated crash-field math. Manages per-`DeformState` `rgba16float` 3D textures,
// 1-frame `prevCrashGrid` snapshots for W1.3b TAA velocity, a shared 1x1x1 zero-displacement
// fallback texture + linear clamp sampler for intact instanced draws, and the 16-float
// `SculptedCrashMeta` GPU metadata contract.
import {
  buildCrashField,
  crashFieldStatus,
  crashSettings,
  crashSettingsRevision,
  hideCrashGrid,
  showCrashGrid,
  type CrashGridShown,
  type DeformState,
} from './crash-field.ts'
import { FINE_LOOK_PER } from './hero-limits.mjs'
import type { HuskCarPose } from './husk-car.ts'
import type { Vec3 } from './sculpted-car-manifest.ts'
import {
  glbMetersDeltaToCrashFineCell,
  glbMetersToCrashFineCell,
  type SculptedScaleFitInput,
} from './vehicle-damage-map.ts'

/** Default frame pacing gap between subsequent revision rebuilds for one car (repairEpoch/settings bypass). */
export const DEFAULT_CRASH_REBUILD_GAP = 4

/** Default unseen-frame TTL before an idle per-car 3D crash-grid texture is evicted and destroyed. */
export const DEFAULT_CRASH_KEEP_FRAMES = 600

/**
 * Frozen 16-float (64-byte, 16-byte aligned) GPU storage layout matching WGSL `struct SculptedCrashMeta`
 * in `vehicle-pbr-compose.ts` (`@group(0) @binding(24)` in color, `@group(1) @binding(5)` in shadow).
 */
export const SCULPTED_CRASH_META_LAYOUT = Object.freeze({
  /** `vec4f(crashOrigin.x, crashOrigin.y, crashOrigin.z, crashScale)` — fine-cell origin & fine cells per GLB meter. */
  ORIGIN_SCALE_OFFSET: 0,
  /** `vec4f(crashDims.x, crashDims.y, crashDims.z, crashTexel)` — 3D texture dims in texels & texel pitch in fine cells. */
  DIMS_TEXEL_OFFSET: 4,
  /** `vec4f(hasDamage, detail, prevDiffers, scuff)` — active flag, desktop detail flag, TAA prev-grid flag, scuff scalar;
   * a burnt-out wreck, scuffed all over, says 1 plus how burnt it is there (#2590). */
  FLAGS_OFFSET: 8,
  /** `vec4f(prevDims.x, prevDims.y, prevDims.z, prevTexel)` — previous-frame `prevCrashGrid` dims & texel pitch. */
  PREV_DIMS_TEXEL_OFFSET: 12,
  /** Total float32 words per instance (4 x vec4f = 16 floats = 64 bytes). */
  TOTAL_WORDS: 16,
})

/** Per-instance float32 stride of `SculptedCrashMeta` (`16` floats = `64` bytes). */
export const SCULPTED_CRASH_META_WORDS = SCULPTED_CRASH_META_LAYOUT.TOTAL_WORDS

const FALLBACK_DIMS: readonly [number, number, number] = Object.freeze([1, 1, 1])
const ZERO_VEC3: Vec3 = Object.freeze([0, 0, 0])
const UNIT_X: Vec3 = Object.freeze([1, 0, 0])
const MISSING_CORE_MSG = 'core.wasm has no crash_field exports'

export interface SculptedCrashTransform {
  /** Fine-cell coordinate of authored GLB meter origin `[0, 0, 0]` (`glbMetersToCrashFineCell`). */
  readonly crashOrigin: readonly [number, number, number]
  /** Fine cells per authored GLB meter (`cellsPerMeter * per`, from `glbMetersDeltaToCrashFineCell`). */
  readonly crashScale: number
  /** Fine cells per 10 cm coarse body cell (`DeformState.per`, falling back to `FINE_LOOK_PER`). */
  readonly per: number
}

export interface SculptedCrashPrevSnapshot {
  /** Previous-frame 3D `rgba16float` crash-grid view (1x1x1 zero fallback on first impact, prior texture on rebuild frame, `view` when steady). */
  readonly prevView: GPUTextureView
  /** Previous-frame 3D texture dimensions `[nx, ny, nz]`. */
  readonly prevDims: readonly [number, number, number]
  /** Previous-frame fine cells per texel. */
  readonly prevTexel: number
  /** True on the single frame a car's crash grid was created or rebuilt (signals W1.3b TAA velocity to sample `prevCrashGrid`). */
  readonly prevDiffers: boolean
  /** Frame counter when the current crash grid was uploaded. */
  readonly changedFrame: number
}

export interface SculptedCrashBinding extends SculptedCrashPrevSnapshot {
  /** Active per-car 3D `rgba16float` crash-grid texture view (`dims[0] > 1`). */
  readonly view: GPUTextureView
  /** Active 3D texture dimensions `[nx, ny, nz]`. */
  readonly dims: readonly [number, number, number]
  /** Fine cells per texel (`per * (halfRes ? 2 : 1)`). */
  readonly texel: number
  /** `DeformState.revision` baked into `view`. */
  readonly revision: number
  /** `DeformState.repairEpoch` baked into `view`. */
  readonly repairEpoch: number
  /** Fine cells per 10 cm coarse body cell (`DeformState.per`). */
  readonly per: number
  /** Clamped scuff scalar `[0, 1]` from `DeformState.scuff`. */
  readonly scuff: number
  /** How burnt out it is `[0, 1]`, from `DeformState.burnt`; left out on a car that lives (#2590). */
  readonly burnt?: number
  /** Desktop wrinkle/scratch detail flag (`crashSettings().detail`). */
  readonly detail: boolean
  /** CPU grid mirror registered via `showCrashGrid`. */
  readonly cpu: CrashGridShown
}

export interface VehicleDamageBridgeOptions {
  /** Minimum frames between subsequent revision rebuilds of one car (default `4`; `repairEpoch` and settings bypass). */
  readonly rebuildGap?: number
  /** Unseen frames before an idle per-car crash-grid texture is evicted and destroyed (default `600`). */
  readonly keepFrames?: number
}

export interface VehicleDamageBridgeStats {
  readonly cachedEntries: number
  readonly activeTextures: number
  readonly prevTextures: number
  readonly pendingDestroyTextures: number
  readonly createdTextures: number
  readonly destroyedTextures: number
  readonly rebuilds: number
  readonly cacheHits: number
  readonly evictions: number
  readonly repairsCleared: number
  readonly destroyed: boolean
}

export interface VehicleDamageBridge {
  /** Shared 1x1x1 zero-displacement `rgba16float` 3D texture view bound on intact instanced draws. */
  readonly fallbackView: GPUTextureView
  /** Shared linear clamp-to-edge 3D sampler for `crashGrid` and `prevCrashGrid`. */
  readonly sampler: GPUSampler
  /** Monotonic frame counter advanced once per rendered frame via `beginFrame()`. */
  readonly frame: number
  /** Advances the frame counter, retires 1-frame-old `prevCrashGrid` snapshots, and sweeps repaired/expired entries. */
  beginFrame(): void
  /**
   * Acquires or rebuilds the per-car 3D `rgba16float` crash-grid binding for `state`.
   * Returns `null` when intact (`!state || state.impactCount === 0`) or when `core.wasm` refuses the build.
   * Immediately evicts and destroys cached textures when a previously damaged `state` is repaired (`impactCount === 0`).
   */
  acquire(state: DeformState | undefined, allowRebuild?: boolean): SculptedCrashBinding | null
  /** Read-only previous-frame snapshot hook for W1.3b TAA velocity inspection. */
  snapshotFor(state: DeformState | undefined): SculptedCrashPrevSnapshot | null
  /** Explicitly releases and destroys cached textures for one `DeformState`. */
  release(state: DeformState): boolean
  /** Sweeps repaired (`impactCount === 0`) and unseen-past-`keepFrames` entries, destroying their GPU textures. */
  sweep(): number
  /** Live cache and GPU texture lifecycle telemetry for diagnostics and leak checks. */
  stats(): VehicleDamageBridgeStats
  /** Destroys every cached texture, any deferred retirements, and the shared 1x1x1 fallback texture. */
  destroy(): void
}

interface CacheEntry {
  texture: GPUTexture | null
  view: GPUTextureView | null
  dims: readonly [number, number, number] | null
  texel: number
  prevTexture: GPUTexture | null
  prevView: GPUTextureView
  prevDims: readonly [number, number, number]
  prevTexel: number
  prevDiffers: boolean
  changedFrame: number
  revision: number
  repairEpoch: number
  settingsRev: number
  builtFrame: number
  lastSeen: number
  cpu: CrashGridShown | null
}

const isPositiveVec3 = (v: ArrayLike<number> | undefined | null): v is Vec3 =>
  Boolean(v && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]) && v[0] > 0 && v[1] > 0 && v[2] > 0)

const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0)

/**
 * Extracts a car's `DeformState` from `car.hide` (preferring an actively impacted state with `impactCount > 0`,
 * and otherwise returning a repaired `DeformState` if present so the cache can evict its GPU texture immediately).
 */
export function extractCarDeformState(car: Pick<HuskCarPose, 'hide'>): DeformState | undefined {
  let repaired: DeformState | undefined
  const hide = car.hide
  for (let i = 0; i < hide.length; i++) {
    const d = hide[i]?.deform
    if (!d) continue
    if (d.impactCount > 0) return d
    if (!repaired) repaired = d
  }
  return repaired
}

/** True when `state` carries at least one recorded crash impact (`impactCount > 0`). */
export function isCarCrashDamaged(state: DeformState | undefined): boolean {
  return Boolean(state && state.impactCount > 0)
}

/**
 * Computes the exact affine GLB-meter -> fine-cell crash-field transform `(crashOrigin, crashScale)`
 * directly from `glbMetersToCrashFineCell` & `glbMetersDeltaToCrashFineCell` (`vehicle-damage-map.ts`)
 * so GPU vertex deformation stays bit-aligned with CPU impact recording across every sculpted vehicle.
 */
export function computeSculptedCrashTransform(
  scaleFit: SculptedScaleFitInput,
  carSize: Vec3 | undefined | null,
  state?: Pick<DeformState, 'per' | 'fineSize'> | null,
  low: Vec3 = ZERO_VEC3,
): SculptedCrashTransform | null {
  const per = state && Number.isFinite(state.per) && state.per > 0 ? state.per : FINE_LOOK_PER
  let coarseSize: Vec3 | null = null
  if (isPositiveVec3(carSize)) {
    coarseSize = carSize
  } else if (state && isPositiveVec3(state.fineSize)) {
    coarseSize = [state.fineSize[0] / per, state.fineSize[1] / per, state.fineSize[2] / per]
  }
  if (!coarseSize) return null
  try {
    const crashOrigin = glbMetersToCrashFineCell(ZERO_VEC3, scaleFit, coarseSize, per, low)
    const unitDelta = glbMetersDeltaToCrashFineCell(UNIT_X, scaleFit, per)
    const crashScale = unitDelta[0]
    if (
      !Number.isFinite(crashOrigin[0]) ||
      !Number.isFinite(crashOrigin[1]) ||
      !Number.isFinite(crashOrigin[2]) ||
      !Number.isFinite(crashScale) ||
      !(crashScale > 0)
    ) {
      return null
    }
    return { crashOrigin, crashScale, per }
  } catch {
    return null
  }
}

/** Zeroes one 16-float `SculptedCrashMeta` record (`hasDamage = 0`) for an intact car instance. */
export function writeIntactCrashMeta(out: Float32Array, offset: number): void {
  out.fill(0, offset, offset + SCULPTED_CRASH_META_WORDS)
}

/**
 * Packs one active damaged car's 16-float `SculptedCrashMeta` record into `out[offset..offset+16)`.
 * Optional `prevDiffersOverride` lets callers suppress `prevDiffers` (e.g. on camera cut or first
 * sight of an already-dented car without prior-frame TAA history) with zero allocations.
 * Returns `false` (and writes intact zeros) if `binding` or `transform` carries invalid/non-positive dimensions.
 */
export function writeSculptedCrashMeta(
  out: Float32Array,
  offset: number,
  binding: Pick<SculptedCrashBinding, 'dims' | 'texel' | 'detail' | 'scuff' | 'burnt' | 'prevDims' | 'prevTexel' | 'prevDiffers'>,
  transform: SculptedCrashTransform | null,
  prevDiffersOverride?: boolean,
): boolean {
  if (
    !transform ||
    !(transform.crashScale > 0) ||
    !Number.isFinite(transform.crashScale) ||
    !(binding.dims[0] > 1 && binding.dims[1] > 0 && binding.dims[2] > 0) ||
    !(binding.texel > 0) ||
    !Number.isFinite(binding.texel)
  ) {
    writeIntactCrashMeta(out, offset)
    return false
  }
  const L = SCULPTED_CRASH_META_LAYOUT
  const prevDiffers = prevDiffersOverride !== undefined ? prevDiffersOverride : binding.prevDiffers
  out[offset + L.ORIGIN_SCALE_OFFSET + 0] = transform.crashOrigin[0]
  out[offset + L.ORIGIN_SCALE_OFFSET + 1] = transform.crashOrigin[1]
  out[offset + L.ORIGIN_SCALE_OFFSET + 2] = transform.crashOrigin[2]
  out[offset + L.ORIGIN_SCALE_OFFSET + 3] = transform.crashScale

  out[offset + L.DIMS_TEXEL_OFFSET + 0] = binding.dims[0]
  out[offset + L.DIMS_TEXEL_OFFSET + 1] = binding.dims[1]
  out[offset + L.DIMS_TEXEL_OFFSET + 2] = binding.dims[2]
  out[offset + L.DIMS_TEXEL_OFFSET + 3] = binding.texel

  out[offset + L.FLAGS_OFFSET + 0] = 1
  out[offset + L.FLAGS_OFFSET + 1] = binding.detail ? 1 : 0
  out[offset + L.FLAGS_OFFSET + 2] = prevDiffers ? 1 : 0
  out[offset + L.FLAGS_OFFSET + 3] = binding.burnt ? 1 + clamp01(binding.burnt) : clamp01(binding.scuff)

  const prevDims = prevDiffers ? binding.prevDims : binding.dims
  const prevTexel = prevDiffers ? binding.prevTexel : binding.texel
  out[offset + L.PREV_DIMS_TEXEL_OFFSET + 0] = prevDims[0]
  out[offset + L.PREV_DIMS_TEXEL_OFFSET + 1] = prevDims[1]
  out[offset + L.PREV_DIMS_TEXEL_OFFSET + 2] = prevDims[2]
  out[offset + L.PREV_DIMS_TEXEL_OFFSET + 3] = prevTexel > 0 && Number.isFinite(prevTexel) ? prevTexel : 1
  return true
}

/**
 * Creates the per-device sculpted-car crash-grid 3D texture cache and shared 1x1x1 intact fallback.
 * Owns GPU texture allocation, upload via `buildCrashField`, CPU sync via `showCrashGrid`/`hideCrashGrid`,
 * 1-frame `prevCrashGrid` retention for W1.3b TAA velocity, and leak-free retirement on repair, eviction, or teardown.
 */
export function createVehicleDamageBridge(
  device: GPUDevice,
  opts: VehicleDamageBridgeOptions = {},
): VehicleDamageBridge {
  const rebuildGap = typeof opts.rebuildGap === 'number' && Number.isFinite(opts.rebuildGap)
    ? Math.max(0, Math.floor(opts.rebuildGap))
    : DEFAULT_CRASH_REBUILD_GAP
  const keepFrames = typeof opts.keepFrames === 'number' && Number.isFinite(opts.keepFrames)
    ? Math.max(1, Math.floor(opts.keepFrames))
    : DEFAULT_CRASH_KEEP_FRAMES

  const fallbackTexture = device.createTexture({
    label: 'sculpted-crash-fallback-1x1x1',
    size: [1, 1, 1],
    dimension: '3d',
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  const zeroTexel = new Uint16Array(new ArrayBuffer(8))
  device.queue.writeTexture(
    { texture: fallbackTexture },
    zeroTexel,
    { bytesPerRow: 8, rowsPerImage: 1 },
    [1, 1, 1],
  )
  const fallbackView = fallbackTexture.createView({ dimension: '3d' })
  const sampler = device.createSampler({
    label: 'sculpted-crash-sampler',
    minFilter: 'linear',
    magFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
  })

  const cache = new Map<DeformState, CacheEntry>()
  const pendingRetire = new Set<GPUTexture>()
  let frame = 0
  let destroyed = false
  let createdTextures = 1 // includes shared 1x1x1 fallback texture
  let destroyedTextures = 0
  let rebuilds = 0
  let cacheHits = 0
  let evictions = 0
  let repairsCleared = 0

  const retireTexture = (tex: GPUTexture | null, immediate = false): void => {
    if (!tex) return
    if (immediate || destroyed) {
      pendingRetire.delete(tex)
      tex.destroy()
      destroyedTextures++
      return
    }
    if (pendingRetire.has(tex)) return
    pendingRetire.add(tex)
    const finish = () => {
      if (!pendingRetire.delete(tex)) return
      tex.destroy()
      destroyedTextures++
    }
    void device.queue.onSubmittedWorkDone().then(finish, finish)
  }

  const releaseEntry = (state: DeformState, entry: CacheEntry, immediate = false): void => {
    const prevTex = entry.prevTexture
    const curTex = entry.texture
    entry.prevTexture = null
    entry.texture = null
    entry.view = null
    if (prevTex && prevTex !== curTex) retireTexture(prevTex, immediate)
    if (curTex) retireTexture(curTex, immediate)
    hideCrashGrid(state, entry.cpu)
    entry.cpu = null
    cache.delete(state)
  }

  const toBinding = (state: DeformState, entry: CacheEntry): SculptedCrashBinding | null => {
    if (!entry.view || !entry.dims || !entry.cpu || entry.dims[0] <= 1) return null
    return {
      view: entry.view,
      dims: entry.dims,
      texel: entry.texel,
      prevView: entry.prevView,
      prevDims: entry.prevDims,
      prevTexel: entry.prevTexel,
      prevDiffers: entry.prevDiffers,
      changedFrame: entry.changedFrame,
      revision: entry.revision,
      repairEpoch: entry.repairEpoch,
      per: state.per > 0 && Number.isFinite(state.per) ? state.per : FINE_LOOK_PER,
      scuff: clamp01(state.scuff),
      ...(state.burnt ? { burnt: clamp01(state.burnt) } : {}),
      detail: crashSettings().detail,
      cpu: entry.cpu,
    }
  }

  function sweep(): number {
    if (destroyed) return 0
    let removed = 0
    for (const [state, entry] of cache) {
      if (state.impactCount <= 0) {
        releaseEntry(state, entry, false)
        repairsCleared++
        removed++
      } else if (frame - entry.lastSeen > keepFrames) {
        releaseEntry(state, entry, false)
        evictions++
        removed++
      }
    }
    return removed
  }

  function beginFrame(): void {
    if (destroyed) return
    frame++
    for (const entry of cache.values()) {
      if (entry.changedFrame < frame && entry.prevDiffers) {
        if (entry.prevTexture && entry.prevTexture !== entry.texture) {
          retireTexture(entry.prevTexture, false)
        }
        entry.prevTexture = null
        entry.prevView = entry.view ?? fallbackView
        entry.prevDims = entry.dims ?? FALLBACK_DIMS
        entry.prevTexel = entry.texel > 0 ? entry.texel : 1
        entry.prevDiffers = false
      }
    }
    sweep()
  }

  function release(state: DeformState): boolean {
    const entry = cache.get(state)
    if (!entry) return false
    const repaired = state.impactCount <= 0
    releaseEntry(state, entry, destroyed)
    if (repaired) repairsCleared++
    else evictions++
    return true
  }

  function acquire(state: DeformState | undefined, allowRebuild = true): SculptedCrashBinding | null {
    if (destroyed || !state) return null
    if (state.impactCount <= 0) {
      const stale = cache.get(state)
      if (stale) {
        releaseEntry(state, stale, false)
        repairsCleared++
      }
      return null
    }

    let entry = cache.get(state)
    const settingsRev = crashSettingsRevision()
    const repEpoch = state.repairEpoch ?? 0
    const epochChanged = !entry || entry.repairEpoch !== repEpoch
    const settingsChanged = !entry || entry.settingsRev !== settingsRev
    const revChanged = !entry || entry.revision !== state.revision
    const needsRebuild =
      !entry ||
      epochChanged ||
      settingsChanged ||
      (revChanged && frame - entry.builtFrame >= rebuildGap)

    if (needsRebuild && allowRebuild) {
      const built = buildCrashField(state, crashSettings().halfRes)
      const validBuild = Boolean(
        built &&
          built.dims[0] > 1 &&
          built.dims[1] > 0 &&
          built.dims[2] > 0 &&
          built.texel > 0 &&
          Number.isFinite(built.texel),
      )

      if (built && validBuild) {
        const dims: readonly [number, number, number] = [built.dims[0], built.dims[1], built.dims[2]]
        const newTex = device.createTexture({
          label: `sculpted-crash-${dims[0]}x${dims[1]}x${dims[2]}`,
          size: [...dims],
          dimension: '3d',
          format: 'rgba16float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        })
        createdTextures++
        const newView = newTex.createView({ dimension: '3d' })
        device.queue.writeTexture(
          { texture: newTex },
          built.view,
          { bytesPerRow: dims[0] * 8, rowsPerImage: dims[1] },
          dims,
        )
        const cpu = showCrashGrid(state, built)
        rebuilds++

        // Preserve prior frame's texture as `prevCrashGrid` for W1.3b TAA velocity on this 1 rebuild frame
        // (unless repairEpoch changed, in which case prior damage no longer fits and falls back to 1x1x1 zero).
        let prevTexture: GPUTexture | null = null
        let prevView: GPUTextureView = fallbackView
        let prevDims: readonly [number, number, number] = FALLBACK_DIMS
        let prevTexel = 1
        if (entry) {
          if (entry.prevTexture && entry.prevTexture !== entry.texture) {
            retireTexture(entry.prevTexture, false)
          }
          if (!epochChanged && entry.texture && entry.view && entry.dims) {
            prevTexture = entry.texture
            prevView = entry.view
            prevDims = entry.dims
            prevTexel = entry.texel
          } else if (entry.texture) {
            retireTexture(entry.texture, false)
          }
        }

        entry = {
          texture: newTex,
          view: newView,
          dims,
          texel: built.texel,
          prevTexture,
          prevView,
          prevDims,
          prevTexel,
          prevDiffers: true,
          changedFrame: frame,
          revision: state.revision,
          repairEpoch: repEpoch,
          settingsRev,
          builtFrame: frame,
          lastSeen: frame,
          cpu,
        }
        cache.set(state, entry)
      } else if (entry?.texture && entry.view && entry.dims && !epochChanged) {
        // Core refused a subsequent rebuild under the same repairEpoch: preserve last valid deformation.
        entry.revision = state.revision
        entry.settingsRev = settingsRev
        entry.builtFrame = frame
        entry.lastSeen = frame
      } else {
        if (entry) releaseEntry(state, entry, false)
        const reason = crashFieldStatus().last?.failed ?? null
        if (reason === MISSING_CORE_MSG) {
          // Transient missing core.wasm registration: do not cache failure so registering core later recovers immediately.
          return null
        }
        entry = {
          texture: null,
          view: null,
          dims: null,
          texel: 1,
          prevTexture: null,
          prevView: fallbackView,
          prevDims: FALLBACK_DIMS,
          prevTexel: 1,
          prevDiffers: false,
          changedFrame: frame,
          revision: state.revision,
          repairEpoch: repEpoch,
          settingsRev,
          builtFrame: frame,
          lastSeen: frame,
          cpu: null,
        }
        cache.set(state, entry)
      }
    } else if (entry) {
      cacheHits++
    }

    if (!entry) return null
    entry.lastSeen = frame
    // Never return an outdated grid from an earlier repairEpoch whose rebuild was disallowed.
    if (entry.repairEpoch !== repEpoch) return null
    return toBinding(state, entry)
  }

  function snapshotFor(state: DeformState | undefined): SculptedCrashPrevSnapshot | null {
    if (destroyed || !state) return null
    const entry = cache.get(state)
    if (!entry || !entry.view || !entry.dims || entry.dims[0] <= 1) return null
    return {
      prevView: entry.prevView,
      prevDims: entry.prevDims,
      prevTexel: entry.prevTexel,
      prevDiffers: entry.prevDiffers,
      changedFrame: entry.changedFrame,
    }
  }

  function stats(): VehicleDamageBridgeStats {
    let activeTextures = 0
    let prevTextures = 0
    for (const entry of cache.values()) {
      if (entry.texture) activeTextures++
      if (entry.prevTexture && entry.prevTexture !== entry.texture) prevTextures++
    }
    return {
      cachedEntries: cache.size,
      activeTextures,
      prevTextures,
      pendingDestroyTextures: pendingRetire.size,
      createdTextures,
      destroyedTextures,
      rebuilds,
      cacheHits,
      evictions,
      repairsCleared,
      destroyed,
    }
  }

  function destroy(): void {
    if (destroyed) return
    destroyed = true
    for (const [state, entry] of [...cache.entries()]) {
      releaseEntry(state, entry, true)
    }
    for (const tex of [...pendingRetire]) {
      pendingRetire.delete(tex)
      tex.destroy()
      destroyedTextures++
    }
    fallbackTexture.destroy()
    destroyedTextures++
  }

  return {
    fallbackView,
    sampler,
    get frame() { return frame },
    beginFrame,
    acquire,
    snapshotFor,
    release,
    sweep,
    stats,
    destroy,
  }
}
