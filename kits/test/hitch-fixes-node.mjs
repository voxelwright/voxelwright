// Regression tests for #255 hitch-branch review findings (#6 stand-in car dents + worker fallback, #7 street/walk-graph ingest errors).
//   node kits/test/hitch-fixes-node.mjs
import { createWalkGraph } from '../../engine/sf-walks.mjs'
import { street } from '../open-world/street/index.ts'
import { living } from '../vehicles/living/controller.ts'
import { car, FINE_CAR_SPEC, setFineCarLoader } from '../../engine/page/living.ts'
import { sculptCoupe } from '../../engine/page/car-sculpt.ts'

const failures = []
const unhandled = []
process.on('unhandledRejection', (err) => { unhandled.push(`unhandledRejection: ${err instanceof Error ? err.message : String(err)}`) })
process.on('uncaughtException', (err) => { unhandled.push(`uncaughtException: ${err instanceof Error ? err.message : String(err)}`) })
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

function makeFakeElement(tag = 'div') {
  const children = []
  const classes = new Set()
  return {
    tagName: tag.toUpperCase(),
    className: '',
    hidden: false,
    textContent: '',
    innerHTML: '',
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, width: '' },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, on) => (on === undefined ? (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true)) : (on ? classes.add(c) : classes.delete(c), !!on)),
      contains: (c) => classes.has(c),
    },
    append(...els) { children.push(...els) },
    replaceChildren(...els) { children.length = 0; children.push(...els) },
    remove() {},
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll() { return Array.from({ length: 12 }, () => makeFakeElement('span')) },
    querySelector() { return makeFakeElement('span') },
  }
}

function withDomShims(fn) {
  const origDoc = globalThis.document
  const origMatch = globalThis.matchMedia
  const origAdd = globalThis.addEventListener
  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origWin = globalThis.window
  const fakeDoc = {
    documentElement: makeFakeElement('html'),
    head: makeFakeElement('head'),
    body: makeFakeElement('body'),
    createElement: (tag) => makeFakeElement(tag),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    hidden: false,
  }
  globalThis.document = fakeDoc
  globalThis.window = globalThis
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.addEventListener = () => {}
  return Promise.resolve().then(fn).finally(() => {
    globalThis.document = origDoc
    globalThis.matchMedia = origMatch
    globalThis.addEventListener = origAdd
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.window = origWin
  })
}

const VALID_SQUARE = {
  walk: [
    [1, 2, 0, 5, 0, 0, 100, 0],
    [2, 3, 0, 5, 100, 0, 200, 0],
  ],
  roads: [
    [1001, 10, 11, 2, 0x39, [], 0, 0, 200, 200, 200],
  ],
  park: [],
  rail: [],
  heads: [],
}

// ── 7a. sf-walks.mjs: throwing step clears `ingesting`; `addSquare` supersedes staged ingest ──
console.log('7a. sf-walks.mjs ingesting cleanup on throw & addSquare while staged')
{
  const g = createWalkGraph()
  const badStep = g.beginSquare('bad-sq', { walk: [null], roads: [] })
  let threw = false
  try {
    badStep(Infinity)
  } catch {
    threw = true
  }
  check(threw, 'malformed walk square throws during beginSquare step')
  let addedAfterThrow = false
  try {
    addedAfterThrow = g.addSquare('bad-sq', VALID_SQUARE)
  } catch {
    addedAfterThrow = false
  }
  check(addedAfterThrow && g.hasSquare('bad-sq'), 'addSquare("bad-sq") succeeds after throwing step clears ingesting')

  // Staging a valid square and calling addSquare(name) before the stepper finishes must commit instead of returning false.
  const g2 = createWalkGraph()
  const staged = g2.beginSquare('staged-sq', VALID_SQUARE)
  const addedWhileStaged = g2.addSquare('staged-sq', VALID_SQUARE)
  const walksAfterAdd = g2.walkCount
  // Stepping the superseded stepper afterwards must be a safe no-op and not duplicate walks.
  let oldDone = false
  try {
    oldDone = staged(Infinity) === true
  } catch {
    oldDone = false
  }
  check(addedWhileStaged && g2.hasSquare('staged-sq') && oldDone && g2.walkCount === walksAfterAdd, `addSquare("staged-sq") while staged returns true and prevents duplicate commit (added=${addedWhileStaged}, walks=${walksAfterAdd}->${g2.walkCount})`)
}

// ── 7b. street.ts: malformed square drops with recorded error, clears activeIngest, keeps frame() alive ──
console.log('7b. street.ts stepIngest error isolation & frame survival')
await withDomShims(async () => {
  const sqBad = { walk: [null], roads: [null], park: [], rail: [], heads: [] }
  const sqGood = VALID_SQUARE
  const index = {
    life: {
      '500_4249': { path: '500_4249.json' },
      '501_4249': { path: '501_4249.json' },
    },
  }
  globalThis.Worker = class {
    postMessage() {}
    terminate() {}
  }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.includes('/cars/')) return new Response(JSON.stringify({ cars: [] }), { status: 200 })
    if (s.endsWith('index.json')) return new Response(JSON.stringify(index), { status: 200 })
    if (s.endsWith('500_4249.json')) return new Response(JSON.stringify(sqBad), { status: 200 })
    if (s.endsWith('501_4249.json')) return new Response(JSON.stringify(sqGood), { status: 200 })
    return new Response('', { status: 404 })
  }

  const land = {
    ground_at: () => 42,
    feet_at: () => 43,
    world_kind: () => 0,
    top_at: () => 6,
  }
  const st = street({
    life: new URL('http://localhost/life/'),
    cars: new URL('http://localhost/cars/'),
    land,
    fine: () => true,
    hour: () => 12,
    rain: () => 0,
    lights: () => 0,
    clock: () => 1000,
    shocks: [],
    taken: new Set(),
    cuts: [],
    bodies: () => [],
    feet: () => null,
    pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
    alive: { things: [], struck: [], riding: null, where: () => null, spawn: async () => ({ id: 0, alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
    hud: { cue: () => ({ remove() {} }), notice() {} },
    input: { held: () => false, push: () => () => {}, always: () => () => {} },
  })
  const view = { eye: [500, 30, 500], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.5, aspect: 1.5 }
  st.frame(0.016, view)
  // Wait for mocked fetches to resolve and enqueue both squares.
  await new Promise((r) => setTimeout(r, 40))

  let frameThrew = false
  let throwMsg = ''
  for (let i = 0; i < 12; i++) {
    try {
      st.frame(0.016, view)
    } catch (err) {
      frameThrew = true
      throwMsg = err instanceof Error ? err.message : String(err)
      break
    }
    await new Promise((r) => setTimeout(r, 5))
  }
  check(!frameThrew, `street.frame() survives malformed square without throwing${frameThrew ? ` (threw: ${throwMsg})` : ''}`)
  const errs = st.ingestErrors ?? []
  check(errs.length >= 1 && errs.some((e) => e.name === '500_4249'), `malformed square error is recorded (ingestErrors=${JSON.stringify(errs)})`)
  const loadedRoads = st.roads(100, 200, 500)
  check(loadedRoads.length >= 1, `subsequent valid square still ingests after malformed square (roads=${loadedRoads.length})`)
})

// ── 6. living.ts: stand-in dent routing + worker error/timeout fallback + shared-world spawn timeout ──
console.log('6. living.ts stand-in car dents & worker error/timeout fallback')
await withDomShims(async () => {
  const emptyTold = { edits: [], born: [], broke: [], moves: [], gone: [], live: [], struck: [], dust: [], bursts: [], figures: [], poses: [] }
  const makeAliveHarness = (extra = {}) => {
    const pieces = new Map()
    const lookPieces = []
    const alive = living({
      body: () => null,
      kind: () => 0,
      send: () => {},
      wake: () => {},
      piece: (id) => pieces.get(id),
      look: (kinds, size) => {
        const p = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { id: 0, cells: 100, low: [0, 0, 0], size: [...size], com: [0, 0, 0], faces: new Uint32Array(0) }, destroy() {} }
        lookPieces.push(p)
        return p
      },
      input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
      hud: { panel: () => makeFakeElement('div'), cue: () => ({ remove() {} }), card() {}, notice() {} },
      pose: { x: 0, y: 10, z: 0, yaw: 0, pitch: 0 },
      ground: () => 0,
      ...extra,
    })
    return { alive, pieces, lookPieces }
  }

  // 6b. Worker rejection falls back to synchronous sculpt instead of staying a stand-in or rejecting unhandled.
  setFineCarLoader(null, { clearCache: true })
  setFineCarLoader(() => Promise.reject(new Error('worker crashed')), { clearCache: true })
  const h2 = makeAliveHarness()
  const m2 = car([100, 10, 100])
  const sp2 = h2.alive.spawn(m2)
  h2.pieces.set(8, { pos: [121, 15, 109], rot: [0, 0, 0, 1], cell: 1, born: { id: 8, cells: 500, low: [100, 10, 100], size: [42, 10, 18], com: [21, 5, 9], faces: new Uint32Array(0) }, destroy() {} })
  h2.alive.heard({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, spawned: 8 }, emptyTold)
  const t2 = await sp2
  await new Promise((r) => setTimeout(r, 50))
  check(h2.alive.look(t2).parts.length === 1, `worker rejection falls back to synchronous sculpt (parts=${h2.alive.look(t2).parts.length})`)

  // 6c. Worker hang times out and falls back to synchronous sculpt.
  setFineCarLoader(null, { clearCache: true })
  setFineCarLoader(() => new Promise(() => {}), { timeoutMs: 60, clearCache: true })
  const h3 = makeAliveHarness()
  const m3 = car([100, 10, 100])
  const sp3 = h3.alive.spawn(m3)
  h3.pieces.set(9, { pos: [121, 15, 109], rot: [0, 0, 0, 1], cell: 1, born: { id: 9, cells: 500, low: [100, 10, 100], size: [42, 10, 18], com: [21, 5, 9], faces: new Uint32Array(0) }, destroy() {} })
  h3.alive.heard({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, spawned: 9 }, emptyTold)
  const t3 = await sp3
  await new Promise((r) => setTimeout(r, 250))
  check(h3.alive.look(t3).parts.length === 1, `hanging worker times out and falls back to synchronous sculpt (parts=${h3.alive.look(t3).parts.length})`)

  // 6d. Shared-world spawn with hanging loader resolves via fallback instead of hanging forever.
  let askCalled = false
  const mockWorld = {
    base: 'http://localhost',
    fetch: async () => new Response(JSON.stringify({ kept: 'k1' }), { status: 200 }),
    ask: async () => { askCalled = true; return false },
    drive() {},
    ride() {},
  }
  setFineCarLoader(null, { clearCache: true })
  setFineCarLoader(() => new Promise(() => {}), { timeoutMs: 60, clearCache: true })
  const h4 = makeAliveHarness({ world: mockWorld })
  const m4 = car([100, 10, 100])
  const sharedRes = await Promise.race([
    h4.alive.spawn(m4),
    new Promise((r) => setTimeout(() => r('hung'), 600)),
  ])
  check(sharedRes !== 'hung' && askCalled, `shared-world spawn with hanging loader does not hang (result=${sharedRes === 'hung' ? 'hung' : 'resolved'}, askCalled=${askCalled})`)

  // 6a. Crash while wearing stand-in (finePending unresolved) must queue dent and apply it when fine look arrives.
  const sculpted = sculptCoupe(FINE_CAR_SPEC)
  let resolveFine
  const deferred = new Promise((r) => { resolveFine = r })
  setFineCarLoader(null, { clearCache: true })
  setFineCarLoader(() => deferred, { clearCache: true })
  const h1 = makeAliveHarness()
  const making = car([100, 10, 100])
  check(!making.fine && !!making.finePending, 'car() returns stand-in with finePending while loader is pending')
  const spawnP = h1.alive.spawn(making)
  h1.pieces.set(7, { pos: [121, 15, 109], rot: [0, 0, 0, 1], cell: 1, born: { id: 7, cells: 500, low: [100, 10, 100], size: [42, 10, 18], com: [21, 5, 9], faces: new Uint32Array(0) }, destroy() {} })
  h1.alive.heard({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, spawned: 7 }, emptyTold)
  const thing = await spawnP
  check(thing.alive && h1.alive.look(thing).parts.length === 0, 'spawned stand-in car is alive with 0 fine look parts before loader settles')
  // Deliver high-speed crash BEFORE finePending resolves!
  h1.alive.heard(
    { age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0 },
    {
      ...emptyTold,
      moves: [{ id: 7, pos: [121, 15, 109], rot: [0, 0, 0, 1] }],
      struck: [{ a: 7, b: 0, at: [142, 15, 109], speed: 95, push: 8000, kindA: 12, kindB: 8, flags: 1, took: [95, 0], way: [-1, 0, 0] }],
    },
  )
  resolveFine(sculpted)
  await new Promise((r) => setTimeout(r, 30))
  const dmg = h1.alive.damage(thing)
  check(h1.alive.look(thing).parts.length === 1 && !!dmg && dmg.impactCount > 0, `stand-in crash routes to dent() and replays when fine look arrives (parts=${h1.alive.look(thing).parts.length}, impacts=${dmg?.impactCount ?? 0})`)

  // Reset loader cleanly.
  setFineCarLoader(null, { clearCache: true })
  check(unhandled.length === 0, `zero unhandled promise rejections (got ${unhandled.length}${unhandled.length ? `: ${unhandled.join('; ')}` : ''})`)
})

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nall hitch-fixes-node checks passed')
