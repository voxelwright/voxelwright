// The race HUD over the realm's own (#704), at 1280 x 720 in the SF release: a race alone on Bay to Broadway (a
// sprint) and on Neon Alley Circuit (two laps), from the moment it starts, through the countdown, into the race. At each
// it measures, by the page's own boxes (kit parts with their voxels past the box, as sf-hud.mjs does):
//   - the free-roam controls card ("Car ▸ Controls", `#card`) is not seen at all, and nothing outside the race HUD meets
//     a race plate, nor one plate another (the lead's look found the card showing through the Position plate, and this
//     check the split plate under the corner map);
//   - on foot, Enter still opens the Make bar; F6 and Enter, pressed as a player presses them, open the Quick Race menu and start the race;
//   - what the top-left plate says, as the page lays it out (`innerText`): no LAP on a sprint, LAP 1/2 on the circuit,
//     and no POSITION with no one to be placed against.
// Street life is off (no junction graph, so no rivals or police): the race is the player alone. Text and boxes, not
// pixels. Chrome with WebGPU; one GPU is shared, so it waits its turn.
//
//   node test/sf-race-hud.mjs [--no-build] [--dist dist-sf] [--shots ~/.village/engine/sf/race-hud]
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { arg, CHROME, has, here, launchChrome, quiet } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const dist = resolve(here, arg('dist', 'dist-sf')), shots = has('shots') ? arg('shots', join(homedir(), '.village', 'engine', 'sf', 'race-hud')) : null
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
if (shots) mkdirSync(shots, { recursive: true })
const site = await plain(dist, '127.0.0.1', 0)
const back = await quiet()
const browser = await launchChrome({ ...CHROME, headless: !has('headed') })
const stop = () => { back(); site.stop(); try { browser.process()?.kill('SIGKILL') } catch {} }
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { stop(); process.exit(1) })
const until = (page, what, ms = 60_000) => page.waitForFunction(what, null, { timeout: ms }).then(() => true, () => false)

/** The race's plates and everything else seen over the picture, as boxes; `#card`'s visibility; the top-left plate's words. */
const measure = (page) => page.evaluate(() => {
  const vw = innerWidth, vh = innerHeight
  const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0]
  const visible = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  const box = (el) => {
    const b = el.getBoundingClientRect()
    // (A kit part drawn in voxels stands up and to the left of its face by half its height, and a voxel past it all round.)
    const cv = el.hasAttribute('data-vx-live') ? el.querySelector(':scope > .vx-canvas') : null
    const live = !!cv && visible(cv), cs = getComputedStyle(el), vx = live ? parseFloat(cs.getPropertyValue('--vx')) || 4 : 0
    const lift = live ? (parseFloat(cs.getPropertyValue('--vx-face-z')) || 0) * 0.5 * vx : 0
    return { left: b.left - lift - vx, top: b.top - lift - vx, right: b.right + vx, bottom: b.bottom + vx, width: b.width, height: b.height }
  }
  const name = (el) => el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}${el.classList.length ? `.${[...el.classList].join('.')}` : ''}`
  const hud = document.querySelector('.race-hud')
  const plates = hud ? [...hud.querySelectorAll('.plate')].filter((p) => visible(p) && !p.closest('.finish')).map((p) => ({ id: name(p), ...box(p) })) : []
  const seen = []
  for (const el of document.body.querySelectorAll('*')) {
    if (el === canvas || el.classList.contains('vx-canvas') || (hud && hud.contains(el)) || el.closest('[hidden]') || ['STYLE', 'SCRIPT', 'LINK', 'TEMPLATE'].includes(el.tagName)) continue
    if (!visible(el)) continue
    const r = box(el)
    if (r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh || r.width * r.height > vw * vh * 0.4) continue
    const cs = getComputedStyle(el)
    // (A box with nothing of its own to show is only where its children are.)
    const own = el.hasAttribute('data-vx-live') || ['CANVAS', 'IMG', 'svg'].includes(el.tagName) || [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) || cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || cs.backgroundImage !== 'none' || parseFloat(cs.borderTopWidth) > 0 || cs.boxShadow !== 'none'
    if (own) seen.push({ id: name(el), ...r })
  }
  const meets = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5
  const over = []
  for (const p of plates) for (const s of seen) if (meets(p, s)) over.push(`${s.id} under ${p.id}`)
  for (let i = 0; i < plates.length; i++) for (let j = i + 1; j < plates.length; j++) if (meets(plates[i], plates[j])) over.push(`${plates[i].id} on ${plates[j].id}`)
  const card = document.querySelector('#card')
  const where = hud?.querySelector('.where')
  const f = globalThis.engine.features.get('racing')
  return { state: f?.state, plates: plates.map((p) => p.id), over, card: !!card && visible(card), cardText: card?.textContent.trim().slice(0, 30) ?? '', where: where && visible(where) ? where.innerText.replace(/\s+/g, ' ').trim() : '' }
})

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await context.newPage(), errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(`${site.url}/sf/index.html?scale=0.5`)
  const opened = await until(page, () => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore), 300_000)
  check(opened && !(await page.evaluate(() => document.documentElement?.dataset?.failed === '1')), 'the realm opened')
  // (Street life off and kept off: no traffic, no router, so the race is the player alone.)
  await page.evaluate(() => { const st = globalThis.engine.street; if (st) { st.enabled = false; Object.defineProperty(st, 'enabled', { get: () => false, set() {}, configurable: true }) } void globalThis.engine.explore.go() })
  check(await until(page, () => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 90_000), 'in the realm, on foot')

  // Enter is the Make bar's (hud.ts): the race once claimed it for its menu, and Enter stopped opening the bar here.
  await page.keyboard.press('Enter')
  const bar = await until(page, () => document.querySelector('#ask')?.classList.contains('open'), 5_000)
  check(bar, 'on foot, Enter opens the Make bar (the race claims no key of the page\'s)')
  await page.keyboard.press('Escape')
  await until(page, () => !document.querySelector('#ask')?.classList.contains('open'), 5_000)

  const watch = async (label, course) => {
    console.log(`\n${label}`)
    // Every frame from the start until well into the race: the card and the plates are measured on each.
    await page.evaluate((course) => {
      const f = globalThis.engine.features.get('racing'), seen = (globalThis.__raceSeen = [])
      const look = () => {
        const card = document.querySelector('#card')
        seen.push({ state: f.state, card: !!card?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) })
        if (seen.length < 1200) requestAnimationFrame(look)
      }
      if (course) void f.start({ ...f.config, course })
      requestAnimationFrame(look)
    }, course)
    // (Bay to Broadway as a player starts it, by the keyboard: F6 opens the Quick Race menu with the focus on its first
    // course, and Enter starts it. Before #704's fix the page gave no key to the focused dialog, and Enter did nothing.)
    if (!course) {
      await page.keyboard.press('F6')
      const open = await until(page, () => globalThis.engine.features.get('racing').menu?.isOpen, 20_000)
      const focus = await page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName.toLowerCase()}${a.className ? `.${String(a.className).split(' ')[0]}` : ''} "${(a.textContent ?? '').trim().slice(0, 20)}"` : 'none' })
      check(open, `F6 opens the Quick Race menu (focus on ${focus})`)
      await page.keyboard.press('Enter')
    }
    const counting = await until(page, () => globalThis.engine.features.get('racing').state === 'countdown', 90_000)
    check(counting, 'the race is on the grid, counting down')
    if (!counting) return null
    const grid = await measure(page)
    check(grid.state === 'countdown' && !grid.card && !grid.over.length, `countdown: the controls card is not seen and nothing meets a race plate (${JSON.stringify({ card: grid.card, over: grid.over })})`)
    if (shots) writeFileSync(join(shots, `${label}-countdown.png`), await page.screenshot())
    check(await until(page, () => globalThis.engine.features.get('racing').state === 'racing', 30_000), 'GO: racing')
    await page.keyboard.down('KeyW'); await page.waitForTimeout(3000); await page.keyboard.up('KeyW')
    const mid = await measure(page)
    if (shots) writeFileSync(join(shots, `${label}-racing.png`), await page.screenshot())
    const frames = await page.evaluate(() => globalThis.__raceSeen.filter((s) => s.state !== 'idle'))
    check(mid.state === 'racing' && mid.plates.length >= 2 && !mid.card && !mid.over.length, `racing: the controls card is not seen and nothing meets a race plate (${JSON.stringify({ plates: mid.plates, card: mid.card, over: mid.over })})`)
    check(frames.length > 10 && frames.every((s) => !s.card), `the card was not seen on any frame of the race from its start (${frames.filter((s) => s.card).length} of ${frames.length}, first in ${frames.find((s) => s.card)?.state ?? 'none'})`)
    return mid
  }

  const sprint = await watch('bay-to-broadway', null) ?? { where: 'not raced' }
  check(!/LAP/.test(sprint.where), `a sprint shows no lap (the top-left plate reads "${sprint.where}")`)
  check(!/POSITION/.test(sprint.where), `alone, no position (reads "${sprint.where}")`)
  await page.evaluate(() => globalThis.engine.features.get('racing').end())
  check(await page.evaluate(() => !document.documentElement.classList.contains('racing')), 'the race ended: the free-roam chrome is no longer hidden')

  const circuit = await watch('neon-alley-circuit', { id: 'neon-alley-circuit', name: 'Neon Alley Circuit', laps: 2 })
  check(circuit?.where === 'LAP 1/2', `a circuit alone shows its lap and no position (reads "${circuit?.where}")`)
  await page.evaluate(() => globalThis.engine.features.get('racing').end())
  check(!errors.length, `no page errors${errors.length ? ` (${errors.slice(0, 3).join(' | ')})` : ''}`)
} finally {
  await browser.close().catch(() => {})
  stop()
}
if (failures.length) {
  console.error(`\nsf-race-hud: ${failures.length} failed`)
  process.exit(1)
}
console.log('\nsf-race-hud: ok')
