import { estimateBitmapRefLuminance } from './husk-materials.ts'

// A mesh car texture's PNG decoded and its mips made, the smallest first (#961): run by the husk-decode.ts worker, and
// by the page itself where no worker starts. Its own module, with no side effects, so importing it never installs the
// worker's message handler in another thread.

/** The decode itself, shared by this worker and the page's own fallback: `emit` gets each mip, smallest first. */
export async function decodeHuskMips(bytes: BlobPart, mips: number, wantRefLum: boolean, emit: (level: number, bitmap: ImageBitmap, refLum?: number) => void): Promise<void> {
  const full = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
  let lum = wantRefLum, handedOn = false
  try {
    for (let level = mips - 1; level >= 0; level--) {
      const w = Math.max(1, full.width >> level), h = Math.max(1, full.height >> level)
      const bitmap = level === 0 ? full : await createImageBitmap(full, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high', colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
      let refLum: number | undefined
      if (lum && (level === 0 || (w <= 32 && h <= 32 && Math.max(w, h) >= 16))) { refLum = estimateBitmapRefLuminance(bitmap); lum = false }
      if (level === 0) handedOn = true
      emit(level, bitmap, refLum)
    }
  } finally {
    // A resize that failed part way: the full-size bitmap was never handed on, so it is closed here.
    if (!handedOn) full.close()
  }
}
