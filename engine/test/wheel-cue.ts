// The tool wheel's key is named beside the tool in hand until the wheel has been opened once (#2969). It was named only in
// the strip's title: six runs by players told nothing never opened the wheel.
//
//   node engine/test/wheel-cue.ts [--shots <dir>]
import { chromium, type BrowserContextOptions, type Page } from 'playwright'
import { mkdirSync } from 'node:fs'
import { arg, serve } from './kit.mjs'
import type { ActionStore } from '../page/actions.ts'
import type { PhoneOS } from '../page/phone.ts'
import type { PlayHud } from '../page/play-hud/weapons.ts'

interface World { engaged: boolean; riding: boolean; tool: number; pad: boolean }
/** What the page below puts up for the check. */
type Harness = Window & {
  __ready?: boolean
  __world: World
  __t: { hud: PlayHud; phone: PhoneOS; actions: ActionStore; phoneLine(on: boolean): void; beside(on: boolean): void; notify(text: string): void }
}

const shots: string | null = (arg as (name: string, fallback: null) => string | null)('shots', null)
if (shots) mkdirSync(shots, { recursive: true })
const failures: string[] = []
const check = (ok: unknown, what: string) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const HARNESS = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #6f8496; } canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; opacity: 0; }</style></head>
<body><canvas id="c"></canvas><div id="minimap" hidden></div>
<script type="module">
  import { input } from '/page/input.ts'
  import { hud as overlay } from '/page/hud.ts'
  import { realmControls } from '/page/realm-ui.ts'
  import { playHud } from '/page/play-hud.ts'
  import { createPhone } from '/page/phone.ts'
  import { actions } from '/page/actions.ts'
  import { offerEnter, offerPhone } from '/page/hud-enter.ts'
  const controls = input(document.getElementById('c'), { phone: matchMedia('(pointer: coarse)').matches })
  const watchers = new Set(), tools = ['6.7 Pistol', 'AK47', 'Powered Strike']
  const world = window.__world = { engaged: true, riding: false, tool: 0, pad: false }
  const device = Object.getOwnPropertyDescriptor(controls, 'device').get
  Object.defineProperty(controls, 'device', { configurable: true, get: () => world.pad ? 'pad' : device.call(controls) })
  let hour = 12
  const over = overlay(controls)
  const pickTool = (i) => { world.tool = i }, watch = (fn) => watchers.add(fn), tool = () => world.tool
  const ui = realmControls({
    march: { sun: { angle: 0 }, day: 1, rain: 0, fog: 0, cloud: 0, sky: null }, controls, hour: () => hour, setHour: (h) => { hour = h }, east: () => 0,
    tools, tool, pickTool, reset: () => {}, watch,
  })
  ui.fold(true)
  const me = { canEmote: false, emote: () => true, on: true, walk() {}, aloft: false, canopy: false, jet: { on: false, stalled: 0 }, lift: null, feet: { at: [0, 0, 0], yaw: 0, speed: 0 }, figure: { at: [0, 0, 0], yaw: 0, eye: [0, 0, 0], unseen: true }, standOff: 0, back: 0 }
  const hud = playHud({ ui, me, input: controls, project: () => null, fine: 1, tools, tool, pickTool, watch, engaged: () => world.engaged, vehicle: () => world.riding ? [] : null, experimental: false })
  const phone = createPhone({ hud: over, input: controls, hour: () => 12, engaged: () => world.engaged, driving: () => false, blocked: () => false })
  window.__t = {
    hud, phone, actions, phoneLine: offerPhone,
    beside: (on) => offerEnter('beside', on ? { verb: 'drive', name: 'Toro Furia', enter() {} } : null),
    notify: (text) => { const el = document.createElement('div'); el.id = 'asked'; el.className = 'vx-event-banner'; el.textContent = text; document.body.append(el) },
  }
  setInterval(() => { for (const fn of watchers) fn(16) }, 16)
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors: string[] = []
const world = (page: Page, now: Partial<World>) => page.evaluate((w) => { Object.assign((window as unknown as Harness).__world, w) }, now)
/** What the line says once the HUD has had time for a look, and where it and its strip are; null where it is not seen. */
const cue = async (page: Page, after = 400) => {
  await page.waitForTimeout(after)
  return page.evaluate(() => {
    const el = document.querySelector<HTMLElement>('.wheel-cue'), box = (e: Element) => { const r = e.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
    if (!el?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null
    // (What clips it away clips it from a touch too.)
    const r = el.getBoundingClientRect()
    el.style.pointerEvents = 'auto'
    const drawn = el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
    el.style.pointerEvents = ''
    return { drawn, says: [...el.children].map((c) => c.textContent).filter(Boolean).join(' '), at: box(el), strip: box(document.querySelector('#realm .held')!) }
  })
}
/** A browser of its own: nothing is kept in it yet. */
const player = async (options: BrowserContextOptions = {}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, ...options })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/__wheel_cue__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  const visit = async () => { await page.goto(`${server.url}/__wheel_cue__`); await page.waitForFunction(() => (window as unknown as Harness).__ready === true) }
  await visit()
  return { ctx, page, visit }
}
const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }) }
const isOpen = (page: Page) => page.evaluate(() => (window as unknown as Harness).__t.hud.choosing)
/** Opens the wheel one way in a new browser, and looks for the line then, after it is closed, and on the next visit. */
const opensBy = async (how: string, open: (page: Page) => Promise<unknown>, close: (page: Page) => Promise<unknown>) => {
  const p = await player()
  const before = await cue(p.page)
  await open(p.page)
  await p.page.waitForTimeout(350)
  const opened = await isOpen(p.page), during = await cue(p.page, 0)
  await close(p.page)
  const after = await cue(p.page), closed = !(await isOpen(p.page))
  await p.page.waitForTimeout(1200)
  await p.visit()
  const next = await cue(p.page, 800)
  check(before && opened && closed && !during && !after && !next, `opened by ${how}: gone at once, and on the next visit (${JSON.stringify({ before: before?.says, opened, closed, during, after, next })})`)
  await p.ctx.close()
}

try {
  for (const [width, height] of [[1280, 720], [3384, 1289]]) {
    console.log(`\nA new player with a tool in hand, ${width} x ${height}`)
    const { ctx, page } = await player({ viewport: { width, height } })
    const s = await cue(page)
    check(s?.says === 'Hold Tab Tools' && s.drawn, `the line names the key (${s?.says})`)
    check(s && s.at.right <= s.strip.left && s.at.left > width * 0.7 && s.at.top >= 0 && s.at.bottom < height / 6, `beside the strip, and not on it (${JSON.stringify(s)})`)
    await shot(page, `cue-${width}`)
    await page.evaluate(() => { (window as unknown as Harness).__t.actions.rebind('toolWheel', 'KeyG') })
    const other = await cue(page)
    check(other?.says === 'Hold G Tools', `bound to another key, it names that one (${other?.says})`)
    await shot(page, `cue-rebound-${width}`)
    // (A tool without a picture showed its first letter in a box there, which beside this line read as a second key.)
    const picture = () => page.evaluate(() => { const ic = document.querySelector<HTMLElement>('#realm .held .ic')!; return { drawn: !!ic.querySelector('svg.tool-ic')?.checkVisibility(), letter: ic.textContent } })
    const pistol = await picture()
    await world(page, { tool: 2 })
    const wide = await cue(page, 60), strike = await picture()
    check(pistol.drawn && !pistol.letter && !strike.drawn && !strike.letter, `no letter stands beside the key, for a tool with a picture or without (${JSON.stringify({ pistol, strike })})`)
    await shot(page, `cue-no-picture-${width}`)
    check(wide && Math.abs(wide.strip.left - wide.at.right - (s ? s.strip.left - s.at.right : 0)) < 1.5, `beside another tool's strip at once (${JSON.stringify(wide)})`)
    await ctx.close()
  }

  console.log('\nOne line at a time')
  const p = await player(), { page } = p
  const t = <K extends 'phoneLine' | 'beside'>(what: K, on: boolean) => page.evaluate(({ what, on }) => { (window as unknown as Harness).__t[what](on) }, { what, on })
  for (const [what, name] of [['phoneLine', "the phone's line"], ['beside', "a car's line"]] as const) {
    await t(what, true)
    const during = await cue(page, 60)
    await t(what, false)
    check(!during && await cue(page), `it waits for ${name}, and is back after`)
  }
  await page.evaluate(() => { (window as unknown as Harness).__t.notify('A line of a mission') })
  const during = await cue(page)
  await page.evaluate(() => { document.getElementById('asked')!.remove() })
  check(!during && await cue(page), 'and for a mission\'s line')

  console.log('\nNot where it is not wanted')
  await world(page, { riding: true })
  const inCar = await cue(page, 60)
  await world(page, { riding: false })
  check(!inCar && await cue(page), 'in a car: no')
  await world(page, { tool: -1 })
  const bare = await cue(page, 60)
  await world(page, { tool: 0 })
  check(!bare && await cue(page), 'with nothing in hand there is no strip, and no line')
  for (const [cls, what] of [['map-open', 'with the map open'], ['phone-open', 'with the phone open'], ['mack-scene', 'in a scene of the story'], ['first', 'on the landing']]) {
    await page.evaluate((c) => { document.documentElement.classList.add(c) }, cls)
    const at = await cue(page, 0)
    await page.evaluate((c) => { document.documentElement.classList.remove(c) }, cls)
    check(!at && await cue(page), `${what}: no`)
  }
  await page.evaluate(() => { document.getElementById('realm')!.classList.add('open') })
  const menu = await cue(page, 0)
  await page.evaluate(() => { document.getElementById('realm')!.classList.remove('open') })
  check(!menu && await cue(page), 'with Settings open: no')

  await world(page, { pad: true })
  const lb = await cue(page)
  await world(page, { pad: false })
  check(lb?.says === 'LB Tools' && (await cue(page))?.says === 'Hold Tab Tools', `with a pad it names the pad's button, which needs no hold (${lb?.says})`)

  console.log('\nA tap is not the wheel')
  await page.keyboard.press('Tab', { delay: 40 })
  const put = await cue(page), away = await page.evaluate(() => (window as unknown as Harness).__world.tool)
  await page.keyboard.press('Tab', { delay: 40 })
  const back = await cue(page)
  check(away === -1 && !put && back, `a tap puts the tool away and a second takes it back, and the line with it (${JSON.stringify({ away, put, back: back?.says })})`)
  await p.ctx.close()

  console.log('\nGone with the first use')
  await opensBy('its key, held, and let go on nothing', (q) => q.keyboard.down('Tab'), (q) => q.keyboard.up('Tab'))
  await opensBy('a click on the strip, and put away with Escape', (q) => q.evaluate(() => { document.querySelector<HTMLElement>('#realm .held')!.click() }), (q) => q.keyboard.press('Escape'))

  console.log('\nBy touch')
  const phone = await player({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true })
  check(!(await cue(phone.page)), 'no line: the tools have a key on the screen')
  await phone.ctx.close()
} finally {
  await browser.close()
  server.stop()
}
check(errors.length === 0, `no page errors (${errors.join(' | ') || 'none'})`)
if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nall passed')
process.exit(0)
