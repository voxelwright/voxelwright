// The settings key (a gear) in the SF realm's first view (#506, page/first.ts, page/realm-ui.ts): the weather, the hour and the
// graphics before the visitor goes in. The folder `node sf/build.mjs` writes, served as plain files; Chrome with
// WebGPU at 1440 x 900, on an upright phone of 390 x 844 and on one on its side (844 x 390). One GPU is shared, so it
// waits its turn.
//
//   node test/sf-sky.mjs [--no-build] [--dist dist-sf] [--sizes desk,phone,side] [--shots ~/.village/engine/sf/landing-sky]
//
// It fails unless, at each size:
//   - the first view shows the settings key, a gear named "Weather, time of day and graphics", and nothing else of the
//     realm's (no tools, no thumbs' keys), its panel folded; the key in the top right, clear of every board and of the
//     credits key, and the banner never under it;
//   - the key opens the deck on World (no Say and no Reset world); Picture selects graphics/resolution/upscaling, and Look
//     selects look themes and window glow; open on any layer, it leaves the EXPLORE board, its tower (projected from its
//     record) and BLOG clear;
//   - a press on Fog brings fog, and a press on Low draws at Low and keeps it (localStorage), and neither asks for
//     the way in nor leaves the focus on the control: Enter after it opens the eggs' line, as in the first view;
//   - the key folds the panel again, and Low is still chosen after a reload;
//   - (desk and upright phone) two presses on the EXPLORE board still go in, the panel folded behind the key there,
//     and the way back comes to the first view with the key shown and the panel folded.
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const dist = resolve(here, arg('dist', 'dist-sf')), shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'landing-sky'))
const sizes = arg('sizes', 'desk,phone,side').split(',')
const failures = [], errors = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`missing ${join(dist, 'sf', 'index.html')}: build SF or pass a valid --dist`); process.exit(1) }
mkdirSync(shots, { recursive: true })
const site = await plain(dist, '127.0.0.1', 0)
const back = await turn()
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
const browser = await chromium.launch({ ...CHROME, headless: !has('headed') })
const SIZES = {
  desk: { viewport: { width: 1440, height: 900 } },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  side: { viewport: { width: 844, height: 390 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  // (A smaller phone on its side, 667 x 375: not in the default sizes, asked for with --sizes.)
  small: { viewport: { width: 667, height: 375 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
}
const ready = (page) => page.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && globalThis.engine.boards && globalThis.engine.far?.whole && globalThis.engine.explore && globalThis.engine.eggs, null, { timeout: 300_000 })
const until = (page, what, ms = 30_000) => page.waitForFunction(what, null, { timeout: ms }).then(() => true, () => false)

/** What of the realm's controls is seen, and where the key is against the boards and the credits key (CSS px). */
const look = (page) => page.evaluate(() => {
  const vis = (el) => !!el && !el.closest('[hidden]') && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  const box = (el) => { const r = el.getBoundingClientRect(); return { x0: r.left, y0: r.top, x1: r.right, y1: r.bottom } }
  const e = globalThis.engine, key = document.querySelector('#realm .fold')
  // (A kit key's solid stands up and to the left of its face, and a voxel past it all round: 12 px is room for it.)
  const k = box(key), grown = { x0: k.x0 - 12, y0: k.y0 - 12, x1: k.x1 + 4, y1: k.y1 + 4 }
  const meets = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1
  // (A neon sign's box is not all sign: the parts of it that are, boards.where `parts`.)
  const boards = e.boards.records.flatMap((b) => { const w = e.boards.where(b.id); return !w ? [] : (w.parts ?? [{ x0: w.x - w.wide / 2, y0: w.y - w.high / 2, x1: w.x + w.wide / 2, y1: w.y + w.high / 2 }]).map((p) => ({ id: b.id, ...p })) })
  // What the open panel must leave clear: the PLAY sign (the board that leads in), its tower (the building beside it,
  // from the street up to the sign's point and 30 m either side of its middle, projected as sf-towers.mjs projects
  // the landmarks; the sign's own box is the rest of it) and BLOG.
  const v = e.view(), rect = document.querySelector('canvas').getBoundingClientRect()
  const on = (c) => { const d = [c[0] - v.eye[0], c[1] - v.eye[1], c[2] - v.eye[2]], far = d[0] * v.forward[0] + d[1] * v.forward[1] + d[2] * v.forward[2]; return { x: (((d[0] * v.right[0] + d[1] * v.right[1] + d[2] * v.right[2]) / (v.tanHalf * (rect.width / rect.height) * far) + 1) / 2) * rect.width, y: ((1 - (d[0] * v.up[0] + d[1] * v.up[1] + d[2] * v.up[2]) / (v.tanHalf * far)) / 2) * rect.height, far } }
  const ex = e.boards.records.find((r) => r.does === 'explore'), foot = ex && on([ex.building[0], 0, ex.building[1]]), roof = ex && on([ex.building[0], ex.at[1], ex.building[1]])
  const half = foot && ((300 / roof.far / v.tanHalf) / 2) * rect.height
  const tower = foot && { id: 'explore\'s tower', x0: roof.x - half, y0: roof.y, x1: roof.x + half, y1: Math.min(innerHeight, foot.y) }
  const keep = [...boards.filter((b) => b.id === 'explore' || b.id === 'blog'), ...(tower ? [tower] : [])]
  const sky = document.querySelector('#realm .sky'), s = sky.getBoundingClientRect(), solid = { x0: s.left - 12, y0: s.top - 12, x1: s.right + 4, y1: s.bottom + 4 }
  const covers = vis(sky) ? keep.filter((b) => meets(solid, b)).map((b) => b.id) : []
  // A seat's words inside its key: clear of its side walls (two cells of the panel's own size each side).
  const cell = parseFloat(getComputedStyle(sky).getPropertyValue('--vx')) || 4
  const cramped = vis(sky) ? [...sky.querySelectorAll('.vx-toggle-group > label')].filter(vis).filter((l) => { const w = (l.querySelector('.vx-label') ?? l).getBoundingClientRect(), r = l.getBoundingClientRect(); return w.left < r.left + 2 * cell || w.right > r.right - 2 * cell }).map((l) => l.textContent.trim()) : []
  // Controls inside the open deck: none overlapping, none outside horizontal bounds or reachable vertical scroll range.
  const meet = [], out = []
  if (vis(sky)) {
    const scrolls = ['auto', 'scroll'].includes(getComputedStyle(sky).overflowY)
    const top = scrolls ? s.top - sky.scrollTop : s.top
    const bottom = scrolls ? top + Math.max(sky.scrollHeight + sky.offsetHeight - sky.clientHeight, s.height) : s.bottom
    if (s.left < -0.5 || s.right > innerWidth + 0.5 || s.top < -0.5 || s.bottom > innerHeight + 0.5) out.push('Settings panel')
    const ctl = [...sky.querySelectorAll('.section-key, .section-back, .deck-done, header:not(.deck-heading), .vx-toggle-group > label, .vx-slider, .vx-toggle, .capture > .vx-button, .section-actions > .vx-button')].filter(vis)
    const labelOf = (el) => (el.textContent.trim() || el.className).slice(0, 24)
    for (let i = 0; i < ctl.length; i++) {
      const a = ctl[i].getBoundingClientRect()
      if (a.left < s.left - 0.5 || a.right > s.right + 0.5 || a.top < top - 0.5 || a.bottom > bottom + 0.5 || a.left < -0.5 || a.right > innerWidth + 0.5 || (!scrolls && a.bottom > innerHeight + 0.5)) out.push(labelOf(ctl[i]))
      for (let j = i + 1; j < ctl.length; j++) {
        if (ctl[i].contains(ctl[j]) || ctl[j].contains(ctl[i])) continue
        const b = ctl[j].getBoundingClientRect()
        if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) meet.push(`${labelOf(ctl[i])} on ${labelOf(ctl[j])}`)
      }
    }
  }
  const others = [...document.querySelectorAll('#realm > *:not(.fold, .sky), #hud, #aim, #where, #over')].filter(vis).map((el) => el.id ? `#${el.id}` : `.${[...el.classList].join('.')}`)
  return {
    key: vis(key), words: key.textContent.trim(), name: key.getAttribute('aria-label'), glyph: key.dataset.vxIcon, covers, cramped, meet, out, panelAt: [s.left, s.top, s.width, s.height].map(Math.round), keep: keep.map((b) => `${b.id} ${[b.x0, b.y0, b.x1, b.y1].map(Math.round).join(',')}`), at: [Math.round(k.x0), Math.round(k.y0), Math.round(k.x1 - k.x0), Math.round(k.y1 - k.y0)], vw: innerWidth, vh: innerHeight,
    over: boards.filter((b) => meets(grown, b)).map((b) => b.id), credits: !!document.querySelector('#first .credits') && meets(grown, box(document.querySelector('#first .credits'))),
    panel: vis(document.querySelector('#realm .sky')), others,
    layer: sky.dataset.section,
    parts: Object.fromEntries(Object.entries({ weather: '#realm .sky .weather', graphics: '#realm .sky .graphics', themes: '#realm .sky .themes', winFx: '#realm .sky .window-fx', time: '#realm .sky .vx-slider', credits: '#realm .sky .sky-credits-link', radio: '#realm .sky .radio', say: '#realm .sky .say', reset: '#realm .sky .reset', home: '#realm .sky .home' }).map(([n, s]) => [n, vis(document.querySelector(s))])),
    weather: e.realmControls.sky.weather, preset: e.graphics.preset, resolution: e.graphics.resolution, kept: (() => { try { return localStorage.getItem('village.graphics') } catch { return null } })(),
    checked: document.querySelector('#realm input[name=realm-graphics]:checked')?.value ?? null,
    resAutoShown: vis(document.querySelector('#realm .sky .res-auto')),
    resFpsShown: vis(document.querySelector('#realm .sky .res-fps')),
    resManualShown: vis(document.querySelector('#realm .sky .res-manual')),
    focus: !!document.activeElement && document.querySelector('#realm').contains(document.activeElement),
    engaged: e.first.engaged, first: document.documentElement.classList.contains('first'), state: e.explore.state,
  }
})
const middle = (page, sel) => page.evaluate((sel) => { const el = document.querySelector(sel); el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] }, sel)
const press = async (page, phone, x, y) => { if (phone) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y) }
const label = (name, value) => `input[name=${name}][value=${value}]`

try {
  for (const size of sizes) {
    console.log(`${size}:`)
    const phone = size !== 'desk', context = await browser.newContext(SIZES[size]), page = await context.newPage()
    page.on('pageerror', (e) => errors.push(`${size}: ${e.message}`))
    await page.goto(`${site.url}/sf/index.html`)
    await ready(page)
    await page.waitForTimeout(2000)
    const shut = await look(page)
    await page.screenshot({ path: join(shots, `${size}-closed.png`) })
    check(shut.first && !shut.engaged && shut.key && shut.glyph === 'gear' && !shut.words && shut.name === 'Weather, time of day and graphics' && !shut.panel && !shut.others.length, `the first view shows the settings key (a ${shut.glyph}, no words: "${shut.words}"; named "${shut.name}") and nothing else of the realm's${shut.others.length ? ` (but ${shut.others.join(', ')})` : ''}, its panel folded`)
    check(shut.at[0] > shut.vw / 2 && shut.at[1] < shut.vh / 4 && !shut.over.length && !shut.credits, `the key at ${shut.at.join(', ')} (x, y, w, h) is in the top right, clear of every board${shut.over.length ? ` (not ${shut.over.join(', ')})` : ''} and of the credits key`)
    if (phone) check(shut.at[3] >= 44, `by touch the key is ${shut.at[3]} px high (44 or more)`)
    // The banner its plane tows, kept in the first view's picture, at every 120th of its round: never under the key.
    const banner = await page.evaluate(async () => {
      const p = globalThis.engine.boards.plane, frame = () => new Promise((r) => requestAnimationFrame(() => r()))
      if (!p) return null
      const k = document.querySelector('#realm .fold').getBoundingClientRect(), under = []
      for (let i = 0; i < 120; i++) { p.hold = i / 120; await frame(); const c = p.box; if (c && c.x0 < k.right + 4 && c.x1 > k.left - 12 && c.y0 < k.bottom + 4 && c.y1 > k.top - 12) under.push(i) }
      p.hold = null
      return under
    })
    check(banner !== null && banner.length === 0, `the banner never passes under the key on its round${banner?.length ? ` (it does at ${banner.length} of 120 places)` : ''}`)

    await press(page, phone, ...(await middle(page, '#realm .fold')))
    await page.waitForTimeout(600)
    const menu = page.locator('#realm .sky')
    check(await menu.locator('.section-key:visible').count() === 4 && await menu.locator('.part:visible').count() === 0, 'the landing menu opens on four destinations without gameplay actions')
    const section = async (id) => {
      if (await menu.locator('.section-back').isVisible()) await press(page, phone, ...(await middle(page, '#realm .section-back')))
      await press(page, phone, ...(await middle(page, '#realm-tab-' + id)))
    }
    await section('world')
    const open = await look(page)
    await page.screenshot({ path: join(shots, `${size}-open.png`) })
    check(open.panel && !open.cramped.length && !open.meet.length && !open.out.length, `World layer seats and controls fit cleanly${open.cramped.length ? ` (cramped: ${open.cramped.join(', ')})` : ''}${open.meet.length ? ` (meet: ${open.meet.join('; ')})` : ''}${open.out.length ? ` (out: ${open.out.join(', ')})` : ''}`)
    check(open.panel && !open.covers.length, `the open World layer (${open.panelAt.join(', ')}) leaves clear ${open.keep.join('; ')}${open.covers.length ? ` (but covers ${open.covers.join(', ')})` : ''}`)
    check(open.panel && open.layer === 'world' && open.parts.weather && open.parts.time && !open.parts.graphics && !open.parts.themes && !open.parts.credits && !open.parts.radio && !open.parts.say && !open.parts.reset && !open.parts.home && !open.engaged && open.state === 'idle', `the key opens the World layer: ${Object.entries(open.parts).map(([n, v]) => `${n} ${v ? 'shown' : 'hidden'}`).join(', ')}; nobody in, the board ${open.state}`)

    await press(page, phone, ...(await middle(page, `#realm .weather label:has(${label('realm-weather', 'fog')})`)))
    await page.waitForTimeout(300)
    await section('picture')
    await page.waitForTimeout(350)
    const pic = await look(page)
    check(pic.panel && pic.layer === 'picture' && pic.parts.graphics && !pic.parts.weather && !pic.parts.themes && !pic.parts.credits && !pic.parts.radio && !pic.cramped.length && !pic.meet.length && !pic.out.length && !pic.covers.length, `Picture tab shows graphics cleanly and leaves boards clear (${JSON.stringify({ layer: pic.layer, cramped: pic.cramped, meet: pic.meet, out: pic.out, covers: pic.covers })})`)

    await press(page, phone, ...(await middle(page, `#realm .graphics label:has(${label('realm-graphics', 'low')})`)))
    await page.waitForTimeout(600)
    const used = await look(page)
    check(used.weather === 'fog', `a press on Fog brings fog (${used.weather})`)
    check(used.preset === 'low' && used.kept === 'low' && used.checked === 'low' && used.resolution.auto === false, 'Low keeps the manual resolution preset')
    check(!used.focus && !used.engaged && used.state === 'idle', 'graphics settings keep the landing view active')
    const selected = await page.evaluate(() => ({
      mode: document.querySelector('input[name=realm-upscale]:checked')?.value,
      preset: document.querySelector('input[name=realm-up-preset]:checked')?.value,
    }))
    check(selected.mode === 'tsr' && selected.preset === 'quality' && used.resolution.scale === 0.67, 'fresh landing uses TSR Quality')
    await press(page, phone, ...(await middle(page, '#realm .upscale-modes label:has(input[value=easu])')))
    await page.waitForTimeout(200)
    await press(page, phone, ...(await middle(page, '#realm .res-presets label:has(input[value=balanced])')))
    await page.waitForTimeout(200)
    check(await page.evaluate(() => engine.upscaler.mode === 'easu' && engine.upscaler.preset === 'balanced' && !engine.first.engaged), 'Spatial and Balanced apply before entering play')
    await press(page, phone, ...(await middle(page, '#realm label.res-auto')))
    await page.waitForTimeout(250)
    const dynamic = await look(page)
    check(dynamic.resolution.auto && dynamic.resFpsShown && !dynamic.resManualShown && !dynamic.meet.length && !dynamic.out.length, 'Dynamic resolution shows Target FPS cleanly')

    await section('look')
    await page.waitForTimeout(350)
    const lookLayer = await look(page)
    check(lookLayer.panel && lookLayer.layer === 'look' && lookLayer.parts.themes && !lookLayer.parts.weather && !lookLayer.parts.graphics && !lookLayer.parts.credits && !lookLayer.parts.radio && !lookLayer.cramped.length && !lookLayer.meet.length && !lookLayer.out.length && !lookLayer.covers.length, `Look tab shows themes cleanly and leaves boards clear (${JSON.stringify({ layer: lookLayer.layer, cramped: lookLayer.cramped, meet: lookLayer.meet, out: lookLayer.out, covers: lookLayer.covers })})`)
    await press(page, phone, ...(await middle(page, '#realm .themes > label:nth-of-type(2)')))
    await page.waitForTimeout(200)
    check(await page.evaluate(() => engine.march.lookTheme === document.querySelector('input[name=realm-look]:checked')?.value && engine.march.lookTheme !== 'natural' && !engine.first.engaged), 'look themes apply before entering play')

    await section('world')
    await page.waitForTimeout(300)
    check((await look(page)).layer === 'world', 'World tab returns to the World layer')
    if (!phone) {
      // The hour's fader dragged and let go over the picture gives the keys back too.
      const [fx, fy] = await middle(page, '#realm .sky .vx-slider')
      await page.mouse.move(fx, fy); await page.mouse.down(); await page.mouse.move(fx - 80, fy + 300, { steps: 8 }); await page.mouse.up()
      await page.waitForTimeout(300)
      check(!(await look(page)).focus && !(await look(page)).engaged, 'the hour\'s fader let go over the picture leaves the focus off the panel, and nobody in')
      await page.keyboard.press('Enter'); await page.waitForTimeout(300)
      const line = await page.evaluate(() => { const l = document.querySelector('.egg-line'); return !!l && !l.hidden && l.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && document.activeElement?.tagName === 'INPUT' })
      check(line && !(await look(page)).engaged, 'after them, Enter opens the eggs\' line as in the first view, and nothing else')
      await page.keyboard.press('Escape'); await page.waitForTimeout(300)
    }
    await press(page, phone, ...(await middle(page, '#realm .fold')))
    await page.waitForTimeout(400)
    check(!(await look(page)).panel, 'the key folds the panel again')
    await page.screenshot({ path: join(shots, `${size}-fog-low.png`) })

    // Radio is directly available on the main landing page (first view) without engaging into play.
    await press(page, phone, ...(await middle(page, '#first .corner .first-radio')))
    const pickerOpened = await until(page, () => document.querySelector('#radio-picker')?.open === true, 5000)
    check(pickerOpened && !(await look(page)).engaged, 'landing Radio button opens the radio picker on the main landing page without engaging')
    if (pickerOpened) {
      await press(page, phone, ...(await middle(page, '#radio-picker .rp-item[data-playlist-id="twinpeaks"]')))
      await page.waitForTimeout(250)
      const radioOn = await page.evaluate(() => ({
        id: globalThis.engine.ears?.radio?.state.station.id,
        playing: globalThis.engine.ears?.radio?.state.playing,
        dot: document.querySelector('#first .corner .first-radio')?.classList.contains('playing'),
        engaged: globalThis.engine.first.engaged,
      }))
      check(radioOn.id === 'twinpeaks' && radioOn.playing && radioOn.dot && !radioOn.engaged, `landing radio plays Twin Peaks Chill and lights the landing button (${JSON.stringify(radioOn)})`)
      await press(page, phone, ...(await middle(page, '#radio-picker .rp-close')))
      await page.waitForTimeout(200)
      await page.evaluate(() => globalThis.engine.ears?.radio?.tune('off', true))
      await page.waitForTimeout(150)
    }

    await page.reload()
    await ready(page)
    const kept = await look(page)
    check(await page.evaluate(() => engine.upscaler.mode === 'easu' && engine.upscaler.preset === 'auto'), 'saved landing settings survive reload')
    check(kept.preset === 'low' && kept.checked === 'low' && !kept.panel && kept.key, `after a reload Low is still chosen (${kept.preset}, checked ${kept.checked}), the key there and its panel folded`)
    await page.evaluate(() => { try { localStorage.removeItem('village.graphics'); localStorage.removeItem('village.resolution') } catch { /* nothing kept */ } })

    if (size !== 'side') {
      // Open the panel, then go in: the panel is folded once in play. On a desk by pressing EXPLORE (opening the 3D
      // map entry picker, #23/#99) and confirming Start; on an upright phone the open panel is over the board, so by the host's `explore`.
      await press(page, phone, ...(await middle(page, '#realm .fold')))
      await page.waitForTimeout(400)
      check((await look(page)).panel, 'the panel is open as the visitor goes in')
      const board = async () => { const w = await page.evaluate(() => globalThis.engine.boards.where('explore')); return [w.x, w.y] }
      if (phone) await page.evaluate(() => void globalThis.engine.explore.go())
      else {
        await press(page, phone, ...(await board()))
        const picked = await until(page, () => globalThis.engine.explore.state === 'picking' && !!document.querySelector('#world-map .wm-visit'), 15_000)
        if (picked) await page.locator('#world-map .wm-visit').click()
      }
      const went = await until(page, () => globalThis.engine.explore.state === 'in', 60_000)
      const inside = await look(page)
      check(went && inside.engaged && !inside.first && !inside.panel && inside.key, `${phone ? 'the host\'s explore' : 'EXPLORE -> Start'} still goes in (${inside.state}): the panel folded behind the key there`)
      if (size === 'desk' && went) {
        // A narrow desktop window still has a fine pointer. The former two-column
        // drawer stood 114 px beyond its left edge at this width.
        await page.setViewportSize({ width: 420, height: 640 })
        const gear = page.locator('#realm .fold'), panel = page.locator('#realm .sky')
        await gear.focus()
        await page.keyboard.press('Enter')
        await panel.waitFor({ state: 'visible' })
        const fits = await panel.evaluate(el => {
          const r = el.getBoundingClientRect()
          return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight
        })
        check(fits, 'the open settings menu fits a 420 px fine-pointer viewport')
        check(await panel.evaluate(el => el.contains(document.activeElement)), 'opening by keyboard moves focus inside Settings')
        const firstControl = await page.evaluateHandle(() => document.activeElement)
        await page.keyboard.press('Tab')
        check(await firstControl.evaluate(first => document.querySelector('#realm .sky').contains(document.activeElement) && first !== document.activeElement), 'Tab moves to the next menu control during play')
        await firstControl.dispose()
        await page.keyboard.press('Escape')
        check(await panel.isHidden() && await gear.evaluate(el => el === document.activeElement), 'Escape closes Settings and returns focus to its gear')
        await gear.press('Enter')
        check(await panel.locator('.section-key:visible').count() === 5 && await panel.getByRole('button', { name: 'More', exact: true }).count() === 0, 'the five named destinations replace the common action footer')
        await panel.locator('#realm-tab-help').click()
        check(await panel.locator('.report').isVisible() && await panel.locator('.reset').isHidden(), 'Help contains feedback and keeps world reset separate')
        await panel.locator('.section-back').focus()
        await page.keyboard.press('Escape')
        check(await panel.locator('#realm-tab-help').evaluate(el => el === document.activeElement), 'Escape from a section returns focus to its destination')
        await panel.locator('#realm-tab-world').click()
        await panel.locator('.reset').click()
        await page.locator('#choice button').filter({ hasText: 'Keep playing' }).click()
        check(await panel.isHidden() && await page.locator('#choice').isHidden(), 'Reset can be cancelled over the minimap in a narrow window')
        await gear.press('Enter')
        await panel.locator('.deck-done').click()
        check(await panel.isHidden() && await page.evaluate(() => engine.first.engaged), 'Done closes the menu and stays in play')
        await page.setViewportSize(SIZES.desk.viewport)
      }
      await page.evaluate(() => globalThis.engine.explore.back())
      const home = await until(page, () => globalThis.engine.explore.state === 'idle' && !globalThis.engine.first.engaged, 60_000)
      await page.waitForTimeout(800)
      const again = await look(page)
      check(home && again.first && again.key && !again.panel && !again.others.length, `the way back comes to the first view: the key shown, its panel folded, nothing else of the realm's${again.others.length ? ` (but ${again.others.join(', ')})` : ''}`)
    }
    if (size === 'desk') {
      // With no board that leads in, a key ends the first view: on a desk the panel is then open in its corner, as before #506.
      await page.evaluate(() => localStorage.setItem('village.upscaler', JSON.stringify({ mode: 'off' })))
      await page.goto(`${site.url}/sf/index.html?boards=0`)
      await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && globalThis.engine.first, null, { timeout: 300_000 })
      await page.waitForTimeout(1000)
      check(await page.evaluate(() => engine.upscaler.mode === 'off' && engine.upscaler.preset === 'auto'), 'an existing Off preference alone preserves dynamic resolution')
      await page.keyboard.press('KeyW')
      const opened = await until(page, () => globalThis.engine.first.engaged && !document.querySelector('#realm .sky').hidden, 10_000)
      check(opened, 'with ?boards=0, a key goes in and the desk\'s panel is open in its corner, as before')
    }
    await context.close()
  }
  check(errors.length === 0, `no errors on any page${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`)
} catch (e) { console.log(`  FAIL ${e.message.split('\n')[0]}`); failures.push(e.message.split('\n')[0]) } finally { await browser.close(); site.stop(); back() }
console.log(failures.length ? `\n${failures.length} failed` : '\nall passed')
process.exit(failures.length ? 1 : 0)
