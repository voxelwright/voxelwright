// The Settings' Graphics preset (#704, #811 follow-up, page/realm-ui.ts) in real headless Chrome, with no GPU and no world:
// the real panel over the real pacing feature and graphics-setup.ts, at a desk's size and a phone's.
//   - Preset is Min, Med, High, Ultra and Custom, plus an Auto-detect button;
//   - On boot (or after clicking Auto-detect), Auto-detect runs and shows the detected tier; Custom's controls stay hidden;
//   - Choosing Min/Med/High/Ultra updates the active tier and clears Auto; clicking Auto-detect re-detects and restores Auto;
//   - With Custom, Graphics features (Shadows, Reflections, Clouds/fog/AO, GI, Fast mode), FPS limit, Dynamic resolution,
//     Upscaling and Motion blur show cleanly; a typed 500 is kept as 360, 45 as 45;
//   - Returning to a preset puts its values back and hides Custom's controls again.
//
//   node test/graphics-preset-ui.mjs [--shots dir [--chrome]]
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
  import { QUALITY_SPECS, QUALITY_TIERS, qualityFeaturesOf } from '/page/perf-mode.ts'
  import { pacingFeature as pacing } from '/page/features/pacing.ts'
  pacing.init({ tier: 'desktop', blur: () => {}, storage: null })
  let activeTier = 'high', activeFeatures = qualityFeaturesOf('high'), scale = 0.75, auto = true, upscale = 'tsr'
  const choice = createGraphicsSetup({
    pacing,
    detect: () => 'high',
    applyTier: (tier, features) => { activeTier = tier; activeFeatures = { ...features } },
    dynamicResolution: () => { auto = true },
    upscaler: (mode) => { upscale = mode },
  }, () => {}, 'high')
  choice.load(null)
  const presets = [{ id: 'auto', label: 'Dynamic', shortLabel: 'Auto', auto: true, scale: null }, { id: 'native', label: 'Native AA', shortLabel: 'Native', auto: false, scale: 1 }, { id: 'quality', label: 'Quality (67%)', shortLabel: 'Quality', auto: false, scale: 0.67 }, { id: 'balanced', label: 'Balanced (59%)', shortLabel: 'Balanced', auto: false, scale: 0.59 }, { id: 'performance', label: 'Performance (50%)', shortLabel: 'Perf', auto: false, scale: 0.5 }, { id: 'ultra', label: 'Ultra Perf (35%)', shortLabel: 'Ultra', auto: false, scale: 0.35 }]
  let probeCalls = 0
  let finishProbe = null
  const autoDetectFn = () => choice.autoDetect()
  autoDetectFn.run = () => new Promise((resolve) => {
    probeCalls++
    finishProbe = () => { finishProbe = null; resolve(choice.autoDetect()) }
  })
  const graphics = {
    presets: QUALITY_TIERS,
    get: () => activeTier,
    set: (p) => choice.choose(p),
    autoDetect: autoDetectFn,
    resolution: {
      get: () => ({
        scale, auto, setup: choice.setup, autoDetected: choice.autoDetected, detected: 'high',
        base: choice.base, features: choice.features, limit: choice.limit, fixed: false,
        lockedFps: pacing.lockedFps, refreshHz: pacing.refreshHz,
      }),
      set: (to) => {
        if (to.autoDetect) choice.autoDetect()
        if (to.setup) choice.choose(to.setup)
        if (to.features) choice.setFeatures(to.features)
        if (to.limit) { choice.custom(); choice.setLimit(to.limit) }
        if (to.auto !== undefined || to.scale !== undefined) { choice.custom(); if (to.auto !== undefined) auto = to.auto; if (to.scale !== undefined) { scale = to.scale; auto = false } }
      },
    },
    motionBlur: { get: () => pacing.motionBlur, set: (s) => { choice.custom(); pacing.setMotionBlur(s, false) } },
    upscaler: { modes: ['tsr', 'easu', 'off'], presets, get: () => ({ mode: upscale, preset: auto ? 'auto' : 'custom', sharpness: 0.5, available: true }), setMode(m) { choice.custom(); upscale = m }, setPreset() { choice.custom() }, setSharpness() { choice.custom() } },
  }
  const watchers = new Set()
  const ui = realmControls({ march: { day: 1, rain: 0, cloud: 0, fog: 0, front: 0 }, controls: input(document.getElementById('c'), { phone: matchMedia('(pointer: coarse)').matches }), hour: () => 12, setHour() {}, east: () => 0, tools: ['Hammer', 'Charge'], tool: () => 0, pickTool() {}, reset() {}, watch: (fn) => void watchers.add(fn), graphics })
  const frame = (now) => { pacing.due(now); for (const fn of watchers) fn(16); requestAnimationFrame(frame) }
  requestAnimationFrame(frame)
  window.__ui = ui; window.__choice = choice; window.__pacing = pacing; window.__tier = () => activeTier; window.__features = () => activeFeatures; window.__upscale = () => upscale; window.__probeCalls = () => probeCalls; window.__finishProbe = () => finishProbe?.()
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch(has('chrome') ? { channel: 'chrome', headless: true } : { headless: true })
const errors = []
const SIZES = [['desktop', { viewport: { width: 1280, height: 800 } }], ['phone', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }]]
try {
  for (const [size, options] of SIZES) {
    const ctx = await browser.newContext(options)
    const p = await ctx.newPage()
    p.on('pageerror', (e) => errors.push(String(e)))
    await p.route('**/kit/voxelmorphism.css', (route) => route.fulfill({ status: 200, contentType: 'text/css', body: readFileSync(join(here, 'kit', 'voxelmorphism.css')) }))
    await p.route('**/__preset-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
    await p.goto(`${server.url}/__preset-harness__`)
    await p.waitForFunction(() => window.__ready === true)
    await p.waitForTimeout(shots ? 6000 : 1500)
    await p.evaluate(() => { window.__ui.fold(false); document.querySelector('#esc-tab-graphics')?.click() })
    await p.waitForTimeout(100)
    const read = () => p.evaluate(() => {
      const panel = document.querySelector('#realm .sky')
      const shown = (el) => el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })
      const texts = [panel.innerText]
      for (const el of panel.querySelectorAll('[title], [aria-label], [placeholder]')) if (shown(el)) texts.push(el.title ?? '', el.getAttribute('aria-label') ?? '', el.getAttribute('placeholder') ?? '')
      const setupKeys = [...document.querySelectorAll('#realm input[name=realm-setup]')]
      return {
        setupValues: setupKeys.map((el) => el.value), setupLabels: setupKeys.map((el) => el.parentElement.textContent.trim()), setupChecked: setupKeys.filter((el) => el.checked).map((el) => el.value),
        autoText: document.querySelector('#realm output.setup-auto')?.value ?? '',
        autoBtnShown: shown(document.querySelector('#realm button.auto-detect')),
        text: texts.join('\n'),
        limit: { shown: !!document.querySelector('#realm .fps-limit') && shown(document.querySelector('#realm .fps-limit')), keys: [...document.querySelectorAll('#realm input[name=realm-limit]')].map((el) => el.parentElement.textContent.trim()), typed: (() => { const el = document.querySelector('#realm input.limit-fps'); return el ? { shown: shown(el), min: el.min, max: el.max } : null })(), hint: document.querySelector('#realm .limit-hint')?.textContent ?? '', here: document.querySelector('#realm output.fps-here')?.value ?? '' },
        toggles: { shown: shown(document.querySelector('#realm .gfx-toggles')), keys: [...document.querySelectorAll('#realm input.gfx-feature')].map((el) => ({ feature: el.dataset.feature, checked: el.checked })) },
        dyn: shown(document.querySelector('#realm .res-auto')), blur: shown(document.querySelector('#realm .blur-amount')),
        setup: window.__choice.setup, autoDetected: window.__choice.autoDetected,
        fits: (() => { const r = panel.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: innerHeight, w: innerWidth, right: r.right } })(),
      }
    })
    const NO_FPS = /\bfps\b|\bmax fps\b|\d\s*fps/i
    const shoot = async (name) => { if (shots) await p.waitForTimeout(4000); if (shots) await p.screenshot({ path: join(shots, `${size}-${name}.png`), timeout: 120_000 }) }

    let s = await read()
    check(s.setupValues.join() === 'min,med,high,ultra,custom' && s.setupLabels.join() === 'Min,Med,High,Ultra,Custom', `${size}: Preset has Min, Med, High, Ultra and Custom (${s.setupLabels.join(', ')})`)
    check(s.setupChecked.join() === 'high' && s.autoDetected && s.autoText === 'Auto (High)' && s.autoBtnShown, `${size}: opens with pre-boot Auto-detect (High), Auto-detect button shown (${s.autoText})`)
    check(!NO_FPS.test(s.text), `${size}: Auto preset shows no frame-rate number`)
    check(!s.limit.shown && !s.toggles.shown && !s.dyn && !s.blur, `${size}: Preset hides Custom controls`)
    await shoot('high-auto')

    await p.evaluate(() => document.querySelector('#realm input[name=realm-setup][value=high]').click())
    await p.waitForTimeout(100)
    s = await read()
    check(s.setup === 'high' && s.setupChecked.join() === 'high' && !s.autoDetected && s.autoText === '', `${size}: clicking already-checked High clears Auto and keeps manual High`)

    await p.evaluate(() => document.querySelector('#realm input[name=realm-setup][value=min]').click())
    await p.waitForTimeout(100)
    s = await read()
    check(s.setup === 'min' && s.setupChecked.join() === 'min' && !s.autoDetected && s.autoText === '', `${size}: Min is chosen manually and clears Auto label`)
    check(await p.evaluate(() => window.__features().fastShade === true && window.__upscale() === 'off' && window.__pacing.motionBlur === 0), `${size}: Min sets fastShade, upscaler off, motion blur 0`)
    check(!s.limit.shown && !s.toggles.shown, `${size}: Min hides Custom controls`)
    await shoot('min')

    await p.evaluate(() => document.querySelector('#realm button.auto-detect').click())
    await p.waitForTimeout(40)
    const busy = await p.evaluate(() => {
      const btn = document.querySelector('#realm button.auto-detect')
      return { text: btn?.textContent?.trim(), disabled: Boolean(btn?.disabled), busy: btn?.getAttribute('aria-busy'), calls: window.__probeCalls() }
    })
    check(busy.text === 'Testing…' && busy.disabled && busy.busy === 'true' && busy.calls === 1, `${size}: Auto-detect button shows disabled Testing… state while probing (${JSON.stringify(busy)})`)
    await p.evaluate(() => { document.querySelector('#realm button.auto-detect').click(); window.__finishProbe() })
    await p.waitForTimeout(60)
    const done = await p.evaluate(() => {
      const btn = document.querySelector('#realm button.auto-detect')
      return { text: btn?.textContent?.trim(), disabled: Boolean(btn?.disabled), busy: btn?.getAttribute('aria-busy'), calls: window.__probeCalls() }
    })
    check(done.text === 'Auto-detect' && !done.disabled && done.busy === null && done.calls === 1, `${size}: Auto-detect button restores after probe and ignores duplicate clicks (${JSON.stringify(done)})`)
    s = await read()
    check(s.setup === 'high' && s.setupChecked.join() === 'high' && s.autoDetected && s.autoText === 'Auto (High)', `${size}: clicking Auto-detect restores detected High tier`)
    check(await p.evaluate(() => window.__features().fastShade === false && window.__upscale() === 'tsr' && window.__pacing.motionBlur === 1), `${size}: Auto-detect restores TSR and motion blur`)

    await p.evaluate(() => document.querySelector('#realm input[name=realm-setup][value=custom]').click())
    await p.waitForTimeout(150)
    s = await read()
    check(s.setup === 'custom' && s.setupChecked.join() === 'custom' && !s.autoDetected, `${size}: Custom is chosen`)
    check(s.limit.shown && s.limit.keys.join('|') === 'Match display|30|60|120' && s.limit.typed?.shown && s.limit.typed.min === '20' && s.limit.typed.max === '360', `${size}: Custom shows FPS limit`)
    check(/^\d+ fps on this display$/.test(s.limit.here), `${size}: Custom shows display rate ("${s.limit.here}")`)
    check(s.toggles.shown && s.toggles.keys.map((k) => k.feature).join() === 'shadows,mirrors,volumetrics,gi,fastShade' && s.dyn && s.blur, `${size}: Custom shows feature switches, dynamic resolution and motion blur`)
    check(s.fits.bottom <= s.fits.h && s.fits.top >= 0, `${size}: Custom's panel fits in window (${Math.round(s.fits.bottom)} of ${s.fits.h})`)
    await shoot('custom')

    const lay = await p.evaluate(() => {
      const sky = document.querySelector('#realm .sky'), shown = (el) => el.checkVisibility({ checkVisibilityCSS: true }) && el.getBoundingClientRect().height > 1
      const heads = [...sky.querySelectorAll('.gfx-setup h3, .gfx-level h3, .fps-limit h3, .res-dynamic .r-title, .res-upscale h3, .blur-amount h3')].filter(shown).map((el) => el.textContent.trim())
      const looks = sky.querySelector('.realm-looks'), custom = sky.querySelector('.custom'), part = sky.querySelector('.part.gfx')
      const groups = [...sky.querySelectorAll('.gfx-setup, .gfx-level, .fps-limit, .res-dynamic, .res-upscale, .blur-amount')].filter(shown).map((el) => el.getBoundingClientRect())
      const gaps = groups.slice(1).map((r, i) => Math.round(r.top - groups[i].bottom))
      const keys = [...sky.querySelectorAll('.setups > label')].map((el) => { const r = el.getBoundingClientRect(), t = (el.querySelector('.vx-label') ?? el).getBoundingClientRect(); return { value: el.querySelector('input')?.value, w: Math.round(r.width * 10) / 10, inside: t.left >= r.left - 0.5 && t.right <= r.right + 0.5 } })
      return { heads, looksLast: !!looks && part.lastElementChild !== null && custom.compareDocumentPosition(looks) === Node.DOCUMENT_POSITION_FOLLOWING, gaps, keys }
    })
    check(lay.heads.join('|') === 'Preset|Graphics features|FPS limit|Dynamic resolution|Upscaling|Motion blur', `${size}: Custom groups ordered cleanly (${lay.heads.join(', ')})`)
    check(lay.looksLast, `${size}: Look theme and Loading screen are after Custom groups`)
    check(lay.gaps.every((g) => g >= 8), `${size}: each group stands >= 8 px apart (${lay.gaps.join(', ')})`)
    check(lay.keys.length === 5 && lay.keys.every((k) => k.inside), `${size}: all 5 Preset keys keep words inside (${JSON.stringify(lay.keys)})`)

    const foot = await p.evaluate(() => {
      const sky = document.querySelector('#realm .sky'), panes = sky.querySelector('.esc-panes')
      if (panes) panes.scrollTop = panes.scrollHeight
      sky.scrollTop = sky.scrollHeight
      const keys = [...sky.querySelectorAll('.foot > .vx-button')].filter((el) => el.checkVisibility()).map((el) => ({ name: el.textContent.trim(), bottom: Math.round(el.getBoundingClientRect().bottom), top: Math.round(el.getBoundingClientRect().top) }))
      return { keys, h: innerHeight }
    })
    check(foot.keys.length >= 2 && foot.keys.every((k) => k.bottom <= foot.h && k.top >= 0) && foot.keys.some((k) => k.name === 'Credits') && foot.keys.some((k) => /reset world/i.test(k.name)), `${size}: foot actions visible after scroll`)
    await p.evaluate(() => { window.__ui.fold(true); window.__ui.fold(false) })
    check((await p.evaluate(() => { const sky = document.querySelector('#realm .sky'); return Math.max(sky.scrollTop, sky.querySelector('.esc-panes')?.scrollTop ?? 0) })) === 0, `${size}: reopening panel resets scrollTop to top`)

    // Toggle GI off and Fast mode on in Custom, type FPS limits, then return to Ultra.
    await p.evaluate(() => document.querySelector('#realm input.gfx-feature[data-feature=gi]').click())
    check(await p.evaluate(() => window.__features().gi === false && window.__choice.setup === 'custom'), `${size}: toggling GI off keeps Custom`)
    await p.fill('#realm input.limit-fps', '500'); await p.dispatchEvent('#realm input.limit-fps', 'change')
    check((await p.evaluate(() => window.__choice.limit.fps)) === 360, `${size}: typed 500 clamps to 360`)
    await p.fill('#realm input.limit-fps', '45'); await p.dispatchEvent('#realm input.limit-fps', 'change')
    check((await p.evaluate(() => window.__choice.limit.fps)) === 45, `${size}: typed 45 stays 45`)
    await p.fill('#realm input.limit-fps', '3'); await p.dispatchEvent('#realm input.limit-fps', 'change')
    check((await p.evaluate(() => window.__choice.limit.fps)) === 20, `${size}: typed 3 clamps to 20`)
    await p.evaluate(() => document.querySelector('#realm input[name=realm-limit][value=display]').click())
    check((await p.evaluate(() => window.__choice.limit.fps)) === 0, `${size}: Match display sets fps 0`)

    await p.evaluate(() => document.querySelector('#realm input[name=realm-setup][value=ultra]').click())
    await p.waitForTimeout(100)
    s = await read()
    check(s.setup === 'ultra' && !s.limit.shown && !s.toggles.shown && !NO_FPS.test(s.text) && (await p.evaluate(() => window.__features().gi)) === true, `${size}: Ultra restores GI, hides Custom controls`)
    const blurCustomSync = await p.evaluate(() => {
      const el = document.querySelector('#realm .sky input.blur')
      el.value = '40'
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return !document.querySelector('#realm .sky .custom')?.hidden && document.querySelector('#realm input[name=realm-setup]:checked')?.value === 'custom'
    })
    check(blurCustomSync, `${size}: adjusting motion blur reveals Custom synchronously`)
    await ctx.close()
  }
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`)
} finally {
  await browser.close()
  server.stop()
}
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1) }
console.log('graphics-preset-ui: ok')
