// Pass the URL of a built Interceptor podium, including ?model= when needed.
// A matched pair with pointIntensity=0 retains all the lens bloom and the same camera.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchChrome } from './kit.mjs'

const url = new URL(process.argv[2])
for (const [key, value] of Object.entries({ variant: 'patrol', light: 'nfs-white', rest: '0' })) url.searchParams.set(key, value)
const output = process.argv[3]
if (output) mkdirSync(output, { recursive: true })
const browser = await launchChrome()
try {
  const page = await browser.newPage({ viewport: { width: 1080, height: 720 } })
  await page.goto(url.href, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => window.engine?.workbench && !document.querySelector('#podium-load'), null, { timeout: 120000 })
  await page.getByRole('button', { name: 'Podium settings' }).click()
  await page.locator('summary').filter({ hasText: 'Graphics' }).click()
  await page.locator('.quality').selectOption('high')
  await page.evaluate(async () => {
    await engine.workbench.setCamera('three-quarter')
  })
  const camera = await page.evaluate(() => ({ ...engine.pose }))
  const sample = async intensity => {
    await page.evaluate(async value => engine.workbench.patchKnobs({ pointIntensity: value }), intensity)
    return page.evaluate(async save => {
      const canvas = document.querySelector('canvas')
      const copy = document.createElement('canvas')
      copy.width = copy.height = 720
      const ctx = copy.getContext('2d', { willReadFrequently: true })
      // Pixel landmarks in the fixed 41° three-quarter shot. Map its square crop to the live
      // canvas, whose vertical field of view also widens when the controls leave little room.
      const span = canvas.height * 1.3 * Math.tan(41*Math.PI/360) / engine.view().tanHalf
      const copyFrame = () => ctx.drawImage(canvas, (canvas.width-span)/2, (canvas.height-span)/2, span, span, 0, 0, 720, 720)
      const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data).slice(0, 3)
      engine.workbench.setDebugView('role')
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame)
      copyFrame()
      // BODY_PAINT displays red in the renderer's role view (the lenses display yellow).
      for (const [x,y] of [[274,400], [205,391], [397,332]]) {
        const [r,g,b] = pixel(x,y)
        if (r < g+70 || r < b+70) throw Error('Sample missed the paint at ' + [x,y])
      }
      for (const [x,y] of [[266,527], [220,510]]) {
        const [r,g,b] = pixel(x,y)
        if (r < g+25 || r < b+25) throw Error('Sample missed the reflected paint at ' + [x,y])
      }
      engine.workbench.setDebugView('beauty')
      // A lens is only a few output pixels across. Scan its core so temporal jitter
      // cannot make a lit frame sample the adjacent housing.
      const lensLit = (x, y, matches) => {
        const rgba = ctx.getImageData(x-2, y-2, 5, 5).data
        for (let i = 0; i < rgba.length; i += 4) if (matches(rgba[i],rgba[i+1],rgba[i+2])) return true
        return false
      }
      const frames = {}
      for (let i = 0; i < 150 && (!frames.red || !frames.blue); i++) {
        await new Promise(requestAnimationFrame)
        copyFrame()
        // Read the emitting lenses themselves to identify the frame presented by the GPU.
        const red = lensLit(273, 428, (r,g,b) => r > 238 && g > 35 && r-g > 120 && r-b > 120)
        const blue = lensLit(604, 385, (r,g,b) => g > 115 && b > 240 && b-r > 100)
        const phase = red ? 'red' : blue ? 'blue' : null
        if (phase && !frames[phase]) {
          frames[phase] = { paint: phase === 'red' ? pixel(274,400) : pixel(205,391), far: pixel(397,332),
            mirror: phase === 'red' ? pixel(266,527) : pixel(220,510),
            png: save ? canvas.toDataURL('image/png').split(',')[1] : null }
        }
      }
      return frames
    }, Boolean(output) && intensity === 1)
  }
  const lit = await sample(1), control = await sample(0)
  assert.deepEqual(await page.evaluate(() => ({ ...engine.pose })), camera)
  for (const [phase, channel, opposite] of [['red',0,2], ['blue',2,0]]) {
    assert.ok(control[phase] && lit[phase], 'the fixed camera sees the ' + phase + ' lens flash')
    const a = lit[phase].paint, b = control[phase].paint
    const chroma = (a[channel]-a[opposite]) - (b[channel]-b[opposite])
    const far = Math.max(...lit[phase].far.map((v,i) => Math.abs(v-control[phase].far[i])))
    console.log(phase, 'door paint RGB', a, 'same lens with point lighting off', b, 'far panel max delta', far)
    assert.ok(chroma > 20 && far < 8, phase + ' light colours the door paint closest to its active sill lens')
    const mirror = lit[phase].mirror, mirrorControl = control[phase].mirror
    const mirrorChroma = (mirror[channel]-mirror[opposite]) - (mirrorControl[channel]-mirrorControl[opposite])
    console.log(phase, 'reflected door paint RGB', mirror, 'same lens with point lighting off', mirrorControl)
    assert.ok(mirrorChroma > 15, phase + ' light also colours the door paint in the floor reflection')
    if (output) writeFileSync(join(output, phase + '.png'), Buffer.from(lit[phase].png, 'base64'))
  }
} finally {
  await browser.close()
}
