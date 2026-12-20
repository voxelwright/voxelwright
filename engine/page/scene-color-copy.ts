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
): boolean {
  if (off && (off.has('glassRefraction') || off.has('sceneColorCopy'))) return false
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
  /** Dimensions of `view` (`[1, 1]` when disabled). */
  readonly width: number
  readonly height: number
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
  /** Current full-res snapshot dimensions (`[0, 0]` when unallocated). */
  readonly size: readonly [number, number]
  /** Current full-res snapshot format (`null` when unallocated). */
  readonly format: GPUTextureFormat | null
  /**
   * Ensures the snapshot texture matches `(width, height, format)` when `enabled` is true, cleanly destroying
   * and recreating it on resize or format change. When `enabled` is false, destroys any previously allocated
   * full-res texture and returns the 1×1 fallback view (`enabled: false`). Zero steady-state allocations.
   */
  prepare(width: number, height: number, format: GPUTextureFormat, enabled: boolean): SceneColorSnapshot
  /**
   * Copies the opaque scene color from `srcTexture` (`COPY_SRC`) into the snapshot texture (`COPY_DST`).
   * Must be invoked outside any open `GPURenderPassEncoder`. Returns true if a copy was encoded.
   */
  copyFrom(encoder: GPUCommandEncoder, srcTexture: GPUTexture | null | undefined, size: readonly [number, number]): boolean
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
    prepare(width: number, height: number, format: GPUTextureFormat, enabled: boolean): SceneColorSnapshot {
      if (destroyed || !enabled) {
        releaseCopyTex()
        activeEnabled = false
        snapshotScratch.view = fallbackView
        snapshotScratch.enabled = false
        snapshotScratch.width = 1
        snapshotScratch.height = 1
        snapshotScratch.format = FALLBACK_FORMAT
        return snapshotScratch
      }
      const w = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1))
      const h = Math.max(1, Math.floor(Number.isFinite(height) ? height : 1))
      if (!copyTex || allocW !== w || allocH !== h || allocFormat !== format) {
        releaseCopyTex()
        copyTex = device.createTexture({
          label: 'scene-color-copy',
          size: [w, h],
          format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        })
        copyView = copyTex.createView({ label: 'scene-color-copy-view' })
        allocW = w
        allocH = h
        allocFormat = format
        sizeScratch[0] = w
        sizeScratch[1] = h
      }
      activeEnabled = true
      snapshotScratch.view = copyView!
      snapshotScratch.enabled = true
      snapshotScratch.width = w
      snapshotScratch.height = h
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
    destroy(): void {
      if (destroyed) return
      destroyed = true
      activeEnabled = false
      releaseCopyTex()
      try { fallbackTex.destroy() } catch { /* device already lost */ }
    },
  }
}
