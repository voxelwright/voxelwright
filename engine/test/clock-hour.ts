// With no hour set, every clock the player reads says the same (#3160): the phone and the car's screen said 12:00 while
// Settings said 13:30.
//
//   node --test test/clock-hour.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { clockHour, OWN_HOUR } from '../page/weather.ts'

const source = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

test('a clock with no hour set is at the hour of Settings\' slider', () => {
  // The slider puts the hour it is given on its nearest step (realm-ui/world.ts gives it `OWN_HOUR`).
  const step = Number(/step="([\d.]+)" aria-label="Time of day"/.exec(source('engine/page/realm-ui/markup.ts'))?.[1])
  assert.ok(step > 0, 'the slider\'s step is read')
  assert.equal(clockHour(null), Math.round(OWN_HOUR / step) * step)
  assert.equal(clockHour(undefined), clockHour(null))
  assert.equal(clockHour(0), 0, 'midnight is an hour')
  assert.equal(clockHour(7.3), 7.3)
})

test('the phone and the car\'s screen ask for it', () => {
  for (const [path, from] of [['games/voxels-world/places/sf/main/play-features.ts', 'phoneOs = createPhone({'], ['games/voxels-world/places/sf/main/map-nav.ts', "features.start('carplay', {"]]) {
    const all = source(path), at = all.indexOf(from)
    assert.ok(at > 0, `${from} is in ${path}`)
    assert.match(/\n\s+hour: (.*)/.exec(all.slice(at))![1], /^\(\) => clockHour\(/)
  }
})

// The quick menu's "Time ±30m" started from 12:00, so with 13:30 on the clock half an hour on was 12:30.
test('half an hour on from a clock with no hour set is 14:00', async () => {
  const wanted: number[] = [], sky = { hour: null, weather: 'clear', shared: false, glide: (h: number) => { wanted.push(h) } }
  // The city's own action, as it stands in the page that hands it to the menu.
  const own = /stepHour: (\(delta\) => .*),\n/.exec(source('games/voxels-world/places/sf/main/local-ui.ts'))![1]
  new Function('realmUi', 'getHour', 'clockHour', `return ${own}`)({ sky }, () => null, clockHour)(0.5)
  // The menu's, where the page hands it none: the real menu, on a stand-in page.
  const clicks = new Map<string, () => void>(), clock = { value: '' }
  const part = (sel: string): any => sel === '.qm-clock' ? clock : new Proxy({ addEventListener: (_: string, f: () => void) => { clicks.set(sel, f) }, querySelectorAll: () => [], getAttribute: () => null } as Record<string, unknown>, { get: (o, k) => o[k as string] ?? (() => undefined), set: () => true })
  const menu = { setAttribute() {}, append() {}, querySelector: part, querySelectorAll: () => [] }
  const before = { document: Reflect.get(globalThis, 'document'), addEventListener: globalThis.addEventListener }
  Object.assign(globalThis, { document: { createElement: () => menu, documentElement: part('html') }, addEventListener() {}, engine: { realmControls: { sky } } })
  try {
    const { quickMenu } = await import('../page/play-hud/quick-menu.ts')
    quickMenu({ ui: { root: part('ui') }, engaged: () => true, input: { always: () => () => {}, push: () => () => {} } } as unknown as Parameters<typeof quickMenu>[0], { matches: false } as MediaQueryList, () => false)
    clicks.get('.qm-hour-fwd')!()
    clicks.get('.qm-hour-back')!()
  } finally { Object.assign(globalThis, before, { engine: undefined }) }
  assert.deepEqual(wanted, [14, 14, 13])
  assert.equal(clock.value, '13:30', 'and its own clock says what it starts from')
})
