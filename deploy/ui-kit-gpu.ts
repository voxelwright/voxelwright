import { cssColorToLinear, createHwUiAdapter, hwGpuDecision } from '../engine/page/hw-ui/dom.ts'
import { createHwUiRenderer } from '../engine/page/hw-ui/gpu.ts'

// The bench and its street window are the scene source of the shared hardware pass.
// The DOM keeps the original picture for CSS Lite and owns all labels and inputs.
export async function openWorkbenchGpu(canvas: HTMLCanvasElement, failed: () => void) {
  // Take the page's parts before the first await: Studio navigation can swap the body while the device opens.
  const city = canvas.ownerDocument.querySelector<HTMLElement>('.ui-city')
  const picture = city?.querySelector('img')
  if (!city || !picture) return null
  const nav = navigator.gpu
  const adapter = await nav?.requestAdapter()
  if (!adapter) return null
  const context = canvas.getContext('webgpu')
  if (!context) return null
  const device = await adapter.requestDevice()
  if (!canvas.isConnected) { device.destroy(); return null }
  const format = nav.getPreferredCanvasFormat()
  let renderer: Awaited<ReturnType<typeof createHwUiRenderer>> | undefined
  try {
    renderer = await createHwUiRenderer(device, { format })
    context.configure({ device, format, alphaMode: 'premultiplied' })
    if (!canvas.isConnected) throw new Error('UI Kit page left while WebGPU opened')
  } catch (error) {
    renderer?.destroy()
    device.destroy()
    throw error
  }
  const chrome = createHwUiAdapter({ canvas })
  const reduced = matchMedia('(prefers-reduced-transparency: reduce)')
  const forced = matchMedia('(forced-colors: active)')
  const bench = canvas.ownerDocument.createElement('canvas')
  const w = 768, h = 512
  bench.width = w; bench.height = h
  const paint = bench.getContext('2d')!
  const scene = device.createTexture({
    label: 'workbench-light-field', size: [w, h], format: 'rgba8unorm-srgb',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const sceneView = scene.createView()
  let disposed = false
  let previous = ''
  let been = false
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
    const dpr = Math.min(devicePixelRatio || 1, 1.5)
    const target = [Math.round(width * dpr), Math.round(height * dpr)] as const
    if (canvas.width !== target[0]) canvas.width = target[0]
    if (canvas.height !== target[1]) canvas.height = target[1]
    const card = city.getBoundingClientRect()
    const image = picture.getBoundingClientRect()
    const style = getComputedStyle(picture)
    const key = [width, height, card.left, card.top, card.width, card.height, image.left, image.width,
      style.filter, picture.naturalWidth, city.hasAttribute('data-headlamps-on')].join('/')
    if (key !== previous) {
      previous = key
      const glow = paint.createRadialGradient(w * 0.22, h * 0.15, 1, w * 0.35, h * 0.25, h * 1.4)
      glow.addColorStop(0, '#857463')
      glow.addColorStop(.42, '#424651')
      glow.addColorStop(1, '#141920')
      paint.fillStyle = glow
      paint.fillRect(0, 0, w, h)
      if (picture.complete && picture.naturalWidth && card.width && card.height) {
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
    cmd.beginRenderPass({ colorAttachments: [{ view: surface, clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }] }).end()
    const parts = chrome.sync()
    for (const part of parts) if (part.kind === 'touchGlass' && !part.color && tint) part.color = tint
    renderer.setPrimitives(parts)
    const drew = renderer.encode(cmd, { color: sceneView, size: [w, h] }, surface, target, { exposure: 1, scale: chrome.scale(), time: performance.now() / 1000 })
    device.queue.submit([cmd.finish()])
    chrome.setActive(drew)
    if (!been) {
      been = true
      // WebGPU validation can fail asynchronously even when encode returned.
      void device.popErrorScope().then(error => { if (error && !disposed) failed() }, () => { if (!disposed) failed() })
    }
  }
  function draw() { if (!disposed) { try { render() } catch { failed() } } }
  reduced.addEventListener('change', draw)
  forced.addEventListener('change', draw)
  picture.addEventListener('load', draw)
  device.pushErrorScope('validation')
  device.addEventListener('uncapturederror', () => { if (!disposed) failed() })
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
      picture.removeEventListener('load', draw)
      if (!been) void device.popErrorScope().catch(() => {})
      chrome.destroy()
      scene.destroy()
      renderer.destroy()
      context.unconfigure()
      canvas.hidden = true
      device.destroy()
    },
  }
}
