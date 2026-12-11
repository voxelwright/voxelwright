// The thumb's keys by touch never share space, whatever state the page is in (#707). The flight recorder reported
// "HUD overlap: .down collides with .toolkey (2304 px²)" from a phone (Chrome on iOS, 440 x 755, on foot, 0.3 s into
// play). Where Down stood came from a class (`html.flying`, set only once the visitor had engaged) while whether it was
// shown came from another state (`down.hidden`, set the moment the body was off its feet), so between the two it was
// drawn on the slot the tool's key has on foot. Now the column makes room for Down by Down being there.
//
// This lays out the real keys (realm-ui.ts's `.act`, play-hud.ts's tool key and styles, no GPU) at phone sizes on foot,
// flying and in a car, with and without a stale `flying` class, and runs the recorder's own overlap test
// (`auditHudLayout`) over what is shown. Each shown key must be 44 px or more and inside the safe area.
//
// Fly is not a thumb key (#1333): `.walks` shows only while it says Walk (`.flying`), so a body already aloft can come
// down; Down stays.
//
// Beside a vehicle there is one key more, the steering wheel that gets in (#1277, hud-enter.ts): it is placed with the
// rest on foot, flying and with a weapon, and a press of it gets in once.
//
//   node test/hud-thumb-keys.mjs
import { chromium } from 'playwright'
import { auditHudLayout } from '../page/recorder.ts'
import { mkdirSync } from 'node:fs'
import { arg, serve } from './kit.mjs'

// --shots <dir>: a picture of each state, to look at.
const shots = arg('shots', null)
if (shots) mkdirSync(shots, { recursive: true })

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const HARNESS = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">
<style>html, body { margin: 0; height: 100%; overflow: hidden; } canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; }</style></head>
<body><canvas id="c"></canvas>
<script type="module">
  import { input } from '/page/input.ts'
  import { realmControls } from '/page/realm-ui.ts'
  import { playHud } from '/page/play-hud.ts'
  import { offerEnter } from '/page/hud-enter.ts'
  window.__got = 0
  window.__beside = (on) => offerEnter('beside', on ? { verb: 'drive', name: 'Toro Furia', enter: () => { window.__got++ } } : null)
  const controls = input(document.getElementById('c'), { phone: true })
  const watchers = new Set()
  const tools = ['Hammer', 'Charge', 'Rifle', 'Laser']
  let hour = 12, tool = 0
  const ui = realmControls({
    march: { sun: { angle: 0 }, day: 1, rain: 0, fog: 0, cloud: 0, sky: null }, controls, hour: () => hour, setHour: (h) => { hour = h }, east: () => 0,
    tools, tool: () => tool, pickTool: (i) => { tool = i }, reset: () => {}, watch: (fn) => watchers.add(fn),
  })
  window.__builtHidden = ui.root.querySelector('.act .down').hidden
  // Fly beside Up as the page wires it (entry.ts, explore.ts).
  const up = ui.root.querySelector('.act .up')
  up.before(Object.assign(document.createElement('button'), { className: 'vx-button walks', type: 'button', textContent: 'Fly' }))
  const me = { get on() { return true }, walk() {}, aloft: false, canopy: false, feet: { at: [0, 0, 0], yaw: 0, speed: 0 }, figure: { at: [0, 0, 0], yaw: 0, seed: 1, own: true } }
  const hud = playHud({ ui, me, input: controls, project: () => null, fine: 1, tools, tool: () => tool, pickTool: (i) => { tool = i }, watch: (fn) => watchers.add(fn), engaged: () => true })
  window.__hud = hud
  for (const fn of watchers) fn(16)
  window.__ready = true
</script></body></html>`

// What the page does to the keys: Down is shown while the body is off its feet (`down.hidden = afoot`). The page used to
// also set `html.flying` once the visitor had engaged, which moved the column; a class left over (or set late) must not
// move it, so each state is tried with and without one.
const STATES = [
  { name: 'on foot', down: false, flying: false, riding: false, shooter: false },
  { name: 'flying, a flying class', down: true, flying: true, riding: false, shooter: false },
  { name: 'flying, no class (the report)', down: true, flying: false, riding: false, shooter: false },
  { name: 'on foot, a stale flying class', down: false, flying: true, riding: false, shooter: false },
  { name: 'as built, before the first tick', down: null, flying: false, riding: false, shooter: false },
  { name: 'weapon on foot', down: false, flying: false, riding: false, shooter: true },
  { name: 'weapon flying', down: true, flying: true, riding: false, shooter: true },
  { name: 'aloft, the key says Walk', down: true, flying: true, riding: false, shooter: false, walk: true },
  { name: 'aloft with a weapon, the key says Walk', down: true, flying: true, riding: false, shooter: true, walk: true },
  { name: 'beside a car', down: false, flying: false, riding: false, shooter: false, beside: true },
  { name: 'beside a car, flying', down: true, flying: true, riding: false, shooter: false, beside: true },
  { name: 'beside a car, weapon', down: false, flying: false, riding: false, shooter: true, beside: true },
  { name: 'beside a car, weapon flying', down: true, flying: true, riding: false, shooter: true, beside: true },
  { name: 'walked away again', down: false, flying: false, riding: false, shooter: false },
  { name: 'in a car', down: false, flying: false, riding: true, shooter: false },
]
const SCREENS = [
  { name: '440 x 755', width: 440, height: 755, safe: { top: 0, right: 0, bottom: 0, left: 0 } },
  { name: '390 x 844', width: 390, height: 844, safe: { top: 47, right: 0, bottom: 34, left: 0 } },
  { name: '844 x 390 on its side', width: 844, height: 390, safe: { top: 0, right: 47, bottom: 21, left: 47 } },
]
const SELECTOR = '#realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive)'

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
try {
  for (const screen of SCREENS) {
    const ctx = await browser.newContext({ viewport: { width: screen.width, height: screen.height }, hasTouch: true, isMobile: true })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => errors.push(String(e)))
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: screen.safe }).catch(() => null)
    await page.route('**/__thumb-keys__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
    await page.goto(`${server.url}/__thumb-keys__?kit=plain`)
    await page.waitForFunction(() => window.__ready === true)
    console.log(`\n${screen.name}`)
    for (const state of STATES) {
      const keys = await page.evaluate(async ({ state, selector }) => {
        const html = document.documentElement
        const down = document.querySelector('#realm .act .down')
        html.classList.toggle('flying', state.flying)
        document.querySelector('#realm .act .walks').classList.toggle('flying', Boolean(state.walk))
        html.classList.toggle('riding', state.riding)
        window.__beside(Boolean(state.beside))
        window.__hud.setShooter(state.shooter ? {
          weaponName: 'AK47',
          active: true,
          spreadRad: 0.002,
          moveSpeed: 0,
          accurateThreshold: 15.5,
          accurate: true,
          recoilPitchDeg: 0,
          recoilYawDeg: 0,
          mag: 18,
          magSize: 30,
          reserve: 90,
          reloading: false,
          hasScope: false,
          zoomStage: 0,
          zoomFactor: 1,
          ads: false,
          fovDeg: 70,
        } : null)
        // `null`: the key as the markup built it, which nothing has yet shown or hidden.
        if (state.down !== null) down.hidden = !state.down
        else down.hidden = window.__builtHidden
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        const label = (el) => `.${[...el.classList].filter((c) => !c.startsWith('vx-'))[0]}`
        return [...document.querySelectorAll(selector)]
          .filter((el) => !el.closest('[hidden]') && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getBoundingClientRect().width > 1)
          .map((el) => { const b = el.getBoundingClientRect(); return { name: label(el), left: b.left, top: b.top, right: b.right, bottom: b.bottom, reticle: false, modal: false } })
      }, { state, selector: SELECTOR })
      if (shots) await page.screenshot({ path: `${shots}/${screen.width}x${screen.height}-${state.name.replace(/[^a-z0-9]+/gi, '-')}.png` })
      const audit = auditHudLayout(keys, [screen.width, screen.height], screen.safe)
      const where = keys.map((k) => `${k.name}[${Math.round(k.left)},${Math.round(k.top)},${Math.round(k.right)},${Math.round(k.bottom)}]`).join(' ')
      check(audit.overlaps.length === 0, `${state.name}: no two keys share space (${audit.overlaps.map((o) => `${o.a} x ${o.b} ${o.overlapPx} px²`).join(', ') || 'clear'}) ${where}`)
      check(audit.safeViolations.length === 0, `${state.name}: every key inside the safe area (${audit.safeViolations.map((v) => `${v.element} ${v.edges}`).join(', ') || 'inside'})`)
      if (state.riding) check(keys.length === 0, `${state.name}: the on-foot keys are put away (${keys.length} shown)`)
      else {
        const small = keys.filter((k) => Math.min(k.right - k.left, k.bottom - k.top) < 44)
        check(small.length === 0, `${state.name}: each shown key is 44 px or more (${small.map((k) => k.name).join(', ') || 'all'})`)
        const names = keys.map((k) => k.name)
        const expect = state.shooter ? ['.shoot', '.reload', '.aim', '.up', '.toolkey'] : ['.use', '.up', '.toolkey']
        check(expect.every((n) => names.includes(n)), `${state.name}: expected thumb keys shown (${names.join(' ')})`)
        check(names.includes('.walks') === Boolean(state.walk), `${state.name}: ${state.walk ? 'Walk is shown aloft' : 'no Fly key'} (#1333)`)
        if (state.down === true) check(names.includes('.down'), `${state.name}: Down is shown where the body is off its feet`)
        check(names.includes('.drive') === Boolean(state.beside), `${state.name}: the steering-wheel key is ${state.beside ? 'shown' : 'not there'}`)
      }
      if (state.name === 'beside a car') {
        const drive = keys.find((k) => k.name === '.drive')
        check(!!drive && drive.left > screen.width / 2 && drive.top > screen.height / 2, `the steering wheel is in the bottom right (${drive ? `${Math.round(drive.left)},${Math.round(drive.top)}` : 'not shown'})`)
        const said = await page.evaluate(() => ({ label: document.querySelector('#realm .act .drive')?.getAttribute('aria-label'), icon: !!document.querySelector('#realm .act .drive svg'), hint: !!document.querySelector('.vw-enter-hint:not([hidden])') }))
        check(said.icon && said.label === 'Drive the Toro Furia' && !said.hint, `it is a wheel named for the car, and by touch no hint line is shown (${JSON.stringify(said)})`)
        if (drive) await page.touchscreen.tap((drive.left + drive.right) / 2, (drive.top + drive.bottom) / 2)
        const got = await page.evaluate(() => window.__got)
        check(got === 1, `a tap on it gets in, once (${got})`)
      }
    }
    await ctx.close()
  }
} finally {
  await browser.close()
  server.stop()
}
check(errors.length === 0, `no page errors (${errors.join(' | ') || 'none'})`)
if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nall passed')
process.exit(0)
