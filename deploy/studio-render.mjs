// Run on a WebGPU host with the city map installed. Test the actual game shell,
// its deployed instruments, and the pixels returned by the compositor.
import { join } from 'node:path'
import { start } from '../engine/test/kit.mjs'
import { HARDWARE_PRESETS } from '../engine/kit/src/core/hardware-theme.js'

const shots = process.argv.indexOf('--shots')
const out = shots > 0 && process.argv[shots + 1]
const { url, page, check, finish } = await start()
const lit = '[data-vx-gpu="1"]'
const settle = p => p.evaluate(async () => {
  await document.fonts.ready
  for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame)
})

// Measure from the screenshot, including the GPU underlay and CSS paint.
// Sampling an element's computed colour misses a black or missing GPU layer.
async function pixels(p, selector) {
  const part = typeof selector === 'string' ? p.locator(selector).first() : selector
  const png = await part.screenshot()
  return p.evaluate(async data => {
    const img = new Image()
    img.src = 'data:image/png;base64,' + data
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = img.width
    canvas.height = img.height
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    return Array.from(ctx.getImageData(0, 0, img.width, img.height).data)
  }, png.toString('base64'))
}
const delta = (a, b) => a.reduce((sum, x, i) => sum + Math.abs(x - b[i]), 0) / a.length

async function exerciseKit(p) {
  const radio = p.locator('.ui-key[data-radio]')
  const groove = '.ui-radio-led'
  check(await p.locator('.ui-minimap').evaluate(el => {
    const canvas = el.querySelector('canvas:not([hidden])')
    return canvas && canvas.clientWidth <= el.clientWidth && canvas.clientHeight <= el.clientHeight
  }), 'the minimap canvas stays inside the specimen')
  const on = await pixels(p, groove)
  await radio.click()
  await settle(p)
  const off = await pixels(p, groove)
  check(on.length === off.length && delta(on, off) > 10, 'the radio groove stays in place and goes dark')
  const key = '.ui-key[data-start]'
  const cap = p.locator(key)
  await cap.hover()
  const up = await pixels(p, key)
  await p.mouse.down()
  await p.waitForTimeout(180)
  const down = await pixels(p, key)
  await p.mouse.up()
  await p.waitForTimeout(400)
  const back = await pixels(p, key)
  check(delta(up, down) > 2 && delta(up, back) < 1, 'the raised cap sinks and returns to its original pixels')
  const paints = new Set()
  for (const preset of Object.keys(HARDWARE_PRESETS)) {
    await p.locator('[data-ui-theme]').first().selectOption(preset)
    await settle(p)
    const sample = await pixels(p, '[data-card="keycaps"]')
    paints.add(sample.filter((_, i) => i % 4 === 0).reduce((a, x) => a + x, 0))
    check(await p.locator('[data-card="keycaps"]' + lit).count(), preset + ' draws the key bank on the GPU')
    if (out) await p.screenshot({ path: join(out, 'kit-' + preset + '.png') })
  }
  check(paints.size === 7, 'all seven finishes change the rendered bank')
  await p.locator('[data-gpu]').click()
  await settle(p)
  check(await p.locator(lit).count() === 0 && await radio.isVisible(), 'Lite restores the CSS controls')
}

for (const [width, height] of [[1440, 828], [390, 740], [844, 390]]) {
  for (const [name, path] of Object.entries({ hub: '', finish: 'finish/', kit: 'ui-kit', audio: 'audio/', podium: 'podium/' })) {
    const p = await page({ size: [width, height], dpr: width === 390 ? 2 : 1, phone: width < 1000 })
    const missing = new Set()
    p.on('response', r => {
      const path = new URL(r.url()).pathname
      if (r.status() >= 400 && (path.startsWith('/studio/podium/') || path.startsWith('/icons/'))) missing.add(path)
    })
    p.setDefaultTimeout(6000)
    const label = name + ' ' + width
    try {
      await p.goto(url + '/studio/' + path, { waitUntil: 'domcontentloaded', timeout: 30000 })
      if (name === 'podium') {
        const showroom = p.frameLocator('iframe[title="Car Podium"]')
        const gear = showroom.getByRole('button', { name: 'Open the inspector' })
        await gear.waitFor({ timeout: 90000 })
        await showroom.locator('#podium-load').waitFor({ state: 'detached', timeout: 90000 })
        if (width < 1000) await gear.tap()
        else await gear.press('Enter')
        const panel = showroom.locator('#podium-panel' + lit)
        await panel.waitFor({ timeout: 15000 })
        await settle(p)
        check(await panel.evaluate(el => {
          const r = el.getBoundingClientRect(), c = el.ownerDocument.querySelector('body > canvas').getBoundingClientRect()
          return r.width > 0 && c.right >= r.right && c.bottom >= r.bottom
        }), label + ' inspector sits over the rendered showroom')
        if (out) await p.screenshot({ path: join(out, name + width + '.png') })
        await panel.getByRole('tab', { name: 'Optics' }).click()
        check(await panel.locator('select.quality').isVisible(), label + ' opens optics')
        await panel.getByRole('button', { name: 'Collapse the inspector' }).click()
        check(await gear.isVisible(), label + ' returns to the full stage')
        check(!missing.size, label + ' loads all showroom assets ' + [...missing].join(', '))
        continue
      }
      const surface = name === 'audio' ? p.frameLocator('iframe[title="Audio Studio"]') : p
      await surface.locator(lit).first().waitFor({ timeout: name === 'audio' ? 120000 : 30000 })
      await settle(p)
      const body = surface.locator('body')
      check(await body.evaluate(el => el.scrollWidth <= el.ownerDocument.documentElement.clientWidth + 1), label + ' fits the viewport')
      if (name === 'hub') {
        await p.waitForFunction(() => document.querySelectorAll('[data-vx-gpu="1"]').length === 2)
        const keys = await p.locator('[data-shortcut]').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()))
        check(keys.length === 5 && keys.every(r => r.left >= 0 && r.right <= width && r.width > 0 &&
          (width === 844 || r.bottom <= height)), label + ' has room for all five shortcuts')
      }
      if (name === 'hub' || name === 'kit') {
        check(!(await body.innerText()).includes('map unavailable'), label + ' has a street map')
      }
      if (name === 'audio' && width === 1440) {
        // Exercise the same threshold crossing as the audio analyser, with
        // no dependency on microphone permissions or the user's output.
        const pin = surface.locator('.vx-craft-vu-row [data-vx-zone="emerald"]').first()
        const dark = await pixels(p, pin)
        await pin.evaluate(el => el.setAttribute('data-on', ''))
        await settle(p)
        const bright = await pixels(p, pin)
        await pin.evaluate(el => el.removeAttribute('data-on'))
        await settle(p)
        const back = await pixels(p, pin)
        check(delta(dark, bright) > 10 && delta(dark, back) < 1,
          'the stereo meter lights the existing lens and returns to darkness')
        const slots = surface.locator('.variation-slots')
        await slots.waitFor()
        check(await slots.evaluate(el => el.getBoundingClientRect().bottom <= el.ownerDocument.querySelector('.transport').getBoundingClientRect().top),
          'the transport clears the entire variation and target slot bank')
      }
      if (name === 'finish') {
        const rows = await p.locator('[data-preset]').evaluateAll(nodes => nodes.map(n => n.offsetTop))
        check(rows.length === 7 && new Set(rows).size === 1, label + ' has one row of seven presets')
      }
      if (name === 'kit' && width === 390) {
        check(await p.locator('[data-card="tachometer"] .ui-telemetry').isVisible(), 'compact gauge includes telemetry')
        check(await p.locator('[data-workbench-gpu]').evaluate(el =>
          el.width === Math.round(el.getBoundingClientRect().width * devicePixelRatio) &&
          el.height === Math.round(el.getBoundingClientRect().height * devicePixelRatio)),
        'the phone hardware canvas draws at native display resolution')
      }
      if (out) await p.screenshot({ path: join(out, name + width + '.png') })
      if (name === 'kit' && width === 1440) await exerciseKit(p)
    } catch (error) { check(false, label + ' ' + error.message) }
    finally { await p.context().close() }
  }
}
await finish('studio-render')
