// Opaque scene-color snapshot copy manager for vehicle glass screen-space refraction (#2181, Wave 2 · W2.1a).
//
// Owns:
//   - Quality-tier gating (`med` | `high` | `ultra` enabled; `min` | `low` skipped at 0 copy cost & 0 full-res VRAM).
//   - Grow/resize/format-change lifecycle of the read-only `TEXTURE_BINDING | COPY_DST` snapshot texture.
//   - Persistent 1×1 `rgba16float` fallback texture view + linear clamp-to-edge sampler so shaders sampling
//     `@group(1) @binding(7..8)` never bind a null/destroyed view or alias the active `RENDER_ATTACHMENT` color target.
//   - Zero steady-state per-frame heap allocations (`prepare` and `copyFrom` reuse scratch descriptors).
import type { QualityTier } from './perf-mode.ts'

export type VehicleGlassRefractionTier = QualityTier | 'low'

/**
 * Returns true when vehicle glass screen-space refraction should snapshot the opaque scene color.
 * Enabled on `med`, `high`, and `ultra`; disabled on `min` / `low` (zero copy cost on iGPU / low-end)
 * or when explicitly turned off via `off` (`glassRefraction` / `sceneColorCopy`).
 */
export function isVehicleGlassRefractionEnabled(
  tier: VehicleGlassRefractionTier | string | undefined,
  off?: ReadonlySet<string>,
  phone = false,
): boolean {
  if (off && (off.has('glassRefraction') || off.has('sceneColorCopy'))) return false
  // Phone `med` skips full-screen scene-color refraction copies to save ~5 MB VRAM and avoid splitting the
  // shared TBDR overlay render pass on bandwidth-constrained mobile GPUs (#2641).
  if (phone && tier === 'med') return false
  return tier === 'med' || tier === 'high' || tier === 'ultra'
}

/** Per-frame read-only snapshot state exposed to `HuskWorld` / `HuskStreetInput` for vehicle glass shaders. */
export interface SceneColorSnapshot {
  /** Active read-only scene-color view (full-res snapshot when enabled, else 1×1 fallback). */
  readonly view: GPUTextureView
  /** Persistent 1×1 fallback texture view used when refraction is disabled. */
  readonly fallbackView: GPUTextureView
  /** Linear clamp-to-edge sampler for sampling `view`. */
  readonly sampler: GPUSampler
  /** True when `view` is a full-res snapshot ready for this frame's opaque copy. */
  readonly enabled: boolean
  /** Active viewport dimensions copied into `view` (`[1, 1]` when disabled). */
  readonly width: number
  readonly height: number
  /** Backing GPU texture dimensions (`[1, 1]` when disabled). */
  readonly allocWidth: number
  readonly allocHeight: number
  /** Ratio `[width / allocWidth, height / allocHeight]` mapping normalized viewport UVs into the backing snapshot. */
  readonly uvScale: readonly [number, number]
  /** Half-texel-inset max UV `[(width - 0.5) / allocWidth, (height - 0.5) / allocHeight]` preventing linear bleed past the active viewport. */
  readonly uvClamp: readonly [number, number]
  /** Format of `view` (`rgba16float` when disabled). */
  readonly format: GPUTextureFormat
}

export interface SceneColorCopy {
  /** Persistent 1×1 fallback view (always valid until `destroy()`). */
  readonly fallbackView: GPUTextureView
  /** Linear clamp-to-edge sampler for `sceneColorTex`. */
  readonly sampler: GPUSampler
  /** Allocated full-res snapshot texture, or `null` when disabled / not yet allocated / destroyed. */
  readonly texture: GPUTexture | null
  /** True when the last `prepare()` enabled the full-res snapshot. */
  readonly enabled: boolean
  /** Current backing snapshot dimensions (`[0, 0]` when unallocated). */
  readonly size: readonly [number, number]
  /** Current full-res snapshot format (`null` when unallocated). */
  readonly format: GPUTextureFormat | null
  /**
   * Ensures the snapshot texture matches `allocSize` (defaulting to `[width, height]`) and `format` when `enabled`
   * is true, cleanly destroying and recreating it on backing resize or format change while avoiding reallocation
   * churn during dynamic-resolution scale steps (`width/height <= allocSize`). When `enabled` is false, destroys
   * any previously allocated full-res texture and returns the 1×1 fallback view (`enabled: false`). Zero steady-state allocations.
   */
  prepare(
    width: number,
    height: number,
    format: GPUTextureFormat,
    enabled: boolean,
    allocSize?: readonly [number, number],
  ): SceneColorSnapshot
  /**
   * Copies the opaque scene color from `srcTexture` (`COPY_SRC`) into the snapshot texture (`COPY_DST`).
   * Must be invoked outside any open `GPURenderPassEncoder`. Returns true if a copy was encoded.
   */
  copyFrom(encoder: GPUCommandEncoder, srcTexture: GPUTexture | null | undefined, size: readonly [number, number]): boolean
  /** Releases the full-res snapshot texture before orientation refit or background trim, keeping the 1×1 fallback valid (#2641). */
  releaseTargets(): void
  /** Destroys both the full-res snapshot texture (if allocated) and the 1×1 fallback texture. Idempotent. */
  destroy(): void
}

interface MutableSceneColorSnapshot {
  view: GPUTextureView
  fallbackView: GPUTextureView
  sampler: GPUSampler
  enabled: boolean
  width: number
  height: number
  allocWidth: number
  allocHeight: number
  uvScale: readonly [number, number]
  uvClamp: readonly [number, number]
  format: GPUTextureFormat
}

const FALLBACK_FORMAT: GPUTextureFormat = 'rgba16float'
// 1×1 rgba16float zeroed fallback texel (8 bytes).
const FALLBACK_TEXEL = new Uint16Array(4)

export function createSceneColorCopy(device: GPUDevice): SceneColorCopy {
  const fallbackTex = device.createTexture({
    label: 'scene-color-copy-fallback',
    size: [1, 1],
    format: FALLBACK_FORMAT,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture({ texture: fallbackTex }, FALLBACK_TEXEL, { bytesPerRow: 8 }, [1, 1])
  const fallbackView = fallbackTex.createView({ label: 'scene-color-copy-fallback-view' })
  const sampler = device.createSampler({
    label: 'scene-color-copy-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })

  let copyTex: GPUTexture | null = null
  let copyView: GPUTextureView | null = null
  let allocW = 0
  let allocH = 0
  let allocFormat: GPUTextureFormat | null = null
  let activeEnabled = false
  let destroyed = false

  const sizeScratch: [number, number] = [0, 0]
  const uvScaleScratch: [number, number] = [1, 1]
  const uvClampScratch: [number, number] = [1, 1]
  const srcInfoScratch: GPUTexelCopyTextureInfo = { texture: fallbackTex }
  const dstInfoScratch: GPUTexelCopyTextureInfo = { texture: fallbackTex }
  const copyExtentScratch: [number, number, number] = [1, 1, 1]
  const snapshotScratch: MutableSceneColorSnapshot = {
    view: fallbackView,
    fallbackView,
    sampler,
    enabled: false,
    width: 1,
    height: 1,
    allocWidth: 1,
    allocHeight: 1,
    uvScale: uvScaleScratch,
    uvClamp: uvClampScratch,
    format: FALLBACK_FORMAT,
  }

  const releaseCopyTex = (): void => {
    if (copyTex) {
      const prev = copyTex
      copyTex = null
      copyView = null
      allocW = 0
      allocH = 0
      allocFormat = null
      sizeScratch[0] = 0
      sizeScratch[1] = 0
      try { prev.destroy() } catch { /* device already lost */ }
    }
  }

  return {
    fallbackView,
    sampler,
    get texture() { return copyTex },
    get enabled() { return activeEnabled },
    get size(): readonly [number, number] { return sizeScratch },
    get format() { return allocFormat },
    prepare(
      width: number,
      height: number,
      format: GPUTextureFormat,
      enabled: boolean,
      allocSize?: readonly [number, number],
    ): SceneColorSnapshot {
      if (destroyed || !enabled) {
        releaseCopyTex()
        activeEnabled = false
        uvScaleScratch[0] = 1
        uvScaleScratch[1] = 1
        uvClampScratch[0] = 1
        uvClampScratch[1] = 1
        snapshotScratch.view = fallbackView
        snapshotScratch.enabled = false
        snapshotScratch.width = 1
        snapshotScratch.height = 1
        snapshotScratch.allocWidth = 1
        snapshotScratch.allocHeight = 1
        snapshotScratch.format = FALLBACK_FORMAT
        return snapshotScratch
      }
      const w = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1))
      const h = Math.max(1, Math.floor(Number.isFinite(height) ? height : 1))
      const reqAllocW = allocSize && Number.isFinite(allocSize[0]) ? Math.max(w, Math.floor(allocSize[0])) : w
      const reqAllocH = allocSize && Number.isFinite(allocSize[1]) ? Math.max(h, Math.floor(allocSize[1])) : h
      if (!copyTex || allocW !== reqAllocW || allocH !== reqAllocH || allocFormat !== format) {
        releaseCopyTex()
        copyTex = device.createTexture({
          label: 'scene-color-copy',
          size: [reqAllocW, reqAllocH],
          format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        })
        copyView = copyTex.createView({ label: 'scene-color-copy-view' })
        allocW = reqAllocW
        allocH = reqAllocH
        allocFormat = format
        sizeScratch[0] = reqAllocW
        sizeScratch[1] = reqAllocH
      }
      uvScaleScratch[0] = w / allocW
      uvScaleScratch[1] = h / allocH
      uvClampScratch[0] = Math.max(0.5 / allocW, (w - 0.5) / allocW)
      uvClampScratch[1] = Math.max(0.5 / allocH, (h - 0.5) / allocH)
      activeEnabled = true
      snapshotScratch.view = copyView!
      snapshotScratch.enabled = true
      snapshotScratch.width = w
      snapshotScratch.height = h
      snapshotScratch.allocWidth = allocW
      snapshotScratch.allocHeight = allocH
      snapshotScratch.format = format
      return snapshotScratch
    },
    copyFrom(encoder: GPUCommandEncoder, srcTexture: GPUTexture | null | undefined, size: readonly [number, number]): boolean {
      if (destroyed || !activeEnabled || !copyTex || !srcTexture || srcTexture === copyTex) return false
      if (typeof srcTexture.format === 'string' && allocFormat !== null && srcTexture.format !== allocFormat) return false
      const reqW = Math.max(0, Math.floor(Number.isFinite(size[0]) ? size[0] : 0))
      const reqH = Math.max(0, Math.floor(Number.isFinite(size[1]) ? size[1] : 0))
      const srcW = typeof srcTexture.width === 'number' && srcTexture.width > 0 ? srcTexture.width : reqW
      const srcH = typeof srcTexture.height === 'number' && srcTexture.height > 0 ? srcTexture.height : reqH
      const copyW = Math.min(reqW, allocW, srcW)
      const copyH = Math.min(reqH, allocH, srcH)
      if (copyW <= 0 || copyH <= 0) return false
      srcInfoScratch.texture = srcTexture
      dstInfoScratch.texture = copyTex
      copyExtentScratch[0] = copyW
      copyExtentScratch[1] = copyH
      copyExtentScratch[2] = 1
      encoder.copyTextureToTexture(srcInfoScratch, dstInfoScratch, copyExtentScratch)
      return true
    },
    releaseTargets(): void {
      if (destroyed) return
      releaseCopyTex()
      activeEnabled = false
      uvScaleScratch[0] = 1
      uvScaleScratch[1] = 1
      uvClampScratch[0] = 1
      uvClampScratch[1] = 1
      snapshotScratch.view = fallbackView
      snapshotScratch.enabled = false
      snapshotScratch.width = 1
      snapshotScratch.height = 1
      snapshotScratch.allocWidth = 1
      snapshotScratch.allocHeight = 1
      snapshotScratch.format = FALLBACK_FORMAT
    },
    destroy(): void {
      if (destroyed) return
      destroyed = true
      activeEnabled = false
      releaseCopyTex()
      try { fallbackTex.destroy() } catch { /* device already lost */ }
    },
  }
}
