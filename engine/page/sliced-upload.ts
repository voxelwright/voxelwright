// Uploads large GPU data across frames instead of in one task (#2269).
//
// A `queue.writeTexture` / `writeBuffer` / `mappedAtCreation` copy runs on the page's thread and, in Chrome, also feeds
// the GPU process's command stream: tens of megabytes in one task hold the thread and the queue for hundreds of
// milliseconds (a sculpted car's high tier is 20-121 MB of raw textures and geometry, and it streams in whenever
// a car comes within 24 m). This writes at most `budgetBytes` in one task and waits for the next frame before writing
// more, so a load costs a few milliseconds a frame for a few frames rather than one stall.
//
// Asset-agnostic: it knows buffers, textures and bytes, not cars. Each task's writes are noted in the stall-blame ring
// as an `upload`, so a frame stall a report still sees names the upload instead of `gpu-queue pending`.
// Strictly erasable TypeScript (Node strips the types): the check drives it with a fake device.

import { noteBusy } from './stall-blame.ts'
import { RAW_BAND_UNIFORM_BYTES, rawBandRows, type CompressedSpec, type TextureCompressor } from './tex-compress.ts'

/** Bytes written in one task before waiting for the next frame. At half this, street cars 60-200 m away stood undrawn
 *  longer than with one whole upload: a car shows only once all of it is written. */
export const SLICED_UPLOAD_BUDGET_BYTES = 8 * 1024 * 1024

export interface UploadPaceOptions {
  /** Most bytes written per window, across every upload sharing the pace; one texture row wider than this is still written whole. */
  readonly budgetBytes?: number
  /** Resolves at the next frame: the next animation frame on a page, a macrotask elsewhere. */
  readonly nextFrame?: () => Promise<void>
  /** Shortest time between windows, whatever the display's refresh: a 165 Hz panel's frames come 3 to a 55 fps lock. */
  readonly minIntervalMs?: number
  /** True while nothing of the world shows (the opaque loader is up): writes then go as they come, for no frame waits on them. */
  readonly unseen?: () => boolean
}

export interface SlicedUploadOptions extends UploadPaceOptions {
  /** The pace to share with other uploads (one is made for this upload alone otherwise). */
  readonly pace?: UploadPace
  /** The stall-blame name of the work (`upload` spans are noted under it). */
  readonly name?: string
  /** Asked before every write: once false the next write throws an `AbortError` instead (the car was dropped, the street unloaded). */
  readonly wanted?: () => boolean
}

export interface SlicedTextureImage {
  readonly width: number
  readonly height: number
  /** RGBA8 levels, largest first (`width >> k` by `height >> k`, at least 1). */
  readonly levels: readonly Uint8Array[]
}

/** A hidden tab gets no animation frames: an upload then goes on by this clock, or it would hold its car's decoded data for as long as the tab is away. */
const HIDDEN_FRAME_MS = 250

const defaultNextFrame = (): Promise<void> =>
  new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame !== 'function') { setTimeout(resolve, 0); return }
    const late = setTimeout(resolve, HIDDEN_FRAME_MS)
    requestAnimationFrame(() => { clearTimeout(late); resolve() })
  })

/** What a writer throws once its upload is not wanted any more (`SlicedUploadOptions.wanted`). */
export const abandonedUpload = (name: string): Error => {
  const err = new Error(`${name}: not wanted any more`)
  err.name = 'AbortError'
  return err
}

export type UploadPace = ReturnType<typeof createUploadPace>

/**
 * The byte budget every upload sharing it draws on: at most `budgetBytes` a window, and a new window no sooner than the
 * next frame and `minIntervalMs` after the last one opened. Concurrent uploads wait for the same window, so two cars
 * loading at once still write one budget a frame between them, not two.
 */
export function createUploadPace(opts: UploadPaceOptions = {}) {
  const budget = Math.max(4096, Math.floor(opts.budgetBytes ?? SLICED_UPLOAD_BUDGET_BYTES))
  const nextFrame = opts.nextFrame ?? defaultNextFrame
  const minInterval = Math.max(0, opts.minIntervalMs ?? (opts.nextFrame ? 0 : 16))
  let spent = 0
  let opened = -Infinity
  let waiting: Promise<void> | null = null
  const turn = async (): Promise<void> => {
    do await nextFrame()
    while (performance.now() - opened < minInterval)
    spent = 0
    opened = performance.now()
  }
  return {
    budget,
    /** Whether `n` more bytes fit in the current window now. */
    fits(n: number): boolean { return spent === 0 || spent + n <= budget || opts.unseen?.() === true },
    /** Takes `n` bytes of a window, waiting for one with room (opening new ones as frames pass). The check and the
     *  take happen in one step, so uploads resuming together cannot both fill the same window. */
    async take(n: number): Promise<void> {
      if (opts.unseen?.()) return
      while (spent > 0 && spent + n > budget) {
        waiting ??= turn().finally(() => { waiting = null })
        await waiting
      }
      if (opened === -Infinity) opened = performance.now()
      spent += n
    },
  }
}

/**
 * One upload's writer: call `buffer` and `texture` (awaiting each) and the writes are spread over frames, never more
 * than the pace's budget in a window. `finish()` notes the last slice; call it when done. Until then everything it made
 * is its own: `abandon()` destroys it all, for a load that failed or is not wanted any more.
 */
export function createSlicedUpload(device: GPUDevice, opts: SlicedUploadOptions = {}) {
  const pace = opts.pace ?? createUploadPace(opts)
  const budget = pace.budget
  const name = opts.name ?? 'sliced upload'
  let sliceStart = -1
  let slices = 0
  let bytes = 0
  const made: { destroy(): void }[] = []

  const closeSlice = (): void => {
    if (sliceStart >= 0) noteBusy('upload', name, sliceStart, performance.now())
    sliceStart = -1
  }
  /** Throws an `AbortError` once the upload is not wanted (`wanted`). */
  const stillWanted = (): void => { if (opts.wanted?.() === false) throw abandonedUpload(name) }
  /** Waits for room in the pace's window when `n` more bytes would take it over its budget. */
  const room = async (n: number): Promise<void> => {
    if (!pace.fits(n)) closeSlice() // the time waiting is not this upload's work
    await pace.take(n)
    stillWanted()
    if (sliceStart < 0) {
      sliceStart = performance.now()
      slices++
    }
  }
  const spend = (n: number): void => {
    bytes += n
  }

  /** A buffer of `src` (padded to 4 bytes) for `usage`, written in slices; `COPY_DST` is added to `usage`. */
  async function buffer(label: string, src: ArrayBufferView | ArrayBuffer, usage: GPUBufferUsageFlags): Promise<GPUBuffer> {
    const view = src instanceof ArrayBuffer ? new Uint8Array(src) : new Uint8Array(src.buffer, src.byteOffset, src.byteLength)
    const size = Math.max(4, (view.byteLength + 3) & ~3)
    const buf = device.createBuffer({ label, usage: usage | GPUBufferUsage.COPY_DST, size })
    made.push(buf)
    const whole = view.byteLength & ~3
    const chunkMax = Math.max(4, budget & ~3)
    for (let at = 0; at < whole;) {
      const n = Math.min(chunkMax, whole - at)
      await room(n)
      device.queue.writeBuffer(buf, at, view as Uint8Array<ArrayBuffer>, at, n)
      spend(n)
      at += n
    }
    if (whole < view.byteLength) {
      const tail = new Uint8Array(4)
      tail.set(view.subarray(whole))
      await room(4)
      device.queue.writeBuffer(buf, whole, tail, 0, 4)
      spend(4)
    }
    return buf
  }

  /** A texture of `image`'s levels, each written in bands of rows that fit the budget. */
  async function texture(descriptor: GPUTextureDescriptor, image: SlicedTextureImage): Promise<GPUTexture> {
    const tex = device.createTexture(descriptor)
    made.push(tex)
    for (let k = 0; k < image.levels.length; k++) {
      const level = image.levels[k]
      const w = Math.max(1, image.width >> k)
      const h = Math.max(1, image.height >> k)
      const rowBytes = w * 4
      const bandRows = Math.max(1, Math.floor(budget / rowBytes))
      for (let y = 0; y < h;) {
        const rows = Math.min(bandRows, h - y)
        const n = rows * rowBytes
        await room(n)
        device.queue.writeTexture(
          { texture: tex, mipLevel: k, origin: { x: 0, y } },
          level as Uint8Array<ArrayBuffer>,
          { offset: y * rowBytes, bytesPerRow: rowBytes, rowsPerImage: rows },
          [w, rows],
        )
        spend(n)
        y += rows
      }
    }
    return tex
  }

  /**
   * A block-compressed texture of `image`'s levels (tex-compress.ts): each band is written raw and encoded on the GPU
   * in the same window, so the budget counts the raw bytes the page sends, not the quarter that is kept.
   */
  async function compressed(descriptor: GPUTextureDescriptor, image: SlicedTextureImage, compressor: TextureCompressor, spec: CompressedSpec): Promise<GPUTexture> {
    await compressor.ready(spec.codec)
    const tex = device.createTexture(descriptor)
    made.push(tex)
    // Weight each GPU-compressed band against the per-frame budget so BC7/ASTC encoding spreads smoothly across frames (#2855).
    const compressedWeight = budget >= 1024 * 1024 ? 4 : 1
    for (let k = 0; k < Math.min(image.levels.length, spec.mipLevelCount); k++) {
      const w = Math.max(1, spec.width >> k)
      const h = Math.max(1, spec.height >> k)
      const bandRows = rawBandRows(spec, w, Math.min(131_072, budget / 4))
      for (let y = 0; y < h; y += bandRows) {
        const rows = Math.min(bandRows, h - y)
        const n = rows * w * 4 + RAW_BAND_UNIFORM_BYTES
        await room(Math.min(budget, n * compressedWeight))
        compressor.encodeRawBand(image.levels[k], tex, spec, k, y, rows)
        spend(n)
      }
    }
    return tex
  }

  return {
    buffer,
    texture,
    compressed,
    stillWanted,
    finish(): void { closeSlice(); made.length = 0 },
    /** Destroys what was made and not finished, once the GPU is done with the writes in flight. */
    abandon(): void {
      closeSlice()
      const doomed = made.splice(0)
      const free = () => { for (const r of doomed) r.destroy() }
      void device.queue.onSubmittedWorkDone().then(free, free)
    },
    /** Tasks the writes were spread over so far, and the bytes written. */
    get slices() { return slices },
    get bytes() { return bytes },
  }
}
