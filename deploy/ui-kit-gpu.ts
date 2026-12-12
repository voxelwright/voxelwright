import { buildOf, cssColorToLinear, createHwUiAdapter, hwGpuDecision } from '../engine/page/hw-ui/dom.ts'
import { createHwUiRenderer } from '../engine/page/hw-ui/gpu.ts'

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
  let renderer: Awaited<ReturnType<typeof createHwUiRenderer>> | undefined
  try {
    renderer = await createHwUiRenderer(device, { format })
    context.configure({ device, format, alphaMode: 'premultiplied' })
    if (!canvas.isConnected) throw new Error('UI Kit page left while WebGPU opened')
  } catch (error) {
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
  let previous = ''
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
    const image = picture?.getBoundingClientRect() ?? card
    const style = getComputedStyle(picture ?? canvas)
    const key = [width, height, card.left, card.top, card.width, card.height, image.left, image.width,
      style.filter, picture?.naturalWidth, city?.hasAttribute('data-headlamps-on')].join('/')
    if (key !== previous) {
      previous = key
      const glow = paint.createRadialGradient(w * 0.22, h * 0.15, 1, w * 0.35, h * 0.25, h * 1.4)
      glow.addColorStop(0, '#857463')
      glow.addColorStop(.42, '#424651')
      glow.addColorStop(1, '#141920')
      paint.fillStyle = glow
      paint.fillRect(0, 0, w, h)
      if (city && picture?.complete && picture.naturalWidth && card.width && card.height) {
        const ratio = picture.naturalWidth / picture.naturalHeight
        const coverWidth = Math.max(image.width, image.height * ratio)
        const coverHeight = coverWidth / ratio
        paint.save()
        paint.scale(w / width, h / height)
        paint.beginPath()
        paint.rect(card.left, card.top, card.width, card.height)
        paint.clip()
        paint.filter = style.filter
        paint.drawImage(picture, image.left + (image.width - coverWidth) / 2, image.top + (image.height - coverHeight) / 2,
          coverWidth, coverHeight)
        if (city.hasAttribute('data-headlamps-on')) {
          paint.filter = 'none'
          const lamp = paint.createRadialGradient(card.left + card.width * .54, card.bottom, 0,
            card.left + card.width * .54, card.bottom, card.height * .65)
          lamp.addColorStop(0, '#fff0aa9c')
          lamp.addColorStop(1, '#fff0aa00')
          paint.fillStyle = lamp
          paint.fillRect(card.left, card.top, card.width, card.height)
        }
        paint.restore()
      }
      device.queue.copyExternalImageToTexture({ source: bench }, { texture: scene }, [w, h])
    }
    const surface = context.getCurrentTexture().createView()
    const cmd = device.createCommandEncoder()
    const parts = chrome.sync()
    for (const part of parts) if (part.kind === 'touchGlass' && !part.color && tint) part.color = tint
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
  void device.lost.then(() => { if (!disposed) failed() })
  return {
    draw,
    setTheme(build: unknown) {
      const theme = renderer.setTheme(build)
      tint = cssColorToLinear(({ 'glazed-ceramic': '#58616a', 'jade-poly': '#173c35', 'purple-poly': '#302039' } as Record<string, string>)[theme.build.enclosure])
    },
    destroy() {
      if (disposed) return
      disposed = true
      reduced.removeEventListener('change', draw)
      forced.removeEventListener('change', draw)
      picture?.removeEventListener('load', draw)
      device.removeEventListener('uncapturederror', onError)
      chrome.destroy()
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
    cancelAnimationFrame(frame)
    observer.disconnect()
    size.disconnect()
    events.abort()
    instance?.destroy()
    instance = null
    canvas.remove()
    root.removeAttribute('data-vx-instrument')
    signal.removeEventListener('abort', stop)
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    instance = await openWorkbenchGpu(canvas, stop, root, device)
    if (!instance || signal.aborted || !root.isConnected) { stop(); return }
    let last = ''
    function paint() {
      frame = 0
      if (!instance) return
      const build = buildOf(buildRoot)
      const key = JSON.stringify(build)
      if (key !== last) { instance.setTheme(build); last = key }
      instance.draw()
      if (build.lightingMode === 'spectrum') redraw()
    }
    function redrawFrame() { if (!frame) frame = requestAnimationFrame(paint) }
    redraw = redrawFrame
    observer.observe(root, { subtree: true, attributes: true, childList: true,
      attributeFilter: ['aria-pressed', 'aria-selected', 'aria-checked', 'data-vx-led', 'data-on', 'hidden', 'class'] })
    if (buildRoot !== root) observer.observe(buildRoot, { attributes: true })
    size.observe(root)
    for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'input', 'change', 'keydown', 'keyup', 'scroll']) {
      root.ownerDocument.addEventListener(type, redraw, { signal: events.signal, capture: true, passive: true })
    }
    paint()
  } catch { stop() }
}
