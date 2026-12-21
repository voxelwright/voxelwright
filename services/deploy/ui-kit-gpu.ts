import { buildOf, cssColorToLinear, createHwUiAdapter, hwGpuDecision } from '../../engine/page/hw-ui/dom.ts'
import { HW_FLAG } from '../../engine/page/hw-ui/primitives.ts'
import { makeWaterfront } from './ui-kit-waterfront.ts'
import { createHwUiRenderer } from '../../engine/page/hw-ui/gpu.ts'

// A shared device can outlive many visits to an instrument. Keep one listener
// on its loss promise and drop each instrument's callback as soon as it closes.
const lossListeners = new WeakMap<GPUDevice, Set<() => void>>()
function onDeviceLost(device: GPUDevice, listener: () => void) {
  let listeners = lossListeners.get(device)
  if (!listeners) {
    const active = new Set<() => void>()
    listeners = active
    lossListeners.set(device, active)
    void device.lost.then(() => {
      lossListeners.delete(device)
      for (const notify of active) notify()
      active.clear()
    })
  }
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// The bench and its street window are the scene source of the shared hardware pass.
// The DOM keeps the original picture for CSS Lite and owns all labels and inputs.
export async function openWorkbenchGpu(canvas: HTMLCanvasElement, failed: () => void, instrument?: HTMLElement, shared?: GPUDevice) {
  // Take the page's parts before the first await: Studio navigation can swap the body while the device opens.
  const city = instrument ? null : canvas.ownerDocument.querySelector<HTMLElement>('.ui-city')
  const picture = city?.querySelector('img')
  if (!instrument && (!city || !picture)) return null
  const nav = navigator.gpu
  const adapter = shared ? null : await nav?.requestAdapter()
  if (!adapter && !shared) return null
  const context = canvas.getContext('webgpu')
  if (!context) return null
  const device = shared ?? await adapter!.requestDevice()
  if (!canvas.isConnected) { if (!shared) device.destroy(); return null }
  const format = nav.getPreferredCanvasFormat()
  let street: Awaited<ReturnType<typeof makeWaterfront>> | undefined
  let renderer: Awaited<ReturnType<typeof createHwUiRenderer>> | undefined
  try {
    renderer = await createHwUiRenderer(device, { format })
    if (city) street = await makeWaterfront(device)
    context.configure({ device, format, alphaMode: 'premultiplied' })
    if (!canvas.isConnected) throw new Error('UI Kit page left while WebGPU opened')
  } catch (error) {
    street?.destroy()
    renderer?.destroy()
    if (!shared) device.destroy()
    throw error
  }
  const chrome = createHwUiAdapter({ canvas, instrument })
  const reduced = matchMedia('(prefers-reduced-transparency: reduce)')
  const forced = matchMedia('(forced-colors: active)')
  const bench = canvas.ownerDocument.createElement('canvas')
  const w = instrument ? 512 : Math.min(2560, canvas.ownerDocument.documentElement.clientWidth * 2)
  const h = instrument ? 384 : Math.min(1600, canvas.ownerDocument.documentElement.clientHeight * 2)
  bench.width = w; bench.height = h
  const paint = bench.getContext('2d')!
  const scene = device.createTexture({
    label: 'workbench-light-field', size: [w, h], format: 'rgba8unorm-srgb',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const sceneView = scene.createView()
  let disposed = false
  let previous = '', windowKey = ''
  let ceramic = false
  let tint: [number, number, number] | null = null
  const render = () => {
    const decision = hwGpuDecision({ switchedOn: true, webgpu: true, reducedTransparency: reduced.matches, forcedColors: forced.matches })
    canvas.hidden = !decision.gpu
    if (!decision.gpu) {
      chrome.setActive(false)
      return
    }
    const { width, height } = canvas.getBoundingClientRect()
    if (width < 1 || height < 1) return
    const dpr = Math.min(devicePixelRatio || 1, device.limits.maxTextureDimension2D / Math.max(width, height))
    const target = [Math.round(width * dpr), Math.round(height * dpr)] as const
    if (canvas.width !== target[0]) canvas.width = target[0]
    if (canvas.height !== target[1]) canvas.height = target[1]
    const card = (city ?? canvas).getBoundingClientRect()
    const style = getComputedStyle(picture ?? canvas)
    const transform = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform)
    const headlights = city?.hasAttribute('data-headlamps-on') ?? false
    const hillside = !!city?.closest('[data-preview="mobile"]')
    const bounds = city ? [width, height, card.left, card.top, card.width, card.height, hillside].join('/') : 'instrument'
    const key = [bounds, style.transform,
      style.getPropertyValue('--scene-light'), headlights].join('/')
    const surface = context.getCurrentTexture().createView()
    const cmd = device.createCommandEncoder()
    if (key !== previous) {
      previous = key
      if (windowKey !== bounds) {
        windowKey = bounds
        const glow = paint.createRadialGradient(w * 0.22, h * 0.15, 1, w * 0.35, h * 0.25, h * 1.4)
        glow.addColorStop(0, '#857463')
        glow.addColorStop(.42, '#424651')
        glow.addColorStop(1, '#141920')
        paint.fillStyle = glow
        paint.fillRect(0, 0, w, h)
        device.queue.copyExternalImageToTexture({ source: bench }, { texture: scene }, [w, h])
      }
      // The roller dollies the camera and steering shifts it across the
      // carriageway. The change in parallax reaches both the window and lenses.
      if (street && card.width > 0) {
        street.draw(cmd, scene, card, [width, height], -transform.e / card.width * 22,
          (transform.a - 1.15) * 48, Number(style.getPropertyValue('--scene-light')) || 1, headlights, hillside)
      }
    }
    const parts = chrome.sync()
    const opal = ceramic && !!city?.closest('[data-preview="desktop"]')
    for (const part of parts) if (part.kind === 'touchGlass') {
      if (!part.color && tint) part.color = tint
      if (opal) part.flags = (part.flags ?? 0) | HW_FLAG.opal
    }
    renderer.setPrimitives(parts)
    const drew = renderer.encode(cmd, { color: sceneView, size: [w, h] }, surface, target, { clear: true, exposure: 1, scale: chrome.scale(), time: performance.now() / 1000 })
    if (!drew) cmd.beginRenderPass({ colorAttachments: [{ view: surface, clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }] }).end()
    device.queue.submit([cmd.finish()])
    chrome.setActive(drew)
  }
  // Shared devices also serve other panels. Never leave an error scope
  // open across an await, a hidden frame or another panel's draw.
  function draw() {
    if (disposed) return
    device.pushErrorScope('validation')
    try { render() } catch { failed() } finally {
      void device.popErrorScope().then(error => { if (error && !disposed) failed() }, () => { if (!disposed) failed() })
    }
  }
  reduced.addEventListener('change', draw)
  forced.addEventListener('change', draw)
  picture?.addEventListener('load', draw)
  const onError = () => { if (!disposed) failed() }
  device.addEventListener('uncapturederror', onError)
  const stopWatchingLoss = onDeviceLost(device, onError)
  return {
    draw,
    setTheme(build: unknown) {
      const theme = renderer.setTheme(build)
      ceramic = theme.build.enclosure === 'glazed-ceramic'
      tint = cssColorToLinear(({ 'glazed-ceramic': '#58616a', 'jade-poly': '#173c35', 'purple-poly': '#302039' } as Record<string, string>)[theme.build.enclosure])
    },
    destroy() {
      if (disposed) return
      disposed = true
      reduced.removeEventListener('change', draw)
      forced.removeEventListener('change', draw)
      picture?.removeEventListener('load', draw)
      device.removeEventListener('uncapturederror', onError)
      stopWatchingLoss()
      chrome.destroy()
      street?.destroy()
      scene.destroy()
      renderer.destroy()
      context.unconfigure()
      canvas.hidden = true
      if (!shared) device.destroy()
    },
  }
}

// The Hub, Signal Desk and audio console keep one GPU canvas in the same stacking
// context as the controls. Scrolling the document moves both layers together.
export async function lightInstrument(root: HTMLElement, buildRoot: HTMLElement, signal: AbortSignal, device?: GPUDevice) {
  if (signal.aborted) return
  root.setAttribute('data-vx-instrument', '')
  const canvas = root.ownerDocument.createElement('canvas')
  canvas.className = 'vx-instrument-gpu'
  canvas.setAttribute('aria-hidden', 'true')
  root.prepend(canvas)
  let instance: Awaited<ReturnType<typeof openWorkbenchGpu>> = null
  let frame = 0
  let redraw = () => {}
  const events = new AbortController()
  const observer = new MutationObserver(() => redraw())
  const size = new ResizeObserver(() => redraw())
  const stop = () => {
    // An open can settle after cancellation. Dispose that instance without
    // unmarking the replacement that now owns the root.
    instance?.destroy()
    instance = null
    if (events.signal.aborted) return
    cancelAnimationFrame(frame)
    observer.disconnect()
    size.disconnect()
    events.abort()
    canvas.remove()
    root.removeAttribute('data-vx-instrument')
    signal.removeEventListener('abort', stop)
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    instance = await openWorkbenchGpu(canvas, stop, root, device)
    if (!instance || signal.aborted || !root.isConnected) { stop(); return }
    let last = '', moving = 0
    function paint() {
      frame = 0
      if (!instance) return
      const build = buildOf(buildRoot)
      const key = JSON.stringify(build)
      if (key !== last) { instance.setTheme(build); last = key }
      instance.draw()
      // A travelling cap is drawn on every frame of its transition, not only on the one that started it.
      if (build.lightingMode === 'spectrum' || performance.now() < moving) redraw()
    }
    function redrawFrame() { if (!frame) frame = requestAnimationFrame(paint) }
    redraw = redrawFrame
    observer.observe(root, { subtree: true, attributes: true, childList: true,
      attributeFilter: ['aria-pressed', 'aria-selected', 'aria-checked', 'data-vx-led', 'data-on', 'hidden', 'class', 'disabled', 'aria-disabled'] })
    if (buildRoot !== root) observer.observe(buildRoot, { attributes: true })
    size.observe(root)
    for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'input', 'change', 'keydown', 'keyup', 'scroll']) {
      root.ownerDocument.addEventListener(type, redraw, { signal: events.signal, capture: true, passive: true })
    }
    root.addEventListener('transitionrun', () => { moving = performance.now() + 250; redrawFrame() }, { signal: events.signal, passive: true })
    root.addEventListener('transitionend', redrawFrame, { signal: events.signal, passive: true })
    // With reduced motion a hovered key has no transition to announce it.
    for (const type of ['pointerover', 'pointerout']) {
      root.addEventListener(type, (e) => { if ((e.target as Element).closest('.vx-craft-key, .vx-hw-key')) redrawFrame() }, { signal: events.signal, passive: true })
    }
    paint()
  } catch { stop() }
}
