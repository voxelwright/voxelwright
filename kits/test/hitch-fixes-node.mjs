// Regression tests for #255 hitch-branch review findings (#7 street/walk-graph ingest errors; #6, the stand-in fine car's
// worker fallback, went with the procedural coupe, #2239).
//   node kits/test/hitch-fixes-node.mjs
import { createWalkGraph } from '../../engine/sf-walks.mjs'
import { street } from '../open-world/street/index.ts'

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

check(unhandled.length === 0, `zero unhandled promise rejections (got ${unhandled.length}${unhandled.length ? `: ${unhandled.join('; ')}` : ''})`)

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nall hitch-fixes-node checks passed')
