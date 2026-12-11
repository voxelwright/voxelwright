// The race HUD over the realm's own (#704), at 1280 x 720 in the SF release: a race alone on Bay to Broadway (a
// sprint) and on Neon Alley Circuit (two laps), from the moment it starts, through the countdown, into the race. At each
// it measures, by the page's own boxes (kit parts with their voxels past the box, as sf-hud.mjs does):
//   - the free-roam controls card ("Car ▸ Controls", `#card`) is not seen at all, and nothing outside the race HUD meets
//     a race plate, nor one plate another (the lead's look found the card showing through the Position plate, and this
//     check the split plate under the corner map);
//   - on foot, Enter still opens the Make bar; F6 and Enter, pressed as a player presses them, open the Quick Race menu and start the race;
//   - what the top-left plate says, as the page lays it out (`innerText`): no LAP on a sprint, LAP 1/2 on the circuit,
//     and no POSITION with no one to be placed against;
//   - that the eye is over the start on every frame of the count, the circuit's too, started from the car the sprint
//     left, and again at GO after R from down the course;
//   - that only the race's plates, the corner map, Radio and Settings are seen in a race, and no plate is cut by the edge.
//   - the finish (#704, the lead's look at the finish card): taken through every gate, the card stands in the middle with its
//     solid under it (not at the corner of the picture), no race plate or stale arrow is left behind it, a notice is not
//     under a plate, a sprint has no "Best lap" and a circuit has it, and the keys R, N and F are named and in view;
//   - on foot in a race (a wreck puts the player out of the car), none of the hints of walking (Make, Tab, Charge) is seen.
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
/** What a race may leave over the picture besides its own HUD: the corner map (with the route), Radio, and the Settings gear (by touch only since #1332). */
const RACE_SHOWS = ['#minimap', '[data-panel="radio-trigger"]', '#realm > .fold']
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
    // (A lit card is drawn its shoulder, its transparent top border, below its box: voxelmorphism.css.)
    const drop = live && el.classList.contains('vx-card') ? parseFloat(cs.borderTopWidth) || 0 : 0
    return { left: b.left - lift - vx, top: b.top + drop - lift - vx, right: b.right + vx, bottom: b.bottom + drop + vx, width: b.width, height: b.height }
  }
  const name = (el) => el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}${el.classList.length ? `.${[...el.classList].join('.')}` : ''}`
  const hud = document.querySelector('.race-hud')
  const plates = hud ? [...hud.querySelectorAll('.plate')].filter((p) => visible(p) && !p.closest('.finish')).map((p) => ({ id: name(p), ...box(p) })) : []
  const seen = [], shown = new Map()
  for (const el of document.body.querySelectorAll('*')) {
    if (el === canvas || el.classList.contains('vx-canvas') || (hud && hud.contains(el)) || el.closest('[hidden]') || ['STYLE', 'SCRIPT', 'LINK', 'TEMPLATE'].includes(el.tagName)) continue
    if (!visible(el)) continue
    const r = box(el)
    if (r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh || r.width * r.height > vw * vh * 0.4) continue
    const cs = getComputedStyle(el)
    // (A box with nothing of its own to show is only where its children are.)
    const own = el.hasAttribute('data-vx-live') || ['CANVAS', 'IMG', 'svg'].includes(el.tagName) || [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) || cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || cs.backgroundImage !== 'none' || parseFloat(cs.borderTopWidth) > 0 || cs.boxShadow !== 'none'
    if (!own) continue
    seen.push({ id: name(el), ...r })
    // What it belongs to, as a player would name it: its panel, else its nearest id.
    const panel = el.closest('[data-panel]'), held = el.closest('[id]')
    // (The realm's own corner, realm-ui.ts, is one box of parts: each named by its own class, the gear `.fold`.)
    const part = held?.id === 'realm' ? [...held.children].find((c) => c.contains(el)) : null
    const owner = panel ? `[data-panel="${panel.dataset.panel}"]` : part ? `#realm > .${[...part.classList].find((c) => !c.startsWith('vx-')) ?? part.tagName.toLowerCase()}` : held ? `#${held.id}` : name(el)
    if (!shown.has(owner)) shown.set(owner, (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40))
  }
  const meets = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5
  const over = []
  for (const p of plates) for (const s of seen) if (meets(p, s)) over.push(`${s.id} under ${p.id}`)
  for (let i = 0; i < plates.length; i++) for (let j = i + 1; j < plates.length; j++) if (meets(plates[i], plates[j])) over.push(`${plates[i].id} on ${plates[j].id}`)
  // A plate cut by the picture's edge, by where its solid is drawn (the lead's look found the speed plate's bottom cut off).
  const cut = plates.filter((r) => r.left < 0 || r.top < 0 || r.right > vw || r.bottom > vh).map((r) => `${r.id} ${Math.round(r.left)},${Math.round(r.top)}-${Math.round(r.right)},${Math.round(r.bottom)}`)
  const card = document.querySelector('#card')
  const where = hud?.querySelector('.where')
  const f = globalThis.engine.features.get('racing')
  return { state: f?.state, plates: plates.map((p) => p.id), over, cut, shown: Object.fromEntries(shown), card: !!card && visible(card), cardText: card?.textContent.trim().slice(0, 30) ?? '', where: where && visible(where) ? where.innerText.replace(/\s+/g, ' ').trim() : '' }
})

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await context.newPage(), errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(`${site.url}/sf/index.html?scale=0.5`)
  const opened = await until(page, () => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore), 300_000)
  check(opened && !(await page.evaluate(() => document.documentElement?.dataset?.failed === '1')), 'the realm opened')
  // (Street life off and kept off: no traffic, no router, so the race is the player alone.)
  await page.evaluate(() => { const st = globalThis.engine.street; if (st) { st.enabled = false; Object.defineProperty(st, 'enabled', { get: () => false, set() {}, configurable: true }); st.macro.load = async () => 'off' } void globalThis.engine.explore.go() })
  check(await until(page, () => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 90_000), 'in the realm, on foot')

  // Enter is the Make bar's (hud.ts): the race once claimed it for its menu, and Enter stopped opening the bar here.
  await page.keyboard.press('Enter')
  const bar = await until(page, () => document.querySelector('#ask')?.classList.contains('open'), 5_000)
  check(bar, 'on foot, Enter opens the Make bar (the race claims no key of the page\'s)')
  await page.keyboard.press('Escape')
  await until(page, () => !document.querySelector('#ask')?.classList.contains('open'), 5_000)

  /** In a race only the race's plates, the corner map, Radio and Settings are seen, and no plate is cut by the edge. */
  const chrome = (when, m) => {
    const extra = Object.entries(m.shown).filter(([owner]) => !RACE_SHOWS.includes(owner))
    check(!extra.length, `${when}: no free-roam chrome is seen (${extra.length ? JSON.stringify(Object.fromEntries(extra)) : Object.keys(m.shown).join(', ')})`)
    check(!m.cut.length, `${when}: no race plate is cut by the picture's edge${m.cut.length ? ` (${m.cut.join('; ')})` : ''}`)
  }

  /** Takes the player through every gate of the race by the race's own reports (a finish that is not driven: the pilot drives that). */
  const finishRace = () => page.evaluate(() => {
    const f = globalThis.engine.features.get('racing'), race = f.race, c = race.course, gates = []
    for (let lap = 0; lap < c.laps; lap++) gates.push(...c.checkpoints, c.finish)
    for (const g of gates) for (let k = -2; k <= 2; k++) race.report('player', g.at[0] + k * 10, g.at[1], g.floorM)
    return race.phase
  })
  /** The finish card as a player sees it: its boxes, what is left of the race behind it, the notice. */
  const finishLook = (page) => page.evaluate(() => {
    const vis = (e) => !!e && e.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    const hud = document.querySelector('.race-hud'), card = hud.querySelector('.finish .card'), vw = innerWidth, vh = innerHeight
    const r = (e) => { const b = e.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height } }
    const cr = r(card), cv = card.querySelector(':scope > .vx-canvas'), cvr = cv && vis(cv) ? r(cv) : null
    const left = [...hud.querySelectorAll('.plate, .countdown')].filter((p) => !p.closest('.finish') && vis(p)).map((p) => `${p.className.split(' ').filter((c) => c !== 'plate' && !c.startsWith('vx-')).join('.')} "${p.innerText.replace(/\s+/g, ' ').trim().slice(0, 20)}"`)
    const best = [...card.querySelectorAll('dt')].find((d) => d.textContent === 'Best lap')
    const toast = [...document.querySelectorAll('body *')].find((e) => !e.closest('.race-hud') && !e.children.length && /new best time/i.test(e.textContent) && vis(e))
    const tr = toast ? r(toast) : null
    const meets = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
    const under = tr ? [...hud.querySelectorAll('.plate')].filter((p) => vis(p) && !p.closest('.finish')).filter((p) => meets(tr, r(p))).map((p) => p.className.split(' ')[2]) : []
    // The keys: every cap on the card, each inside its own button's box and in view, with no hint line and no text under the buttons.
    const kbd = [...card.querySelectorAll('.vx-kbd')].map((k) => { const b = k.closest('.vx-button'), kr = r(k), br = b && r(b); return { t: k.textContent, vis: vis(k), in: kr.left >= 0 && kr.right <= vw && kr.top >= 0 && kr.bottom <= vh, inButton: !!b && kr.left >= br.left && kr.right <= br.right && kr.top >= br.top && kr.bottom <= br.bottom, button: b?.innerText.replace(/\s+/g, ' ').trim() } })
    const buttons = [...card.querySelectorAll('.actions .vx-button')], lastBottom = Math.max(...buttons.map((b) => r(b).bottom))
    const text = card.innerText.replace(/\s+/g, ' ')
    return { card: cr, solid: cvr, vw, vh, left, hasBest: !!best && vis(best), toast: tr, under, kbd, text, hints: card.querySelectorAll('.hint').length, below: cr.bottom - lastBottom, words: ['Retry', 'Next Race', 'Free Roam'].map((w) => text.split(w).length - 1) }
  })
  const radio = page.locator('[data-panel="radio-trigger"] .rt-trig')
  const radioKey = radio.locator('.rt-trig-kbd')
  const finishCard = async (label, circuit) => {
    console.log(`\n${label}: the finish`)
    const phase = await finishRace()
    check(phase === 'finished' && await until(page, () => document.querySelector('.race-hud .finish')?.checkVisibility(), 10_000), `taken through every gate the player finishes, and the card is up (phase ${phase})`)
    await page.waitForTimeout(900)
    check(await radio.isVisible() && await radioKey.isHidden(), `${label}: Radio stays visible with its N cap hidden on the finish card`)
    const m = await finishLook(page)
    if (shots) writeFileSync(join(shots, `${label}-finish.png`), await page.screenshot())
    const cx = (m.card.left + m.card.right) / 2, cy = (m.card.top + m.card.bottom) / 2
    check(Math.abs(cx - m.vw / 2) <= 6 && Math.abs(cy - m.vh / 2) <= 60, `${label}: the card is in the middle of the picture (centre ${Math.round(cx)}, ${Math.round(cy)} of ${m.vw} x ${m.vh})`)
    // The kit draws the card's solid round its box (a few voxels of pad, its shoulder below): its middle is the card's, within 40 px, and it is no bigger than the card and its pad. At the corner of the picture it was the empty panel the lead's look found (hundreds of px off).
    const s = m.solid
    check(!s || (Math.abs((s.left + s.right) / 2 - cx) <= 40 && Math.abs((s.top + s.bottom) / 2 - cy) <= 40 && s.width < m.card.width + 120 && s.height < m.card.height + 120), `${label}: the card's solid is under the card, not elsewhere in the picture${s ? ` (card ${Math.round(m.card.left)},${Math.round(m.card.top)}, solid ${Math.round(s.left)},${Math.round(s.top)} ${Math.round(s.width)} x ${Math.round(s.height)})` : ' (no solid: the plain look)'}`)
    check(!m.left.length, `${label}: nothing of the race is left behind the card (${m.left.join('; ') || 'none'})`)
    check(!/\d+ (m|km|ft|mi)\b/.test(m.text), `${label}: no stale distance on the card`)
    check(m.hasBest === circuit, `${label}: ${circuit ? 'a circuit shows its best lap' : 'a sprint shows no best lap'} (card reads "${m.text.slice(0, 60)}")`)
    check(m.kbd.length === 3 && m.kbd.every((k) => k.vis && k.in && k.inButton), `${label}: R, N and F are named once each, a key cap inside its button and in view (${m.kbd.map((k) => `${k.t} in "${k.button}"`).join('; ')})`)
    check(!m.hints && m.words.every((n) => n === 1) && m.below <= 40, `${label}: no key hint is repeated under the buttons (hint lines ${m.hints}, each action named ${m.words.join('/')} times, ${Math.round(m.below)} px of card under the buttons)`)
    // "A new best time." (said when the time is a best and is kept): under no plate.
    check(!m.under.length, `${label}: the notice is not under a plate${m.toast ? ` (said at ${Math.round(m.toast.left)},${Math.round(m.toast.top)})` : ' (none said: not a new best)'}`)
    return m
  }

  const watch = async (label, course) => {
    console.log(`\n${label}`)
    // Every frame from the start until well into the race: the card and the plates are measured on each.
    await page.evaluate(async (course) => {
      const f = globalThis.engine.features.get('racing'), seen = (globalThis.__raceSeen = [])
      const courses = (await (await fetch(new URL('races/sf-courses.json', location.href))).json()).courses
      const starts = new Map(courses.map((c) => [c.id, c.start.at])), heads = new Map(courses.map((c) => [c.id, c.start.headingDeg]))
      const look = () => {
        const card = document.querySelector('#card'), id = f.config?.course.id, at = starts.get(id), p = globalThis.engine.pose
        // (How far the eye is from the start, metres, on a frame of the count.)
        const off = f.state === 'countdown' && at ? Math.round(Math.hypot(p.x - at[0], p.z - at[1])) : null
        // (Where the player's car stands on a frame of the count, against its slot: the street's grid's first where the race
        // has one (`grid`), else the course's own first slot, race-core `gridSlots`, 3.5 m left of the start facing the
        // start's heading. Metres, degrees.)
        let slotOff = null, slotTurn = null
        const car = globalThis.engine.alive?.riding, w = car && globalThis.engine.alive.where(car)
        if (f.state === 'countdown' && at && w) {
          const g = f.grid?.slots[0], hc = (heads.get(id) * Math.PI) / 180
          const h = g ? Math.atan2(Math.cos(g.heading), -Math.sin(g.heading)) : hc
          const sx = g ? g.x / 10 : at[0] - Math.cos(hc) * 3.5, sz = g ? g.z / 10 : at[1] - Math.sin(hc) * 3.5
          slotOff = Math.hypot(w.at[0] / 10 - sx, w.at[2] / 10 - sz)
          const d = Math.atan2(w.front[0], -w.front[2]) - h
          slotTurn = (Math.abs(Math.atan2(Math.sin(d), Math.cos(d))) * 180) / Math.PI
        }
        seen.push({ state: f.state, card: !!card?.checkVisibility({ visibilityProperty: true, opacityProperty: true }), off, slotOff, slotTurn })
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
    chrome('countdown', grid)
    if (shots) writeFileSync(join(shots, `${label}-countdown.png`), await page.screenshot())
    check(await until(page, () => globalThis.engine.features.get('racing').state === 'racing', 30_000), 'GO: racing')
    await page.keyboard.down('KeyW'); await page.waitForTimeout(3000); await page.keyboard.up('KeyW')
    const mid = await measure(page)
    if (shots) writeFileSync(join(shots, `${label}-racing.png`), await page.screenshot())
    const frames = await page.evaluate(() => globalThis.__raceSeen.filter((s) => s.state !== 'idle'))
    check(mid.state === 'racing' && mid.plates.length >= 2 && !mid.card && !mid.over.length, `racing: the controls card is not seen and nothing meets a race plate (${JSON.stringify({ plates: mid.plates, card: mid.card, over: mid.over })})`)
    chrome('racing', mid)
    // (#704, the lead's look at 2110 m: with no best run to compare against the split plate said "--" all race.)
    check(!mid.plates.some((p) => /split/.test(p)), `${label}: no split plate before there is a delta to show (${mid.plates.join(', ')})`)
    // The picture is over the start on every frame of the count. The circuit starts from the car the sprint left the
    // player in, and the eye rides with a car: before #704's fix the count ran 955 m away, over the sprint's end.
    const counted = frames.filter((s) => s.off !== null), far = Math.max(0, ...counted.map((s) => s.off))
    check(counted.length > 10 && far < 40, `the eye was over the start on every frame of the count (${counted.length} frames, at most ${far} m from it)`)
    // The player's car square on its slot on every frame of the count (#704: after a start on foot it sat at an angle
    // across the kerb; test/racing-grid.mjs holds the slot itself to the kerbs).
    const posed = frames.filter((s) => s.slotOff !== null), drift = Math.max(0, ...posed.map((s) => s.slotOff)), turn = Math.max(0, ...posed.map((s) => s.slotTurn))
    check(posed.length > 10 && drift < 1.5 && turn < 3, `the car stood square on its grid slot on every frame of the count (${posed.length} frames, at most ${drift.toFixed(2)} m off it and ${turn.toFixed(1)} degrees off its heading)`)
    check(frames.length > 10 && frames.every((s) => !s.card), `the card was not seen on any frame of the race from its start (${frames.filter((s) => s.card).length} of ${frames.length}, first in ${frames.find((s) => s.card)?.state ?? 'none'})`)
    return mid
  }

  const sprint = await watch('bay-to-broadway', null) ?? { where: 'not raced' }
  check(!/LAP/.test(sprint.where), `a sprint shows no lap (the top-left plate reads "${sprint.where}")`)
  check(!/POSITION/.test(sprint.where), `alone, no position (reads "${sprint.where}")`)
  // A restart from down the course: the car goes back on the grid (the same path as the start, from a car) before GO.
  const fromStart = () => page.evaluate(async () => {
    const f = globalThis.engine.features.get('racing'), p = globalThis.engine.pose
    const at = (await (await fetch(new URL('races/sf-courses.json', location.href))).json()).courses.find((c) => c.id === f.config.course.id).start.at
    return Math.round(Math.hypot(p.x - at[0], p.z - at[1]))
  })
  await page.keyboard.down('KeyW'); await page.waitForTimeout(3000); await page.keyboard.up('KeyW')
  const away = await fromStart()
  // While racing R puts the car back on the course (#704), and does not restart the race.
  await page.keyboard.press('KeyR')
  const reset = await until(page, () => globalThis.engine.features.get('racing').resets >= 1, 10_000)
  check(reset && await page.evaluate(() => globalThis.engine.features.get('racing').state === 'racing' && !!globalThis.engine.alive.riding), 'R while racing puts the car back on the course, still racing, still driving')
  // A wreck (a small blast at the car): "Wrecked!" stands top centre, and no plate of the race covers it (#704: the arrow
  // plate hid its top half). Then the car is put back, still racing.
  await until(page, () => globalThis.engine.features.get('racing').resets >= 1 && !globalThis.engine.features.get('racing').wrecked, 5_000)
  await page.evaluate(() => { const e = globalThis.engine, w = e.alive.where(e.alive.riding); e.replayEdit({ op: 'strike', at: [w.at[0], w.at[1], w.at[2]], radius: 6, spark: false }) })
  const said = await until(page, () => [...document.querySelectorAll('body *')].some((e) => !e.children.length && e.textContent === 'Wrecked!' && e.checkVisibility()), 5_000)
  if (shots) writeFileSync(join(shots, 'wrecked.png'), await page.screenshot())
  const wreckLook = await page.evaluate(() => {
    const vis = (e) => !!e && e.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    const r = (e) => e.getBoundingClientRect(), meets = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
    const note = [...document.querySelectorAll('body *')].find((e) => !e.children.length && e.textContent === 'Wrecked!' && vis(e))
    if (!note) return { note: null, under: [] }
    const nr = r(note)
    const under = [...document.querySelectorAll('.race-hud .plate')].filter((p) => vis(p) && meets(nr, r(p))).map((p) => p.className)
    return { note: { left: Math.round(nr.left), top: Math.round(nr.top), width: Math.round(nr.width), height: Math.round(nr.height) }, centre: Math.round(nr.left + nr.width / 2 - innerWidth / 2), under }
  })
  check(said && wreckLook.note && wreckLook.note.top < 120 && Math.abs(wreckLook.centre) < 40 && !wreckLook.under.length, `"Wrecked!" stands top centre, under no plate (${JSON.stringify(wreckLook)})`)
  check(await until(page, () => { const f = globalThis.engine.features.get('racing'); return f.resets >= 2 && f.state === 'racing' && !!globalThis.engine.alive.riding }, 10_000), 'after the wreck the car is put back on the course, still racing, still driving')
  await page.evaluate(() => globalThis.engine.features.get('racing').race.restart())
  const again = await until(page, () => globalThis.engine.features.get('racing').state === 'countdown', 10_000) && await until(page, () => globalThis.engine.features.get('racing').state === 'racing', 30_000)
  const back = await fromStart()
  check(again && away > 40 && back < 40, `a restart ${away} m down the course puts the car back on the grid, and at GO the eye is over the start (${back} m from it)`)
  const sprintCard = await finishCard('bay-to-broadway', false)
  check(!!sprintCard.toast, 'the first finish of a course says "A new best time."')
  // The sprint's best is kept now: R from the card runs it again, and at its first gate the split plate has a delta to read.
  await page.keyboard.press('KeyR')
  const second = await until(page, () => globalThis.engine.features.get('racing').state === 'countdown', 10_000) && await until(page, () => globalThis.engine.features.get('racing').state === 'racing', 30_000)
  check(await page.locator('.race-hud .finish').isHidden() && await radioKey.isVisible(), 'Retry closes the finish card and restores the Radio N cap')
  await page.evaluate(() => { const race = globalThis.engine.features.get('racing').race, g = race.course.checkpoints[0]; for (let k = -2; k <= 2; k++) race.report('player', g.at[0] + k * 10, g.at[1], g.floorM) })
  await page.waitForTimeout(600)
  const splitText = await page.evaluate(() => { const e = document.querySelector('.race-hud .split'); return e && e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ? e.innerText.replace(/\s+/g, ' ').trim() : '' })
  check(second && /^SPLIT [+-]?\d/.test(splitText), `a second run, past its first gate, shows the split plate with a delta (reads "${splitText}")`)
  await page.evaluate(() => globalThis.engine.features.get('racing').end())
  check(await page.evaluate(() => !document.documentElement.classList.contains('racing')), 'the race ended: the free-roam chrome is no longer hidden')

  // (The sprint's "A new best time." is up for 3 s: the circuit's count is measured once it has gone, not with it in the picture.)
  await until(page, () => !document.querySelector('#notices')?.textContent.trim(), 10_000)
  const circuit = await watch('neon-alley-circuit', { id: 'neon-alley-circuit', name: 'Neon Alley Circuit', laps: 2 })
  check(circuit?.where === 'LAP 1/2', `a circuit alone shows its lap and no position (reads "${circuit?.where}")`)
  await finishCard('neon-alley-circuit', true)
  // On foot with the HUD up (a wreck, or F, puts the player out of the car): none of the hints of walking is seen, so none
  // can be drawn under the speedometer (they stood there: the lead's look, "Make", "Tab", "Charge" over the speed plate).
  await page.keyboard.press('KeyF')
  const onFoot = await until(page, () => !globalThis.engine.alive?.riding, 15_000)
  await page.waitForTimeout(1500)
  const hints = await page.evaluate(() => [...document.querySelectorAll('#ask, #ask-row, #realm .held, #realm .act .walks, #realm .act .toolkey')]
    .filter((e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true })).map((e) => `${e.id ? `#${e.id}` : e.className.split(' ')[0]} "${e.textContent.trim().slice(0, 12)}"`))
  check(onFoot && !hints.length, `on foot with the race's HUD up, no hint of walking is seen (${onFoot ? hints.join('; ') || 'none' : 'the player did not get out'})`)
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
