// Somebody on foot among cars, with the page's own street, its own key handling and its own line for the key (#3331). Only
// what draws and what moves bodies is stood in for. Used by get-in.test.ts.
import type { Making, Thing } from '../../../../engine/page/living.ts'
import type { Input } from '../../../../engine/page/input.ts'
import type { Link, Offer } from '../../../../engine/page/link.ts'
import type { StreetOptions } from '../../../../engine/page/street-api.ts'

type V3 = [number, number, number]
type Listen = (e: unknown) => void

// ── As much of a page as the key and the line need ──
class El {
  hidden = false; className = ''; id = ''; title = ''; innerHTML = ''; type = ''; own = ''
  dataset: Record<string, string> = {}; style: Record<string, unknown> = { setProperty() {} }; children: El[] = []; parentElement: El | null = null
  attributes = new Map<string, string>(); heard = new Map<string, Listen[]>(); tagName: string
  classes = new Set<string>()
  classList = { add: (c: string) => { this.classes.add(c) }, remove: (c: string) => { this.classes.delete(c) }, contains: (c: string) => this.classes.has(c), toggle: (c: string, on: boolean) => { if (on) this.classes.add(c); else this.classes.delete(c) } }
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get textContent(): string { return this.own + this.children.map((c) => c.textContent).join('') }
  set textContent(t: string) { this.own = t; this.children = [] }
  append(...all: (El | string)[]) { for (const c of all) { if (typeof c === 'string') { this.own += c; continue } c.parentElement?.children.splice(c.parentElement.children.indexOf(c), 1); c.parentElement = this; this.children.push(c) } }
  get firstElementChild() { return this.children[0] ?? null }
  get lastElementChild() { return this.children.at(-1) ?? null }
  /** The key's label is made from a string; only it is asked for. */
  label: El | null = null
  querySelector(sel: string) { return sel === '.hud-lbl' ? (this.label ??= new El('span')) : sel === 'svg' ? { outerHTML: '' } : null }
  querySelectorAll() { return [] }
  setAttribute(k: string, v: string) { this.attributes.set(k, v) }
  addEventListener(what: string, fn: Listen) { this.heard.set(what, [...this.heard.get(what) ?? [], fn]) }
  removeEventListener() {}
  closest() { return null }
  contains() { return false }
  /** The line and the thumb key, wherever they were put. */
  find(cls: string): El | null { if (this.className.split(' ').includes(cls)) return this; for (const c of this.children) { const f = c.find(cls); if (f) return f } return null }
}
const html = new El('html'), body = new El('body'), heard = new Map<string, Listen[]>()
let coarse = false
html.append(body)
const media = () => ({ get matches() { return coarse }, addEventListener() {}, removeEventListener() {} })
const X0 = 517000, Z = 665500, GROUND = 41, SQUARE = '551.7_4182.5'
/** A car of every test is this long and this wide (cells). */
export const LONG = 47, WIDE = 20
const park: number[] = []
for (let i = 0; i < 40; i++) for (const side of [1, -1]) park.push(X0 + 400 + i * 58, Z + side * 42, 0, 0)
const runs = (n: number): string => { const b: number[] = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const model = (name: string) => {
  const size = [LONG, 15, WIDE], cells = runs(LONG * 15 * WIDE)
  return { name, kind: 'car', size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } }
}
const files: Record<string, unknown> = {
  'life/index.json': { life: { [SQUARE]: { path: 'one.json' } } },
  'life/one.json': { walk: [], roads: [[500, 1, 2, 1, 33, [], 0, X0 + 100, Z, X0 + 3400, Z]], park, rail: [], heads: [], roadTags: {} },
  'cars/index.json': { cars: [{ id: 'one', kind: 'car' }, { id: 'bus', kind: 'bus' }] },
  // (A bus has no motor of its own for a player, as in the city's fleet.)
  'cars/one.json': model('one'), 'cars/bus.json': { ...model('city bus'), kind: 'bus', motor: undefined },
}
const listen = (map: Map<string, Listen[]>) => (what: string, fn: Listen) => { map.set(what, [...map.get(what) ?? [], fn]) }
Object.assign(globalThis, {
  Worker: class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} },
  Element: El, HTMLElement: El, HTMLInputElement: class {}, HTMLTextAreaElement: class {}, HTMLSelectElement: class {}, MutationObserver: class { observe() {} disconnect() {} }, matchMedia: media,
  addEventListener: listen(heard), removeEventListener() {}, innerWidth: 1280, innerHeight: 720,
  document: { documentElement: html, body, head: new El('head'), activeElement: body, hidden: false, pointerLockElement: null, createElement: (t: string) => new El(t), querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, addEventListener() {}, removeEventListener() {}, hasFocus: () => true },
  fetch: async (url: unknown) => { const name = Object.keys(files).find((f) => String(url).endsWith(f)); return name ? new Response(JSON.stringify(files[name])) : new Response('{}', { status: 404 }) },
})
// (After the globals: these read them as they load.)
const { input } = await import('../../../../engine/page/input.ts')
const { getActiveAppHsm } = await import('../../../../engine/runtime/app-hsm.ts')
const { actions } = await import('../../../../engine/page/actions.ts')
const { hands } = await import('../../../../engine/page/hands.ts')
const { living } = await import('../../../../kits/vehicles/living/controller.ts')
const { street } = await import('../../../../kits/open-world/street/index.ts')

/** What the player is told: the line at the top left, and the thumb key. Null when it is not there. */
export const shown = () => {
  const line = body.find('vw-enter-hint'), key = body.find('vw-enter-key')
  const kbd = line?.firstElementChild
  return { line: line && !line.hidden ? [kbd && !kbd.hidden ? kbd.textContent : '', line.lastElementChild?.textContent ?? ''].filter(Boolean).join(' ') : null, key: key && !key.hidden ? key.attributes.get('aria-label') ?? '' : null }
}
/** By touch there is a thumb key; else the line. */
export const byTouch = (on: boolean) => { coarse = on; html.dataset.input = on ? 'touch' : 'keys' }
/** The thumb key goes down. */
export const thumb = () => { for (const fn of body.find('vw-enter-key')?.heard.get('pointerdown') ?? []) fn({ preventDefault() {} }) }

/**
 * A street with cars parked along it every 5.8 m, and somebody on foot. As in the game, those nearest to them have bodies
 * of their own (the living things offer them), and the rest and the traffic are the street's.
 */
export async function scene() {
  let clock = 1000, feet: V3 = [X0 + 1600, GROUND, Z + 200], look: V3 = [1, 0, 0], ids = 0, asleep = false
  const entered: string[] = [], pose = { x: 0, y: GROUND / 10 + 1.7, z: 0, yaw: 0, pitch: 0 }
  const pieces = new Map<number, { pos: V3; rot: readonly number[] }>()
  const controls: Input = input(new El('canvas') as unknown as HTMLCanvasElement, { storage: null })
  controls.push({ name: 'moving' })
  const panel = (): El => Object.assign(new El('div'), { querySelector: panel as never, querySelectorAll: (() => Array.from({ length: 12 }, panel)) as never, replaceChildren() {}, remove() {}, checkVisibility: () => true, removeAttribute() {}, firstChild: { data: '' } })
  const hud = { panel, cue: () => ({ remove() {} }), card() {}, notice() {} }, create = document.createElement
  // What a realm's rules offer, and what of it was asked for. (As in the game, its keys are there before any car's.)
  const asked: string[] = [], far = { me: 'me', act: (_rule: string, id: string) => { asked.push(id) }, ask: async () => null, onoffers: null as Link['onoffers'], onshown: null }
  const realm = hands(far as unknown as Link, controls, hud as never, () => ({ from: [0, 0, 0], to: [0, 0, 0] }))
  document.createElement = panel as never
  const alive = living({
    body: () => feet, kind: (_x: number, y: number) => (y < GROUND ? 6 : 0), send() {}, wake() {}, piece: (id: number) => pieces.get(id), reported: () => undefined,
    look: (_kinds: unknown, size: V3) => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { id: 0, cells: 1, low: [0, 0, 0], size: [...size], com: [0, 0, 0], faces: new Uint32Array(0) }, destroy() {} }),
    input: controls, hud, pose, ground: () => GROUND / 10,
    onEnter: (t: Thing) => { entered.push(`awake ${t.name}`); return true },
  } as unknown as Parameters<typeof living>[0])
  document.createElement = create
  // What the solver answers: a body for each that is asked for, and there it stays.
  const spawn = alive.spawn, com = [LONG / 2, 5, WIDE / 2]
  const answers = {
    spawn: (m: Making) => {
      if (asleep) return new Promise<Thing | null>(() => {})
      const id = ++ids, made = spawn(m)
      pieces.set(id, { pos: [m.low[0] + com[0], m.low[1] + com[1], m.low[2] + com[2]], rot: [0, 0, 0, 1], cell: 1, born: { id, cells: 1, low: [...m.low], size: [...m.size], com, faces: new Uint32Array(0) }, destroy() {} } as never)
      alive.heard({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, spawned: id } as never, { edits: [], born: [], broke: [], moves: [], gone: [], live: [], struck: [], dust: [], bursts: [], figures: [], poses: [] } as never)
      return made
    },
    place: (t: Thing, at: V3, rot: readonly number[]) => { const p = pieces.get(t.id); if (p) { p.pos = [...at]; p.rot = [...rot] } },
  }
  const bodied = new Proxy(alive, { get: (of, k) => (k in answers ? answers[k as 'spawn'] : Reflect.get(of, k)) })
  const none = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }
  const st = street({
    life: new URL('http://local/life/'), cars: new URL('http://local/cars/'), place: { trafficDensity: 0 },
    land: { ground_at: () => GROUND - 1, feet_at: () => GROUND, world_kind: (_x: number, y: number) => (y < GROUND ? 6 : 0), top_at: () => 6 },
    hour: () => 13, rain: () => 0, clock: () => clock, shocks: [], cuts: [], bodies: () => [], feet: () => feet,
    pieces: { add: () => none, refit() {} }, alive: bodied,
    hud, input: controls,
    onEnter: (target) => { entered.push(target.hasOccupant() ? 'traffic' : 'asleep'); return true },
  } as unknown as StreetOptions)
  const view = () => ({ eye: [feet[0], feet[1] + 17, feet[2]], forward: look, right: [-look[2], 0, look[0]], up: [0, 1, 0], tanHalf: 0.55 }) as unknown as Parameters<typeof st.frame>[1]
  // (`rate` is how fast the world's own time goes: the street is given that, and who plays walks by the real one.)
  const frames = async (n: number, dt = 1 / 60, rate = 1) => { for (let i = 0; i < n; i++) { clock += dt * rate; pose.x = feet[0] / 10; pose.z = feet[2] / 10; pose.yaw = Math.atan2(look[0], -look[2]); alive.frame(dt); st.frame(dt * rate, view()); await new Promise(setImmediate) } }
  for (const late = performance.now() + 20_000; !(st.ready && (st.debug as { heldSquares: string[] }).heldSquares.length) && performance.now() < late;) { st.frame(0, view()); await new Promise((r) => setTimeout(r, 5)) }
  const parked = () => st.snapshot(X0 + 1600, Z, 4000).filter((c) => c.kind === 'parked')
  for (let i = 0, was = -1, same = 0; i < 900 && same < 20; i++) { await frames(1, 0.05); const now = parked().length; same = now === was && now ? same + 1 : 0; was = now }
  // A pad that is there from the start, with nothing pressed.
  const pad = { index: 0, id: 'pad', connected: true, mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0, touched: false })) }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { maxTouchPoints: 0, userAgent: '', getGamepads: () => [pad] } })
  for (const fn of heard.get('gamepadconnected') ?? []) fn({ gamepad: pad })
  controls.poll!(1 / 60)
  byTouch(false)
  return {
    st, alive, controls, entered, frames, parked, realm, asked,
    /** The rules offer these, each on its key. */
    offer(keys: Record<string, string>) { far.onoffers?.(Object.entries(keys).map(([id, key]): Offer => ({ rule: 'r', id, word: id, hold: false, aim: false, key, to: null }))) },
    get feet() { return feet },
    get look() { return look },
    /** They sit in it for `n` frames, and are then on their feet again. */
    async ride(thing: Thing, n: number) {
      document.createElement = panel as never
      try { alive.mount(thing); await frames(n); if (alive.riding !== thing) throw Error('not in it') } finally { alive.mount(null); document.createElement = create }
    },
    /** From here on no car gets a body: those asked for are waited for, and the rest sleep on. */
    noBodies() { asleep = true },
    /** They stand at a place (`up` over the road) and look along `way` (degrees: 0 east, along the street; 90 south). */
    stand(x: number, z: number, way: number, up = 0) { const a = way * Math.PI / 180; feet = [x, GROUND + up, z]; look = [Math.cos(a), 0, Math.sin(a)] },
    /** A car in the lane, driving east at `speed` (cells a second). */
    traffic(x: number, speed: number, name = 'one') {
      const c = st.spawnRacer({ at: [x, Z], heading: 0, road: '500/1/2', lane: 0, s: x - X0 - 100, model: name, speed })
      if (c) st.pace(c.id, speed)
      return c
    },
    car: (id: number) => st.snapshot(feet[0], feet[2], 4000).find((c) => c.id === id),
    /** A key goes down and up again, as the browser says it. */
    tap(code = actions.codeOf('vehicle')) {
      if (!coarse) html.dataset.input = 'keys'
      getActiveAppHsm().handleKeyDown({ code, key: code, target: body, repeat: false, cancelBubble: false, defaultPrevented: false, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} } as never)
      for (const fn of heard.get('keyup') ?? []) fn({ code })
    },
    /** A button of the pad goes down and up again: Y, if not another. */
    pad(button = 3) { controls.poll!(1 / 60); html.dataset.input = 'pad'; for (const pressed of [true, false]) { pad.buttons[button] = { pressed, value: pressed ? 1 : 0, touched: pressed }; controls.poll!(1 / 60) } },
  }
}

