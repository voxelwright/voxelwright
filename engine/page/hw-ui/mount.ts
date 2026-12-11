// Joins the two layers of the hardware UI (#1360) for a page: the DOM adapter (dom.ts) measures the hardware
// surfaces, the DOM-free renderer (gpu.ts) draws them into the frame. The frame loop calls `encode` once a frame,
// after the picture is tone mapped and before the frame is submitted, so a scrolled sheet and its hardware move
// together. Whenever the pass cannot draw (switched off, reduced transparency, a failed pipeline, a lost device) it
// takes `data-vx-gpu` off every root and the CSS fallback shows, as it does before WebGPU starts.

import { createHwUiAdapter, hwGpuDecision, hwUiSwitch, type HwAdapter } from './dom.ts'

/**
 * Set on `<html>` while the pass can draw. A page that shrinks the canvas beside a hardware rail (the Car Podium's
 * desktop rail, its phone shelf) gives the canvas the whole viewport under it instead, so the rail sits over the
 * picture it refracts and is drawn whole, like the podium's header and camera rail, rather than left to the CSS.
 * Off whenever the pass stops, so the CSS layout comes back with the CSS hardware.
 */
export const HWUI_PAGE_ATTR = 'data-vx-hwui'
import { createHwUiRenderer, type HwSceneSource, type HwUiRenderer, type HwUiStats } from './gpu.ts'

export interface HwUiMount {
  /** Draws the hardware over `target` from `scene`; does nothing (and restores the CSS) when it cannot. */
  encode(encoder: GPUCommandEncoder, scene: HwSceneSource, target: GPUTextureView, targetSize: readonly [number, number], exposure: number): void
  stats(): HwUiStats & { reason: string }
  destroy(): void
}

export interface HwUiMountOptions {
  device: GPUDevice
  format: GPUTextureFormat
  canvas: HTMLCanvasElement
  /** WGSL `fn displayColor`: glow.ts `DISPLAY_TRANSFORM_WGSL`. */
  display?: string
  /** Whether the page's graphics tier asks for the least GPU work. */
  lowGpu?: () => boolean
}

/** Whether this visit asked for the pass (`?hwui=1` or a stored `vw.hwui`). */
export function hwUiAsked(): boolean {
  let storage: Storage | null = null
  try { storage = globalThis.localStorage } catch { storage = null }
  return hwUiSwitch(typeof location === 'undefined' ? '' : location.search, storage)
}

/** Builds both layers; resolves null (and leaves the CSS) when the renderer cannot be made. */
export async function mountHwUi(options: HwUiMountOptions): Promise<HwUiMount | null> {
  const { device, format, canvas } = options
  const adapter: HwAdapter = createHwUiAdapter({ canvas })
  let renderer: HwUiRenderer
  try {
    renderer = await createHwUiRenderer(device, { format, display: options.display })
  } catch (e) {
    console.warn('hardware UI pass failed to build; the CSS hardware stays', e)
    adapter.destroy()
    return null
  }
  let lost = false
  let failed = false
  let reason = 'starting'
  void device.lost.then(() => { lost = true; adapter.setActive(false) })
  const query = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-transparency: reduce)') : null
  const forcedQuery = typeof matchMedia === 'function' ? matchMedia('(forced-colors: active)') : null
  let reduced = query?.matches ?? false
  let forced = forcedQuery?.matches ?? false
  const onReduced = (e: MediaQueryListEvent) => { reduced = e.matches }
  const onForced = (e: MediaQueryListEvent) => { forced = e.matches }
  query?.addEventListener('change', onReduced)
  forcedQuery?.addEventListener('change', onForced)
  const page = canvas.ownerDocument?.documentElement ?? null
  let pageMarked = false
  const markPage = (on: boolean) => {
    if (on === pageMarked || !page) return
    pageMarked = on
    if (on) page.setAttribute(HWUI_PAGE_ATTR, '1')
    else page.removeAttribute(HWUI_PAGE_ATTR)
  }
  void device.lost.then(() => markPage(false))
  let themeKey = ''
  let themeAt = -Infinity
  const started = performance.now()

  return {
    encode(encoder, scene, target, targetSize, exposure) {
      const decision = hwGpuDecision({ switchedOn: true, webgpu: !lost && !failed, reducedTransparency: reduced, forcedColors: forced, lowGpu: options.lowGpu?.() })
      reason = decision.reason
      // Gated on whether the pass can draw, not on what it drew: the rail is only wholly on the canvas once this is set.
      markPage(decision.gpu)
      if (!decision.gpu) { adapter.setActive(false); return }
      try {
        const list = adapter.sync()
        const now = performance.now()
        // A build changes when someone picks one (another tab, the podium's keys): looked at a few times a second.
        if (now - themeAt > 250) {
          themeAt = now
          const build = adapter.build()
          const key = JSON.stringify(build)
          if (key !== themeKey) { themeKey = key; renderer.setTheme(build) }
        }
        renderer.setPrimitives(list)
        const drew = renderer.encode(encoder, scene, target, targetSize, {
          time: (now - started) / 1000, exposure, scale: adapter.scale(),
        })
        adapter.setActive(drew)
      } catch (e) {
        failed = true
        reason = 'failed'
        adapter.setActive(false)
        markPage(false)
        console.warn('hardware UI pass failed; the CSS hardware stays', e)
      }
    },
    stats: () => ({ ...renderer.stats(), reason }),
    destroy() {
      query?.removeEventListener('change', onReduced)
      forcedQuery?.removeEventListener('change', onForced)
      markPage(false)
      adapter.destroy()
      renderer.destroy()
    },
  }
}
