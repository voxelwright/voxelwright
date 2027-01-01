// The phone's key is named to who plays on foot with a mouse and keys, until the phone has been opened once (#2061): a
// small line at the top left, the one that names the key for a car (#1277, page/hud-enter.ts). It was named nowhere but
// in Controls: a player told to order a car had to open those and guess.
//
//   node test/phone-hint.ts [--shots <dir>]
import { chromium, type BrowserContextOptions, type Page } from 'playwright'
import { mkdirSync } from 'node:fs'
import { arg, serve } from './kit.mjs'
import type { ActionStore } from '../page/actions.ts'
import type { PhoneOS } from '../page/phone.ts'

declare global {
  /** What the page below puts up for the check. */
  interface Window {
    __ready?: boolean
    __look(seconds?: number): void
    __skip(ms: number): void
    __world: { engaged: boolean; blocked: boolean; unread: number }
    __t: { phone: PhoneOS; actions: ActionStore; beside(on: boolean): void }
  }
}

const shots: string | null = (arg as (name: string, fallback: null) => string | null)('shots', null)
if (shots) mkdirSync(shots, { recursive: true })
const failures: string[] = []
const check = (ok: unknown, what: string) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const HARNESS = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html, body { margin: 0; height: 100%; background: #46617a; }</style></head><body><canvas id="c"></canvas><div id="realm"></div>
<script type="module">
  import { input } from '/page/input.ts'
  import { hud } from '/page/hud.ts'
  import { createPhone } from '/page/phone.ts'
  import { actions } from '/page/actions.ts'
  import { offerEnter } from '/page/hud-enter.ts'
  const controls = input(document.getElementById('c'))
  const world = window.__world = { engaged: true, blocked: false, unread: 0 }
  const phone = createPhone({ hud: hud(controls), input: controls, hour: () => 12, engaged: () => world.engaged, driving: () => false, blocked: () => world.blocked })
  phone.registerApp({ id: 'messages', name: 'Messages', accent: '#fff', iconSvg: '', badge: () => world.unread, mount: () => ({}) })
  // The game's clock, which the check moves on by itself.
  let now = performance.now()
  performance.now = () => now
  const look = window.__look = (seconds = 0.6) => { for (let t = 0; t < seconds; t += 0.6) { now += 600; phone.frame(0.6) } }
  window.__skip = (ms) => { now += ms }
  window.__t = { phone, actions, beside: (on) => offerEnter('beside', on ? { verb: 'drive', name: 'Toro Furia', enter() {} } : null) }
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors: string[] = []
/** A browser of its own: nothing is kept in it yet. */
const player = async (options: BrowserContextOptions = {}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, ...options })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/__phone_hint__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  const visit = async () => { await page.goto(`${server.url}/__phone_hint__`); await page.waitForFunction(() => window.__ready === true) }
  await visit()
  /** What the line says after the phone's next look, and where; null where it is not seen. */
  const line = (after = 0.6) => page.evaluate((s) => {
    window.__look(s)
    const el = document.querySelector('.vw-enter-hint')
    if (!el?.checkVisibility()) return null
    const r = el.getBoundingClientRect()
    return { says: [...el.children].map((c) => c.textContent).join(' '), right: r.right, bottom: r.bottom }
  }, after)
  const html = (cls: string, on: boolean) => page.evaluate(({ cls, on }) => document.documentElement.classList.toggle(cls, on), { cls, on })
  return { ctx, page, visit, line, html }
}
/** Opens the phone one way in a new browser, and looks for the line then, after it is put away, and on the next visit. */
const opensBy = async (how: string, open: (page: Page) => Promise<unknown>) => {
  const p = await player()
  const before = await p.line()
  await open(p.page)
  const isOpen = await p.page.evaluate(() => window.__t.phone.open), during = await p.line()
  await p.page.evaluate(() => window.__t.phone.closePhone())
  const after = await p.line(3)
  await p.page.waitForTimeout(1200)
  await p.visit()
  const next = await p.line(3)
  check(before && isOpen && !during && !after && !next, `opened by ${how}: gone at once, and on the next visit (${JSON.stringify({ before: before?.says, isOpen, during, after, next })})`)
  await p.ctx.close()
}

try {
  console.log('A new player on foot, with a mouse and keys')
  const p = await player()
  let s = await p.line()
  check(s?.says === '↑ Open phone', `the line names the key (${s?.says})`)
  check(!!s && s.right < 1280 / 3 && s.bottom < 720 / 4, `at the top left (${JSON.stringify(s)})`)
  if (shots) await p.page.screenshot({ path: `${shots}/harness.png` })
  await p.page.evaluate(() => window.__t.actions.rebind('phone', 'F4'))
  s = await p.line()
  check(s?.says === 'F4 Open phone', `bound to another key, it names that one (${s?.says})`)
  await p.page.evaluate(() => window.__t.beside(true))
  s = await p.line()
  check(s?.says === 'F Drive the Toro Furia', `beside a car the line is the car's (${s?.says})`)
  await p.page.evaluate(() => window.__t.beside(false))
  s = await p.line()
  check(s?.says === 'F4 Open phone', `and the phone's again past it (${s?.says})`)

  console.log('\nNot where it is not wanted')
  for (const [cls, what] of [['riding', 'in a vehicle'], ['map-open', 'with the map open'], ['drawer', 'with the tools out'], ['choosing', 'with the wheel open'], ['first', 'on the landing'], ['mack-scene', 'in a scene of the story']]) {
    await p.html(cls, true)
    const at = await p.line(0), then = await p.line()
    await p.html(cls, false)
    const back = await p.line()
    check(!at && !then && back, `${what}: gone at once, and back after`)
  }
  await p.page.evaluate(() => document.getElementById('realm')!.classList.add('open'))
  check(!(await p.line(0)) && !(await p.line()), 'with Settings open: gone at once')
  await p.page.evaluate(() => document.getElementById('realm')!.classList.remove('open'))
  for (const [key, off] of [['blocked', true], ['engaged', false]] as const) {
    await p.page.evaluate(({ key, off }) => { window.__world[key] = off }, { key, off })
    check(!(await p.line()), `${key === 'blocked' ? 'where the phone cannot be opened' : 'before play'}: no`)
    await p.page.evaluate(({ key, off }) => { window.__world[key] = !off }, { key, off })
  }
  await p.page.evaluate(() => { window.__world.unread = 1 })
  const unread = await p.line()
  const key = await p.page.evaluate(() => { const t = document.querySelector('[data-panel="phone-trigger"]')!; return { seen: t.checkVisibility({ opacityProperty: true }), kbd: t.querySelector('.ph-trig-kbd')!.textContent } })
  check(!unread && key.seen && key.kbd === 'F4', `with a message unread the phone's own key shows and names it, not the line too (${JSON.stringify({ unread, key })})`)
  await p.page.evaluate(() => { window.__world.unread = 0 })
  check(!!(await p.line()), 'the message read elsewhere: the line again')
  await p.page.evaluate(() => { document.documentElement.dataset.input = 'pad' })
  await p.page.waitForTimeout(50)
  check(!(await p.line()), 'with a pad: no')
  await p.page.evaluate(() => { document.documentElement.dataset.input = 'keys' })
  await p.page.waitForTimeout(50)

  console.log('\nNot for good')
  await p.html('riding', true); await p.line(); await p.html('riding', false)
  check(!!(await p.line(15)) && !(await p.line(8)), 'it goes after twenty seconds on foot')
  check(!(await p.line(60)), 'and stays away while nothing else is opened')
  await p.html('riding', true); await p.line(); await p.html('riding', false)
  check(!!(await p.line()), 'out of a car it is said again')
  await p.line(30)
  await p.page.evaluate(() => window.__skip(5000))
  check(!!(await p.line()), 'and after a menu that paused play')
  // Play runs behind the loading cover for a while: in the city that took sixteen of the twenty seconds.
  await p.page.evaluate(() => { const cover = document.createElement('div'); cover.id = 'loading'; document.body.append(cover) })
  const covered = await p.line(30)
  await p.page.evaluate(() => document.getElementById('loading')!.classList.add('done'))
  check(!covered && !!(await p.line(15)), 'the time behind the loading cover is not counted')
  await p.page.evaluate(() => { window.__t.phone.openPhone('messages', false); window.__t.phone.closePhone() })
  check(!!(await p.line()), 'the story opening the phone by itself teaches nobody the key: still said')
  await p.ctx.close()

  console.log('\nGone with the first use')
  await opensBy('its key', (page) => page.keyboard.press('ArrowUp'))
  await opensBy('the phone\'s button', (page) => page.evaluate(() => document.querySelector<HTMLElement>('.ph-trig')!.click()))
  await opensBy('a message\'s card', (page) => page.evaluate(() => { window.__t.phone.notify({ appId: 'messages', title: 'a', body: 'b' }); document.querySelector<HTMLElement>('.ph-island')!.click() }))

  console.log('\nBy touch')
  const t = await player({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true })
  check(!(await t.line()), 'no line: the phone has a key on the screen')
  await t.ctx.close()
} finally {
  await browser.close()
  server.stop()
}
check(errors.length === 0, `no page errors (${errors.join(' | ') || 'none'})`)
if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nall passed')
process.exit(0)
