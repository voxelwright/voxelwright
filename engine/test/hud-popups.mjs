// On a phone no popup stands in the middle of the picture (#1276). The owner's iPhone showed the stunt score, "Witness
// calling SFPD...", "Locked to 30 fps" and the session note stacked over the road ahead, and a person's Greet pill on top
// of another notice. This lays out the real popups (hud.ts's notices, stunts.ts, phone.ts's toast, social.ts's prompt)
// with the page's own styles and no GPU, upright and on its side, and checks that none reaches into the middle of the
// screen (its middle half across by its middle third down), none leaves the screen, and no two share space.
//
//   node test/hud-popups.mjs [--shots <dir>]
import { chromium } from 'playwright'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { arg, here, serve } from './kit.mjs'

const shots = arg('shots', null)
if (shots) mkdirSync(shots, { recursive: true })
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const html = readFileSync(join(here, 'page', 'index.html'), 'utf8')
const styles = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')

const HARNESS = `<!doctype html>
<html data-hud><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>${styles}</style><style>body { background: #51606e; }</style></head>
<body><canvas id="c" style="position:fixed;inset:0;width:100vw;height:100vh"></canvas><div id="hud" hidden></div><div id="tools" hidden></div><div id="where" style="position:fixed"><div>Columbus Avenue</div></div>
<script type="module">
  import { input } from '/page/input.ts'
  import { LOBBIES_CSS } from '/page/lobbies-parts.ts'
  import { hud } from '/page/hud.ts'
  import { realmControls } from '/page/realm-ui.ts'
  import { playHud } from '/page/play-hud.ts'
  import { driveReadout } from '/page/living.ts'
  import { stunts } from '/page/stunts.ts'
  import { createPhone } from '/page/phone.ts'
  import { createSocial } from '/page/social.ts'
  const controls = input(document.getElementById('c'), { phone: true })
  const over = hud(controls)
  const watchers = new Set()
  const tools = ['Hammer', 'Charge', 'Rifle', 'Laser']
  const ui = realmControls({ march: { sun: { angle: 0 }, day: 1, rain: 0, fog: 0, cloud: 0, sky: null }, controls, hour: () => 12, setHour() {}, east: () => 0, tools, tool: () => 0, pickTool() {}, reset() {}, watch: (fn) => watchers.add(fn) })
  const me = { get on() { return true }, walk() {}, aloft: false, canopy: false, jet: { on: false, stalled: 0 }, lift: null, feet: { at: [0, 0, 0], yaw: 0, speed: 0 }, figure: { at: [0, 0, 0], yaw: 0, seed: 1, own: true } }
  playHud({ ui, me, input: controls, project: () => null, fine: 1, tools, tool: () => 0, pickTool() {}, watch: (fn) => watchers.add(fn), engaged: () => true })
  const drive = driveReadout(over.panel('drive-hud'))
  drive.update(163, 5, 0.7, false)
  stunts({ alive: { riding: null, struck: [], where: () => null, telemetry: null }, hud: over })
  const phone = createPhone({ hud: over, input: controls, hour: () => 12, engaged: () => true, driving: () => false, blocked: () => false })
  let people = true, body = []
  const social = createSocial({ hud: over, input: controls, observer: () => ({ at: [0, 0, 0], forward: [0, 0, -1], yaw: 0 }), disabled: () => !people, avoidBoxes: () => body, pollMs: 0 })
  for (const fn of watchers) fn(16)
  const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  window.__show = async (s) => {
    const root = document.documentElement
    root.classList.toggle('riding', !!s.driving)
    root.classList.toggle('driving', !!s.driving)
    root.classList.add('arrived')
    // macOS and iOS set -apple-system wider than Linux's stand-in does, which wrapped the multiplier onto a second line.
    // This gives that name a face 12% wider, so the same layout fault shows on any machine.
    if (s.wide) {
      const css = document.createElement('style')
      css.textContent = '@font-face { font-family: "-apple-system"; src: local("Liberation Sans Bold"), local("Arial Bold"), local("Helvetica Bold"), local("DejaVu Sans Bold"), local("Noto Sans Bold"), local("DejaVu Sans"), local("Noto Sans"); size-adjust: 112%; font-weight: 100 900; }'
      document.head.append(css)
      await document.fonts.load('800 12px -apple-system')
    }
    // The police's stars push the column down a line: only the elements the page's styles look for.
    if (s.lobby) {
      root.classList.add('mm-headed')
      document.body.insertAdjacentHTML('beforeend', '<div id="minimap"></div>')
      document.head.append(Object.assign(document.createElement('style'), { textContent: ${JSON.stringify(readFileSync(join(here, 'page/minimap/minimap.css'), 'utf8'))} }))
      document.head.append(Object.assign(document.createElement('style'), { textContent: LOBBIES_CSS }))
      document.body.insertAdjacentHTML('beforeend', '<button id="lobby-tag" class="vx-button">Together 2 of 8</button>')
    }
    if (s.wanted) document.body.insertAdjacentHTML('beforeend', '<div class="police-hud"><div class="ph-wanted"></div></div>')
    const panel = over.panel('stunts')
    const showStunt = () => {
      if (!s.stunt) return
      panel.dataset.state = 'active'
      panel.querySelector('.st-label').textContent = s.stunt
      panel.querySelector('.st-score').textContent = s.score ?? '854'
      const mult = panel.querySelector('.st-mult')
      mult.hidden = false
      mult.textContent = '×1'
      const chain = panel.querySelector('.st-chain')
      chain.hidden = false
      chain.textContent = 'Close Near Miss! · Near Miss'
    }
    if (s.noticeFirst) {
      // Simulate a [data-hud-clear] banner (e.g. mission/race guide) so hud.ts writes an inline notices.style.top before stunts start.
      const clear = Object.assign(document.createElement('div'), { textContent: 'banner' })
      clear.setAttribute('data-hud-clear', '')
      clear.style.cssText = 'position:fixed;left:50%;top:12px;width:180px;height:74px;transform:translateX(-50%);pointer-events:none;'
      document.body.append(clear)
      await frames()
      for (const n of s.notices ?? []) over.notice(n, 60000)
      await frames()
      clear.remove()
      showStunt()
    } else {
      showStunt()
      if (s.toast) phone.notify({ appId: 'doorsmash', title: 'Order ready · $14.50', body: 'Pick up at Osmanthus Dim Sum, 600 Taylor Street', durationMs: 60000 })
      await frames()
      for (const n of s.notices ?? []) over.notice(n, 60000)
    }
    people = !!s.person
    // The player's own body where a phone draws it, low in the middle: the person's prompt has to stand clear of it.
    body = s.body ? [{ left: innerWidth * 0.36, top: innerHeight * 0.48, right: innerWidth * 0.64, bottom: innerHeight * 0.99 }] : []
    if (s.person) social.observeLocal([{ at: [0, 0, -30], yaw: Math.PI, seed: 4242, name: 'Resident' }])
    for (let i = 0; i < 3; i++) { social.frame(performance.now()); over.frame(() => null); await frames() }
    await new Promise((r) => setTimeout(r, 450))
    social.frame(performance.now()); over.frame(() => null)
    await frames()
  }
  window.__ready = true
</script></body></html>`

const STATES = [
  { name: 'getting in with a friend', lobby: true, driving: true, notices: ['Marconi 3'] },
  { name: 'driving, a near miss and a witness', driving: true, stunt: 'NEAR MISS', notices: ['Witness calling SFPD...'] },
  { name: 'driving, a notice already up before stunts start', driving: true, stunt: 'CLOSE NEAR MISS!', score: '112,480', notices: ['Witness calling SFPD...'], noticeFirst: true },
  { name: 'driving, a long stunt and a long notice', driving: true, stunt: 'CLOSE NEAR MISS!', score: '112,480', notices: ['Applying graphics settings, please wait…'] },
  { name: 'driving, a long stunt and a long notice in wider fonts', driving: true, stunt: 'CLOSE NEAR MISS!', score: '112,480', notices: ['Applying graphics settings, please wait…'], wide: true },
  { name: 'driving, a new best in wider fonts', driving: true, stunt: 'NEW BEST · BANKED', score: '112,480', notices: ['Applying graphics settings, please wait…'], wide: true },
  { name: 'driving wanted, a long stunt and a long notice in wider fonts', driving: true, stunt: 'CLOSE NEAR MISS!', score: '112,480', notices: ['Applying graphics settings, please wait…'], wide: true, wanted: true },
  { name: 'driving, a phone message and a notice', driving: true, toast: true, notices: ['Locked to 30 fps for smoother play'] },
  { name: 'on foot, the session note beside a person', person: true, notices: ['The last session ended suddenly — a note is ready if you want to send it'] },
  { name: 'on foot, a phone message and a notice', toast: true, notices: ['Witness calling SFPD...'] },
  { name: 'on foot, a person while the body fills the foot of the picture', person: true, body: true, notices: ['The last session ended suddenly — a note is ready if you want to send it'] },
]
const SCREENS = [
  { name: '390 x 844', width: 390, height: 844, safe: { top: 47, right: 0, bottom: 34, left: 0 } },
  { name: '440 x 755', width: 440, height: 755, safe: { top: 0, right: 0, bottom: 0, left: 0 } },
  { name: '844 x 390 on its side', width: 844, height: 390, safe: { top: 0, right: 47, bottom: 21, left: 47 } },
]
const POPUPS = { lobby: '#lobby-tag', notice: '#notices p', stunt: '[data-panel="stunts"]', message: '[data-panel="phone-toast"].show .ph-island', person: '.vw-social-prompt', speech: '.vw-social-bark', alert: '.vw-city-status' }

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
try {
  for (const screen of SCREENS) {
    console.log(`\n${screen.name}`)
    for (const state of STATES) {
      const ctx = await browser.newContext({ viewport: { width: screen.width, height: screen.height }, hasTouch: true, isMobile: true })
      const page = await ctx.newPage()
      page.on('pageerror', (e) => errors.push(String(e)))
      const cdp = await ctx.newCDPSession(page)
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: screen.safe }).catch(() => null)
      await page.route('**/__popups__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
      await page.goto(`${server.url}/__popups__?kit=plain`)
      await page.waitForFunction(() => window.__ready === true, null, { timeout: 30_000 })
      await page.evaluate((s) => window.__show(s), state)
      const seen = await page.evaluate((popups) => {
        const out = []
        for (const [name, sel] of Object.entries(popups)) for (const el of document.querySelectorAll(sel)) {
          if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue
          const b = el.getBoundingClientRect()
          if (b.width > 1 && b.height > 1) out.push({ name, left: b.left, top: b.top, right: b.right, bottom: b.bottom })
        }
        const d = document.querySelector('[data-panel="drive-hud"]'), b = d.getBoundingClientRect()
        const s = document.querySelector('#where > div'), w = s.getBoundingClientRect()
        // What of the stunt's one line of figures is cut off by its own panel.
        const cut = []
        const stunt = document.querySelector('[data-panel="stunts"]')
        if (stunt?.checkVisibility({ visibilityProperty: true })) {
          const p = stunt.getBoundingClientRect()
          for (const sel of ['.st-label', '.st-score', '.st-mult']) {
            const r = stunt.querySelector(sel).getBoundingClientRect()
            if (r.left < p.left - 0.5 || r.right > p.right + 0.5) cut.push(`${sel} ${Math.round(r.left)}-${Math.round(r.right)} of ${Math.round(p.left)}-${Math.round(p.right)}`)
          }
        }
        // Upright, the stunt's figures stay on one line: a second one pushes the notice under it into the middle.
        const middleOf = (sel) => { const r = stunt.querySelector(sel).getBoundingClientRect(); return (r.top + r.bottom) / 2 }
        const wrapped = stunt?.checkVisibility({ visibilityProperty: true }) ? ['.st-label', '.st-mult'].filter((sel) => Math.abs(middleOf(sel) - middleOf('.st-score')) > 8) : []
        return {
          popups: out, cut, wrapped,
          speed: d.checkVisibility() && b.width > 1 ? { name: 'speed', left: b.left, top: b.top, right: b.right, bottom: b.bottom } : null,
          street: s.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && w.width > 1 ? { name: 'street', left: w.left, top: w.top, right: w.right, bottom: w.bottom } : null,
        }
      }, POPUPS)
      if (shots) await page.screenshot({ path: `${shots}/${screen.width}x${screen.height}-${state.name.replace(/[^a-z0-9]+/gi, '-')}.png` })
      const where = (p) => `${p.name}[${Math.round(p.left)},${Math.round(p.top)},${Math.round(p.right)},${Math.round(p.bottom)}]`
      const meet = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1
      const middle = { left: screen.width / 4, right: (screen.width * 3) / 4, top: screen.height / 3, bottom: (screen.height * 2) / 3 }
      const { popups, speed, street, cut, wrapped } = seen
      const wanted = [state.lobby && 'lobby', state.notices && 'notice', state.stunt && 'stunt', state.toast && 'message', state.person && 'person'].filter(Boolean)
      check(wanted.every((n) => popups.some((p) => p.name === n)), `${state.name}: shown ${popups.map(where).join(' ')}`)
      const central = popups.filter((p) => meet(p, middle))
      check(central.length === 0, `${state.name}: nothing in the middle of the screen (${central.map(where).join(' ') || 'clear'})`)
      const off = popups.filter((p) => p.left < screen.safe.left - 1 || p.top < screen.safe.top - 1 || p.right > screen.width - screen.safe.right + 1 || p.bottom > screen.height - screen.safe.bottom + 1)
      check(off.length === 0, `${state.name}: all inside the safe area (${off.map(where).join(' ') || 'inside'})`)
      if (state.stunt) check(cut.length === 0, `${state.name}: the stunt's name, score and multiplier are whole (${cut.join(', ') || 'whole'})`)
      if (state.stunt && screen.height > screen.width) check(wrapped.length === 0, `${state.name}: the stunt's figures are on one line (${wrapped.join(', ') || 'one line'})`)
      // The stunt's column is the tallest: upright it ends in the top third, with no pixel of slack.
      if (state.stunt && screen.height > screen.width) {
        const lowest = Math.max(...popups.filter((p) => p.name === 'stunt' || p.name === 'notice').map((p) => p.bottom))
        check(lowest <= middle.top, `${state.name}: the column ends in the top third (${Math.round(lowest)} of ${Math.round(middle.top)})`)
      }
      const all = [...popups, speed, street].filter(Boolean)
      const stacked = []
      for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (meet(all[i], all[j])) stacked.push(`${where(all[i])} on ${where(all[j])}`)
      check(stacked.length === 0, `${state.name}: no two share space (${stacked.join(', ') || 'clear'})`)
      await ctx.close()
    }
  }
} finally {
  await browser.close()
  server.stop()
}
check(errors.length === 0, `no page errors (${errors.slice(0, 3).join(' | ') || 'none'})`)
if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nall passed')
process.exit(0)
