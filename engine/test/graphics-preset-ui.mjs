// The Settings' Graphics preset (#704, page/realm-ui.ts) in real headless Chrome, with no GPU and no world: the real panel
// over the real pacing feature and graphics-setup.ts, at a desk's size and a phone's.
//   - Preset is exactly three keys, Quality, Performance and Custom;
//   - with Quality or Performance no frame-rate number is in the panel (labels, titles, outputs), and Custom's controls
//     (Graphics quality, FPS limit and its typed field, dynamic resolution) are not shown;
//   - with Custom they are, with the frame rate the limit gives; a typed 500 is kept as 360, a typed 45 as 45;
//   - a preset put back after Custom has Quality's values, and Custom's controls go away again.
//
//   node test/graphics-preset-ui.mjs [--shots dir [--chrome]]   (--shots: a screenshot of each preset at each size)
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { arg, has, here, serve } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const shots = arg('shots', null)
if (shots) mkdirSync(shots, { recursive: true })

const HARNESS = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>html, body { margin: 0; height: 100%; background: linear-gradient(#87a9c8, #c9b79c 70%, #6f6a60); }</style></head>
<body><canvas id="c" style="position:fixed;inset:0;width:100vw;height:100vh"></canvas>
<script type="module">
  import { input } from '/page/input.ts'
  import { realmControls } from '/page/realm-ui.ts'
  import { createGraphicsSetup } from '/page/graphics-setup.ts'
  import { pacingFeature as pacing } from '/page/features/pacing.ts'
  pacing.init({ tier: 'desktop', blur: () => {}, storage: null })
  let level = 'high', scale = 0.75, auto = true
  const choice = createGraphicsSetup({ pacing, level: (l) => { level = l }, dynamicResolution: () => { auto = true }, upscaler: () => {} }, () => {})
  const presets = [{ id: 'auto', label: 'Dynamic', shortLabel: 'Auto', auto: true, scale: null }, { id: 'native', label: 'Native AA', shortLabel: 'Native', auto: false, scale: 1 }, { id: 'quality', label: 'Quality (67%)', shortLabel: 'Quality', auto: false, scale: 0.67 }, { id: 'balanced', label: 'Balanced (59%)', shortLabel: 'Balanced', auto: false, scale: 0.59 }, { id: 'performance', label: 'Performance (50%)', shortLabel: 'Perf', auto: false, scale: 0.5 }, { id: 'ultra', label: 'Ultra Perf (35%)', shortLabel: 'Ultra', auto: false, scale: 0.35 }]
  const graphics = {
    presets: ['low', 'medium', 'high'], get: () => level, set: (p) => { choice.custom(); level = p },
    resolution: {
      get: () => ({ scale, auto, setup: choice.setup, limit: choice.limit, fixed: false, lockedFps: pacing.lockedFps, refreshHz: pacing.refreshHz }),
      set: (to) => {
        if (to.setup) choice.choose(to.setup)
        if (to.limit) { choice.custom(); choice.setLimit(to.limit) }
        if (to.auto !== undefined || to.scale !== undefined) { choice.custom(); if (to.auto !== undefined) auto = to.auto; if (to.scale !== undefined) { scale = to.scale; auto = false } }
      },
    },
    motionBlur: { get: () => pacing.motionBlur, set: (s) => { choice.custom(); pacing.setMotionBlur(s, false) } },
    upscaler: { modes: ['tsr', 'easu', 'off'], presets, get: () => ({ mode: 'tsr', preset: auto ? 'auto' : 'custom', sharpness: 0.5, available: true }), setMode() { choice.custom() }, setPreset() { choice.custom() }, setSharpness() { choice.custom() } },
  }
  const watchers = new Set()
  const ui = realmControls({ march: { day: 1, rain: 0, cloud: 0, fog: 0, front: 0 }, controls: input(document.getElementById('c'), { phone: matchMedia('(pointer: coarse)').matches }), hour: () => 12, setHour() {}, east: () => 0, tools: ['Hammer', 'Charge'], tool: () => 0, pickTool() {}, reset() {}, watch: (fn) => void watchers.add(fn), graphics })
  // A frame a refresh, as the page has them: the pacing feature measures the display from these.
  const frame = (now) => { pacing.due(now); for (const fn of watchers) fn(16); requestAnimationFrame(frame) }
  requestAnimationFrame(frame)
  window.__ui = ui; window.__choice = choice; window.__pacing = pacing; window.__level = () => level
  window.__ready = true
</script></body></html>`

const server = await serve()
// (--chrome: the installed Chrome, for screenshots the kit's voxels are drawn in on a real GPU; the checks need only the bundled Chromium.)
const browser = await chromium.launch(has('chrome') ? { channel: 'chrome', headless: true } : { headless: true })
const errors = []
const SIZES = [['desktop', { viewport: { width: 1280, height: 800 } }], ['phone', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }]]
try {
  for (const [size, options] of SIZES) {
    const ctx = await browser.newContext(options)
    const p = await ctx.newPage()
    p.on('pageerror', (e) => errors.push(String(e)))
    // (The page server does not serve stylesheets: the kit's is handed to the harness as the page has it.)
    await p.route('**/kit/voxelmorphism.css', (route) => route.fulfill({ status: 200, contentType: 'text/css', body: readFileSync(join(here, 'kit', 'voxelmorphism.css')) }))
    await p.route('**/__preset-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
    await p.goto(`${server.url}/__preset-harness__`)
    await p.waitForFunction(() => window.__ready === true)
    await p.waitForTimeout(shots ? 6000 : 1500)
    // Where the panel is behind its key (a phone), open it.
    await p.evaluate(() => window.__ui.fold(false))
    await p.waitForTimeout(100)
    const read = () => p.evaluate(() => {
      const panel = document.querySelector('#realm .sky')
      const shown = (el) => el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })
      const texts = [panel.innerText]
      for (const el of panel.querySelectorAll('[title], [aria-label], [placeholder]')) if (shown(el)) texts.push(el.title ?? '', el.getAttribute('aria-label') ?? '', el.getAttribute('placeholder') ?? '')
      const setupKeys = [...document.querySelectorAll('#realm input[name=realm-setup]')]
      return {
        setupValues: setupKeys.map((el) => el.value), setupLabels: setupKeys.map((el) => el.parentElement.textContent.trim()), setupChecked: setupKeys.filter((el) => el.checked).map((el) => el.value),
        text: texts.join('\n'),
        limit: { shown: !!document.querySelector('#realm .fps-limit') && shown(document.querySelector('#realm .fps-limit')), keys: [...document.querySelectorAll('#realm input[name=realm-limit]')].map((el) => el.parentElement.textContent.trim()), typed: (() => { const el = document.querySelector('#realm input.limit-fps'); return el ? { shown: shown(el), min: el.min, max: el.max } : null })(), hint: document.querySelector('#realm .limit-hint')?.textContent ?? '', here: document.querySelector('#realm output.fps-here')?.value ?? '' },
        level: { shown: shown(document.querySelector('#realm .gfx-level')), keys: [...document.querySelectorAll('#realm input[name=realm-graphics]')].map((el) => el.parentElement.textContent.trim()), checked: [...document.querySelectorAll('#realm input[name=realm-graphics]')].filter((el) => el.checked).map((el) => el.value) },
        dyn: shown(document.querySelector('#realm .res-auto')), blur: shown(document.querySelector('#realm .blur-amount')),
        setup: window.__choice.setup, fits: (() => { const r = panel.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: innerHeight, w: innerWidth, right: r.right } })(),
      }
    })
    const NO_FPS = /\bfps\b|\bmax fps\b|\d\s*fps/i
    const shoot = async (name) => { if (shots) await p.waitForTimeout(4000)
      if (shots) await p.screenshot({ path: join(shots, `${size}-${name}.png`), timeout: 120_000 }) }

    let s = await read()
    check(s.setupValues.join() === 'quality,performance,custom' && s.setupLabels.join() === 'Quality,Performance,Custom', `${size}: Preset is exactly three keys, Quality, Performance and Custom (${s.setupLabels.join(', ')})`)
    check(s.setupChecked.join() === 'performance', `${size}: Performance is the one chosen when the page opens (${s.setupChecked.join()})`)
    check(!NO_FPS.test(s.text), `${size}: Performance shows no frame-rate number (${NO_FPS.exec(s.text)?.[0] ?? 'none'})`)
    check(!s.limit.shown && !s.level.shown && !s.dyn && !s.blur, `${size}: Performance shows none of Custom's controls (limit ${s.limit.shown}, quality ${s.level.shown}, dynamic ${s.dyn}, blur ${s.blur})`)
    await shoot('performance')

    await p.evaluate(() => document.querySelector('#realm input[name=realm-setup][value=quality]').click())
    s = await read()
    check(s.setup === 'quality' && s.setupChecked.join() === 'quality', `${size}: Quality is chosen`)
    check(!NO_FPS.test(s.text), `${size}: Quality shows no frame-rate number (${NO_FPS.exec(s.text)?.[0] ?? 'none'})`)
    check(!s.limit.shown && !s.level.shown, `${size}: Quality shows none of Custom's controls`)
    await shoot('quality')

    await p.evaluate(() => document.querySelector('#realm input[name=realm-setup][value=custom]').click())
    await p.waitForTimeout(150)
    s = await read()
    check(s.setup === 'custom' && s.setupChecked.join() === 'custom', `${size}: Custom is chosen`)
    check(s.limit.shown && s.limit.keys.join('|') === 'Match display|30|60|120' && s.limit.typed?.shown && s.limit.typed.min === '20' && s.limit.typed.max === '360', `${size}: Custom has the FPS limit: ${s.limit.keys.join(', ')} and a typed field from ${s.limit.typed?.min} to ${s.limit.typed?.max}`)
    check(/matched to your display/i.test(s.limit.hint), `${size}: the limit says in a line that it is matched to the display ("${s.limit.hint}")`)
    check(/^\d+ fps on this display$/.test(s.limit.here), `${size}: Custom shows the frame rate the limit gives ("${s.limit.here}")`)
    check(s.level.shown && s.level.keys.join() === 'Low,Medium,High' && s.level.checked.join() === 'high' && s.dyn && s.blur, `${size}: Custom has Graphics quality (${s.level.keys.join(', ')}, ${s.level.checked.join()}), dynamic resolution and motion blur`)
    check(s.fits.bottom <= s.fits.h && s.fits.top >= 0, `${size}: Custom's panel ends at ${Math.round(s.fits.bottom)} of ${s.fits.h}`)
    await shoot('custom')
    // The order of Custom's groups, the gap between them, the Preset's keys, and the keys at the foot reached by scrolling.
    const lay = await p.evaluate(() => {
      const sky = document.querySelector('#realm .sky'), shown = (el) => el.checkVisibility({ checkVisibilityCSS: true }) && el.getBoundingClientRect().height > 1
      const heads = [...sky.querySelectorAll('.gfx-setup h3, .gfx-level h3, .fps-limit h3, .res-dynamic .r-title, .res-upscale h3, .blur-amount h3')].filter(shown).map((el) => el.textContent.trim())
      const looks = sky.querySelector('.realm-looks'), custom = sky.querySelector('.custom'), part = sky.querySelector('.part.gfx')
      const groups = [...sky.querySelectorAll('.gfx-setup, .gfx-level, .fps-limit, .res-dynamic, .res-upscale, .blur-amount')].filter(shown).map((el) => el.getBoundingClientRect())
      const gaps = groups.slice(1).map((r, i) => Math.round(r.top - groups[i].bottom))
      const keys = [...sky.querySelectorAll('.setups > label')].map((el) => { const r = el.getBoundingClientRect(), t = (el.querySelector('.vx-label') ?? el).getBoundingClientRect(); return { w: Math.round(r.width * 10) / 10, inside: t.left >= r.left - 0.5 && t.right <= r.right + 0.5 } })
      const blur = sky.querySelector('.blur-amount output'), blurHead = sky.querySelector('.blur-amount header')
      return { heads, looksLast: !!looks && part.lastElementChild !== null && custom.compareDocumentPosition(looks) === Node.DOCUMENT_POSITION_FOLLOWING, gaps, keys, blurClear: blur && blurHead ? blur.getBoundingClientRect().top >= blurHead.getBoundingClientRect().top - 0.5 : false }
    })
    check(lay.heads.join('|') === 'Preset|Graphics quality|FPS limit|Dynamic resolution|Upscaling|Motion blur', `${size}: Custom's groups run Preset, Graphics quality, FPS limit, Dynamic resolution, Upscaling, Motion blur (${lay.heads.join(', ')})`)
    check(lay.looksLast, `${size}: Look theme and Loading screen are after all of Custom's groups`)
    check(lay.gaps.every((g) => g >= 8), `${size}: each group stands at least 8 px under the one above it (${lay.gaps.join(', ')})`)
    check(lay.keys.length === 3 && lay.keys.every((k) => Math.abs(k.w - lay.keys[0].w) < 1) && lay.keys.every((k) => k.inside), `${size}: the three Preset keys are one width with their words inside (${JSON.stringify(lay.keys)})`)
    // The panel scrolls where it is taller than the window: its last keys are reached at the end of the scroll.
    const foot = await p.evaluate(() => {
      const sky = document.querySelector('#realm .sky')
      sky.scrollTop = sky.scrollHeight
      const keys = [...sky.querySelectorAll('.foot > .vx-button')].filter((el) => el.checkVisibility()).map((el) => ({ name: el.textContent.trim(), bottom: Math.round(el.getBoundingClientRect().bottom), top: Math.round(el.getBoundingClientRect().top) }))
      return { scrolls: sky.scrollHeight > sky.clientHeight + 1 || sky.scrollTop === 0, keys, h: innerHeight }
    })
    check(foot.keys.length >= 2 && foot.keys.every((k) => k.bottom <= foot.h && k.top >= 0) && foot.keys.some((k) => k.name === 'Credits') && foot.keys.some((k) => /reset world/i.test(k.name)), `${size}: at the end of the scroll Credits and Reset world are in the window (${JSON.stringify(foot.keys)} of ${foot.h})`)
    await shoot('custom-scrolled')
    await p.evaluate(() => { document.querySelector('#realm .sky').scrollTop = 0 })

    // A typed limit: 500 is kept as 360, 45 as 45; a key sets its own.
    await p.fill('#realm input.limit-fps', '500'); await p.dispatchEvent('#realm input.limit-fps', 'change')
    let kept = await p.evaluate(() => ({ ...window.__choice.limit, field: document.querySelector('#realm input.limit-fps').value }))
    check(kept.fps === 360, `${size}: a typed 500 is kept as 360 (${JSON.stringify(kept)})`)
    await p.fill('#realm input.limit-fps', '45'); await p.dispatchEvent('#realm input.limit-fps', 'change')
    kept = await p.evaluate(() => ({ ...window.__choice.limit }))
    check(kept.fps === 45, `${size}: a typed 45 is kept as 45`)
    await p.fill('#realm input.limit-fps', '3'); await p.dispatchEvent('#realm input.limit-fps', 'change')
    kept = await p.evaluate(() => ({ ...window.__choice.limit }))
    check(kept.fps === 20, `${size}: a typed 3 is kept as 20`)
    await p.evaluate(() => document.querySelector('#realm input[name=realm-limit][value=display]').click())
    kept = await p.evaluate(() => ({ ...window.__choice.limit }))
    check(kept.fps === 0 && kept.unlimited === undefined, `${size}: Match display is every refresh, and there is no Unlimited`)
    await p.evaluate(() => document.querySelector('#realm input[name=realm-limit][value="60"]').click())
    check(await p.evaluate(() => window.__choice.limit.fps === 60 && document.querySelector('#realm input[name=realm-limit][value="60"]').checked), `${size}: a limit key sets its rate`)
    await p.evaluate(() => document.querySelector('#realm input[name=realm-graphics][value=low]').click())
    check(await p.evaluate(() => window.__level() === 'low' && window.__choice.setup === 'custom'), `${size}: Graphics quality Low is Low, and stays Custom`)

    // Back to a preset: Quality's values return and Custom's controls go.
    await p.evaluate(() => document.querySelector('#realm input[name=realm-setup][value=quality]').click())
    await p.waitForTimeout(100)
    s = await read()
    check(s.setup === 'quality' && !s.limit.shown && !s.level.shown && !NO_FPS.test(s.text) && (await p.evaluate(() => window.__level())) === 'high', `${size}: Quality again: Graphics quality High, Custom's controls gone, no frame-rate number`)
    check(await p.evaluate(() => window.__pacing.mode === 'quality'), `${size}: Quality's mode is the pacer's`)
    await ctx.close()
  }
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`)
} finally {
  await browser.close()
  server.stop()
}
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1) }
console.log('graphics-preset-ui: ok')
