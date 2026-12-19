// The Auto Store card as a browser lays it out (#1088): Buy and Test Drive stay whole inside it. Opens headless Chrome
// (no GPU, no world), so it is kept apart from auto-stores.mjs, which needs no browser.
//
//   node test/auto-stores-card.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_CARS } from '../places/sf/auto-stores.ts'
import { CHROME, here, launchChrome, serve } from '../../../engine/test/kit.mjs'

const failures = []
const check = async (what, fn) => {
  try { await fn(); console.log(`  ok   ${what}`) } catch (err) { console.log(`  FAIL ${what}: ${err instanceof Error ? err.message : String(err)}`); failures.push(what) }
}

await check('Buy and Test Drive fit and the Buy note clears finishes and messages on desktop and phone', async () => {
  // Real layout in headless Chrome (no GPU, no world): the real card over the kit's real stylesheet and key font.
  // At 1280×720 the two keys were 360 px side by side in a 308 px card, and "Test Drive" ran off the screen.
  const harness = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/kit/voxelmorphism.css"></head><body><script type="module">'
    + "import { autoStoreUi } from '/games/voxels-world/places/sf/auto-store-ui.ts'; const no = () => {}; window.__ui = autoStoreUi({ pick: no, paint: no, buy: no, testDrive: no, leave: no, turn: no })"
    + '</script></body></html>'
  const dearest = STORE_CARS.reduce((a, b) => (b.price > a.price ? b : a))
  const says = [
    ['Buy and Test Drive', { model: 'saloon', price: 1200 }],
    ['the dearest car, still coming out', { model: dearest.model, price: dearest.price, loading: true, said: 'You need $14,925 more to buy the Toro Furia 6.0.' }],
    ['owned, and no car', { model: 'saloon', price: 1200, owned: true, failed: true }],
  ]
  const sizes = [
    ['1280×720', { viewport: { width: 1280, height: 720 } }],
    ['1366×600', { viewport: { width: 1366, height: 600 } }],
    ['660×720', { viewport: { width: 660, height: 720 } }],
    ['390×844 touch', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }],
    ['844×390 touch', { viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true }],
    ['320×640 touch', { viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true }],
  ]
  const server = await serve()
  let chrome = null
  const wrong = []
  try {
    chrome = await launchChrome({ ...CHROME, headless: true, args: ['--disable-gpu'] })
    for (const [size, options] of sizes) {
      const context = await chrome.newContext(options), page = await context.newPage()
      // serve.mjs hands out no stylesheets or fonts: the kit's come from the tree.
      await page.route(/\/kit\/(voxelmorphism\.css|fonts\/.+\.woff2)$/, (route) => {
        const file = new URL(route.request().url()).pathname.slice(1)
        return route.fulfill({ status: 200, contentType: file.endsWith('.css') ? 'text/css' : 'font/woff2', body: readFileSync(join(here, file)) })
      })
      await page.route('**/__auto-store-card__', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: harness }))
      await page.goto(`${server.url}/__auto-store-card__`)
      await page.waitForFunction(() => window.__ui && [...document.styleSheets].some((s) => s.href?.endsWith('voxelmorphism.css')))
      assert.ok(await page.evaluate(async () => (await document.fonts.load('20px "Vox Text"')).length), 'the key font did not load, so the widths would not be the game\'s')
      for (const [what, view] of says) {
        await page.evaluate((v) => window.__ui.show({ site: { name: 'Palm Split Motors', street: 'Van Ness Avenue' }, balance: 500, paint: null, owned: false, loading: false, failed: false, said: '', ...v }), view)
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
        const found = await page.evaluate(() => {
          const bad = [], card = document.querySelector('#auto-store .card'), c = card.getBoundingClientRect()
          const left = c.left + card.clientLeft, right = left + card.clientWidth
          const within = (r, l, rt) => r.left >= l - 0.5 && r.right <= rt + 0.5
          if (!within(c, 0, innerWidth)) bad.push(`the card spans ${c.left.toFixed(0)}..${c.right.toFixed(0)} of ${innerWidth}`)
          // (The kit's canvases reach past their parts, so the card must cut them; the keys themselves are measured below.)
          if (card.scrollWidth > card.clientWidth && !['hidden', 'clip'].includes(getComputedStyle(card).overflowX)) bad.push(`the card scrolls sideways (${card.scrollWidth} in ${card.clientWidth})`)
          const keys = card.querySelector('.keys').getBoundingClientRect()
          if (!within(keys, left, right)) bad.push(`.keys ends at ${keys.right.toFixed(0)}, the card at ${right.toFixed(0)}`)
          const cars = card.querySelector('.cars'), carsRect = cars.getBoundingClientRect()
          if (carsRect.height < 88) bad.push(`.cars collapsed to ${carsRect.height.toFixed(0)} px tall (must show at least two rows)`)
          const picked = cars.querySelector('label:has(input:checked)')
          if (picked) {
            const pr = picked.getBoundingClientRect()
            if (pr.height < 40) bad.push(`selected car row is only ${pr.height.toFixed(0)} px tall`)
            if (getComputedStyle(cars).overflowY === 'auto' && (pr.top < carsRect.top - 1 || pr.bottom > carsRect.bottom + 1)) {
              bad.push(`selected car (${pr.top.toFixed(0)}..${pr.bottom.toFixed(0)}) is clipped by .cars (${carsRect.top.toFixed(0)}..${carsRect.bottom.toFixed(0)})`)
            }
          }
          const saidEl = card.querySelector('.said'), foot = card.querySelector('.foot').getBoundingClientRect()
          if (saidEl && saidEl.textContent) {
            const sr = saidEl.getBoundingClientRect()
            if (keys.top < sr.bottom + 12) bad.push(`.keys (${keys.top.toFixed(0)}) sits too close to .said (${sr.bottom.toFixed(0)}) for 3D voxel button extrusion`)
          }
          if (foot.top < keys.bottom + 12) bad.push(`.foot (${foot.top.toFixed(0)}) sits too close to .keys (${keys.bottom.toFixed(0)}) for 3D voxel button extrusion`)
          for (const button of card.querySelectorAll('.keys button')) {
            const b = button.getBoundingClientRect(), label = button.querySelector('.vx-label'), l = label.getBoundingClientRect(), said = label.textContent
            if (!within(b, left, right)) bad.push(`"${said}" key spans ${b.left.toFixed(0)}..${b.right.toFixed(0)}, the card ${left.toFixed(0)}..${right.toFixed(0)}`)
            if (!within(l, b.left, b.right) || label.scrollWidth > label.clientWidth + 1) bad.push(`"${said}" (${l.width.toFixed(0)} px) does not fit its key (${b.width.toFixed(0)} px)`)
          }
          return bad
        })
        for (const f of found) wrong.push(`${size}, ${what}: ${f}`)
        const buy = page.locator('#auto-store .buy')
        for (const interaction of ['hover', 'focus']) {
          await page.mouse.move(0, 0)
          await buy.blur()
          await page.locator('#auto-store .card').evaluate((card) => { card.scrollTop = 0 })
          if (interaction === 'hover') await buy.hover()
          else {
            await page.keyboard.press('Tab')
            await buy.focus()
          }
          const problems = await page.evaluate((state) => {
            const card = document.querySelector('#auto-store .card'), bad = []
            if (!card.querySelector(`.buy:${state}`)) bad.push('Buy lost the interaction')
            const note = card.querySelector('.buy-note'), n = note.getBoundingClientRect()
            if (!note.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || !n.width || !n.height) bad.push('note is hidden')
            const c = card.getBoundingClientRect(), left = c.left + card.clientLeft, top = c.top + card.clientTop
            if (n.left < Math.max(0, left) - 0.5 || n.right > Math.min(innerWidth, left + card.clientWidth) + 0.5 ||
                n.top < Math.max(0, top) - 0.5 || n.bottom > Math.min(innerHeight, top + card.clientHeight) + 0.5) bad.push('note is clipped by the card or viewport')
            const labels = card.querySelectorAll('.finishes > label')
            if (labels.length !== 6) bad.push(`expected six finishes, found ${labels.length}`)
            for (const el of card.querySelectorAll('.finishes > label, .said:not(:empty)')) {
              const r = el.getBoundingClientRect()
              if (n.left < r.right && n.right > r.left && n.top < r.bottom && n.bottom > r.top) bad.push(`note covers ${el.textContent.trim()}`)
            }
            if (n.top < card.querySelector('.keys').getBoundingClientRect().bottom) bad.push('note is above the end of the action keys')
            return bad
          }, interaction)
          for (const f of problems) wrong.push(`${size}, ${what}, ${interaction}: ${f}`)
        }
      }
      await context.close()
    }
  } finally {
    await chrome?.close()
    server.stop()
  }
  assert.deepEqual(wrong, [])
})

if (failures.length) { console.error(`\nauto-stores-card: ${failures.length} FAILED`); process.exit(1) }
console.log('\nauto-stores-card: all checks passed')
process.exit(0)
