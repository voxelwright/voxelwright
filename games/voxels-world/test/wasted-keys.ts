// Whatever is pressed or held while the game has every key, the player can walk on afterwards (#3322). The real key
// stack, HUD, tool wheel, map and recovery in headless Chrome, with no world and no GPU. The keys are the browser's own
// presses: an event a script makes up does not move the focus, and the focus is what went wrong.
//
//   node games/voxels-world/test/wasted-keys.ts
import type { Page } from 'playwright'
import { loadPlaywright, serve } from '../../../engine/test/kit.mjs'
import type { Hud } from '../../../engine/page/hud.ts'
import type { Input } from '../../../engine/page/input.ts'
import type { MapSystem } from '../../../engine/page/minimap.ts'
import type { PlayHud } from '../../../engine/page/play-hud/weapons.ts'
import type { KnockedOut } from '../places/sf/main/knocked-out.ts'
import type { createRecovery } from '../places/sf/main/recovery.ts'

/** What the page below puts up for the check. */
type Harness = Window & {
  __ready?: boolean
  __t: {
    controls: Input; over: Hud; hud: PlayHud; map: MapSystem; recovery: ReturnType<typeof createRecovery>; knocked: KnockedOut
    world: { engaged: boolean }; made: number; flown: number; settings(open: boolean): void
  }
}
const { chromium } = (await loadPlaywright()) as unknown as typeof import('playwright')
const failures: string[] = []
const check = (ok: unknown, what: string) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const HARNESS = `<!doctype html><html data-hud class="arrived"><head><meta charset="utf-8">
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #6f8496 } canvas { position: fixed; inset: 0; width: 100vw; height: 100vh } [hidden] { display: none !important }</style></head>
<body><canvas id="c"></canvas><div id="hud"></div><div id="tools"></div>
<script type="module">
  for (const name of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage']) globalThis[name] ??= new Proxy({}, { get: () => 1 })
  const nothing = new Proxy(function () {}, { get: (_, key) => key === 'then' ? undefined : String(key).endsWith('Async') ? () => Promise.resolve(nothing) : nothing, apply: () => nothing })
  const getContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return kind === 'webgpu' ? null : getContext.call(this, kind, ...rest) }
  const { input } = await import('/page/input.ts')
  const { hud: overlay } = await import('/page/hud.ts')
  const { realmControls } = await import('/page/realm-ui.ts')
  const { playHud } = await import('/page/play-hud.ts')
  const { createMapSystem } = await import('/page/minimap.ts')
  const { buildTownMap } = await import('/page/nav-data.ts')
  const { createRecovery } = await import('/games/voxels-world/places/sf/main/recovery.ts')
  const { knockedOut } = await import('/games/voxels-world/places/sf/main/knocked-out.ts')
  const world = { engaged: true, tool: 0 }, t = window.__t = { world, made: 0, flown: 0 }
  const controls = t.controls = input(document.getElementById('c'))
  const over = t.over = overlay(controls)
  over.line.onask = () => { t.made++ }
  const watchers = new Set(), tools = ['6.7 Pistol', 'AK47', 'Fireball'], pickTool = (i) => { world.tool = i }, tool = () => world.tool, watch = (fn) => watchers.add(fn)
  const ui = realmControls({ march: { sun: { angle: 0 }, day: 1, rain: 0, fog: 0, cloud: 0, sky: null }, controls, hour: () => 12, setHour() {}, east: () => 0, tools, tool, pickTool, reset() {}, watch })
  ui.fold(true)
  t.settings = (open) => ui.fold(!open)
  const me = { id: 1, canEmote: false, emote: () => true, on: true, out: false, walk() {}, down() {}, aloft: false, canopy: false, jet: { on: false, stalled: 0 }, lift: null, feet: { at: [0, 11, 0], yaw: 0, speed: 0 }, figure: { at: [0, 0, 0], yaw: 0, eye: [0, 0, 0], unseen: true }, standOff: 0, back: 0 }
  t.hud = playHud({ ui, me, input: controls, project: () => null, fine: 1, tools, tool, pickTool, watch, engaged: () => world.engaged, vehicle: () => null, experimental: false })
  const town = buildTownMap({ ground_at: () => 50, feet_at: () => 50, top_at: () => 4, paving_at: () => 1 }, 0, 0)
  t.map = createMapSystem({ device: nothing, format: 'bgra8unorm', input: controls, hud: over, day: () => 1, engaged: () => true, paused: () => false, player: () => ({ x: 0, y: 6, z: 0, yaw: 0, speed: 0, driving: false, flying: false, drifting: false, slip: 0 }), onVisit() {}, markers: () => [] })
  t.map.setMapData(town)
  controls.always('KeyM', (e) => { if (!e.repeat) t.map.toggle(); return true })
  // (As the game's own fly key: it answers a repeat too.)
  controls.always('KeyF', () => { t.flown++; return true })
  const places = [{ kind: 'hospital', name: 'Test Hospital', x: 40, z: 0 }, { kind: 'police', name: 'Test Station', x: -40, z: 0 }]
  const pose = { x: 0, y: 3, z: 0, yaw: 0, pitch: 0 }
  t.recovery = createRecovery({
    core: { ground_at: () => 10, feet_at: () => 11, world_kind: (_x, y) => y <= 10 ? 7 : 0, world_solid: () => 0 }, inner: () => ({}), controls, me, alive: { riding: null }, pose, home: { x: 0, z: 0 }, hud: over,
    map: () => ({ places }), ensureMap: async () => true, available: () => true, racing: () => false, promptAllowed: () => true, outcomePending: () => false, occupied: () => false,
    prepare: async () => () => {}, jumpEye: (to) => Object.assign(pose, to), onRelocate() {}, onFacilityRecovered() { me.out = false },
  }, { holds: () => true, need: async () => true })
  t.knocked = knockedOut({ me, controls, live: () => true, leave() {}, well: () => false, hospital: (death) => t.recovery.onDeath(death) })
  let last = performance.now()
  setInterval(() => { const now = performance.now(), dt = Math.min(0.1, (now - last) / 1000); last = now; for (const fn of watchers) fn(16); t.knocked.frame(dt); t.recovery.frame(dt) }, 16)
  const sheet = document.createElement('style'); sheet.textContent = '#recovery-fade { position: fixed; inset: 0; z-index: 100; background: #000; opacity: 0; pointer-events: none } #recovery-fade.covered { opacity: 1; pointer-events: auto }'; document.head.append(sheet)
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true, args: ['--disable-gpu'] })
const errors: string[] = []
/** A page of its own, playing: nothing has the focus. */
const player = async (): Promise<Page> => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage()
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/__wasted_keys__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await page.goto(`${server.url}/__wasted_keys__`)
  await page.waitForFunction(() => (window as unknown as Harness).__ready === true, null, { timeout: 30_000 })
  return page
}
const busy = (page: Page, on: boolean) => page.waitForFunction((want) => (window as unknown as Harness).__t.recovery.busy === want, on, { polling: 5 })
const focus = (page: Page) => page.evaluate(() => { const a = document.activeElement; return !a || a === document.body ? '' : a.id || a.className || a.tagName })
const state = (page: Page) => page.evaluate(() => { const { over, hud, map, controls } = (window as unknown as Harness).__t; return { make: over.line.open, wheel: hud.choosing, map: map.open, top: controls.top, typed: document.querySelector<HTMLInputElement>('#line')!.value } })
/** They are back and walk on: W walks at once, lets go at once, and nothing has been opened. */
const walksOn = async (page: Page, what: string) => {
  const held = () => page.evaluate(() => (window as unknown as Harness).__t.controls.held('KeyW'))
  const still = !(await held())
  await page.keyboard.down('KeyW')
  const walks = await held()
  await page.keyboard.up('KeyW')
  const s = await state(page), on = await focus(page)
  check(still && walks && !(await held()) && !s.make && !s.wheel && !s.map && !s.typed && !on, `${what}: they walk on (${JSON.stringify({ still, walks, ...s, focus: on })})`)
}
type Moment = 'WASTED' | 'an arrest'
const begin = async (page: Page, moment: Moment) => {
  await page.evaluate((kind) => { (window as unknown as Harness).__t.recovery.release(kind, { x: 0, z: 0 }) }, moment === 'WASTED' ? 'wasted' as const : 'busted' as const)
  await busy(page, true)
}

try {
  for (const moment of ['WASTED', 'an arrest'] as const) {
    console.log(`\nDuring ${moment}`)
    for (const key of ['Tab', 'Shift+Tab']) {
      const page = await player()
      await begin(page, moment)
      for (let i = 0; i < 3; i++) await page.keyboard.press(key)
      const during = await page.evaluate(() => (window as unknown as Harness).__t.recovery.busy)
      await busy(page, false)
      check(during, `${key} three times while it lasted`)
      await walksOn(page, key)
      await page.context().close()
    }
  }

  console.log('\nEvery other key, and keys still held')
  {
    const page = await player()
    await begin(page, 'WASTED')
    const keys = ['Enter', 'Space', 'Slash', 'Backquote', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ControlLeft', 'F6', 'F7', 'F9', 'Escape', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => `Key${c}`), ...'1234567890'.split('').map((c) => `Digit${c}`)]
    for (const key of keys) await page.keyboard.press(key)
    const during = await page.evaluate(() => (window as unknown as Harness).__t.recovery.busy)
    await busy(page, false)
    check(during, `${keys.length} keys pressed while it lasted`)
    await walksOn(page, 'all of them')
    await page.context().close()
  }
  for (const key of ['Enter', 'Tab', 'KeyF']) {
    const page = await player()
    await begin(page, 'WASTED')
    await page.keyboard.down(key)
    await busy(page, false)
    // (A second `down` with no `up` is the keyboard's own repeat.)
    for (let i = 0; i < 3; i++) await page.keyboard.down(key)
    await page.waitForTimeout(300)
    const flown = await page.evaluate(() => (window as unknown as Harness).__t.flown)
    await page.keyboard.up(key)
    check(!flown, `${key} held on past it is no new press (${flown})`)
    await walksOn(page, `${key} held on past it`)
    await page.keyboard.press('KeyF')
    check(await page.evaluate(() => (window as unknown as Harness).__t.flown) === flown + 1, 'and its next press is one')
    await page.context().close()
  }
  {
    const page = await player()
    await page.keyboard.down('KeyW')
    await begin(page, 'WASTED')
    await page.keyboard.down('KeyW')
    await busy(page, false)
    await page.keyboard.down('KeyW')
    const walks = await page.evaluate(() => (window as unknown as Harness).__t.controls.held('KeyW'))
    await page.keyboard.up('KeyW')
    check(walks, 'W held all the way through walks on')
    await walksOn(page, 'and let go of')
    await page.context().close()
  }
  {
    const page = await player()
    await page.evaluate(() => { document.querySelector<HTMLElement>('#realm .held')!.focus() })
    check((await focus(page)).includes('held'), 'the tool key has the focus as they die')
    await begin(page, 'WASTED')
    await page.keyboard.press('Enter')
    await busy(page, false)
    await walksOn(page, 'Enter with the tool key in focus')
    await page.context().close()
  }

  console.log('\nLying knocked out, then WASTED')
  for (const key of ['Tab', 'Shift+Tab']) {
    const page = await player()
    await page.evaluate(() => { (window as unknown as Harness).__t.knocked.begin({ cause: 'weapon', from: { x: 0, z: 0 } } as Parameters<KnockedOut['begin']>[0]) })
    for (let i = 0; i < 3; i++) await page.keyboard.press(key)
    const s = await state(page)
    check(!s.make && !(await focus(page)), `${key} while they lie there opens nothing (${JSON.stringify(s)})`)
    // (With the focus elsewhere the key that gives up is not theirs: there is no WASTED to wait for.)
    if (s.make || await focus(page)) { await page.context().close(); continue }
    await page.waitForTimeout(1600)
    await page.keyboard.press('Space')
    await busy(page, true)
    await page.keyboard.press(key)
    await busy(page, false)
    await walksOn(page, key)
    await page.context().close()
  }

  console.log('\nWhere they are, once the picture is back (#3323)')
  for (const [moment, says] of [['WASTED', 'Recovered at Test Hospital.'], ['an arrest', 'Released at Test Station.']] as const) {
    const page = await player()
    await page.evaluate((line) => {
      const seen = { black: false, from: 0, to: 0 };
      (window as unknown as { __seen: typeof seen }).__seen = seen
      setInterval(() => {
        if (!document.querySelector('#notices')?.textContent?.includes(line)) return
        seen.black ||= document.querySelector('#recovery-fade')!.classList.contains('covered')
        seen.from ||= performance.now(); seen.to = performance.now()
      }, 10)
    }, says)
    await begin(page, moment)
    await busy(page, false)
    await page.waitForTimeout(3600)
    const seen = await page.evaluate(() => (window as unknown as { __seen: { black: boolean; from: number; to: number } }).__seen)
    check(!seen.black && seen.to - seen.from > 3000, `${moment}: "${says}" stands ${Math.round(seen.to - seen.from)} ms, none of it behind the black screen (${seen.black})`)
    await page.context().close()
  }

  console.log('\nTab where it is the browser\'s')
  {
    const page = await player()
    await page.keyboard.press('KeyM')
    const walk = async (key: string, times: number) => { const on: string[] = []; for (let i = 0; i < times; i++) { await page.keyboard.press(key); on.push(await page.evaluate(() => { const a = document.activeElement!; return a.closest('#world-map') ? a.getAttribute('aria-label') || a.textContent?.trim() || a.className : `outside: ${a.id || a.tagName}` })) } return on }
    const forth = await walk('Tab', 4), back = await walk('Shift+Tab', 2)
    check((await state(page)).map && new Set(forth).size === 4 && !forth.some((s) => s.startsWith('outside')), `the map: Tab goes through its controls (${forth.join(' | ')})`)
    check(back.join() === forth.slice(1, 3).reverse().join(), `and Shift+Tab back (${back.join(' | ')})`)
    // (The first Escape is the search's, which Tab went through.)
    await page.keyboard.press('Escape')
    if ((await state(page)).map) await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
    await walksOn(page, 'the map put away')

    await page.evaluate(() => { (window as unknown as Harness).__t.settings(true) })
    const inside: string[] = []
    for (let i = 0; i < 4; i++) { await page.keyboard.press('Tab'); inside.push(await page.evaluate(() => { const a = document.activeElement!; return a.closest('#realm-sky') ? a.id || a.getAttribute('aria-label') || a.textContent!.trim() : `outside: ${a.id || a.tagName}` })) }
    check(new Set(inside).size === 4 && !inside.some((s) => s.startsWith('outside')), `Settings: Tab goes through its controls (${inside.join(' | ')})`)
    await page.context().close()
  }
  {
    const page = await player()
    await page.keyboard.press('Enter')
    check((await state(page)).make, 'Enter opens the Make line in play')
    await page.keyboard.press('Escape')
    await page.evaluate(() => { (window as unknown as Harness).__t.world.engaged = false; (document.activeElement as HTMLElement | null)?.blur() })
    let tabs = 0
    while (tabs < 40 && await focus(page) !== 'line') { await page.keyboard.press('Tab'); tabs++ }
    check((await state(page)).make, `and where no mode takes Tab, Tab reaches it (${tabs} presses)`)
    await page.context().close()
  }
  {
    const page = await player()
    await page.evaluate(() => { void (window as unknown as Harness).__t.over.choose('Which one?', ['This', 'That']).then((i) => { document.body.dataset.picked = String(i) }) })
    const asks = () => page.evaluate(() => ({ up: !document.getElementById('choice')!.hidden, picked: document.body.dataset.picked ?? '' }))
    await page.keyboard.press('Tab')
    const up = await asks()
    await page.keyboard.press('Digit2')
    const done = await asks()
    check(up.up && !done.up && done.picked === '1', `a question with answers stays up over Tab and is answered by its number (${JSON.stringify({ up, done })})`)
    await page.context().close()
  }
} finally {
  await browser.close()
  server.stop()
}
check(errors.length === 0, `no page errors (${errors.join(' | ') || 'none'})`)
if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nall passed')
process.exit(0)
