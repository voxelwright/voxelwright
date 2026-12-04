// Read the foreground dash and the reflected streetlight from the actual uphill driving view (#644).
import { shotBuffer, start, still } from './kit.mjs'

const { city, check, finish } = await start()
const page = await city('theme=retrowave&hour=16', { size: [960, 540], dpr: 1 })
await page.evaluate(() => {
  const e = globalThis.engine
  e.pillars.setLookTheme('retrowave', false)
  e.hour = 16
  e.scale = 0.75
  Object.assign(e.pose, { x: 10, y: e.ground(10, 370) + 2.2, z: 370, yaw: 0, pitch: 0.03 })
})
await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important }' })
await still(page)
await page.waitForTimeout(1200)
const frame = await shotBuffer(page, { requireCanvas: true })
const { columns, bend, reflection } = await page.evaluate(async encoded => {
  const image = await createImageBitmap(await (await fetch('data:image/png;base64,' + encoded)).blob())
  const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d')
  ctx.drawImage(image, 0, 0)
  image.close()
  const crop = ctx.getImageData(0, 420, 160, 94)
  const ridge = []
  for (let x = 0; x < crop.width; x++) {
    let sum = 0, weight = 0
    for (let y = 0; y < crop.height; y++) {
      const i = 4 * (y * crop.width + x)
      const red = crop.data[i], green = crop.data[i + 1], blue = crop.data[i + 2]
      if (green > 65 && green - red > 45 && blue > green) {
        weight += green - red
        sum += y * (green - red)
      }
    }
    if (weight) ridge.push([x, sum / weight])
  }
  const mean = fn => ridge.reduce((sum, point) => sum + fn(...point), 0) / ridge.length
  const mx = mean(x => x), my = mean((x, y) => y)
  const slope = mean((x, y) => (x - mx) * (y - my)) / mean(x => (x - mx) ** 2)
  const bend = Math.max(...ridge.map(([x, y]) => Math.abs(y - my - slope * (x - mx)) / Math.hypot(1, slope)))
  // Compare the warm reflection to neighbouring asphalt at the same distance.
  function redAt(x) {
    const patch = ctx.getImageData(x, 425, 14, 50).data
    let sum = 0
    for (let i = 0; i < patch.length; i += 4) sum += patch[i]
    return sum / (patch.length / 4)
  }
  return { columns: ridge.length, bend, reflection: redAt(302) - redAt(345) }
}, frame.toString('base64'))
check(columns > 110 && bend < 2, `foreground cyan dash covers ${columns} columns and bends ${bend.toFixed(2)} px`)
check(reflection > 55, `streetlight reflection exceeds adjacent asphalt by ${reflection.toFixed(1)} red levels`)
await finish('retrowave-road')
