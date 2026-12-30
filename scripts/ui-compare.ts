// Compare a private reference and a capture at native resolution. No resampling,
// colour tolerance, alignment search or image upload. Both inputs stay local.
import { readFileSync } from 'node:fs'
import type { Browser } from 'playwright'
import { CHROME, launchChrome } from '../engine/test/kit.mjs'

const [reference, capture, region, ...extra] = process.argv.slice(2)
const rect = region?.split(',').map(Number)
if (!reference || !capture || extra.length || (rect && (rect.length !== 4 ||
    rect.some((n, i) => !Number.isSafeInteger(n) || n < (i < 2 ? 0 : 1))))) {
  throw new Error('Usage: node scripts/ui-compare.ts REFERENCE CAPTURE [x,y,width,height]')
}
const inputs = [reference, capture].map(file => readFileSync(file).toString('base64'))
const browser: Browser = await launchChrome({ ...CHROME, args: ['--disable-gpu'] })
try {
  const page = await browser.newPage()
  const result = await page.evaluate(async ({ inputs, rect }: { inputs: string[]; rect: number[] | undefined }) => {
    const [a, b] = await Promise.all(inputs.map(async (data) => {
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
      return createImageBitmap(new Blob([bytes]))
    }))
    if (a.width !== b.width || a.height !== b.height) {
      throw new Error('Size mismatch: reference ' + a.width + '×' + a.height + ', capture ' + b.width + '×' + b.height)
    }
    const [x, y, width, height] = rect ?? [0, 0, a.width, a.height]
    if (x + width > a.width || y + height > a.height) throw new Error('Region extends outside the image')
    const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })!
    function read(image: ImageBitmap) {
      ctx.clearRect(0, 0, width, height)
      ctx.drawImage(image, -x, -y)
      return ctx.getImageData(0, 0, width, height).data
    }
    const actual = read(b), expected = read(a)
    // A lighting change can leave every pixel unequal before and after.
    // Keep the exact gate and also show how far the colours are apart.
    let different = 0, maxDelta = 0, rgbError = 0
    for (let i = 0; i < expected.length; i += 4) {
      let delta = 0
      for (let j = i; j < i + 4; j++) {
        const channel = Math.abs(expected[j] - actual[j])
        if (j !== i + 3) rgbError += channel
        delta = Math.max(delta, channel)
      }
      if (delta) different++
      maxDelta = Math.max(maxDelta, delta)
    }
    return { x, y, width, height, different, maxDelta, meanAbsoluteRgbError: rgbError / (3 * width * height) }
  }, { inputs, rect })
  console.log(JSON.stringify(result))
  if (result.different) process.exitCode = 1
} finally { await browser.close() }
