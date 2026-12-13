// A fixed light, camera and static surface. Compare linear channels before
// lighting, but require a visible change in the actual displayed colours.
import { createFixture, width, height } from '../shader/offscreen.ts'
import { compileShader, packParams } from '../shader/index.ts'
import { fragmentShader } from '../shader/fragment.ts'
import type { Material } from '../shader/material.ts'

export type Region = { left: number; top: number; right: number; bottom: number }
export type Frame = Awaited<ReturnType<typeof renderPanel>>

export async function renderPanel(device: GPUDevice, material: Material, mesh: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const program = compileShader(material.source)
  if (!program.ok) throw Error(program.diagnostics[0].message)
  const stage = createFixture(device)
  try {
    stage.pose(0, [-.45, .7, 1])
    const draw = await stage.compile(fragmentShader(program), packParams(program.ir, material.instances[mesh]))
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

export function checkPanel(base: Frame, next: Frame, lock?: Region) {
  // Half floats in the mask attachment are nonnegative. 0x3800 is 0.5.
  let changed = 0
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 4) {
    const protectedPixel = base.masks[i] <= 0x3800 || (lock && x >= lock.left && x < lock.right && y >= lock.top && y < lock.bottom)
    let visible = false
    for (let j = i; j < i + 4; j++) {
      if (!Number.isFinite(next.material[j])) throw Error('Invalid material output')
      if (protectedPixel && base.material[j] !== next.material[j]) throw Error('Changed a locked pixel')
      if (Math.abs(base.lit[j] - next.lit[j]) > 2) visible = true
    }
    if (visible) changed++
  }
  if (!changed) throw Error('No visible difference')
  return changed
}

export function panelImage(frame: Frame, lock?: Region) {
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
  canvas.onpointerdown = e => {
    if (!e.isPrimary) return
    const [x,y] = position(e)
    canvas.setPointerCapture(e.pointerId)
    const region = (event: PointerEvent) => {
      const [u,v] = position(event)
      return { left: Math.min(x,u), top: Math.min(y,v), right: Math.max(x,u)+1, bottom: Math.max(y,v)+1 }
    }
    canvas.onpointermove = event => {
      const r = region(event)
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(original,0,0)
      ctx.strokeStyle = 'white'
      ctx.lineWidth = 4
      ctx.strokeRect(r.left,r.top,r.right-r.left,r.bottom-r.top)
    }
    canvas.onpointerup = event => change(region(event))
    canvas.onlostpointercapture = () => { canvas.onpointermove = canvas.onpointerup = null }
  }
  const original = panelImage(frame)
  return canvas
}

export function describeLock(frame: Frame, region?: Region) {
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
