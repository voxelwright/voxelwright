// A fixed light, camera and static surface. Compare linear channels before
// lighting, but require a visible change in the actual displayed colours.
import { createFixture, width, height } from '../shader/offscreen.ts'
import { compileShader, packParams } from '../shader/index.ts'
import { fragmentShader } from '../shader/fragment.ts'
import { createRenderGraph } from './render-graph.ts'
import { createEffectPreview, type ImageEffect } from '../shader/effect.ts'
import { pairedCost } from '../shader/budget.ts'
import type { Material } from '../shader/material.ts'

export type Region = { left: number; top: number; right: number; bottom: number }
type Stage = ReturnType<typeof createFixture>
type Pixels = Awaited<ReturnType<Stage['capture']>>
export type Frame = Pixels & { cost: string }

function compilePanel(stage: Stage, material: Material, mesh: string) {
  const program = compileShader(material.source)
  if (!program.ok) throw Error(program.diagnostics[0].message)
  return stage.compile(fragmentShader(program), packParams(program.ir, material.instances[mesh]))
}

export async function renderPanel(device: GPUDevice, material: Material, mesh: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const stage = createFixture(device)
  try {
    stage.pose(0, [-.45, .7, 1])
    const draw = await compilePanel(stage, material, mesh)
    signal.throwIfAborted()
    const frame = await stage.capture(draw)
    const samples = []
    for (let i = 0; i < 3; i++) {
      signal.throwIfAborted()
      samples.push(await stage.measure(draw))
    }
    const method = device.features.has('timestamp-query') ? 'GPU' : 'wall'
    const ms = samples.sort((a,b) => a-b)[1]
    return { ...frame, cost: `${draw.compileMs.toFixed(1)} ms build · ${ms.toFixed(3)} ms ${method}` }
  } finally { stage.destroy() }
}

function comparePixels(base: Pixels, next: Pixels, lock?: Region) {
  // Half floats in the mask attachment are nonnegative. 0x3800 is 0.5.
  let changed = 0, protectedCount = 0, peak = 0
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 4) {
    const protectedPixel = base.masks[i] <= 0x3800 || (lock && x >= lock.left && x < lock.right && y >= lock.top && y < lock.bottom)
    if (protectedPixel && base.masks[i + 3]) protectedCount++
    let visible = false
    for (let j = i; j < i + 4; j++) {
      if (!Number.isFinite(base.material[j]) || !Number.isFinite(next.material[j])) throw Error('Invalid material output')
      if (protectedPixel && (base.material[j] !== next.material[j] || base.lit[j] !== next.lit[j])) throw Error('Changed a locked pixel')
      const delta = Math.abs(base.lit[j] - next.lit[j])
      peak = Math.max(peak, delta)
      if (delta > 2) visible = true
    }
    if (visible) changed++
  }
  return { changed, protectedCount, peak }
}

export function checkPanel(base: Frame, next: Frame, lock?: Region) {
  const { changed } = comparePixels(base, next, lock)
  if (!changed) throw Error('No visible difference')
  return changed
}

export function panelImage(frame: Pick<Pixels, 'lit'>, lock?: Region) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  canvas.style.width = '100%'
  const ctx = canvas.getContext('2d')!
  const pixels = ctx.createImageData(width, height)
  pixels.data.set(frame.lit)
  ctx.putImageData(pixels, 0, 0)
  if (lock) {
    ctx.strokeStyle = 'white'
    ctx.lineWidth = 4
    ctx.strokeRect(lock.left, lock.top, lock.right-lock.left, lock.bottom-lock.top)
  }
  return canvas
}

export function selectRegion(frame: Frame, change: (region: Region) => void) {
  const canvas = panelImage(frame)
  canvas.style.cssText += ';touch-action:none;cursor:crosshair'
  const position = (e: PointerEvent) => {
    const rect = canvas.getBoundingClientRect()
    return [Math.max(0, Math.min(width-1, Math.floor((e.clientX-rect.left)*width/rect.width))),
      Math.max(0, Math.min(height-1, Math.floor((e.clientY-rect.top)*height/rect.height)))]
  }
  let activePointer: number | null = null
  canvas.onpointerdown = e => {
    if (!e.isPrimary || activePointer !== null) return
    const pointerId = e.pointerId
    activePointer = pointerId
    const [x,y] = position(e)
    let captured = false
    try { canvas.setPointerCapture(pointerId); captured = true } catch {}
    const region = (event: PointerEvent) => {
      const [u,v] = position(event)
      return { left: Math.min(x,u), top: Math.min(y,v), right: Math.max(x,u)+1, bottom: Math.max(y,v)+1 }
    }
    const onWindowUp = (event: PointerEvent) => { if (event.pointerId === pointerId) finish(event, true) }
    const onWindowCancel = (event: PointerEvent) => { if (event.pointerId === pointerId) finish(event, false) }
    const stop = () => {
      if (activePointer !== pointerId) return
      activePointer = null
      canvas.onpointermove = canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = null
      if (!captured) {
        window.removeEventListener('pointerup', onWindowUp)
        window.removeEventListener('pointercancel', onWindowCancel)
      }
    }
    const finish = (event: PointerEvent | null, commit: boolean) => {
      if (activePointer !== pointerId) return
      stop()
      if (commit && event) change(region(event))
      else canvas.getContext('2d')!.drawImage(original, 0, 0)
    }
    canvas.onpointermove = event => {
      if (event.pointerId !== pointerId) return
      const r = region(event)
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(original,0,0)
      ctx.strokeStyle = 'white'
      ctx.lineWidth = 4
      ctx.strokeRect(r.left,r.top,r.right-r.left,r.bottom-r.top)
    }
    canvas.onpointerup = event => { if (event.pointerId === pointerId) finish(event, true) }
    canvas.onpointercancel = event => { if (event.pointerId === pointerId) finish(event, false) }
    canvas.onlostpointercapture = event => { if (event.pointerId === pointerId) finish(event, false) }
    if (!captured) {
      window.addEventListener('pointerup', onWindowUp)
      window.addEventListener('pointercancel', onWindowCancel)
    }
  }
  const original = panelImage(frame)
  return canvas
}

export function describeLock(frame: Pick<Pixels, 'masks'>, region?: Region) {
  if (!region) return 'Keep trim unchanged.'
  let min = 1, max = 0
  for (let y = region.top; y < region.bottom; y++) for (let x = region.left; x < region.right; x++) {
    const i = (y * width + x) * 4
    if (frame.masks[i] <= 0x3800) continue
    const half = frame.masks[i+2]
    const nv = ((half & 1023) + (half >= 1024 ? 1024 : 0)) * 2 ** (Math.max(1, half >> 10) - 25)
    min = Math.min(min, nv)
    max = Math.max(max, nv)
  }
  return min > max ? 'Only trim selected. Keep trim unchanged.' :
    `Keep trim and selected paint unchanged. Use the original expression for ndotv between ${Math.max(0,min-.001).toFixed(4)} and ${Math.min(1,max+.001).toFixed(4)} inclusive.`
}

type Variant = { build: number; capture(): Promise<Pixels>; measure(): Promise<number> }
const srgb = Uint8ClampedArray.from({ length: 256 }, (_, i) => {
  const x = i / 255
  return 255 * (x <= .0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - .055)
})

// The preview composites only onto paint. Keep the raw image filter reusable
// and time both kernels, excluding readback and display conversion.
function blurStage(device: GPUDevice, stage: Stage, definition: ImageEffect) {
  const graph = createRenderGraph(device)
  const input = device.createTexture({ format: 'rgba8unorm-srgb', size: [width, height],
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  const output = device.createTexture({ format: 'rgba8unorm', size: [width, height],
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC })
  const inputView = input.createView(), outputView = output.createView()
  const read = device.createBuffer({ size: width * height * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const previews: ReturnType<typeof createEffectPreview>[] = []
  let base: Pixels
  return {
    setPanel(panel: Pixels) {
      base = panel
      // Treat fully painted samples (half-float 1) as opaque and everything
      // else as transparent. Blurring coverage alongside colour prevents trim
      // leaking into adjacent paint without changing the two filter kernels.
      const pixels = new Uint32Array(panel.lit.slice().buffer)
      for (let i = 0; i < pixels.length; i++) if (panel.masks[i * 4] !== 0x3c00) pixels[i] = 0
      device.queue.writeTexture({ texture: input }, pixels, { bytesPerRow: width * 4 }, [width, height])
    },
    async compile(source: string): Promise<Variant> {
      const preview = createEffectPreview(device)
      previews.push(preview)
      const start = performance.now()
      await preview.apply(new Map([[definition.shader, source]]), definition)
      const build = performance.now() - start
      function record(timing?: GPUComputePassTimestampWrites) {
        graph.beginFrame()
        const a = graph.importTexture('panel', input, inputView)
        const b = graph.importTexture('soft', output, outputView)
        preview.schedule(graph, a, b, true, timing)
        const encoder = device.createCommandEncoder()
        graph.execute(encoder)
        return encoder
      }
      return {
        build, measure: () => stage.measureCommands(record),
        async capture() {
          const encoder = record()
          encoder.copyTextureToBuffer({ texture: output }, { buffer: read, bytesPerRow: width * 4 }, [width, height])
          device.queue.submit([encoder.finish()])
          await read.mapAsync(GPUMapMode.READ)
          try {
            const filtered = new Uint8Array(read.getMappedRange())
            const lit = base.lit.slice()
            for (let i = 0; i < lit.length; i += 4) {
              const coverage = filtered[i + 3]
              if (base.masks[i] !== 0x3c00 || !coverage) continue
              for (let j = i; j < i + 3; j++) lit[j] = srgb[Math.min(255, Math.round(255 * filtered[j] / coverage))]
            }
            return { ...base, lit }
          } finally { read.unmap() }
        },
      }
    },
    destroy() {
      for (const resource of [...previews, graph, input, output, read]) resource.destroy()
    },
  }
}

export async function inspectBudget(device: GPUDevice, mesh: string, approved: Material, candidate: Material | undefined,
  signal: AbortSignal, lock?: Region, blur?: { definition: ImageEffect; paint: Material }) {
  signal.throwIfAborted()
  const stage = createFixture(device)
  let filter: ReturnType<typeof blurStage> | undefined
  try {
    const paint = blur && await compilePanel(stage, blur.paint, mesh)
    if (blur) filter = blurStage(device, stage, blur.definition)
    const variants: Variant[] = []
    for (const material of candidate ? [approved, candidate] : [approved]) {
      signal.throwIfAborted()
      if (filter) variants.push(await filter.compile(material.source))
      else {
        const draw = await compilePanel(stage, material, mesh)
        variants.push({ build: draw.compileMs, capture: () => stage.capture(draw), measure: () => stage.measure(draw) })
      }
    }
    // Rotate first, then move only the key. Finish on the timing pose.
    const poses = []
    for (const pose of [2, 1, 0]) {
      signal.throwIfAborted()
      stage.pose(pose ? .24 : 0, pose === 2 ? [.6, -.45, 1] : [-.45, .7, 1])
      if (paint && filter) filter.setPanel(await stage.capture(paint))
      const a = await variants[0].capture()
      const b = candidate ? await variants[1].capture() : a
      const diff = comparePixels(a, b, lock)
      // Keep just the display bytes, not two full float attachments per pose.
      poses[pose] = { ...diff, lockHint: describeLock(a, lock), images: candidate ? [a.lit.slice(), b.lit.slice()] : [a.lit.slice()] }
    }
    const unsupported = device.adapterInfo?.isFallbackAdapter ? 'Software adapter. Use a hardware GPU to verify the budget.'
      : !device.features.has('timestamp-query') ? 'This device does not support GPU timestamps.' : null
    const cost = candidate && !unsupported
      ? await pairedCost(signal, i => variants[i].measure()) : null
    return { poses, build: variants.map(v => v.build), cost, unsupported }
  } finally {
    filter?.destroy()
    stage.destroy()
  }
}
