import { createIdleWorker } from './idle-worker.ts'

/**
 * A picture file as a chain of ever smaller bitmaps, made in a worker (`mip-pictures-worker.ts`). The browser makes a
 * smaller bitmap out of a bigger one on the thread that asks for it, whatever its promise suggests: a person's seven
 * textures, 2048 pixels wide, held a frame up for 12 to 17 ms each as somebody new came into the street (#2590).
 */
export interface MipPictureAsk {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly mimeType: string
  /** Neither side of the largest bitmap is longer than this. */
  readonly maxSide: number
}
export interface MipPicture { width: number; height: number; bitmaps: ImageBitmap[] }

const PLAIN = { colorSpaceConversion: 'none', premultiplyAlpha: 'none' } as const

/** Makes the chain on this thread. */
export async function makeMipPicture({ bytes, mimeType, maxSide }: MipPictureAsk): Promise<MipPicture> {
  const smaller = (from: ImageBitmap, width: number, height: number) =>
    createImageBitmap(from, { resizeWidth: Math.max(1, width), resizeHeight: Math.max(1, height), resizeQuality: 'high', ...PLAIN })
  const raw = await createImageBitmap(new Blob([bytes], { type: mimeType || 'image/png' }), PLAIN)
  let full = raw
  const longest = Math.max(raw.width, raw.height)
  if (longest > maxSide) {
    try {
      full = await smaller(raw, Math.round(raw.width * maxSide / longest), Math.round(raw.height * maxSide / longest))
    } finally {
      raw.close()
    }
  }
  const bitmaps = [full]
  try {
    const mips = Math.floor(Math.log2(Math.max(full.width, full.height))) + 1
    for (let level = 1; level < mips; level++) bitmaps.push(await smaller(full, full.width >> level, full.height >> level))
    return { width: full.width, height: full.height, bitmaps }
  } catch (e) {
    for (const b of bitmaps) b.close()
    throw e
  }
}

const maker = createIdleWorker<MipPictureAsk, MipPicture>(() => new Worker(new URL('./mip-pictures-worker.ts', import.meta.url), { type: 'module', name: 'mip-pictures' }))

/** Makes the chain in the worker; where there are no workers, or this one will not start, on this thread. */
export async function mipPicture(ask: MipPictureAsk): Promise<MipPicture> {
  if (typeof Worker === 'undefined') return makeMipPicture(ask)
  // (A copy of these bytes alone: they are a part of a whole person's file, and all of it would be sent along.)
  const bytes = ask.bytes.slice()
  return await maker.ask({ ...ask, bytes }, [bytes.buffer]) ?? makeMipPicture(ask)
}
