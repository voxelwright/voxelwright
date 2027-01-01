// The Make bar, notices and questions of page/hud.ts under real events in headless Chrome (#384, #386, #387), with no GPU
// and no world: the page's own styles (page/index.html's) over the real module.
//   - what was typed into the Make bar (and its picture or link) stays when it is put away, and goes only once sent;
//   - starters that arrive while the bar is open are shown;
//   - notices are announced, and do not go by while the pointer rests on them;
//   - a question is a dialog a pad can steer, and takes the focus only when a press of the player's asked it;
//   - by touch, the open bar's keys and a question's answers are 44 px.
//
//   node test/hud-ui.mjs
import { fleetModels } from '../page/valet-models.ts'
import { deliveredSaid } from '../page/summon.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { here, serve } from './kit.mjs'
import { loaderMarkup } from '../sf/loading-page.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const page = readFileSync(join(here, 'page', 'index.html'), 'utf8')
const styles = [...page.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
const HARNESS = `<!doctype html>
<html data-hud><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>${styles}</style></head>
<body>
<canvas id="c" style="position:fixed;inset:0;width:100vw;height:100vh"></canvas>
<div id="hud">Starting</div>
<div id="tools"></div>
<button id="opener" type="button">Opener</button>
<script type="module">
  // A standard pad the page reads as the browser would give it.
  const pad = window.__pad = { index: 0, id: 'harness pad', connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })) }
  Object.defineProperty(navigator, 'getGamepads', { value: () => [pad], configurable: true })
  import { input } from '/page/input.ts'
  import { hud } from '/page/hud.ts'
  const controls = input(document.getElementById('c'))
  const padEv = new Event('gamepadconnected'); Object.defineProperty(padEv, 'gamepad', { value: pad }); dispatchEvent(padEv)
  controls.push({ name: 'moving', key: (code) => { if (code === 'Space') { window.__log.jumps++; return true } return false } })
  const over = hud(controls)
  const log = window.__log = { asked: [], answers: [], jumps: 0 }
  over.line.onask = (a) => { log.asked.push(a.wish ?? '') }
  window.__over = over
  window.__controls = controls
  // A question asked by a key press of the player's (Backspace, as main.ts's reset asks).
  addEventListener('keydown', (e) => { if (e.code === 'KeyQ' && !e.repeat) void over.choose('Put the world back?', ['Keep playing', 'Reset the world']).then((i) => log.answers.push(i)) })
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const open = async (options) => {
  const ctx = await browser.newContext(options)
  const p = await ctx.newPage()
  p.on('pageerror', (e) => errors.push(String(e)))
  await p.route('**/__hud-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await p.goto(`${server.url}/__hud-harness__`)
  await p.waitForFunction(() => window.__ready === true)
  return p
}
const errors = []
try {
  const p = await open({ viewport: { width: 1280, height: 720 } })
  const log = () => p.evaluate(() => ({ ...window.__log }))

  // (A press's activation lasts a few seconds, and loading the page counts as one: a question that comes by itself is
  // one asked after it has run out.)
  // ── A question that came by itself takes no focus (a Space meant for a jump is not an answer), and is a pad's dialog ──
  // (Asked from a timer once the activation of loading, and of `evaluate` itself, has run out.)
  await p.evaluate(() => { setTimeout(() => { window.__quiet = window.__over.choose('Your thing is ready, and something is in the way.', ['Clear it', 'Let it go']) }, 5500) })
  await p.waitForFunction(() => !!window.__quiet, null, { timeout: 10_000 })
  const quiet = await p.evaluate(async () => {
    const answer = window.__quiet
    await new Promise((r) => setTimeout(r, 50))
    const c = document.getElementById('choice')
    return { role: c.getAttribute('role'), pad: 'padAsk' in c.dataset && !('padMenu' in c.dataset), label: document.getElementById(c.getAttribute('aria-labelledby') ?? '')?.textContent, focus: document.activeElement?.tagName, answer: (await Promise.race([answer, new Promise((r) => setTimeout(() => r('open'), 30))])) }
  })
  check(quiet.role === 'alertdialog' && quiet.pad && /in the way/.test(quiet.label ?? '') && quiet.focus === 'BODY', `a question that came by itself: a dialog named by its words that waits for the pad's Menu (${quiet.role}, waiting ${quiet.pad}), and the focus stays where it was (${quiet.focus})`)
  // A pad: A and B stay play's (no answer unseen), Menu takes the question up, A answers it.
  const tap = (i) => p.evaluate((b) => { window.__pad.buttons[b] = { pressed: true, value: 1 }; window.__controls.poll(0.016); window.__pad.buttons[b] = { pressed: false, value: 0 }; window.__controls.poll(0.016) }, i)
  await tap(0); await tap(1)
  const padPlay = await p.evaluate(async () => ({ open: !document.getElementById('choice').hidden, jumps: window.__log.jumps, settled: await Promise.race([window.__quiet.then(() => true), new Promise((r) => setTimeout(() => r(false), 30))]) }))
  check(padPlay.open && !padPlay.settled && padPlay.jumps === 1, `with it up, a pad's A still jumps (${padPlay.jumps}) and B answers nothing (still open ${padPlay.open})`)
  await tap(9)
  const taken = await p.evaluate(() => [document.activeElement?.textContent ?? '', 'padMenu' in document.getElementById('choice').dataset])
  await tap(0)
  const padAnswer = await p.evaluate(() => Promise.race([window.__quiet, new Promise((r) => setTimeout(() => r('open'), 200))]))
  check(/Clear it/.test(taken[0]) && taken[1] && padAnswer === 0, `the pad's Menu takes it up (focus "${taken[0]}"), and A answers it (${padAnswer})`)
  const cleared = await p.evaluate(() => document.getElementById('choice').hidden && !('padMenu' in document.getElementById('choice').dataset) && !('padAsk' in document.getElementById('choice').dataset))
  check(cleared, `answered, it goes, and is no pad's menu any more (${cleared})`)

  // ── A question the player's key asked: its first answer has the focus, Enter takes it ──
  await p.keyboard.press('KeyQ')
  await p.waitForTimeout(50)
  const focused = await p.evaluate(() => document.activeElement?.closest('#choice') ? document.activeElement.textContent : null)
  await p.keyboard.press('Enter')
  await p.waitForTimeout(50)
  let l = await log()
  check(/Keep playing/.test(focused ?? '') && l.answers.at(-1) === 0, `a question a key asked: its first answer has the focus (${focused}), and Enter answers it (${l.answers.at(-1)})`)

  // ── The Make bar keeps what was typed when it is put away (#384) ──
  await p.keyboard.press('Enter')
  await p.keyboard.type('a red telephone box')
  await p.keyboard.press('Escape')
  const closed = await p.evaluate(() => !document.getElementById('ask').classList.contains('open'))
  await p.keyboard.press('Enter')
  let value = await p.evaluate(() => document.getElementById('line').value)
  check(closed && value === 'a red telephone box', `put away by Escape and opened again, the bar still holds what was typed ("${value}")`)
  await p.mouse.click(640, 200)
  await p.waitForTimeout(50)
  await p.keyboard.press('Enter')
  value = await p.evaluate(() => document.getElementById('line').value)
  check(value === 'a red telephone box', `put away by a press off it, too ("${value}")`)
  await p.keyboard.press('Enter')
  await p.waitForTimeout(50)
  l = await log()
  await p.keyboard.press('Enter')
  value = await p.evaluate(() => document.getElementById('line').value)
  check(l.asked.at(-1) === 'a red telephone box' && value === '', `sent, it is asked for ("${l.asked.at(-1)}") and the next bar starts empty ("${value}")`)
  await p.keyboard.press('Escape')

  // ── Enter submitting the Make bar when `onask` opens a question in the same microtask must NOT auto-click option 0 (#431) ──
  await p.evaluate(() => {
    const prev = window.__over.line.onask
    window.__prevOnask = prev
    window.__syncChoice = null
    window.__over.line.onask = (a) => {
      prev?.(a)
      window.__syncChoice = Promise.resolve().then(() => window.__over.choose('Connect your own AI?', ['Connect your AI', 'Not now']))
    }
  })
  await p.keyboard.press('Enter')
  await p.keyboard.type('a brass lantern')
  await p.keyboard.press('Enter')
  await p.waitForTimeout(80)
  const syncOffer = await p.evaluate(async () => ({
    open: !document.getElementById('choice').hidden,
    focused: document.activeElement?.closest('#choice') ? document.activeElement.textContent : null,
    settled: await Promise.race([window.__syncChoice.then((v) => v), new Promise((r) => setTimeout(() => r('open'), 40))]),
  }))
  check(syncOffer.open && syncOffer.settled === 'open' && /Connect your AI/.test(syncOffer.focused ?? ''), `Enter submitting the Make bar into a microtask question leaves it open without auto-clicking option 0 (${JSON.stringify(syncOffer)})`)
  await p.keyboard.press('Digit2')
  const syncPicked = await p.evaluate(() => Promise.race([window.__syncChoice, new Promise((r) => setTimeout(() => r('timeout'), 1000))]))
  check(syncPicked === 1, `Digit2 then declines the microtask question cleanly (${syncPicked})`)
  await p.evaluate(() => { window.__over.line.onask = window.__prevOnask })

  // ── Starters that come while the bar is open are shown (#386) ──
  await p.keyboard.press('Enter')
  await p.evaluate(() => { window.__over.line.starters = ['a fountain', 'a park bench'] })
  const starters = await p.evaluate(() => [...document.querySelectorAll('#starters:not([hidden]) button')].map((b) => b.textContent))
  check(starters.length === 2, `starters that arrive with the bar open are drawn (${starters.join(', ') || 'none'})`)
  await p.keyboard.press('Escape')

  // ── Notices are announced, and stay while the pointer rests on them (#384) ──
  const live = await p.evaluate(() => [document.getElementById('notices').getAttribute('role'), document.getElementById('notices').getAttribute('aria-live')])
  check(live[0] === 'status' && live[1] === 'polite', `notices are a polite status (${live.join(', ')})`)
  await p.evaluate(() => window.__over.notice('The helper is not answering', 600))
  const box = await p.evaluate(() => { const r = document.querySelector('#notices p').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })
  await p.mouse.move(box.x, box.y)
  await p.waitForTimeout(1000)
  const stayed = await p.evaluate(() => document.querySelectorAll('#notices p').length)
  await p.mouse.move(5, 700)
  await p.waitForTimeout(1000)
  const gone = await p.evaluate(() => document.querySelectorAll('#notices p').length)
  check(stayed === 1 && gone === 0, `a 0.6 s notice under the pointer is still there after 1 s (${stayed}), and goes once the pointer leaves (${gone})`)
  // ── A notice that yields (#3216, the car by valet) is there only while no other is, and only for its own time ──
  const shown = () => p.evaluate(() => [...document.querySelectorAll('#notices p:not([data-exiting="1"])')].map((n) => n.textContent).join(' | '))
  const line = [], see = async (ms = 0) => { if (ms) await p.waitForTimeout(ms); line.push(await shown()) }
  await p.evaluate(() => { window.__car = window.__over.notice('Your car is behind you', 2600, undefined, { yields: true }) })
  await see()
  await p.evaluate(() => window.__car.say('Your car is on your left'))
  await see()
  await p.evaluate(() => window.__over.notice('The police are after you', 600))
  await see()
  await p.evaluate(() => window.__car.say('Your car is ahead of you'))
  await see()
  await see(900)
  check(line.join(' / ') === 'Your car is behind you / Your car is on your left / The police are after you / The police are after you / Your car is ahead of you', `another notice takes the place of one that yields, which comes back with its newest words (${line.join(' / ')})`)
  line.length = 0
  await p.evaluate(() => window.__over.notice('Mission failed', 2400))
  await see(1900)
  await see(900)
  check(line.join(' / ') === 'Mission failed / ', `its time runs on meanwhile: over while another is up, it does not come back (${line.join(' / ')})`)
  line.length = 0
  await p.evaluate(() => { window.__over.notice('Mission failed', 500); window.__car = window.__over.notice('Your car is behind you', 3000, undefined, { yields: true }) })
  await see()
  await see(800)
  await p.evaluate(() => window.__car())
  await see(300)
  check(line.join(' / ') === 'Mission failed / Your car is behind you / ', `come while another is up it waits for it, and cleared it is gone (${line.join(' / ')})`)
  line.length = 0
  // (Its time is its own: a pointer resting on another notice, or a page put away, holds that one and not this.)
  await p.evaluate(() => { window.__ended = 0; window.__over.notice('Mission failed', 900); window.__over.notice('Your car is behind you', 1000, undefined, { yields: true, ended: () => window.__ended++ }) })
  const at = await p.evaluate(() => { const r = document.querySelector('#notices p').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })
  await p.mouse.move(...at)
  await see(1500)
  const told = await p.evaluate(() => window.__ended)
  await p.mouse.move(5, 700)
  await see(1100)
  check(line.join(' / ') === 'Mission failed / ' && told === 1, `held under the pointer, another notice does not hold the time of the one it covers (${line.join(' / ')}), whose owner is told when that is over (${told} times)`)
  // (Come before the other goes, and come while it fades.)
  const meets = (wait) => p.evaluate(async (wait) => {
    window.__over.notice('Mission failed', 300)
    for (const end = performance.now() + 2000; wait && performance.now() < end && !document.querySelector('#notices p[data-exiting]');) await new Promise(requestAnimationFrame)
    const clear = window.__over.notice('Your car is behind you', 3000, undefined, { yields: true })
    let most = 0, back = false
    for (const end = performance.now() + 1000; performance.now() < end;) { const all = [...document.querySelectorAll('#notices p')]; most = Math.max(most, all.length); back ||= all.some((n) => n.textContent.startsWith('Your car')); await new Promise(requestAnimationFrame) }
    clear(); return { most, back }
  }, wait)
  const both = [await meets(false), await meets(true)]
  check(both.every((b) => b.most === 1 && b.back), `it comes once the other has left the picture, never over it (${both.map((b) => `${b.most} at most at once, ${b.back ? 'back' : 'not back'}`).join('; ')})`)
  await p.close()
  // ── What is said of a car by valet fits the two lines it gets beside a phone message on a narrow window (#3216) ──
  for (const [by, screen, keys] of [['', {}, ['press F', 'press △ / Y']], [' by touch', { hasTouch: true, isMobile: true }, ['tap the wheel']]]) {
    const narrow = await open({ viewport: { width: 1024, height: 720 }, ...screen })
    const lines = ['straight ahead', 'ahead, to the left', 'ahead, to the right', 'on your right', 'on your left', 'behind you', 'nearby', null].flatMap((way) => Object.values(fleetModels).flatMap((name) => keys.map((how) => deliveredSaid(name, way, how))))
    const cut = await narrow.evaluate((lines) => {
      const toast = document.createElement('div'); toast.dataset.panel = 'phone-toast'; toast.className = 'show'; document.body.append(toast)
      const wide = getComputedStyle(document.getElementById('notices')).maxWidth, over = []
      let drawn = 0
      for (const words of lines) { const clear = window.__over.notice(words, 5000), n = document.querySelector('#notices p'); if (n.textContent === words && n.clientHeight) drawn++; if (n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1) over.push(`${words} (${n.scrollHeight} px of ${n.clientHeight})`); clear() }
      return { wide, over, drawn, coarse: matchMedia('(pointer: coarse)').matches }
    }, lines)
    check(cut.drawn === lines.length && cut.coarse === !!by && (by || cut.wide === '244px') && cut.over.length === 0, `every line of it, of ${lines.length}, is whole at 1024 px beside a phone message${by} (${cut.wide} wide; ${cut.drawn} drawn, ${cut.over.length} cut${cut.over[0] ? `: ${cut.over.slice(0, 3).join('; ')}` : ''})`)
    await narrow.close()
  }

  // ── By touch the open bar's keys, a picture's × and a question's answers are 44 px (#387) ──
  const phone = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const sizes = await phone.evaluate(async () => {
    window.__over.line.show()
    await window.__over.line.give('https://example.com/a-bench')
    void window.__over.choose('Put the world back?', ['Keep playing', 'Reset the world'])
    await new Promise((r) => setTimeout(r, 50))
    const h = (sel) => [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length).map((e) => Math.round(Math.min(e.getBoundingClientRect().height, e.getBoundingClientRect().width)))
    const line = document.getElementById('line').getBoundingClientRect().width
    return { row: h('#ask.open #ask-row button'), given: h('#given button'), choice: h('#choice button'), line: Math.round(line), chip: Math.round(document.querySelector('#given span').getBoundingClientRect().height) }
  })
  const all = [...sizes.row, ...sizes.given, ...sizes.choice]
  check(sizes.chip <= 48, `a link's chip stays one key tall (${sizes.chip} px)`)
  check(sizes.line >= 300, `and the line keeps the width of the bar for the words (${sizes.line} px of 390)`)
  check(sizes.row.length >= 2 && sizes.given.length === 1 && sizes.choice.length === 2 && all.every((n) => n >= 44), `by touch every key is 44 px or more: bar ${sizes.row.join(' ')}, link × ${sizes.given.join(' ')}, answers ${sizes.choice.join(' ')}`)
  await phone.close()
  // ── The loader (loading.html, #385): a long wait says so and no more; its fail card keeps still ──
  const loader = loaderMarkup(readFileSync(join(here, 'page', 'loading.html'), 'utf8')).replaceAll('{{name}}', 'San Francisco')
  const lctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce' })
  const lp = await lctx.newPage()
  lp.on('pageerror', (e) => errors.push(String(e)))
  await lp.route('**/__loader__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: `<!doctype html><html><head><meta charset="utf-8"></head><body>${loader}</body></html>` }))
  await lp.clock.install()
  await lp.goto(`${server.url}/__loader__`)
  await lp.clock.fastForward(24000)
  check(await lp.locator('#loading .eta').textContent() === 'Waiting' &&
    !/taking longer|reload/i.test(await lp.locator('#loading .card').innerText()),
    'a long wait shows no warning or Reload action')
  const anim = await lp.evaluate(() => { const c = document.createElement('dialog'); c.className = 'vw-fail'; document.body.append(c); c.showModal(); return getComputedStyle(c).animationName })
  check(anim === 'none', `with reduced motion the fail card does not slide in (animation ${anim})`)
  await lctx.close()
  // ── Small overlays (#383, #384): Credits has a Close key; the phone put away by ↓ gives the mouse look back ──
  const op = await open({ viewport: { width: 1280, height: 720 } })
  const overlays = await op.evaluate(async () => {
    const { firstView } = await import('/page/first.ts')
    const { createPhone } = await import('/page/phone.ts')
    firstView(true)
    const pop = document.getElementById('first-credits')
    pop.showPopover()
    const close = pop.querySelector('button.credits-close')
    close?.click()
    const credits = { close: !!close, label: close?.textContent ?? '', open: pop.matches(':popover-open') }
    // A picture that held the pointer as the phone opened (headless Chrome grants no lock: it is said to be held).
    const canvas = document.getElementById('c')
    let locked = true, asked = 0
    Object.defineProperty(document, 'pointerLockElement', { configurable: true, get: () => (locked ? canvas : null) })
    document.exitPointerLock = () => { locked = false }
    canvas.requestPointerLock = () => { asked++; locked = true; return Promise.resolve() }
    createPhone({ hud: window.__over, input: window.__controls, hour: () => 12, engaged: () => true, driving: () => false, blocked: () => false })
    const key = (code) => dispatchEvent(new KeyboardEvent('keydown', { code, key: code, bubbles: true }))
    key('ArrowUp'); const opened = document.documentElement.classList.contains('phone-open') && !locked
    key('Backspace'); const byBack = { closed: !document.documentElement.classList.contains('phone-open'), asked }
    key('ArrowUp'); key('Escape'); const byEscape = asked - byBack.asked
    return { credits, opened, byBack, byEscape }
  })
  check(overlays.credits.close && !overlays.credits.open, `Credits has a ${overlays.credits.label || 'missing'} key, and it puts them away (open ${overlays.credits.open})`)
  check(overlays.opened && overlays.byBack.closed && overlays.byBack.asked === 1 && overlays.byEscape === 0, `the phone opened lets the pointer go; put away by Backspace the picture asks for it back (${overlays.byBack.asked}), by Escape it does not (${overlays.byEscape}: a browser refuses it then)`)
  await op.close()

  // ── Escape while pointer-locked immediately opens the settings menu (browser consumes keydown, fires pointerlockchange) ──
  const escPage = await open({ viewport: { width: 1280, height: 720 } })
  const escRes = await escPage.evaluate(async () => {
    const { realmControls } = await import('/page/realm-ui.ts')
    const { getActiveAppHsm } = await import('/runtime/app-hsm.ts')
    const canvas = document.getElementById('c')
    let locked = false
    Object.defineProperty(document, 'pointerLockElement', { configurable: true, get: () => (locked ? canvas : null) })
    const origExit = document.exitPointerLock.bind(document)
    document.exitPointerLock = () => {
      origExit()
      locked = false
      document.dispatchEvent(new Event('pointerlockchange'))
    }
    const ui = realmControls({
      march: { day: 1, rain: 0, cloud: 0, fog: 0, front: 0 },
      controls: window.__controls,
      hour: () => 12,
      setHour() {},
      east: () => 0,
      tools: ['Hammer'],
      tool: () => 0,
      pickTool() {},
      reset() {},
      watch() {},
    })
    ui.fold(true)
    const panel = document.getElementById('realm-sky')
    const tick = () => new Promise((r) => setTimeout(r, 60))

    // 1. Lock pointer, then simulate browser Escape releasing lock (no keydown, no exitPointerLock)
    locked = true
    document.dispatchEvent(new Event('pointerlockchange'))
    locked = false
    document.dispatchEvent(new Event('pointerlockchange'))
    await tick()
    const openedOnUnlock = panel && !panel.hidden

    // 2. Pressing Escape keydown closes it again
    dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))
    const closedByKey = panel && panel.hidden

    // 3. Programmatic pointer lock release via AppHsm must unlock the pointer and NOT open the settings menu
    locked = true
    document.dispatchEvent(new Event('pointerlockchange'))
    const released = getActiveAppHsm().releasePointerLock('test')
    await tick()
    const stayedClosedOnExit = released === true && !locked && document.pointerLockElement === null && Boolean(panel && panel.hidden)

    // 4. Losing window focus (e.g. Alt-Tab) must NOT open the settings menu
    locked = true
    document.dispatchEvent(new Event('pointerlockchange'))
    const origHasFocus = document.hasFocus.bind(document)
    document.hasFocus = () => false
    locked = false
    document.dispatchEvent(new Event('pointerlockchange'))
    await tick()
    document.hasFocus = origHasFocus
    const stayedClosedOnBlur = panel && panel.hidden

    // 5. Driving a car (`mounted` uses solid: true): Escape releasing pointer lock must still open settings menu
    const leaveMounted = window.__controls.push({ name: 'mounted', solid: true, key: () => false })
    locked = true
    document.dispatchEvent(new Event('pointerlockchange'))
    locked = false
    document.dispatchEvent(new Event('pointerlockchange'))
    await tick()
    const openedWhileMounted = panel && !panel.hidden
    if (openedWhileMounted) dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))
    leaveMounted()

    // 6. Inside an interior (`interior` uses solid: true): Escape releasing pointer lock must still open settings menu
    const leaveInterior = window.__controls.push({ name: 'interior', solid: true, key: () => false })
    locked = true
    document.dispatchEvent(new Event('pointerlockchange'))
    locked = false
    document.dispatchEvent(new Event('pointerlockchange'))
    await tick()
    const openedInInterior = panel && !panel.hidden
    if (openedInInterior) dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))
    leaveInterior()

    // 7. Modal `every: true` mode (e.g. tool wheel / map) must NOT open settings menu on pointer unlock
    const leaveWheel = window.__controls.push({ name: 'wheel', solid: true, every: true, key: () => true })
    locked = true
    document.dispatchEvent(new Event('pointerlockchange'))
    locked = false
    document.dispatchEvent(new Event('pointerlockchange'))
    await tick()
    const stayedClosedOnEvery = panel && panel.hidden
    leaveWheel()

    // 8. #1490: car-entry consuming pointer-escape cancels entry without opening Settings
    let carEntryCancelled = false
    const leaveCarEsc = window.__controls.onPointerEscape(() => { carEntryCancelled = true; return true })
    const leaveCarMode = window.__controls.push({ name: 'car-entry', keepHeld: true, key: (code, e) => { if (code === 'Escape') { e?.preventDefault(); carEntryCancelled = true; return true } return false } })
    locked = true
    document.dispatchEvent(new Event('pointerlockchange'))
    locked = false
    document.dispatchEvent(new Event('pointerlockchange'))
    await tick()
    const stayedClosedOnCarEntryUnlock = carEntryCancelled && panel && panel.hidden
    leaveCarMode()
    leaveCarEsc()

    // 9. #1490: synthetic Escape (e.g. explore.ts:445) must NOT open Settings
    dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))
    const stayedClosedOnSyntheticEsc = panel && panel.hidden

    // 10. #1490: active modals (phone-open, map-open, choosing, radio-tuner, recovery) block Settings on pointer-escape
    const checkModalBlocked = async (setup, teardown) => {
      setup()
      locked = true
      document.dispatchEvent(new Event('pointerlockchange'))
      locked = false
      document.dispatchEvent(new Event('pointerlockchange'))
      await tick()
      const closed = Boolean(panel && panel.hidden)
      teardown()
      return closed
    }
    const blockedPhone = await checkModalBlocked(
      () => document.documentElement.classList.add('phone-open'),
      () => document.documentElement.classList.remove('phone-open'),
    )
    const blockedMap = await checkModalBlocked(
      () => document.documentElement.classList.add('map-open'),
      () => document.documentElement.classList.remove('map-open'),
    )
    const blockedWheelClass = await checkModalBlocked(
      () => document.documentElement.classList.add('choosing'),
      () => document.documentElement.classList.remove('choosing'),
    )
    const tunerEl = document.createElement('div')
    tunerEl.dataset.panel = 'radio-tuner'
    const blockedTuner = await checkModalBlocked(
      () => document.body.append(tunerEl),
      () => tunerEl.remove(),
    )
    let leaveRec = null
    const blockedRecovery = await checkModalBlocked(
      () => { leaveRec = window.__controls.push({ name: 'recovery', solid: true, every: true, key: () => true }) },
      () => { leaveRec?.(); leaveRec = null },
    )

    return {
      openedOnUnlock, closedByKey, stayedClosedOnExit, stayedClosedOnBlur, openedWhileMounted, openedInInterior, stayedClosedOnEvery,
      stayedClosedOnCarEntryUnlock, stayedClosedOnSyntheticEsc,
      blockedModals: blockedPhone && blockedMap && blockedWheelClass && blockedTuner && blockedRecovery,
    }
  })
  check(escRes.openedOnUnlock, 'Escape releasing pointer lock immediately opens settings menu')
  check(escRes.closedByKey, 'Escape keydown closes the opened settings menu')
  check(escRes.stayedClosedOnExit, 'programmatic document.exitPointerLock() does not open settings menu')
  check(escRes.stayedClosedOnBlur, 'pointer lock release on focus loss does not open settings menu')
  check(escRes.openedWhileMounted, 'Escape releasing pointer lock while driving (mounted solid mode) immediately opens settings menu')
  check(escRes.openedInInterior, 'Escape releasing pointer lock inside an interior (solid mode) immediately opens settings menu')
  check(escRes.stayedClosedOnEvery, 'pointer lock release in an every:true modal mode does not open settings menu')
  check(escRes.stayedClosedOnCarEntryUnlock, '#1490 Escape during car-entry cancels entry without opening settings menu')
  check(escRes.stayedClosedOnSyntheticEsc, '#1490 synthetic Escape keydown does not open settings menu')
  check(escRes.blockedModals, '#1490 phone-open, map-open, choosing, radio-tuner, and recovery block Settings on Escape')

  // #1490: trusted keyboard Escape over phone-open, map-open, choosing, radio-tuner, car-entry, and recovery must NOT open Settings
  const trustedModalCheck = async (setup, teardown) => {
    await escPage.evaluate(setup)
    await escPage.keyboard.press('Escape')
    const closed = await escPage.evaluate(() => Boolean(document.getElementById('realm-sky')?.hidden))
    await escPage.evaluate(teardown)
    return closed
  }
  const trustedBlocked =
    await trustedModalCheck(() => document.documentElement.classList.add('phone-open'), () => document.documentElement.classList.remove('phone-open')) &&
    await trustedModalCheck(() => document.documentElement.classList.add('map-open'), () => document.documentElement.classList.remove('map-open')) &&
    await trustedModalCheck(() => document.documentElement.classList.add('choosing'), () => document.documentElement.classList.remove('choosing')) &&
    await trustedModalCheck(() => { window.__carEsc = window.__controls.push({ name: 'car-entry', keepHeld: true, key: (c, e) => { if (c === 'Escape') { e?.preventDefault(); return true } return false } }) }, () => { window.__carEsc?.(); window.__carEsc = null })
  check(trustedBlocked, '#1490 trusted Escape keydown over phone-open, map-open, choosing, and car-entry does not open Settings')

  // Switching Settings tabs must not rescale the console or its tab buttons based on pane content.
  const tabSizing = await escPage.evaluate(async () => {
    const panel = document.getElementById('realm-sky')
    const tabs = [...document.querySelectorAll('#realm-sky .esc-tab')]
    const openBtn = document.querySelector('#realm .fold')
    if (panel.hidden && openBtn) openBtn.click()
    if (panel.hidden) {
      // Trigger open via simulated pointerlock release
      document.dispatchEvent(new Event('pointerlockchange'))
    }
    const tick = () => new Promise((r) => setTimeout(r, 40))
    await tick()
    const samples = []
    for (const tab of tabs) {
      tab.click()
      await tick()
      const pr = panel.getBoundingClientRect()
      const trs = tabs.map((t) => {
        const r = t.getBoundingClientRect()
        return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 }
      })
      samples.push({ id: tab.dataset.tab, w: Math.round(pr.width * 10) / 10, h: Math.round(pr.height * 10) / 10, tabs: trs })
    }
    return samples
  })
  const basePanel = tabSizing[0]
  const panelStable = tabSizing.every((s) => Math.abs(s.w - basePanel.w) <= 0.5 && Math.abs(s.h - basePanel.h) <= 0.5)
  const tabsStable = tabSizing.every((s) => s.tabs.every((t, i) => Math.abs(t.w - basePanel.tabs[i].w) <= 0.5 && Math.abs(t.h - basePanel.tabs[i].h) <= 0.5))
  check(panelStable, `Settings console keeps constant size across tabs (${tabSizing.map((s) => `${s.id}:${s.w}x${s.h}`).join(' ')})`)
  check(tabsStable, `Settings tab buttons keep constant size across tabs (${tabSizing.map((s) => `${s.id}:${s.tabs[0].h}px`).join(' ')})`)

  await escPage.close()

  // Mobile portrait html.first Settings console: close button stays >=36px (un-squished) and tapping [x] or outside backdrop dismisses it.
  const mpage = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  await mpage.evaluate(async () => {
    const { firstView } = await import('/page/first.ts')
    const { realmControls } = await import('/page/realm-ui.ts')
    firstView(true)
    const ui = realmControls({
      march: { day: 1, rain: 0, cloud: 0, fog: 0, front: 0 },
      controls: window.__controls,
      hour: () => 12,
      setHour() {},
      east: () => 0,
      tools: ['Hammer'],
      tool: () => 0,
      pickTool() {},
      reset() {},
      watch() {},
    })
    ui.fold(true)
  })
  await mpage.locator('#realm .fold').tap()
  await mpage.waitForTimeout(200)
  const mOpen = await mpage.evaluate(() => {
    const sky = document.getElementById('realm-sky')
    const close = document.querySelector('#realm-sky .esc-close')
    const cr = close.getBoundingClientRect()
    const bd = document.querySelector('#realm .esc-backdrop')
    return {
      hidden: sky.hidden,
      closeW: Math.round(cr.width),
      closeH: Math.round(cr.height),
      backdropDisplay: getComputedStyle(bd).display,
      backdropVis: getComputedStyle(bd).visibility,
    }
  })
  check(!mOpen.hidden && mOpen.closeW >= 36 && mOpen.closeH >= 36, `mobile html.first Settings close button is un-squished (${mOpen.closeW}x${mOpen.closeH} px)`)
  check(mOpen.backdropDisplay === 'block' && mOpen.backdropVis === 'visible', `mobile html.first Settings backdrop is active (${mOpen.backdropDisplay}/${mOpen.backdropVis})`)
  await mpage.locator('#realm-sky .esc-close').tap()
  await mpage.waitForTimeout(150)
  check(await mpage.evaluate(() => document.getElementById('realm-sky').hidden), 'tapping [x] closes Settings on mobile html.first')
  await mpage.locator('#realm .fold').tap()
  await mpage.waitForTimeout(200)
  const backdropTap = await mpage.evaluate(() => {
    const rect = document.getElementById('realm-sky').getBoundingClientRect()
    const x = Math.round(innerWidth / 2)
    const y = Math.round((rect.bottom + innerHeight) / 2)
    const hit = document.elementFromPoint(x, y)
    return { x, y, room: Math.round(innerHeight - rect.bottom), hitsBackdrop: Boolean(hit?.classList.contains('esc-backdrop')) }
  })
  await mpage.touchscreen.tap(backdropTap.x, backdropTap.y)
  await mpage.waitForTimeout(150)
  check(backdropTap.room >= 44 && backdropTap.hitsBackdrop && await mpage.evaluate(() => document.getElementById('realm-sky').hidden), `tapping outside backdrop closes Settings on mobile html.first (tap ${backdropTap.x},${backdropTap.y}, room ${backdropTap.room} px, backdrop ${backdropTap.hitsBackdrop})`)
  await mpage.close()

  // On a phone the stalled loader's strip is the bottom edge, whole, and the picture ends where it starts.
  const lphone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })).newPage()
  await lphone.route('**/__loader__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${loader}</body></html>` }))
  await lphone.goto(`${server.url}/__loader__?stall=500`)
  await lphone.waitForFunction(() => document.querySelector('#loading .eta').textContent === 'Waiting')
  const edge = await lphone.evaluate(() => { const c = document.querySelector('#loading .card').getBoundingClientRect(), r = document.querySelector('#loading .reel').getBoundingClientRect(); return { left: c.left, right: innerWidth - c.right, below: innerHeight - c.bottom, tall: Math.round(c.height), over: r.bottom - c.top } })
  check(!edge.left && !edge.right && Math.abs(edge.below) < 1 && edge.tall <= 90 && Math.abs(edge.over) < 1, `on a phone the loader's strip is the bottom edge and covers none of the picture (${JSON.stringify(edge)})`)
  await lphone.context().close()

  check(errors.length === 0, `no page errors (${errors.join('; ')})`)
} finally {
  await browser.close()
  server.stop()
}

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('hud-ui: ok')
