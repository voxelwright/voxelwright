// On the full map a place's name is as good as its pin (#3160): a player pressed the name "Ferry Building", 49 px from its
// pin, and was sent to a free point beside it. The real map (page/minimap.ts) is run here on a stand-in page and canvas;
// where each name is, is read from what the map drew on that canvas, and the pointer's events go in as the browser sends them.
//
//   node --test test/map-names.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { MapData, MapPlace } from '../page/nav-data.ts'
import { FINGER_REACH, PIN_REACH, targetAt, type DrawnTarget, type MapHit, type PickBox } from '../page/minimap/pick.ts'
import type { MapMarker, MapSystemOptions } from '../page/minimap/types.ts'

let W = 1280, H = 720
type Box = [number, number, number, number]
interface Drawn { names: Map<string, Box>; order: string[]; arcs: { x: number; y: number; r: number }[] }

/** Answers anything asked of it: the GPU, which has no part in this. */
const nothing: any = new Proxy(function () {}, {
  get: (_, key) => key === 'then' ? undefined : key === Symbol.toPrimitive ? () => 0 : String(key).endsWith('Async') ? () => Promise.resolve(nothing) : nothing,
  apply: () => nothing,
})

/** A canvas that keeps each circle, each name written on a plate of its own, and the plate. (A search result's has none: its letters are its box.) */
const paper = (out: Drawn) => {
  let at = [0, 0], plate: Box | null = null
  const kept: number[][] = []
  return new Proxy({
    save: () => { kept.push([...at]) }, restore: () => { at = kept.pop() ?? [0, 0] },
    translate: (x: number, y: number) => { at = [at[0] + x, at[1] + y] },
    setTransform: () => { at = [0, 0] },
    clearRect: () => { out.names.clear(); out.order.length = 0; out.arcs.length = 0 },
    arc: (x: number, y: number, r: number) => { out.arcs.push({ x: at[0] + x, y: at[1] + y, r }) },
    measureText: (text: string) => ({ width: text.length * 6.5 }),
    roundRect: (x: number, y: number, w: number, h: number) => { plate = [at[0] + x, at[1] + y, at[0] + x + w, at[1] + y + h] },
    fillText: (text: string, x: number, y: number) => { const on = plate && at[0] + x >= plate[0] && at[0] + x <= plate[2]; out.names.set(text, on ? plate! : [at[0] + x, at[1] + y - 6, at[0] + x + text.length * 6.5, at[1] + y + 6]); out.order.push(text); plate = null },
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
  drawn: Drawn = { names: new Map(), order: [], arcs: [] }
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
/** The full map over a town with these places, not yet open. */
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
  const picks = (x: number, y: number, type: At['type'] = 'mouse', markers: MapMarker[] = [GARAGE, STORE]) => {
    map.clearDestination(); settle(1); press(x, y, type)
    const d = map.destination, known = [...places, ...markers].find((p) => p.name === d?.name && p.x === d.x && p.z === d.z)
    assert.ok(d, `a press at ${x.toFixed(0)}, ${y.toFixed(0)} chooses something`)
    map.clearDestination(); settle(1)
    return known?.name ?? null
  }
  const name = (n: string): Box => { const b = drawn.names.get(n); assert.ok(b, `the name "${n}" is drawn`); return [...b] as Box }
  /** The search results with a ring of light round them: those pointed at. */
  const lit = () => drawn.arcs.filter((a) => a.r === 19 || a.r === 20).map(({ x, y }) => ({ x, y }))
  return { map, wm, stage, drawn, settle, begin, send, press, hover, picks, name, lit }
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

const shop = (n: string, x: number, z: number) => ({ n, c: 'service', t: 'AUTO BODY', x, z, nx: 0, nz: 1, w: 8, sw: 4, h: 3, s: 0, p: 'b', bl: 0, a: '1 Mission St' })

test('a search result is picked by its name', async () => {
  const m = await shown([])
  m.map.setPlacesData({ version: 1, frame: 'town', styles: [], plazas: [], shops: [shop('Bayview Body Works', 60, -60), shop('Mission Collision', -90, 50)] } as unknown as Parameters<typeof m.map.setPlacesData>[0])
  m.map.search('Bayview Body Works'); m.settle()
  const b = m.name('Bayview Body Works')
  m.press(b[2] - 2, mid(b))
  assert.deepEqual([m.map.destination?.x, m.map.destination?.z], [60, -60])
})

test('a finger picks a name, with room round it; a drag, a pinch, a turn and a press taken back pick nothing', async () => {
  const m = await shown(PLACES), p = PLACES[0], b = m.name(p.name), x = b[2] - 4, y = mid(b), none = (what: string) => assert.equal(m.map.destination, null, what)
  assert.equal(m.picks(x, y, 'touch'), p.name)
  assert.equal(m.picks(x, b[3] + 5, 'touch'), p.name, 'a little below it too')
  assert.equal(m.picks(x, b[3] + 5), null, 'where a mouse is on empty map')
  // (The distance is written out: with more room than this round each name, a phone's map has too few free points.)
  assert.equal(m.picks(x, b[3] + 9.5, 'touch'), null, '9.5 px below it is empty map')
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

test('the pin of a free point is pressed before a name behind it, all over the pin', async () => {
  const m = await shown([], { markers: () => [GARAGE] }), at = m.name(GARAGE.name), x0 = (at[0] + at[2]) / 2, y0 = mid(at)
  // Set down so that the head of its pin, 18 px over the spot, is on the middle of the garage's name.
  const [x, z] = [(x0 - W / 2) * M, (y0 + 18 - H / 2) * M]
  for (const [dx, dy] of [[0, 0], [-7, 0], [7, 0], [0, -6], [0, 5]]) {
    m.map.setDestination(x, z, 'A spot of mine'); m.settle()
    const tag = m.name([...m.drawn.names.keys()].find((t) => t.startsWith('A spot of mine'))!), b = m.name(GARAGE.name), px = (tag[0] + tag[2]) / 2 + dx, py = tag[1] + 56 - 18 + dy
    assert.ok(px > b[0] && px < b[2] && py > b[1] && py < b[3], `${dx}, ${dy} from the middle of the pin is on the name too`)
    assert.equal(m.hover(px, py), 'A spot of mine · Click to clear')
    m.press(px, py)
    assert.equal(m.map.destination, null, `a press ${dx}, ${dy} from the middle of the pin lets go of it`)
  }
  m.map.setDestination(x, z, 'A spot of mine'); m.settle()
  const b = m.name(GARAGE.name)
  m.press(b[2] - 3, mid(b))
  assert.equal(m.map.destination?.name, GARAGE.name, 'the rest of the name is still the garage\'s')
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

// ── What a second reading of #3160 found ──
const at = (x: number, y: number, r: number): DrawnTarget['pin'] => ({ x, y, r, reach: PIN_REACH })
const landmark = (name: string, pin: DrawnTarget['pin'], box: PickBox | null): DrawnTarget => ({ target: { kind: 'place', place: place(name, 0, 0) }, pin, name: box })
const garage = (name: string, pin: DrawnTarget['pin'], box: PickBox | null): DrawnTarget => ({ target: { kind: 'marker', marker: { ...GARAGE, name } }, pin, name: box })
const called = (hit: MapHit | null) => hit && (hit.target.kind === 'place' ? hit.target.place.name : hit.target.kind === 'marker' ? hit.target.marker.name : hit.target.kind)

test('a near miss is the nearest edge\'s, a pin\'s or a name\'s alike; the kind only settles a tie', () => {
  // A finger a tenth of a pixel beside one garage's badge, another's name a few pixels off.
  const beside = [garage('Near', at(100, 100, 12), null), garage('Far', at(60, 124, 12), [75, 118, 160, 134])]
  assert.equal(called(targetAt(beside, 100, 112.1, true)), 'Near')
  assert.equal(called(targetAt(beside, 100, 117, true)), 'Far', 'and nearer the name, the name\'s')
  // A click just beside a landmark's dot, a garage's badge 11 px off.
  const dot = [garage('Garage', at(100, 100, 12), null), landmark('Hall', at(128, 100, 4.8), null)]
  assert.equal(called(targetAt(dot, 123, 100)), 'Hall')
  assert.equal(called(targetAt(dot, 113, 100)), 'Garage')
  const even = [landmark('Hall', at(120, 100, 5), null), garage('Garage', at(90, 100, 5), null)]
  for (const drawn of [even, [...even].reverse()]) assert.equal(called(targetAt(drawn, 105, 100)), 'Garage')
})

/** The same look again and again with the pointer held still: what it says, and where the names are. */
const again = (m: Map_, x: number, y: number) => Array.from({ length: 5 }, () => JSON.stringify([m.hover(x, y), m.lit(), ...m.drawn.names]))

test('pointing at the same spot by a park says the same each time', async () => {
  const park = PLACES[2], m = await shown([park, place('South Hall', park.x, park.z + 35 * M)]), still = m.name(park.name), px = W / 2 + park.x / M, py = H / 2 + park.z / M
  for (let dy = -36; dy <= 46; dy += 3.5) for (const dx of [-24, -11, 0, 11]) {
    const [first, ...rest] = again(m, px + dx, py + dy)
    for (const r of rest) assert.equal(r, first, `at ${dx}, ${dy}`)
    assert.deepEqual(m.name(park.name), still, 'its name stays where it is')
  }
})

const SHOPS = [shop('Alpha Auto Body', 0, 0), shop('Alpha Auto Repair', 8, 5), shop('Alpha Auto Works', -5, 6), shop('Alpha Tyre House', 90, 60)]
/** A map with three results in one badge and one alone. */
const found = async (places: MapPlace[] = []) => {
  const m = await shown(places)
  m.map.setPlacesData({ version: 1, frame: 'town', styles: [], plazas: [], shops: SHOPS } as unknown as Parameters<typeof m.map.setPlacesData>[0])
  m.map.search('Alpha'); m.settle()
  const pin = (r: number) => { const a = m.drawn.arcs.find((c) => c.r === r); assert.ok(a, `a pin of ${r} px is drawn`); return a }
  return { m, badge: pin(13.5), alone: pin(11.5) }
}

test('pointing at the same spot by a search result or a badge of several lights the same each time, and no name moves', async () => {
  const { m, badge, alone } = await found()
  for (const [pin, name] of [[badge, 'Alpha Auto Body'], [alone, 'Alpha Tyre House']] as const) {
    m.hover(4, H - 4)
    const still = m.name(name)
    for (let dx = -26; dx <= 40; dx += 3.2) for (const dy of [-14.5, -9, 0, 9]) {
      const [first, ...rest] = again(m, pin.x + dx, pin.y + dy)
      for (const r of rest) assert.equal(r, first, `at ${dx.toFixed(1)}, ${dy} from ${name}`)
      assert.deepEqual(m.name(name), still, `${name} stays where it is, pointed at from ${dx.toFixed(1)}, ${dy}`)
    }
  }
})

test('a press on a search result or a badge of several does what the hover lit', async () => {
  const seen = new Set<string>()
  for (const which of ['badge', 'alone'] as const) for (const [dx, dy] of [[0, 0], [13, 0], [-20, 3], [25, -4], [60, 0], [0, 23], [0, 40]]) {
    const all = await found(), { m } = all, pin = all[which], span = m.map.camera().span
    m.hover(pin.x + dx, pin.y + dy)
    const lit = m.lit()
    m.press(pin.x + dx, pin.y + dy); m.settle()
    const d = m.map.destination, tyre = SHOPS[3]
    const did = d && d.x === tyre.x && d.z === tyre.z ? 'alone' : !d && m.map.camera().span < span * 0.9 ? 'badge' : d ? 'free' : 'nothing'
    assert.equal(did, lit.length === 0 ? 'free' : Math.hypot(lit[0].x - all.badge.x, lit[0].y - all.badge.y) < 1 ? 'badge' : 'alone', `${dx}, ${dy} from the ${which}`)
    seen.add(did)
  }
  assert.deepEqual([...seen].sort(), ['alone', 'badge', 'free'])
})

test('a search cleared or typed over leaves none of its results to press or point at', async () => {
  const ways: [string, (m: Map_) => void][] = [
    ['cleared', (m) => m.wm.querySelector('.wm-search-clear').fire('click', {})],
    ['typed over', (m) => { const box = m.wm.querySelector('.wm-search-input'); box.value = 'Alph'; box.fire('input', {}) }],
  ]
  for (const [way, change] of ways) for (const which of ['alone', 'badge'] as const) {
    const all = await found(), { m } = all, { x, y } = all[which]
    change(m)
    m.press(x, y)
    const d = m.map.destination
    assert.ok(d, `${way}: a press where the ${which} was sets a free point`)
    assert.ok(!SHOPS.some((k) => k.x === d.x && k.z === d.z), `${way}: and not a result that is gone (${d.name})`)
    const other = await found(), spot = other[which]
    change(other.m)
    assert.doesNotMatch(other.m.hover(spot.x, spot.y), /Alpha/, `${way}: nor does a hover name it`)
    assert.deepEqual(other.m.lit(), [], `${way}: or light it`)
  }
})

test('opened again at once, started over or searched, the map has nothing left of the view before', async () => {
  const p = PLACES[0], old = (d: { x: number; z: number } | null | undefined) => PLACES.find((k) => k.x === d?.x && k.z === d.z)?.name, spot = (m: Map_) => { const b = m.name(p.name); return [b[2] - 2, mid(b)] as const }
  const m = await shown(PLACES), [x, y] = spot(m)
  m.hover(x, y)
  m.map.toggle(false); m.map.toggle(true)
  m.press(x, y)
  assert.equal(old(m.map.destination), undefined, 'a press before it has drawn a thing picks no place of the view before')
  m.map.clearDestination(); m.settle()
  const [x2, y2] = spot(m)
  assert.equal(m.picks(x2, y2), p.name, 'and after that it does again')
  // What was pointed at goes too: over search results a place is drawn only while it is pointed at.
  for (const between of [() => { m.map.toggle(false); m.map.toggle(true) }, () => {}]) {
    m.map.toggle(false); m.map.toggle(true); m.settle()
    m.hover(...spot(m))
    between()
    m.map.setPlacesData({ version: 1, frame: 'town', styles: [], plazas: [], shops: SHOPS } as unknown as Parameters<typeof m.map.setPlacesData>[0])
    m.map.search('Alpha'); m.press(x2, y2)
    assert.equal(old(m.map.destination), undefined, 'nor does a press before the results are drawn')
    m.map.clearDestination(); m.settle()
    assert.ok(m.drawn.names.has('Alpha Tyre House') && !m.drawn.names.has(p.name), 'the place pointed at before is not among the results')
    m.map.toggle(false); await new Promise((r) => setTimeout(r, 0))
    Object.assign(m, await shown(PLACES))
  }
  // Picking where to start, and the map after that.
  const n = await shown(PLACES), chosen: { x: number; z: number }[] = [], [nx, ny] = spot(n)
  n.hover(nx, ny)
  n.map.openForEntry({ initial: { x: 20, z: 60, name: 'The pier' }, onSelect: (t) => { chosen.push(t) }, onStart() {}, onCancel() {} })
  n.press(nx, ny)
  assert.deepEqual(chosen.map(old), [undefined], 'nothing of the map before is picked to start from')
  n.settle()
  const q = PLACES.find((k) => n.drawn.names.has(k.name))!, b = n.name(q.name)
  n.hover(b[2] - 2, mid(b))
  n.map.toggle(false); n.map.toggle(true)
  n.press(b[2] - 2, mid(b))
  assert.equal(old(n.map.destination), undefined, 'nor the other way about')
})

test('a park\'s name keeps its own room: no other place\'s name is drawn into it', async () => {
  const park = PLACES[2]
  for (const dy of [-34, -28, -24, -18]) for (const dx of [-6, 30, 88]) {
    const m = await shown([park, place('Upper Hall', park.x + dx * M, park.z + dy * M)]), a = m.name(park.name), b = m.drawn.names.get('Upper Hall')
    assert.ok((!b || a[0] >= b[2] || b[0] >= a[2] || a[1] >= b[3] || b[1] >= a[3]), `${dx}, ${dy}: ${a} and ${b}`)
  }
})

test('a crowded phone: each touch picks the nearest thing drawn, and most of the map is still free', async () => {
  [W, H] = [390, 844]
  try {
    const m0 = 2 * 384 / H
    // Three to a screen's width and a street apart down it: as close as downtown's are at this zoom.
    const places = Array.from({ length: 15 }, (_, i) => place(`${['Mint', 'Plaza', 'Old Exchange', 'Customs', 'Garden'][i % 5]} ${i}`, (-140 + 104 * (i % 3) + 18 * (i % 2)) * m0, (-140 + 62 * Math.floor(i / 3) + 9 * (i % 3)) * m0, i % 4 === 1 ? 'park' : 'landmark'))
    const shops: MapMarker[] = [GARAGE, STORE].map((g, i) => ({ ...g, x: (-70 + i * 96) * m0, z: (20 - i * 92) * m0 }))
    const m = await shown(places, { markers: () => shops })
    const things = [...places.map((p) => ({ p, r: p.kind === 'park' ? 10.3 : 4.8, up: p.kind === 'park' ? 11.5 : 0 })), ...shops.map((p) => ({ p, r: 12, up: 18 }))].map(({ p, r, up }) => {
      const x = W / 2 + p.x / m0, y = H / 2 + p.z / m0 - up, arc = m.drawn.arcs.find((a) => Math.hypot(a.x - x, a.y - y) < 1.5 && Math.abs(a.r - r) < 1.1)
      assert.ok(arc, `${p.name} is drawn at ${x.toFixed()}, ${y.toFixed()}`)
      return { name: p.name!, pin: arc, r, box: m.drawn.names.get(p.name!) ?? null }
    })
    /** How far a point is from the edge of each thing as it was drawn, if near enough to count. */
    const off = (x: number, y: number) => things.map(({ name, pin, r, box }) => {
      const d = Math.hypot(x - pin.x, y - pin.y), n = box ? Math.hypot(Math.max(box[0] - x, 0, x - box[2]), Math.max(box[1] - y, 0, y - box[3])) : Infinity
      return { name, d: Math.min(d < PIN_REACH ? Math.max(0, d - r) : Infinity, n <= FINGER_REACH ? n : Infinity) }
    }).sort((a, b) => a.d - b.d)
    let free = 0, near = 0, all = 0
    for (let y = 240; y <= 600; y += 9) for (let x = 20; x <= 370; x += 9) {
      m.hover(4, H - 4)
      const got = m.picks(x, y, 'touch', shops), [first] = off(x, y)
      all++
      if (!got) free++
      else if (first.d > 0) near++
      if (first.d === Infinity) { assert.equal(got, null, `${x}, ${y} is empty map`); continue }
      const mine = off(x, y).find((t) => t.name === got)
      assert.ok(mine && mine.d <= first.d + 0.7, `${x}, ${y}: ${got} (${mine?.d.toFixed(1)} px off) was picked, ${first.name} is ${first.d.toFixed(1)} px off`)
      const said = m.hover(x, y), clicked = m.picks(x, y, 'mouse', shops)
      assert.equal(things.find((t) => said === `${t.name} · Click to route`)?.name ?? null, clicked, `a mouse's hover at ${x}, ${y} says what its press picks`)
    }
    assert.ok(near > 20 && free / all > 0.55, `${(free / all * 100).toFixed(0)}% of it is free`)
  } finally { [W, H] = [1280, 720] }
})
