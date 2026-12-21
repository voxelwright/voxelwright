// Uploads large GPU data across frames instead of in one task (#2269).
//
// A `queue.writeTexture` / `writeBuffer` / `mappedAtCreation` copy runs on the page's thread and, in Chrome, also feeds
// the GPU process's command stream: tens of megabytes in one task hold the thread and the queue for hundreds of
// milliseconds (a sculpted car's high tier is 14-55 MB of RGBA8 textures plus its geometry, and it streams in whenever
// a car comes within 24 m). This writes at most `budgetBytes` in one task and waits for the next frame before writing
// more, so a load costs a few milliseconds a frame for a few frames rather than one stall.
//
// Asset-agnostic: it knows buffers, textures and bytes, not cars. Each task's writes are noted in the stall-blame ring
// as an `upload`, so a frame stall a report still sees names the upload instead of `gpu-queue pending`.
// Strictly erasable TypeScript (Node strips the types): the check drives it with a fake device.

import { noteBusy } from './stall-blame.ts'

/** Bytes written in one task before waiting for the next frame: about 2-5 ms of copying on a desktop. */
export const SLICED_UPLOAD_BUDGET_BYTES = 4 * 1024 * 1024

export interface SlicedUploadOptions {
  /** Most bytes written in one task (one slice); a single row of a texture wider than this is still written whole. */
  readonly budgetBytes?: number
  /** Resolves when the next slice may run: the next animation frame on a page, a macrotask elsewhere. */
  readonly nextFrame?: () => Promise<void>
  /** The stall-blame name of the work (`upload` spans are noted under it). */
  readonly name?: string
}

export interface SlicedTextureImage {
  readonly width: number
  readonly height: number
  /** RGBA8 levels, largest first (`width >> k` by `height >> k`, at least 1). */
  readonly levels: readonly Uint8Array[]
}

const defaultNextFrame = (): Promise<void> =>
  new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve())
    else setTimeout(resolve, 0)
  })

/**
 * One upload's writer: call `buffer` and `texture` (awaiting each) and the writes are spread over frames, never more
 * than `budgetBytes` in a task. `finish()` notes the last slice; call it when done (or abandoned).
 */
export function createSlicedUpload(device: GPUDevice, opts: SlicedUploadOptions = {}) {
  const budget = Math.max(4096, Math.floor(opts.budgetBytes ?? SLICED_UPLOAD_BUDGET_BYTES))
  const nextFrame = opts.nextFrame ?? defaultNextFrame
  const name = opts.name ?? 'sliced upload'
  let spent = 0
  let sliceStart = -1
  let slices = 0
  let bytes = 0

  const closeSlice = (): void => {
    if (sliceStart >= 0) noteBusy('upload', name, sliceStart, performance.now())
    sliceStart = -1
    spent = 0
  }
  /** Waits for the next frame first when `n` more bytes would take this task over its budget. */
  const room = async (n: number): Promise<void> => {
    if (spent > 0 && spent + n > budget) {
      closeSlice()
      await nextFrame()
    }
    if (sliceStart < 0) {
      sliceStart = performance.now()
      slices++
    }
  }
  const spend = (n: number): void => {
    spent += n
    bytes += n
  }

  /** A buffer of `src` (padded to 4 bytes) for `usage`, written in slices; `COPY_DST` is added to `usage`. */
  async function buffer(label: string, src: ArrayBufferView | ArrayBuffer, usage: GPUBufferUsageFlags): Promise<GPUBuffer> {
    const view = src instanceof ArrayBuffer ? new Uint8Array(src) : new Uint8Array(src.buffer, src.byteOffset, src.byteLength)
    const size = Math.max(4, (view.byteLength + 3) & ~3)
    const buf = device.createBuffer({ label, usage: usage | GPUBufferUsage.COPY_DST, size })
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

  return {
    buffer,
    texture,
    finish: closeSlice,
    /** Tasks the writes were spread over so far, and the bytes written. */
    get slices() { return slices },
    get bytes() { return bytes },
  }
}
