// The weapon wheel as a player meets it, in a real page with every weapon it has a bay for and no GPU (#2407).
//
// The owner's report: the rocket launcher and the best pistol stood behind another weapon in their bay, so by touch each
// took two openings of the wheel, and the display's words lay on its picture. So, on a desk and on three phones:
//   - the first page is the finished arsenal and nothing experimental, whole, with a bay for each;
//   - each of its weapons is taken by one number, one hold of Tab and a flick, or by touch one flick of the tool key;
//   - every picture and word is inside its own bay's glass, and the display's lines are inside it and clear of each other;
//   - Experimental adds a second page, turned to and back from the hub, and the wheel opens on the first again;
//   - on a desk the hub names what turns the page (#3317): the keys bound now, a pad's d-pad once a pad is used, nothing by
//     touch or with one page; each one it names turns the page with the wheel held, latched, and a bay pointed at, whatever
//     it or the wheel's own key is bound to; the emote wheel says the same of a bay with several emotes;
//   - on a phone with a pad or a keyboard the keys are clear of the page's name, and the room for a thumb stays 44 px;
//   - every LED is there at rest, and only the bay held and the bay marked are lit;
//   - in all seven enclosures a lit bay's name stands 4.5:1 off the glow behind it.
//
//   node engine/test/weapon-wheel.mjs [--shots <dir>] [--bg <picture>] [--finish <enclosure>]
import { chromium } from 'playwright'
import { mkdirSync, readFileSync } from 'node:fs'
import { ARSENAL, EXPERIMENTAL, FISTS } from '../page/weapon-roster.ts'
import { HARDWARE_OPTIONS } from '../kit/src/core/hardware-theme.js'
import { arg, serve } from './kit.mjs'

const shots = arg('shots', null), bg = arg('bg', null), finish = arg('finish', 'graphite-walnut')
if (shots) mkdirSync(shots, { recursive: true })
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// The tools the wheel has bays for, in an order that is not the bays'. (That each of the realm's own tools has one is
// games/voxels-world/test/ui-gates.mjs.)
const TOOLS = [...ARSENAL, ...EXPERIMENTAL].filter((t) => t !== FISTS && t !== 'Wand').reverse()

const HARNESS = `<!doctype html>
<html data-vx-enclosure="${finish}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #6f8496 ${bg ? 'url(/__bg__) center / cover' : ''}; } canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; opacity: 0; }</style></head>
<body><canvas id="c"></canvas><div id="minimap" hidden></div>
<script type="module">
  import { input } from '/page/input.ts'
  import { realmControls } from '/page/realm-ui.ts'
  import { playHud } from '/page/play-hud.ts'
  import { actions } from '/page/actions.ts'
  const controls = input(document.getElementById('c'), { phone: matchMedia('(pointer: coarse)').matches })
  const watchers = new Set(), tools = ${JSON.stringify(TOOLS)}
  let hour = 12, tool = 0
  const ui = realmControls({
    march: { sun: { angle: 0 }, day: 1, rain: 0, fog: 0, cloud: 0, sky: null }, controls, hour: () => hour, setHour: (h) => { hour = h }, east: () => 0,
    tools, tool: () => tool, pickTool: (i) => { tool = i }, reset: () => {}, watch: (fn) => watchers.add(fn),
  })
  const me = { canEmote: false, emote: () => true, on: true, walk() {}, aloft: false, canopy: false, jet: { on: false, stalled: 0 }, lift: null, feet: { at: [0, 0, 0], yaw: 0, speed: 0 }, figure: { at: [0, 0, 0], yaw: 0, eye: [0, 0, 0], unseen: true }, standOff: 0, back: 0 }
  const wand = { held: false }
  const hud = playHud({ ui, me, input: controls, project: () => null, fine: 1, tools, tool: () => tool, pickTool: (i) => { tool = i }, watch: (fn) => watchers.add(fn), engaged: () => true, wand, experimental: false, emotes: () => window.__said ?? [] })
  window.__hud = hud
  window.__bind = (id, code) => { const done = actions.rebind(id, code); if (!done.ok) throw new Error(done.reason) }
  window.__unbind = () => actions.reset()
  window.__emotes = (n) => { window.__said = Array.from({ length: n }, (_, i) => ({ name: \`e\${i}\`, label: \`Emote \${i}\` })); me.canEmote = n > 0; hud.emotes(n > 0) }
  // A standard pad: \`__pad(15)\` presses and lets go of button 15.
  const pad = { index: 0, connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })) }
  window.__pad = (button) => {
    if (!navigator.getGamepads?.()[0]) { navigator.getGamepads = () => [pad]; dispatchEvent(Object.assign(new Event('gamepadconnected'), { gamepad: pad })); controls.poll(0.016) }
    for (const down of [true, false]) { pad.buttons[button] = { pressed: down, value: Number(down) }; controls.poll(0.016) }
  }
  window.__tool = () => wand.held ? 'Wand' : tools[tool] ?? '${FISTS}'
  window.__take = (name) => { wand.held = false; tool = tools.indexOf(name) }
  window.__tick = () => { for (const fn of watchers) fn(16) }
  window.__shoot = (on) => hud.setShooter(on ? { weaponName: 'AK47', active: true, spreadRad: 0.002, moveSpeed: 0, accurateThreshold: 15.5, accurate: true, recoilPitchDeg: 0, recoilYawDeg: 0, mag: 28, magSize: 30, reserve: Infinity, reloading: false, hasScope: false, zoomStage: 0, zoomFactor: 1, ads: false, fovDeg: 70 } : null)
  setInterval(window.__tick, 16)
  document.documentElement.dataset.vxEnclosure = '${finish}'   // (over the player's own, which the controls put on)
  window.__ready = true
</script></body></html>`

/** What of the open wheel lies outside its glass, and which of the hub's lines lie on each other. */
const layout = (page) => page.evaluate(() => {
  const wheel = document.querySelector('#realm .wheel.had'), out = []
  const inside = (glass, x, y) => { const m = glass.getScreenCTM().inverse(), p = glass.ownerSVGElement.createSVGPoint(); p.x = x; p.y = y; return glass.isPointInFill(p.matrixTransform(m)) }
  const corners = (r) => [[r.left, r.top], [r.right, r.top], [r.left, r.bottom], [r.right, r.bottom]]
  // (A picture's own shapes, not its box: a slim rifle leaves most of its box empty.)
  const ink = (svg) => { const rs = [...svg.children].map((c) => c.getBoundingClientRect()); return { left: Math.min(...rs.map((r) => r.left)), top: Math.min(...rs.map((r) => r.top)), right: Math.max(...rs.map((r) => r.right)), bottom: Math.max(...rs.map((r) => r.bottom)) } }
  // (The names are capitals: the ink is the middle 0.7 of the line.)
  const capitals = (r) => ({ left: r.left, right: r.right, top: r.top + r.height * 0.15, bottom: r.bottom - r.height * 0.15 })
  const wedges = [...wheel.querySelectorAll('.wedge')]
  for (const [i, slot] of [...wheel.querySelectorAll('.slot')].entries()) {
    if (slot.classList.contains('empty')) continue
    const svg = slot.querySelector('svg'), tag = slot.querySelector('.tag'), name = slot.querySelector('.name')
    if (!svg) { out.push(`${slot.ariaLabel} has no picture`); continue }
    const pic = ink(svg), words = capitals(tag.getBoundingClientRect())
    if (!corners(pic).every(([x, y]) => inside(wedges[i], x, y))) out.push(`${slot.ariaLabel}: the picture leaves its bay`)
    if (!corners(words).every(([x, y]) => inside(wedges[i], x, y))) out.push(`${slot.ariaLabel}: the name leaves its bay (${corners(words).map(([x, y]) => inside(wedges[i], x, y) ? 'in' : 'out').join(' ')}, ${Math.round(words.right - words.left)} px)`)
    if (pic.bottom > words.top + 1) out.push(`${slot.ariaLabel}: the picture lies on the name`)
    if (name.scrollWidth > name.clientWidth + 1) out.push(`${slot.ariaLabel}: the name is cut short`)
  }
  const hole = wheel.querySelector('.hole')
  const caps = [...wheel.querySelectorAll('.middle .hub-cap')].filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect())
  const lines = ['.word', '.ammo', '.hub-ic svg', '.cat', '.var .of'].map((sel) => [sel, wheel.querySelector(`.middle ${sel}`)]).filter(([, el]) => el?.checkVisibility() && (el.tagName === 'svg' || el.textContent)).map(([sel, el]) => {
    if (el.tagName === 'svg') return [sel, ink(el)]
    const range = document.createRange(); range.selectNodeContents(el); return [sel, range.getBoundingClientRect()]
  }).sort((a, b) => a[1].top - b[1].top)
  for (const [k, [sel, r]] of lines.entries()) {
    if (!corners(r).every(([x, y]) => inside(hole, x, y))) out.push(`hub ${sel} leaves the display`)
    if (k && lines[k - 1][1].bottom > r.top + 1.5) out.push(`hub ${lines[k - 1][0]} lies on ${sel}`)
    for (const c of caps) if (c.left < r.right && r.left < c.right && c.top < r.bottom - r.height * 0.15 && r.top + r.height * 0.15 < c.bottom) out.push(`a key lies on hub ${sel}`)
  }
  for (const c of caps) if (!corners(c).every(([x, y]) => inside(hole, x, y))) out.push(`a key leaves the display (${corners(c).map(([x, y]) => inside(hole, x, y) ? 'in' : 'out').join(' ')}, ${Math.round(c.width)} px)`)
  return out
})
const state = (page) => page.evaluate(() => ({ open: window.__hud.choosing, tool: window.__tool() }))
/** The room each of the hub's arrows has for a thumb, and how far its key is from the page's name, in CSS px. */
const arrows = (page) => page.evaluate(() => {
  const bs = [...document.querySelectorAll('#realm .wheel.had .hub-arrow')], range = document.createRange()
  range.selectNodeContents(document.querySelector('#realm .wheel.had .of'))
  const name = range.getBoundingClientRect(), caps = bs.map((b) => b.querySelector('.hub-cap')?.getBoundingClientRect())
  return { rooms: bs.map((b) => { const r = b.getBoundingClientRect(); return [r.width, r.height] }), gaps: caps[0]?.width ? [name.left - caps[0].right, caps[1].left - name.right] : [] }
})
/** What the hub says turns the page, back and on: a key's legend, or the lit arm of a d-pad. */
const keys = (page, wheel = '.had') => page.evaluate((wheel) => [...document.querySelectorAll(`#realm .wheel${wheel} .hub-arrow`)].flatMap((b) => {
  const cap = b.querySelector('.hub-cap')
  if (!cap?.checkVisibility()) return []
  const arm = cap.querySelector('svg path:last-child')?.getBBox()
  return [arm ? (arm.x < 8 ? 'pad left' : 'pad right') : cap.textContent]
}), wheel)
const names = (page) => page.evaluate(() => [...document.querySelectorAll('#realm .wheel.had .slot:not(.empty) .name')].map((e) => e.textContent))
const lights = (page) => page.evaluate(() => { const w = document.querySelector('#realm .wheel.had'), at = (cls) => [...w.querySelectorAll('.led')].flatMap((e, i) => (e.classList.contains(cls) ? [i] : [])); return { all: w.querySelectorAll('.led').length, on: at('on'), mine: at('mine') } })
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const centre = (page, sel) => page.evaluate((sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] }, sel)

/** The least contrast of white on what is behind bay `i`'s name, that bay lit, over a white street. */
async function litContrast(page, i) {
  const clip = await page.evaluate((i) => {
    document.body.style.background = '#fff'
    const [x, y] = [0, 1].map((k) => { const p = document.querySelector('#realm .wheel.had .pie').getBoundingClientRect(), a = -Math.PI / 2 + i * Math.PI / 4; return k ? p.top + p.height / 2 + Math.sin(a) * p.height * 0.33 : p.left + p.width / 2 + Math.cos(a) * p.width * 0.33 })
    dispatchEvent(new PointerEvent('pointermove', { clientX: x + 30, clientY: y, pointerType: 'mouse' })); dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, pointerType: 'mouse' }))
    const name = document.querySelectorAll('#realm .wheel.had .slot .name')[i], r = name.getBoundingClientRect()
    for (const e of document.querySelectorAll('#realm .wheel.had .slot')) e.style.opacity = '0'
    return { x: r.left, y: r.top + r.height * 0.15, width: r.width, height: r.height * 0.7 }
  }, i)
  const png = (await page.screenshot({ clip })).toString('base64')
  return page.evaluate(async (png) => {
    for (const e of document.querySelectorAll('#realm .wheel.had .slot')) e.style.opacity = ''
    document.body.style.background = ''
    const img = new Image(); img.src = `data:image/png;base64,${png}`; await img.decode()
    const c = new OffscreenCanvas(img.width, img.height).getContext('2d'); c.drawImage(img, 0, 0)
    const d = c.getImageData(0, 0, img.width, img.height).data, lin = (v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
    let most = 0
    for (let k = 0; k < d.length; k += 4) most = Math.max(most, 0.2126 * lin(d[k]) + 0.7152 * lin(d[k + 1]) + 0.0722 * lin(d[k + 2]))
    return 1.05 / (most + 0.05)
  }, png)
}

const SCREENS = [
  { name: 'desk 1920 x 1080', width: 1920, height: 1080 },
  { name: 'desk 1280 x 720', width: 1280, height: 720 },
  { name: 'phone 390 x 844', width: 390, height: 844, phone: true, safe: { top: 47, right: 0, bottom: 34, left: 0 } },
  { name: 'phone 360 x 640', width: 360, height: 640, phone: true, safe: { top: 0, right: 0, bottom: 0, left: 0 } },
  { name: 'phone on its side 844 x 390', width: 844, height: 390, phone: true, safe: { top: 0, right: 47, bottom: 21, left: 47 } },
]
const server = await serve()
const browser = await chromium.launch({ headless: true })
try {
  for (const screen of SCREENS) {
    console.log(`\n${screen.name}`)
    const ctx = await browser.newContext({ viewport: { width: screen.width, height: screen.height }, ...(screen.phone ? { hasTouch: true, isMobile: true, deviceScaleFactor: 3 } : {}) })
    const page = await ctx.newPage(), cdp = await ctx.newCDPSession(page), errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    if (screen.safe) await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: screen.safe }).catch(() => null)
    await page.route('**/__wheel__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
    if (bg) await page.route('**/__bg__', (route) => route.fulfill({ status: 200, body: readFileSync(bg) }))
    await page.goto(`${server.url}/__wheel__?kit=plain`)
    await page.waitForFunction(() => window.__ready === true)
    // (A desk starts with the settings open.)
    if (await page.evaluate(() => document.getElementById('realm').classList.contains('open'))) await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.getElementById('realm').classList.contains('open'), null, { timeout: 5000 })
    const shot = async (what) => { if (shots) await page.screenshot({ path: `${shots}/${screen.width}x${screen.height}-${what}.png` }) }
    const open = (on) => page.evaluate((on) => window.__hud.choose(on), on)
    const finger = (type, at) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [{ x: at[0], y: at[1] }] : [] })

    await page.evaluate(() => { window.__take('AK47'); window.__shoot(true) })
    await page.waitForTimeout(80)
    await open(true)
    check(same(await names(page), [...ARSENAL]), `it opens on the arsenal, one weapon to a bay (${(await names(page)).join(', ')})`)
    let bad = await layout(page)
    check(bad.length === 0, `with a magazine shown, everything is inside its own glass${bad.length ? `: ${bad.join('; ')}` : ''}`)
    let l = await lights(page)
    check(l.all === 8 && same(l.on, [0]) && same(l.mine, [0]), `eight LEDs, and the one in hand lit (${JSON.stringify(l)})`)
    check(await page.evaluate(() => { const lens = (k) => getComputedStyle(document.querySelectorAll('#realm .wheel.had .led')[k]).stroke; return lens(0) !== lens(3) && [1, 2, 4, 5, 6, 7].every((k) => lens(k) === lens(3)) }), 'and lit in the frame it opens, with nothing left of what was held before')
    await shot('held')
    // Every bay marked in turn: the display is the thing that changes.
    for (let i = 0; i < 8; i++) {
      const [x, y] = await page.evaluate((i) => { const p = document.querySelector('#realm .wheel.had .pie').getBoundingClientRect(), a = -Math.PI / 2 + i * Math.PI / 4; return [p.left + p.width / 2 + Math.cos(a) * p.width * 0.33, p.top + p.height / 2 + Math.sin(a) * p.height * 0.33] }, i)
      if (screen.phone) await finger('touchStart', [x, y])
      else { await page.mouse.move(x + 6, y); await page.mouse.move(x, y, { steps: 3 }) }
      await page.waitForTimeout(30)
      bad = await layout(page); l = await lights(page)
      if (bad.length || !same(l.on, [i]) || !same(l.mine, [0])) check(false, `pointing at ${ARSENAL[i]}: ${bad.join('; ')} ${JSON.stringify(l)}`)
      if (i === 7) await shot('rocket')
      if (screen.phone) { await finger('touchCancel'); await page.waitForTimeout(10) }
    }
    check(true, 'every bay pointed at in turn')
    await open(false)

    // One gesture each, from bare hands.
    const wrong = []
    for (const [i, want] of ARSENAL.entries()) {
      if (want === FISTS) await page.evaluate(() => window.__take('AWP'))
      else await page.evaluate((f) => window.__take(f), FISTS)
      const a = -Math.PI / 2 + i * Math.PI / 4
      if (screen.phone) {
        // (A flick no longer than the room the key has to the screen's edge.)
        const [x, y] = await centre(page, '#realm .toolkey'), far = Math.min(48, screen.width - x - 3, screen.height - y - 3) / Math.max(Math.abs(Math.cos(a)), Math.abs(Math.sin(a)))
        await finger('touchStart', [x, y])
        for (const k of [0.4, 0.7, 1]) await finger('touchMove', [x + Math.cos(a) * far * k, y + Math.sin(a) * far * k])
        await finger('touchEnd'); await page.waitForTimeout(30)
      } else {
        await page.mouse.move(screen.width / 2, screen.height / 2)
        await page.keyboard.down('Tab')
        await page.waitForFunction(() => window.__hud.choosing, null, { timeout: 5000 })
        await page.mouse.move(screen.width / 2 + 1, screen.height / 2)
        await page.mouse.move(screen.width / 2 + Math.cos(a) * 260, screen.height / 2 + Math.sin(a) * 260, { steps: 4 })
        await page.keyboard.up('Tab')
      }
      const now = await state(page)
      if (now.open || now.tool !== want) wrong.push(`${want} gave ${now.tool}${now.open ? ', still open' : ''}`)
    }
    check(wrong.length === 0, `${screen.phone ? 'one flick of the tool key' : 'one hold and flick'} takes each of the eight${wrong.length ? `: ${wrong.join('; ')}` : ''}`)

    if (screen.phone) {
      const key = await centre(page, '#realm .toolkey')
      await page.evaluate(() => window.__take('AWP'))
      await finger('touchStart', key); await finger('touchMove', [key[0] - 40, key[1]]); await finger('touchMove', key); await finger('touchEnd')
      check(same(await state(page), { open: false, tool: 'AWP' }), 'a thumb brought back to the key changes nothing')
      await page.touchscreen.tap(...key); await page.waitForTimeout(60)
      const rocket = await centre(page, '#realm .wheel.had .slot:nth-of-type(8)').catch(() => null) ?? await centre(page, '#realm .wheel.had .slot[data-i="7"]')
      await page.touchscreen.tap(...rocket); await page.waitForTimeout(60)
      check(same(await state(page), { open: false, tool: 'Rocket' }), `a tap and a tap take the rocket (${(await state(page)).tool})`)
    } else {
      const byNumber = []
      for (const [i, want] of ARSENAL.entries()) { await page.evaluate((w) => window.__take(w === 'AWP' ? 'AK47' : 'AWP'), want); await page.keyboard.press(`Digit${i + 1}`); byNumber.push((await state(page)).tool) }
      check(same(byNumber, [...ARSENAL]), `1 to 8 take them without the wheel (${byNumber.join(', ')})`)
    }

    if (screen === SCREENS[0]) {
      await page.evaluate((f) => window.__take(f), FISTS)
      const faint = []
      for (const enclosure of HARDWARE_OPTIONS.enclosure) {
        await page.evaluate((e) => { document.documentElement.dataset.vxEnclosure = e }, enclosure)
        await open(true)
        const c = []
        for (let i = 0; i < 8; i++) c.push(await litContrast(page, i))
        await open(false)
        console.log(`       ${enclosure}: ${c.map((v) => v.toFixed(1)).join(' ')}`)
        if (Math.min(...c) < 4.5) faint.push(`${enclosure} ${Math.min(...c).toFixed(1)}`)
      }
      await page.evaluate((e) => { document.documentElement.dataset.vxEnclosure = e }, finish)
      check(faint.length === 0, `a lit bay's name is 4.5:1 off its glow in all seven enclosures${faint.length ? `: ${faint.join(', ')}` : ''}`)
    }

    // The second page.
    await page.evaluate(() => { window.__hud.setExperimental(true); window.__take('AK47') })
    await open(true)
    check(same(await names(page), [...ARSENAL]), 'with Experimental on, it still opens on the arsenal')
    bad = await layout(page)
    check(bad.length === 0, `the page's name fits the display too${bad.length ? `: ${bad.join('; ')}` : ''}`)
    await shot('arsenal-of-two')
    if (screen.phone) await page.touchscreen.tap(...await centre(page, '#realm .wheel.had .pie'))
    else await page.keyboard.press('KeyE')
    await page.waitForTimeout(60)
    check(same(await names(page), [...EXPERIMENTAL]), `${screen.phone ? 'a tap on the hub' : 'E'} turns to the experimental page (${(await names(page)).join(', ')})`)
    bad = await layout(page)
    check(bad.length === 0, `it fits its glass${bad.length ? `: ${bad.join('; ')}` : ''}`)
    l = await lights(page)
    check(l.on.length === 0 && l.mine.length === 0 && await page.evaluate(() => document.querySelector('#realm .wheel.had .word').textContent) === 'AK47', 'what is in hand is on the other page: no bay is lit, and the display still says it')
    await shot('experimental')
    if (screen.phone) await page.touchscreen.tap(...await centre(page, '#realm .wheel.had .pie'))
    else await page.keyboard.press('KeyQ')
    await page.waitForTimeout(40)
    check(same(await names(page), [...ARSENAL]), 'and back')
    await open(false)

    // What the hub says turns the page (#3317).
    if (screen.phone) {
      await page.touchscreen.tap(...await centre(page, '#realm .toolkey')); await page.waitForTimeout(60)
      check((await state(page)).open && same(await keys(page), []), `by touch the hub names no key (${await keys(page)})`)
      // (A pad, then a keyboard, with a touch screen.)
      const bare = await arrows(page)
      for (const [what, want, press] of [['pad', ['pad left', 'pad right'], () => page.evaluate(() => window.__pad(15))], ['keyboard', ['Q', 'E'], () => page.keyboard.press('KeyE')]]) {
        for (const at of ['one page', 'the other']) {
          await press(); await page.waitForTimeout(40)
          const now = await keys(page), off = await layout(page), a = await arrows(page)
          check(same(now, want) && off.length === 0 && a.gaps.every((g) => g >= 1), `with a ${what}, on ${at}: ${now.join(' and ') || 'no key'}, ${a.gaps.map((g) => g.toFixed(1)).join(' and ')} px clear of the name${off.length ? `: ${off.join('; ')}` : ''}`)
          check(a.rooms.every(([w, h], k) => w >= bare.rooms[k][0] - 0.1 && h >= bare.rooms[k][1] - 0.1) && bare.rooms.flat().every((v) => v >= 43.9), `and the room for a thumb is no smaller (${a.rooms.map((r) => r.map(Math.round).join(' x ')).join(', ')})`)
          await shot(`${what}-${at === 'one page' ? 'experimental' : 'arsenal'}`)
        }
      }
      await open(false)
    } else {
      const turned = async (press) => { const was = await names(page); await press(); await page.waitForTimeout(40); return !same(await names(page), was) }
      const says = async (want, what) => { await page.waitForTimeout(40); const now = await keys(page), off = await layout(page); check(same(now, want) && off.length === 0, `${what}: ${now.join(' and ') || 'no key'}${off.length ? `: ${off.join('; ')}` : ''}`) }
      const press = (code) => () => page.keyboard.press(code)
      await page.mouse.move(screen.width / 2, screen.height / 2)
      await page.keyboard.down('Tab')
      await page.waitForFunction(() => window.__hud.choosing, null, { timeout: 5000 })
      await says(['Q', 'E'], 'with the wheel held, the hub names the keys')
      check(await turned(press('KeyE')) && await turned(press('KeyQ')), 'and both turn the page')
      await page.mouse.move(screen.width / 2 + 1, screen.height / 2); await page.mouse.move(screen.width / 2 + 200, screen.height / 2, { steps: 4 })
      check(same((await lights(page)).on, [2]) && await turned(press('KeyQ')) && await turned(press('KeyE')), 'and with a bay pointed at')
      await page.keyboard.press('Escape'); await page.keyboard.up('Tab')

      // (A number and an arrow mean something else on the wheel: bound to the page, they are the page's.)
      for (const [back, on, legends] of [['KeyZ', 'KeyU', ['Z', 'U']], ['PageUp', 'PageDown', ['PgUp', 'PgDn']], ['Numpad4', 'ShiftRight', ['Num 4', 'R-Shift']], ['ArrowLeft', 'ArrowRight', ['←', '→']], ['Digit2', 'Digit3', ['2', '3']]]) {
        await page.evaluate(([back, on]) => { window.__unbind(); window.__bind('wand', back); window.__bind('interact', on) }, [back, on])
        await open(true)
        await says(legends, `bound to ${back} and ${on}`)
        if (back === 'PageUp') await shot('long-keys')
        const went = await turned(press(on))
        await says(legends, 'and on the experimental page')
        check(went && await turned(press(back)) && (await state(page)).open, 'and those turn it')
        if (back === 'KeyZ') check(!(await turned(press('KeyE'))) && !(await turned(press('KeyQ'))), 'and E and Q no longer do')
        await open(false)
      }
      await page.evaluate(() => window.__unbind())

      await page.evaluate(() => window.__pad(4)); await page.waitForTimeout(40)
      await says(['pad left', 'pad right'], 'opened by a pad')
      await shot('pad')
      check(await turned(() => page.evaluate(() => window.__pad(15))) && await turned(() => page.evaluate(() => window.__pad(14))), 'and the d-pad turns the page')
      await page.keyboard.press('ShiftLeft')
      await says(['Q', 'E'], 'a key pressed with the wheel still open')
      const pad = (button) => () => page.evaluate((b) => window.__pad(b), button)
      check(await turned(pad(15)), "and the pad's first press after it is a pad's: it turns the page")
      await says(['pad left', 'pad right'], 'and the hub says so')
      await open(false); await page.evaluate(() => window.__bind('toolWheel', 'ArrowRight'))
      await pad(4)(); await page.waitForTimeout(40)
      check(await turned(pad(15)) && await turned(pad(14)), "with the wheel's own key bound to an arrow, the d-pad still turns the page")
      await open(false); await page.keyboard.press('ShiftLeft')

      // Bound to Tab: the page turns, and the focus stays where it was, however long it is held.
      await page.evaluate(() => { window.__unbind(); window.__bind('interact', 'Tab') }); await open(true)
      const focused = () => page.evaluate(() => `${document.activeElement?.tagName}.${document.activeElement?.className}`), was = await focused()
      check(await turned(async () => { await page.keyboard.down('Tab'); await page.keyboard.down('Tab'); await page.keyboard.up('Tab') }) && await focused() === was, `bound to Tab it turns the page and leaves the focus (${was}, ${await focused()})`)
      await open(false)

      // What a reader is told.
      const told = () => page.evaluate(() => [...document.querySelectorAll('#realm .wheel.had .hub-arrow')].map((b) => [b.ariaLabel, b.getAttribute('aria-keyshortcuts'), [...b.children].every((e) => e.ariaHidden === 'true') && b.childElementCount === 2]))
      await page.evaluate(() => window.__unbind()); await open(true)
      const plain = await told(); await open(false)
      await page.evaluate(() => { window.__bind('wand', 'Numpad4'); window.__bind('interact', 'ArrowRight') }); await open(true)
      const odd = await told(); await open(false)
      check(same(plain, [['Previous page', 'Q', true], ['Next page', 'E', true]]) && same(odd, [['Previous page', null, true], ['Next page', null, true]]), `a reader hears the arrows' names, and a key only where its legend is its name (${JSON.stringify([plain, odd])})`)

      // One page: nothing to turn, so a number still picks its bay and an arrow still steps its own way.
      await page.evaluate(() => { window.__unbind(); window.__hud.setExperimental(false); window.__take('AK47'); window.__bind('interact', 'Digit3') }); await open(true)
      await says([], 'with one page')
      await page.keyboard.press('Digit3')
      const picked = await state(page)
      await page.evaluate(() => { window.__take('AK47'); window.__bind('interact', 'ArrowLeft') }); await open(true)
      await page.keyboard.press('ArrowLeft')
      const stepped = (await lights(page)).on
      check(same(picked, { open: false, tool: ARSENAL[2] }) && same(stepped, [7]), `and there Interact on 3 picks bay 3, and on the left arrow steps left (${JSON.stringify({ picked, stepped })})`)
      await open(false); await page.evaluate(() => { window.__unbind(); window.__hud.setExperimental(true) })

      // The emote wheel: ten emotes, so the first two bays hold two each.
      await page.mouse.move(screen.width / 2, screen.height / 2); await page.keyboard.press('ShiftLeft')
      await page.evaluate(() => { window.__bind('emotes', 'ArrowLeft'); window.__emotes(10) })
      const emote = () => page.evaluate(() => ({ open: window.__hud.emotesOpen, word: document.querySelector('#realm .wheel.emotes .word').textContent }))
      const r = screen.height * 0.25, to = async (i) => { const a = -Math.PI / 2 + i * Math.PI / 4; await page.mouse.move(screen.width / 2 + 1, screen.height / 2); await page.mouse.move(screen.width / 2 + Math.cos(a) * r, screen.height / 2 + Math.sin(a) * r, { steps: 4 }); await page.waitForTimeout(40) }
      await to(4); const single = await keys(page, '.emotes')
      await to(1); const several = await keys(page, '.emotes'), first = await emote()
      await page.keyboard.press('KeyE'); const second = await emote()
      check(same(single, []) && same(several, ['Q', 'E']) && first.word === 'Emote 1' && second.word === 'Emote 9', `on the emote wheel a bay with one shows no key, and one with two the keys that go through them (${JSON.stringify({ single, several, first, second })})`)
      await pad(14)()
      await page.waitForFunction(() => document.querySelector('#realm .wheel.emotes .hub-cap svg'), null, { timeout: 2000 }).catch(() => null)
      check(same(await emote(), { open: true, word: 'Emote 1' }) && same(await keys(page, '.emotes'), ['pad left', 'pad right']), `and with its own key bound to an arrow, the d-pad goes through them too (${JSON.stringify(await emote())})`)
      await page.evaluate(() => { window.__emotes(0); window.__unbind() })
    }
    await page.evaluate(() => { window.__take('Lightsaber'); window.__hud.setExperimental(false) })
    check(ARSENAL.includes((await state(page)).tool), `switched off, nothing experimental stays in hand (${(await state(page)).tool})`)
    check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`)
    await ctx.close()
  }
} finally {
  await browser.close()
  server.stop()
}
console.log(failures.length ? `\n${failures.length} failed` : '\nall passed')
process.exit(failures.length ? 1 : 0)
