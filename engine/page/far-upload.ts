// Puts a far tile's faces on the GPU a slice at a time (#958). A tile's faces were one `queue.writeBuffer`: 3.4 MB for
// a dense one, 34 to 39 ms on the page's thread (the page waiting on a GPU process that is busy drawing), twice in a
// chase, each a 60 ms frame. Now each call carries at most `FAR_CHUNK_BYTES`, each in its own slot of the upload
// budget (far.ts `withUploadSlot`), so a frame holds the thread for one slice and the next frame takes the next.
// The tile is handed over (`done`) only once its last slice is written: until then it is not held, so no frame draws
// a half-written range, and the tiles already uploaded are drawn as they were.

/** Bytes a call writes at most: 13,107 faces of 20 bytes, so a slice ends on a face and a multiple of 4 as `writeBuffer` needs. */
export const FAR_CHUNK_BYTES = 13_107 * 20

/** What a slice is run in: the upload budget's slot, which waits for a frame when this one has had its share. */
export type FaceSlot = <T>(bytes: number, work: () => T) => Promise<T>

/** The calls of the device the upload makes. */
export interface FaceDevice {
  createBuffer(descriptor: GPUBufferDescriptor): GPUBuffer
  queue: { writeBuffer(buffer: GPUBuffer, bufferOffset: number, data: Uint8Array<ArrayBuffer>, dataOffset: number, size: number): void }
}

/**
 * Writes `faces` into a new vertex buffer, `FAR_CHUNK_BYTES` a call, each call in its own `slot`; `done` is called
 * with the buffer from inside the last slot, once every byte is in. A failed slice destroys the buffer and throws.
 * `into`: a run of a page of many tiles' faces to write instead of a buffer of its own (far-cull.ts), given back on a failure.
 * `gone`: asked before each slice; once it says so nothing more is written, `done` is not called and the place is let go.
 */
export async function uploadFaces(
  device: FaceDevice,
  label: string,
  faces: Uint8Array<ArrayBuffer>,
  slot: FaceSlot,
  done: (buffer: GPUBuffer) => void,
  into: { readonly buffer: GPUBuffer; readonly first: number; give(): void } | null = null,
  gone: () => boolean = () => false,
): Promise<void> {
  const total = faces.byteLength
  const from = into ? into.first * 20 : 0
  const buffer = into ? into.buffer : await slot(0, () => device.createBuffer({ label, size: Math.max(20, total), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }))
  const letGo = () => { if (into) into.give(); else buffer.destroy() }
  try {
    if (total === 0) await slot(0, () => gone() ? letGo() : done(buffer))
    for (let at = 0; at < total; at += FAR_CHUNK_BYTES) {
      const length = Math.min(FAR_CHUNK_BYTES, total - at)
      const last = at + length >= total
      const stop = await slot(length, () => {
        if (gone()) return true
        device.queue.writeBuffer(buffer, from + at, faces, at, length)
        if (last) done(buffer)
        return false
      })
      if (stop) { letGo(); return }
    }
  } catch (e) {
    letGo()
    throw e
  }
}
