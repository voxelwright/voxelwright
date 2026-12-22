// The California plate lettering on the GPU (#2326): one 1024 x 400 r8 signed-distance texture per device, shared by every
// car, every tier and the podium. It starts blank, which draws as a bare white plate, and fills when its data arrives.

/**
 * Atlas cells in texels, the same numbers as `engine/factory/plates/bake.py`. `scale` is texels per inch as drawn; every
 * shape stands in the middle of its cell. `spread` is the distance in texels that the field covers on each side of an edge.
 */
export const PLATE_ATLAS = Object.freeze({
  width: 1024,
  height: 400,
  spread: 6,
  chars: '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  /** The embossed serial. */
  die: { x: 0, y: 0, w: 56, h: 112, cols: 18, scale: 56 / 1.5 },
  /** Small print and stickers: capitals 0.72 inch tall as drawn. */
  sans: { x: 0, y: 224, w: 28, h: 40, cols: 36, scale: 34 },
  /** "California". */
  word: { x: 0, y: 264, w: 480, h: 128, scale: 60 },
  /** "dmv.ca.gov". */
  site: { x: 496, y: 264, w: 400, h: 44, scale: 60 },
  /** "CA EXEMPT". */
  exempt: { x: 496, y: 316, w: 400, h: 64, scale: 60 },
})
/** Below this a cell would bleed into its neighbours; the shader has faded to a mean tint by then. */
export const PLATE_ATLAS_LEVELS = 5

/** Unpacks the baked field: base64, zlib, then each row added to the row above it. */
export async function unpackPlateAtlas(data: string): Promise<Uint8Array> {
  const { width, height } = PLATE_ATLAS
  const packed = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate'))
  const field = new Uint8Array(await new Response(stream).arrayBuffer())
  if (field.length !== width * height) throw new Error(`plate atlas: ${field.length} bytes, expected ${width * height}`)
  for (let i = width; i < field.length; i++) field[i] += field[i - width]
  return field
}

/** Box-filtered mip levels; every size here is even down to the last level. */
export function plateAtlasMips(field: Uint8Array): Uint8Array[] {
  const levels = [field]
  let w: number = PLATE_ATLAS.width, h: number = PLATE_ATLAS.height
  while (levels.length < PLATE_ATLAS_LEVELS) {
    const src = levels[levels.length - 1]
    const nw = w >> 1, nh = h >> 1
    const out = new Uint8Array(nw * nh)
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        const i = y * 2 * w + x * 2
        out[y * nw + x] = (src[i] + src[i + 1] + src[i + w] + src[i + w + 1] + 2) >> 2
      }
    }
    levels.push(out)
    w = nw
    h = nh
  }
  return levels
}

const views = new WeakMap<GPUDevice, GPUTextureView>()

/** The device's lettering atlas. The first call makes the texture and starts filling it; it lives as long as the device. */
export function plateAtlasView(device: GPUDevice): GPUTextureView {
  const known = views.get(device)
  if (known) return known
  const { width, height } = PLATE_ATLAS
  const texture = device.createTexture({
    label: 'license-plate-atlas',
    format: 'r8unorm',
    size: [width, height],
    mipLevelCount: PLATE_ATLAS_LEVELS,
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  })
  const view = texture.createView()
  views.set(device, view)
  void import('./plate-atlas-data.ts')
    .then(({ PLATE_ATLAS_DATA }) => unpackPlateAtlas(PLATE_ATLAS_DATA))
    .then((field) => {
      plateAtlasMips(field).forEach((level, mipLevel) => {
        device.queue.writeTexture({ texture, mipLevel }, level as Uint8Array<ArrayBuffer>, { bytesPerRow: width >> mipLevel }, [width >> mipLevel, height >> mipLevel])
      })
    })
    .catch((err) => console.warn('[plates] the lettering did not load; license plates stay blank', err))
  return view
}
