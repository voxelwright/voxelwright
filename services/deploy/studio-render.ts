// Run on a WebGPU host with the city map installed. Test the actual game shell,
// its deployed instruments, and the pixels returned by the compositor.
import { join } from 'node:path'
import { start } from '../../engine/test/kit.mjs'
import { mirrorPage } from '../../engine/test/lib/mirror.ts'
import { HARDWARE_PRESETS } from '../../engine/kit/src/core/hardware-theme.js'
import type { Locator, Page } from 'playwright'

/** What a check here takes from engine/test/kit.mjs's `start`. */
export interface PageKit {
  url: string
  page(options?: { size?: number[]; dpr?: number; phone?: boolean }): Promise<Page>
  check(ok: unknown, what: string): void
  finish(name: string): Promise<never>
}

const shots = process.argv.indexOf('--shots')
const out = shots > 0 && process.argv[shots + 1]
// --only kit,audio runs those pages alone; the whole set takes minutes, and the podium needs the built core.
const only = process.argv.indexOf('--only')
const wanted = only > 0 && process.argv[only + 1].split(',')
const { url, page, check, finish }: PageKit = await start()
const lit = '[data-vx-gpu="1"]'
const settle = (p: Page) => p.evaluate(async () => {
  await document.fonts.ready
  for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame)
})
// The mirrored canvas (mirrorPage) lags the page by a readback, in each frame of it.
const caughtUp = async (p: Page) => {
  await Promise.all(p.frames().map((f) => f.evaluate(() => globalThis.__vwMirrorFlush?.(500)).catch(() => {})))
  await settle(p)
}
const shoot = async (p: Page, path: string) => { await caughtUp(p); await p.screenshot({ path }) }

// Measure from the screenshot, including the GPU underlay and CSS paint.
// Sampling an element's computed colour misses a black or missing GPU layer.
async function pixels(p: Page, selector: string | Locator) {
  const part = typeof selector === 'string' ? p.locator(selector).first() : selector
  await caughtUp(p)
  const png = await part.screenshot()
  return p.evaluate(async (data: string) => {
    const img = new Image()
    img.src = 'data:image/png;base64,' + data
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = img.width
    canvas.height = img.height
    const ctx = canvas.getContext('2d')! // a new canvas has one
    ctx.drawImage(img, 0, 0)
    return Array.from(ctx.getImageData(0, 0, img.width, img.height).data)
  }, png.toString('base64'))
}
const delta = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + Math.abs(x - b[i]), 0) / a.length

// Transform the *painted* digit boxes back into the dial's SVG. Both
// the irregular step and the curved outer edge must clear the readouts.
async function dialFits(p: Page) {
  return p.locator('.dh-dial').evaluate((dial) => {
    // tachometer.ts draws the bay as a path on a dial that is shown, so it has a matrix to the screen.
    const cutout = dial.querySelector<SVGGeometryElement>('.tc-bay')!
    const inverse = cutout.getScreenCTM()!.inverse()
    return ['.dh-gear', '.dh-spd', '.dh-unit'].every(selector => {
      const r = dial.querySelector(selector)!.getBoundingClientRect()
      return [r.left + 1, r.right - 1].every(x => [r.top + 1, r.bottom - 1].every(y =>
        cutout.isPointInFill(new DOMPoint(x, y).matrixTransform(inverse))))
    })
  })
}

async function exerciseKit(p: Page) {
  const radio = p.locator('.ui-key[data-radio]')
  const groove = '.ui-radio-led'
  const menu = p.locator('[data-workbench-view]')
  check(await p.locator('.ui-bottom').isHidden() && await p.locator('.ui-sidebar footer select').isVisible(),
    'the desktop workbench keeps a single view menu beside Docs')
  await menu.selectOption('themes')
  check(await p.locator('[data-panel="themes"]').isVisible(), 'desktop view menu opens the finish previews')
  await menu.selectOption('components')
  await settle(p)
  // Removing the Lite image cannot remove the rendered bay. Steering moves
  // nearby buildings more than the bridge at the horizon.
  const window = p.locator('.ui-city')
  const before = await pixels(p, window)
  const src = await window.locator('img').evaluate((img: HTMLImageElement) => { const source = img.src; img.removeAttribute('src'); return source })
  await settle(p)
  const waterfront = await pixels(p, window)
  await p.locator('[data-touch="left"]').click()
  await p.waitForTimeout(350)
  const turned = await pixels(p, window)
  check(delta(before, waterfront) < 1 && delta(turned, waterfront) > 2,
    'steering changes the rendered waterfront with the Lite street image removed')
  await window.locator('img').evaluate(async (img: HTMLImageElement, url) => { img.src = url; await img.decode(); img.parentElement!.style.removeProperty('--scene-pan') }, src)
  await p.waitForTimeout(350)
  check(await dialFits(p), 'the two-digit speed sits below the gear step')
  await p.locator('[data-throttle]').press('Home')
  await settle(p)
  check(await p.locator('.dh-gear').evaluate((el) => el.textContent === 'N' && !el.hasAttribute('data-segmented')),
    'neutral uses the letter N instead of a blank seven-segment display')
  await p.locator('[data-throttle]').press('End')
  await settle(p)
  check(await p.locator('.dh-spd').textContent() === '205', 'the dial accepts direct keyboard rev changes')
  check(await dialFits(p), 'all three speed digits clear the outer curve at full throttle')
  await p.locator('[data-throttle]').evaluate((el: HTMLInputElement) => { el.value = '36'; el.dispatchEvent(new Event('input', { bubbles: true })) })
  check(await p.locator('.ui-minimap').evaluate((el) => {
    const canvas = el.querySelector('canvas:not([hidden])')
    return canvas && canvas.clientWidth <= el.clientWidth && canvas.clientHeight <= el.clientHeight
  }), 'the minimap canvas stays inside the specimen')
  const health = p.locator('.ui-health .vx-craft-led')
  const green = (rgba: number[]) => rgba.some((channel, i) => i % 4 === 1 && channel > 150 && channel > rgba[i - 1] * 1.25)
  const lamps: boolean[] = []
  for (let i = 0; i < 10; i++) lamps.push(green(await pixels(p, health.nth(i))))
  const level = Number(await p.locator('.ui-health').getAttribute('aria-valuenow'))
  check(level > 0 && level < 10 && lamps.every((on, i) => on === (i < level)),
    'the ten visible health segments match the meter, including unlit grooves')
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
  check(delta(up, down) > 2 && delta(up, back) < 1, 'the raised cap sinks and returns to its original pixels (' + delta(up, down).toFixed(2) + ' down, ' + delta(up, back).toFixed(2) + ' back)')
  const paints = new Set()
  for (const preset of Object.keys(HARDWARE_PRESETS)) {
    await p.locator('[data-ui-theme]').first().selectOption(preset)
    await settle(p)
    const sample = await pixels(p, '[data-card="keycaps"]')
    if (preset === 'glossy-white-ceramic') {
      const lens = await pixels(p, '[data-touch="brake"]')
      const values = lens.filter((_, i) => i % 4 === 1).sort((a, b) => a - b)
      check(values[Math.floor(values.length / 2)] > 160 && values[Math.floor(values.length * .03)] < 90,
        'the ceramic brake has a pale frosted body and a dark legend')
      check(await p.locator('.ui-kit').evaluate((el) => {
        const css = getComputedStyle(el)
        return css.backgroundImage.includes('242, 239, 234') || css.backgroundColor === 'rgb(242, 239, 234)'
      }), 'the game shell lets Ceramic colour the space around the cards')
    }
    paints.add(sample.filter((_, i) => i % 4 === 0).reduce((a, x) => a + x, 0))
    check(await p.locator('[data-card="keycaps"]' + lit).count(), preset + ' draws the key bank on the GPU')
    if (out) await p.screenshot({ path: join(out, 'kit-' + preset + '.png') })
  }
  check(paints.size === 7, 'all seven finishes change the rendered bank')
  await p.locator('[data-gpu]').click()
  await settle(p)
  check(await p.locator(lit).count() === 0 && await radio.isVisible(), 'Lite restores the CSS controls')
  const time = p.locator('.ui-mixer [data-kind="fader"] input')
  for (const key of ['Home', 'End']) {
    await time.press(key)
    check(await time.evaluate((el: HTMLInputElement) => {
      // ui-kit-page.ts's `range` draws a track and a thumb round each input.
      const track = el.parentElement!.querySelector('.vx-craft-track')!.getBoundingClientRect()
      const cap = el.parentElement!.querySelector('.vx-craft-fader-thumb')!.getBoundingClientRect()
      const centre = cap.top + cap.height / 2
      const inset = el.value === el.min ? track.bottom - centre : centre - track.top
      return Math.abs(inset - Math.min(29, track.height * .175)) < 1
    }), 'Lite and GPU place the vertical fader at the same stop on ' + key)
  }
}

for (const [width, height] of [[1440, 828], [390, 740], [844, 390]]) {
  for (const [name, path] of Object.entries({ hub: '', finish: 'finish/', kit: 'ui-kit', audio: 'audio/', podium: 'podium/' })) {
    if (wanted && !wanted.includes(name)) continue
    const p = await page({ size: [width, height], dpr: width === 390 ? 2 : 1, phone: width < 1000 })
    // Headless Chrome on an NVIDIA card photographs a WebGPU canvas as nothing at all.
    await mirrorPage(p.context())
    const missing = new Set<string>()
    p.on('response', (r) => {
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
        check(await panel.evaluate((el) => {
          const r = el.getBoundingClientRect(), c = el.ownerDocument.querySelector('body > canvas')!.getBoundingClientRect()
          return r.width > 0 && c.right >= r.right && c.bottom >= r.bottom
        }), label + ' inspector sits over the rendered showroom')
        if (width === 1440) {
          await panel.evaluate((el) => Promise.all(el.ownerDocument.getAnimations()
            .filter((a) => a.effect?.getTiming().iterations === 1).map((a) => a.finished.catch(() => {}))))
          check(await panel.evaluate((el) => {
            const r = el.getBoundingClientRect(), doc = el.ownerDocument
            const cameras = doc.querySelector('#podium-cams')!.getBoundingClientRect()
            const badge = doc.querySelector('#podium-name')!.getBoundingClientRect()
            return r.width >= innerWidth * .22 && r.width <= innerWidth * .23 &&
              r.right <= .95 * innerWidth && cameras.right < r.left && badge.right < cameras.left &&
              Math.abs(cameras.bottom - badge.bottom) < 2
          }), 'the open inspector leaves a strip of the showroom beyond it and clears the two lower banks')
        }
        if (out) await shoot(p, join(out, name + width + '.png'))
        await panel.getByRole('tab', { name: 'Optics' }).click()
        check(await panel.locator('select.quality').isVisible(), label + ' opens optics')
        await panel.getByRole('button', { name: 'Collapse the inspector' }).click()
        check(await gear.isVisible(), label + ' returns to the full stage')
        check(!missing.size, label + ' loads all showroom assets ' + [...missing].join(', '))
        if (width === 390) {
          await showroom.locator('#podium-back').tap()
          await p.waitForURL(/\/studio\/?$/)
          check(await p.locator('[data-podium-frame]').count() === 0, 'the collapsed phone back key leaves Podium in the parent shell')
        }
        continue
      }
      const surface = name === 'audio' ? p.frameLocator('iframe[title="Audio Studio"]') : p
      await surface.locator(lit).first().waitFor({ timeout: name === 'audio' ? 120000 : 30000 })
      await settle(p)
      const body = surface.locator('body')
      check(await body.evaluate((el) => el.scrollWidth <= el.ownerDocument.documentElement.clientWidth + 1), label + ' fits the viewport')
      if (name === 'hub') {
        await p.waitForFunction(() => document.querySelectorAll('[data-vx-gpu="1"]').length === 2)
        if (width === 1440) {
          // Reference 41 has 93 rows of browser chrome above the page.
          await p.setViewportSize({ width: 2000, height: 1032 })
          await settle(p)
          // Both are on the Hub that has just been lit, so both have a box.
          const deck = (await p.locator('.vws-deck').boundingBox())!
          const banner = (await p.locator('.vws-map').boundingBox())!
          check(Math.abs(deck.x - 104) <= 1 && Math.abs(deck.width - 1792) <= 2 && Math.abs(deck.y - 72) <= 3 &&
            Math.abs(banner.x - 186) <= 2 && Math.abs(banner.y - 215) <= 3 && Math.abs(banner.height - 300) <= 2,
          'the wide Hub encloses its 1628 × 300 map between the walnut cheeks ' + JSON.stringify({ deck, banner }))
          check(await p.locator('.vws-scale span:visible').count() === 9,
            'the full-size audio preview has all nine scale markings')
          if (out) await shoot(p, join(out, 'hub2000.png'))
          await p.setViewportSize({ width, height })
          await settle(p)
          const preview = await pixels(p, '.vws-instrument')
          const brass = preview.filter((c, i) => i % 4 === 0 && c > 150 && c - preview[i + 2] > 32).length
          check(brass > 32, 'the Signal Desk preview has a visible brass dial (' + brass + ' lit pixels)')
          await p.locator('.vws-controls [data-gpu]').evaluate((key: HTMLElement) => {
            for (let i = 0; i < 4; i++) key.click()
          })
          await p.waitForFunction(() => document.querySelectorAll('[data-vx-gpu="1"]').length === 2)
          await settle(p)
          check(await p.locator('[data-vx-instrument] > canvas.vx-instrument-gpu').count() === 2,
            'rapid Lite switches keep both replacement instruments attached to their housings')
        }
        if (width === 390) {
          check(await p.locator('.vws-coordinates').evaluate((label) => {
            const rect = label.getBoundingClientRect(), map = label.parentElement!.getBoundingClientRect()
            return rect.height > 0 && rect.height <= 14 && rect.right <= map.right &&
              label.scrollWidth <= label.clientWidth + 1 && label.textContent!.includes('North Beach')
          }), 'the complete phone beacon label fits on one line')
          check(await p.locator('.vws-key').evaluateAll((list) => list.every((key) => {
            const r = key.getBoundingClientRect()
            return [-21, 21].every(dy => key.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2 + dy)))
          })), 'every phone key accepts taps across a 44 px target')
        }
        const keys = await p.locator('[data-shortcut]').evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().toJSON()))
        check(keys.length === 5 && keys.every((r) => r.left >= 0 && r.right <= width && r.width > 0 &&
          (width === 844 || r.bottom <= height)), label + ' has room for all five shortcuts')
      }
      if (name === 'hub' || name === 'kit') {
        check(!(await body.innerText()).includes('map unavailable'), label + ' has a street map')
      }
      if (name === 'audio' && width === 1440) {
        // Exercise the same threshold crossing as the audio analyser, with
        // no dependency on microphone permissions or the user's output.
        const tabs = surface.locator('.mode-tab .vx-craft-led')
        const red = (data: number[]) => data.some((v, i) => i % 4 === 0 && v > 180 && v > data[i + 1] * 1.4)
        const states: boolean[] = []
        for (let i = 0; i < 4; i++) states.push(red(await pixels(p, tabs.nth(i))))
        check(states.join() === 'true,false,false,false', 'only the selected Effects tab illuminates its recessed groove')
        const pin = surface.locator('.vx-craft-vu-row [data-vx-zone="emerald"]').first()
        const dark = await pixels(p, pin)
        await pin.evaluate((el) => el.setAttribute('data-on', ''))
        await settle(p)
        const bright = await pixels(p, pin)
        await pin.evaluate((el) => el.removeAttribute('data-on'))
        await settle(p)
        const back = await pixels(p, pin)
        check(delta(dark, bright) > 10 && delta(dark, back) < 1,
          'the stereo meter lights the existing lens and returns to darkness')
        const slots = surface.locator('.variation-slots')
        await slots.waitFor()
        check(await slots.evaluate((el) => el.getBoundingClientRect().bottom <= el.ownerDocument.querySelector('.transport')!.getBoundingClientRect().top),
          'the transport clears the entire variation and target slot bank')
        check(await surface.locator('.form-actions').first().evaluate((el) =>
          el.getBoundingClientRect().bottom <= el.ownerDocument.querySelector('.transport')!.getBoundingClientRect().top),
          'the save and regenerate row clears the transport')
      }
      if (name === 'finish') {
        if (width === 1440) {
          const rail = (await p.locator('.rail').boundingBox())! // the finish page is lit: both are shown
          const desk = (await p.locator('.stage .signal').boundingBox())!
          check(rail.width < .32 * width && desk.width >= .38 * width && desk.x + desk.width < rail.x,
            'the signal desk and inspector have their desktop proportions')
        }
        const rows = await p.locator('[data-preset]').evaluateAll((nodes: HTMLElement[]) => nodes.map((n) => n.offsetTop))
        check(rows.length === 7 && new Set(rows).size === 1, label + ' has one row of seven presets')
      }
      if (name === 'kit' && width === 390) {
        check(await p.locator('[data-card="tachometer"] .ui-telemetry').isVisible(), 'compact gauge includes telemetry')
        check(await p.locator('.ui-bottom button:visible').count() === 4 &&
          await p.locator('[data-workbench-view]').isHidden(), 'the phone rail shows the four view keys')
        const headings = await p.locator('.ui-card h2:visible').allInnerTexts()
        check(['CAPACITIVE TOUCH LENSES · MOBILE', 'COMPACT TACHOMETER & HUD', 'MOBILE SWITCHES & LEDS'].every(title =>
          headings.some((text: string) => text.trim().toUpperCase() === title)), 'phone headings describe the compact specimens')
        // The first cable car is on the left track. This patch of the
        // old desktop scene contained grey tarmac and the white crossing.
        const city = p.locator('.ui-city')
        const street = await pixels(p, city)
        const columns = Math.round((await city.boundingBox())!.width * 2) // shown: its pixels were just read
        const rows = street.length / (4 * columns)
        let red = 0
        for (let y = Math.round(rows * .51); y < rows * .76; y++) {
          for (let x = Math.round(columns * .36); x < columns * .48; x++) {
            const i = (y * columns + x) * 4
            if (street[i] > 75 && street[i] > street[i + 1] * 1.65 && street[i] > street[i + 2] * 1.65) red++
          }
        }
        check(red > 100, 'mobile preview looks down the cable car line (' + red + ' red pixels)')
        check(await p.locator('[data-workbench-gpu]').evaluate((el: HTMLCanvasElement) =>
          el.width === Math.round(el.getBoundingClientRect().width * devicePixelRatio) &&
          el.height === Math.round(el.getBoundingClientRect().height * devicePixelRatio)),
        'the phone hardware canvas draws at native display resolution')
        const search = p.getByRole('searchbox', { name: 'Search components' })
        await search.tap()
        check(await search.evaluate((el) => el.ownerDocument.activeElement === el), 'a tap focuses empty component search on a phone')
        await search.fill('no-such-component')
        check(await p.locator('[data-empty]').isVisible(), 'component search filters the phone gallery')
        await search.fill('')
        await search.blur()
        await settle(p)
      }
      if (out) await shoot(p, join(out, name + width + '.png'))
      if (name === 'kit' && width === 1440) {
        check(await p.locator('.ui-toolbar [data-ui-theme]').evaluate((el) => {
          const r = el.getBoundingClientRect()
          return r.width > 80 && r.height > 24 && el.contains(document.elementFromPoint(r.left + 10, r.top + 10))
        }), 'the finish menu is clickable on a short desktop')
        await p.setViewportSize({ width: 2000, height: 1032 })
        await settle(p)
        const rail = (await p.locator('.ui-sidebar').boundingBox())! // the workbench is shown at this width
        const cards = (await p.locator('.ui-cards').boundingBox())!
        const finishes = p.locator('.ui-toolbar [data-ui-theme]')
        check(await finishes.evaluate((el) => el.getBoundingClientRect().width > 80 && el.getBoundingClientRect().height > 24 &&
          el.closest('label')!.getBoundingClientRect().width > 80 && Array.from((el as HTMLSelectElement).options).filter(o => o.value).length === 7) &&
          await p.locator('.ui-quick-builds button:visible').count() === 4, 'the toolbar exposes all seven finishes alongside the four quick keys')
        const touch = (await p.locator('[data-card="touch"]').boundingBox())!
        check(Math.abs(rail.width - 302) <= 2 && Math.abs(cards.x - 333) <= 2 && Math.abs(cards.y - 217) <= 3 &&
          Math.abs(touch.x - 1263) < 9 && cards.y + cards.height <= 1032,
        'the Kit keeps the reference rail, header and wide touch window ' + JSON.stringify({ rail, cards, touch }))
        if (out) await shoot(p, join(out, 'kit2000-content.png'))
        await p.setViewportSize({ width: 2000, height: 1125 })
        await settle(p)
        for (const group of ['.ui-category-list', '.ui-desktop-modes']) {
          const lamp = await pixels(p, group + ' [aria-pressed="true"]')
          check(lamp.some((v, i) => i % 4 === 0 && v > 180 && v > lamp[i + 1] * 1.4),
            'the selected key keeps its lamp lit in ' + group)
        }
        check(await p.locator('.ui-cards').evaluate((el) => {
          const rail = document.querySelector('.ui-sidebar')!.getBoundingClientRect()
          const canvas = document.querySelector<HTMLCanvasElement>('[data-workbench-gpu]')!
          const bottom = el.getBoundingClientRect().bottom
          return rail.width >= innerWidth * .13 && rail.width <= innerWidth * .17 &&
            bottom >= innerHeight * .92 && bottom <= innerHeight &&
            canvas.width === innerWidth * devicePixelRatio && canvas.height === innerHeight * devicePixelRatio
        }), 'the large desktop kit fills the screen with a full-resolution canvas and keeps both rows in view ' +
          JSON.stringify(await p.locator('.ui-cards').boundingBox()))
        if (out) await shoot(p, join(out, 'kit2000.png'))
        await p.setViewportSize({ width, height })
        await settle(p)
        await exerciseKit(p)
      }
      if (name === 'audio' && width === 390) {
        // Older deployments serve the catalogue but cannot display the framed deck.
        await p.route('**/studio/audio/', (route) => route.request().frame() === p.mainFrame()
          ? route.continue() : route.fulfill({ contentType: 'text/html', body: '<body>Not available</body>' }))
        await p.reload({ waitUntil: 'domcontentloaded' })
        await p.locator('[data-audio-list]').waitFor({ timeout: 15000 })
        check(await p.locator('iframe[title="Audio Studio"]').count() === 0, 'an unavailable framed Audio page restores the inline library')
      }
    } catch (error) { check(false, label + ' ' + (error as Error).message) } // what Playwright and check throw
    finally { await p.context().close() }
  }
}
await finish('studio-render')
