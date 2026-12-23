// Joins the two layers of the hardware UI (#1360) for a page: the DOM adapter (dom.ts) measures the hardware
// surfaces, the DOM-free renderer (gpu.ts) draws them into the frame. The frame loop calls `submit` once a frame,
// after the picture is tone mapped and submitted independently, so a scrolled sheet and its hardware move
// together. Whenever the pass cannot draw (switched off, reduced transparency, a failed pipeline, a lost device) it
// takes `data-vx-gpu` off every root and the CSS fallback shows, as it does before WebGPU starts.
//
// The weapon wheel (#2414) is drawn over the HUD by the same frame, in glass that reads the picture. The page keeps its
// silhouettes, names and input; its own disc, veil and backdrop blur go while `WHEEL_GPU_ATTR` is on it. The softening of
// the world behind is the tone map's (glow.ts `setVeil`), so the frame loop asks `wheelNow` before it draws the picture.

import { FEEDBACK_PANEL_ID, createHwUiAdapter, hwGpuDecision, hwUiSwitch, type HwAdapter, type HwAdapterStats } from './dom.ts'

/**
 * Set on `<html>` while the pass can draw. A page that shrinks the canvas beside a hardware rail (the Car Podium's
 * desktop rail) gives the canvas the whole viewport under it instead, so the rail sits over the
 * picture it refracts and is drawn whole, like the podium's header and camera rail, rather than left to the CSS.
 * Off whenever the pass stops, so the CSS layout comes back with the CSS hardware.
 */
export const HWUI_PAGE_ATTR = 'data-vx-hwui'
/** On the open wheel, and on `<html>`, while the pass draws that wheel. */
export const WHEEL_GPU_ATTR = 'data-vx-wheel-gpu'
import { createHwUiRenderer, type HwSceneSource, type HwUiRenderer, type HwUiStats } from './gpu.ts'
import { KEY_REST, easeKey, keyAngle } from './key-light.ts'
import { wheelPrimitive, type HwPrimitive } from './primitives.ts'
import { hexToLinear, wheelAccent } from './theme.ts'
import { readWheelState } from './wheel-shape.ts'

export interface HwUiMount {
  /**
   * Draws the hardware over `target` from `scene`; does nothing (and restores the CSS) when it cannot. `sun` is where the
   * scene's light stands in the view: how far right and how far up, of a unit direction. Null where there is none to see
   * (indoors, a menu's stage): the light goes back to its rest, above and a little to the left.
   */
  submit(scene: HwSceneSource, target: GPUTextureView, targetSize: readonly [number, number], exposure: number, sun?: readonly [number, number] | null): void
  /** Whether the next `submit` draws an open weapon wheel: then the picture behind it is to be softened. */
  wheelNow(): boolean
  deactivate(): void
  /** Releases screen-sized GPU surfaces while keeping compiled pipelines alive (#2114). */
  releaseScreenTargets?(): void
  stats(): HwUiStats & { reason: string; adapter: HwAdapterStats; wheel: boolean; key: number }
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
  /**
   * Compile pipelines lazily on demand (1 at a time) instead of eagerly compiling all 25 at boot (#1573).
   * Defaults to `true` in browsers (`typeof requestAnimationFrame === 'function'`) and `false` in headless Node tests.
   */
  lazy?: boolean
  /**
   * With `lazy`, compile every pipeline the current theme can ask for before resolving (#1736), so none compiles in
   * play: the page mounts it behind the loader. A failure here leaves the lazy path to try again on demand.
   */
  prewarm?: boolean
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
    const lazy = options.lazy ?? (typeof requestAnimationFrame === 'function')
    renderer = await createHwUiRenderer(device, { format, display: options.display, lazy })
    if (lazy && options.prewarm) {
      try {
        renderer.setTheme(adapter.build())
        await renderer.prewarm()
      } catch (e) {
        console.warn('hardware UI pipelines did not all warm; the rest compile on demand', e)
      }
    }
  } catch (e) {
    console.warn('hardware UI pass failed to build; the CSS hardware stays', e)
    adapter.destroy()
    return null
  }
  let lost = false
  let failed = false
  let reason = 'starting'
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
  let markedWheel: Element | null = null
  const markWheel = (wheel: Element | null) => {
    if (wheel === markedWheel) return
    markedWheel?.removeAttribute(WHEEL_GPU_ATTR)
    wheel?.setAttribute(WHEEL_GPU_ATTR, '1')
    if (!wheel !== !markedWheel) { if (wheel) page?.setAttribute(WHEEL_GPU_ATTR, '1'); else page?.removeAttribute(WHEEL_GPU_ATTR) }
    markedWheel = wheel
  }
  /** Every part back to its CSS. */
  const standAside = () => { adapter.setActive(false); markWheel(null) }
  function deactivate() {
    standAside()
    markPage(false)
  }
  void device.lost.then(() => { lost = true; deactivate() })
  let themeKey = ''
  let themeAt = -Infinity
  const started = performance.now()

  const fail = (error: unknown) => {
    if (failed || lost) return
    failed = true
    reason = 'failed'
    deactivate()
    try { renderer.releaseScreenTargets() } catch { /* device already lost or closing */ }
    console.warn('hardware UI pass failed; the CSS hardware stays', error)
  }
  // An open modal is the only hardware drawn: the HUD under it stays with the CSS. Settings (`#realm-sky`) is drawn into the
  // game's own canvas like the HUD's plates (#2436), so it needs no second full-screen canvas and swapchain, which cost
  // iOS ~30-60 MB (#1613). Feedback's panel keeps its CSS hardware: it dims and blurs the whole
  // page from its own box, and that would lie over anything drawn on the canvas.
  // Asked every frame, so nothing here queries the page (#1880): the panels have ids, and the wheels are a live
  // collection the browser keeps itself. An open wheel is no such modal: its glass is drawn over the HUD (#2414).
  const wheels = canvas.ownerDocument.getElementsByClassName?.('radial') ?? null
  const pies = new WeakMap<Element, Element>()
  function openPie() {
    for (let i = 0; i < (wheels?.length ?? 0); i++) {
      const wheel = wheels![i]
      if (!wheel.classList.contains('on')) continue
      let pie = pies.get(wheel)
      // (Kept while it is still this wheel's and still ready: a wheel built again is looked at again.)
      if (!pie || !wheel.contains(pie) || !pie.hasAttribute('data-vx-gpu-ready')) {
        pie = wheel.querySelector('.pie[data-vx-gpu-ready]') ?? undefined
        if (pie) pies.set(wheel, pie)
      }
      if (pie) return pie
    }
    return null
  }
  function activeModal() {
    const doc = canvas.ownerDocument
    const report = doc.getElementById?.(FEEDBACK_PANEL_ID)
    if (report && !report.hidden) return report
    const sky = doc.getElementById?.('realm-sky')
    if (sky && !sky.hidden && sky.parentElement?.classList.contains('open')) return sky
    return null
  }
  const decide = () => hwGpuDecision({ switchedOn: true, webgpu: !lost && !failed, reducedTransparency: reduced || page?.getAttribute?.('data-vx-solid') === '1', forcedColors: forced, lowGpu: options.lowGpu?.() })
  /** The open wheel the pass draws this frame, or null: none, or its pipelines still compiling. */
  function wheelToDraw(): Element | null {
    if (failed || lost || !decide().gpu || activeModal()) return null
    const pie = openPie()
    return pie && renderer.wheelReady() ? pie : null
  }
  function wheelPart(pie: Element, targetSize: readonly [number, number]): HwPrimitive | null {
    const r = pie.getBoundingClientRect(), box = canvas.getBoundingClientRect()
    if (!(r.width > 0 && box.width > 0 && box.height > 0)) return null
    const sx = targetSize[0] / box.width, sy = targetSize[1] / box.height
    return wheelPrimitive((r.left - box.left) * sx, (r.top - box.top) * sy, r.width * sx, readWheelState(pie), accent)
  }
  let accent: readonly [number, number, number] = [1, 0.08, 0.02]
  let key = KEY_REST, keyAt = started
  const filters: GPUErrorFilter[] = ['validation', 'internal', 'out-of-memory']
  const onResult = (error: GPUError | null) => { if (error) fail(error) }
  return {
    deactivate,
    wheelNow: () => {
      try { return !!wheelToDraw() } catch (e) { fail(e); return false }
    },
    submit(scene, target, targetSize, exposure, sun = null) {
      if (failed || lost) return
      const decision = decide()
      reason = decision.reason
      // Gated on whether the pass can draw, not on what it drew: the rail is only wholly on the canvas once this is set.
      markPage(decision.gpu)
      if (!decision.gpu) { standAside(); return }
      let scopes = 0
      try {
        const modal = activeModal()
        if (modal?.id === FEEDBACK_PANEL_ID) { standAside(); return }
        const list = adapter.sync(modal)
        const pie = wheelToDraw()
        if (!list.length && !pie) { standAside(); return }
        for (const filter of filters) { device.pushErrorScope(filter); scopes++ }
        const encoder = device.createCommandEncoder({ label: 'hardware-ui' })
        const now = performance.now()
        renderer.setPrimitives(list)
        // A build changes when someone picks one (Settings, another tab, the podium's keys): looked at a few times a second.
        // The one it replaces stays drawn until the new one's materials have compiled, so no CSS shows between the two.
        if (now - themeAt > 250) {
          themeAt = now
          const build = adapter.build()
          const worn = JSON.stringify(build)
          if (worn !== themeKey && (!themeKey || renderer.themeReady(build))) { themeKey = worn; accent = hexToLinear(wheelAccent(renderer.setTheme(build).build.enclosure)) }
        }
        // Steady-state HUD plates composite straight into the primary swapchain via scissored retained blend
        // (zero second full-screen WebGPU canvas, #1493, #1613).
        const canRetain = renderer.canRetain()
        key = easeKey(key, sun ? keyAngle(sun[0], sun[1]) : KEY_REST, (now - keyAt) / 1000)
        keyAt = now
        const frame = {
          time: (now - started) / 1000,
          exposure,
          scale: adapter.scale(),
          clear: false,
          storage: false,
          retained: canRetain,
          key,
        }
        const drew = renderer.encode(encoder, scene, target, targetSize, frame)
        // Over the HUD, and only over it: the parts round it stay as they were, baked or not.
        const wheel = pie && wheelPart(pie, targetSize)
        const drewWheel = !!wheel && renderer.encodeWheel(encoder, wheel, scene, target, targetSize, frame)
        if (drew || drewWheel) device.queue.submit([encoder.finish()])
        adapter.setActive(drew)
        markWheel(drewWheel ? pie!.closest('.radial') : null)
      } catch (e) {
        fail(e)
      } finally {
        // Pop synchronously, before any other subsystem can record on this device.
        while (scopes-- > 0) void device.popErrorScope().then(onResult, fail)
      }
    },
    releaseScreenTargets() {
      if (!lost) renderer.releaseScreenTargets()
    },
    stats: () => ({ ...renderer.stats(), reason, adapter: adapter.stats(), wheel: !!markedWheel, key }),
    destroy() {
      lost = true
      query?.removeEventListener('change', onReduced)
      forcedQuery?.removeEventListener('change', onForced)
      markWheel(null)
      markPage(false)
      adapter.destroy()
      renderer.destroy()
    },
  }
}
