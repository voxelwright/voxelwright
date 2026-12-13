// The controls in play kept off the body (#450, page/play-hud.ts): every way of having them (`?hud=`), at 1280 x 720,
// on an upright phone of 390 x 844 and on one on its side (844 x 390), each with an iPhone's safe area (59 px at the top
// and 34 at the bottom upright; 59 at each side and 21 at the bottom on its side), set through Chrome's own override so
// `env()` is what a phone has. Chrome with WebGPU; one GPU is shared, so it waits its turn.
//
//   node test/sf-hud.mjs [--no-build] [--dist dist-sf] [--modes default,context,quiet] [--sizes wide,phone,side]
//                        [--shots ~/.village/engine/sf/hud-default] [--reduced]
//
// `default` is the page with no switch, which has the wheel; `wheel` is the same asked for by name. The old `?hud=classic`
// is gone (#255: nobody kept it up, and its keys lay on one another): the page asked for it has the wheel, and that is checked.
//
// For each, it goes onto the roof (the host's `explore`) and takes a picture standing, choosing a tool, falling, under
// the canopy and, on a phone, with a thumb down on the body and in the corner. At each it measures:
//   - the body's box (`engine.playHud.body()`: a box round the figure's every corner, arms out in a fall, the canopy
//     over it), and every element of the page that is seen over the picture: the kit's own canvases too, which draw a
//     key's solid past its box. None may meet the body's box.
//   - on a phone, none may reach into the safe area.
// By touch it also fails where a thumb's key is larger than the touch guidance asks (game-hud rule 16), where the wheel's
// pie is not whole and in the middle of the safe area or shows the tool twice, and where the body is
// so placed that the stick has no room where the left thumb rests.
// With the wheel (#75) it also fails where the first view's keys are not slim voxel keys, where the Settings panel is not
// in its sections or any two of its controls meet (in the first view and in play), where the gameplay HUD has a Back key
// of its own or the driving keys a Seat key, and where the Make bar opened does not go away again (its × key, a press on
// the picture, Escape), the input given back to the world and the keys of play shown again.
// Street life is switched off for it (`engine.street.enabled`, kept off as the first view is left): a car that stops
// beside the body offers E to take it over the body, and took the E that opens the wheel.
// Pictures of every state and `boxes/` overlay copies (red the body, green what is over the picture) are saved when
// `--shots` is given (plus `stand` and any failing state in default runs).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { arg, CHROME, has, here, launchChrome, quiet, realmShot, shotBuffer } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { watch } from './gpu-watch.mjs'

const ALPHA_JS = readFileSync(join(here, '..', 'services', 'deploy', 'alpha.js'), 'utf8')
const ALPHA_SIGN = readFileSync(join(here, '..', 'services', 'deploy', 'alpha-sign.webp'))

const dist = resolve(here, arg('dist', 'dist-sf')), shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'hud-default'))
const modes = arg('modes', 'default,context,quiet').split(','), sizes = arg('sizes', 'wide,phone,side').split(',')
// (`--ride-only`: only standing and riding, for a quick look at the keys of a thing ridden.)
const rideOnly = has('ride-only')
const SAFES = { wide: { top: 0, bottom: 0, left: 0, right: 0 }, phone: { top: 59, bottom: 34, left: 0, right: 0 }, side: { top: 0, bottom: 21, left: 59, right: 59 } }
const NAMED = { wide: '1280x720', phone: '390x844', side: '844x390' }
const failures = [], said = []
const check = (ok, what, gate = true) => { console.log(`  ${ok ? 'ok  ' : gate ? 'FAIL' : 'was '} ${what}`); if (!ok && gate) failures.push(what); if (!ok && !gate) said.push(what) }
if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
mkdirSync(join(shots, 'boxes'), { recursive: true })
const site = await plain(dist, '127.0.0.1', 0)
const back = await quiet()
let browser = null, released = false
const release = () => { if (!released) { released = true; back() } }
const saveShots = has('shots')
const closeBrowser = async (cooldown = true) => {
  const b = browser
  browser = null
  if (!b) return
  let closed = false
  await Promise.race([
    b.close().then(() => { closed = true }).catch(() => { closed = true }),
    new Promise((r) => setTimeout(r, 5000)),
  ])
  if (!closed) { try { b.process()?.kill('SIGKILL') } catch {} }
  if (cooldown) await new Promise((r) => setTimeout(r, 3000))
}
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { release(); site.stop(); try { browser?.process()?.kill('SIGKILL') } catch {}; process.exit(1) })
// (`--reduced`: the same where less motion is wanted, and the pictures named so.)
const reduced = has('reduced'), less = reduced ? { reducedMotion: 'reduce' } : {}
const SIZES = { wide: { viewport: { width: 1280, height: 720 }, ...less }, phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, ...less }, side: { viewport: { width: 844, height: 390 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, ...less } }
const until = (page, what, ms = 60_000) => page.waitForFunction(what, null, { timeout: ms }).then(() => true, () => false)

/** The Settings panel (#75): its sections there, in order, and no two of its controls meeting, nor any outside the panel or the screen. */
const panelLaid = (page) => page.evaluate(() => {
  const sky = document.querySelector('#realm .sky'), seen = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getBoundingClientRect().width > 2
  const parts = [...sky.querySelectorAll(':scope > .part, .esc-panes > .esc-pane:not([hidden]), .esc-foot > .part')].filter((p) => getComputedStyle(p).display !== 'none' && [...p.children].some(seen)).map((p) => [...p.classList].find((c) => c !== 'part' && c !== 'esc-pane'))
  const scrollEl = sky.querySelector('.esc-panes') ?? sky
  const scrolls = getComputedStyle(scrollEl).overflowY === 'auto'
  const sr = scrollEl.getBoundingClientRect()
  const inPaneClip = (el) => {
    if (scrollEl === sky || !scrollEl.contains(el)) return true
    const r = el.getBoundingClientRect()
    return r.bottom > sr.top + 0.5 && r.top < sr.bottom - 0.5
  }
  const ctl = [...sky.querySelectorAll('header, .vx-toggle-group > label, .esc-slider, .res-auto, .foot > :is(.vx-button, .vx-hw-key)')].filter((el) => seen(el) && inPaneClip(el))
  const box = (el) => el.getBoundingClientRect(), p = box(sky), name = (el) => (el.textContent.trim() || el.className).slice(0, 24)
  // The console panes scroll vertically inside .esc-panes. Check scrollable range inside .esc-panes and frame bounds for header/footer.
  const top = scrolls ? sr.top - scrollEl.scrollTop : p.top
  const bottom = scrolls ? top + Math.max(scrollEl.scrollHeight + scrollEl.offsetHeight - scrollEl.clientHeight, sr.height) : p.bottom
  const meet = [], out = []
  if (p.top < -0.5 || p.bottom > innerHeight + 0.5) out.push('Settings panel')
  const paneBox = (el) => {
    const a = box(el)
    if (!scrolls || scrollEl === sky || !scrollEl.contains(el)) return a
    return { left: Math.max(a.left, sr.left), right: Math.min(a.right, sr.right), top: Math.max(a.top, sr.top), bottom: Math.min(a.bottom, sr.bottom) }
  }
  for (let i = 0; i < ctl.length; i++) {
    const a = box(ctl[i]), inPanes = scrollEl !== sky && scrollEl.contains(ctl[i])
    const limTop = inPanes ? top : p.top, limBottom = inPanes ? bottom : p.bottom
    if (a.left < p.left - 0.5 || a.right > p.right + 0.5 || a.top < limTop - 0.5 || a.bottom > limBottom + 0.5 || a.right > innerWidth || (!(scrolls && inPanes) && a.bottom > innerHeight)) out.push(name(ctl[i]))
    for (let j = i + 1; j < ctl.length; j++) {
      if (ctl[i].contains(ctl[j]) || ctl[j].contains(ctl[i])) continue
      const jInPanes = scrollEl !== sky && scrollEl.contains(ctl[j])
      const ca = inPanes === jInPanes ? a : paneBox(ctl[i]), cb = inPanes === jInPanes ? box(ctl[j]) : paneBox(ctl[j])
      if (ca.left < cb.right - 0.5 && ca.right > cb.left + 0.5 && ca.top < cb.bottom - 0.5 && ca.bottom > cb.top + 0.5) meet.push(`${name(ctl[i])} on ${name(ctl[j])}`)
    }
  }
  return { parts, controls: ctl.length, meet, out, bottom: Math.round(p.bottom), height: innerHeight }
})
/** Whether a kit control is built in the slim look: its look, its voxels drawn, and its low cap (3 courses, SPEC). */
const slimKey = (page, sel) => page.evaluate((sel) => { const el = document.querySelector(sel); if (!el) return null; const cs = getComputedStyle(el), cv = el.querySelector(':scope > .vx-canvas'); return { lens: !!el.querySelector('.hud-lens[data-vx-hw="touch-glass"]')?.checkVisibility({ visibilityProperty: true }), look: cs.getPropertyValue('--vx-look').trim(), live: el.hasAttribute('data-vx-live') && !!cv?.checkVisibility(), faceZ: Number(el.style.getPropertyValue('--vx-face-z')) } }, sel)
/** The Settings panel's banks of keys (toggle groups): which caps have voxels standing above their face (raised ends),
 *  which banks' words are out of line (each legend's offset from its own seat, the chosen against the rest, > 1 px),
 *  how many rows the graphics take, and which words spill out of their seat. */
const panelBanks = (page) => page.evaluate(async () => {
  const sheet = document.querySelector('link[href*="kit/voxelmorphism.css"]')?.href
  const kit = sheet ? await import(sheet.replace('voxelmorphism.css', 'src/index.js')).catch(() => null) : null
  const groups = [...document.querySelectorAll('#realm .sky .vx-toggle-group[role="radiogroup"]')].filter((g) => g.checkVisibility())
  if (!groups.length) return null
  const ears = [], offLine = [], spill = []
  for (const g of groups) {
    const name = g.getAttribute('aria-label'), seats = [...g.querySelectorAll(':scope > label')]
    const l = kit?.live(g)
    if (l?.model) seats.forEach((_, i) => {
      const cap = l.model.byName['cap' + i]
      if (!cap?.count) return
      let lo = Infinity, hi = -Infinity
      for (let j = 0; j < cap.count; j++) { const z = cap.rest[j * 3 + 2]; lo = Math.min(lo, z); hi = Math.max(hi, z) }
      // (A cap is the look's well deep and its travel high: anything above that stands up out of its face.)
      if (hi - lo > l.look.well + l.look.travel - 1 + 0.25) ears.push(`${name}/${seats[i].textContent.trim()}`)
    })
    const at = seats.map((seat) => { const w = seat.querySelector('.vx-label') ?? seat, r = w.getBoundingClientRect(), sr = seat.getBoundingClientRect(); return { y: r.top - sr.top, x: r.left - sr.left - (sr.width - r.width) / 2, inside: r.left >= sr.left - 0.5 && r.right <= sr.right + 0.5, on: !!seat.querySelector('input:checked') } })
    const ys = at.map((a) => a.y)
    if (Math.max(...ys) - Math.min(...ys) > 1) offLine.push(`${name}: ${ys.map((y) => y.toFixed(1)).join('/')}`)
    seats.forEach((seat, i) => { if (!at[i].inside) spill.push(`${name}/${seat.textContent.trim()}`) })
  }
  const gfx = document.querySelector('#realm .sky .setups')
  const gfxRows = gfx ? new Set([...gfx.querySelectorAll(':scope > label')].map((s) => Math.round(s.getBoundingClientRect().top))).size : 0
  return { banks: groups.length, kit: !!kit, ears, offLine, gfxRows, spill }
})
/** The first view, before going in (default only): its keys in the slim look, and its Settings panel in sections with no control on another. */
const firstView = async (page, phone, safe) => {
  await page.waitForFunction(() => document.querySelector('#realm .fold:is([data-vx-live], :has(.hud-lens))'), null, { timeout: 30_000 }).catch(() => {})
  await page.waitForTimeout(800)
  // Early-alpha notice (#16): inject deploy/alpha.js on mobile and verify it shows cleanly on the first view,
  // stays within safe-area insets, clears the Settings gear and mobile thumb-key zones, and hides in active play.
  if (phone) {
    await page.evaluate(() => { try { localStorage.removeItem('zahynailo-alpha-notice') } catch {} })
    // The notice's sign is placed by assembly, so the engine's own server has none: serve it, to measure the whole card.
    await page.route('**/alpha-sign.webp', (route) => route.fulfill({ contentType: 'image/webp', body: ALPHA_SIGN }))
    await page.addScriptTag({ content: ALPHA_JS })
    await page.waitForSelector('#alpha-notice', { timeout: 5000 }).catch(() => {})
    await page.waitForFunction(() => document.querySelector('#alpha-notice img')?.complete, null, { timeout: 5000 }).catch(() => {})
    await page.waitForTimeout(250)
    const notice = await page.evaluate((safe) => {
      const el = document.querySelector('#alpha-notice'), fold = document.querySelector('#realm .fold')
      if (!el) return null
      const r = el.getBoundingClientRect(), fr = fold?.getBoundingClientRect()
      const vw = innerWidth, vh = innerHeight
      const shown = !el.hidden && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      const inSafe = r.left >= safe.left - 0.5 && r.right <= vw - safe.right + 0.5 && r.top >= safe.top - 0.5 && r.bottom <= vh - safe.bottom + 0.5
      const hitsFold = !!fr && r.left < fr.right - 0.5 && r.right > fr.left + 0.5 && r.top < fr.bottom - 0.5 && r.bottom > fr.top + 0.5
      // Bottom mobile thumb-key zones: portrait right column reaches ~260 px above safe bottom; landscape 2x2 reaches ~140 px.
      const thumbTop = vh - safe.bottom - (vh > vw ? 260 : 140)
      const clearOfThumbZone = r.bottom <= thumbTop + 0.5
      const sign = el.querySelector('img')?.naturalWidth > 0
      return { sign, shown, inSafe, hitsFold, clearOfThumbZone, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)], thumbTop: Math.round(thumbTop) }
    }, safe)
    check(!!notice && notice.sign && notice.shown && notice.inSafe && !notice.hitsFold && notice.clearOfThumbZone, `first view (#16): #alpha-notice is visible with its sign, within safe-area insets, and clear of Settings and mobile thumb-key zones (${JSON.stringify(notice)})`)
  }
  const hudNoise = await page.evaluate(() => ({ credits: !!document.querySelector('#first .credits'), mlyCorner: !!document.querySelector('#first .corner a[href*="mapillary"]'), mlyMap: !!document.querySelector('#minimap .mm-mly') }))
  check(!hudNoise.credits && !hudNoise.mlyCorner && !hudNoise.mlyMap, `first view: no Credits button or Mapillary icon in HUD (${JSON.stringify(hudNoise)})`)
  for (const [what, sel] of [['the settings key', '#realm .fold']]) {
    const k = await slimKey(page, sel)
    check(!!k && (phone ? k.lens : k.look === 'slim' && k.live && k.faceZ > 0 && k.faceZ <= 3), `first view: ${what} has its ${phone ? 'glass lens' : 'slim voxel cap'} (${JSON.stringify(k)})`)
  }
  const fold = page.locator('#realm .fold')
  if (phone) await fold.tap(); else await fold.click()
  await page.locator('#realm.open > #realm-sky').waitFor({ state: 'visible' })
  await page.waitForTimeout(700)
  const backed = await page.evaluate(() => {
    const sky = document.getElementById('realm-sky')
    const layer = document.querySelector('#realm [data-hw-overlay]')
    return sky.hasAttribute('data-vx-gpu') ? !!layer?.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      : getComputedStyle(sky.querySelector('.esc-plate')).backgroundImage !== 'none'
  })
  check(backed, 'Settings has visible backing behind its legends')
  if (!phone && await page.locator('#realm-sky[data-vx-gpu]').count()) {
    const aligned = await page.evaluate(() => {
      const layer = document.querySelector('#realm [data-hw-overlay]')
      if (!layer) return false
      const hud = layer.closest('#realm')
      const before = hud.style.zoom
      try {
        return [1, 1.5].every(zoom => {
          hud.style.zoom = String(zoom)
          const r = layer.getBoundingClientRect()
          return Math.abs(r.x) < 1 && Math.abs(r.y) < 1 && Math.abs(r.width - innerWidth) < 1 && Math.abs(r.height - innerHeight) < 1
        })
      } finally { hud.style.zoom = before }
    })
    check(aligned, 'modal texture stays registered with the scene at native and 150% HUD scale')
  }
  const laid = await panelLaid(page)
  check(laid.parts.includes('world') && laid.parts.includes('acts') && laid.meet.length === 0 && laid.out.length === 0, `first view: the Settings panel is in its sections (${laid.parts.join(', ')}), ${laid.controls} controls, none on another${laid.meet.length ? `: ${laid.meet.join('; ')}` : ''}${laid.out.length ? `, outside: ${laid.out.join(', ')}` : ''}`)
  const panel = await page.evaluate(() => { const el = document.querySelector('#realm .sky'); if (!el) return null; const cs = getComputedStyle(el), cv = el.querySelector(':scope > .vx-canvas'); return { look: cs.getPropertyValue('--vx-look').trim(), deck: el.classList.contains('vx-deck') && !el.hidden, live: el.hasAttribute('data-vx-live') && !!cv?.checkVisibility(), faceZ: Number(el.style.getPropertyValue('--vx-face-z')) } })
  check(!!panel && panel.look === 'slim' && (panel.deck || (panel.live && panel.faceZ > 0 && panel.faceZ <= 4)), `first view: the Settings panel uses the slim look or hardware deck enclosure (${JSON.stringify(panel)})`)
  if (phone) {
    const noticeBehindSky = await page.evaluate(() => !document.querySelector('#alpha-notice')?.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
    check(noticeBehindSky, 'first view (#16): #alpha-notice steps aside while the Settings panel is open')
  }
  if (saveShots) await realmShot(page, join(shots, `default-first-sky-${NAMED[phone ? (page.viewportSize().width > page.viewportSize().height ? 'side' : 'phone') : 'wide']}.png`))
  // The panel's banks of keys (#255): no raised ends on the slim caps, words in one line; switch to Graphics tab to inspect Graphics banks.
  const worldBanks = await panelBanks(page)
  check(!!worldBanks && worldBanks.kit && worldBanks.ears.length === 0 && worldBanks.offLine.length === 0 && worldBanks.spill.length === 0, `first view: World & Sky keys have no raised ends, words aligned (${JSON.stringify(worldBanks)})`)
  const gfxTab = await page.evaluate(() => { const b = document.querySelector('#esc-tab-graphics')?.getBoundingClientRect(); return b && b.width ? [b.left + b.width / 2, b.top + b.height / 2] : null })
  if (gfxTab) { if (phone) await page.touchscreen.tap(gfxTab[0], gfxTab[1]); else await page.mouse.click(gfxTab[0], gfxTab[1]); await page.waitForTimeout(300) }
  const laidGfx = await panelLaid(page)
  const banks = await panelBanks(page)
  check(laidGfx.parts.includes('gfx') && laidGfx.meet.length === 0 && laidGfx.out.length === 0 && !!banks && banks.kit && banks.ears.length === 0 && banks.offLine.length === 0 && banks.gfxRows === (phone ? 3 : 2) && banks.spill.length === 0, `first view: Graphics tab keys have no raised ends, words in one line, Graphics in ${phone ? '2+2+1' : '4+1'} rows (${JSON.stringify(banks)})`)
  const scrTab = await page.evaluate(() => { const b = document.querySelector('#esc-tab-screen')?.getBoundingClientRect(); return b && b.width ? [b.left + b.width / 2, b.top + b.height / 2] : null })
  if (scrTab) { if (phone) await page.touchscreen.tap(scrTab[0], scrTab[1]); else await page.mouse.click(scrTab[0], scrTab[1]); await page.waitForTimeout(300) }
  const laidScr = await panelLaid(page)
  const scrBanks = await panelBanks(page)
  check(laidScr.parts.includes('screen') && laidScr.meet.length === 0 && laidScr.out.length === 0 && !!scrBanks && scrBanks.kit && scrBanks.ears.length === 0 && scrBanks.offLine.length === 0 && scrBanks.spill.length === 0, `first view: Screen tab keys have no raised ends, words aligned (${JSON.stringify(scrBanks)})`)
  const worldTab = await page.evaluate(() => { const b = document.querySelector('#esc-tab-world')?.getBoundingClientRect(); return b && b.width ? [b.left + b.width / 2, b.top + b.height / 2] : null })
  if (worldTab) { if (phone) await page.touchscreen.tap(worldTab[0], worldTab[1]); else await page.mouse.click(worldTab[0], worldTab[1]); await page.waitForTimeout(200) }
  // Open Credits from Settings: Mapillary lives inside Credits and nothing overflows the card box.
  await page.locator('#realm .sky .sky-credits-link').scrollIntoViewIfNeeded()
  const cr = await page.evaluate(() => { const b = document.querySelector('#realm .sky .sky-credits-link')?.getBoundingClientRect(); return b && b.width ? [b.left + b.width / 2, b.top + b.height / 2] : null })
  check(!!cr, 'first view: Credits button is inside Settings')
  if (cr) {
    if (phone) await page.touchscreen.tap(cr[0], cr[1]); else await page.mouse.click(cr[0], cr[1])
    await page.waitForTimeout(400)
    const card = await page.evaluate((safe) => {
      const pop = document.querySelector('#first-credits')
      if (!pop || !pop.matches(':popover-open')) return null
      const scroll = pop.querySelector('.credits-scroll')
      const pr = pop.getBoundingClientRect()
      // (#255: the whole list in sight with nothing scrolled, inside the safe area, and the Settings panel not behind it.)
      const whole = !!scroll && scroll.scrollHeight <= scroll.clientHeight + 1 && scroll.scrollTop === 0
      const inSafe = pr.left >= safe.left - 0.5 && pr.right <= innerWidth - safe.right + 0.5 && pr.top >= safe.top - 0.5 && pr.bottom <= innerHeight - safe.bottom + 0.5
      const panelBehind = !!document.querySelector('#realm .sky')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      const lines = [...pop.querySelectorAll('.credits-scroll li')].map((li) => ({ text: li.textContent.trim(), link: li.querySelector('a[href^="https://"]')?.href ?? null }))
      const overflow = [...pop.querySelectorAll(':scope > :not(.vx-canvas)')].filter((el) => {
        const er = el.getBoundingClientRect()
        return er.width > 0 && (er.left < pr.left - 1 || er.right > pr.right + 1 || er.top < pr.top - 1 || er.bottom > pr.bottom + 1)
      }).map((el) => el.className || el.tagName)
      const mly = pop.querySelector('a[href*="mapillary.com"]')
      return { overflow, popoverOverflow: getComputedStyle(pop).overflow, inView: pr.top >= 0 && pr.bottom <= innerHeight + 1, hasMapillaryLink: !!mly && !mly.hidden, whole, inSafe, panelBehind, lines }
    }, safe)
    if (saveShots) await realmShot(page, join(shots, `default-first-credits-${NAMED[phone ? (page.viewportSize().width > page.viewportSize().height ? 'side' : 'phone') : 'wide']}.png`))
    check(!!card && card.overflow.length === 0 && card.popoverOverflow === 'visible' && card.inView && card.hasMapillaryLink, `first view: Credits card stays inside its box with Mapillary inside (${JSON.stringify(card && { overflow: card.overflow, popoverOverflow: card.popoverOverflow, inView: card.inView, hasMapillaryLink: card.hasMapillaryLink })})`)
    // The credits (#255): one source to a line, each with its licence and a link, every source the build uses, none cut
    // in two (a line that starts with "(" or a bare address), none said twice; whole on the screen with the panel away.
    if (card) {
      const lines = card.lines, says = (who, licence) => lines.some((l) => l.text.includes(who) && l.text.includes(licence) && l.link)
      const want = [['OpenStreetMap', 'ODbL'], ['Overture Maps', 'ODbL'], ['DataSF', 'PDDL'], ['Mapterhorn', ''], ['3DEP', 'public domain'], ['Mapillary', 'CC BY-SA 4.0'], ['Frank Schulenburg', 'CC BY-SA 4.0']]
      const missing = want.filter(([who, licence]) => !says(who, licence)).map(([who]) => who)
      const cut = lines.filter((l) => /^(\(|https?:)/i.test(l.text)).map((l) => l.text)
      const twice = lines.filter((l, i) => lines.findIndex((m) => m.text.toLowerCase() === l.text.toLowerCase()) !== i).map((l) => l.text)
      check(!missing.length && !cut.length && !twice.length, `first view: the credits name every source once, a line each with its licence and link (${lines.length} lines${missing.length ? `, missing: ${missing.join(', ')}` : ''}${cut.length ? `, cut: ${cut.join(' | ')}` : ''}${twice.length ? `, twice: ${twice.join(' | ')}` : ''})`)
      check(card.whole && card.inSafe && !card.panelBehind, `first view: the credits are whole on the screen, nothing scrolled off, with the Settings panel away (${JSON.stringify({ whole: card.whole, inSafe: card.inSafe, panelBehind: card.panelBehind })})`)
    }
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
  }
  if (await page.locator('#realm.open > #realm-sky').isVisible()) {
    await page.locator('#realm-sky .esc-close').click()
  }
  await page.waitForTimeout(400)
}
/** The body's box and every box over the picture that meets it or the safe area (CSS px). */
const measure = (page, safe) => page.evaluate((safe) => {
  const e = globalThis.engine, body = e.playHud.body(), parts = e.playHud.parts(), vw = innerWidth, vh = innerHeight
  const canvas = document.querySelector('body > canvas, canvas#view') ?? [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0]
  const seen = [], sky = document.querySelector('#realm .sky'), panesEl = sky?.querySelector('.esc-panes') ?? sky, skyClip = panesEl && getComputedStyle(panesEl).overflowY === 'auto' ? panesEl.getBoundingClientRect() : null
  for (const el of document.body.querySelectorAll('*')) {
    // (A kit part's own canvas is its box and a pad of 6 voxels all round, mostly empty: the part is measured by its solid below.)
    if (el === canvas || el.classList.contains('vx-canvas') || el.closest('[hidden]') || ['STYLE', 'SCRIPT', 'LINK', 'TEMPLATE'].includes(el.tagName)) continue
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue
    // Measure the needle by its painted path. Its rotating square SVG
    // contains transparent corners outside the dial. Inert phone pages are clipped.
    if (el.closest('.ph-app-stage[inert]')) continue
    const b = (el.matches('svg.dh-needle') ? el.querySelector('path') ?? el : el).getBoundingClientRect()
    // A kit part drawn in voxels stands up and to the left of its face by half its height (SPEC: --vx-face-z, SHEAR 0.5), and a voxel past it all round — only when its voxel canvas is actually visible.
    const cv = el.hasAttribute('data-vx-live') ? el.querySelector(':scope > .vx-canvas') : null
    const liveKit = !!cv && cv.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    const cs0 = getComputedStyle(el), lift = liveKit ? (parseFloat(cs0.getPropertyValue('--vx-face-z')) || 0) * 0.5 * (parseFloat(cs0.getPropertyValue('--vx')) || 4) : 0
    const v1 = liveKit ? parseFloat(cs0.getPropertyValue('--vx')) || 4 : 0
    const r = { left: b.left - lift - v1, top: b.top - lift - v1, right: b.right + v1, bottom: b.bottom + v1, width: b.width, height: b.height }
    if (skyClip && el !== panesEl && panesEl.contains(el)) {
      r.left = Math.max(r.left, skyClip.left); r.right = Math.min(r.right, skyClip.right)
      r.top = Math.max(r.top, skyClip.top); r.bottom = Math.min(r.bottom, skyClip.bottom)
      r.width = Math.max(0, r.right - r.left); r.height = Math.max(0, r.bottom - r.top)
    }
    if (r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue
    // A layer over the whole page (the realm's root, the thumbs' box) is not itself seen: what is in it is.
    if (r.width * r.height > vw * vh * 0.4) continue
    const cs = getComputedStyle(el)
    // A box with nothing of its own to show (no fill, no border, no text of its own, not a canvas or a picture) is only where its children are.
    const own = el.hasAttribute('data-vx-live') || el.tagName === 'CANVAS' || el.tagName === 'IMG' || el.tagName === 'svg' || [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) || cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || cs.backgroundImage !== 'none' || parseFloat(cs.borderTopWidth) > 0 || cs.boxShadow !== 'none'
    if (!own) continue
    const id = el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}${el.classList.length ? `.${[...el.classList].join('.')}` : ''}`
    const path = [el.parentElement?.closest('[id]')?.id, el.closest('[class]:not(canvas)')?.className?.toString().split(' ')[0]].filter(Boolean).join(' ')
    seen.push({ id, path, left: r.left, top: r.top, right: r.right, bottom: r.bottom })
  }
  const meets = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5
  const over = seen.filter((s) => parts.some((p) => meets(s, p)))
  const unsafe = seen.filter((s) => s.top < safe.top - 0.5 || s.bottom > vh - safe.bottom + 0.5 || s.left < safe.left - 0.5 || s.right > vw - safe.right + 0.5)
  // Controls against each other, by their visible bounds (including voxel overhang only where a voxel canvas is drawn, and #minimap's .mm-ov compass pip overlay).
  const solid = (el) => {
    const b = el.getBoundingClientRect(), cs = getComputedStyle(el), vx = parseFloat(cs.getPropertyValue('--vx')) || 4, cv = el.hasAttribute('data-vx-live') ? el.querySelector(':scope > .vx-canvas') : null, live = !!cv && cv.checkVisibility({ visibilityProperty: true, opacityProperty: true }), lift = live ? (parseFloat(cs.getPropertyValue('--vx-face-z')) || 0) * 0.5 * vx : 0
    let box = { left: b.left - lift, top: b.top - lift, right: b.right, bottom: b.bottom }
    if (el.id === 'minimap') {
      const ov = el.querySelector('.mm-ov')
      if (ov && ov.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
        const o = ov.getBoundingClientRect()
        box = { left: Math.min(box.left, o.left), top: Math.min(box.top, o.top), right: Math.max(box.right, o.right), bottom: Math.max(box.bottom, o.bottom) }
      }
    }
    return box
  }
  const controls = [...document.querySelectorAll('#realm .cue.on, #realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey), #realm .held, #realm .tools, #realm .fold, #realm .sky, #realm .egg-line, #realm .lobbies, #first .credits, #first .corner a, #first .corner .first-radio, #realm .wheel.had .slot, [data-panel="wand-take"] button, [data-panel="living"] button, [data-panel="living"] .vx-recess, [data-panel="drive-hud"], [data-panel="radio-yt"], [data-panel="phone"].open .ph-chassis, [data-panel="phone-trigger"] .ph-trig, [data-panel="radio-trigger"] .rt-trig, .police-hud .ph-wanted, .police-hud .ph-health, #card, #where, #minimap, #ask-row')].filter((el) => !el.closest('[hidden]') && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getBoundingClientRect().width > 2)
  const name = (el) => el.id ? `#${el.id}` : el.closest('[data-panel]') ? `[data-panel=${el.closest('[data-panel]').dataset.panel}]` : `.${[...el.classList].filter((c) => !c.startsWith('vx-')).join('.')}`
  const clash = []
  for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) { const a = controls[i], b = controls[j]; if (a.contains(b) || b.contains(a)) continue; if (meets(solid(a), solid(b))) clash.push(`${name(a)} on ${name(b)}`) }
  return { body, parts, seen: seen.length, over, unsafe, clash, boxes: seen, state: { on: e.me.on, aloft: e.me.aloft, canopy: e.me.canopy, view: e.me.view } }
}, safe)
/** A picture with the boxes drawn on, for a person to see that the boxes are where the body and the controls are. */
const drawn = async (page, m, file) => {
  await page.evaluate((m) => {
    const layer = document.createElement('div'); layer.id = 'hud-boxes'; layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:99'
    const box = (b, colour) => { const d = document.createElement('div'); d.style.cssText = `position:absolute;left:${b.left}px;top:${b.top}px;width:${b.right - b.left}px;height:${b.bottom - b.top}px;outline:2px solid ${colour}`; layer.append(d) }
    for (const s of m.boxes) box(s, 'rgba(40,220,90,.8)')
    for (const s of m.over) box(s, 'rgba(255,200,0,1)')
    for (const p of m.parts) box(p, 'rgba(255,40,40,1)')
    document.body.append(layer)
  }, m)
  writeFileSync(file, await shotBuffer(page))
  await page.evaluate(() => document.getElementById('hud-boxes')?.remove())
}
const results = {}
try {
  for (let si = 0; si < sizes.length; si++) {
    const size = sizes[si]
    // (`phone`: by touch, upright or on its side.)
    const phone = size !== 'wide', upright = size === 'phone', safe = SAFES[size], { width: vw, height: vh } = SIZES[size].viewport
    browser = await launchChrome({ ...CHROME, headless: !has('headed') })
    try {
      const context = await browser.newContext(SIZES[size])
      // (What the device says if it is lost, #255: the card on the page says only that it was.)
      await context.addInitScript(watch, true)
      const openModePage = async (ctx, mode) => {
        const page = await ctx.newPage(), errors = [], cErrors = []
        page.on('pageerror', (e) => errors.push(e.message))
        page.on('console', (m) => { if (m.type() === 'error') cErrors.push(m.text().slice(0, 240)) })
        // (One session: the override is the session's, and a second one opened after it was found to leave env() at 0.)
        const cdp = await ctx.newCDPSession(page)
        if (phone) await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: safe })
        const qs = ['arrival=0']
        if (mode !== 'default') qs.push(`hud=${mode}`)
        if (!saveShots && mode !== 'default') qs.push(`scale=${phone ? '0.35' : '0.5'}`)
        await page.goto(`${site.url}/sf/index.html${qs.length ? `?${qs.join('&')}` : ''}`)
        await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore && globalThis.engine.playHud), null, { timeout: 300_000 })
        const surfaceFailed = await page.evaluate(() => document.documentElement?.dataset?.failed === '1').catch(() => false)
        const failText = surfaceFailed ? await page.evaluate(() => { const lost = globalThis.__gpuWatch?.lost; return lost ? `device lost at ${lost.at} ms, ${lost.reason}: ${lost.message.split('\n')[0]}` : document.body?.innerText?.trim().replace(/\s+/g, ' ').slice(0, 240) ?? '' }).catch(() => '') : ''
        return { page, cdp, errors, cErrors, surfaceFailed, failText }
      }
      for (const mode of modes) {
        console.log(`\n${mode} at ${size}`)
        // (Not tried again, #255: a device lost as the page opens is the fault a player sees, "San Francisco stopped drawing".)
        const { page, cdp, errors, cErrors, surfaceFailed, failText } = await openModePage(context, mode)
        // (The page with no switch has the wheel.)
        const wheel = mode === 'default' || mode === 'wheel'
        check(!surfaceFailed, `WebGPU renderer opened without device loss${failText || cErrors.length ? ` (${failText || cErrors.join(' | ')})` : ''}`)
        if (surfaceFailed) { await page.close(); continue }
      if (mode === 'default') await firstView(page, phone, safe)
      // (Off, and kept off: leaving the first view wakes street life, main.ts `leaveLanding`.)
      await page.evaluate((s) => { const st = globalThis.engine.street; if (st) { globalThis.__stEnabledDesc = Object.getOwnPropertyDescriptor(st, 'enabled'); st.enabled = false; Object.defineProperty(st, 'enabled', { get: () => false, set() {}, configurable: true }) } globalThis.engine.scale = s; void globalThis.engine.explore.go() }, saveShots ? 0.75 : (phone ? 0.35 : 0.5))
      const inside = await until(page, () => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 90_000)
      check(inside, 'on the roof, the eye behind the body')
      if (mode === 'default' && phone) {
        const noticeInPlay = await page.evaluate(() => {
          const el = document.querySelector('#alpha-notice')
          return { present: !!el, hidden: !!el?.hidden, visible: !!el?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) }
        })
        check(noticeInPlay.present && noticeInPlay.hidden && !noticeInPlay.visible, `in play (#16): #alpha-notice automatically hides once active gameplay starts (${JSON.stringify(noticeInPlay)})`)
      }
      const at = {}
      // (`menu`: the Sky panel open is a menu, which the game-hud rules leave out: what is under it is said, not failed.)
      const look = async (name, what, menu = false) => {
        const file = join(shots, `${mode}${reduced ? '-less' : ''}-${name}-${NAMED[size]}.png`)
        const m = await measure(page, safe)
        at[name] = { body: m.body && Object.fromEntries(Object.entries(m.body).map(([k, v]) => [k, Math.round(v)])), over: m.over.map((s) => s.id), unsafe: m.unsafe.map((s) => s.id), state: m.state }
        const standOk = name !== 'stand' || (!!m.body && m.body.top >= safe.top && m.body.bottom <= vh - safe.bottom - vh * 0.05)
        const failed = !m.body || (!menu && m.over.length > 0) || m.clash.length > 0 || !standOk || (phone && m.unsafe.length > 0)
        // Always verify opaque WebGPU canvas readback on `stand` (once per page); save all plain + box-overlay PNGs
        // whenever `--shots` was requested or a layout check failed (skipping redundant intermediate PNG encodes
        // keeps full 3-viewport × 3-mode QA runs well within timeout).
        if (name === 'stand' || saveShots || failed) writeFileSync(file, await shotBuffer(page, { requireCanvas: name === 'stand' }))
        if (saveShots || failed) await drawn(page, m, join(shots, 'boxes', `${mode}${reduced ? '-less' : ''}-${name}-${NAMED[size]}.png`))
        check(!!m.body, `${name}: the body is seen (${what})`)
        check(m.body && m.over.length === 0, `${name}: nothing over the body${m.over.length ? `: ${[...new Set(m.over.map((s) => s.path || s.id))].join(', ')}` : ''} (${m.seen} things over the picture)`, !menu)
        check(m.clash.length === 0, `${name}: no control on another${m.clash.length ? `: ${m.clash.join(', ')}` : ''}`)
        // (#255: on a desk the eye cropped the figure at the knees, its box's bottom at 815 of 720.) Standing, the whole
        // figure is in the picture, and some ground under its feet: 5% of the height clear above the bottom (or the safe area).
        if (name === 'stand') check(standOk, `stand: the whole figure is in the picture with ground under it${m.body ? ` (top ${Math.round(m.body.top)}, bottom ${Math.round(m.body.bottom)} of ${vh - safe.bottom})` : ''}`)
        if (phone) check(m.unsafe.length === 0, `${name}: nothing in the safe area${m.unsafe.length ? `: ${[...new Set(m.unsafe.map((s) => s.path || s.id))].join(', ')}` : ''}`)
      }
      // The wheel is a pie over the middle of the picture (owner, November 24: over the body too, as a game's buy wheel is):
      // whole within the safe area and in its middle, every tool's picture and name inside the disc, and the held tool
      // said once (the tool's key is not shown beside it).
      const pie = async () => {
        const p = await page.evaluate((safe) => {
          const tool = globalThis.engine.tool, seen = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
          const disc = document.querySelector('#realm .wheel .pie').getBoundingClientRect(), r = disc.width / 2, cx = disc.left + r, cy = disc.top + r
          const allSlots = [...document.querySelectorAll('#realm .wheel.had .slot')]
          const slots = allSlots.filter(seen).map((el) => { const b = el.getBoundingClientRect(); return Math.max(...[[b.left, b.top], [b.right, b.top], [b.left, b.bottom], [b.right, b.bottom]].map(([x, y]) => Math.hypot(x - cx, y - cy))) / r })
          const midX = (safe.left + innerWidth - safe.right) / 2, midY = (safe.top + innerHeight - safe.bottom) / 2
          return { r, off: Math.hypot(cx - midX, cy - midY), within: disc.left >= safe.left - 0.5 && disc.top >= safe.top - 0.5 && disc.right <= innerWidth - safe.right + 0.5 && disc.bottom <= innerHeight - safe.bottom + 0.5, slots, expected: allSlots.length, twice: [...document.querySelectorAll('#realm .act .toolkey')].filter((el) => seen(el) && el.textContent.includes(tool)).length }
        }, safe)
        check(p.within && p.off < 2, `the pie (radius ${Math.round(p.r)} px) is whole in the safe area and in its middle (${p.off.toFixed(1)} px off)`)
        if (!phone && mode === 'default') {
          const registered = await page.evaluate(() => {
            const pie = document.querySelector('#realm .wheel.had .pie')
            const hud = pie.closest('#realm')
            const old = hud.style.zoom
            try {
              hud.style.zoom = '1.5'
              const rect = pie.getBoundingClientRect()
              return Math.abs(rect.height / innerHeight - .706) < .003 && Math.abs(rect.y * 2 + rect.height - innerHeight) < 2
            } finally { hud.style.zoom = old }
          })
          check(registered, 'wheel stays centred and 70.6% of the view at 150% HUD scale')
        }
        check(p.r >= 140, `the pie is large enough to read (radius ${Math.round(p.r)} px)`)
        check(p.expected >= 8 && p.slots.length === p.expected && p.slots.every((d) => d <= 1.0), `every tool's picture and name is inside the disc (${p.slots.length}/${p.expected} slots, farthest corner ${Math.max(...p.slots).toFixed(2)} of the radius)`)
        // (By touch: on a desk the held key in the corner, the one E opens it from, still says the tool.)
        if (phone) check(p.twice === 0, `the touch trigger withdraws while the wheel is open (${p.twice} keys besides it say it)`)
        // No stray dot on the pie (#255): a round mark standing apart from a tool's picture reads as a pip left behind (the
        // Tennis ball beside slot 13 did). The tool in hand is marked once, and not by a round dot (the one by slot 2).
        const dots = await page.evaluate(() => {
          const meets = (a, b) => a.left <= b.right + 0.5 && a.right >= b.left - 0.5 && a.top <= b.bottom + 0.5 && a.bottom >= b.top - 0.5
          const lone = []
          for (const slot of document.querySelectorAll('#realm .wheel.had .slot')) {
            if (!slot.checkVisibility()) continue
            const shapes = [...slot.querySelectorAll('svg > *')].map((el) => ({ el, r: el.getBoundingClientRect() }))
            for (const s of shapes) if (/^(circle|ellipse)$/.test(s.el.tagName) && !shapes.some((o) => o !== s && meets(s.r, o.r))) lone.push(slot.getAttribute('aria-label'))
          }
          const mine = document.querySelector('#realm .wheel.had .slot.mine')
          const marks = mine ? [mine, ...mine.querySelectorAll('*')].filter((el) => el.checkVisibility()).map((el) => getComputedStyle(el, '::after')).filter((cs) => cs.content !== 'none' && cs.content !== 'normal' && cs.display !== 'none').map((cs) => {
            const w = parseFloat(cs.width) || 0, h = parseFloat(cs.height) || 0, br = cs.borderTopLeftRadius, rad = br.endsWith('%') ? (parseFloat(br) / 100) * Math.min(w, h) : parseFloat(br) || 0
            return { w: Math.round(w * 10) / 10, h: Math.round(h * 10) / 10, round: rad >= Math.min(w, h) * 0.4 && Math.max(w, h) < Math.min(w, h) * 1.5 }
          }) : []
          return { lone, marks }
        })
        check(dots.lone.length === 0 && dots.marks.length === 1 && !dots.marks[0].round, `no stray dot on the pie: every round part of a tool's picture touches the rest of it${dots.lone.length ? ` (apart: ${dots.lone.join(', ')})` : ''}, and the tool in hand is marked once, not by a round dot (${JSON.stringify(dots.marks)})`)
        const poly = await page.evaluate(() => {
          const bezel = document.querySelector('#realm .wheel.had svg.disc .chassis')
          const well = document.querySelector('#realm .wheel.had svg.disc .chassis-rim')
          const hole = document.querySelector('#realm .wheel.had svg.disc .hole')
          const wedges = [...document.querySelectorAll('#realm .wheel.had svg.disc .wedge')]
          const pts = (el) => (el?.getAttribute('points') ?? '').trim().split(/\s+/).filter(Boolean).map((p) => { const [x, y] = p.split(/\s+/).map(Number); return [x, y] })
          const bPts = (bezel?.getAttribute('points') ?? '').trim().split(/\s+/).map(Number)
          const wPts = (well?.getAttribute('points') ?? '').trim().split(/\s+/).map(Number)
          const hPts = (hole?.getAttribute('points') ?? '').trim().split(/\s+/).map(Number)
          const bezelSides = bPts.length / 2, wellSides = wPts.length / 2, holeSides = hPts.length / 2
          const maxR = (arr) => { let m = 0; for (let i = 0; i < arr.length; i += 2) m = Math.max(m, Math.hypot(arr[i], arr[i + 1])); return m }
          const wedgeMaxR = Math.max(...wedges.map((w) => {
            const nums = (w.getAttribute('d') ?? '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
            let m = 0; for (let i = 0; i + 1 < nums.length; i += 2) m = Math.max(m, Math.hypot(nums[i], nums[i + 1])); return m
          }))
          return { n: wedges.length, bezelSides, wellSides, holeSides, bezelR: maxR(bPts), wellR: maxR(wPts), wedgeMaxR }
        })
        check(poly.n < 6 || (poly.bezelSides === poly.n && poly.wellSides === poly.n && poly.holeSides === poly.n), `the wheel bezel, well and hub match the ${poly.n} wedges (bezel ${poly.bezelSides}, well ${poly.wellSides}, hub ${poly.holeSides})`)
        check(poly.wedgeMaxR <= poly.wellR + 0.5 && poly.wellR < poly.bezelR, `all wedges stay inside the outer well and bezel (wedgeR ${poly.wedgeMaxR.toFixed(1)}, wellR ${poly.wellR.toFixed(1)}, bezelR ${poly.bezelR.toFixed(1)})`)
      }
      // (The body as it is in play: where it arrives the eye stands off from it, until it walks (explore.ts, sf-explore.mjs).)
      await page.evaluate(() => { globalThis.engine.me.standOff = 0; globalThis.__backPrev = -1 })
      await page.waitForFunction(() => { const b = globalThis.engine.me.back, w = globalThis.__backPrev; globalThis.__backPrev = b; return b > 0 && w > 0 && Math.abs(b - w) < 0.05 && !!globalThis.engine.playHud.body() }, null, { timeout: 3500, polling: 100 }).catch(() => {})
      await page.waitForTimeout(150)
      if (mode === 'quiet' && await page.evaluate(() => document.documentElement.classList.contains('away'))) {
        await until(page, () => !document.querySelector('#minimap')?.checkVisibility({ visibilityProperty: true, opacityProperty: true }), 1000)
      }
      {
        // Minimap (including its .mm-ov compass/destination pip bounds) never touches #where, and Phone trigger hides its keyboard ↑ badge on touch viewports.
        const polish = await page.evaluate((safe) => {
          const vis = (el) => !!el && !el.closest('[hidden]') && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
          const mm = document.querySelector('#minimap'), ov = mm?.querySelector('.mm-ov'), wh = document.querySelector('#where')
          // (quiet puts the minimap away with the other controls a moment after the last touch, minimap.ts `.away`: by design there is no gap to measure then.)
          const away = document.documentElement.dataset.hud === 'quiet' && document.documentElement.classList.contains('away')
          const wr0 = vis(wh) ? wh.getBoundingClientRect() : null
          const whereSafe = !wr0 || (wr0.top >= safe.top - 0.5 && wr0.left >= safe.left - 0.5 && wr0.right <= innerWidth - safe.right + 0.5 && wr0.bottom <= innerHeight - safe.bottom + 0.5)
          let mmWhereClear = true, gap = null
          if (vis(mm) && vis(wh)) {
            const mr = mm.getBoundingClientRect(), or = vis(ov) ? ov.getBoundingClientRect() : mr, wr = wh.getBoundingClientRect()
            const mTop = Math.min(mr.top, or.top), mBot = Math.max(mr.bottom, or.bottom), mLeft = Math.min(mr.left, or.left), mRight = Math.max(mr.right, or.right)
            const xMeet = mLeft < wr.right - 0.5 && mRight > wr.left + 0.5
            const yMeet = mTop < wr.bottom - 0.5 && mBot > wr.top + 0.5
            mmWhereClear = !(xMeet && yMeet)
            gap = Math.round(wr.top >= mBot ? wr.top - mBot : mTop - wr.bottom)
          }
          const kbd = document.querySelector('[data-panel="phone-trigger"] .ph-trig-kbd')
          return { mmWhereClear, gap, phoneKbdVisible: vis(kbd), away, mmSeen: vis(mm), whereSeen: !!wr0, whereSafe }
        }, safe)
        if (polish.away) check(!polish.mmSeen && polish.whereSafe, `stand: quiet has put the minimap away (${polish.mmSeen ? 'still seen' : 'hidden'}), #where ${polish.whereSeen ? 'seen' : 'away'}${polish.whereSafe ? '' : ' and outside the safe area'}`)
        else check(polish.mmWhereClear && polish.gap !== null && polish.gap >= 2, `stand: #minimap (including compass pip overlay) clears #where (gap ${polish.gap} px)`)
        if (mode === 'default' && polish.mmSeen) {
          const frame = await page.evaluate(() => {
            const map = document.querySelector('#minimap'), head = map.querySelector('.mm-head')
            const backing = map.querySelector('.mm-housing')
            if (!backing) return { fits: false }
            const w = backing.getBoundingClientRect(), m = map.getBoundingClientRect(), h = head.getBoundingClientRect()
            const gpu = !!document.documentElement.dataset.vxHwui
            const lit = backing.hasAttribute('data-vx-gpu')
            const clear = [map, head].every(el => {
              const s = getComputedStyle(el)
              return s.backgroundImage === 'none' && s.backgroundColor === 'rgba(0, 0, 0, 0)'
            })
            return { fits: Math.abs(w.top - Math.min(m.top, h.top)) < 1 && Math.abs(w.bottom - m.bottom) < 1 &&
              Math.abs(w.width - m.width) < 1, gpu, lit, clear }
          })
          check(frame.fits && frame.gpu === frame.lit && frame.lit === frame.clear,
            'one hardware housing covers the map and street header, with CSS stepping aside only while lit (' + JSON.stringify(frame) + ')')
        }
        if (phone) check(!polish.phoneKbdVisible, 'stand: desktop keyboard ↑ badge is hidden inside Phone trigger on touch')
        if (!phone && mode === 'default') {
          // The HUD scales with the screen (#1184): the owner found the minimap "comically small" at 3384 x 1289, where it
          // stayed 164 x 102 px. On a 1080p screen and on his window it is between 1/7 and 1/5 of the height, the health
          // bar under it stays clear of it, and nothing the HUD shows runs off the screen.
          for (const [w, h] of [[1920, 1080], [3384, 1289]]) {
            await page.setViewportSize({ width: w, height: h })
            await page.waitForTimeout(400)
            const big = await page.evaluate(() => {
              const vis = (el) => !!el && !el.closest('[hidden]') && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
              const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, height: r.height } }
              const mm = document.querySelector('#minimap'), hp = document.querySelector('.ph-health')
              const m = vis(mm) ? box(mm) : null, p = vis(hp) ? box(hp) : null
              const meets = !!(m && p && m.left < p.right && m.right > p.left && m.top < p.bottom && m.bottom > p.top)
              const off = []
              for (const el of document.querySelectorAll('#minimap, #where, #realm .cues, #realm [data-panel], #over [data-panel] > *')) {
                if (!vis(el)) continue
                const r = box(el)
                if (r.right - r.left < 2 || r.height < 2) continue
                if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) off.push(`${el.id || el.className || el.dataset.panel} ${r.left | 0},${r.top | 0}..${r.right | 0},${r.bottom | 0}`)
              }
              // A screen-filling layer inside a zoomed root (the cockpit's glass) still fills the screen and no more:
              // sized in vw/vh it came out 2836 x 1595 at 1920 x 1080 (the review of #1195).
              // (It is made on the first seat, so a stand-in with the page's own rules is measured where the HUD puts it.)
              const over = document.querySelector('#over')
              let glass = null
              if (over) {
                const p = document.createElement('div'), c = document.createElement('canvas')
                p.dataset.panel = 'cockpit'
                p.append(c)
                over.append(p)
                const r = c.getBoundingClientRect()
                glass = [Math.round(r.width), Math.round(r.height)]
                p.remove()
              }
              return { frac: m ? m.height / innerHeight : 0, meets, off: off.slice(0, 4), glass }
            })
            check(big.frac >= 1 / 7 && big.frac <= 1 / 5, `stand ${w}x${h}: the minimap is ${(big.frac * 100).toFixed(1)}% of the screen's height (14.3% to 20%, #1184)`)
            check(!big.meets, `stand ${w}x${h}: the health bar stays clear of the minimap`)
            check(!big.off.length, `stand ${w}x${h}: no HUD panel runs off the screen${big.off.length ? ` (${big.off.join('; ')})` : ''}`)
            if (big.glass) check(Math.abs(big.glass[0] - w) <= 1 && Math.abs(big.glass[1] - h) <= 1, `stand ${w}x${h}: the cockpit glass fills the screen exactly (${big.glass.join(' x ')})`)
          }
          await page.setViewportSize(SIZES[size].viewport)
          await page.waitForTimeout(400)
        }
        if (phone) { /* checked above */ }
        else {
          check(!polish.phoneKbdVisible, 'stand: desktop Phone trigger rests hidden until focus or unread (#812 declutter)')
          const focusShown = await page.evaluate(() => {
            const btn = document.querySelector('[data-panel="phone-trigger"] .ph-trig')
            const kbd = document.querySelector('[data-panel="phone-trigger"] .ph-trig-kbd')
            if (!btn || !kbd) return false
            btn.focus()
            const wrapOp = parseFloat(getComputedStyle(btn.closest('[data-panel="phone-trigger"]')).opacity)
            const kr = kbd.getBoundingClientRect()
            btn.blur()
            return wrapOp > 0.9 && kr.width > 0 && kr.height > 0
          })
          check(focusShown, 'stand: desktop Phone trigger and keyboard ↑ badge reveal on keyboard focus')
        }
        if (phone && !upright) {
          const flyGap = await page.evaluate(() => {
            const fly = document.querySelector('#realm .act .walks')?.getBoundingClientRect()
            const target = (document.querySelector('#realm .act .use')?.checkVisibility({ visibilityProperty: true })
              ? document.querySelector('#realm .act .use')
              : document.querySelector('#realm .act .up'))?.getBoundingClientRect()
            return fly && target ? Math.round((target.top - fly.bottom) * 10) / 10 : null
          })
          check(flyGap !== null && flyGap >= 6, `side: Fly (.walks) clears key below vertically by >= 6 px (gap ${flyGap} px)`)
        }
      }
      await look('stand', 'standing on the roof')
      // (#255, #812) By touch the phone key beside Settings is a slim voxel key as the gear is; on desktop it stays
      // hidden at rest (ArrowUp / P opens Phone directly).
      if (phone) {
        await page.evaluate(() => { for (const t of ['pointerdown', 'pointerup']) dispatchEvent(new PointerEvent(t, { pointerId: 9303, pointerType: 'touch' })) })
        await until(page, () => !!document.querySelector('[data-panel="phone-trigger"] .ph-trig')?.querySelector('.hud-lens'), 2000)
        await page.waitForTimeout(150)
        const k = await slimKey(page, '[data-panel="phone-trigger"] .ph-trig')
        check(k?.lens, `stand: the phone key has a hardware lens (${JSON.stringify(k)})`)
      }
      // By touch the car key rests and wakes as ✦ beside it does (#255): with no touch for five seconds (play-hud.ts `idle`)
      // it is as faint as ✦, a key faded out takes no tap, and a touch brings both back alike. (It stayed whole at rest.)
      if (phone) {
        const pair = () => page.evaluate(() => {
          const eff = (el) => { let o = 1; for (let e = el; e; e = e.parentElement) { const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden') return 0; o *= parseFloat(cs.opacity) } return o }
          const car = document.querySelector('[data-panel="summon"] .vx-button'), make = document.querySelector('#ask-row')
          if (!car || !make) return null
          const r = car.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return { car: Math.round(eff(car) * 100) / 100, make: Math.round(eff(make) * 100) / 100, takes: !!hit && car.contains(hit) }
        })
        // (context never rests: nothing hides itself there, and the two keys stay as they are.)
        const rested = mode === 'context' || await until(page, () => document.documentElement.classList.contains('away'), 9000)
        if (mode !== 'context') await page.waitForTimeout(600)
        const rest = await pair()
        // (#255) quiet at rest: the thumb keys faded to 0.22, and over the white crosswalk Jump and Use could not be read; and
        // the wand's key stayed whole while everything else rested. Each key's words against its face, both faded as they
        // are over white (the worst street), must keep 4.5:1 (game-hud rule 24); the wand's key goes, and takes no tap.
        if (mode === 'quiet') {
          const faded = await page.evaluate(() => {
            const eff = (el) => { let o = 1; for (let e = el; e; e = e.parentElement) { const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden') return 0; o *= parseFloat(cs.opacity) } return o }
            const rgb = (c) => { c = c.trim(); if (c.startsWith('#')) { const n = parseInt(c.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255] } return c.match(/[\d.]+/g).slice(0, 3).map(Number) }
            const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]) }
            const onWhite = (c, a) => c.map((v) => a * v + (1 - a) * 255)
            const keys = [...document.querySelectorAll('#realm .act :is(.use, .shoot, .reload, .aim, .up, .walks, .toolkey)')].filter((el) => el.checkVisibility({ visibilityProperty: true })).map((el) => {
              const cs = getComputedStyle(el), words = el.querySelector('.hud-lbl') ?? el, a = eff(el)
              const face = lum(onWhite(rgb(cs.getPropertyValue(el.dataset.vxKind === 'main' ? '--vx-enamel' : '--vx-key')), a)), ink = lum(onWhite(rgb(getComputedStyle(words).color), eff(words)))
              return { key: ['use', 'shoot', 'reload', 'aim', 'up', 'walks', 'toolkey'].find((c) => el.classList.contains(c)), a: Math.round(a * 100) / 100, ratio: Math.round(((Math.max(face, ink) + 0.05) / (Math.min(face, ink) + 0.05)) * 10) / 10 }
            })
            const w = document.querySelector('[data-panel="wand-take"] button'), r = w?.getBoundingClientRect()
            const hit = r?.width ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null
            return { keys, wand: w ? { a: Math.round(eff(w) * 100) / 100, takes: !!hit && w.contains(hit) } : null }
          })
          check(faded.keys.length >= 3 && faded.keys.every((k) => k.ratio >= 4.5), `quiet at rest: the thumb keys' words stay 4.5:1 over a white street (${JSON.stringify(faded.keys)})`)
          check(!!faded.wand && faded.wand.a < 0.05 && !faded.wand.takes, `quiet at rest: the wand's key is put away as ✦ is, and takes no tap (${JSON.stringify(faded.wand)})`)
        }
        await page.evaluate(() => { for (const t of ['pointerdown', 'pointerup']) dispatchEvent(new PointerEvent(t, { pointerId: 9301, pointerType: 'touch' })) })
        if (mode !== 'context') await until(page, () => { const b = document.querySelector('[data-panel="summon"] .vx-button'); return !!b && parseFloat(getComputedStyle(b).opacity) > 0.95 && !document.documentElement.classList.contains('away') }, 1500)
        if (mode !== 'context') await page.waitForTimeout(150)
        const woke = await pair()
        const alike = (s) => !!s && Math.abs(s.car - s.make) < 0.03 && (s.car > 0.05 || !s.takes)
        check(rested && alike(rest) && alike(woke), `the car key rests and wakes with ✦ beside it (${JSON.stringify({ rested, rest, woke })})`)
      }
      if (mode === 'default') {
        // (#255: a body lying against the eye filled a corner of the picture and covered Fly and Use.) Someone within
        // arm's reach of the eye is not drawn, as the player's own figure is not: one stood 0.8 m in front of the eye
        // adds nothing to the figures drawn, and one 6 m off is drawn. (Standing figures; a ragdoll's limbs are measured
        // the same way in people.ts but no ragdoll is made here.)
        const near = await page.evaluate(async () => {
          // Isolate the two probes. The street population changes between frames,
          // and the camera can move while the GPU is preparing the next picture.
          const { folk } = globalThis.engine
          const sources = folk.from.splice(0)
          // Test eye culling independently of skinned avatar availability.
          const characters = folk.characters
          folk.characters = null
          const count = async (distances) => {
            const src = (v) => distances.map((d, i) => ({
              at: v.eye.map((x, j) => x + v.forward[j] * d - (j === 1 ? 12 : 0)),
              yaw: Math.atan2(-v.forward[0], v.forward[2]), seed: 9001 + i,
            }))
            folk.from.push(src)
            try {
              for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame)
              return folk.drawn.people
            } finally { folk.from.splice(folk.from.indexOf(src), 1) }
          }
          try {
            const none = await count([]), far = await count([60]), both = await count([60, 8])
            return { none, far, both }
          } finally { folk.characters = characters; folk.from.unshift(...sources) }
        })
        check(near.far === near.none + 1 && near.both === near.far, `someone 0.8 m in front of the eye is not drawn, someone 6 m off is (${JSON.stringify(near)})`)
      }
      if (mode === 'default') {
        const toastAudit = await page.evaluate(async (safe) => {
          const e = globalThis.engine
          e.hud?.notice?.('DoorSmash shift started — now receiving offers!', 5000)
          e.phone?.notify?.({ appId: 'doorsmash', title: 'New Order · $14.50', body: 'Market Boy Pizza → 100 Market St', accent: '#ff4d3d' })
          const vis = (el) => !!el && !el.closest('[hidden]') && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
          const deadline = performance.now() + 3000
          while (performance.now() < deadline) {
            const tEl = document.querySelector('[data-panel="phone-toast"].show'), nEl = document.querySelector('#notices p')
            if (vis(tEl) && vis(nEl) && parseFloat(getComputedStyle(tEl).opacity) > 0.9) break
            await new Promise((r) => setTimeout(r, 80))
          }
          const sels = [
            ['#notices', '#notices'],
            ['[data-panel="phone-toast"]', '[data-panel="phone-toast"].show'],
            ['#minimap', '#minimap'],
            ['#where', '#where'],
            ['[data-panel="phone-trigger"]', '[data-panel="phone-trigger"]'],
            ['[data-panel="radio-trigger"]', '[data-panel="radio-trigger"]'],
            ['.fold', '#realm .fold'],
            ['.toolkey', '#realm .toolkey'],
            ['.held', '#realm .held'],
            ['#ask-row', '#ask-row'],
          ]
          const seenEls = new Set()
          const rects = []
          for (const [label, sel] of sels) {
            const el = document.querySelector(sel)
            if (!vis(el) || seenEls.has(el)) continue
            let b = el.getBoundingClientRect()
            if (b.width <= 1 || b.height <= 1) continue
            seenEls.add(el)
            if (label === '#minimap') {
              const ov = el.querySelector('.mm-ov')
              if (vis(ov)) {
                const o = ov.getBoundingClientRect()
                b = { left: Math.min(b.left, o.left), top: Math.min(b.top, o.top), right: Math.max(b.right, o.right), bottom: Math.max(b.bottom, o.bottom) }
              }
            }
            rects.push({ label, left: b.left, top: b.top, right: b.right, bottom: b.bottom })
          }
          for (const act of document.querySelectorAll('#realm .act button')) {
            if (!vis(act) || seenEls.has(act)) continue
            const b = act.getBoundingClientRect()
            if (b.width > 1 && b.height > 1) {
              seenEls.add(act)
              rects.push({ label: `.act.${[...act.classList].find((c) => !c.startsWith('vx-')) || 'btn'}`, left: b.left, top: b.top, right: b.right, bottom: b.bottom })
            }
          }
          const overlaps = []
          const unsafe = []
          for (let i = 0; i < rects.length; i++) {
            const a = rects[i]
            if (a.left < safe.left - 1.5 || a.top < safe.top - 1.5 || a.right > innerWidth - safe.right + 1.5 || a.bottom > innerHeight - safe.bottom + 1.5) {
              unsafe.push(`${a.label}:${[Math.round(a.left), Math.round(a.top), Math.round(a.right), Math.round(a.bottom)].join(',')}`)
            }
            for (let j = i + 1; j < rects.length; j++) {
              const b = rects[j]
              const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left)
              const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
              if (ox >= 1 && oy >= 1 && ox * oy > 4) overlaps.push(`${a.label}×${b.label}(${Math.round(ox)}x${Math.round(oy)})`)
            }
          }
          return {
            hasNotice: rects.some((r) => r.label === '#notices'),
            hasToast: rects.some((r) => r.label === '[data-panel="phone-toast"]'),
            overlaps,
            unsafe,
          }
        }, safe)
        const toastOk = toastAudit.hasNotice && toastAudit.hasToast && toastAudit.overlaps.length === 0 && toastAudit.unsafe.length === 0
        if (saveShots || !toastOk) await realmShot(page, join(shots, `default-notices-toast-${NAMED[size]}.png`))
        check(toastOk,
          `stand: simultaneous notice + phone-toast stay inside safe areas with zero overlaps (${JSON.stringify(toastAudit)})`)
        await page.evaluate(async () => {
          globalThis.engine?.phone?.dismissNotification?.()
          document.querySelector('#notices')?.replaceChildren()
          await new Promise((r) => setTimeout(r, 250))
        })
      }
      // Riding (#11): a car got into beside the body on the roof, and then the same as a thing that rises (hover: five keys,
      // the most a scheme has). While riding the keys of one on foot are not shown, the thing's own keys are, each a kit key
      // 44 px a side or more that a touch at its middle reaches; by touch the card of the keyboard's keys is not shown; and
      // nothing meets the thing, another control or the safe area (`look`). The eye is never put in the seat (#255: no Seat
      // key, Cam, V and C keep it behind), and Get off sets the body down (E on a desk, which does not open the wheel).
      /** Where the phone key is now (CSS px, rounded), or null when it is not seen. */
      const phoneKey = () => page.evaluate(() => { const el = document.querySelector('[data-panel="phone-trigger"]'); if (!el?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return null; const r = el.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round) })
      const ride = async (scheme) => {
        const keyAfoot = phone ? await phoneKey() : null
        // (On a desk the servers key has the top left corner where a master is known, as on the live site: one stands in for it here.)
        if (!phone) await page.evaluate(() => { const r = document.querySelector('div#realm'); if (r && !r.querySelector('.lobbies')) { const b = Object.assign(document.createElement('button'), { className: 'vx-button lobbies stand-in', type: 'button', textContent: 'Servers' }); r.append(b) } })
        const got = await page.evaluate(async (scheme) => {
          const e = globalThis.engine
          // (Off whatever was ridden before, where getting off failed.)
          if (e.alive.riding) { e.alive.mount(null); await new Promise((r) => setTimeout(r, 500)) }
          for (const t of e.alive.things) if (t.alive) e.alive.vanish(t)
          // (Set down 4 m north of where the body first stood, on the open roof: the same place each time, a little over it.)
          const f = (globalThis.__rideAt ??= e.me.feet.at.map(Math.round)), made = e.car([f[0], f[1] + 5, f[2] - 40])
          const thing = await e.alive.spawn(scheme === 'drive' ? made : { ...made, controls: scheme })
          if (!thing.alive) return false
          e.alive.mount(thing)
          return e.alive.riding === thing
        }, scheme)
        check(got, `${scheme}: a car got into on the roof`)
        if (!got) return
        await until(page, () => !!globalThis.engine.playHud.body(), 5000)
        await page.waitForTimeout(350)
        await look(`ride-${scheme}`, `riding (${scheme})`)
        // (#255: opened while driving, the phone was docked low in the middle of the picture, its place for the seat view
        // that is no longer offered: from behind it covered the car, upright and on its side.) The phone keeps clear of
        // the car and of the road just ahead of it (phone.ts ROAD_AHEAD, 48 px over the car's box), and of every control.
        if (scheme === 'drive') {
          const entering = await page.evaluate(() => {
            const e = globalThis.engine
            e.phone.openPhone()
            const phone = document.querySelector('[data-panel="phone"].open .ph-chassis')
            return (e.playHud.body()?.top ?? 0) - (phone?.getBoundingClientRect().bottom ?? innerHeight)
          })
          if (upright) check(entering >= 47.5, `drive: the phone clears the road from its first frame (${entering.toFixed(1)} px)`)
          await until(page, () => { const p = document.querySelector('[data-panel="phone"].open'); return !!p && parseFloat(getComputedStyle(p).opacity) > 0.9 && !!p.querySelector('.ph-chassis')?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) }, 3000)
          await page.waitForTimeout(200)
          const ph = await page.evaluate(() => {
            const c = document.querySelector('[data-panel="phone"].open .ph-chassis'), car = globalThis.engine.playHud.body(), road = 48
            if (!c?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || !car) return { phone: !!c, car }
            const r = c.getBoundingClientRect(), meets = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5
            const round = (o) => [o.left, o.top, o.right, o.bottom].map(Math.round)
            // (And it is a phone to use there: its first app and that app's name stand above its foot, not cut off under it.)
            // (Whole: under the status line, inside the screen's sides, and its name not cut short with an ellipsis.)
            const btn = c.querySelector('.ph-app-btn'), name = btn?.querySelector('.ph-app-name'), app = btn?.getBoundingClientRect()
            const foot = c.querySelector('.ph-foot')?.getBoundingClientRect(), body = c.querySelector('.ph-body')?.getBoundingClientRect()
            // (On its side at the home screen BayOS is one row at the top centre, #1336: the foot stands to the apps' right,
            // and the names are put away for the icons alone.)
            const strip = !!c.closest('.form-strip')
            const whole = !!app && !!foot && !!body && !!name && app.height > 0 && app.top >= body.top - 0.5 && app.bottom <= body.bottom + 0.5
              && app.left >= body.left - 0.5 && app.right <= body.right + 0.5 && name.scrollWidth <= name.clientWidth + 0.5
              && (strip ? app.right <= foot.left + 0.5 : app.bottom <= foot.top + 0.5)
            return { phone: round(r), car: round(car), onCar: meets(r, car), onRoad: meets(r, { ...car, top: car.top - road, bottom: car.top }), app: whole, strip, appBox: app && round(app), foot: foot && Math.round(strip ? foot.left : foot.top) }
          })
          check(Array.isArray(ph.phone) && !ph.onCar && !ph.onRoad, `drive: the phone opened keeps clear of the car and the road just ahead of it (${JSON.stringify(ph)})`)
          check(!!ph.app, `drive: the phone opened shows its first app whole, above its foot (${JSON.stringify(ph)})`)
          await look('ride-drive-phone', 'driving with the phone open')
          await page.evaluate(() => globalThis.engine.phone.closePhone())
          await until(page, () => !document.querySelector('[data-panel="phone"].open'), 1500)
          await page.waitForTimeout(150)
        }
        // While riding the car key is put away and takes no tap, at rest too (#255: the rule that rests it beside ✦ must
        // not outweigh the one that puts it away).
        if (phone && scheme === 'drive') {
          const rested = await until(page, () => document.documentElement.classList.contains('away'), 9000)
          const car = await page.evaluate(() => { const b = document.querySelector('[data-panel="summon"] .vx-button'); return b && { pointer: getComputedStyle(b).pointerEvents, seen: b.checkVisibility({ opacityProperty: true }) } })
          check(rested && !!car && car.pointer === 'none' && !car.seen, `riding at rest, the car key is put away and takes no tap (${JSON.stringify({ rested, car })})`)
          // (Woken again for what follows, as a touch would.)
          await page.evaluate(() => { for (const t of ['pointerdown', 'pointerup']) dispatchEvent(new PointerEvent(t, { pointerId: 9302, pointerType: 'touch' })) })
          await page.waitForTimeout(500)
        }
        if (phone) {
          // (#255: riding, the phone key jumped from beside Settings to under the minimap.)
          const keyRiding = await phoneKey()
          check(!!keyAfoot && !!keyRiding && keyAfoot.every((v, i) => Math.abs(v - keyRiding[i]) <= 1), `${scheme}: the phone key stays where it is on foot (${JSON.stringify(keyAfoot)} on foot, ${JSON.stringify(keyRiding)} riding)`)
        }
        const shown = await page.evaluate(() => {
          const seen = (el) => !!el && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
          const keys = [...document.querySelectorAll('[data-panel="living"] [data-act]')].filter(seen).map((el) => { const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y); return { act: el.dataset.act, w: Math.round(r.width), h: Math.round(r.height), x, y, reached: !!hit && el.contains(hit), kit: el.hasAttribute('data-vx-live') || !!el.querySelector('.hud-lens[data-vx-hw="touch-glass"]')?.checkVisibility() } })
          return { servers: seen(document.querySelector('#realm .lobbies')), keys, afoot: [...document.querySelectorAll('#realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey), #realm .held')].filter(seen).map((el) => el.className), card: seen(document.querySelector('#card')), gear: seen(document.querySelector('#realm .fold')), phoneKey: seen(document.querySelector('[data-panel="phone-trigger"]')), dial: seen(document.querySelector('[data-panel="drive-hud"] .dh-dial .dh-face')) }
        })
        check(shown.afoot.length === 0, `${scheme}: the keys of one on foot are not shown while riding${shown.afoot.length ? ` (${shown.afoot.join(', ')})` : ''}`)
        if (phone) {
          // (#255: from the seat the car's own gauge hood filled the lower picture and its A-pillar drew as loose cubes, on
          // its side as upright: the seat is not offered on any screen, living.ts `seat`.)
          const want = scheme === 'hover' ? ['down', 'up', 'roll', 'leave'] : ['gas', 'brake', 'drift', 'boost', 'horn', 'cam', 'radio', 'leave'], acts = shown.keys.map((k) => k.act)
          check(want.every((a) => acts.includes(a)), `${scheme}: the thing's keys are shown (${acts.join(', ')})`)
          check(!acts.includes('seat'), `${scheme}: no Seat key (${acts.join(', ')})`)
          // (#255: on its side the hover keys stood in an L, Get off alone at the bottom left where Seat had been.) Its keys
          // make a whole block, two rows high: as many rows times columns as there are keys.
          if (scheme === 'hover' && !upright) {
            const xs = new Set(shown.keys.map((k) => Math.round(k.x / 6))), ys = new Set(shown.keys.map((k) => Math.round(k.y / 6)))
            check(ys.size <= 2 && xs.size * ys.size === shown.keys.length, `hover: its keys stand in a whole block (${xs.size} columns by ${ys.size} rows for ${shown.keys.length} keys: ${shown.keys.map((k) => `${k.act} ${Math.round(k.x)},${Math.round(k.y)}`).join('; ')})`)
          }
          const kept = await page.evaluate(async () => { const a = globalThis.engine.alive; a.view(true); await new Promise((r) => setTimeout(r, 200)); const inside = a.inside; a.view(false); return !inside })
          check(kept, `${scheme}: the eye is not put in the seat (alive.view(true) keeps it behind)`)
          // (Driving: no Seat key beside Cam (#74/#75), Repair stays hidden while undamaged, labelled pedals bottom-right, icon-only utilities top-right.)
          if (scheme === 'drive') {
            check(!acts.includes('repair'), `drive: Repair stays hidden while car is undamaged (${acts.join(', ')})`)
            const erg = await page.evaluate(() => {
              const box = (act) => document.querySelector(`[data-panel="living"] [data-act="${act}"]`)?.getBoundingClientRect()
              const gas = box('gas'), brake = box('brake'), drift = box('drift'), boost = box('boost')
              const utilActs = ['horn', 'radio', 'cam', 'leave']
              const utils = utilActs.map((a) => ({ a, r: box(a) }))
              const seenLbl = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
              const pedalLabels = [...document.querySelectorAll('[data-panel="living"] .dt-cluster :is([data-act="gas"], [data-act="brake"], [data-act="drift"], [data-act="boost"]) .hud-lbl')].filter(seenLbl).length
              const utilLabels = [...document.querySelectorAll('[data-panel="living"] .drive-util .hud-lbl')].filter(seenLbl).length
              return {
                pedalsLow: !!(gas && brake && drift && boost) && Math.min(gas.top, brake.top, drift.top, boost.top) > innerHeight * 0.5,
                gasTall: !!(gas && brake) && gas.height > brake.height,
                utilsHigh: utils.every((u) => u.r && u.r.bottom < innerHeight * 0.45),
                pedalLabels,
                utilLabels,
              }
            })
            check(erg.pedalsLow && erg.gasTall && erg.utilsHigh && erg.pedalLabels === 4 && erg.utilLabels === 0, `drive: ergonomic two-zone layout with labelled pedals and icon-only top utility rail (${JSON.stringify(erg)})`)
            // (#255: Drift was lit blue standing still, and the utility keys were see-through, more so once the HUD rested.)
            const lit = await page.evaluate(async () => {
              const html = document.documentElement, drift = document.querySelector('[data-panel="living"] [data-act="drift"]')
              const solid = (el) => { let a = 1; for (let n = el; n; n = n.parentElement) a *= Number(getComputedStyle(n).opacity); return Math.round(a * 100) / 100 }
              const utils = () => [...document.querySelectorAll('[data-panel="living"] .drive-util .vx-button')].filter((el) => el.checkVisibility({ visibilityProperty: true })).map(solid)
              const awake = utils(), wasAway = html.classList.contains('away')
              html.classList.add('away'); await new Promise((r) => setTimeout(r, 400))
              const away = utils()
              if (!wasAway) html.classList.remove('away')
              return { kmh: Math.round(globalThis.engine.alive.telemetry?.kmh ?? 0), driftKind: drift?.dataset.vxKind ?? null, driftPressed: drift?.getAttribute('aria-pressed'), awake, away }
            })
            check(lit.driftKind !== 'main' && lit.driftPressed !== 'true', `drive: Drift is not lit at rest (${JSON.stringify(lit)})`)
            check(lit.awake.length >= 4 && [...lit.awake, ...lit.away].every((a) => a === 1), `drive: the utility keys are solid, awake and at rest (${JSON.stringify(lit)})`)
          }
          const bad = shown.keys.filter((k) => !k.reached || k.w < 44 || k.h < 44)
          check(bad.length === 0, `${scheme}: each of its keys is 44 px a side or more, and a touch at its middle reaches it${bad.length ? `: not ${bad.map((k) => `${k.act} ${k.w}x${k.h}${k.reached ? '' : ' (under something)'}`).join(', ')}` : ''}`)
          check(shown.keys.every((k) => k.kit), `${scheme}: its keys are live Voxelmorphism controls`)
          check(!shown.card, `${scheme}: the card of keyboard keys is not shown by touch`)
          const tap = async (act, wait = 450) => { const k = shown.keys.find((k) => k.act === act); if (k) { await page.touchscreen.tap(k.x, k.y); if (wait) await page.waitForTimeout(wait) } return !!k }
          if (scheme === 'drive') {
            // Contextual Repair appears only after damage, is reachable and live slim voxel, and hides again once tapped.
            await page.evaluate(() => {
              const e = globalThis.engine, car = e.alive.riding, at = car && e.alive.where(car)
              if (car && at) e.alive.hit(car, [at.at[0] + at.front[0] * 18, at.at[1], at.at[2] + at.front[2] * 18], [-at.front[0], 0, -at.front[2]], 55)
            })
            await page.waitForTimeout(350)
            const rep = await page.evaluate(() => {
              const el = document.querySelector('[data-panel="living"] [data-act="repair"]')
              if (!el || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return null
              const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y)
              return { w: Math.round(r.width), h: Math.round(r.height), x, y, reached: !!hit && el.contains(hit), kit: el.hasAttribute('data-vx-live') || !!el.querySelector('.hud-lens[data-vx-hw="touch-glass"]')?.checkVisibility() }
            })
            check(!!rep && rep.reached && rep.w >= 44 && rep.h >= 44 && rep.kit, `drive: Repair appears cleanly after damage (${JSON.stringify(rep)})`)
            if (rep) {
              await page.touchscreen.tap(rep.x, rep.y)
              await page.waitForTimeout(350)
              const hiddenAgain = await page.evaluate(() => document.querySelector('[data-panel="living"] [data-act="repair"]')?.hidden === true)
              check(hiddenAgain, 'drive: tapping Repair clears damage and hides the Repair key again')
            }
            // Holding the Gas pedal with pointer capture accelerates cleanly and sets aria-pressed="true".
            const gasKey = shown.keys.find((k) => k.act === 'gas')
            if (gasKey) {
              const gasRes = await page.evaluate(async () => {
                const btn = document.querySelector('[data-panel="living"] [data-act="gas"]')
                if (!btn) return null
                const r = btn.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
                btn.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 11, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true }))
                const pressed = btn.getAttribute('aria-pressed') === 'true'
                await new Promise((res) => setTimeout(res, 700))
                const kmh = globalThis.engine.alive.telemetry?.kmh ?? 0
                btn.dispatchEvent(new PointerEvent('pointerup', { pointerId: 11, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true }))
                const released = btn.getAttribute('aria-pressed') === 'false'
                return { pressed, released, kmh: Math.round(kmh * 10) / 10 }
              })
              check(!!gasRes && gasRes.pressed && gasRes.released && gasRes.kmh > 3, `drive: holding Gas pedal accelerates cleanly (${JSON.stringify(gasRes)})`)
            }
            // (#140, the owner's fault: with #75's keys a drag up the left half of the picture drove the car as well as steering
            // it. Now it turns the head and never drives.)
            const lx = Math.round(vw * 0.25), ly = Math.round(vh * 0.35)
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: lx, y: ly, id: 21 }] })
            for (let i = 1; i <= 6; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: lx, y: ly - i * 12, id: 21 }] }); await page.waitForTimeout(40) }
            const dragged = await page.evaluate(() => globalThis.engine.alive.wheelDrive?.throttle ?? null)
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
            check(dragged === 0, `drive: a drag up the left half of the picture does not drive the car (throttle ${dragged})`)
            const radio = shown.keys.find(k => k.act === 'radio')
            await tap('radio')
            const tuner = page.locator('[data-panel="radio-tuner"]')
            check(!await tuner.isVisible(), 'a tap leaves the quick tuner closed')
            if (radio) {
              await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: radio.x, y: radio.y, id: 22 }] })
              const opened = await until(page, () => !!document.querySelector('[data-panel="radio-tuner"]:not([hidden])'), 2500)
              if (opened) {
                if (saveShots) await realmShot(page, join(shots, `default-tuner-${NAMED[size]}.png`))
                const clear = await tuner.evaluate(deck => {
                  const r = deck.getBoundingClientRect()
                  return [...document.querySelectorAll('#minimap, #where, [data-panel="drive-hud"], .drive-util .vx-button')].every(el => {
                    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return true
                    const o = el.getBoundingClientRect()
                    return r.right <= o.left || r.left >= o.right || r.top >= o.bottom || r.bottom <= o.top
                  })
                })
                check(clear, 'the held radio clears the live map, gauge and driving keys')
              }
              await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
              check(opened, 'holding Radio opens the quick tuner')
              if (await tuner.isVisible()) await page.keyboard.press('Escape')
            }
            // Cam goes round the views and never reaches the seat (five taps: the outside views and back to Close).
            let seated = false
            for (let i = 0; i < 5; i++) { await tap('cam', 150); seated ||= await page.evaluate(() => globalThis.engine.alive.inside) }
            check(!seated, 'drive: Cam never puts the eye in the seat')
          }
          await tap('leave')
        } else {
          if (scheme === 'drive') {
            // (#1332: driving on a desk the top corners are clear, and the tachometer is the car's own read-out.)
            check(shown.keys.length === 0 && !shown.card && !shown.servers && !shown.gear && !shown.phoneKey, `drive: on a desk the top corners are clear: no card, servers key, gear or phone key, and no keys (${JSON.stringify({ keys: shown.keys.length, card: shown.card, servers: shown.servers, gear: shown.gear, phone: shown.phoneKey })})`)
            check(shown.dial, 'drive: on a desk the tachometer is shown')
          } else {
            check(shown.keys.length === 0 && shown.card, `${scheme}: on a desk the card says the keys, and no keys are shown`)
            check(shown.servers, `${scheme}: the servers key is shown beside the card (measured against it above)`)
          }
          // (#255: no seat view on a desk either: V does nothing, and C goes round the outside views only.)
          await page.keyboard.press('KeyV'); await page.waitForTimeout(400)
          let seated = await page.evaluate(() => globalThis.engine.alive.inside)
          if (scheme === 'drive') for (let i = 0; i < 6; i++) { await page.keyboard.press('KeyC'); await page.waitForTimeout(150); seated ||= await page.evaluate(() => globalThis.engine.alive.inside) }
          const card = await page.evaluate(() => document.querySelector('#card')?.textContent ?? '')
          check(!seated && !/from the seat/.test(card), `${scheme}: V${scheme === 'drive' ? ' and C' : ''} never put the eye in the seat, and the card offers no seat (${seated ? 'seated' : 'behind'})`)
          await page.keyboard.press('KeyF')
        }
        const off = await until(page, () => !globalThis.engine.alive.riding, 3000)
        await until(page, () => [...document.querySelectorAll(matchMedia('(pointer: coarse)').matches ? '#realm .act :is(.use, .shoot)' : '#realm .held')].some((el) => el.checkVisibility({ visibilityProperty: true })), 1500)
        await page.waitForTimeout(120)
        const after = await page.evaluate(() => ({ choosing: globalThis.engine.playHud.choosing, ask: !!document.querySelector('#ask-row')?.checkVisibility({ visibilityProperty: true }), afoot: [...document.querySelectorAll(matchMedia('(pointer: coarse)').matches ? '#realm .act :is(.use, .shoot)' : '#realm .held')].some((el) => el.checkVisibility({ visibilityProperty: true })) }))
        check(off && !after.choosing && after.afoot && after.ask === !phone, `${scheme}: ${phone ? 'Get off' : 'F'} sets the body down, the wheel not opened, and the on-foot controls return (${JSON.stringify({ off, ...after })})`)
        await page.evaluate(() => { const e = globalThis.engine; for (const t of e.alive.things) if (t.alive) e.alive.vanish(t); document.querySelector('#realm .lobbies.stand-in')?.remove() })
      }
      if (mode === 'default') { await ride('drive'); await ride('hover'); await page.waitForTimeout(300) }
      if (rideOnly) {
        check(errors.length === 0, `no errors${errors.length ? `: ${errors.slice(0, 2).join(' | ')}` : ''}`)
        results[`${mode}-${size}`] = at
        await page.close()
        continue
      }
      // That the controls are there, where each way has them: a control missing meets nothing, and the measures above would pass.
      const seen = (sel) => page.evaluate((sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { on: el.checkVisibility({ visibilityProperty: true, opacityProperty: true }), left: r.left, right: r.right, top: r.top, bottom: r.bottom, wide: r.width, tall: r.height } }, sel)
      {
        const keyOf = await seen(phone ? '#realm .toolkey' : '#realm .held'), bank = await seen('#realm .tools')
        if (phone || wheel) check(!!keyOf?.on, `the tool's key is shown (${phone ? 'at the top' : 'in the corner'})`)
        if (!phone && mode === 'context') check(!!bank?.on && bank.tall > bank.wide && bank.right > 1280 - 40, 'the tools stand in a column at the right edge')
        // (#255: the bank's words were 8 px tall in a thin face, and Make covered its last key.) Each tool's words stand 12 px
        // or more from the top of their capitals to the foot of a g, and the bank's last key ends above Make.
        if (!phone && !wheel) {
          const b = await page.evaluate(() => {
            const bank = document.querySelector('#realm .tools'), make = document.querySelector('#ask-row')?.getBoundingClientRect(), ctx = document.createElement('canvas').getContext('2d')
            const labels = [...bank.querySelectorAll(':scope > label')], vx = parseFloat(getComputedStyle(bank).getPropertyValue('--vx')) || 4
            const tall = labels.map((l) => { const words = l.querySelector('.vx-label') ?? l; ctx.font = getComputedStyle(words).font; const m = ctx.measureText('Hg'); return Math.round((m.actualBoundingBoxAscent + m.actualBoundingBoxDescent) * 10) / 10 })
            const last = labels.at(-1)?.getBoundingClientRect()
            return { n: labels.length, tall: Math.min(...tall), face: getComputedStyle(labels[0]).fontFamily.split(',')[0], lastBottom: last && Math.round(last.bottom + vx), make: make && Math.round(make.top), seen: labels.every((l) => l.getBoundingClientRect().bottom <= innerHeight) }
          })
          check(b.n >= 13 && b.tall >= 12, `the tools' words are 12 px tall or more (${JSON.stringify(b)})`)
          check(!!b.make && b.lastBottom <= b.make - 4 && b.seen, `the tools' bank ends above Make, every tool seen (${JSON.stringify(b)})`)
        }
        // (The wheel has no bank; quiet's is put away only while the picture holds the pointer, which a check cannot take.)
        if (!phone && wheel) check(!bank?.on, 'the tools\' bank is put away')
        if (phone) {
          const shooterUi = await page.evaluate(() => {
            const box = (sel) => { const el = document.querySelector(sel); if (!el || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, wide: r.width, tall: r.height, live: el.hasAttribute('data-vx-live') } }
            return { use: box('#realm .act .use'), shoot: box('#realm .act .shoot'), reload: box('#realm .act .reload'), aim: box('#realm .act .aim') }
          })
          check(!shooterUi.use && !!shooterUi.shoot?.live && !!shooterUi.reload?.live && !!shooterUi.aim?.live && shooterUi.shoot.wide > shooterUi.reload.wide && shooterUi.shoot.left >= shooterUi.reload.right && shooterUi.shoot.top < shooterUi.reload.top && shooterUi.aim.bottom <= shooterUi.shoot.top, `weapon equipped: bigger Shoot right/higher of smaller Reload, Aim above Shoot, Use hidden (${JSON.stringify(shooterUi)})`)
          if (mode === 'default') {
            // Verify Aim zooms closer without sniper scope on 6.7 Pistol, and opens 2-stage scope on AWP.
            const fovBefore = await page.evaluate(() => globalThis.engine.shooter.telemetry.fovDeg ?? globalThis.engine.fov)
            const aimPt = [shooterUi.aim.left + shooterUi.aim.wide / 2, shooterUi.aim.top + shooterUi.aim.tall / 2]
            if (size === 'side') await page.evaluate(() => engine.input.turnBy(0, -engine.pose.pitch))
            await page.touchscreen.tap(aimPt[0], aimPt[1])
            await page.waitForFunction((b) => (globalThis.engine.shooter.telemetry.fovDeg ?? 999) < b - 10, fovBefore, { timeout: 2500 }).catch(() => {})
            const adsOn = await page.evaluate(() => ({ thirdPerson: engine.me.visible && !engine.me.scoped && engine.me.back > 0, ads: globalThis.engine.shooter.ads, scoped: document.documentElement.classList.contains('scoped'), fov: globalThis.engine.shooter.telemetry.fovDeg, zoomFactor: globalThis.engine.shooter.telemetry.zoomFactor }))
            check(adsOn.thirdPerson && adsOn.ads && !adsOn.scoped && adsOn.zoomFactor === 1.5 && adsOn.fov < fovBefore - 10, `weapon Aim keeps the player in view at 1.5× (base ${fovBefore.toFixed(1)} -> ${JSON.stringify(adsOn)})`)
            const shoulder = await measure(page, safe)
            const isPip = (box) => box.path === 'aim pip'
            check(shoulder.body && shoulder.boxes.filter(isPip).length === 4 && !shoulder.over.some(isPip), 'all four crosshair marks are visible and clear of the character')
            await page.touchscreen.tap(aimPt[0], aimPt[1])
            await page.waitForFunction(() => !globalThis.engine.shooter.ads, null, { timeout: 2500 }).catch(() => {})
            await page.evaluate(() => globalThis.engine.pickTool(4)) // AWP
            await page.waitForFunction(() => globalThis.engine.tool === 'AWP' && globalThis.engine.shooter.telemetry.hasScope, null, { timeout: 2500 }).catch(() => {})
            await page.touchscreen.tap(aimPt[0], aimPt[1])
            await page.waitForFunction(() => globalThis.engine.shooter.zoomStage === 1 && document.documentElement.classList.contains('scoped'), null, { timeout: 2500 }).catch(() => {})
            const awpOn = await page.evaluate(() => ({ zoomStage: globalThis.engine.shooter.zoomStage, scoped: document.documentElement.classList.contains('scoped') }))
            check(awpOn.zoomStage === 1 && awpOn.scoped, `AWP Aim opens 2.2x ADS scope (${JSON.stringify(awpOn)})`)
            // Switch to non-weapon tool (Charge) and confirm Use returns in the bottom-right corner.
            await page.evaluate(() => globalThis.engine.pickTool(8))
            await page.waitForFunction(() => globalThis.engine.tool === 'Charge' && !document.documentElement.classList.contains('shooter-hud'), null, { timeout: 2500 }).catch(() => {})
            const nonWeaponUse = await seen('#realm .act .use')
            check(!!nonWeaponUse?.on && Math.abs(nonWeaponUse.left - shooterUi.shoot.left) < 1 && Math.abs(nonWeaponUse.top - shooterUi.shoot.top) < 1, `non-weapon tool restores Use in the same thumb position (${JSON.stringify(nonWeaponUse)})`)
            await page.evaluate(() => globalThis.engine.pickTool(0))
            await page.waitForFunction(() => globalThis.engine.tool === '6.7 Pistol' && document.documentElement.classList.contains('shooter-hud'), null, { timeout: 2500 }).catch(() => {})
          }
        }
        // By touch, the keys are sized by the touch guidance (game-hud rule 16): 44 px a side or more to hit, and no larger
        // than a key needs (Use/Shoot 64, the others 48 tall). Main's wheel had Use at 84 and Jump and Fly at 76 by 52.
        if (phone) {
          const sized = await page.evaluate(() => Object.fromEntries(Object.entries({ use: '#realm .act .use', shoot: '#realm .act .shoot', reload: '#realm .act .reload', aim: '#realm .act .aim', up: '#realm .act .up', walks: '#realm .act .walks', tool: '#realm .toolkey', sky: '#realm .fold', credits: '#first .credits', wand: '[data-panel="wand-take"] button' }).map(([k, sel]) => { const el = document.querySelector(sel), r = el?.getBoundingClientRect(); return [k, r && el.checkVisibility() ? [Math.round(r.width), Math.round(r.height)] : null] })))
          const most = { use: [64, 64], shoot: [64, 64], reload: [48, 48], aim: [52, 52], up: [72, 48], walks: [72, 48], tool: [120, 48], sky: [80, 48], credits: [120, 48], wand: [120, 48] }
          const wrong = Object.entries(sized).filter(([k, b]) => b && (b[0] < 44 || b[1] < 44 || b[0] > most[k][0] || b[1] > most[k][1])).map(([k]) => k)
          check(wrong.length === 0 && (!!sized.use || !!sized.shoot) && !!sized.up && !sized.walks, `no Fly key, remaining keys are 44 px a side or more and no larger than they need${wrong.length ? `: not ${wrong.join(', ')}` : ''} (${Object.entries(sized).filter(([, b]) => b).map(([k, b]) => `${k} ${b.join('x')}`).join(', ')})`)
        }
        // The wand: with the wheel it is chosen among the tools and has no key of its own; else its key is a key of the kit
        // as the others are (main's was a dark pill of its own).
        const wandKey = await page.evaluate(() => { const el = document.querySelector('[data-panel="wand-take"] button'); return el && { styled: el.classList.contains('vx-button'), shown: el.checkVisibility(), words: el.textContent.trim() } })
        if (wheel) check(!!wandKey && !wandKey.shown, `with the wheel the wand has no key of its own (${JSON.stringify(wandKey)})`)
        else check(!!wandKey?.styled, `the wand's key is styled in the HUD (${JSON.stringify(wandKey)})`)
        // On desktop a brief [B] Fly cue appears beside the body; on mobile the Fly touch button is already on screen so no redundant floating banner clutters the center.
        const cueShown = await page.evaluate(() => { const c = document.querySelector('#realm .cue[data-cue="fly"]'); return !!c?.classList.contains('on') && c.checkVisibility({ visibilityProperty: true }) })
        if (phone) check(!cueShown, 'on mobile no redundant floating Fly banner clutters the center')
        else check(cueShown, 'on desktop the brief cue to fly is shown beside the body')
        // Credits stays on the first view and inside Settings rather than cluttering gameplay corners.
        const creditsInPlay = await page.evaluate(() => !!document.querySelector('#first .corner')?.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
        check(!creditsInPlay, 'Credits corner does not clutter active gameplay')
        // No Back key of its own over the picture (#75): Back to the view is in the Settings panel.
        check(await page.evaluate(() => !document.querySelector('#realm .home-key, #realm > button.home')), 'the gameplay HUD has no Back key of its own')
      }
      // The Make bar (#75): opened by its key, it goes away again by its × key, a press on the picture and Escape, each time
      // giving the keys back to the world (no line being typed on) and the keys of play shown again.
      if (wheel && phone) {
        check(!await page.locator('#ask-row').isVisible(), 'the Make bar stays off the mobile HUD')
      } else if (wheel) {
        const playing = () => page.evaluate((phone) => ({ open: !!document.querySelector('#ask')?.classList.contains('open'), typing: !globalThis.engine.input.live('moving'), keys: [...document.querySelectorAll(phone ? '#realm .act :is(.use, .shoot)' : '#realm .held')].some((el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })), trigger: !!document.querySelector('#ask-row')?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) }), phone)
        const press = async (x, y) => { if (phone) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y); await page.waitForTimeout(200) }
        const at = (sel) => page.evaluate((sel) => { const b = document.querySelector(sel)?.getBoundingClientRect(); return b && b.width ? [b.left + b.width / 2, b.top + b.height / 2] : null }, sel)
        const tool = await page.evaluate(() => globalThis.engine.tool)
        for (const how of ['×', 'a press on the picture', 'Escape']) {
          const k = await at('#ask-row')
          if (k) await press(...k)
          const opened = await playing()
          const close = await at('#ask-close')
          if (how === '×' && close) await press(...close)
          else if (how === 'Escape') { await page.keyboard.press('Escape'); await page.waitForTimeout(300) }
          else await press(vw / 2, vh * 0.3)
          const after = await playing(), still = await page.evaluate(() => ({ tool: globalThis.engine.tool, riding: !!globalThis.engine.alive.riding, choosing: globalThis.engine.playHud.choosing }))
          check(opened.open && opened.typing && (!phone || !opened.keys) && !!close && !after.open && !after.typing && after.keys && after.trigger && still.tool === tool && !still.riding && !still.choosing, `the Make bar opens and ${how} puts it away, the keys of play back (${JSON.stringify({ opened, after })})`)
          if (how === '×') await look('ask-closed', 'the Make bar put away')
        }
        if (!phone) await page.evaluate(() => document.exitPointerLock())
      }
      // Choosing a tool: E (by touch the tool's key) as a person would; the default has its bank.
      {
        const before = await page.evaluate(() => globalThis.engine.tool)
        if (phone) {
          const k = await page.evaluate(() => { const r = document.querySelector('#realm .toolkey')?.getBoundingClientRect(); return r && [r.left + r.width / 2, r.top + r.height / 2] })
          check(!!k, 'the tool\'s key is there to press')
          // (The tool key's face, by its words: the kit keeps them on the face as the cap goes down and comes up, kit
          // stage.js `label`. With the wheel the key is put away while it is open.)
          const face = () => page.evaluate(() => { const l = document.querySelector('#realm .toolkey .vx-label'); if (!l) return null; const m = new DOMMatrix(getComputedStyle(l).transform); return [m.m41, m.m42] })
          const apart = (a, b) => (a && b ? Math.hypot(a[0] - b[0], a[1] - b[1]) : null)
          if (k) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: k[0], y: k[1] }] }); await page.waitForTimeout(350) }
          // (context and quiet: the tap takes the next tool as the finger goes down, and a person lifts it. The picture is of
          // the key let go and come to rest, its face still over two reads 100 ms apart; the wheel is held open by the finger.)
          const pressed = wheel ? null : await face()
          if (k && !wheel) {
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
            let was = await face()
            for (let t = 0; t < 20; t++) { await page.waitForTimeout(100); const now = await face(); if (t >= 2 && apart(now, was) < 0.05) break; was = now }
          }
          if (wheel) await until(page, () => !document.querySelector('#realm .act .toolkey')?.checkVisibility({ visibilityProperty: true, opacityProperty: true }), 1200)
          await look('choose', wheel ? 'the tool\'s key down' : 'the next tool taken', wheel)
          const shot = wheel ? null : await face()
          if (wheel) await pie()
          if (k && wheel) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          // The next tool's key had come to rest when its picture was taken (#255): caught with the cap still down, "Big
          // charge" stood a few px off the Settings column above it. Its face does not move once it is left alone.
          if (!wheel) {
            await page.waitForTimeout(700)
            const still = await face(), moved = apart(shot, still)
            check(moved !== null && moved < 0.5, `the tool key had come to rest when the choose picture was taken (its face moved ${moved === null ? '?' : moved.toFixed(2)} px after; pressed it stood ${apart(pressed, still)?.toFixed(2)} px off, ${JSON.stringify({ pressed, shot, still })})`)
          }
        } else {
          await page.keyboard.down('Tab')
          if (wheel) await page.waitForFunction(() => globalThis.engine.playHud.choosing, null, { timeout: 5000 }).catch(() => {})
          await page.waitForTimeout(200)
          await look('choose', 'Tab held', wheel)
          if (wheel) await pie()
          // (Held on, the key repeats: a repeat is not another press, and the wheel stays open to aim.)
          if (wheel) {
            const focus = await page.evaluateHandle(() => document.activeElement)
            await page.keyboard.down('Tab')
            check(await focus.evaluate(el => el === document.activeElement), 'repeated Tab keeps keyboard focus in place')
            await focus.dispose()
            check(await page.evaluate(() => globalThis.engine.playHud.choosing), 'Tab held until it repeats keeps the wheel open')
          }
        }
        // (Read while Tab is still held: letting it go is a choice, below.)
        const after = await page.evaluate(() => { const all = [...document.querySelectorAll('#realm .wheel.had .slot')]; return { tool: globalThis.engine.wand?.held ? 'Wand' : globalThis.engine.tool, choosing: globalThis.engine.playHud.choosing, slots: all.filter((s) => s.checkVisibility()).length, expected: all.length } })
        if (!phone) await page.keyboard.up('Tab')
        if (wheel) check(after.choosing && after.expected === 8 && after.slots === after.expected, `the wheel is open with all its eight slots (${after.slots}/${after.expected} seen)`)
        else check(after.tool !== before, `the next tool is taken (${before} to ${after.tool})`)
        await page.waitForTimeout(200)
        // The ways to choose on a desk, each read back: let go of Tab after holding it, a tap (the quick swap), the arrows
        // and Enter, Q / E through a slot, the mouse, a number, Escape, a click, and a right click's pin.
        if (wheel && !phone) {
          const now = () => page.evaluate(() => ({ tool: globalThis.engine.wand?.held ? 'Wand' : globalThis.engine.tool, choosing: globalThis.engine.playHud.choosing }))
          /** Tab held down until the wheel is there (it comes only once it is held; on a slow machine a frame can hold it back). */
          const hold = async () => { await page.keyboard.down('Tab'); await page.waitForFunction(() => globalThis.engine.playHud.choosing, null, { timeout: 5000 }).catch(() => {}) }
          const held = await now()
          check(!held.choosing, `holding Tab and letting it go closes the wheel with a choice (${held.tool})`)
          // Tapping Tab toggles holster: puts the held tool away (Holstered), and tapping again draws it back.
          const frames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
          await page.evaluate(() => globalThis.engine.pickTool(3)); await frames()
          await page.keyboard.press('Tab'); await page.waitForTimeout(300)
          const holstered = await now()
          check(!holstered.choosing && holstered.tool === 'Holstered', `a tap of Tab holsters the held tool without opening the wheel (AK47 to ${holstered.tool})`)
          await page.keyboard.press('Tab'); await page.waitForTimeout(300)
          const unholstered = await now()
          check(!unholstered.choosing && unholstered.tool === 'AK47', `a second tap of Tab unholsters back to the tool held before (${unholstered.tool})`)
          await hold(); await page.keyboard.press('ArrowRight'); await page.keyboard.press('Enter'); await page.keyboard.up('Tab'); await page.waitForTimeout(150)
          const arrowed = await now()
          check(!arrowed.choosing && arrowed.tool !== unholstered.tool && !(await page.evaluate(() => ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName))), `held open, the arrow and Enter pick the next, not the line to ask on (${unholstered.tool} to ${arrowed.tool})`)
          const slot = (i) => page.evaluate((i) => { const el = document.querySelectorAll('#realm .wheel.had .slot')[i], r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, name: el.querySelector('.name').textContent.trim() } }, i)
          const n = await page.evaluate(() => document.querySelectorAll('#realm .wheel.had .slot').length)
          // Q / E go through a slot's tools in place: Sidearm I, the third slot (6.7 Pistol, Deagle .50, Laser), E once.
          await page.evaluate(() => globalThis.engine.pickTool(0)); await page.waitForTimeout(100)
          await hold()
          const pistols = await slot(2); await page.mouse.move(pistols.x + 40, pistols.y + 40); await page.mouse.move(pistols.x, pistols.y, { steps: 4 }); await page.waitForTimeout(150)
          await page.keyboard.press('KeyE'); await page.waitForTimeout(100)
          const cycled = await slot(2)
          await page.keyboard.up('Tab'); await page.waitForTimeout(150)
          check(pistols.name === '6.7 Pistol' && cycled.name === 'Deagle .50' && (await now()).tool === 'Deagle .50', `Q and E go through a slot in place, and letting go takes what it shows (${pistols.name} to ${cycled.name}, ${(await now()).tool} taken)`)
          // Held, the mouse over a wedge (the pointer free), let go: what it shows, three round from the one held.
          await page.evaluate(() => globalThis.engine.pickTool(0)); await page.waitForTimeout(100)
          await hold()
          const aimed = await slot(3 % n); await page.mouse.move(aimed.x, aimed.y, { steps: 4 }); await page.waitForTimeout(250)
          await page.keyboard.up('Tab'); await page.waitForTimeout(150)
          check((await now()).tool === aimed.name && !(await now()).choosing, `holding Tab, pointing at ${aimed.name} and letting go picks it (${(await now()).tool})`)
          // A right click on a wedge pins it.
          await hold()
          const pinned = await slot(1); await page.mouse.move(pinned.x, pinned.y, { steps: 4 }); await page.mouse.click(pinned.x, pinned.y, { button: 'right' }); await page.waitForTimeout(100)
          const dot = await page.evaluate(() => document.querySelectorAll('#realm .wheel.had .slot')[1].classList.contains('pinned'))
          await page.keyboard.press('Escape'); await page.keyboard.up('Tab'); await page.waitForTimeout(120)
          check(dot, `a right click pins ${pinned.name}`)
          await page.evaluate(() => { try { globalThis.engine.save.prefs.removeItem('vw.toolPins.v1') } catch { /* none */ } })
          // A number; Escape leaves it as it was; a click on a wedge.
          await hold(); await page.keyboard.press('Digit2'); await page.keyboard.up('Tab'); await page.waitForTimeout(120)
          const numbered = await now(), two = await slot(1)
          check(!numbered.choosing && numbered.tool === two.name, `2 picks ${two.name} (${numbered.tool})`)
          await hold(); await page.keyboard.press('ArrowRight'); await page.keyboard.press('Escape'); await page.keyboard.up('Tab'); await page.waitForTimeout(120)
          check(!(await now()).choosing && (await now()).tool === numbered.tool, 'Escape closes it with the tool as it was')
          await hold()
          const first = await slot(0); await page.mouse.click(first.x, first.y); await page.keyboard.up('Tab'); await page.waitForTimeout(150)
          check(!(await now()).choosing && (await now()).tool === first.name, `a click on ${first.name} picks it (${(await now()).tool})`)
          // The held key by the keyboard: Enter opens the wheel there, focus on a tool; the arrow and Enter pick; the focus comes back.
          await page.evaluate(() => document.querySelector('#realm .held').focus())
          await page.keyboard.press('Enter'); await page.waitForTimeout(120)
          const opened = await page.evaluate(() => ({ choosing: globalThis.engine.playHud.choosing, on: document.activeElement?.classList.contains('slot') }))
          await page.keyboard.press('ArrowRight'); await page.keyboard.press('Enter'); await page.waitForTimeout(150)
          const keyed = await page.evaluate(() => ({ choosing: globalThis.engine.playHud.choosing, tool: globalThis.engine.wand?.held ? 'Wand' : globalThis.engine.tool, back: document.activeElement?.classList.contains('held') }))
          check(opened.choosing && opened.on && !keyed.choosing && keyed.tool !== first.name && keyed.back, `Enter on the held key opens the wheel with the focus on a tool, the arrow and Enter pick (${keyed.tool}), and the focus comes back to the key`)
          // Space on the focused key is still the world's: it jumps, and does not open the wheel.
          await page.evaluate(() => document.querySelector('#realm .held').focus())
          await page.keyboard.press('Space')
          const jumped = await until(page, () => globalThis.engine.me.aloft, 1500)
          await page.waitForTimeout(150)
          check(jumped && !(await now()).choosing, `Space on the focused key jumps (${jumped}) and does not open the wheel`)
          await until(page, () => !globalThis.engine.me.aloft, 3000)
          await page.evaluate(() => document.activeElement?.blur())
          // On a desk that came in by no roof the sky's panel is open from the start: Tab still opens the wheel, and it stays.
          // (A few frames after the class is set: set and Tab held in one frame is the panel opening over the wheel, which closes it.)
          await page.evaluate(() => document.querySelector('#realm').classList.add('open')); await page.waitForTimeout(200)
          await hold(); await page.waitForTimeout(100)
          check((await now()).choosing, 'with the sky\'s panel already open, Tab opens the wheel and it stays open')
          await page.keyboard.press('Escape'); await page.keyboard.up('Tab')
          await page.evaluate(() => document.querySelector('#realm').classList.remove('open'))
          // While it is open the body stands: W held does not walk it.
          const at0 = await page.evaluate(() => globalThis.engine.me.feet?.at)
          await hold(); await page.keyboard.down('KeyW'); await page.waitForTimeout(700); await page.keyboard.up('KeyW')
          const at1 = await page.evaluate(() => globalThis.engine.me.feet?.at)
          check(at0 && at1 && Math.hypot(at1[0] - at0[0], at1[2] - at0[2]) < 2, `W held with the wheel open does not walk the body (${at0 && at1 ? (Math.hypot(at1[0] - at0[0], at1[2] - at0[2]) / 10).toFixed(2) : '?'} m)`)
          await page.keyboard.press('Escape'); await page.keyboard.up('Tab')
          // A tap of Tab while walking never opens the wheel, so the body keeps walking (an open wheel lets go of W).
          await page.keyboard.down('KeyW'); await page.waitForTimeout(200); await page.keyboard.press('Tab'); await page.waitForTimeout(300)
          const walking = await page.evaluate(() => ({ w: globalThis.engine.input.held('KeyW'), choosing: globalThis.engine.playHud.choosing }))
          await page.keyboard.up('KeyW')
          check(walking.w && !walking.choosing, `a tap of Tab while walking keeps W held and the wheel shut (${JSON.stringify(walking)})`)
        }
        // By touch (wheel): a slide from the tool's key onto a wedge picks where it is let go; a tap leaves it open for a tap
        // on a wedge, and a tap away from the disc puts it away as it was.
        if (wheel && phone) {
          const now = () => page.evaluate(() => ({ tool: globalThis.engine.wand?.held ? 'Wand' : globalThis.engine.tool, choosing: globalThis.engine.playHud.choosing }))
          const slot = (i) => page.evaluate((i) => { const el = document.querySelectorAll('#realm .wheel.had .slot')[i], r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, name: el.querySelector('.name').textContent.trim() } }, i)
          await page.evaluate(() => globalThis.engine.playHud.choose(false))
          const k = await page.evaluate(() => { const r = document.querySelector('#realm .toolkey').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] })
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: k[0], y: k[1] }] }); await page.waitForTimeout(150)
          const to = await slot(4)
          for (let i = 1; i <= 8; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: k[0] + ((to.x - k[0]) * i) / 8, y: k[1] + ((to.y - k[1]) * i) / 8 }] }); await page.waitForTimeout(30) }
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await page.waitForTimeout(200)
          // (Fists has no tool to name: it is the hands put away.)
          const slid = to.name === 'Unarmed' ? await page.evaluate(() => document.documentElement.classList.contains('holstered')) : (await now()).tool === to.name
          check(!(await now()).choosing && slid, `a slide onto ${to.name} and let go picks it (${(await now()).tool})`)
          await page.touchscreen.tap(k[0], k[1]); await page.waitForTimeout(200)
          const tapped = (await now()).choosing, six = await slot(5)
          await page.touchscreen.tap(six.x, six.y); await page.waitForTimeout(200)
          check(tapped && !(await now()).choosing && (await now()).tool === six.name, `a tap opens it and a tap on ${six.name} picks it (${(await now()).tool})`)
          // A tap away from the disc: in the bottom left corner, where the left thumb steers.
          await page.touchscreen.tap(k[0], k[1]); await page.waitForTimeout(200)
          const away = (await now()).choosing
          await page.touchscreen.tap(safe.left + 30, vh - safe.bottom - 30); await page.waitForTimeout(200)
          check(away && !(await now()).choosing && (await now()).tool === six.name, `a tap away from the disc puts it away as it was (${(await now()).tool})`)
        }
        // The wand is in the opt-in Experimental slot: enable Experimental, pick Wand, and verify choosing another tool puts it away.
        if (wheel) {
          await page.evaluate(() => globalThis.engine.playHud.choose(false))
          await page.evaluate(() => globalThis.engine.playHud.setExperimental(true))
          const pickAt = async (i) => {
            if (phone) {
              const k = await page.evaluate(() => { const r = document.querySelector('#realm .toolkey').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] })
              await page.touchscreen.tap(k[0], k[1]); await page.waitForTimeout(200)
              const at = await page.evaluate((i) => { const r = document.querySelectorAll('#realm .wheel.had .slot')[i].getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] }, i)
              await page.touchscreen.tap(at[0], at[1])
            } else if (i < 9) {
              await page.keyboard.down('Tab'); await page.waitForFunction(() => globalThis.engine.playHud.choosing, null, { timeout: 5000 }).catch(() => {}); await page.keyboard.press(`Digit${i + 1}`); await page.keyboard.up('Tab')
            } else {
              await page.keyboard.down('Tab'); await page.waitForFunction(() => globalThis.engine.playHud.choosing, null, { timeout: 5000 }).catch(() => {})
              const at = await page.evaluate((i) => { const r = document.querySelectorAll('#realm .wheel.had .slot')[i].getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] }, i)
              await page.mouse.click(at[0], at[1]); await page.keyboard.up('Tab')
            }
            await page.waitForTimeout(300)
          }
          // The wand shares the Fun slot, 8: its number takes the slot, and again goes on to the slot's next tool.
          for (let k = 0; k < 4 && !(await page.evaluate(() => globalThis.engine.wand.held)); k++) { await page.keyboard.press('Digit8'); await page.waitForTimeout(300) }
          const inHand = await page.evaluate(() => ({ held: globalThis.engine.wand.held, says: document.querySelector(matchMedia('(pointer: coarse)').matches ? '#realm .toolkey' : '#realm .held')?.textContent.trim() }))
          await look('wand', 'the wand in hand')
          const firstShown = await page.evaluate(() => document.querySelectorAll('#realm .wheel.had .slot')[0].querySelector('.name').textContent.trim())
          await pickAt(0)
          const away = await page.evaluate(() => ({ held: globalThis.engine.wand.held, tool: globalThis.engine.wand?.held ? 'Wand' : globalThis.engine.tool }))
          check(inHand.held && /Wand/.test(inHand.says) && !away.held && away.tool === firstShown, `the wand is chosen from the wheel (${inHand.says}), and choosing a tool puts it away (${away.tool})`)
          await page.evaluate(() => globalThis.engine.playHud.setExperimental(false))
        }
        await page.evaluate(() => globalThis.engine.playHud.choose(false))
      }
      // On a desk, in play: the picture holds the pointer (a click on it takes it, as sf-explore checks). What each way puts away then, and the wheel picked by the mouse's direction and by a click.
      if (!phone) {
        await page.mouse.move(640, 200); await page.mouse.click(640, 200); await page.waitForTimeout(400)
        const locked = await page.evaluate(() => globalThis.engine.input.locked)
        check(locked, 'a click on the picture takes the pointer')
        if (locked) {
          await page.waitForTimeout(350)
          if (mode === 'quiet') await until(page, () => !document.querySelector('#realm .tools')?.checkVisibility({ visibilityProperty: true, opacityProperty: true }), 1500)
          await look('play', 'in play, the pointer held')
          const shown = await page.evaluate(() => Object.fromEntries(Object.entries({ sky: '#realm .fold', ask: '#ask', held: '#realm .held', bank: '#realm .tools' }).map(([k, sel]) => [k, !!document.querySelector(sel)?.checkVisibility({ visibilityProperty: true, opacityProperty: true })])))
          if (wheel) check(!shown.sky && !shown.ask && shown.held, `in play secondary chrome and collapsed ask pill step away while the tool pill stays (${JSON.stringify(shown)})`)
          if (mode === 'quiet') check(!shown.sky && !shown.ask && !shown.bank, `in play everything is put away (${JSON.stringify(shown)})`)
          if (mode === 'context') check(shown.sky && shown.bank, `in play nothing hides itself (${JSON.stringify(shown)})`)
          if (wheel) {
            const tools = await page.evaluate(() => [...document.querySelectorAll('#realm .wheel.had .slot')].map((el) => el.querySelector('.name').textContent.trim()))
            const step = (Math.PI * 2) / tools.length
            const rightIdx = Math.floor(((Math.PI / 2 + step / 2) % (Math.PI * 2)) / step)
            // Held Tab, the mouse moved right: the wedge at 0 degrees on the ring; let go, what it shows is taken.
            await page.evaluate(() => globalThis.engine.pickTool(0)); await page.waitForTimeout(100)
            await page.keyboard.down('Tab'); await page.waitForFunction(() => globalThis.engine.playHud.choosing, null, { timeout: 5000 }).catch(() => {})
            await page.mouse.move(820, 200, { steps: 6 }); await page.waitForTimeout(150)
            await page.keyboard.up('Tab'); await page.waitForTimeout(150)
            const right = await page.evaluate(() => ({ tool: globalThis.engine.wand?.held ? 'Wand' : globalThis.engine.tool, choosing: globalThis.engine.playHud.choosing }))
            check(!right.choosing && right.tool === tools[rightIdx], `held Tab and the mouse moved right picks ${tools[rightIdx]} (${right.tool})`)
            // Held Tab, the mouse moved up, a click: the top wedge.
            await page.keyboard.down('Tab'); await page.waitForFunction(() => globalThis.engine.playHud.choosing, null, { timeout: 5000 }).catch(() => {})
            await page.mouse.move(820, 20, { steps: 6 }); await page.waitForTimeout(150)
            await page.mouse.down(); await page.mouse.up(); await page.keyboard.up('Tab'); await page.waitForTimeout(150)
            const up = await page.evaluate(() => ({ tool: globalThis.engine.wand?.held ? 'Wand' : globalThis.engine.tool, choosing: globalThis.engine.playHud.choosing }))
            check(!up.choosing && up.tool === tools[0], `held Tab, the mouse moved up and a click picks ${tools[0]} (${up.tool})`)
          }
          await page.evaluate(() => document.exitPointerLock()); await page.waitForTimeout(600)
          if (mode !== 'context') check(await page.waitForFunction(() => !!document.querySelector('#realm .fold')?.checkVisibility({ opacityProperty: true }), null, { timeout: 5000 }).then(() => true, () => false), 'the pointer let go, the corner controls come back')
        }
      }
      // A phone, mid-move: a thumb down on the body (the stick must not be drawn there), then in the corner.
      if (phone) {
        const b = await page.evaluate(() => globalThis.engine.playHud.body())
        // In the corner: the lowest place in the left half where the stick's well (62 px round the thumb) is clear of the body by 40 px, as it walks and bobs.
        const clear = await page.evaluate(({ safe }) => {
          const parts = globalThis.engine.playHud.parts(), r = 62, meets = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
          for (let y = innerHeight - safe.bottom - r; y > innerHeight / 3; y -= 8) for (let x = safe.left + r + 8; x < innerWidth / 2; x += 8) { const w = { left: x - r - 40, top: y - r - 40, right: x + r + 40, bottom: y + r + 40 }; if (!parts.some((p) => meets(w, p))) return [x, y] }
          return null
        }, { safe })
        check(!!clear, `there is room for the stick in the left half, clear of the body${clear ? ` (at ${clear.map(Math.round).join(', ')})` : ''}`)
        // And where the left thumb rests, low in the picture: main's eye, close behind the shoulder, left room only above the body (at 70, 348 of 844).
        check(!!clear && clear[1] >= vh * 0.6, `the body stands clear of where the left thumb rests: the stick has room in the lower part of the picture${clear ? ` (${Math.round((clear[1] / vh) * 100)}% down)` : ''}`)
        // (Clear of the body first: a thumb moving walks the body, and the place found was for where it stood.)
        for (const [name, x, y] of [['move', ...(clear ?? [80, 720])], ['move-body', (b.left + b.right) / 2, (b.top + b.bottom) / 2]]) {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
          // (Back, a walk: the roof's edge is a few metres ahead, and a fall is another picture.)
          for (let i = 1; i <= 6; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + i, y: y + i * 3 }] }); await page.waitForTimeout(40) }
          await page.waitForTimeout(250)
          await look(name, 'a thumb down and moving')
          if (name === 'move') check(await page.evaluate(() => (() => { const f = document.querySelector('#realm .float'); return !!f && f.classList.contains('on') && Number(getComputedStyle(f).opacity) > 0.9 })()), 'the stick is drawn under a thumb clear of the body')
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          await page.waitForTimeout(300)
        }
      }
      // Falling, then under the canopy: put high enough over the roof (+120 m) that even two 3x-DPR `fall` screenshots
      // and the canopy settle wait + screenshots never touch the street below before `canopy` is checked (#255).
      const up = () => page.evaluate(() => { const e = globalThis.engine, s = e.explore.stand; e.me.walk(false); Object.assign(e.pose, { x: s.x / 10 + 4, y: e.pose.y + 120, z: s.z / 10 + 2 }); e.me.walk(true) })
      await up()
      await until(page, () => globalThis.engine.me.aloft && globalThis.engine.me.feet, 10_000)
      await page.waitForTimeout(700)
      await look('fall', 'falling')
      {
        // (#255: by touch the cue read "[Chute] Parachute", the same thing twice.) The cue's key shows the key on a desk
        // and the Chute key's picture by touch, and it never says a word the cue then says again.
        const cue = await page.evaluate(() => {
          const el = document.querySelector('#realm .cue[data-cue="chute"]'), kbd = el?.querySelector('.vx-kbd')
          return el ? { on: el.classList.contains('on'), key: (kbd?.textContent ?? '').trim(), icon: !!kbd?.querySelector('svg'), named: kbd?.getAttribute('aria-label') ?? null, words: el.querySelector('.words')?.textContent?.trim() ?? '' } : null
        })
        const twice = !!cue && !!cue.key && cue.words.toLowerCase().includes(cue.key.toLowerCase())
        check(!!cue && cue.on && !twice && (phone ? cue.icon && !cue.key && !!cue.named : cue.key === 'Space'), `falling: the parachute cue says it once (${JSON.stringify(cue)})`)
      }
      if (phone) {
        const k = await page.evaluate(() => { const r = document.querySelector('#realm .act .up').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] })
        await page.touchscreen.tap(k[0], k[1])
      } else await page.keyboard.press('Space')
      await page.waitForTimeout(1400)
      const hung = await page.evaluate(() => {
        const e = globalThis.engine, f = e.me.feet
        const agl = f ? Math.round((f.at[1] / 10 - e.ground(f.at[0] / 10, f.at[2] / 10)) * 10) / 10 : null
        return { canopy: e.me.canopy, aloft: e.me.aloft, on: e.me.on, agl, inputTop: e.input.top, resetting: e.input.live('resetting') }
      })
      check(hung.canopy && hung.aloft && !hung.resetting, `the canopy opens in the air (${JSON.stringify(hung)})`)
      await look('canopy', 'under the canopy')
      // The Sky panel (the page with no switch), after the fall and the canopy (what the line hears is said over the picture a while): the line to say something to the city on, opened by its Say key (a phone
      // has no Enter or slash), and the graphics presets, kept in this browser.
      if (mode === 'default') {
        const press = async sel => {
          // A clipped settings control may move while the aperture scrolls.
          // Let the browser wait for hit-testing and stable layout before input.
          // Changing graphics presets warms pipelines for up to 15 seconds.
          // Wait for the actual busy state to clear before measuring the next key.
          await page.locator('#realm-sky[aria-busy="true"]').waitFor({ state: 'hidden', timeout: 17000 })
          const target = page.locator(sel)
          await target.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
          try {
            if (phone) await target.tap({ timeout: 8000 })
            else await target.click({ timeout: 8000 })
          } catch (error) {
            throw new Error(sel + ' ' + error.message.split('\n').slice(0, 13).join(' '))
          }
          await page.waitForTimeout(220)
          return true
        }
        const opened = await press('#realm .fold')
        await look('sky', 'the Sky panel open', true)
        if (phone && mode === 'default' && vw === 390 && vh === 844) {
          const geometry = await page.evaluate(() => {
            const rect = sel => document.querySelector(sel).getBoundingClientRect()
            const box = rect('#realm-sky'), aperture = rect('.esc-aperture')
            return [box.width / innerWidth, aperture.width / innerWidth,
              (box.left - (innerWidth - box.right)) / 2]
          })
          check(Math.abs(geometry[0] - .887) <= .01 && Math.abs(geometry[1] - .72) <= .01 && Math.abs(geometry[2]) <= 1,
            'portrait Settings case and aperture match the phone drawing, centred between the cheeks (' + geometry + ')')
        }
        if (!phone && mode === 'default' && vw === 1280 && vh === 720) {
          // Reference 44 and 45 have the same panel bounds in a 2000×1125
          // viewport. Reproject the live DOM boxes, allowing a CSS pixel for
          // browser snapping. Full native RGBA comparison is a separate gate.
          const layout = await page.evaluate(() => {
            const read = selector => {
              const r = document.querySelector(selector).getBoundingClientRect()
              return [r.left, r.top, r.width, r.height].map(v => v * 2000 / innerWidth)
            }
            const fields = [...document.querySelectorAll('#esc-pane-world > .esc-field')]
            return {
              mask: getComputedStyle(document.querySelector('.esc-panes')).maskImage,
              case: read('#realm-sky'), tab: read('#esc-tab-world'),
              selectedTravel: document.querySelector('#realm-sky').hasAttribute('data-vx-gpu')
                ? getComputedStyle(document.querySelector('#esc-tab-world')).transform : null,
              mode: read('#esc-pane-world .esc-field'), time: read('.esc-field.esc-tod'),
              weather: read('#esc-pane-world .esc-field:has(.weather)'), look: read('.esc-field.esc-look'),
              capture: read('#esc-pane-world .esc-field:has(.capture-row)'),
              end: document.querySelector('.esc-tod .esc-fader-scale span:last-child').textContent,
              fit: fields.every(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1),
            }
          })
          const reference = {
            case: [104, 167, 1792, 902], tab: [198, 336, 392, 86],
            mode: [667, 367, 382, 126], time: [1066, 367, 760, 126],
            weather: [667, 511, 553, 127], look: [667, 656, 1160, 126], capture: [1075, 800, 751, 126],
          }
          for (const [part, box] of Object.entries(reference)) {
            const diff = layout[part].map((v, i) => Math.round(v) - box[i])
            check(diff.every(d => Math.abs(d) <= 3), 'Settings ' + part + ' follows the desktop drawing (x,y,w,h offsets ' + diff + ')')
          }
          if (layout.selectedTravel !== null) check(layout.selectedTravel === 'none', 'latching a rendered tab leaves its socket in place')
          check(layout.mask === 'none', 'the complete World pane leaves the heading and final row at full contrast')
          check(layout.fit && layout.end === '24:00', 'world controls fit their wells and the 24-hour scale ends at 24:00')
        }
        const laid = await panelLaid(page)
        check(laid.parts.includes('acts') && (laid.parts.includes('world') || laid.parts.includes('gfx')) && laid.meet.length === 0 && laid.out.length === 0 && laid.bottom <= vh - safe.bottom + 0.5, `in play the Settings console opens cleanly (${laid.parts.join(', ')}), ${laid.controls} controls, none on another, bottom ${laid.bottom}/${vh - safe.bottom}${laid.meet.length ? `: ${laid.meet.join('; ')}` : ''}${laid.out.length ? `, outside: ${laid.out.join(', ')}` : ''}`)
        await press('#realm .sky #esc-tab-system')
        const sayVisible = await page.evaluate(() => !!document.querySelector('#realm .sky .say')?.checkVisibility())
        await press('#realm .sky #esc-tab-graphics')
        const laidGfx = await panelLaid(page)
        const keys = await page.evaluate((say) => ({
          say,
          setups: [...document.querySelectorAll('#realm .sky input[name=realm-setup]')].map((el) => el.value),
          autoText: document.querySelector('#realm .sky output.setup-auto')?.value ?? '',
          autoBtn: !!document.querySelector('#realm .sky button.auto-detect')?.checkVisibility(),
          togglesShown: !!document.querySelector('#realm .sky .gfx-toggles')?.checkVisibility(),
          setupText: document.querySelector('#realm .sky .gfx-setup')?.innerText ?? '',
        }), sayVisible)
        check(opened && keys.say && laidGfx.parts.includes('gfx') && laidGfx.meet.length === 0 && laidGfx.out.length === 0 && keys.setups.join() === 'min,med,high,ultra,custom' && keys.autoBtn && /^Auto \(/.test(keys.autoText) && !keys.togglesShown && !/fps/i.test(keys.setupText), `Preset is Min, Med, High, Ultra and Custom with Auto-detect, Custom hidden, Say in Audio & Sys, and no frame-rate number (${JSON.stringify(keys)})`)
        // Graphics features belong to Graphics Custom; Screen holds Dynamic resolution, Upscaling, Sharpness, Motion blur and FPS limit.
        await press('#realm .sky label:has(input[name=realm-setup][value=custom])')
        const customShown = await page.evaluate(() => ({
          toggles: [...document.querySelectorAll('#realm .sky input.gfx-feature')].map((el) => el.dataset.feature),
          fpsShown: !!document.querySelector('#realm .sky .fps-limit')?.checkVisibility(),
          autoShown: !!document.querySelector('#realm .sky label.res-auto')?.checkVisibility(),
        }))
        check(customShown.toggles.join() === 'shadows,mirrors,volumetrics,gi,fastShade' && !customShown.fpsShown && !customShown.autoShown, `Graphics Custom shows Graphics features and leaves Screen controls on Screen tab (${JSON.stringify(customShown)})`)
        // Toggling Shadows in Custom never changes resolution (scale or dynamic resolution state).
        await press('#realm .sky label:has(input[name=realm-setup][value=high])')
        const beforeCustom = await page.evaluate(() => ({ scale: globalThis.engine.scale, res: globalThis.engine.graphics.resolution }))
        await press('#realm .sky label:has(input[name=realm-setup][value=custom])')
        await press('#realm .sky .gfx-toggles label:has(input[data-feature=shadows])')
        const set = await page.evaluate(() => { const e = globalThis.engine; let kept = null; try { kept = globalThis.engine.save.prefs.getItem('village.graphics') } catch {} return { preset: e.graphics.preset, scale: e.scale, pinned: e.graphics.pinned, res: e.graphics.resolution, flags: e.flags, kept } })
        check(set.res.setup === 'custom' && set.scale === beforeCustom.scale && set.res.auto === beforeCustom.res.auto && (set.flags & 3) === 2, `Shadows toggled off in Custom leaves mirrors on and resolution untouched (${JSON.stringify(set)})`)
        await press('#realm .sky .gfx-toggles label:has(input[data-feature=shadows])')
        const shadowsBack = await page.evaluate(() => ({ res: globalThis.engine.graphics.resolution, scale: globalThis.engine.scale, flags: globalThis.engine.flags }))
        check(shadowsBack.res.setup === 'custom' && shadowsBack.scale === beforeCustom.scale && (shadowsBack.flags & 3) === 3, `Shadows toggled back on: mirrors + shadows back, resolution untouched (${JSON.stringify(shadowsBack)})`)
        // Screen tab: Dynamic resolution, Upscaling, Sharpness, Motion blur and FPS limit are always visible.
        await press('#realm .sky #esc-tab-screen')
        const screenShown = await page.evaluate(() => ({
          fpsShown: !!document.querySelector('#realm .sky .fps-limit')?.checkVisibility(),
          autoShown: !!document.querySelector('#realm .sky label.res-auto')?.checkVisibility(),
          upscaleShown: !!document.querySelector('#realm .sky .res-upscale')?.checkVisibility(),
          sharpShown: !!document.querySelector('#realm .sky .res-sharpness')?.checkVisibility(),
          blurShown: !!document.querySelector('#realm .sky .blur-amount')?.checkVisibility(),
        }))
        check(screenShown.fpsShown && screenShown.autoShown && screenShown.upscaleShown && screenShown.sharpShown && screenShown.blurShown, `Screen tab shows Dynamic resolution, Upscaling, Sharpness, Motion blur and FPS limit (${JSON.stringify(screenShown)})`)
        // Choosing a fixed scale above can already have turned dynamic resolution off.
        if (await page.evaluate(() => globalThis.engine.graphics.resolution.auto)) await press('#realm .sky label.res-auto')
        const dynOff = await page.evaluate(() => ({
          res: globalThis.engine.graphics.resolution,
          fpsShown: !!document.querySelector('#realm .sky .fps-limit')?.checkVisibility(),
          sliderShown: !!document.querySelector('#realm .sky .res-manual')?.checkVisibility(),
        }))
        check(!dynOff.res.auto && dynOff.fpsShown && dynOff.sliderShown, `Dynamic resolution Off keeps the FPS limit and shows the resolution slider (${JSON.stringify(dynOff)})`)
        await press('#realm .sky label.res-auto')
        const dynOn = await page.evaluate(() => ({
          res: globalThis.engine.graphics.resolution,
          fpsShown: !!document.querySelector('#realm .sky .fps-limit')?.checkVisibility(),
          sliderShown: !!document.querySelector('#realm .sky .res-manual')?.checkVisibility(),
          limits: [...document.querySelectorAll('#realm .sky input[name=realm-limit]')].map((el) => el.value),
        }))
        check(dynOn.res.auto && dynOn.fpsShown && !dynOn.sliderShown && dynOn.limits.join() === 'display,30,60,120', `Dynamic resolution On shows the FPS limit keys and hides the resolution slider (${JSON.stringify(dynOn)})`)
        const laidDyn = await panelLaid(page)
        check(laidDyn.meet.length === 0 && laidDyn.out.length === 0 && laidDyn.bottom <= vh - safe.bottom + 0.5, `Dynamic resolution On: Settings panel fits cleanly on Screen tab (${laidDyn.controls} controls, bottom ${laidDyn.bottom}/${vh - safe.bottom}${laidDyn.meet.length ? `, meet: ${laidDyn.meet.join('; ')}` : ''}${laidDyn.out.length ? `, outside: ${laidDyn.out.join(', ')}` : ''})`)
        await page.evaluate(() => { const el = document.querySelector('#realm .sky input.blur'); el.value = '40'; el.dispatchEvent(new Event('input', { bubbles: true })) })
        const blurSet = await page.evaluate(() => ({ strength: globalThis.engine.perf.motionBlur, setup: globalThis.engine.graphics.resolution.setup, rate: globalThis.engine.perf.rate, shown: document.querySelector('#realm .sky output.blur')?.value, kept: (() => { try { return globalThis.engine.save.prefs.getItem('vw.motionblur') } catch { return null } })(), checkboxes: [...document.querySelectorAll('#realm label')].filter((l) => /motion blur/i.test(l.textContent)).length }))
        check(blurSet.strength === 0.4 && blurSet.kept === '0.4' && blurSet.shown === '40%' && blurSet.setup === dynOn.res.setup && blurSet.checkboxes === 0, `Motion blur is one strength fader, kept, without altering Graphics preset (${JSON.stringify(blurSet)})`)
        await page.evaluate(() => { globalThis.engine.perf.motionBlur = 1 })
        await press('#realm .sky #esc-tab-graphics')
        await press('#realm .sky label:has(input[name=realm-setup][value=med])')
        const med = await page.evaluate(() => ({ res: globalThis.engine.graphics.resolution, preset: globalThis.engine.graphics.preset, togglesShown: !!document.querySelector('#realm .sky .gfx-toggles')?.checkVisibility() }))
        check(med.preset === 'med' && med.res.setup === 'med' && !med.res.autoDetected && !med.togglesShown, `Med applies live, clears Auto and hides Custom (${JSON.stringify(med)})`)
        await press('#realm .sky label:has(input[name=realm-setup][value=ultra])')
        await until(page, () => globalThis.engine.graphics.preset === 'ultra', 3000)
        const ultra = await page.evaluate(() => ({ preset: globalThis.engine.graphics.preset, gi: globalThis.engine.gi.enabled }))
        check(ultra.preset === 'ultra' && ultra.gi, `Ultra switches live with GI enabled (${JSON.stringify(ultra)})`)
        await press('#realm .sky label:has(input[name=realm-setup][value=min])')
        await until(page, () => globalThis.engine.graphics.preset === 'min', 3000)
        const min = await page.evaluate(() => ({ preset: globalThis.engine.graphics.preset, fastShade: globalThis.engine.graphics.features.fastShade, gi: globalThis.engine.gi.enabled }))
        check(min.preset === 'min' && min.fastShade && !min.gi, `Min switches live with fastShade on and GI off (${JSON.stringify(min)})`)
        await press('#realm .sky button.auto-detect')
        const autoBack = await page.evaluate(() => ({ preset: globalThis.engine.graphics.preset, autoDetected: globalThis.engine.graphics.autoDetected, detected: globalThis.engine.graphics.resolution.detected }))
        check(autoBack.autoDetected && autoBack.preset === autoBack.detected, `Auto-detect button restores detected tier ${autoBack.detected} (${JSON.stringify(autoBack)})`)
        // (Pinned again for the pictures that follow, as at the start.)
        await page.evaluate((s) => { globalThis.engine.scale = s; try { globalThis.engine.save.prefs.removeItem('village.resolution') } catch {} }, saveShots ? 0.75 : (phone ? 0.35 : 0.5))
        // Say: the line opens with the focus in it (a phone's keyboard comes up for that), stays, and takes what is typed.
        await press('#realm .sky #esc-tab-system')
        await press('#realm .sky .say')
        const line = await page.evaluate(() => { const f = document.querySelector('#realm .egg-line input'); return { open: !!f?.closest('.egg-line')?.checkVisibility(), focused: document.activeElement === f, folded: !document.querySelector('#realm .sky')?.checkVisibility() } })
        await look('say', 'the line to say something on')
        // (#255: where to type shows: a well at least half the card wide, with words in it until something is typed.)
        const typeHere = await page.evaluate(() => {
          const f = document.querySelector('#realm .egg-line input'), well = f?.closest('.vx-well'), card = f?.closest('.egg-line')
          if (!f || !card) return null
          const wr = (well ?? f).getBoundingClientRect(), cr = card.getBoundingClientRect(), bg = well && getComputedStyle(well).backgroundColor
          const fits = f.scrollWidth <= f.clientWidth + 1 && (() => { const c = document.createElement('canvas').getContext('2d'); const cs = getComputedStyle(f); c.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`; return c.measureText(f.placeholder).width <= f.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) + 1 })()
          return { fits, well: !!well?.checkVisibility(), drawn: !!well && (well.hasAttribute('data-vx-live') || !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(bg)), wide: Math.round(wr.width), card: Math.round(cr.width), prompt: !f.value && f.placeholder.trim().length > 0 }
        })
        check(!!typeHere && typeHere.well && typeHere.drawn && typeHere.prompt && typeHere.fits && typeHere.wide >= Math.min(160, typeHere.card * 0.5), `the Say line shows where to type: a drawn well ${typeHere?.wide}/${typeHere?.card} px wide with its whole prompt in it (${JSON.stringify(typeHere)})`)
        await page.keyboard.type('iddqd'); await page.keyboard.press('Enter'); await page.waitForTimeout(400)
        const heard = await page.evaluate(() => globalThis.engine.eggs.state)
        check(line.open && line.focused && (!phone || line.folded) && heard.shield && !heard.typing, `the Say key opens the line with the focus in it${phone ? ' and the panel folded' : ''}, and what is typed is heard (${JSON.stringify({ ...line, shield: heard.shield })})`)
        await page.evaluate(() => globalThis.engine.eggs.undo())
        if (!phone) await page.evaluate(() => globalThis.engine.realmControls.fold(true))
      }
      // Back to the view, by touch: from the Settings panel (the HUD has no key of its own for it, #75). One tap on the gear
      // and one on Back go back, and the first view has its credits key (the wheel had put it away in play, play-hud.ts `away`).
      if (mode === 'default' && phone) {
        const at = (sel) => page.evaluate((sel) => { const el = document.querySelector(sel); if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return r.width && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ? [r.left + r.width / 2, r.top + r.height / 2] : null }, sel)
        const gear = await at('#realm .fold')
        if (gear) { await page.touchscreen.tap(...gear); await page.waitForTimeout(500) }
        const key = await at('#realm .sky .home')
        check(!!key, 'by touch the Settings panel has Back to the view')
        if (key) {
          await page.touchscreen.tap(...key)
          const backed = await until(page, () => !globalThis.engine.first.engaged && document.documentElement.classList.contains('first') && globalThis.engine.explore.state !== 'leaving', 20_000)
          const after = await page.evaluate(() => ({ fold: !!document.querySelector('#realm .fold')?.checkVisibility({ visibilityProperty: true, opacityProperty: true }), state: globalThis.engine.explore.state }))
          check(backed && after.fold, `Back to the view in the panel goes back to the view, the settings key there (${JSON.stringify(after)})`)
        }
      }
      // Desktop E prompt vs tool wheel (#75): beside a stopped live traffic car, the prompt binds F (not E), avoids
      // overlapping the player's body, Tab opens the radial wheel, and disabling street life clears the cue.
      if (mode === 'default' && size === 'wide') {
        const reEnabled = await page.evaluate(async () => {
          const e = globalThis.engine, st = e.street
          if (!st || !globalThis.__stEnabledDesc) return { skipped: true }
          Object.defineProperty(st, 'enabled', globalThis.__stEnabledDesc)
          st.enabled = true
          // Move down to a street (Taylor St) and wait for a traffic car to stop beside the player (via triggerStuck).
          const x = 515900, z = 663000
          e.me.walk(false)
          Object.assign(e.pose, { x: x / 10, z: z / 10, y: e.ground(x / 10, z / 10) + 1.8, pitch: -0.08 })
          e.me.walk(true)
          for (let i = 0; i < 40 && !st.ready; i++) await new Promise((r) => setTimeout(r, 150))
          await new Promise((r) => setTimeout(r, 1200))
          const stuck = st.robotaxis.triggerStuck('intersection') || st.robotaxis.triggerStuck('narrow')
          if (!stuck) return { skipped: false, ok: false, why: 'no stopped traffic car spawned' }
          // Stand 1.8 m beside the stopped traffic car (closer than 2.8 m offer reach, on foot, facing it).
          const sx = stuck.x + Math.cos(stuck.heading + Math.PI / 2) * 18
          const sz = stuck.z + Math.sin(stuck.heading + Math.PI / 2) * 18
          e.me.walk(false)
          Object.assign(e.pose, { x: sx / 10, z: sz / 10, y: e.ground(sx / 10, sz / 10) + 1.8, yaw: Math.atan2(stuck.x - sx, -(stuck.z - sz)), pitch: -0.05 })
          e.me.walk(true)
          let offered = false
          for (let i = 0; i < 30 && !offered; i++) {
            await new Promise((r) => setTimeout(r, 100))
            offered = e.input.live('take') || e.input.live('beside')
          }
          return { skipped: false, ok: offered, floating: document.querySelectorAll('#over > #cues p').length }
        })
        if (!reEnabled.skipped) {
          check(reEnabled.ok && reEnabled.floating === 0, `beside a stopped traffic car and facing it, F takes it, with no label over the car (${JSON.stringify(reEnabled)})`)
          await page.keyboard.down('Tab')
          await page.waitForFunction(() => globalThis.engine.playHud.choosing, null, { timeout: 5000 }).catch(() => {})
          const afterE = await page.evaluate(() => ({ choosing: globalThis.engine.playHud.choosing, riding: !!globalThis.engine.alive.riding }))
          check(afterE.choosing && !afterE.riding, `beside a stopped traffic car, Tab opens the radial tool wheel (${JSON.stringify(afterE)})`)
          await page.keyboard.press('Escape'); await page.keyboard.up('Tab')
          await page.waitForTimeout(150)
          await page.evaluate(() => { globalThis.engine.street.enabled = false })
          await page.waitForTimeout(150)
          const afterDisable = await page.evaluate(() => globalThis.engine.input.live('take'))
          check(!afterDisable, `disabling street life takes back the offer of its car (F still bound: ${afterDisable})`)
        }
      }
        check(errors.length === 0, `no errors${errors.length ? `: ${errors.slice(0, 2).join(' | ')}` : ''}`)
        results[`${mode}-${size}`] = at
        await page.close()
      }
      // (#255) The old `?hud=classic` is gone: a page asked for it has the default HUD, the wheel, not the realm's bare keys.
      // And a preset + resolution setting chosen are there again when the page is opened again (once: a load is long), with
      // an address's ?shadows=0 kept over it — run at the end of `wide` so closing the reload never contends with `context`.
      const wantClassic = size === sizes[0]
      const wantPersist = size === 'wide' && modes.includes('default')
      if (wantClassic || wantPersist) {
        const page = await context.newPage()
        if (wantClassic) {
          console.log(`\n?hud=classic at ${size}`)
          await page.goto(`${site.url}/sf/index.html?hud=classic`)
          const up = await until(page, () => !!globalThis.engine?.playHud, 300_000)
          const got = up ? await page.evaluate(() => ({ mode: globalThis.engine.playHud.mode, html: document.documentElement.dataset.hud ?? null, realm: document.querySelector('div#realm')?.dataset.hud ?? null, wheel: !!document.querySelector('#realm .wheel') })) : null
          check(!!got && got.mode === 'wheel' && got.html === 'wheel' && got.realm === 'wheel' && got.wheel, `?hud=classic gives the default HUD, the wheel (${JSON.stringify(got)})`)
        }
        if (wantPersist) {
          if (!wantClassic) await page.goto(`${site.url}/sf/index.html`)
          await page.waitForFunction(() => globalThis.engine?.graphics, null, { timeout: 300_000 })
          await page.evaluate(() => { globalThis.engine.graphics.preset = 'high'; globalThis.engine.graphics.resolution = { auto: false, scale: 0.6 } })
          await page.goto(`${site.url}/sf/index.html?shadows=0`)
          await page.waitForFunction(() => globalThis.engine?.graphics, null, { timeout: 300_000 })
          const again = await page.evaluate(() => ({ preset: globalThis.engine.graphics.preset, scale: globalThis.engine.scale, res: globalThis.engine.graphics.resolution, flags: globalThis.engine.flags }))
          check(again.preset === 'high' && again.scale === 0.6 && !again.res.auto && (again.flags & 3) === 2, `opened again, the page has High and manual 0.6 resolution as chosen, and the address's ?shadows=0 over it (${JSON.stringify(again)})`)
          await page.evaluate(() => { globalThis.engine.graphics.preset = 'high'; globalThis.engine.graphics.resolution = { auto: true, target: 60 }; try { globalThis.engine.save.prefs.removeItem('village.graphics'); globalThis.engine.save.prefs.removeItem('village.resolution') } catch {} })
        }
        await page.close()
      }
      await context.close()
    } finally {
      await closeBrowser(si + 1 < sizes.length)
    }
  }
} catch (e) {
  console.log(`  FAIL ${e.message.split('\n')[0]}`)
  failures.push(e.message.split('\n')[0])
} finally {
  site.stop()
  release()
  await closeBrowser(false)
}
writeFileSync(join(shots, reduced ? 'results-less.json' : 'results.json'), JSON.stringify(results, null, 1))
if (said.length) console.log(`\nmeasured and said, not failed (the Sky panel open, a menu):\n${said.map((f) => `  - ${f}`).join('\n')}`)
console.log(failures.length ? `\nsf-hud: ${failures.length} failed\n${failures.map((f) => `  - ${f}`).join('\n')}` : '\nsf-hud: passed')
process.exit(failures.length ? 1 : 0)
