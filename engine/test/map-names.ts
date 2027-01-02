// On the full map a place's name is as good as its pin (#3160): a player pressed the name "Ferry Building", 49 px from its
// pin, and was sent to a free point beside it. The real map (page/minimap.ts) is run here on a stand-in page and canvas;
// where each name is, is read from what the map drew on that canvas, and the pointer's events go in as the browser sends them.
//
//   node --test test/map-names.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { MapData, MapPlace } from '../page/nav-data.ts'
import type { MapMarker, MapSystemOptions } from '../page/minimap/types.ts'

const W = 1280, H = 720
type Box = [number, number, number, number]
interface Drawn { names: Map<string, Box>; order: string[] }

/** Answers anything asked of it: the GPU, which has no part in this. */
const nothing: any = new Proxy(function () {}, {
  get: (_, key) => key === 'then' ? undefined : key === Symbol.toPrimitive ? () => 0 : String(key).endsWith('Async') ? () => Promise.resolve(nothing) : nothing,
  apply: () => nothing,
})

/** A canvas that keeps each name written on a plate of its own, and the plate. (A search result's has none: its letters are its box.) */
const paper = (out: Drawn) => {
  let at = [0, 0], plate: Box | null = null
  const kept: number[][] = []
  return new Proxy({
    save: () => { kept.push([...at]) }, restore: () => { at = kept.pop() ?? [0, 0] },
    translate: (x: number, y: number) => { at = [at[0] + x, at[1] + y] },
    setTransform: () => { at = [0, 0] },
    clearRect: () => { out.names.clear(); out.order.length = 0 },
    measureText: (text: string) => ({ width: text.length * 6.5 }),
    roundRect: (x: number, y: number, w: number, h: number) => { plate = [at[0] + x, at[1] + y, at[0] + x + w, at[1] + y + h] },
    fillText: (text: string, x: number, y: number) => { out.names.set(text, plate ?? [at[0] + x, at[1] + y - 6, at[0] + x + text.length * 6.5, at[1] + y + 6]); out.order.push(text); plate = null },
    createRadialGradient: () => ({ addColorStop() {} }),
  } as Record<string, unknown>, { get: (o, k) => o[k as string] ?? (() => {}), set: () => true })
}

class El {
  [key: string]: any
  on = new Map<string, ((e: any) => void)[]>()
  found = new Map<string, El>()
  dataset: Record<string, string> = {}
  hidden = false; textContent = ''; value = ''; innerHTML = ''; width = 0; height = 0; disabled = false
  clientWidth = W; clientHeight = H; offsetParent = null; isConnected = true; style = { setProperty() {}, removeProperty() {} }
  classes = new Set<string>()
  classList = { add: (...c: string[]) => c.forEach((x) => this.classes.add(x)), remove: (...c: string[]) => c.forEach((x) => this.classes.delete(x)), toggle: (c: string, on = !this.classes.has(c)) => { if (on) this.classes.add(c); else this.classes.delete(c) }, contains: (c: string) => this.classes.has(c) }
  drawn: Drawn = { names: new Map(), order: [] }
  addEventListener(type: string, f: (e: any) => void) { this.on.set(type, [...this.on.get(type) ?? [], f]) }
  fire(type: string, e: object) { for (const f of this.on.get(type) ?? []) f({ stopPropagation() {}, preventDefault() {}, ...e }) }
  querySelector(sel: string): El { let e = this.found.get(sel); if (!e) this.found.set(sel, e = new El()); return e }
  querySelectorAll() { return [] }
  getContext(kind: string) { return kind === 'webgpu' ? nothing : this.paper ??= paper(this.drawn) }
  getBoundingClientRect() { return { left: 0, top: 0, right: W, bottom: H, width: W, height: H } }
  appendChild(c: unknown) { return c }
  get lastElementChild() { return this.querySelector('last') }
  append() {} prepend() {} after() {} replaceChildren() {} remove() {} focus() {} blur() {} setAttribute() {} removeAttribute() {} setPointerCapture() {} scrollTo() {} scrollIntoView() {}
  getAttribute() { return null } contains() { return false } closest() { return null } matches() { return false }
}
const made: El[] = []
const body = new El(), root = new El()
Object.assign(globalThis, {
  document: { createElement: () => { const e = new El(); made.push(e); return e }, createTextNode: (data: string) => ({ data, textContent: data }), querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, addEventListener() {}, body, head: body, documentElement: root, activeElement: null },
  matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, getComputedStyle: () => ({}), innerWidth: W, innerHeight: H, devicePixelRatio: 1,
  HTMLElement: El, HTMLInputElement: class {}, HTMLTextAreaElement: class {}, HTMLButtonElement: class {}, Path2D: class {},
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
})
Object.assign(globalThis, { window: Object.assign({}, globalThis, { addEventListener() {}, visualViewport: null }) })
for (const name of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage']) (globalThis as any)[name] ??= new Proxy({}, { get: () => 1 })

/** The page's clock, which a hover moves on: the map looks at one some twenty times a second. */
let ahead = 0
const clock = performance.now.bind(performance)
performance.now = () => clock() + ahead

const { createMapSystem } = await import('../page/minimap.ts')
const { buildTownMap } = await import('../page/nav-data.ts')

const place = (name: string, x: number, z: number, kind: MapPlace['kind'] = 'landmark'): MapPlace => ({ name, x, z, kind, featured: true })
/** Metres a pixel as the map opens, straight down. */
const M = 2 * 384 / H
const PLACES = [place('Harbour Exchange Hall', 0, -120), place('Old Mint Museum', -210, 60), place('Orchard Park', 120, 40, 'park')]
const GARAGE: MapMarker = { x: -180, z: -60, name: 'Pacific Auto Repair', colour: '#FF9F2E', glyph: 'M0 0' }
const STORE: MapMarker = { x: 190, z: 150, name: 'Northside Auto Store', colour: '#5eead4', glyph: 'M0 0', kind: 'store' }

interface At { x: number; y: number; id?: number; type?: 'mouse' | 'touch'; shift?: boolean }
/** The full map, open over a town with these places. */
const open = (places: MapPlace[], more: Partial<MapSystemOptions> = {}) => {
  made.length = 0
  const opts = {
    device: nothing, format: 'bgra8unorm', input: { push: () => () => {} }, hud: { notice() {} }, day: () => 1, engaged: () => true, paused: () => false,
    player: () => ({ x: 0, y: 6, z: 0, yaw: 0, speed: 0, driving: false, flying: false }), ...more,
  } as unknown as MapSystemOptions
  const map = createMapSystem(opts)
  const town: MapData = buildTownMap({ ground_at: () => 50, feet_at: () => 50, top_at: () => 4, paving_at: () => 1 }, 0, 0)
  town.places = places
  map.setMapData(town)
  const wm = made.find((e) => e.found.has('.wm-stage'))!, stage = wm.querySelector('.wm-stage'), drawn = wm.querySelector('.wm-ov').drawn, pill = wm.querySelector('.wm-hover-pill')
  const settle = (n = 90) => { for (let i = 0; i < n; i++) map.frame(0.05) }
  const begin = async () => { settle(1); await new Promise((r) => setTimeout(r, 0)); settle() }
  const send = (type: string, { x, y, id = 1, type: pointerType = 'mouse', shift = false }: At) => stage.fire(type, { clientX: x, clientY: y, pointerId: id, pointerType, button: 0, shiftKey: shift })
  const press = (x: number, y: number, type: At['type'] = 'mouse') => { send('pointerdown', { x, y, type }); send('pointerup', { x, y, type }) }
  /** The line under the map for a mouse there. */
  const hover = (x: number, y: number) => { ahead += 50; send('pointermove', { x, y }); settle(1); return pill.hidden ? '' : pill.textContent }
  /** What a press there picks: a name of the map's, or null for a free point. Leaves nothing chosen. */
  const picks = (x: number, y: number, type: At['type'] = 'mouse') => {
    map.clearDestination(); settle(1); press(x, y, type)
    const d = map.destination, known = [...places, GARAGE, STORE].find((p) => p.name === d?.name && p.x === d.x && p.z === d.z)
    assert.ok(d, `a press at ${x.toFixed(0)}, ${y.toFixed(0)} chooses something`)
    map.clearDestination(); settle(1)
    return known?.name ?? null
  }
  const name = (n: string): Box => { const b = drawn.names.get(n); assert.ok(b, `the name "${n}" is drawn`); return [...b] as Box }
  return { map, stage, drawn, settle, begin, send, press, hover, picks, name }
}
const mid = (b: Box) => (b[1] + b[3]) / 2
type Map_ = ReturnType<typeof open>
const shown = async (places: MapPlace[], more: Partial<MapSystemOptions> = {}) => { const m = open(places, more); m.map.toggle(true); await m.begin(); return m }

const VIEWS: [string, (m: Map_) => void][] = [
  ['as it opens', () => {}],
  ['zoomed in', (m) => { for (let i = 0; i < 2; i++) m.stage.fire('wheel', { clientX: W / 2, clientY: H / 2, deltaY: -140 }) }],
  ['turned and tilted', (m) => { m.send('pointerdown', { x: 600, y: 300, shift: true }); for (const k of [1, 2, 3, 4]) m.send('pointermove', { x: 600 + k * 30, y: 300 - k * 20, shift: true }); m.send('pointerup', { x: 720, y: 220, shift: true }) }],
]
for (const [view, look] of VIEWS) test(`a press or a hover anywhere on a drawn name is its place's, and just outside it is empty map: ${view}`, async () => {
  const m = await shown(PLACES)
  look(m); m.settle()
  let tried = 0
  for (const p of PLACES) {
    if (!m.drawn.names.has(p.name)) continue
    tried++
    const b = m.name(p.name), y = mid(b), says = `${p.name} · Click to route`
    assert.ok(b[2] - b[0] > 60, 'the far end is well beyond the pin')
    for (const [x, at] of [[b[2] - 2, y], [b[2] - 2, b[1] + 1], [(b[0] + b[2]) / 2, b[3] - 1]]) {
      assert.equal(m.picks(x, at), p.name, `a press on "${p.name}" at ${x - b[0]} px along it`)
      assert.equal(m.hover(x, at), says, 'a hover there says the same')
    }
    assert.equal(m.hover(b[0] - 5, y), says, 'as one on its pin does')
    // Empty map has the name of no place, by press or by hover.
    m.hover(4, H - 4)
    assert.equal(m.picks(b[2] + 3, y), null, `3 px past the end of "${p.name}" is a free point`)
    assert.ok(!m.hover(b[2] + 3, y).includes(p.name), 'and a hover there does not name it')
  }
  assert.ok(tried >= (view === 'as it opens' ? 3 : 2), `${tried} names were drawn`)
})

// The second place's pin is under the first one's name; its own name has no room and is not drawn until it is pointed at.
const LONG = place('Harbour Exchange Hall', -60, -40), UNDER = place('Customs House', -60 + 70 * M, -40)
test('a pin under another place\'s name wins, and a name that is not drawn cannot be picked', async () => {
  const m = await shown([LONG, UNDER]), b = m.name(LONG.name), pinX = b[0] - 5 + 70, y = mid(b)
  assert.ok(pinX > b[0] && pinX < b[2] && !m.drawn.names.has(UNDER.name), 'the pin is under the name, its own name is hidden')
  assert.equal(m.picks(pinX, y), UNDER.name)
  assert.equal(m.picks(pinX - 30, y), LONG.name, 'the rest of the name is its own place\'s')
  assert.equal(m.picks(b[2] - 1, y), LONG.name)
  assert.equal(m.picks(pinX + 85, y), null, 'where the hidden name would be is empty map')
  assert.equal(m.hover(pinX, y), `${UNDER.name} · Click to route`)
  m.hover(4, H - 4)
  assert.equal(m.hover(pinX - 30, y), `${LONG.name} · Click to route`)
})

test('where two names overlap the one on top is picked, and hover and press agree all over both', async () => {
  for (const places of [[LONG, UNDER], [UNDER, LONG]]) {
    const m = await shown(places)
    // Pointed at, a place shows its name whatever is there.
    const [first, last] = places, second = m.drawn.names.has(LONG.name) && !m.drawn.names.has(UNDER.name) ? UNDER : LONG
    const pin = second === UNDER ? m.name(LONG.name)[0] - 5 + 70 : m.name(UNDER.name)[0] - 5 - 70
    const y = mid(m.name(second === UNDER ? LONG.name : UNDER.name))
    m.hover(pin, y)
    const a = m.name(first.name), b = m.name(last.name), both: Box = [Math.max(a[0], b[0]), a[1], Math.min(a[2], b[2]), a[3]]
    assert.ok(both[2] - both[0] > 20 && m.drawn.order.indexOf(last.name) > m.drawn.order.indexOf(first.name), 'the two names overlap, the last place\'s on top')
    // (Clear of the pins, and with both names still up.)
    const x = both[0] + 14
    assert.equal(m.hover(x, y + 7), `${last.name} · Click to route`)
    for (let at = a[0] - 30; at < Math.max(a[2], b[2]) + 30; at += 9) for (const dy of [-16, -7, 0, 7]) {
      const said = m.hover(at, y + dy)
      m.press(at, y + dy)
      const got = m.map.destination!, hovered = places.find((p) => said === `${p.name} · Click to route`)
      // (A free point may be called after the place it is near: it is its spot that tells.)
      assert.equal(places.find((p) => p.x === got.x && p.z === got.z)?.name, hovered?.name, `at ${at.toFixed(0)}, ${dy}: the hover said "${said}", the press chose "${got.name}"`)
      m.map.clearDestination()
    }
  }
})

test('a garage and a store are the same by pin and by name, by hover and by press', async () => {
  const m = await shown([], { markers: () => [GARAGE, STORE] })
  for (const p of [GARAGE, STORE]) {
    const b = m.name(p.name), y = mid(b), right = b[2]
    for (const x of [right - 1, (b[0] + b[2]) / 2, b[0] - 14]) {
      assert.equal(m.picks(x, y), p.name, `a press ${(x - b[0]).toFixed(0)} px along "${p.name}"`)
      assert.equal(m.hover(x, y), `${p.name} · Click to route`)
    }
    assert.equal(m.picks(right + 3, y), null)
  }
})

test('a search result is picked by its name', async () => {
  const m = await shown([]), shop = (n: string, x: number, z: number) => ({ n, c: 'service', t: 'AUTO BODY', x, z, nx: 0, nz: 1, w: 8, sw: 4, h: 3, s: 0, p: 'b', bl: 0, a: '1 Mission St' })
  m.map.setPlacesData({ version: 1, frame: 'town', styles: [], plazas: [], shops: [shop('Bayview Body Works', 60, -60), shop('Mission Collision', -90, 50)] } as unknown as Parameters<typeof m.map.setPlacesData>[0])
  m.map.search('Bayview Body Works'); m.settle()
  const b = m.name('Bayview Body Works')
  m.press(b[2] - 2, mid(b))
  assert.deepEqual([m.map.destination?.x, m.map.destination?.z], [60, -60])
})

test('a finger picks a name, with room round it; a drag, a pinch, a turn and a press taken back pick nothing', async () => {
  const m = await shown(PLACES), p = PLACES[0], b = m.name(p.name), x = b[2] - 4, y = mid(b), none = (what: string) => assert.equal(m.map.destination, null, what)
  assert.equal(m.picks(x, y, 'touch'), p.name)
  assert.equal(m.picks(x, b[3] + 9, 'touch'), p.name, 'a little below it too')
  assert.equal(m.picks(x, b[3] + 9), null, 'where a mouse is on empty map')
  assert.equal(m.picks(x, b[3] + 20, 'touch'), null)
  for (const type of ['mouse', 'touch'] as const) {
    m.send('pointerdown', { x, y, type }); m.send('pointermove', { x: x + 12, y, type }); m.send('pointermove', { x, y, type }); m.send('pointerup', { x, y, type })
    none(`a ${type} drag`)
    m.settle()
  }
  m.send('pointerdown', { x, y, type: 'touch' }); m.send('pointerdown', { x: x + 90, y, id: 2, type: 'touch' })
  m.send('pointerup', { x: x + 90, y, id: 2, type: 'touch' }); m.send('pointerup', { x, y, type: 'touch' })
  none('two fingers')
  m.send('pointerdown', { x, y, shift: true }); m.send('pointerup', { x, y, shift: true })
  none('a turn')
  m.send('pointerdown', { x, y, type: 'touch' }); m.send('pointercancel', { x, y, type: 'touch' })
  none('a press the browser took back')
})

test('the tag over the chosen place is its name: a press on it does not move the route', async () => {
  const m = await shown(PLACES), p = PLACES[1]
  for (const [x, z, name] of [[p.x, p.z, p.name], [40, 90, 'A spot of mine']] as const) {
    m.map.setDestination(x, z, name); m.settle()
    const tag = [...m.drawn.names.keys()].find((t) => t.startsWith(`${name} · `))!, b = m.name(tag)
    m.press(b[2] - 2, mid(b))
    assert.deepEqual(m.map.destination, { x, z, name })
  }
  // The pin of a free point still lets go of it.
  const b = m.name([...m.drawn.names.keys()].find((t) => t.startsWith('A spot of mine'))!), foot = [(b[0] + b[2]) / 2, b[1] + 56] as const
  assert.equal(m.hover(...foot), 'A spot of mine · Click to clear')
  m.press(...foot)
  assert.equal(m.map.destination, null)
})

test('a name picks the place to start from too', async () => {
  const m = open(PLACES), chosen: string[] = []
  m.map.openForEntry({ initial: { x: 20, z: 60, name: 'The pier' }, onSelect: (t) => { chosen.push(t.name) }, onStart() {}, onCancel() {} })
  await m.begin()
  const p = PLACES.find((q) => m.drawn.names.has(q.name))!, b = m.name(p.name)
  assert.equal(m.hover(b[2] - 2, mid(b)), p.name)
  m.press(b[2] - 2, mid(b))
  assert.deepEqual(chosen, [p.name])
})

test('another player\'s name comes before a place\'s pin under it', async () => {
  const who = { by: 'ada', name: 'Ada', x: PLACES[0].x, z: PLACES[0].z, yaw: 0, colour: '#ff00aa', riding: false }
  const m = await shown(PLACES, { people: () => [who] } as Partial<MapSystemOptions>), b = m.name('Ada')
  assert.equal(m.hover((b[0] + b[2]) / 2, mid(b)), 'Ada · Click to route or go to them')
  m.press((b[0] + b[2]) / 2, mid(b))
  assert.equal(m.map.destination, null, 'it is their card that opens, not a route')
})
