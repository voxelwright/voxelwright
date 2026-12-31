// Makes a page's WebGPU pictures visible to the browser's own (page.screenshot, a screencast). In headless Chrome on an
// NVIDIA card neither the browser nor a 2D canvas's drawImage gets anything but black from a WebGPU canvas. So each such
// canvas is copied out on the GPU right after the frame that drew it, read back, and drawn on an ordinary canvas laid
// over it. It costs the page frames: never mirror a page whose speed is being measured.

declare global {
  /** Put there by `mirrorPage`. */
  var __vwMirrorFlush: (timeoutMs?: number) => Promise<boolean>
}

/** What is kept for one WebGPU canvas. */
interface Mirrored { device: GPUDevice; format: GPUTextureFormat; spare: GPUBuffer[]; made: number; paintedSeq: number; copy?: HTMLCanvasElement; pen?: CanvasRenderingContext2D }
/** A call of `__vwMirrorFlush` waiting for its frame. */
interface Waiter { want: number; resolve: (painted: boolean) => void; timer: number | ReturnType<typeof setTimeout> }

/** Call before the first `goto`. */
export async function mirrorPage(context) {
  await context.addInitScript(() => {
    if (typeof GPUCanvasContext === 'undefined') return
    const P = GPUCanvasContext.prototype, configure = P.configure, current = P.getCurrentTexture, submit = GPUQueue.prototype.submit
    /** Each context's device and format, its canvas's copy, and the buffers its frames are read through. */
    const known = new Map<GPUCanvasContext, Mirrored>(), drawn = new Map<GPUCanvasContext, GPUTexture>()
    // `seq` counts every canvas's frames; `worldSeq` is the world's last one drawn, read or not, `worldPainted` its last one laid down.
    let due = false, seq = 0, worldSeq = 0, worldPainted = 0
    const waiters: Waiter[] = []
    const wakeWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (worldPainted >= waiters[i].want) {
          const w = waiters.splice(i, 1)[0]
          clearTimeout(w.timer)
          w.resolve(true)
        }
      }
    }
    /** Resolves once the main WebGPU canvas has completed a readback + blit for a frame submitted after this call: true, or false if none came in time.
     * A resting engine submits no more, so there it is the world's last frame that is waited for, if it is not laid down already (#3004). */
    globalThis.__vwMirrorFlush = (timeoutMs = 5000) => {
      const last = globalThis.engine?.resting ? worldSeq : 0
      if (last > 0 && worldPainted >= last) return Promise.resolve(true)
      const want = last || seq + 1
      return new Promise<boolean>((resolve) => {
        const w: Waiter = { want, resolve, timer: 0 }
        w.timer = setTimeout(() => {
          const idx = waiters.indexOf(w)
          if (idx >= 0) waiters.splice(idx, 1)
          resolve(false)
        }, timeoutMs)
        waiters.push(w)
      })
    }
    P.configure = function (d) {
      known.set(this, { ...known.get(this), device: d.device, format: d.format, spare: [], made: 0, paintedSeq: 0 })
      return configure.call(this, { ...d, usage: (d.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC })
    }
    P.getCurrentTexture = function () { const t = current.call(this); drawn.set(this, t); return t }
    GPUQueue.prototype.submit = function (list: Iterable<GPUCommandBuffer>): undefined {
      submit.call(this, list)
      // Once the frame's own code has run out: the texture lives to the end of this task.
      if (drawn.size && !due) { due = true; queueMicrotask(() => { due = false; for (const [c, t] of drawn) mirror(c, t); drawn.clear() }) }
    }
    const lay = (canvas, k) => {
      const world = canvas.parentElement === document.body, style = getComputedStyle(canvas)
      if (!k.copy) { k.copy = document.createElement('canvas'); k.copy.dataset.hwOverlay = 'mirror'; k.pen = k.copy.getContext('2d') }
      if (canvas.nextSibling !== k.copy) canvas.after(k.copy)
      // (The world's canvas is fixed too, and not always the size of the window: the podium's reaches above it on a phone.)
      Object.assign(k.copy.style, { position: world ? 'fixed' : 'absolute', inset: 'auto', left: `${canvas.offsetLeft}px`, top: `${canvas.offsetTop}px`, width: `${canvas.offsetWidth}px`, height: `${canvas.offsetHeight}px` },
      { margin: '0', pointerEvents: 'none', zIndex: style.zIndex, opacity: style.opacity, objectFit: style.objectFit, borderRadius: style.borderRadius, display: style.display, visibility: style.visibility === 'visible' ? '' : style.visibility })
    }
    const mirror = (context, texture) => {
      const canvas = context.canvas, k = known.get(context)
      if (!k || !(canvas instanceof HTMLCanvasElement) || !canvas.isConnected || !/^(bgra|rgba)8unorm/.test(k.format)) return
      const isWorld = canvas.parentElement === document.body
      // Counted before a buffer is found: a last frame that goes without must not leave an older one passing for it.
      const frameSeq = ++seq
      if (isWorld) worldSeq = frameSeq
      const { width, height } = texture, stride = Math.ceil(width * 4 / 256) * 256, size = stride * height
      k.spare = k.spare.filter((b) => b.size === size || (b.destroy(), k.made--, false))
      const cap = waiters.length ? 8 : 4
      const buffer = k.spare.pop() ?? (k.made < cap ? (k.made++, k.device.createBuffer({ label: 'test-mirror', size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })) : null)
      if (!buffer) return // (The last four are still on their way: this frame goes without.)
      const encoder = k.device.createCommandEncoder({ label: 'test-mirror' })
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: stride }, [width, height])
      submit.call(k.device.queue, [encoder.finish()])
      buffer.mapAsync(GPUMapMode.READ).then(() => {
        const opaque = isWorld, form = (k.format.startsWith('bgra') ? 'BGR' : 'RGB') + (opaque ? 'X' : 'A')
        const frame = new VideoFrame(buffer.getMappedRange(), { format: form as VideoPixelFormat, codedWidth: width, codedHeight: height, layout: [{ offset: 0, stride }], timestamp: 0 })
        if (canvas.isConnected && frameSeq > k.paintedSeq) {
          k.paintedSeq = frameSeq
          lay(canvas, k)
          if (k.copy!.width !== width || k.copy!.height !== height) { k.copy!.width = width; k.copy!.height = height } else k.pen!.clearRect(0, 0, width, height)
          k.pen!.drawImage(frame, 0, 0)
        }
        frame.close(); buffer.unmap(); k.spare.push(buffer)
        if (isWorld && frameSeq > worldPainted) {
          worldPainted = frameSeq
          wakeWaiters()
        }
      }).catch((e) => { k.made--; console.warn('mirror:', e.message) })
    }
  })
}
