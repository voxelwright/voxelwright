import { getTextureCompressor } from '../tex-compress.ts'

/**
 * A detail atlas's picture from its PNG as a kept car's library has it (base64, sf/detail.mjs): as it is stored, not
 * made ready for a screen, and premultiplied, as `Pieces.detail` takes it.
 */
export async function detailImage(png: string): Promise<ImageBitmap> {
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0))
  return createImageBitmap(new Blob([bytes], { type: 'image/png' }), { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none' })
}

export function createDetailAtlas(device: GPUDevice) {
  // The looks' detail atlases (#257): one layer each of one array, made again a layer longer when a new one comes
  // (a kept car's, a handful in all). One texel of nothing until the first.
  const DETAIL_SIZE = [1416, 1040] as const, DETAIL_MIPS = 4
  const detailCompressor = getTextureCompressor(device)
  const detailSpec = { ...detailCompressor.choose(DETAIL_SIZE[0], DETAIL_SIZE[1], false, 'detail'), mipLevelCount: DETAIL_MIPS }
  const detailSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 4 })
  const detailHeld: { key: string }[] = []
  let detailTexture = device.createTexture({ label: 'pieces detail', size: [1, 1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
  const detailView = () => detailTexture.createView({ dimension: '2d-array' })
  /** A detail atlas onto its layer, with its mips drawn down (premultiplied) and GPU-compressed (ASTC 4x4 / BC7, #1613). */
  const detailUpload = (image: ImageBitmap, layer: number) => {
    for (let level = 0; level < DETAIL_MIPS; level++) {
      const w = DETAIL_SIZE[0] >> level, h = DETAIL_SIZE[1] >> level
      const canvas = new OffscreenCanvas(w, h), ctx = canvas.getContext('2d', { willReadFrequently: true })!
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(image, 0, 0, image.width, image.height, 0, 0, image.width >> level, image.height >> level)
      if (detailSpec.compressed) {
        const band = Math.max(detailSpec.blockH, Math.floor(131_072 / Math.max(1, w) / detailSpec.blockH) * detailSpec.blockH)
        try {
          for (let y = 0; y < h; y += band) {
            detailCompressor.encodeBand(canvas, detailTexture, detailSpec, level, y, Math.min(band, h - y), layer, true)
          }
          continue
        } catch {
          // Some WebGPU adapters cannot import an OffscreenCanvas via copyExternalImageToTexture; compress raw premultiplied bytes.
          const pixels = ctx.getImageData(0, 0, w, h).data
          for (let i = 0; i < pixels.length; i += 4) {
            const alpha = pixels[i + 3] / 255
            pixels[i] *= alpha; pixels[i + 1] *= alpha; pixels[i + 2] *= alpha
          }
          detailCompressor.encodeRawLevels([new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength)], detailTexture, { ...detailSpec, width: w, height: h, mipLevelCount: 1 }, layer, 131_072, level)
          continue
        }
      }
      const target: GPUCopyExternalImageDestInfo = { texture: detailTexture, mipLevel: level, origin: [0, 0, layer], premultipliedAlpha: true }
      try {
        device.queue.copyExternalImageToTexture({ source: canvas }, target, [w, h])
      } catch {
        // Some WebGPU adapters cannot import a canvas. Upload the same premultiplied atlas bytes.
        const pixels = ctx.getImageData(0, 0, w, h).data
        for (let i = 0; i < pixels.length; i += 4) {
          const alpha = pixels[i + 3] / 255
          pixels[i] *= alpha
          pixels[i + 1] *= alpha
          pixels[i + 2] *= alpha
        }
        device.queue.writeTexture(target, pixels, { bytesPerRow: w * 4 }, [w, h])
      }
    }
    if (detailSpec.compressed) detailCompressor.trim()
  }

  // Growing the texture invalidates both the default and per-crash bindings.
  const detail = (key: string, image: ImageBitmap, replace: boolean, rebind: () => void) => {
    let layer = detailHeld.findIndex((d) => d.key === key)
    if (layer >= 0 && replace) {
      detailUpload(image, layer)
      image.close()
    } else if (layer >= 0) {
      image.close()
    }
    if (layer < 0) {
      const prevCount = detailHeld.length
      layer = prevCount
      detailHeld.push({ key })
      const old = detailTexture
      detailTexture = device.createTexture({
        label: 'pieces detail',
        size: [detailSpec.width, detailSpec.height, detailHeld.length],
        mipLevelCount: DETAIL_MIPS,
        format: detailSpec.format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | (detailSpec.compressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT),
      })
      if (prevCount > 0) {
        const enc = device.createCommandEncoder({ label: 'pieces-detail-grow' })
        for (let level = 0; level < DETAIL_MIPS; level++) {
          const mw = Math.max(1, detailSpec.width >> level)
          const mh = Math.max(1, detailSpec.height >> level)
          const cw = detailSpec.compressed ? Math.ceil(mw / detailSpec.blockW) * detailSpec.blockW : mw
          const ch = detailSpec.compressed ? Math.ceil(mh / detailSpec.blockH) * detailSpec.blockH : mh
          enc.copyTextureToTexture(
            { texture: old, mipLevel: level, origin: [0, 0, 0] },
            { texture: detailTexture, mipLevel: level, origin: [0, 0, 0] },
            [cw, ch, prevCount],
          )
        }
        device.queue.submit([enc.finish()])
      }
      detailUpload(image, layer)
      image.close()
      rebind()
      const done = device.queue.onSubmittedWorkDone?.()
      if (done) void done.then(() => old.destroy(), () => old.destroy())
      else old.destroy()
    }
    return (layer + 1) * 64
  }
  return {
    detail, detailView, detailSampler,
    destroy() {
      try { detailTexture.destroy() } catch { /* ignore */ }
    },
  }
}
