// The page's clock and the frame recorder. Every frame is 1/60 s of page time and waits for the physics worker, so a take
// is the same however slow the machine is. `take.at(ms)` starts the clock, `take.seed(n)` fixes Math.random, and
// `take.frames(n)` waits n frames. While `__rec.active`, each drawn frame is read back and posted to the film set.
// set.ts sends `browserInit` into the page, so it may use nothing of this module but types.
import type { FilmEngine } from './director.ts'

/** The page's clock while a film is shot. */
export interface PageClock {
  /** Starts the clock at `ms` of page time, or a second from now if that is past. */
  at(ms: number): void
  /** Fixes Math.random from here on. */
  seed(n: number): void
  frames(n: number): Promise<void>
}

/** What is being filmed, and how far it has come. The times are totals in milliseconds. */
export interface FrameRecorder {
  active: boolean
  /** A frame is on its way from the GPU to the film set. */
  busy: boolean
  frames: number
  maxFrames: number
  shotId: string
  error: string | null
  /** Called once: with the last frame in, or on an error. */
  doneResolve: (() => void) | null
  mapMs: number
  encMs: number
  postMs: number
}

/** A canvas as it was configured last, and the buffer its frames are read back through. */
interface Readback { device: GPUDevice; format: GPUTextureFormat; buf: GPUBuffer | null; bufSize: number }

declare global {
  var take: PageClock
  var __rec: FrameRecorder
}

export const browserInit = () => {
  const FRAME = 1000 / 60
  const real = performance.now.bind(performance)
  const dice = Math.random
  const ask = requestAnimationFrame.bind(globalThis)
  const drop = cancelAnimationFrame.bind(globalThis)
  const asked = new Map<number, number>()
  let base: number | null = null, shown = 0, began = 0, seed: number | null = null, held = false, ids = 0

  const rec: FrameRecorder = (globalThis.__rec = {
    active: false, busy: false, frames: 0, maxFrames: 0, shotId: '',
    error: null, doneResolve: null, mapMs: 0, encMs: 0, postMs: 0,
  })

  const waits = () => rec.busy || (!!(globalThis.engine as FilmEngine | undefined)?.clocks?.solving && real() - began < 5000)

  performance.now = () => (base === null ? real() : base + Math.min(real() - began, FRAME * 0.98))
  globalThis.requestAnimationFrame = (each) => {
    const id = ++ids
    const wait = () => asked.set(id, ask((ts) => {
      if (base !== null && ts !== shown) {
        shown = ts
        held = waits()
        if (!held) { began = real(); base += FRAME }
      }
      if (base !== null && held) return wait()
      asked.delete(id)
      each(base ?? ts)
    }))
    wait()
    return id
  }
  globalThis.cancelAnimationFrame = (id) => { drop(asked.get(id) ?? 0); asked.delete(id) }
  Math.random = () => {
    if (seed === null) return dice()
    seed = (seed + 0x6d2b79f5) | 0
    let h = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    h = (h + Math.imul(h ^ (h >>> 7), 61 | h)) ^ h
    return ((h ^ (h >>> 14)) >>> 0) / 4294967296
  }
  globalThis.take = {
    at(ms: number) { base = ms < performance.now() ? performance.now() + 1000 : ms; began = real() },
    seed(n: number) { seed = n | 0 },
    frames: (n: number) => new Promise<void>((done) => {
      const step = () => { if (n-- <= 0) done(); else globalThis.requestAnimationFrame(step) }
      step()
    }),
  }

  if (typeof GPUCanvasContext !== 'undefined') {
    const P = GPUCanvasContext.prototype
    const configure = P.configure
    const current = P.getCurrentTexture
    const submit = GPUQueue.prototype.submit
    const known = new Map<GPUCanvasContext, Readback>()
    const drawn = new Map<GPUCanvasContext, GPUTexture>()
    let due = false
    let oc: OffscreenCanvas | null = null, octx: OffscreenCanvasRenderingContext2D | null = null

    P.configure = function (d) {
      known.set(this, { ...known.get(this), device: d.device, format: d.format, buf: null, bufSize: 0 })
      return configure.call(this, { ...d, usage: (d.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC })
    }
    P.getCurrentTexture = function () {
      const t = current.call(this)
      if (this.canvas instanceof HTMLCanvasElement && this.canvas.parentElement === document.body) drawn.set(this, t)
      return t
    }
    GPUQueue.prototype.submit = function (list) {
      submit.call(this, list)
      if (drawn.size && !due) {
        due = true
        queueMicrotask(() => {
          due = false
          const pair = drawn.entries().next().value
          drawn.clear()
          if (!pair || !rec.active || rec.busy) return
          const [ctx, texture] = pair
          const k = known.get(ctx)
          if (!k) return
          rec.busy = true
          const t0 = real()
          const { width, height } = texture
          const stride = Math.ceil((width * 4) / 256) * 256
          const size = stride * height
          if (!k.buf || k.bufSize !== size) {
            if (k.buf) k.buf.destroy()
            k.buf = k.device.createBuffer({ label: 'trailer-readback', size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
            k.bufSize = size
          }
          const enc = k.device.createCommandEncoder({ label: 'trailer-copy' })
          enc.copyTextureToBuffer({ texture }, { buffer: k.buf, bytesPerRow: stride }, [width, height])
          submit.call(k.device.queue, [enc.finish()])
          const vfFmt = k.format.startsWith('bgra') ? 'BGRX' : 'RGBX'
          k.buf.mapAsync(GPUMapMode.READ).then(async () => {
            try {
              const t1 = real()
              rec.mapMs += t1 - t0
              if (!oc || oc.width !== width || oc.height !== height) {
                oc = new OffscreenCanvas(width, height)
                octx = oc.getContext('2d', { alpha: false })
              }
              const vf = new VideoFrame(k.buf!.getMappedRange(), {
                format: vfFmt, codedWidth: width, codedHeight: height,
                layout: [{ offset: 0, stride }], timestamp: 0,
              })
              octx!.drawImage(vf, 0, 0)
              vf.close()
              k.buf!.unmap()
              const blob = await oc.convertToBlob({ type: 'image/jpeg', quality: 0.98 })
              const t2 = real()
              rec.encMs += t2 - t1
              const res = await fetch(`/_jframe?id=${encodeURIComponent(rec.shotId)}&w=${width}&h=${height}&n=${rec.frames}`, {
                method: 'POST',
                body: blob,
              })
              rec.postMs += real() - t2
              if (!res.ok) throw new Error(`frame post HTTP ${res.status}`)
              rec.frames++
              if (rec.frames >= rec.maxFrames) {
                rec.active = false
                if (rec.doneResolve) { const fn = rec.doneResolve; rec.doneResolve = null; fn() }
              }
            } catch (err) {
              rec.error = String(err)
              rec.active = false
              if (rec.doneResolve) { const fn = rec.doneResolve; rec.doneResolve = null; fn() }
            } finally {
              rec.busy = false
            }
          }).catch((err) => {
            rec.error = String(err)
            rec.active = false
            rec.busy = false
            if (rec.doneResolve) { const fn = rec.doneResolve; rec.doneResolve = null; fn() }
          })
        })
      }
    }
  }
}
