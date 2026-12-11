import { decodeHuskMips } from './husk-mips.ts'

// Decodes a mesh car's texture and makes its mips off the page's thread (#961). Chrome resizes an ImageBitmap on the
// thread that asks (`createImageBitmap(bitmap, { resizeWidth })`): eleven resizes of a 2K map held the page's thread
// about 400 ms over a three-car load on an integrated GPU. The page posts a PNG's bytes; this worker posts each mip
// back as it is made, smallest first, its bitmap transferred, so the page's copy queue fills as before. The outside
// colour's mean luminance (the paint's recolour reference) is measured here too, from a 16-32 px mip.

/** The page asks: decode `bytes` (transferred) and post `mips` levels, the smallest first. */
export interface HuskDecodeAsk { id: number; bytes: ArrayBuffer; mips: number; refLum: boolean }
/** One mip (`bitmap` transferred), the paint's reference luminance once, then `done`; or an `error`. */
export type HuskDecodeReply =
  | { id: number; level: number; bitmap: ImageBitmap; refLum?: number }
  | { id: number; done: true }
  | { id: number; error: string }

// Only as a worker (the page imports nothing from here but types, which are erased).
if (typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== 'undefined' && typeof document === 'undefined') {
  const post = (m: HuskDecodeReply, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer)
  self.onmessage = async (e: MessageEvent<HuskDecodeAsk>) => {
    const { id, bytes, mips, refLum } = e.data
    try {
      await decodeHuskMips(bytes, mips, refLum, (level, bitmap, lum) => post({ id, level, bitmap, ...(lum !== undefined ? { refLum: lum } : {}) }, [bitmap]))
      post({ id, done: true })
    } catch (err) {
      post({ id, error: err instanceof Error ? err.message : String(err) })
    }
  }
}
