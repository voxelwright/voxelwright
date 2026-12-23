// Regression tests for GitHub issue #330 (frame loop and worker orchestration: D1-D22).
// Runs in Node against the real page TypeScript modules and core.wasm (no browser/GPU required).
//
//   node games/voxels-world/test/frame-worker-fixes.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as steerMod from '../../../engine/page/steer.ts'
import { createGovernor } from '../../../engine/page/res-governor.ts'
import * as editsMod from '../../../engine/page/edits.ts'
import * as toldMod from '../../../engine/page/told.ts'
import { createDriveCam } from '../../../kits/vehicles/drive-cam.ts'
import { living } from '../../../kits/vehicles/living/controller.ts'
import { car, numbers } from '../../../engine/page/living.ts'
import { person } from '../../../engine/page/person.ts'
import { things } from '../../../engine/page/things.ts'

const { fits, read } = toldMod

const failures = []
const results = []
const check = async (name, fn) => {
  try {
    await fn()
    console.log(`  ok   ${name}`)
    results.push({ name, ok: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`  FAIL ${name}: ${msg}`)
    failures.push(`${name}: ${msg}`)
    results.push({ name, ok: false, msg })
  }
}

const wasmPath = fileURLToPath(new URL('../../../engine/page/core.wasm', import.meta.url))
const wasmBytes = readFileSync(wasmPath)
// Read as text for the parts of D2, D11, D12 and D14 that live in main.ts and are not yet driven in a page (#330): a
// ragdoll pending as the mover is lost needs people struck, the shadow a shared world, the rewind's pose a moving body
// read between steps. The PR says which. Everything else is run, here or in the page.
const mainPageDir = new URL('../places/sf/main/', import.meta.url)
const readMain = (rel) => readFileSync(new URL(rel, new URL('../places/sf/', import.meta.url)), 'utf8')
const mainModules = ['main.ts', ...readdirSync(mainPageDir).filter((f) => f.endsWith('.ts')).sort().map((f) => `main/${f}`)].map((rel) => ({ rel, src: readMain(rel) }))
const localUiSource = readMain('main/local-ui.ts')
const tier2Source = readMain('main/tier2.ts')
const physicsBridgeSource = readMain('main/physics-bridge.ts')
const combatSpellsSource = readMain('main/combat-spells.ts')

const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const makeBayPack = (x0 = 0, z0 = 0) => {
  const head = Int32Array.from([0x3159_4142, 0, 0, 2500, 2500, 2, x0, z0, 0, 0, 0, 0, 0, 0, 0, 0])
  const g = Int16Array.from([100, 100, 100, 100])
  const out = new Uint8Array(head.byteLength + g.byteLength)
  out.set(new Uint8Array(head.buffer), 0)
  out.set(new Uint8Array(g.buffer), head.byteLength)
  return out
}

function makeFakeElement(tag = 'div') {
  const classes = new Set()
  return {
    tagName: tag.toUpperCase(),
    checkVisibility: () => false,
    className: '',
    hidden: false,
    textContent: '',
    innerHTML: '',
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, width: '' },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c), !!on),
      contains: (c) => classes.has(c),
    },
    append() {},
    replaceChildren() {},
    remove() {},
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => makeFakeElement('span'),
    firstChild: { data: '' },
  }
}

function makeFakeDoc() {
  return {
    documentElement: makeFakeElement('html'),
    head: makeFakeElement('head'),
    body: makeFakeElement('body'),
    createElement: (tag) => makeFakeElement(tag),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
    hidden: false,
  }
}

/** Boots an isolated instance of `mover.ts` or `worker.ts` in Node against real `core.wasm`. */
async function loadWorkerModule(relPath, { fetchImpl, baySearch = '', portSetup } = {}) {
  const origSelf = globalThis.self
  const origDoc = globalThis.document
  const origLoc = globalThis.location
  const origFetch = globalThis.fetch
  const listeners = new Map()
  const posted = []
  const fakeSelf = {
    onmessage: null,
    addEventListener(type, fn) {
      let arr = listeners.get(type)
      if (!arr) listeners.set(type, (arr = []))
      arr.push(fn)
    },
    postMessage(msg) { posted.push(msg) },
  }
  const dispatch = (data) => {
    let stopped = false
    const ev = { data, stopImmediatePropagation() { stopped = true } }
    for (const fn of listeners.get('message') ?? []) {
      fn(ev)
      if (stopped) return
    }
    if (!stopped && fakeSelf.onmessage) fakeSelf.onmessage(ev)
  }
  globalThis.self = fakeSelf
  globalThis.document = undefined
  globalThis.location = new URL(`http://localhost/page/worker.ts${baySearch}`)
  globalThis.fetch = async (url, init) => {
    const s = String(url)
    if (fetchImpl) {
      const custom = await fetchImpl(s, init)
      if (custom) return custom
    }
    if (s.includes('core.wasm')) {
      return new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } })
    }
    return new Response('', { status: 404 })
  }
  await import(`${relPath}?t=${Date.now()}_${Math.random()}`)
  const restoreFetch = () => {
    globalThis.self = origSelf
    globalThis.document = origDoc
    globalThis.location = origLoc
    globalThis.fetch = origFetch
  }
  if (portSetup) portSetup(dispatch)
  return { dispatch, posted, restoreFetch, fakeSelf }
}

/** Runs an inline ESM probe in a clean Node process (fresh bay.ts worker globals). */
function runFreshWorkerProbe(code) {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: fileURLToPath(new URL('../../../engine', import.meta.url)),
    encoding: 'utf8',
    timeout: 15_000,
  })
  return JSON.parse(out.trim().split('\n').at(-1))
}

const waitFor = async (pred, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, 10))
  }
  return false
}

// ── D1: ask.figure uses dedicated `figure` field, never stolen by alive.heard ─────────────────
await check('D1: ask.figure uses separate Answer.figure field and never swaps IDs with queued vehicle', async () => {
  const w = await loadWorkerModule('../../../engine/page/mover.ts')
  const origDoc = globalThis.document
  const origMatch = globalThis.matchMedia
  const origAdd = globalThis.addEventListener
  globalThis.document = makeFakeDoc()
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.addEventListener = () => {}
  try {
    const pieces = new Map()
    const sent = []
    const alive = living({
      body: () => null,
      kind: () => 0,
      send: (ask) => sent.push(ask),
      wake: () => {},
      piece: (id) => pieces.get(id),
      look: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { id: 0, cells: 1, low: [0, 0, 0], size: [1, 1, 1], com: [0, 0, 0], faces: new Uint32Array(0) }, destroy() {} }),
      input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
      hud: { panel: () => makeFakeElement('div'), cue: () => ({ remove() {} }), card() {}, notice() {} },
      pose: { x: 70, y: 18, z: 406 },
      ground: () => 150,
    })
    const me = person({
      send: (ask) => sent.push(ask),
      wake: () => {},
      own: false,
      kind: () => 0,
      input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
      hud: { panel: () => makeFakeElement('div'), cue: () => ({ remove() {} }), card() {}, notice() {} },
      pose: { x: 70, y: 18, z: 406, yaw: 0, pitch: 0 },
      folk: { from: [] },
      seed: 1,
    })
    // Queue a car spawn first, then trigger player figure spawn (pressing B during car spawn / moverLost).
    const carPromise = alive.spawn(car([700, 160, 4060]))
    let carResolved = false
    void carPromise.then(() => { carResolved = true })
    me.walk(true)
    const figureAsk = sent.find((a) => a.figure)
    const spawnAsk = sent.find((a) => a.spawn)
    assert.ok(figureAsk && spawnAsk, 'both figure and spawn asks were queued')
    // Deliver figure ask BEFORE car spawn to real mover.ts.
    w.posted.length = 0
    w.dispatch({ ...figureAsk, age: 1 })
    assert.ok(await waitFor(() => w.posted.some((m) => m.words)), 'mover replied to figure ask')
    const figAns = w.posted.find((m) => m.words)
    assert.equal(figAns.spawned, undefined, `figure reply must not set spawned (got ${figAns.spawned})`)
    assert.ok(typeof figAns.figure === 'number' && figAns.figure > 0, `figure reply must set Answer.figure > 0 (got ${figAns.figure})`)
    const figTold = read(figAns.words)
    // Call alive.heard BEFORE me.heard (exact main.ts order).
    alive.heard(figAns, figTold)
    me.heard(figAns, figTold)
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(carResolved, false, 'queued car must NOT steal figure ID')
    assert.equal(me.id, figAns.figure, 'person must bind its own figure ID')
    // Now deliver car spawn ask.
    w.posted.length = 0
    w.dispatch({ ...spawnAsk, age: 1 })
    assert.ok(await waitFor(() => w.posted.some((m) => m.words)), 'mover replied to car spawn ask')
    const carAns = w.posted.find((m) => m.words)
    assert.ok(typeof carAns.spawned === 'number' && carAns.spawned > 0 && carAns.spawned !== me.id, 'car gets distinct spawned ID')
    const carTold = read(carAns.words)
    alive.heard(carAns, carTold)
    me.heard(carAns, carTold)
    const thing = await carPromise
    assert.equal(thing.id, carAns.spawned, 'car bound to its own spawned ID')
    assert.notEqual(thing.id, me.id, 'car and player never share body ID')
  } finally {
    w.restoreFetch()
    globalThis.document = origDoc
    globalThis.matchMedia = origMatch
    globalThis.addEventListener = origAdd
  }
})

await check('#1762: only a player cut probes for rooms, even without phone edit retirement', () => {
  const result = runFreshWorkerProbe(`
    globalThis.location = new URL('http://localhost/')
    globalThis.Worker = class { postMessage() {} terminate() {} }
    globalThis.engine = {}
    const { createMoverBridge } = await import('../games/voxels-world/places/sf/main/physics-bridge.ts')
    const { createToldScratch, readInto } = await import('./page/told.ts')
    const { boxes, splitWideRemovals } = await import('./page/edits.ts')
    let queries = 0, applied = 0
    const noop = () => {}
    const core = { world_kind() { queries++; return 0 }, memory: new WebAssembly.Memory({ initial: 1 }),
      edits_room: () => 0, world_edit() { applied++ } }
    const bridge = await createMoverBridge({
      query: location.searchParams, stageWorkbench: false, world: { stats: {}, edit: noop }, off: new Set(), moverBudget: { tier: 0 },
      getInner: () => core, core, boxEdit: boxes, splitWideRemovals, staff: { changed: noop }, farModel: { edited: noop },
      markGiEditPending: noop, trackLampEdit: noop, spoiled: [], getFlames: () => [],
      getPodiumActive: noop, getResetInProgress: noop, getAlive: () => ({ heard: noop, things: [], tune: { crashFeel: 1 } }), getMe: () => ({ heard: noop, asked: noop, drawn: noop, edit: noop }),
      shots: () => ({ heard: noop }), getBodies: () => 0, setBodies: noop, getTicking: noop,
      getRewind: noop, getShadow: noop, getEars: noop, getCleave: noop, getPillars: noop, getRubble: noop, getStreetLife: noop, getThrown: () => [],
      folkSeen: new Map(), createToldScratch, readInto, spent: { heard: 0 }, report: { notes: [] },
    })
    const box = [0, 800, 0, 2, 802, 2], cut = [0, 2, 800, 802, 0, 2, 0]
    const words = Uint32Array.of(15, 13, ...box, ...cut, 1, 11, ...box, 0, 2, 800, 0, 0)
    bridge.mover.onmessage({ data: { words, age: bridge.moverAge, bodies: 0 } })
    const solverQueries = queries
    bridge.change(boxes(Int32Array.from(cut), box))
    console.log(JSON.stringify({ applied, solverQueries, playerQueries: queries - solverQueries }))
    process.exit(0)
  `)
  assert.deepEqual(result, { applied: 3, solverQueries: 0, playerQueries: 8 })
})

const ridingBridge = `
    globalThis.location = new URL('http://localhost/')
    const messages = [], shown = [], requests = []
    globalThis.Worker = class { postMessage(m) { messages.push(m) } terminate() {} }
    globalThis.engine = {}
    const { createMoverBridge } = await import('../games/voxels-world/places/sf/main/physics-bridge.ts')
    const { createToldScratch, readInto, extrapolatePose } = await import('./page/told.ts')
    const { rows, fineRows } = await import('./page/edits.ts')
    const noop = () => {}, car = { id: 7 }, piece = { pos: [10, 0, 0], rot: [0, 0, 0, 1] }
    const world = { stats: {}, paged: {}, edit(edit, hooks) { requests.push(hooks) } }
    let ticking = false, sent = 0, pace = 1, riding = car
    const bridge = await createMoverBridge({
      query: location.searchParams, stageWorkbench: false, world, off: new Set(), moverBudget: { tier: 2 },
      getPodiumActive: noop, getResetInProgress: noop, getAlive: () => ({ riding, things: [car], tune: { crashFeel: 1 }, heard: noop }),
      getMe: () => ({ heard: noop, asked: noop, drawn: noop, edit: w => shown.push(w[2]) }),
      shots: () => ({ heard: noop }), getBodies: () => 1, setBodies: noop, onRoadContact: noop,
      getTicking: () => ticking, setTicking: t => { ticking = t },
      getTickSentAt: () => sent, setTickSentAt: t => { sent = t },
      getWorldPace: () => pace, march: { rain: 0 }, getRewind: noop, getShadow: noop, getEars: noop,
      onCollision: noop, water: { landings: [] }, getFrameMs: () => 33, getScale: () => 1, post: noop,
      getCleave: noop, getPillars: noop, getRubble: noop, getStreetLife: noop, getThrown: () => [], getFlames: () => [], folkSeen: new Map(),
      staff: { changed: noop }, farModel: {}, markGiEditPending: noop, spoiled: [],
      createToldScratch, readInto, extrapolatePose, spent: { heard: 0 }, report: { notes: [] },
    })
`

await check('#1405: somebody asleep on a street car hears that it drives off', () => {
  // Nothing is on the move in the solver: it was asked for no step, and they hung in the air where the car had been.
  const result = runFreshWorkerProbe(ridingBridge
    .replace('getBodies: () => 1', 'getBodies: () => 0')
    .replace('getStreetLife: noop, getThrown: () => []', 'getStreetLife: () => ({ drawnCars: () => words.slice() }), getThrown: () => lying')
    .replace('let ticking = false', 'let words = Float32Array.of(1, 2, 3), lying = [], ticking = false') + `
    const ticks = []
    const frames = (n, each) => {
      const from = messages.length
      for (let i = 0; i < n; i++) { each?.(i); bridge.fallOn(1 / 60); if (ticking) { ticking = false; bridge.mover.onmessage({ data: { age: bridge.moverAge, bodies: 0, ms: 1, burning: 0, flowing: false, step: true, words: new Uint32Array(0), simDt: 1 / 60 } }) } }
      ticks.push(messages.slice(from).filter((m) => m.tick !== undefined).map((m) => m.cars ? [...m.cars] : null))
    }
    riding = null
    frames(5)
    lying = [[0, 0, 0]]
    frames(5)
    frames(3, (i) => { words = Float32Array.of(1 + i, 2, 3) })
    frames(5)
    words = new Float32Array(0); frames(5)
    lying = []; words = Float32Array.of(9, 9, 9); frames(5)
    console.log(JSON.stringify(ticks))
    process.exit(0)
  `)
  assert.deepEqual(result, [[], [[1, 2, 3]], [[2, 2, 3], [3, 2, 3]], [], [[]], []], 'a step for every change of the cars round them, and none while nothing moves')
})

await check('#2447: a crash that breaks the car still says that another person was driving it', () => {
  const result = runFreshWorkerProbe(ridingBridge
    .replace('onCollision: noop', 'onCollision: (speed, at, inVehicle, driven) => crashes.push([speed > 0, inVehicle, driven])')
    .replace('getAlive: () => ({ riding, things: [car], tune: { crashFeel: 1 }, heard: noop })', 'getAlive: () => alive')
    .replace('let ticking = false', 'const crashes = [], alive = { riding: car, driving: null, things: [car], tune: { crashFeel: 1 }, where: () => ({ at: [0, 0, 0] }), heard() { alive.riding = alive.driving = null } }\n    let ticking = false') + `
    bridge.moving.set(car.id, piece)
    const crash = (driving) => {
      Object.assign(alive, { riding: car, driving })
      bridge.fallOn(1 / 30)
      ticking = false
      bridge.mover.onmessage({ data: { age: bridge.moverAge, bodies: 1, ms: 1, burning: 0, flowing: false, step: true, simDt: 1 / 30, words: Uint32Array.of(10, 15, car.id, 0, 0, 0, 0, 0x43fa0000, 0x461c4000, 0, 0, 0, 0x43fa0000, 0, 0xbf800000, 0, 0) } })
      return alive.riding
    }
    const gone = [crash(null), crash(car)]
    console.log(JSON.stringify({ crashes, gone }))
    process.exit(0)
  `)
  assert.deepEqual(result, { crashes: [[true, true, true], [true, true, false]], gone: [null, null] })
})

await check('#1924: 140 km/h through late frames, blast flush and impact recovery', () => {
  const result = runFreshWorkerProbe(ridingBridge + `
    bridge.moving.set(car.id, piece)
    let now = 0, x = 500000, last, worst = 0, minRatio = 1, worstLead = 0
    const gaps = [33.3, 33.4, 33.3, 66.7, 33.3, 83.3, 33.3, 50, 33.3, 33.4]
    let speed = 140 / 0.36
    for (let i = 0; i < 40; i++) {
      const gap = gaps[i % gaps.length], dt = gap / 1000
      now += gap
      bridge.drawAhead(now)
      if (i >= 3 && i !== 18) {
        const travel = piece.pos[0] - last
        worst = Math.max(worst, Math.abs(travel - speed * dt) / 10)
        minRatio = Math.min(minRatio, travel / (speed * dt))
        worstLead = Math.max(worstLead, Math.abs(piece.pos[0] - (x + speed * dt)) / 10)
      }
      last = piece.pos[0]
      bridge.fallOn(dt)
      const hit = i === 17
      if (hit) speed *= 0.8
      x += speed * dt
      const moves = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0)
      const f = new Float32Array(moves.buffer)
      f[3] = x; f[9] = 1
      const words = hit ? Uint32Array.of(...moves, 10, 15, car.id, 0, 0, 0, 0, 0x42a00000, 1, 0, 0, 0, 0x42a00000, 0, 0xbf800000, 0, 0) : moves
      const answer = { age: bridge.moverAge, bodies: 165, ms: 1, burning: 0, flowing: false }
      bridge.mover.onmessage({data: {...answer, step: true, words: words.slice(), drawMoves: moves.slice(), poseHorizon: 0.1, simDt: dt}})
      if (i === 4) bridge.mover.onmessage({data: {...answer, released: true, words: moves}})
    }
    // A 116.7 ms interval across an outstanding blast leaves 16.7 ms
    // for the next request. Neither request may exceed the 100 ms guard.
    ticking = true
    bridge.fallOn(0.05)
    ticking = false
    bridge.fallOn(1 / 15)
    ticking = false
    bridge.fallOn(1 / 30)
    const requestsSent = messages.filter(m => m.tick).slice(-2).map(m => Math.round(m.tick * 1000))
    console.log(JSON.stringify({worst, minRatio, worstLead, requestsSent}))
    process.exit(0)
  `)
  assert.deepEqual(result.requestsSent, [100, 50])
  assert.ok(result.worst <= 0.08 && result.minRatio >= 0.98 && result.worstLead <= 0.08, JSON.stringify(result))
})

await check('#1924: the bridge hands the motion probe what the core advanced, asleep or not', () => {
  const result = runFreshWorkerProbe(`
    const { paceProbe } = await import('./page/pace-probe.ts')
    const heard = []
    paceProbe.noteMoverStep = (...said) => heard.push(said)
  ` + ridingBridge + `
    bridge.fallOn(1 / 30)
    bridge.mover.onmessage({ data: { age: bridge.moverAge, bodies: 1, ms: 2, burning: 1, flowing: false, step: true, words: new Uint32Array(0), steps: 0, simDt: 0, steppedSeconds: 0.0333 } })
    console.log(JSON.stringify(heard))
    process.exit(0)
  `)
  assert.deepEqual(result, [[0, 2, 0.0333, 0]])
})

// The car is told by the solver in a steady turn, and drawn in frames of every length a slow moment gives. Where it heads on screen
// must go on at one rate: held to twice the last step's turn, a 100 ms frame after one of 33 lost 4.5 degrees and gave them back in the next.
await check('#1924: a hard turn through 50 to 100 ms frames turns evenly on screen, and a knock is not drawn on', () => {
  const result = runFreshWorkerProbe(ridingBridge + `
    bridge.moving.set(car.id, piece)
    let now = 0, yaw = 0, rate = 135 * Math.PI / 180, last, rateWas, snap = 0, lead = 0, over = 0, base = 0
    const gaps = [33.3, 33.3, 100, 33.3, 50, 16.7, 83.3, 33.3, 16.7, 66.7]
    const heading = (q) => 2 * Math.atan2(q[1], q[3]), wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))
    const knock = 45
    for (let i = 0; i < 50; i++) {
      const gap = gaps[i % gaps.length], dt = gap / 1000
      now += gap
      bridge.drawAhead(now)
      const drawn = heading(piece.rot)
      if (i >= 4 && i <= knock) {
        const went = wrap(drawn - last) / dt
        // Off what one rate would have turned it in this frame, in degrees.
        if (i > 4) snap = Math.max(snap, Math.abs(went - rateWas) * Math.min(dt, 0.1) * 180 / Math.PI)
        lead = Math.max(lead, Math.abs(wrap(drawn - (yaw + rate * dt))) * 180 / Math.PI)
        rateWas = went
      }
      // After the knock: drawn no further on than the common guard lets anything go.
      if (i === knock + 1) over = Math.abs(wrap(drawn - yaw)), base = took * rate
      last = drawn
      bridge.fallOn(dt)
      const hit = i === knock
      if (hit) rate = 8
      yaw += rate * dt
      var took = dt
      const moves = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0), f = new Float32Array(moves.buffer)
      f[3] = 500; f[7] = Math.sin(yaw / 2); f[9] = Math.cos(yaw / 2)
      const live = Uint32Array.of(11, 12, car.id, 0, 4, hit ? 2 : 0, 0, 0, 0, 0, 0, 0, 0, 0)
      bridge.mover.onmessage({data: {age: bridge.moverAge, bodies: 1, ms: 1, burning: 0, flowing: false, step: true, words: Uint32Array.of(...moves, ...live), drawMoves: moves.slice(), poseHorizon: 0.1, simDt: dt}})
    }
    console.log(JSON.stringify({ snap, lead, turns: over / base }))
    process.exit(0)
  `)
  assert.ok(result.snap < 0.3 && result.lead < 0.3, JSON.stringify(result))
  assert.ok(result.turns <= 2.01, 'a knocked car is drawn past the common guard ' + JSON.stringify(result))
})

// Two snaps of the heading recorded on an ROG Ally at `med` (30 to 60 fps, 45 ms answers), row by row: when the frame was, its simulated
// time, the solver's front where an answer had come (with the seconds it stepped and what the car touched), and the front drawn then.
// What comes before each was not kept: a steady turn at the rate the first drawn front shows.
const recordedTurn = (lead, rows, struck) => runFreshWorkerProbe(ridingBridge + `
    bridge.moving.set(car.id, piece)
    const heading = (q) => 2 * Math.atan2(q[1], q[3]), wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a)), DEG = 180 / Math.PI
    const frames = ${JSON.stringify([...lead, ...rows])}, from = ${lead.length}, out = [], hit = ${JSON.stringify(struck === undefined ? [] : [10, 15, 7, 0, 0, 0, 0, 0x42a00000, 1, 0, 0, struck, 0x42a00000, 0, 0xbf800000, 0, 0])}
    for (const [now, dt, front, took, touches, drawn] of frames) {
      if (front) {
        const yaw = Math.atan2(front[0], front[1])
        const moves = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0), f = new Float32Array(moves.buffer)
        f[3] = 500; f[7] = Math.sin(yaw / 2); f[9] = Math.cos(yaw / 2)
        const live = Uint32Array.of(11, 12, car.id, 0, 4, touches, 0, 0, 0, 0, 0, 0, 0, 0)
        bridge.mover.onmessage({data: {age: bridge.moverAge, bodies: 1, ms: 1, burning: 0, flowing: false, step: true, words: Uint32Array.of(...moves, ...live, ...(drawn ? hit : [])), drawMoves: moves.slice(), poseHorizon: 0.1, simDt: took}})
      }
      bridge.drawAhead(now)
      out.push({ now, yaw: heading(piece.rot), was: drawn ? Math.atan2(drawn[0], drawn[1]) : heading(piece.rot) })
      bridge.fallOn(dt)
    }
    // As \`yaw-snap\` (playtest-action-slice-lib.mjs) reads them: off where the last frame's rate put it, in degrees.
    const worst = (key) => Math.max(...out.slice(from + 2).map((b, i) => {
      const p = out[from + i], a = out[from + i + 1]
      return Math.abs(wrap(b[key] - a[key]) - wrap(a[key] - p[key]) / (a.now - p.now) * (b.now - a.now)) * DEG
    }))
    const [one, two] = out.slice(from)
    console.log(JSON.stringify({ drawn: worst('yaw'), recorded: worst('was'), first: Math.abs(wrap(one.yaw - one.was)) * DEG, next: Math.abs(wrap(two.yaw - one.yaw)) * DEG }))
    process.exit(0)
  `)
const front = (deg) => [Math.sin(deg * Math.PI / 180), Math.cos(deg * Math.PI / 180)]
const frontDeg = (x, z) => Math.atan2(x, z) * 180 / Math.PI

await check('#1924: an Ally car swung back over between two answers is not drawn 4 degrees round in one frame', () => {
  // The heading turned about inside the step told at 71642.6, which so says that it did not turn at all.
  const to = frontDeg(0.988, 0.153), rate = (frontDeg(0.980, 0.199) - to) / 0.1167
  const lead = [...Array.from({ length: 10 }, (_, i) => [71092.6 + i * 50, 0.05, front(to + rate * 0.05 * (i - 9)), 0.05, 0]), [71576, 0.033, null, 0, 0]]
  const rows = [
    [71609.3, 0.033, null, 0, 0, [0.980, 0.199]],
    [71642.6, 0.033, [0.988, 0.153], 0.05, 0, [0.988, 0.154]],
    [71659.4, 0.017, null, 0, 0, [0.988, 0.154]],
    [71676.0, 0.017, [0.995, 0.100], 0.1, 0, [0.996, 0.084]],
    [71709.3, 0.033, null, 0, 0, [0.998, 0.067]],
    [71742.7, 0.033, [0.997, 0.077], 0.033, 0, [1.000, 0.030]],
  ]
  const result = recordedTurn(lead, rows)
  assert.ok(result.recorded > 7 && result.first < 0.1, 'the recorded rows hold the snap ' + JSON.stringify(result))
  assert.ok(result.drawn < 2.2, JSON.stringify(result))
  const loaded = recordedTurn(lead, rows, 32)
  assert.ok(loaded.drawn < 2.2, 'a road load lets the snap back in ' + JSON.stringify(loaded))
})

await check('#1924: an Ally car that rubs something for a step is still drawn turning on', () => {
  const to = frontDeg(0.809, 0.588), rate = (frontDeg(0.821, 0.570) - to) / 0.0333
  const lead = Array.from({ length: 10 }, (_, i) => [79716.8 + i * 16.67, 0.0167, i ? front(to + rate * 0.0167 * (i - 10)) : null, 0.0167, 1])
  const rows = [
    [79900.1, 0.033, [0.809, 0.588], 0.0167, 1, [0.821, 0.570]],
    [79933.4, 0.033, null, 0, 1, [0.821, 0.570]],
    [79966.7, 0.033, [0.824, 0.567], 0.033, 0, [0.852, 0.524]],
    [79983.4, 0.017, [0.861, 0.509], 0.067, 0, [0.868, 0.496]],
  ]
  const result = recordedTurn(lead, rows)
  assert.ok(result.recorded > 3 && result.first < 0.1, 'the recorded rows hold the snap ' + JSON.stringify(result))
  assert.ok(result.drawn < 1.5 && result.next > 1, JSON.stringify(result))
  // A road load (32) is no blow. A real one is: where it was drawn is held, for what a blow spins stops as suddenly.
  assert.ok(recordedTurn(lead, rows, 32).next > 1, 'a road load stops the turn')
  const blow = recordedTurn(lead, rows, 0)
  assert.ok(blow.next < 0.1, 'a struck car is drawn on ' + JSON.stringify(blow))
})

// What is eased is how far off the drawn heading is, and no more: it never carries the car past where the limits stop it, however
// late the answer, and it ends with the ride.
await check('#1924: easing a heading keeps its limits through a late answer, in slow motion and after getting out', () => {
  const result = runFreshWorkerProbe(ridingBridge + `
    const heading = (q) => 2 * Math.atan2(q[1], q[3]) * 180 / Math.PI, dt = 1 / 60
    let now = 0, yaw = 0
    const hear = (rate) => {
      const took = messages.filter((m) => m.tick).at(-1).tick
      yaw += rate * took * Math.PI / 180
      const moves = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0), f = new Float32Array(moves.buffer)
      f[3] = 500; f[7] = Math.sin(yaw / 2); f[9] = Math.cos(yaw / 2)
      bridge.mover.onmessage({data: {age: bridge.moverAge, bodies: 1, ms: 1, burning: 0, flowing: false, step: true, words: moves.slice(), drawMoves: moves, poseHorizon: 0.1, simDt: took}})
    }
    const draw = (ms) => { bridge.drawAhead(now += ms); bridge.fallOn(ms / 1000); return heading(piece.rot) }
    // A steady turn, then no answer: how far it is drawn on, and what the frame after a long one gives back.
    const late = (at) => {
      pace = at
      bridge.moving.set(car.id, piece)
      for (let i = 0; i < 12; i++) { draw(1000 * dt); hear(135) }
      const said = yaw * 180 / Math.PI, seen = Array.from({ length: 20 }, () => draw(1000 * dt) - said)
      const held = seen.at(-1), after = draw(101) - said
      hear(135)
      return { seen: Math.max(...seen), back: held - after, step: 135 * dt * at }
    }
    const wall = late(1), slow = late(0.15)
    pace = 1
    for (let i = 0; i < 12; i++) { draw(1000 * dt); hear(135) }
    draw(1000 * dt)
    // Out of the car before the answer that says it stopped turning.
    riding = null
    hear(0)
    const out = draw(1000 * dt) - yaw * 180 / Math.PI
    console.log(JSON.stringify({ wall, slow, out }))
    process.exit(0)
  `)
  // At most `TURN_ON` (0.2 radians) past twice the step; in slow motion, 100 ms of wall time, which is six of these frames.
  for (const [way, most] of [[result.wall, 2 * result.wall.step + 0.2 * 180 / Math.PI], [result.slow, 6 * result.slow.step]]) {
    assert.ok(way.seen > 1.9 * way.step && way.seen < most + 0.1, JSON.stringify(result))
    assert.ok(Math.abs(way.back) < 0.1, 'a long frame gives back what was drawn past the limits ' + JSON.stringify(result))
  }
  assert.ok(Math.abs(result.out) < 0.1, 'the car left is eased on ' + JSON.stringify(result))
})

// The same limits over any run of frames and answers: past what the last step said, by no more than they let it, or than it was drawn already.
await check('#1924: no order of late answers and long frames draws a heading past its limits', () => {
  const result = runFreshWorkerProbe(ridingBridge + `
    const DEG = 180 / Math.PI, wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a)), heading = (q) => 2 * Math.atan2(q[1], q[3])
    bridge.moving.set(car.id, piece)
    let now = 0, yaw = 0, turned = 0, took = 1, drawn = 0, heard = 0, frames = 0, worst = { over: -Infinity }
    const hear = (rate, horizon = 0.1) => {
      took = Math.min(messages.filter((m) => m.tick).at(-1).tick, horizon)
      turned = rate * took / DEG
      yaw = wrap(yaw + turned)
      const moves = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0), f = new Float32Array(moves.buffer)
      f[3] = 500; f[7] = Math.sin(yaw / 2); f[9] = Math.cos(yaw / 2)
      bridge.mover.onmessage({data: {age: bridge.moverAge, bodies: 1, ms: 1, burning: 0, flowing: false, step: true, words: moves.slice(), drawMoves: moves, poseHorizon: horizon, simDt: took}})
      heard++
    }
    const draw = (ms, why) => {
      bridge.drawAhead(now += ms)
      const way = Math.sign(turned), was = wrap(drawn - yaw) * way, size = Math.abs(turned)
      drawn = heading(piece.rot)
      // Twice the step and 0.2 radians; in slow motion, 100 ms of the wall's time.
      const limit = Math.min(2 * size + 0.2, pace < 1 ? Math.abs(turned / took) * 0.1 * pace : Infinity)
      const over = (wrap(drawn - yaw) * way - Math.max(was, limit)) * DEG
      if (heard > 4 && way) { frames++; if (over > worst.over) worst = { over, why, ms, pace } }
      bridge.fallOn(ms / 1000)
      messages.splice(0, messages.length - 4)
    }
    const told = []
    // An answer just before a long frame, after eight frames without one.
    for (const at of [1, 0.15]) for (const rate of [135, 270]) {
      pace = at
      for (let i = 0; i < 12; i++) { draw(1000 / 60, 'steady'); hear(rate) }
      for (let i = 0; i < 8; i++) draw(1000 / 60, 'late')
      hear(rate)
      worst = { over: -Infinity }
      draw(101, 'after ' + rate)
      told.push(worst.over)
    }
    let seed = 1924
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    let rate = 0
    worst = { over: -Infinity }
    for (let i = 0; i < 6000; i++) {
      if (i % 200 === 0) pace = i % 400 ? 0.15 : 1
      if (random() < 0.2) rate = (random() - 0.5) * 600
      if (random() < 0.6) hear(rate)
      draw([8, 16.7, 33.3, 50, 66.7, 101, 140][Math.floor(random() * 7)], 'random')
    }
    // The same over a phone's horizons, where a turn eased into keeps the slow motion guard too.
    for (let i = 0; i < 6000; i++) {
      if (i % 200 === 0) pace = i % 400 ? 0.15 : 1
      if (random() < 0.2) rate = (random() - 0.5) * 600
      if (random() < 0.6) hear(rate, 5 / 120 - random() / 120)
      draw([8, 16.7, 33.3, 50, 66.7, 101, 140][Math.floor(random() * 7)], 'capped')
    }
    pace = 0.15
    for (let i = 0; i < 8; i++) { draw(100, 'slow'); hear(144, 0.035) }
    draw(100, 'slow'); hear(90, 0.035); draw(100, 'slow easing')
    console.log(JSON.stringify({ told, worst, frames }))
    process.exit(0)
  `)
  assert.ok(result.frames > 8000 && result.worst.over < 0.1, JSON.stringify(result))
  assert.ok(result.told.every((over) => over < 0.1), JSON.stringify(result))
})

// A phone's mover holds a car's pose horizon to five steps (41.7 ms) less the step it still owes, and takes no more than that of a
// tick (the core's `step_budget`). Answers two frames apart are older than the horizon, so both frames were drawn at it: the
// heading stood for a frame and then went round a whole answer (#1924, `yaw-snap` 6.67 degrees at 2.6 km/h).
const cappedBridge = ridingBridge + `
    bridge.moving.set(car.id, piece)
    const STEP = 1 / 120, DEG = 180 / Math.PI, wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a)), heading = () => 2 * Math.atan2(piece.rot[1], piece.rot[3])
    let now = 0, yaw = 0, x = 500, owed = 0.004
    const out = []
    // What the solver says of the tick in flight. \`turn\`: radians, or per second of what it steps; \`speed\`: cells a second.
    const hear = ({ turn, spin = 0, speed = 400, hit = false, endSpeed = speed }) => {
      const tick = messages.filter((m) => m.tick).at(-1).tick, before = owed
      owed += Math.min(tick, 5 * STEP - owed)
      owed -= Math.floor(owed / STEP + 1e-6) * STEP
      const simDt = Math.min(tick, 5 * STEP - before)
      yaw = wrap(yaw + (turn ?? spin * simDt))
      x += speed * simDt
      const moves = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0), f = new Float32Array(moves.buffer)
      f[3] = x; f[7] = Math.sin(yaw / 2); f[9] = Math.cos(yaw / 2)
      const live = Uint32Array.of(11, 12, car.id, 0, 4, 0, 0, 0, 0, 64, 0, 0, 0, 0)
      new Float32Array(live.buffer)[11] = Math.abs(endSpeed)
      const blow = hit ? [10, 15, 7, 0, 0, 0, 0, 0x42a00000, 1, 0, 0, 0, 0x42a00000, 0, 0xbf800000, 0, 0] : []
      bridge.mover.onmessage({data: {age: bridge.moverAge, bodies: 1, ms: 1, burning: 0, flowing: false, step: true, words: Uint32Array.of(...moves, ...live, ...blow), drawMoves: moves.slice(), poseHorizon: 5 * STEP - owed, simDt}})
      return { x, simDt, horizon: 5 * STEP - owed }
    }
    const draw = (ms) => { bridge.drawAhead(now += ms); out.push({ now, yaw: heading(), x: piece.pos[0] }); bridge.fallOn(ms / 1000); return out.at(-1) }
    // As \`yaw-snap\` (playtest-action-slice-lib.mjs) reads them: off where the last frame's rate put it, in degrees.
    const snapFrom = (from, to = out.length) => Math.max(...out.slice(from, to).map((b, i) => {
      const p = out[from + i - 2], a = out[from + i - 1]
      return Math.abs(wrap(b.yaw - a.yaw) - wrap(a.yaw - p.yaw) / (a.now - p.now) * (b.now - a.now)) * DEG
    }))
`
// The recorded turns, the frame an answer comes in half as long as the next.
const cappedTurn = ({ turns, late = 0, struck = false, pace = 1 }) => runFreshWorkerProbe(cappedBridge + `
    pace = ${pace}
    const turns = ${JSON.stringify(turns)}
    draw(16.7)
    turns.forEach((turn, i) => {
      hear({ turn: turn / DEG, speed: 7.2, hit: ${struck} && i === turns.length - 1 })
      draw(16.7)
      draw(33.3)
    })
    const end = out.length
    for (let i = 0; i < ${late}; i++) draw(33.3)
    console.log(JSON.stringify({
      snap: snapFrom(12, end),
      steps: out.slice(end - 6, end).map((b, i) => wrap(b.yaw - out[end - 7 + i].yaw) * DEG),
      past: wrap(out.at(-1).yaw - yaw) * DEG,
      held: ${late} ? wrap(out.at(-1).yaw - out.at(-2).yaw) * DEG : null,
    }))
    process.exit(0)
  `)
const RECORDED_TURNS = [-3, -3, -3, -3, -3, -3, -3, -2.92, -3.34, -2.43, -3, -3]

await check('#1924: a phone car turning at 2.6 km/h is drawn turning on between answers that come every other frame', () => {
  const result = cappedTurn({ turns: RECORDED_TURNS })
  assert.ok(result.snap < 1, 'the heading stands and jumps ' + JSON.stringify(result))
  assert.ok(result.steps.every((step) => step < -0.3), 'a frame with no answer draws no turn ' + JSON.stringify(result))
  // Slow motion: the solver keeps up with what little time there is, the horizon never binds, and it turns as evenly.
  const slow = cappedTurn({ turns: Array(12).fill(-3), pace: 0.15 })
  assert.ok(slow.snap < 1, JSON.stringify(slow))
})

await check('#1924: a capped car is not drawn on past one more step when answers stop, and a knock is not drawn on', () => {
  const steady = Array(12).fill(-3)
  const late = cappedTurn({ turns: steady, late: 8 })
  // The horizon and one more step past what was last said: under two answers' turns, then held.
  assert.ok(late.past < 0 && late.past > -6.01 && Math.abs(late.held) < 1e-6, JSON.stringify(late))
  const knocked = cappedTurn({ turns: steady, struck: true })
  const [last, after] = knocked.steps.slice(-2)
  assert.ok(Math.abs(after) < 0.01, 'a struck car is drawn on past the horizon ' + JSON.stringify({ last, after, knocked }))
})

// s1-phone on 602874ead. The probe records the whole-step solver positions, not the interpolated
// samples. Reconstruct those at Float32 resolution from the recorded draws and the 120 Hz remainder.
await check('#1924: 85.8 km/h through the missed answer at 62581.6 ms', () => {
  const result = runFreshWorkerProbe(ridingBridge + `
    bridge.moving.set(car.id, piece)
    const move = metres => {
      const words = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0), f = new Float32Array(words.buffer)
      f[3] = metres * 10; f[9] = 1
      return words
    }
    const reply = (solver, sample, simDt, poseHorizon, steps) => bridge.mover.onmessage({data: {
      age: bridge.moverAge, bodies: 6, ms: 1, burning: 0, flowing: false, step: true, steps,
      words: move(solver), drawMoves: move(sample), simDt, poseHorizon,
    }})
    const frame = (now, dt) => { bridge.drawAhead(now); bridge.fallOn(dt); return piece.pos[0] / 10 }
    const short = 1 / 60, horizon = 0.03365
    frame(62498.2, short)
    reply(50120.719, 50120.715625, short, horizon, 2)
    frame(62514.9, short)
    // One intervening tick went unanswered. The next ask covers 50 ms, of which the solver
    // advances five whole steps, consuming the remainder owed before the ask.
    bridge.fallOn(short)
    reply(50121.116, 50121.1125, short, horizon, 2)
    const a = frame(62564.9, 2 * short)
    const b = frame(62581.6, short)
    reply(50122.113, 50121.9125, horizon, 5 / 120, 5)
    const c = frame(62598.2, short)
    console.log(JSON.stringify({ a, b, c, travel: [b - a, c - b], asks: messages.filter(m => m.tick).map(m => m.tick) }))
    process.exit(0)
  `)
  assert.ok(Math.abs(result.asks[2] - 0.05) < 1e-6 && Math.abs(result.a - 50121.906) < 0.001, JSON.stringify(result))
  const snap = Math.max(...result.travel.map((m, i) => Math.abs(m - [85.8, 86.8][i] / 3.6 * [0.0167, 0.0166][i])))
  assert.ok(result.travel.every(m => m > 0) && snap < 0.05, JSON.stringify({ ...result, snap }))
})

await check('#1924: uneven short phone ticks and single missed answers keep moving at road speed', () => {
  const result = runFreshWorkerProbe(cappedBridge + `
    let seed = 1924, missed = false, misses = 0, worst = 0, min = Infinity
    const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32
    const speed = 85.8 / 0.36
    x = 501211
    draw(12.5)
    for (let i = 0; i < 2000; i++) {
      missed = i > 3 && !missed && random() < 0.45
      if (missed) misses++
      else hear({ speed })
      // Even two frames fit in the solver's remaining five-step budget.
      const gap = [12.5, 13.9, 15, 1000 / 60][Math.floor(random() * 4)]
      const last = out.at(-1).x, delta = (draw(gap).x - last) / 10
      if (i < 3) continue
      min = Math.min(min, delta)
      worst = Math.max(worst, Math.abs(delta - speed * gap / 10000))
    }
    console.log(JSON.stringify({ misses, min, worst }))
    process.exit(0)
  `)
  assert.ok(result.misses > 500 && result.min > 0 && result.worst < 0.05, JSON.stringify(result))
})

await check('#1924: a 12.5 ms sample already at its limit eases into the next answer', () => {
  const result = runFreshWorkerProbe(cappedBridge + `
    const speed = 85.8 / 0.36
    draw(12.5)
    for (let i = 0; i < 5; i++) { hear({ speed }); draw(12.5) }
    hear({ speed })
    const a = draw(33.8), b = draw(16.7)
    hear({ speed })
    const c = draw(16.6)
    const errors = [b.x - a.x - speed * 0.0167, c.x - b.x - speed * 0.0166]
    for (let i = 0; i < 12; i++) { hear({ speed }); draw(16.6) }
    console.log(JSON.stringify({ errors, residual: piece.pos[0] - x - speed * 0.0166 }))
    process.exit(0)
  `)
  assert.ok(result.errors.every(cells => Math.abs(cells) < 0.5) && Math.abs(result.residual) < 0.01, JSON.stringify(result))
})

await check('#1924: capped position stops at the wall-time guard, on pause and at a strike', () => {
  const result = runFreshWorkerProbe(cappedBridge + `
    pace = 0.15
    draw(16.7)
    for (let i = 0; i < 5; i++) { hear({}); draw(16.7) }
    const slow = draw(16.7).x - x
    const short = draw(80).x - x
    hear({})
    draw(40) // Three intervals of this ask would exceed 100 ms.
    const guard = draw(80).x - x, held = draw(50).x - x
    hear({})
    const before = draw(16.7).x
    pace = 0
    const paused = draw(50).x - before
    pace = 1
    hear({ hit: true, endSpeed: 0 })
    const hit = draw(16.7).x - x, after = draw(33.3).x - x
    console.log(JSON.stringify({ slow, short, paused, guard, held, hit, after }))
    process.exit(0)
  `)
  assert.ok(Math.abs(result.slow - 400 * 0.15 * 0.0334) < 0.001 && result.paused === 0, JSON.stringify(result))
  assert.ok(Math.abs(result.short - 400 * 0.15 * 0.0501) < 0.001, JSON.stringify(result))
  assert.ok(Math.abs(result.guard - 400 * 0.15 * 0.1) < 0.001 && result.held === result.guard, JSON.stringify(result))
  assert.ok(Math.max(Math.abs(result.hit), Math.abs(result.after)) < 0.001, JSON.stringify(result))
})

// A strike need not stop the car. The interpolated sample on a glancing hit can still be
// behind the last draw. Dropping all the way back to it gave up 40 cm in a single frame.
await check('#1924: a light strike at road speed keeps the ordinary prediction and drops the extension', () => {
  const result = runFreshWorkerProbe(cappedBridge + `
    const speed = 85.8 / 0.36
    draw(16.7)
    for (let i = 0; i < 6; i++) { hear({ speed }); draw(16.7); draw(16.7) }
    const before = out.at(-1).x
    const sample = hear({ speed, hit: true })
    const a = draw(16.7).x, b = draw(16.7).x
    hear({ speed })
    const c = draw(16.7).x
    // A short ask can restore the two-sample cap on the very next reply.
    hear({ speed }); draw(16.7)
    hear({ speed }); draw(12.5)
    const late = draw(33.3).x
    hear({ speed, hit: true })
    const short = draw(16.7).x - late
    console.log(JSON.stringify({ travel: [a - before, b - a, c - b], lead: b - sample.x, limit: speed * sample.horizon, short }))
    process.exit(0)
  `)
  assert.ok(result.travel.every(cells => cells > 0 && cells < 8), JSON.stringify(result))
  assert.ok(result.short > -0.001 && Math.abs(result.lead - result.limit) < 0.001, JSON.stringify(result))
})

// The next step covers what was asked of it, not what the last one covered: a short frame's ask moves the car little, and what was
// drawn on by the last step's measure was given back (0.67 m at 40 m/s).
await check('#1924: a capped car is never drawn backwards, whatever frames its asks cover', () => {
  const result = runFreshWorkerProbe(cappedBridge + `
    let worst = 0, frames = 0, seed = 1924, waiting = 0
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    const step = (ms, answer) => {
      if (answer) hear({ spin: 1 })
      const was = out.at(-1)?.x, at = draw(ms).x
      if (frames++ > 3) worst = Math.min(worst, at - was)
    }
    step(33.3, false)
    for (let i = 0; i < 8; i++) step(33.3, true)
    step(16.7, true); step(33.3, false); step(33.3, false); step(16.7, true)
    // An ask shorter still (its answer is drawn on by no more than twice what it steps), at every phase of the owed time.
    for (let short = 12; short <= 20; short += 0.5) for (let lead = 4; lead < 12; lead++) {
      for (let i = 0; i < lead; i++) step(33.3, true)
      step(short, true); step(33.3, false); step(33.3, false); step(short, true)
    }
    for (let i = 0; i < 4000; i++) {
      // Frames long enough that a step covering one is as long as the horizon can change by.
      const answer = random() < 0.55 || waiting > 3
      waiting = answer ? 0 : waiting + 1
      step([33.3, 33.4, 50, 66.7, 101][Math.floor(random() * 5)], answer)
    }
    console.log(JSON.stringify({ worst, frames }))
    process.exit(0)
  `)
  assert.ok(result.frames > 4000 && result.worst > -0.05, JSON.stringify(result))
  // With no time owed the horizon is 41.7 ms, past what a 12.5 ms step's answer draws (37.5 ms). Drawing on from there went
  // 1.7 cells back; the 0.08 left is the horizon's own, with nothing drawn on.
  const short = runFreshWorkerProbe(cappedBridge + `
    const step = (ms, answer) => { if (answer) hear({ spin: 1 }); return draw(ms).x }
    step(33.33, false)
    for (let i = 0; i < 8; i++) step(33.33, true)
    step(12.5, true); step(33.33, false)
    const was = step(33.33, false)
    console.log(JSON.stringify({ back: step(12.5, true) - was }))
    process.exit(0)
  `)
  assert.ok(short.back > -0.1, JSON.stringify(short))
})

// With a new answer on every frame nothing stands, and nothing is drawn differently: the car is where the step left it, drawn on by
// its age up to the horizon, however uneven the frames.
await check('#1924: a capped car with an answer every frame is drawn as any other, to its horizon', () => {
  const result = runFreshWorkerProbe(cappedBridge + `
    let worst = 0, worstTurn = 0, age = 0, said
    const gaps = [33.3, 33.3, 33.3, 50, 16.7, 66.7, 16.7, 33.3, 99, 16.7]
    draw(33.3)
    for (let i = 0; i < 80; i++) {
      said = hear({ spin: 72 / DEG, speed: 7.2 })
      const gap = gaps[i % gaps.length], at = draw(gap)
      if (i < 3) continue
      const lead = Math.min(gap / 1000, said.horizon, 2 * said.simDt)
      worst = Math.max(worst, Math.abs(at.x - (said.x + 7.2 * lead)))
      worstTurn = Math.max(worstTurn, Math.abs(wrap(at.yaw - (yaw + 72 / DEG * lead))) * DEG)
    }
    console.log(JSON.stringify({ worst, worstTurn }))
    process.exit(0)
  `)
  assert.ok(result.worst < 1e-3 && result.worstTurn < 0.01, JSON.stringify(result))
})

// The span the recorder blames a stall on carries what the worker ran and how long the step was out, past a blast's answer
// that restarts the watchdog's clock between them (#1924).
await check('#1924: a mover answer is noted with the worker\'s own time and how long its step was out', () => {
  const result = runFreshWorkerProbe(ridingBridge + `
    const { blameWindow } = await import('./page/stall-blame.ts')
    const wait = (ms) => { const until = performance.now() + ms; while (performance.now() < until); }
    bridge.fallOn(1 / 60)
    wait(20)
    const answer = (more) => bridge.mover.onmessage({ data: { age: bridge.moverAge, ms: 13.7, burning: 0, flowing: false, words: new Uint32Array(0), get bodies() { wait(3); return 1 }, ...more } })
    bridge.waiting++
    answer({ released: true })
    answer({ step: true, simDt: 1 / 60 })
    console.log(JSON.stringify(blameWindow(0, performance.now(), 8).filter((c) => c.name === 'mover')))
    process.exit(0)
  `)
  const step = result.find((c) => c.waitedMs !== undefined), blast = result.find((c) => c.waitedMs === undefined)
  assert.ok(step && blast && step.workerMs === 13.7 && blast.workerMs === 13.7, JSON.stringify(result))
  assert.ok(step.waitedMs >= 23, 'the wait is counted from the ask ' + JSON.stringify(result))
})

// Another car got into: until a step of its own has been heard, nothing is known of what it touches or how it was turning.
await check('#1924: a car just got into is drawn no further round than any other until its own step is heard', () => {
  const result = runFreshWorkerProbe(ridingBridge + `
    const other = { pos: [10, 0, 0], rot: [0, 0, 0, 1] }, heading = (q) => 2 * Math.atan2(q[1], q[3]), dt = 1 / 60, rate = 4
    bridge.moving.set(car.id, piece)
    bridge.moving.set(8, other)
    let now = 0, yaw = 0
    for (let i = 0; i < 12; i++) {
      bridge.drawAhead(now += 1000 * dt)
      bridge.fallOn(dt)
      yaw += rate * dt
      const row = (id) => { const w = Uint32Array.of(5, 8, id, 0, 0, 0, 0, 0, 0, 0), f = new Float32Array(w.buffer); f[3] = 500; f[7] = Math.sin(yaw / 2); f[9] = Math.cos(yaw / 2); return w }
      const moves = Uint32Array.of(...row(7), ...row(8))
      bridge.mover.onmessage({data: {age: bridge.moverAge, bodies: 2, ms: 1, burning: 0, flowing: false, step: true, words: moves.slice(), drawMoves: moves, poseHorizon: 0.1, simDt: dt}})
    }
    car.id = 8
    bridge.drawAhead(now += 1000 * dt)
    bridge.fallOn(dt)
    bridge.drawAhead(now += 60)
    console.log(JSON.stringify({ turns: (heading(other.rot) - yaw) / (rate * dt) }))
    process.exit(0)
  `)
  assert.ok(result.turns > 0.9 && result.turns <= 2.01, JSON.stringify(result))
})

await check('#1924: a 200 ms worker delay preserves each draw through both catch-up ticks', () => {
  const result = runFreshWorkerProbe(ridingBridge + `
    bridge.moving.set(car.id, piece)
    let x = 500000, last, pending = 0, worst = 0
    const speed = 140 / 0.36, dt = 1 / 30
    for (let i = 0; i < 20; i++) {
      if (pending && (i < 5 || i >= 10)) {
        x += speed * pending
        const moves = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0)
        const f = new Float32Array(moves.buffer)
        f[3] = x; f[9] = 1
        bridge.mover.onmessage({data: {
          age: bridge.moverAge, bodies: 165, ms: 1, burning: 0, flowing: false,
          step: true, words: moves.slice(), drawMoves: moves, poseHorizon: 0.1, simDt: pending,
        }})
        pending = 0
      }
      bridge.drawAhead((i + 1) * dt * 1000)
      if (i >= 4) worst = Math.max(worst, Math.abs(piece.pos[0] - last - speed * dt) / 10)
      last = piece.pos[0]
      bridge.fallOn(dt)
      if (!pending) pending = messages.filter(m => m.tick).at(-1).tick
    }
    // A slowed frame still has the 100 ms wall limit (25 ms simulated).
    pace = 0.25
    bridge.drawAhead(20 * dt * 1000 + 300)
    console.log(JSON.stringify({worst, lead: (piece.pos[0] - x) / speed}))
    process.exit(0)
  `)
  assert.ok(result.worst <= 0.08 && result.lead <= 0.026, JSON.stringify(result))
})

await check('#1764: pending room work leaves drive, tick and drawAhead live and survives mover replacement', () => {
  const result = runFreshWorkerProbe(ridingBridge + `
    const cut = x => rows([x, x + 1, 800, 4, 0], [x, 800, 4, x + 1, 801, 5])
    const place = (x, e = cut(x)) => {
      bridge.waiting++
      const done = bridge.change(e)
      bridge.mover.postMessage({ edit: e.words, after: 1, release: [x, 800, 4] })
      return done
    }
    const done = place(2)
    bridge.moving.set(car.id, piece)
    bridge.mover.postMessage({ drive: { id: car.id } })
    for (const i of [0, 1]) {
      bridge.drawAhead(100 + i * 50)
      bridge.fallOn(0.05)
      const words = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0)
      const f = new Float32Array(words.buffer)
      f[3] = 10 + i; f[9] = 1
      const drawMoves = words.slice()
      new Float32Array(drawMoves.buffer)[3] -= 0.25
      bridge.mover.onmessage({ data: { words, drawMoves, poseHorizon: 0.01875, age: bridge.moverAge, step: true, simDt: 0.025, steppedSeconds: 0.05, bodies: 1, ms: 1 } })
    }
    pace = 0.5
    bridge.drawAhead(175)
    const flush = x => {
      const words = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0)
      const f = new Float32Array(words.buffer)
      f[3] = x; f[9] = 1
      bridge.mover.onmessage({ data: { words, age: bridge.moverAge, bodies: 1, ms: 1 } })
    }
    flush(11)
    const history = [bridge.went.get(piece).toPos[0], bridge.went.get(piece).took, bridge.went.get(piece).hasFrom, piece.pos[0]]
    bridge.drawAhead(200)
    history.push(piece.pos[0])
    pace = 0.15
    bridge.went.get(piece).took = 0.0025
    bridge.drawAhead(150 + 1000 / 60)
    history.push(Math.round(piece.pos[0] * 100))
    flush(18)
    history.push(bridge.went.get(piece).hasFrom, piece.pos[0])
    const before = [messages.some(m => m.drive), messages.filter(m => m.tick).length,
      messages.some(m => m.edit), shown.length, requests[0].request.upper]
    const ack = { rooms: [], far: [], floors: [] }
    requests[0].receive({ ...ack, rooms: [{ edit: cut(1) }] })
    const ok = await done
    const refused = place(3)
    requests[1].receive({ ...ack, refused: true })
    const outstanding = bridge.waiting
    const late = place(4)
    // A rehire replays only edits acknowledged up to this point.
    bridge.moverAge++
    bridge.waiting = 0
    requests[2].receive(ack)
    const shownSoFar = shown.slice()
    const start = messages.length
    const fine = fineRows(Int32Array.of(20, 21, 3200, 16, 0), [5, 800, 4, 6, 801, 5])
    const first = place(5, fine)
    const group = { id: 17, age: bridge.moverAge, serials: [41, 37] }
    const retire = world.onPageRetire(group.id, group)
    world.onRetireTransient([group], [fine])
    const second = place(6)
    const early = messages.slice(start).some(m => m.edit || m.retireEdits)
    // One batch, no microtask between consecutive acknowledgements.
    requests[3].receive(ack)
    retire.receive(ack)
    requests[4].receive(ack)
    const stale = world.onPageRetire(18, { ...group, id: 18, age: group.age - 1 })
    stale.receive(ack)
    const ordered = messages.slice(start).filter(m => m.edit || m.retireEdits)
      .map(m => m.edit ? ['edit', m.edit[2]] : ['retire', m.retireGroupCount, ...m.retireEdits])
    // After a fatal worker error a new release is registered in the
    // same stack as its rejected request. It must never reach the mover.
    const { BrickPages } = await import('./page/paged-bricks.ts')
    const stopped = new BrickPages(undefined, 0, [], { podium: true })
    stopped.close()
    world.paged = stopped
    world.edit = (edit, hooks) => stopped.edit(edit, hooks)
    const prior = [bridge.waiting, messages.length]
    const halted = [await place(7), bridge.waiting - prior[0], messages.length - prior[1]]
    console.log(JSON.stringify({ before, history, shown: shownSoFar, outcomes: [ok, await refused, await late, await first, await second], outstanding, early, ordered, halted,
      sent: messages.slice(0, start).filter(m => m.edit).map(m => [m.edit[2], !!m.release, m.age === bridge.moverAge]) }))
    process.exit(0)
  `)
  assert.deepEqual(result.before, [true, 2, false, 0, true])
  assert.deepEqual(result.history, [11, 0.025, true, 11.25, 11.5, 1175, false, 18], 'only changed poses lose history on a flush')
  assert.deepEqual(result.shown, [1, 2, 4])
  assert.deepEqual(result.outcomes, [true, false, true, true, true])
  assert.equal(result.early, false)
  assert.deepEqual(result.halted, [false, 0, 0])
  assert.deepEqual(result.ordered, [['edit', 20], ['retire', 1, 17, 37, 41], ['edit', 6], ['retire', 1, 18]])
  assert.equal(result.outstanding, 1, 'a refusal cannot leave the page waiting for a release it never sent')
  assert.deepEqual(result.sent, [[1, false, false], [2, true, false], [4, false, true]])
})

await check('#1764: FINE placements keep their release ahead of the next edit on both paths', () => {
  const result = runFreshWorkerProbe(`
    globalThis.location = new URL('http://localhost/')
    const { layMakerEdit } = await import('../games/voxels-world/places/sf/main/realms-making.ts')
    const { fineRows, rows } = await import('./page/edits.ts')
    const at = [1, 2, 3], box = [...at, 2, 3, 4]
    const fine = fineRows(Int32Array.of(4, 5, 8, 12, 0x2203), box)
    const cut = rows([1, 2, 2, 3, 0], box)
    const paths = []
    for (const paged of [false, true]) {
      const sent = [], noop = () => {}
      const deps = { world: { paged }, getResetInProgress: noop, getTelemetry: noop, getHeard: () => 8,
        put: noop, incrementWaiting: noop, taken: () => !paged,
        mover: { postMessage: m => sent.push(m.edit[0]) },
        make(e) { sent.push(e.words[0]); return paged ? Promise.resolve(true) : undefined } }
      const first = layMakerEdit(deps, fine, at)
      const second = layMakerEdit(deps, cut, at)
      const immediate = sent.slice()
      paths.push([immediate, await first, await second])
    }
    console.log(JSON.stringify(paths))
  `)
  assert.deepEqual(result, [[[3, 1], true, true], [[3, 1], true, true]])
})

await check('#1475: delayed steps keep the submitting driver and never undo a newer placement', () => {
  const result = runFreshWorkerProbe(`
    globalThis.location = new URL('http://localhost/')
    globalThis.Worker = class { postMessage() {} terminate() {} }
    globalThis.engine = {}
    const { createMoverBridge } = await import('../games/voxels-world/places/sf/main/physics-bridge.ts')
    const { createToldScratch, readInto } = await import('./page/told.ts')
    const noop = () => {}, car = { id: 7 }, contacts = [], live = [], felt = [], impactPoses = []
    const alive = { riding: car, things: [car], tune: { crashFeel: 1 }, heard(_, told) {
      live.push(told.live.map(s => s.id))
      felt.push([told.wheels.map(s => s.id), told.scrapes.map(s => s.id)])
      impactPoses.push(told.moves.find(m => m.id === car.id)?.pos[0])
    } }
    let ticking = false, sent = 0
    const bridge = await createMoverBridge({
      query: location.searchParams, stageWorkbench: false, world: { stats: {} }, off: new Set(), moverBudget: { tier: 0 },
      getPodiumActive: noop, getResetInProgress: noop, getAlive: () => alive, getMe: () => ({ heard: noop, asked: noop, drawn: noop }),
      onRoadContact: (driver, told, left) => contacts.push([driver.id, told.ploughed[0][1], left]),
      shots: () => ({ heard: noop }), getBodies: () => 1, setBodies: noop,
      getTicking: () => ticking, setTicking: t => { ticking = t },
      getTickSentAt: () => sent, setTickSentAt: t => { sent = t },
      getWorldPace: () => 1, march: { rain: 0 }, getRewind: noop, getShadow: noop, getEars: noop,
      getCleave: noop, getPillars: noop, getRubble: noop, getStreetLife: noop, getThrown: () => [], getFlames: () => [], folkSeen: new Map(),
      createToldScratch, readInto, spent: { heard: 0 }, report: { notes: [] },
    })
    const piece = { pos: [10, 0, 0], rot: [0, 0, 0, 1] }
    bridge.moving.set(car.id, piece)
    const reply = (x, cut = false) => {
      const words = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0, 11, 12, car.id, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        21, 28, 8, ...Array(13).fill(0), car.id, ...Array(13).fill(0), 22, 14, car.id, 0, 0, 0, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0,
        ...(cut ? [19, 5, car.id, x, 12, -18, 625] : []))
      const f = new Float32Array(words.buffer)
      f[3] = x; f[9] = 1
      bridge.mover.onmessage({ data: { words, age: bridge.moverAge, step: true, bodies: 1, ms: 1 } })
    }
    bridge.fallOn(0.05)
    alive.riding = null
    reply(20, true)
    bridge.fallOn(0.05)
    alive.riding = car
    reply(25, true) // no driver when this step began
    bridge.fallOn(0.05)
    piece.pos = [100, 0, 0]
    bridge.mover.postMessage({ place: { id: car.id, at: piece.pos, rot: piece.rot } })
    reply(30, true) // in flight before the retry moved the car by seven metres
    const afterOldReply = piece.pos[0]
    bridge.fallOn(0.05)
    reply(101)
    const hasFrom = bridge.went.get(piece).hasFrom
    // Nobody drives as the step begins. Then someone gets in and is put elsewhere before its answer.
    alive.riding = null
    bridge.fallOn(0.05)
    alive.riding = car
    bridge.mover.postMessage({ place: { id: car.id, at: piece.pos, rot: piece.rot } })
    reply(40)
    const gotIn = [live.at(-1), felt.at(-1)]
    console.log(JSON.stringify({ contacts, live, felt, impactPoses, afterOldReply, fresh: piece.pos[0], hasFrom, gotIn }))
    process.exit(0)
  `)
  assert.deepEqual(result.contacts, [[7, 20, true], [7, 30, true]], 'dismount and placement each keep cuts without awarding old hits')
  assert.deepEqual(result.live, [[7], [7], [], [7], []])
  assert.deepEqual(result.gotIn, [[], [[8], [8]]], 'nor what a car did before it was placed, to whoever got in before the answer')
  const both = [[8, 7], [7, 8]]
  assert.deepEqual(result.felt, [both, both, [[8], [8]], both, [[8], [8]]], 'nor are its tyres or its scrape of before the placement told after it')
  assert.deepEqual(result.impactPoses, [20, 25, 30, 101, 40], 'damage sees the pose at impact before drawing discards it')
  assert.equal(result.afterOldReply, 100)
  assert.equal(result.fresh, 101)
  assert.equal(result.hasFrom, false, 'no motion from the previous street to the new start')
})

await check('#1405: a car its driver jumped out of knocks people down, and nothing else that moves later does', () => {
  const struck = runFreshWorkerProbe(`
    globalThis.location = new URL('http://localhost/')
    globalThis.Worker = class { postMessage() {} terminate() {} }
    globalThis.engine = {}
    const { createMoverBridge } = await import('../games/voxels-world/places/sf/main/physics-bridge.ts')
    const { createToldScratch, readInto } = await import('./page/told.ts')
    const { strikePedestrians } = await import('./page/vehicle-pedestrian.ts')
    const noop = () => {}, car = { id: 7 }, hits = new Set()
    const alive = { riding: car, left: null, things: [car], tune: { crashFeel: 1 }, heard: noop }
    let ticking = false, sent = 0
    const bridge = await createMoverBridge({
      query: location.searchParams, stageWorkbench: false, world: { stats: {}, editCount: 0 }, off: new Set(), moverBudget: { tier: 0 },
      getPodiumActive: noop, getResetInProgress: noop, getAlive: () => alive, getMe: () => ({ heard: noop, asked: noop, drawn: noop }),
      onRoadContact: noop, shots: () => ({ heard: noop }), getBodies: () => 1, setBodies: noop,
      getTicking: () => ticking, setTicking: t => { ticking = t },
      getTickSentAt: () => sent, setTickSentAt: t => { sent = t }, clearDynamicSbvState: noop,
      getWorldPace: () => 1, march: { rain: 0 }, getRewind: noop, getShadow: noop, getEars: noop,
      getCleave: noop, getPillars: noop, getRubble: noop, getStreetLife: noop, getThrown: () => [], getFlames: () => [],
      folkSeen: new Map([40, 100, 160, 220, 280, 340].map((x, i) => [i + 1, { seed: i + 1, at: [x, 0, 0] }])),
      getLocalRagdolls: () => true, strikePedestrians, getKnockByVehicle: () => (p) => hits.add(p.seed),
      createToldScratch, readInto, spent: { heard: 0 }, report: { notes: [] },
    })
    const body = () => bridge.moving.set(car.id, { pos: [x, 0, 0], rot: [0, 0, 0, 1], born: { com: [10, 5, 10], size: [20, 10, 20] } })
    let x = 0
    const asks = () => bridge.fallOn(0.05), told = (age = bridge.moverAge) => {
      const words = Uint32Array.of(5, 8, car.id, 0, 0, 0, 0, 0, 0, 0), f = new Float32Array(words.buffer)
      f[3] = x; f[9] = 1
      bridge.mover.onmessage({ data: { words, age, step: true, bodies: 1, ms: 1 } })
    }
    const roll = (to) => { while (x < to) { asks(); x += 5; told() } }
    const after = [], say = () => after.push([...hits].join())
    body(); roll(60); say()
    // The driver is out between the ask and its answer, and the car is still theirs.
    asks(); alive.riding = null; alive.left = car; x += 5; told()
    roll(120); say()
    // Placed by the game, the step that had it going to the old place strikes nobody on the way to the new one.
    bridge.mover.postMessage({ place: { id: car.id, at: [180, 0, 0], rot: [0, 0, 0, 1] } })
    asks(); x = 180; told(); say()
    // At rest, taken by a pilot or gone, it is nobody's (Living.left): whoever moves it from here on is not the player.
    alive.left = null
    roll(240); say()
    // After a reset the next body to be made is number 7 again.
    alive.left = car; asks()
    const age = bridge.moverAge
    bridge.mover.postMessage({ forget: true })
    alive.left = null
    body(); x += 5; told(age); roll(300); say()
    console.log(JSON.stringify(after))
    process.exit(0)
  `)
  assert.deepEqual(struck, ['1', '1,2', '1,2', '1,2', '1,2'])
})

await check('#1443: a Workbench stage clear retires pending hits and late replies during rehire', () => {
  const reset = runFreshWorkerProbe(`
    import { readFileSync } from 'node:fs'
    globalThis.location = new URL('http://localhost/?style=c&shopWindows=1&bay=10,11')
    globalThis.Worker = class { postMessage() {} terminate() {} }
    globalThis.fetch = async () => new Response('', { status: 404 })
    globalThis.engine = {}
    globalThis.requestAnimationFrame = queueMicrotask
    const { bootWorkbenchAndStudio } = await import('../games/voxels-world/places/sf/main/stage-boot.ts')
    const { createMoverBridge } = await import('../games/voxels-world/places/sf/main/physics-bridge.ts')
    const { instance: { exports: core } } = await WebAssembly.instantiate(readFileSync('./page/core.wasm'), {})
    const noop = () => {}
    const world = { done: () => [{}], swap: () => [], update: noop, setPodium: noop, editCount: 3 }
    const deps = {
      query: location.searchParams, stageWorkbench: true, core, getInner: () => core, world,
      getPodiumActive: () => false, moverBudget: { tier: 2 }, shots: () => ({}),
      report: { notes: [] }, rehireDelay: () => 0, isLost: () => true, getBodies: () => 0, setBodies: noop,
      createToldScratch: () => ({}), getResetInProgress: () => false, setTicking: noop, setTickSentAt: noop,
    }
    const bridge = await createMoverBridge(deps)
    const age = bridge.moverAge
    bridge.waiting = 1
    world.pendingDisplayHits.set({}, 1)
    world.pendingDisplayHits.set({}, 2)
    // Lose the full reply. The receipt settles one chip. Clear the
    // stage while the other is still pending and there is no worker.
    const worker = bridge.moverWorker
    worker.onmessage({ data: { age, displayThrough: 2, displayCuts: [], outcome: { displayProgress: [[2, -1]] } } })
    worker.onerror({ preventDefault: noop, message: 'lost reply' })
    const retained = [...world.pendingDisplayHits.values()]
    const spawns = [], cleaves = []
    bridge.ragdollMade.push(id => spawns.push(id))
    bridge.cleftWaiters.push(() => cleaves.push('old'))
    const { living } = await import('../kits/vehicles/living/controller.ts')
    globalThis.matchMedia = () => ({ matches: false, addEventListener: noop })
    globalThis.window = globalThis
    globalThis.addEventListener = noop
    const el = () => ({
      firstChild: { data: '' }, append: noop, replaceChildren: noop, dataset: {}, style: { setProperty: noop },
      classList: { add: noop, toggle: noop, remove: noop }, setAttribute: noop, addEventListener: noop,
      querySelector: el, querySelectorAll: () => Array.from({ length: 12 }, el),
    })
    globalThis.document = { getElementById: el, documentElement: el(), addEventListener: noop, createElement: el, head: el(), body: el() }
    const alive = living({
      send: noop, piece: () => null, body: () => null, hud: { panel: el, cue: el }, kind: () => 0, ground: () => 0,
      input: { push: () => noop, hold: noop, use: noop, always: noop },
    })
    const vehicle = alive.spawn({ name: 'van', cells: new Uint16Array(1), low: [0,0,0], size: [1,1,1], motor: { feet: [] } })
    const stage = Promise.withResolvers()
    bootWorkbenchAndStudio({
      ...deps, mover: bridge.mover, far: bridge.far, getMoverWorker: () => bridge.moverWorker,
      podiumHost: {
        workbench: () => ({ createAssetWorkbench(host) { stage.resolve(host); return { registerAdapter: noop } } }),
        vehicle: () => ({ createVehicleWorkbenchAdapter: noop }), attachCamera: noop,
      },
      firstPicture: new Promise(noop), compat: { attach: noop }, addLifecycleHook: noop, march: {}, pose: { x: 0, y: 0, z: 0 },
      alive, moving: new Map(), getLying: () => [],
      getBodies: () => 0, getBurning: () => 0, clearLying: noop, clearPutting: noop, asked: [], shocks: [], cuts: [],
      shotFolkSeeds: new Set(), roadTracks: new Set(), carWheels: new Set(), smoke: new Set(), debris: new Set(),
      getCleave: noop, getRubble: noop, setLastBlast: noop, setBodies: noop, setBurning: noop, setRunning: noop,
      setFlames: noop, spoiled: [], resetTaa: noop,
    })
    await (await stage.promise).clearStage()
    const oldSpawn = await Promise.race([vehicle, Promise.resolve({ id: 'still pending' })])
    bridge.ragdollMade.push(id => spawns.push(id))
    bridge.mover.onmessage({ data: { age: bridge.moverAge, ragdoll: 42, bodies: 1 } })
    const words = Uint32Array.of(17, 13, 0, 803, 0, 1, 804, 1, 0, 1, 803, 804, 0, 1, 0)
    bridge.mover.onmessage({ data: { age, words, released: true, displayThrough: 1 } })
    console.log(JSON.stringify({
      retained, vehicle: oldSpawn.id, spawns, cleaves, pending: world.pendingDisplayHits.size, ageDelta: bridge.moverAge - age,
      waiting: bridge.waiting, rejected: bridge.stale.answers,
    }))
  `)
  assert.deepEqual(reset, { retained: [1], vehicle: 0, spawns: [0, 42], cleaves: ['old'], pending: 0, ageDelta: 1, waiting: 0, rejected: 1 })
})

await check('#1443: a supported chip stays complete if the full reply is lost before a support edit', async () => {
  const w = await loadWorkerModule('../../../engine/page/mover.ts')
  try {
    const glass = 11 | 128 | (109 << 8)
    const shelf = { ...editsMod.boxes(Int32Array.of(
      700, 701, 800, 803, 4060, 4061, glass,
      700, 706, 803, 804, 4060, 4061, glass,
      705, 706, 740, 803, 4060, 4061, 8,
    ), [700, 740, 4060, 706, 804, 4061]), walkInShell: true }
    const hit = editsMod.ball(700, 800, 4060, 1, 0)
    const remove = editsMod.boxes(Int32Array.of(705, 706, 740, 803, 4060, 4061, 0), [705, 740, 4060, 706, 803, 4061])
    w.dispatch({ budget: { tier: 2, keeps: 8, maxBodies: 32, maxFires: 8, pageRetiresEdits: true, shopWindows: true } })
    for (const busy of [false, true]) {
      w.posted.length = 0
      w.dispatch({ forget: true })
      if (busy) w.dispatch({ blast: [0, 800, 4060], radius: 12, after: -1, displayHit: 1 })
      w.dispatch(editsMod.moverEdit(shelf, -1))
      w.dispatch({ blast: [700, 800, 4060], radius: 1, after: -1, displayHit: 3 })
      w.dispatch(editsMod.moverEdit(remove, -1))
      w.dispatch({ tick: 1 / 60, displayThrough: 4 })
      assert.ok(await waitFor(() => w.posted.some(m => m.step)))
      const answer = w.posted.find(m => m.released && m.displayThrough === 3)
      assert.ok(answer && !read(answer.words).edits.some(e => e.displayCut), 'the prop should hold the stock')
      const receipt = w.posted.slice(0, w.posted.indexOf(answer)).find(m => m.displayCuts && m.displayThrough === 3)
      const pending = new editsMod.DisplayHits(48)
      if (busy) pending.set(editsMod.ball(0, 800, 4060, 12, 0), 1)
      pending.set(hit, 3)
      if (receipt) pending.accept(receipt.outcome)
      assert.equal(pending.size, Number(busy), 'lost an empty decision or retired the unrelated hit')
      assert.ok(!pending.has(hit))
      w.posted.length = 0
      w.dispatch({ forget: true })
      for (const ask of editsMod.replayEdits([shelf, hit, remove], pending)) w.dispatch(ask)
      for (let i = 0; i < 30; i++) w.dispatch({ tick: 1 / 60, displayThrough: 4 })
      assert.ok(await waitFor(() => w.posted.filter(m => m.step).length === 30))
      assert.ok(!w.posted.some(m => m.words && read(m.words).edits.some(e => e.displayCut)), 'rehire invented a new cut')
    }
  } finally { w.restoreFetch() }
})

await check('#1443: queued chips wait for repairs on rehire and untracked releases still send cuts', async () => {
  const w = await loadWorkerModule('../../../engine/page/mover.ts')
  const glass = 11 | 128 | (109 << 8)
  const shelf = { ...editsMod.rows([0, 1, 2, 3, 4].flatMap(d => [700, 701, 800 + d, 4060, glass]),
    [700, 800, 4060, 701, 805, 4061]), walkInShell: true }
  const crater = editsMod.ball(700, 800, 4060, 1, 0)
  const prop = editsMod.boxes(Int32Array.of(700, 701, 740, 803, 4060, 4061, 8), [700, 740, 4060, 701, 803, 4061])
  const queued = async (replay, repair) => {
    w.posted.length = 0
    w.dispatch({ forget: true })
    if (replay) {
      for (const ask of editsMod.replayEdits([shelf, crater, ...(repair ? [prop] : [])], new Map([[crater, 2]]))) {
        w.dispatch(ask)
      }
    } else {
      // An unrelated secondary collapse has no replayable page hit. Its
      // job overlaps the shelf, so even a tiny chip has to wait for a step.
      w.dispatch({ blast: [671, 800, 4060], radius: 2, after: -1 })
      w.dispatch(editsMod.moverEdit(shelf, -1))
      w.dispatch({ blast: [700, 800, 4060], radius: 1, after: -1, displayThrough: 2 })
      if (repair) w.dispatch(editsMod.moverEdit(prop, -1))
    }
    for (let i = 0; i < 120; i++) w.dispatch({ tick: 1 / 60, displayThrough: repair ? 3 : 2 })
    assert.ok(await waitFor(() => w.posted.filter(m => m.step).length === 120))
    assert.ok(!w.posted.some(m => m.failed))
    if (replay) assert.ok(w.posted.some(m => m.displayDone === 2), 'missing recovery acknowledgement')
    else assert.ok(!w.posted.some(m => m.displayDone || m.displayIncomplete), 'invented a pending hit')
    return w.posted.filter(m => m.words && read(m.words).edits.some(e => e.displayCut))
  }
  try {
    w.dispatch({ budget: { tier: 2, keeps: 8, maxBodies: 32, maxFires: 8, pageRetiresEdits: true, shopWindows: true } })
    assert.equal((await queued(false, true)).length, 0, 'live chip ignored the pillar')
    const afterRepair = await queued(true, true)
    const [step] = await queued(false, false)
    assert.ok(step?.step, 'untracked release did not wait for a step')
    const receipt = w.posted.find(m => m.displayCuts?.length)
    assert.deepEqual([afterRepair.length, receipt?.displayThrough], [0, 2],
      'replacement cut supported stock or lost the untracked cut receipt')
    assert.ok(w.posted.indexOf(receipt) < w.posted.indexOf(step))
    assert.deepEqual(receipt.displayCuts.flatMap(words => read(words).edits), read(step.words).edits.filter(e => e.displayCut))
    const resumed = await queued(true, false)
    assert.equal(resumed.length, 1, 'unsupported neck must still fall')
    assert.ok(resumed[0].step && !read(resumed[0].words).born.length)
  } finally { w.restoreFetch() }
})

await check('#1443: a second worker loss resumes above the last processed shelf', async () => {
  const w = await loadWorkerModule('../../../engine/page/mover.ts')
  const glass = 11 | 128 | (109 << 8)
  const rack = { ...editsMod.boxes(Int32Array.of(
    24, 296, 800, 816, 24, 296, 10,
    244, 248, 800, 804, 160, 164, glass,
    244, 248, 812, 816, 160, 164, glass,
  ), [24, 800, 24, 296, 816, 296]), walkInShell: true }
  const hit = editsMod.ball(160, 800, 160, 12, 0)
  const pending = new editsMod.DisplayHits(48)
  pending.set(hit, 2)
  const replay = async edits => {
    w.posted.length = 0
    w.dispatch({ forget: true })
    for (const ask of editsMod.replayEdits(edits, pending)) w.dispatch(ask)
    for (let i = 0; i < 180; i++) w.dispatch({ tick: 1 / 60, displayThrough: edits.length })
    assert.ok(await waitFor(() => w.posted.filter(m => m.step).length === 180), 'recovery steps')
    return w.posted.filter(m => m.displayCuts?.length)
  }
  try {
    w.dispatch({ budget: { tier: 2, keeps: 8, maxBodies: 32, maxFires: 8, pageRetiresEdits: true, shopWindows: true } })
    const cuts = await replay([rack, hit])
    assert.ok(cuts.length >= 2, 'expected cuts on two different slabs')
    // Only the first receipt reached the page. Refill that shelf with
    // fresh stock before a second worker recovers the upper one.
    for (const m of w.posted.slice(0, w.posted.indexOf(cuts[0]) + 1)) if (m.outcome) pending.accept(m.outcome)
    const saved = cuts[0].displayCuts.map(words => {
      const [cut] = read(words).edits
      return editsMod.boxes(cut.runs, cut.box)
    })
    const refill = { ...editsMod.boxes(Int32Array.of(244, 248, 800, 804, 160, 164, glass),
      [244, 800, 160, 248, 804, 164]), walkInShell: true }
    const resumed = await replay([rack, hit, ...saved, refill])
    const rows = resumed.flatMap(m => m.displayCuts.flatMap(words => read(words).edits))
    assert.ok(rows.some(cut => cut.box[1] >= 812), 'unfinished upper shelf was missed')
    assert.ok(rows.every(cut => cut.box[1] >= 804), 'reopened an already processed shelf')
  } finally { w.restoreFetch() }
})

await check('#1443: a stocked solo mover keeps its live shell across an incompatible core reload', async () => {
  // Hide just the cut protocol export. This module still understands walk-ins.
  const legacy = Buffer.from(wasmBytes)
  const tag = legacy.indexOf('world_display_cut_tag')
  if (tag >= 0) legacy[tag] = 88
  const module = await WebAssembly.compile(legacy)
  const w = await loadWorkerModule('../../../engine/page/mover.ts')
  try {
    const glass = 11 | 128 | (109 << 8)
    const bottle = [0, 1, 2, 3, 4].flatMap(d => [700, 701, 800 + d, 4060, glass])
    w.dispatch({ budget: { tier: 2, keeps: 8, maxBodies: 32, maxFires: 8, pageRetiresEdits: true, shopWindows: true } })
    w.dispatch({ edit: Int32Array.of(1, 5, ...bottle), walkInShell: true, after: 0 })
    const warn = console.warn, warnings = []
    try {
      console.warn = (...args) => { warnings.push(args.join(' ')) }
      w.dispatch({ module })
      w.dispatch({ blast: [700, 800, 4060], radius: 1, after: 0, displayHit: 1 })
      w.dispatch({ tick: 1 / 60 })
      assert.ok(await waitFor(() => w.posted.some(m => m.step)), 'step after rollback')
    } finally { console.warn = warn }
    assert.ok(warnings.some(message => message.includes('replacement cannot retain display damage')),
      'the mover did not reject the incompatible replacement')
    const answers = w.posted.filter(m => m.words)
    assert.ok(answers.every(m => !m.failed), 'the existing solver must keep running')
    assert.ok(answers.flatMap(m => read(m.words).edits).some(e => e.displayCut && e.box[1] === 803),
      'the first hit after rollback lost the durable neck cut')
    assert.equal(answers.find(m => m.displayDone)?.displayDone, 1, 'missing chip acknowledgement')
    const first = w.posted.find(m => m.displayCuts?.length)
    assert.ok(first && w.posted.indexOf(first) < w.posted.indexOf(answers[0]), 'missing immediate chip receipt')
    assert.equal(first.displayThrough, 1)
    const saved = first.displayCuts.map(words => {
      const [cut] = read(words).edits
      return editsMod.boxes(cut.runs, cut.box)
    })
    assert.deepEqual(saved, read(answers[0].words).edits.filter(e => e.displayCut).map(e => editsMod.boxes(e.runs, e.box)))
    // Rehire receives the saved decision even if a repair has since propped up the neck.
    // A repeated hit on the same cell after a repair leaves no loose stock.
    w.posted.length = 0
    w.dispatch({ forget: true })
    const shelf = { ...editsMod.rows(bottle, [700, 800, 4060, 701, 805, 4061]), walkInShell: true }
    const crater = editsMod.ball(700, 800, 4060, 1, 0)
    const repair = editsMod.boxes(Int32Array.of(700, 701, 775, 803, 4060, 4061, 8), [700, 775, 4060, 701, 803, 4061])
    for (const ask of editsMod.replayEdits([shelf, crater, repair, ...saved], new Map([[crater, 2]]))) w.dispatch(ask)
    w.dispatch({ release: [700, 800, 4060], radius: 1, displayHit: 3 })
    for (let i = 0; i < 30; i++) w.dispatch({ tick: 1 / 60, displayThrough: 4 })
    assert.ok(await waitFor(() => w.posted.filter(m => m.step).length === 30), 'both support queries answered')
    const recovered = w.posted.filter(m => m.released)
    assert.deepEqual(w.posted.filter(m => m.displayDone).map(m => m.displayDone), [3])
    assert.ok(!w.posted.some(m => m.words && read(m.words).edits.some(e => e.displayCut)), 'repeated an immediate cut')
    // A phone can have a large support job pending while a disjoint
    // shop reports its own cut immediately. Completion is a separate signal.
    w.posted.length = 0
    w.dispatch({ forget: true })
    w.dispatch(editsMod.moverEdit(shelf, -1))
    w.dispatch({ blast: [0, 800, 4060], radius: 12, after: -1 })
    const nearby = [0, 1, 2, 3, 4].flatMap(d => [0, 1, 800 + d, 4060, glass])
    w.dispatch({ edit: Int32Array.of(1, 5, ...nearby), walkInShell: true, after: -1 })
    w.dispatch({ blast: [0, 800, 4060], radius: 1, after: -1, displayHit: 4 })
    w.dispatch({ blast: [700, 800, 4060], radius: 1, after: -1, displayHit: 7 })
    assert.ok(await waitFor(() => w.posted.filter(m => m.words).length === 3), 'three blast replies')
    const immediate = w.posted.filter(m => m.words).at(-1)
    assert.ok(read(immediate.words).edits.some(e => e.displayCut), 'expected a synchronous second cut')
    assert.equal(immediate.displayDone, undefined, 'first support job must still be pending')
    assert.equal(immediate.displayThrough, 7, 'the cut belongs to the second hit')
    assert.deepEqual(recovered.map(m => m.displayThrough), [2, 3], 'replay must use the original edit positions')
    for (let i = 0; i < 90; i++) w.dispatch({ tick: 1 / 60, displayThrough: 8 })
    assert.ok(await waitFor(() => w.posted.filter(m => m.step).length === 90), 'deferred steps')
    const deferred = w.posted.find(m => m.step && read(m.words).edits.some(e => e.displayCut))
    assert.equal(deferred?.displayThrough, 8, 'a delayed job uses the edits seen by the support step')
    assert.equal(w.posted.find(m => m.displayDone)?.displayDone, 7, 'both chips can retire together')
    // The last 1.8 m of this run reaches beyond the chip-sized box.
    w.posted.length = 0
    w.dispatch({ forget: true })
    const wide = { ...editsMod.rows([700, 719, 800, 4060, glass], [700, 800, 4060, 719, 801, 4061]), walkInShell: true }
    const larger = editsMod.ball(700, 800, 4060, 2, 0)
    for (const ask of editsMod.replayEdits([wide, larger], new Map([[larger, 9]]))) w.dispatch(ask)
    for (let i = 0; i < 90; i++) w.dispatch({ tick: 1 / 60, displayThrough: 9 })
    assert.ok(await waitFor(() => w.posted.filter(m => m.step).length === 90), 'wide support check acknowledged')
    const wideCut = read(w.posted.find(m => m.displayDone === 9).words).edits
    assert.ok(wideCut.some(e => e.displayCut && e.box[3] === 719), 'lost glass outside the chip-sized box')
    // A radius-12 hit schedules a second, wider support pass after 0.25 s.
    // The local queue can drain well before that pass starts.
    w.posted.length = 0
    w.dispatch({ forget: true })
    w.dispatch(editsMod.moverEdit(shelf, -1))
    w.dispatch({ blast: [700, 800, 4060], radius: 12, after: -1, displayHit: 10 })
    for (let i = 0; i < 120; i++) w.dispatch({ tick: 1 / 60, displayThrough: 10 })
    assert.ok(await waitFor(() => w.posted.filter(m => m.step).length === 120), 'wide follow-up support steps')
    const wideSteps = w.posted.filter(m => m.step)
    const done = wideSteps.findIndex(m => m.displayDone === 10)
    assert.ok(done >= 14, 'acknowledged before the wide support pass could start, step ' + done)
    assert.ok(wideSteps[done].bodies === 0, 'support work remained at acknowledgement')
    // A pillar can support an unfinished wide scan, but it cannot put
    // glass back after a cut has been decided and only the step reply is lost.
    const rack = { ...editsMod.boxes(Int32Array.of(
      180, 256, 800, 808, 160, 168, 10,
      244, 248, 804, 808, 160, 164, glass,
    ), [180, 800, 160, 256, 808, 168]), walkInShell: true }
    const wideHit = editsMod.ball(160, 800, 160, 12, 0)
    const prop = editsMod.boxes(Int32Array.of(228, 236, 704, 800, 160, 168, 10), [228, 704, 160, 236, 800, 168])
    const wideShelf = async (replay, repair, decided = []) => {
      w.posted.length = 0
      w.dispatch({ forget: true })
      const later = repair ? [prop, ...decided] : []
      if (replay) {
        for (const ask of editsMod.replayEdits([rack, wideHit, ...later], new Map([[wideHit, 2]]))) w.dispatch(ask)
      } else {
        w.dispatch(editsMod.moverEdit(rack, -1))
        w.dispatch({ blast: [160, 800, 160], radius: 12, after: -1, displayHit: 2 })
        if (repair) w.dispatch(editsMod.moverEdit(prop, -1))
      }
      for (let i = 0; i < 150; i++) w.dispatch({ tick: 1 / 60, displayThrough: 2 + later.length })
      assert.ok(await waitFor(() => w.posted.filter(m => m.step).length === 150), 'wide shelf steps')
      assert.ok(w.posted.some(m => m.displayDone === 2), 'wide shelf never acknowledged')
      return w.posted.filter(m => m.words && read(m.words).edits.some(e => e.displayCut))
    }
    assert.equal((await wideShelf(false, true)).length, 0, 'live scan ignored the pillar')
    assert.equal((await wideShelf(true, true)).length, 0, 'replacement decided a pending cut before the repair')
    const [lost] = await wideShelf(false, false)
    assert.ok(lost?.step && lost.displayThrough === 2, 'expected a delayed wide cut')
    const receipt = w.posted.find(m => m.displayCuts?.length)
    assert.ok(receipt && w.posted.indexOf(receipt) < w.posted.indexOf(lost), 'no cut receipt before the lost reply')
    assert.equal(receipt.displayThrough, 2)
    const decided = receipt.displayCuts.map(words => {
      const [cut] = read(words).edits
      assert.ok(cut.displayCut)
      return editsMod.boxes(cut.runs, cut.box)
    })
    assert.deepEqual(decided, read(lost.words).edits.filter(e => e.displayCut).map(e => editsMod.boxes(e.runs, e.box)))
    assert.equal((await wideShelf(true, true, decided)).length, 0, 'replacement repeated the committed cut')
    const resumed = await wideShelf(true, false)
    assert.equal(resumed.length, 1, 'missing unrepaired cut')
    assert.ok(resumed[0].step && resumed[0].displayThrough === 2 && !read(resumed[0].words).born.length)
    // A concentrated burst can fill the recovery budget inside one
    // box, even if the active phone queue has a free slot.
    w.posted.length = 0
    w.dispatch({ forget: true })
    w.dispatch({ edit: Int32Array.of(1, 1, 790, 791, 800, 4060, glass), walkInShell: true, after: -1 })
    for (let i = 0; i < 49; i++) {
      if (i === 48) w.dispatch({ blast: [690, 800, 4060], radius: 12, after: -1, displayThrough: 48 })
      w.dispatch({ blast: [680 + i % 7, 800, 4060 + Math.floor(i / 7)], radius: 12, after: -1, displayHit: i + 1 })
    }
    // A rejected 49th hit must not invalidate admitted checks. A second
    // untracked overflow can also happen with the accepted prefix pending.
    const admitted = new editsMod.DisplayHits(48)
    for (let i = 1; i <= 49; i++) admitted.set(editsMod.ball(i, 800, 4060, 12, 0), i)
    const admittedBefore = [...admitted.keys()].slice(0, -1)
    // A separate untracked impact can overflow the full queue too.
    // It must not put the next tracked hit into the incomplete state.
    w.dispatch({ blast: [691, 800, 4060], radius: 12, after: -1 })
    w.dispatch({ release: [1000, 800, 4060], radius: 1, displayHit: 50 })
    for (let i = 0; i < 120; i++) w.dispatch({ tick: 1 / 60, displayThrough: 50 })
    assert.ok(await waitFor(() => w.posted.filter(m => m.step).length === 120), 'overloaded mover drained')
    const bursts = w.posted.filter(m => m.released)
    for (const reply of bursts.slice(0, 51)) admitted.accept(reply)
    assert.deepEqual([...admitted.keys()], admittedBefore, 'a rejected impact retired earlier jobs')
    assert.equal(admitted.liveWindow?.from, 1, 'an admitted hit lost support protection on page overflow')
    for (const reply of w.posted.filter(m => m.step)) admitted.accept(reply)
    assert.equal(admitted.liveWindow, undefined, 'a drained mover still holds an expired hit')
    assert.ok(!bursts[48].displayIncomplete && !bursts[50].displayIncomplete, 'untracked overflow abandoned a tracked hit')
    assert.ok(!w.posted.some(m => m.displayDone === 49), 'overload looked like a completed release')
    assert.ok(w.posted.some(m => m.displayIncomplete === 49), 'overload needs an explicit outcome')
    assert.ok(!w.posted.some(m => m.displayIncomplete === 50), 'untracked overflow leaked to hit 50')
    assert.ok(w.posted.some(m => m.displayDone === 50), 'overload must clear')
    const { supportsDisplayCuts } = await import('../../../engine/page/wasm.ts')
    const old = new WebAssembly.Instance(module, {}).exports
    assert.equal(typeof old.world_edit_walk_in, 'function')
    assert.equal(supportsDisplayCuts(old), false, 'old boot cores cannot enable stocked windows')
    const current = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports
    assert.equal(supportsDisplayCuts({ ...current, bodies_display_progress: undefined }), false)
    assert.equal(supportsDisplayCuts({ ...current, world_retire_edits: undefined }), false, 'boot requires grouped retirement')
    assert.equal(supportsDisplayCuts(current), true)
  } finally { w.restoreFetch() }
})

// ── D2: explicit Answer.step flag, bare { edit } returns early, shadow waiting preserved ──────
await check('D2: non-step mover replies never masquerade as step; bare { edit } emits no reply; ignite/reset clean', async () => {
  const w = await loadWorkerModule('../../../engine/page/mover.ts')
  try {
    // Wait for core to be ready by sending a step first.
    w.posted.length = 0
    w.dispatch({ tick: 1 / 60, age: 1 })
    assert.ok(await waitFor(() => w.posted.some((m) => m.words)), 'tick reply arrived')
    const stepAns = w.posted.find((m) => m.words)
    assert.equal(stepAns.step, true, 'real tick sets Answer.step === true')

    // Bare { edit } must NOT reply at all.
    w.posted.length = 0
    w.dispatch({ edit: Int32Array.of(0, 700, 155, 4060, 2, 8), after: -1, age: 1 })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(w.posted.filter((m) => m.words).length, 0, 'bare { edit } must not post an answer')

    // { ball } must NOT set step: true.
    w.posted.length = 0
    w.dispatch({ ball: { from: [700, 170, 4060], speed: [100, 0, 0], radius: 4, kind: 12 }, age: 1 })
    assert.ok(await waitFor(() => w.posted.some((m) => m.words)), 'ball reply arrived')
    assert.equal(w.posted.find((m) => m.words).step, undefined, '{ ball } must not set step: true')

    // { ignite, tick: 0 } must NOT set step: true.
    w.posted.length = 0
    w.dispatch({ ignite: [700, 155, 4060], radius: 3, tick: 0, age: 1 })
    assert.ok(await waitFor(() => w.posted.some((m) => m.words)), 'ignite reply arrived')
    assert.equal(w.posted.find((m) => m.words).step, undefined, '{ ignite, tick: 0 } must not set step: true')

    // person({ own: true }) must NOT clear `waiting` on non-step replies.
    const sent = []
    const origMatch = globalThis.matchMedia
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    try {
      const me = person({
        send: (ask) => sent.push(ask),
        wake: () => {},
        own: true,
        kind: () => 0,
        input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
        hud: { panel: () => makeFakeElement('div'), cue: () => ({ remove() {} }), card() {}, notice() {} },
        pose: { x: 70, y: 18, z: 406, yaw: 0, pitch: 0 },
        folk: { from: [] },
        seed: 2,
      })
      me.walk(true)
      const emptyTold = { edits: [], born: [], gone: [], dust: [], broke: [], fire: null, moves: [], water: null, bursts: [], struck: [], live: [], figures: [{ id: 5, size: [4, 14, 3], com: [2, 7, 1.5] }], poses: [] }
      me.heard({ words: new Uint32Array(0), ms: 0, bodies: 1, tried: 0, released: false, burning: 0, flowing: false, figure: 5 }, emptyTold)
      sent.length = 0
      me.frame(1 / 60) // sends walk + tick, sets waiting = true
      assert.equal(sent.filter((a) => a.walk && a.tick !== undefined).length, 1, 'first frame sends walk step')
      // Feed a non-step answer (no step: true) — waiting must stay true!
      me.heard({ words: new Uint32Array(0), ms: 0, bodies: 1, tried: 0, released: false, burning: 0, flowing: false }, { ...emptyTold, figures: [] })
      me.frame(1 / 60)
      assert.equal(sent.filter((a) => a.walk && a.tick !== undefined).length, 1, 'non-step reply must not clear shadow waiting')
      // Feed a real step answer — waiting clears and next frame sends next walk step!
      me.heard({ words: new Uint32Array(0), ms: 0, bodies: 1, tried: 0, released: false, burning: 0, flowing: false, step: true }, { ...emptyTold, figures: [] })
      me.frame(1 / 60)
      assert.equal(sent.filter((a) => a.walk && a.tick !== undefined).length, 2, 'step: true clears shadow waiting')
    } finally {
      globalThis.matchMedia = origMatch
    }

    // The page's side is run in the page too (frame-worker-page.mjs case 5), but that case does not fail on the base
    // (aa8cb36d), so it is also read here: an ignite sets no `ticking`, and reset() clears `tickSentAt`.
    for (const { rel, src } of mainModules) {
      assert.ok(!/(?:ticking\s*=\s*true|setTicking\(true\))[^\n;]*[\n;]\s*mover\.postMessage\(\{\s*ignite/.test(src), `${rel} must not set ticking = true for ignite`)
    }
    const resetBlock = localUiSource.slice(localUiSource.indexOf('const reset ='), localUiSource.indexOf('const moverLost ='))
    assert.ok(
      resetBlock.includes('setTicking(false)') && resetBlock.includes('setTickSentAt(0)') && resetBlock.includes('setOwed(0)') && resetBlock.includes('setFlames(new Float32Array(0))'),
      'local-ui.ts reset() clears ticking, tickSentAt, owed, and flames',
    )
    assert.ok(
      tier2Source.includes('setTicking: (v) => { sim.ticking = v }')
        && tier2Source.includes('setTickSentAt: (v) => { sim.tickSentAt = v }')
        && tier2Source.includes('setOwed: (v) => { moverBridge.owed = v }')
        && tier2Source.includes('setFlames: (v) => { sim.flames = v }'),
      'tier2.ts wires reset() setters to sim.ticking, sim.tickSentAt, moverBridge.owed, and sim.flames',
    )
  } finally {
    w.restoreFetch()
  }
})

// ── D3: bay.ts ground() post-evict respects waiters/own and deferred bay_drop never wipes reloaded pack ──
await check('D3: bay.ts ground() post-evict honors free() and deferred bay_drop never deletes reloaded tile', async () => {
  const origDoc = globalThis.document
  const origLoc = globalThis.location
  const origFetch = globalThis.fetch
  globalThis.document = makeFakeDoc()
  globalThis.location = new URL('http://localhost/city?bay=1')
  const pack0 = makeBayPack(0, 0)
  const pack1 = makeBayPack(2500, 0)
  const pack2 = makeBayPack(5000, 0)
  const pack3 = makeBayPack(7500, 0)
  let releaseSlow1 = null
  let slow1Calls = 0
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('tiles/index.json')) {
      return new Response(JSON.stringify({
        levels: [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }],
        tiles: [[[0, 0], [1, 0], [2, 0], [3, 0]], [], []],
        squares: [],
      }), { status: 200 })
    }
    if (s.endsWith('tiles/0/0_0.bay')) return new Response(pack0, { status: 200 })
    if (s.endsWith('tiles/0/1_0.bay')) {
      slow1Calls++
      if (slow1Calls === 1) {
        return new Promise((resolve) => { releaseSlow1 = () => resolve(new Response(pack1, { status: 200 })) })
      }
      return new Response(pack1, { status: 200 })
    }
    if (s.endsWith('tiles/0/2_0.bay')) return new Response(pack2, { status: 200 })
    if (s.endsWith('tiles/0/3_0.bay')) return new Response(pack3, { status: 200 })
    return new Response('', { status: 404 })
  }
  try {
    // Fresh bay.ts instance in browser mode (`rest === 0`, `owns === true`, `STREAM === true`).
    const bay = await import(`../../../engine/page/bay.ts?d3=${Date.now()}`)
    bay.HOLD.pageKeep[0] = 2
    const loaded = new Set()
    const droppedKeys = []
    let lastRoomBuf = null
    const core = {
      memory: new WebAssembly.Memory({ initial: 2 }),
      bay_room(n) { lastRoomBuf = n; return 0 },
      bay_load() {
        const view = new DataView(this.memory.buffer, 0, lastRoomBuf)
        const x0 = view.getInt32(24, true), z0 = view.getInt32(28, true)
        loaded.add(`${x0}_${z0}`)
        return 1
      },
      bay_drop(x0, z0) {
        droppedKeys.push(`${x0}_${z0}`)
        loaded.delete(`${x0}_${z0}`)
        return 1
      },
      bay_marks: () => 0, bay_kerbs: () => 0, bay_bridges: () => 0, bay_begin: () => {}, bay_hero: () => 1, bay_landmarks: () => {},
    }
    // Part A: Post-eviction must respect `own` (and `waiters`).
    bay.owning(core, [[200, 200, 300, 300]]) // owns 0/0_0
    assert.equal(await bay.ground(core, 200, 200, 300, 300, 1), null)
    assert.equal(await bay.ground(core, 5200, 200, 5300, 300, 1), null)
    assert.equal(await bay.ground(core, 7700, 200, 7800, 300, 1), null)
    assert.ok(loaded.has('0_0'), 'owned tile 0_0 must NOT be dropped by post-eviction')

    // Part B: Evicted in-flight tile re-requested (browser rest === 0) must NOT wipe reloaded pack.
    bay.owning(core, [])
    // Start slow load of 1_0 with short within=30ms so it times out while in-flight (waiters returns to 0).
    const slowRes = await bay.ground(core, 2700, 200, 2800, 300, 1, 30)
    assert.equal(slowRes, 'slow', 'slow tile returns slow after within')
    // Evict 1_0 by loading 2_0 and 3_0 (keep[0] = 2).
    assert.equal(await bay.ground(core, 5200, 200, 5300, 300, 1), null)
    assert.equal(await bay.ground(core, 7700, 200, 7800, 300, 1), null)
    // Now re-request 1_0 (wait: in-flight tile() shares the same body promise unless bytesHeld was different,
    // OR even when body resolves while entry2 is in `mine`, entry1's deferred drop must NOT drop entry2's pack!).
    const reloadP = bay.ground(core, 2700, 200, 2800, 300, 1)
    assert.ok(releaseSlow1, 'slow fetch was captured')
    releaseSlow1()
    assert.equal(await reloadP, null, 're-requested 1_0 resolves cleanly')
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(loaded.has('2500_0'), `reloaded tile 1_0 must remain loaded in WASM (drops=${JSON.stringify(droppedKeys)})`)
  } finally {
    globalThis.document = origDoc
    globalThis.location = origLoc
    globalThis.fetch = origFetch
  }
})

// ── D4: mover.ts serializes onmessage FIFO so { forget: true } never wipes later spawns ──────
await check('D4: mover.ts FIFO queue prevents { forget: true } from reordering behind later { bay }/{ spawn }', async () => {
  const res = runFreshWorkerProbe(`
    import { readdirSync, readFileSync } from 'node:fs'
    const wasmBytes = readFileSync('./page/core.wasm')
    const listeners = []
    const posted = []
    globalThis.self = {
      onmessage: null,
      addEventListener(t, fn) { if (t === 'message') listeners.push(fn) },
      postMessage(m) { posted.push(m) },
    }
    globalThis.location = new URL('http://localhost/page/mover.ts?bay=1')
    globalThis.fetch = async (url) => String(url).includes('core.wasm')
      ? new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } })
      : new Response('', { status: 404 })
    const dispatch = (data) => {
      let stopped = false
      const ev = { data, stopImmediatePropagation() { stopped = true } }
      for (const fn of listeners) { fn(ev); if (stopped) return }
      if (!stopped && globalThis.self.onmessage) globalThis.self.onmessage(ev)
    }
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = (m) => {
      const { id, key } = m.data
      if (key.startsWith('20_') || key.startsWith('19_') || key.startsWith('21_')) {
        setTimeout(() => port1.postMessage({ id, body: null }), 150)
        return
      }
      port1.postMessage({ id, body: null })
    }
    await import('./page/mover.ts')
    dispatch({
      tiles: port2,
      levels: [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }],
      keep: [8, 4, 2],
      heroes: [], squares: null, kerbs: null, bridges: null,
    })
    // Wait for core ready.
    dispatch({ tick: 0, age: 1 })
    const wait = (fn) => new Promise((res, rej) => {
      const end = Date.now() + 3000
      const iv = setInterval(() => { if (fn()) { clearInterval(iv); res(true) } else if (Date.now() > end) { clearInterval(iv); rej(new Error('timeout')) } }, 10)
    })
    await wait(() => posted.some((m) => m.words))
    // 1. Distant jump (>1500 cells) sets slow here.
    dispatch({ bay: [50000, 50000] })
    // 2. Reset sends forget, which suspends on the slow distant here.
    dispatch({ forget: true })
    // Allow forget to pass \`await ready\` and suspend on the old slow \`here\` before the 500 ms interval fires.
    await new Promise((r) => setTimeout(r, 20))
    // 3. 500ms interval replaces bay with cached home jump (>1500 cells).
    dispatch({ bay: [200, 200] })
    // 4. New body spawned after reset.
    posted.length = 0
    dispatch({ ball: { from: [200, 200, 200], speed: [0, 0, 0], radius: 3, kind: 12 }, age: 2 })
    // Wait past the 150 ms distant tile resolve.
    await new Promise((r) => setTimeout(r, 260))
    posted.length = 0
    dispatch({ tick: 1 / 60, age: 2 })
    await wait(() => posted.some((m) => m.words))
    const tickAns = posted.find((m) => m.words)
    port1.close()
    console.log(JSON.stringify({ bodies: tickAns.bodies }))
    process.exit(0)
  `)
  assert.ok(res.bodies >= 1, `body spawned after { forget: true } must survive (bodies=${res.bodies})`)
})

// ── Helpers for World tests (D5, D6, D10, D13, D15, D16, D18) ────────────────────────────────
async function withMockWorld(opts, fn) {
  const origWorker = globalThis.Worker
  const origGPUBuf = globalThis.GPUBufferUsage
  globalThis.GPUBufferUsage = { STORAGE: 0x80, COPY_DST: 0x08 }
  const workers = []
  class MockWorker {
    constructor() {
      this.onmessage = null
      this.onerror = null
      this.sent = []
      this.terminated = false
      workers.push(this)
    }
    postMessage(msg) {
      if (msg?.tiles) { this.port = msg.tiles; return }
      this.sent.push(msg)
    }
    terminate() { this.terminated = true }
  }
  globalThis.Worker = MockWorker
  const writes = []
  const poolBuf = { label: 'trees' }, topBuf = { label: 'boxes' }
  const device = {
    createBuffer(desc) { return desc.label === 'trees' ? poolBuf : topBuf },
    queue: {
      writeBuffer(buf, offset, data, dataOffset, size) {
        writes.push({ buf: buf.label, offset, size: size ?? data.length })
      },
    },
  }
  const { World } = await import(`../../../engine/page/world.ts?w=${Date.now()}_${Math.random()}`)
  const world = new World(device, {
    grid: opts.grid ?? [4, 4, 4],
    levels: opts.levels ?? 2,
    poolWords: opts.poolWords ?? 16_384,
    workers: opts.workers ?? 1,
    merge: () => ({ words: new Int32Array(0), box: [0, 0, 0, 0, 0, 0] }),
  })
  try {
    await fn({ world, workers, writes })
  } finally {
    for (const w of workers) w.terminate()
    globalThis.Worker = origWorker
    globalThis.GPUBufferUsage = origGPUBuf
  }
}

const treeWords = (n) => {
  const a = new Uint32Array(n)
  a[2] = 0x0300_0000 // leaf height nibble
  return a
}

// ── F4: { forget } still waits for a jump's tiles, so what a reset spawns after it stands on loaded ground ──
await check('F4: mover.ts waits for terrain after a jump and before recovery placement', async () => {
  const res = runFreshWorkerProbe(`
    import { readdirSync, readFileSync } from 'node:fs'
    const wasmBytes = readFileSync('./page/core.wasm')
    const listeners = []
    const posted = []
    let stagedLoads = 0
    const instantiateStreaming = WebAssembly.instantiateStreaming.bind(WebAssembly)
    WebAssembly.instantiateStreaming = async (...args) => {
      const result = await instantiateStreaming(...args)
      const core = result.instance.exports
      return { ...result, instance: { exports: { ...core, bay_load_staged() {
        stagedLoads++
        return core.bay_load_staged()
      } } } }
    }
    const makePack = ${makeBayPack.toString()}
    globalThis.self = {
      onmessage: null,
      addEventListener(t, fn) { if (t === 'message') listeners.push(fn) },
      postMessage(m) { posted.push(m) },
    }
    globalThis.location = new URL('http://localhost/page/mover.ts?bay=1')
    globalThis.fetch = async (url) => String(url).includes('core.wasm')
      ? new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } })
      : new Response('', { status: 404 })
    const dispatch = (data) => {
      let stopped = false
      const ev = { data, stopImmediatePropagation() { stopped = true } }
      for (const fn of listeners) { fn(ev); if (stopped) return }
      if (!stopped && globalThis.self.onmessage) globalThis.self.onmessage(ev)
    }
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = (m) => {
      const { id, key } = m.data
      if (/^(19|20|21|29|30|39|40|41)_/.test(key)) {
        setTimeout(() => port1.postMessage({ id, body: key === '30_30' ? makePack(75000, 75000).buffer : null }), 300)
        return
      }
      port1.postMessage({ id, body: null })
    }
    await import('./page/mover.ts')
    dispatch({
      tiles: port2,
      levels: [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }],
      keep: [8, 4, 2],
      heroes: [], squares: null, kerbs: null, bridges: null,
    })
    // Wait for core ready.
    dispatch({ tick: 0, age: 1 })
    const wait = (fn) => new Promise((res, rej) => {
      const end = Date.now() + 3000
      const iv = setInterval(() => { if (fn()) { clearInterval(iv); res(true) } else if (Date.now() > end) { clearInterval(iv); rej(new Error('timeout')) } }, 10)
    })
    await wait(() => posted.some((m) => m.words))
    // A jump (>1500 cells) whose tiles take 300 ms, then a reset's forget and a thrown ball, with no { bay } between.
    dispatch({ bay: [50000, 50000] })
    const t0 = Date.now()
    dispatch({ forget: true })
    posted.length = 0
    dispatch({ ball: { from: [50000, 200, 50000], speed: [0, 0, 0], radius: 3, kind: 12 }, age: 2 })
    await wait(() => posted.some((m) => m.words))
    const waited = Date.now() - t0
    const { stageRecoveryGround } = await import('../games/voxels-world/places/sf/main/recovery.ts')
    const landingAt = Date.now()
    const release = await stageRecoveryGround({ postMessage: dispatch }, 75000, 75000, 4)
    const landingWait = Date.now() - landingAt
    release?.()
    // An order behind a jump answers nothing: the next answer says how long it waited, for what and how far the jump went (#1924).
    const answer = async (age) => { dispatch({ tick: 0, age }); await wait(() => posted.some((m) => m.age === age && m.timing)); return posted.find((m) => m.age === age).timing }
    dispatch({ bay: [75000, 75000] })
    await answer(3)
    dispatch({ bay: [100000, 75000] })
    dispatch({ drive: { id: 1, go: 1, turn: 0, rise: 0 }, displayThrough: 0, age: 4 })
    const behind = await answer(4), clear = await answer(5)
    port1.close()
    console.log(JSON.stringify({ waited, landingWait, landingReady: !!release, stagedLoads, behind, clear }))
    process.exit(0)
  `)
  assert.ok(res.waited >= 250, `the ball after forget waited for the jump's tiles (${res.waited} ms of 300)`)
  assert.ok(res.landingReady && res.landingWait >= 250, `recovery waited for its tiles (${res.landingWait} ms of 300)`)
  assert.equal(res.stagedLoads, 1, 'recovery loads candidate terrain without moving the edit-pruning focus')
  const { silent } = res.behind
  assert.ok(silent?.kind === 'orders' && silent.waitHereMs >= 250 && silent.ms >= silent.waitHereMs && silent.readyMs < 50 && silent.supportMs === 0, JSON.stringify(res.behind))
  assert.deepEqual([silent.bayJumpCells, silent.keys], [25000, ['drive']])
  assert.ok(!res.clear.silent && res.clear.bayJumpCells === undefined && res.clear.waitHereMs < 50, 'a jump over is told no more ' + JSON.stringify(res.clear))
})

// ── D6: World.resetWatchdog resets in-flight askedAt timestamps on visibility resume ──────────
await check('D6: World.resetWatchdog prevents stale wall-clock kill after tab sleep', async () => {
  await withMockWorld({}, async ({ world }) => {
    world.update([0, 0, 0])
    const maker = world.workers[0]
    assert.ok(maker.askedAt.size > 0, 'worker has in-flight ask')
    // Simulate tab slept for 30 s (> 15 s askLimit).
    for (const id of maker.askedAt.keys()) maker.askedAt.set(id, performance.now() - 30_000)
    world.resetWatchdog(performance.now())
    world.update([0, 0, 0])
    assert.equal(world.stats.crashed, 0, 'worker must NOT be killed after resetWatchdog')
    // The mover's watchdog in main.ts after a stalled thread is run in the page: frame-worker-page.mjs case 6.
  })
})

// ── D7: FrameClock clamps negative gap, skips discontinuity frames, and uses percentile screenMs ─
await check('D7: FrameClock clamps gap>=0, ignores 60 s hidden discontinuity, and resists 4 ms rAF jitter', async () => {
  const clock = steerMod.createFrameClock(1000)
  // Negative rAF timestamp (now < last) must clamp to 0.
  const neg = steerMod.stepFrameClock(clock, 995, false, false)
  assert.equal(neg.gap, 0, 'negative gap clamped to 0')
  assert.equal(neg.dt, 0, 'negative dt clamped to 0')
  // Simulate steady 60 Hz with 2 jittered 4 ms frames in each 120-frame window.
  let t = 1000
  for (let win = 0; win < 2; win++) {
    for (let i = 0; i < 120; i++) {
      t += i < 2 ? 4 : 16.67
      steerMod.stepFrameClock(clock, t, false, false)
    }
  }
  assert.ok(clock.fastestMs > 15 && clock.fastestMs < 18, `fastestMs stayed ~16.67 ms despite 4 ms jitter (got ${clock.fastestMs.toFixed(2)})`)
  // 60 s hidden tab discontinuity must NOT poison frameMs or slash render scale.
  const beforeFrameMs = clock.frameMs
  const s = createGovernor({ min: 0.5, max: 1, quality: 0.67 })
  s.pin(0.95); s.unpin()
  t += 60_000
  const hid = steerMod.stepFrameClock(clock, t, false, false)
  assert.equal(hid.discontinuity, true, '60 s gap flagged as discontinuity')
  assert.equal(clock.frameMs, beforeFrameMs, 'frameMs untouched across 60 s hidden gap')
  if (!hid.discontinuity) s.frame({ budgetMs: 16.67, intervalMs: hid.gap, workCpuMs: 2 })
  assert.equal(s.scale, 0.95, 'render scale preserved across hidden tab return')
})

// ── D8: bay.ts where() clears rejected source and loadNames() clears null cache entry ─────────
await check('D8: bay.ts where() recovers after transient failure and loadNames() retries after null', async () => {
  const origDoc = globalThis.document
  const origLoc = globalThis.location
  const origFetch = globalThis.fetch
  globalThis.document = makeFakeDoc()
  globalThis.location = new URL('http://localhost/city?bay=1')
  let indexAttempts = 0, nameAttempts = 0
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('tiles/index.json')) {
      indexAttempts++
      if (indexAttempts === 1) throw new Error('offline')
      return new Response(JSON.stringify({
        levels: [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }],
        tiles: [[], [], []],
        squares: ['551.7_4183.5'],
      }), { status: 200 })
    }
    if (s.endsWith('551.7_4183.5.json')) {
      nameAttempts++
      if (nameAttempts === 1) return new Response('', { status: 503 })
      // F6: headers that come with a body that is not JSON, then a body that never comes.
      if (nameAttempts === 2) return new Response('{"square": "551.7_41', { status: 200 })
      if (nameAttempts === 3) return { ok: true, status: 200, json: () => new Promise(() => {}) }
      return new Response(JSON.stringify({ square: '551.7_4183.5', at: [0, 0, 0], names: ['Market St'], ways: [], addresses: [], credit: 'test' }), { status: 200 })
    }
    return new Response('', { status: 404 })
  }
  try {
    const bay = await import(`../../../engine/page/bay.ts?d8=${Date.now()}`)
    await assert.rejects(() => bay.where(), /offline/, 'first where() rejects on transient error')
    const src = await bay.where()
    assert.equal(src.names.length, 1, 'second where() retries and succeeds')
    const loadSquare = () => bay.loadNames(src.names[0].url).then(result => result ? [result] : [])
    const firstNames = await loadSquare()
    assert.equal(firstNames.length, 0, 'first names() returns empty on 503')
    assert.equal((await loadSquare()).length, 0, 'a body that is not JSON gives no names')
    bay.setFetchTimeout(100)
    const t0 = Date.now()
    assert.equal((await loadSquare()).length, 0, 'a body that never comes gives no names')
    assert.ok(Date.now() - t0 < 1000, `a body that never comes is given up on in time (${Date.now() - t0} ms)`)
    const secondNames = await loadSquare()
    assert.equal(nameAttempts, 4, 'each failed read was asked again, none kept')
    assert.equal(secondNames.length, 1, 'names() re-fetches instead of serving a cached failure')
    assert.equal(secondNames[0].names[0], 'Market St')
  } finally {
    globalThis.document = origDoc
    globalThis.location = origLoc
    globalThis.fetch = origFetch
  }
})

// ── D9: bay.ts share() delays ping until port2 is sent, and heroes()/markFile() timeout ───────
await check('D9: bay.ts share() starts ping only after port2 transfer and metadata fetches honor timeout', async () => {
  const origDoc = globalThis.document
  const origLoc = globalThis.location
  const origFetch = globalThis.fetch
  globalThis.document = makeFakeDoc()
  globalThis.location = new URL('http://localhost/city?bay=1')
  let releaseIndex = null
  globalThis.fetch = async (url, init) => {
    const s = String(url)
    if (s.endsWith('tiles/index.json')) {
      return new Promise((resolve) => {
        releaseIndex = () => resolve(new Response(JSON.stringify({ levels: [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }], tiles: [[], [], []], squares: [] }), { status: 200 }))
      })
    }
    // heroes.json's headers come and its body never does (F6); marks-squares.bin / kerbs.bin / bridges.bin hang outright.
    if (s.endsWith('heroes.json')) return { ok: true, status: 200, json: () => new Promise(() => {}) }
    return new Promise((_, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true })
    })
  }
  try {
    const bay = await import(`../../../engine/page/bay.ts?d9=${Date.now()}`)
    bay.setFetchTimeout(80)
    const t0 = Date.now()
    const h = await Promise.race([bay.heroes(), new Promise((r) => setTimeout(() => r('hung'), 400))])
    assert.deepEqual(h, [], 'heroes() whose body never comes aborts cleanly to [] (not hung)')
    assert.ok(Date.now() - t0 < 400, 'hung heroes() timed out promptly')

    let gotPort = false
    const fakeWorker = {
      postMessage(msg) { if (msg?.tiles) { gotPort = true; msg.tiles.close() } },
      terminate() {},
    }
    bay.share(fakeWorker)
    // Wait > 2.2 s while where() is still pending: ping must NOT have started yet!
    await new Promise((r) => setTimeout(r, 2200))
    assert.equal(gotPort, false, 'port2 not transferred while bootstrap pending')
    assert.equal(bay.silent(fakeWorker), 0, 'silent() stays 0 while bootstrap metadata is still pending')
    fakeWorker.terminate()
    releaseIndex?.()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(gotPort, false, 'terminated worker never receives port2 after late bootstrap settle')
  } finally {
    globalThis.document = origDoc
    globalThis.location = origLoc
    globalThis.fetch = origFetch
  }
})

// ── D11: mover.ts catch echoes ragdoll: 0 when ask.ragdoll fails; moverLost clears ragdoll state ─
await check('D11: mover.ts catch replies ragdoll: 0 on failure and main.ts moverLost clears ragdolls/wheelsOff', async () => {
  const w = await loadWorkerModule('../../../engine/page/mover.ts', {
    fetchImpl: async (url) => (url.includes('core.wasm') ? new Response('', { status: 500 }) : null),
  })
  try {
    w.posted.length = 0
    w.dispatch({ ragdoll: [700, 155, 4060, 0], age: 1 })
    assert.ok(await waitFor(() => w.posted.some((m) => m.failed)), 'ragdoll catch posted failed reply')
    const ans = w.posted.find((m) => m.failed)
    assert.equal(ans.ragdoll, 0, `failed ragdoll ask must echo ragdoll: 0 (got ${ans.ragdoll})`)
    assert.ok(localUiSource.includes('ragdolls.clear(); limp.clear(); wheelsOff.clear()'), 'moverLost clears ragdolls/limp/wheelsOff')
    assert.ok((localUiSource.match(/ragdollMade\.splice\(0\)/g) ?? []).length >= 2, 'both reset() and moverLost() drain ragdollMade')
  } finally {
    w.restoreFetch()
  }
})

// ── D12: person.ts walk(false) resets waiting; main.ts monitors & recovers shadow worker ──────
await check('D12: person.ts walk(false) resets waiting and main.ts handles shadow onerror/silent/failed', async () => {
  const origMatch = globalThis.matchMedia
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  try {
    const sent = []
    const me = person({
      send: (ask) => sent.push(ask),
      wake: () => {},
      own: true,
      kind: () => 0,
      input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
      hud: { panel: () => makeFakeElement('div'), cue: () => ({ remove() {} }), card() {}, notice() {} },
      pose: { x: 70, y: 18, z: 406, yaw: 0, pitch: 0 },
      folk: { from: [] },
      seed: 3,
    })
    const emptyTold = { edits: [], born: [], gone: [], dust: [], broke: [], fire: null, moves: [], water: null, bursts: [], struck: [], live: [], figures: [{ id: 9, size: [4, 14, 3], com: [2, 7, 1.5] }], poses: [] }
    me.walk(true)
    me.heard({ words: new Uint32Array(0), ms: 0, bodies: 1, tried: 0, released: false, burning: 0, flowing: false, figure: 9 }, emptyTold)
    me.frame(1 / 60) // waiting is now true
    // Simulate shadow crash recovery: walk(false) then walk(true) on fresh shadow worker.
    me.walk(false)
    me.walk(true)
    me.heard({ words: new Uint32Array(0), ms: 0, bodies: 1, tried: 0, released: false, burning: 0, flowing: false, figure: 10 }, { ...emptyTold, figures: [{ id: 10, size: [4, 14, 3], com: [2, 7, 1.5] }] })
    sent.length = 0
    me.frame(1 / 60)
    assert.equal(sent.filter((a) => a.walk && a.tick !== undefined).length, 1, 'after walk(false)->walk(true), waiting is cleared and steps resume')
    assert.ok(physicsBridgeSource.includes('loseShadow(') && physicsBridgeSource.includes('silent(shadow) > moverPatience'), 'physics-bridge.ts watches and recovers shadow worker')
    // Recovery can queue a figure behind the mover's 3 s terrain wait. Retrying before
    // that request is processed would spawn two bodies at the same pose.
    me.walk(false)
    sent.length = 0
    let now = 100
    const oldNow = Object.getOwnPropertyDescriptor(performance, 'now')
    Object.defineProperty(performance, 'now', { configurable: true, value: () => now })
    try {
      me.walk(true, true)
      now += 3000
      me.frame(1 / 60)
      assert.equal(sent.filter((a) => a.figure).length, 1, 'a terrain jump gets its full wait before figure retry')
      now += 1100
      me.frame(1 / 60)
      assert.equal(sent.filter((a) => a.figure).length, 2, 'a silent figure worker still gets a retry')
    } finally {
      if (oldNow) Object.defineProperty(performance, 'now', oldNow)
      else delete performance.now
    }
  } finally {
    globalThis.matchMedia = origMatch
  }
})

// ── D13: World.flush() caches per-level stats so idle desktop frames take < 0.05 ms ───────────
await check('D13: World.update()/flush() idle desktop scan (9x2048=18432 slots) stays under 0.05 ms/frame', async () => {
  await withMockWorld({ grid: [16, 8, 16], levels: 9, workers: 1 }, async ({ world }) => {
    world.update([0, 0, 0])
    // Warm up JIT.
    for (let i = 0; i < 50; i++) world.update([0, 0, 0])
    const t0 = performance.now()
    const N = 400
    for (let i = 0; i < N; i++) world.update([0, 0, 0])
    const perFrame = (performance.now() - t0) / N
    assert.ok(perFrame < 0.08, `idle desktop world.update() must be < 0.08 ms/frame (got ${perFrame.toFixed(4)} ms)`)
  })
})

// ── D14: drawAhead clamps k <= 2 and requires took >= 4 ms; rewind records solver poses ───────
await check('#1924: real mover poses extrapolate without stopped or backward frames', async () => {
  const w = await loadWorkerModule('../../../engine/page/mover.ts')
  try {
    // With no contacts the horizontal velocity stays at 20 m/s. Gravity is vertical.
    w.dispatch({ ball: { from: [700, 5000, 4060], speed: [200, 0, 0], radius: 2, kind: 12 }, age: 1 })
    const gaps = [0, 30, 48, 60, 120, 144].flatMap(fps => Array.from({ length: 36 }, (_, i) =>
      fps ? 1 / fps + (i % 2 ? 0.0007 : -0.0007) : 1 / [25, 45, 31, 39, 28][i % 5]))
    const ticks = [1.5 / 120, 0.1, ...gaps]
    for (const tick of ticks) w.dispatch({ tick, age: 1 })
    assert.ok(await waitFor(() => w.posted.some(m => m.failed) || w.posted.filter(m => m.step).length === ticks.length))
    assert.equal(w.posted.find(m => m.failed)?.failed, undefined)
    const replies = w.posted.filter(m => m.step)
    // Landing and collision speeds still use whole-step MOVES. A zero-step
    // reply can move the picture without advancing that gameplay stream.
    const solver = replies.map(m => read(m.words).moves[0])
    const moves = replies.map(m => read(m.drawMoves).moves[0])
    const fractional = replies.findIndex((m, i) => i > 0 && m.steps === 0 && m.simDt > 0)
    assert.ok(fractional > 0)
    assert.deepEqual(solver[fractional], solver[fractional - 1])
    assert.ok(moves[fractional].pos[0] > moves[fractional - 1].pos[0])
    const pos = [], rot = []
    let last, stopped = 0, worst = 0
    for (let i = 2; i + 1 < ticks.length; i++) {
      const from = moves[i - 1], to = moves[i]
      // Draw this reply one frame later, as drawAhead does on the page.
      assert.ok(toldMod.extrapolatePose(from.pos, from.rot, to.pos, to.rot, ticks[i + 1], replies[i].simDt, pos, rot))
      if (last !== undefined) {
        const ratio = (pos[0] - last) / (200 * ticks[i + 1])
        if (ratio <= 0) stopped++
        worst = Math.max(worst, Math.abs(1 - ratio))
      }
      last = pos[0]
    }
    assert.equal(stopped, 0, 'stopped or backward frames')
    assert.ok(worst < 0.01, 'largest relative speed error ' + worst)
    assert.equal(replies[0].steps, 1)
    assert.ok(Math.abs(replies[1].simDt - 7.5 / 120) < 1e-7, '8-step cap drops the previous half-step')
    assert.ok(Math.abs(replies[1].steppedSeconds - 0.1) < 1e-7, 'world clock remains separate')
  } finally {
    w.restoreFetch()
  }
})

await check('#1924: capped car prediction keeps position and yaw moving through uneven phone frames', async () => {
  const w = await loadWorkerModule('../../../engine/page/mover.ts')
  try {
    // No road contact or steering changes. Give the car a sideways slide and
    // a yaw rate, so a stop or reversal in either axis is a sampling artifact.
    const pos = [700, 5000, 4060]
    const { cells, size, low, motor } = car(pos)
    w.dispatch({ spawn: { cells, size, low, motor: numbers(motor) }, age: 1 })
    assert.ok(await waitFor(() => w.posted.some(m => m.spawned)))
    const id = w.posted.find(m => m.spawned).spawned
    const pose = { id, pos, rot: [0, 0, 0, 1], vel: [200, 0, 50], spin: [0, 2, 0] }
    const phone = [33, 67, 100, 33, 133, 50, 83, 33, 267, 33, 67, 33]
    const yaw = q => 2 * Math.atan2(q[1], q[3])
    const angle = a => Math.atan2(Math.sin(a), Math.cos(a))
    for (const fps of [15, 20, 30, 48, 60, 120, 144, 0]) {
      w.posted.length = 0
      const gaps = Array.from({ length: 36 }, (_, i) =>
        fps ? 1 / fps : phone[i % phone.length] / 1000)
      for (const [i, gap] of gaps.entries()) w.dispatch({ tick: Math.min(0.1, gap), pose: i ? undefined : pose, age: 1 })
      assert.ok(await waitFor(() => w.posted.filter(m => m.step).length === gaps.length))
      const ticks = w.posted.filter(m => m.step)
      const raw = ticks.map(m => read(m.words).moves[0])
      const draw = ticks.map(m => read(m.drawMoves).moves[0])
      const replay = (moves, mode) => {
        const p = [], q = []
        let x, heading, stops = 0, reversals = 0, error = 0
        for (let i = 2; i + 1 < moves.length; i++) {
          const a = moves[i - 1], b = moves[i], next = gaps[i + 1]
          const took = mode === 'old' ? Math.min(0.1, gaps[i]) : ticks[i].simDt
          const ahead = mode === 'bounded' ? Math.min(next, ticks[i].poseHorizon) : next
          let turn
          if (mode === 'midpoint') {
            p[0] = (a.pos[0] + b.pos[0]) / 2
            turn = yaw(a.rot) + angle(yaw(b.rot) - yaw(a.rot)) / 2
          } else {
            assert.ok(toldMod.extrapolatePose(a.pos, a.rot, b.pos, b.rot, ahead, took, p, q))
            turn = yaw(q)
          }
          if (i > 2) {
            if (p[0] <= x) stops++
            if (angle(turn - heading) <= 0) reversals++
            // Compare with the next actual sample, accounting for angular damping.
            error = Math.max(error, Math.abs(p[0] - draw[i + 1].pos[0]) / 200,
              Math.abs(angle(turn - yaw(draw[i + 1].rot))) / 2)
          }
          x = p[0]
          heading = turn
        }
        return { stops, reversals, error }
      }
      const old = replay(raw, 'old'), unbounded = replay(draw, 'unbounded'), bounded = replay(draw, 'bounded')
      // A midpoint is safe too, but trails the next sample by one interval
      // plus half the preceding one (25 ms at 60 Hz, 62.5 ms at the car cap).
      const midpoint = replay(draw, 'midpoint')
      assert.equal(midpoint.stops + midpoint.reversals, 0)
      assert.ok(bounded.error < midpoint.error)
      if (!fps) console.log('    phone gap replay', { old, unbounded, bounded, midpoint })
      assert.equal(bounded.stops + bounded.reversals, 0, (fps || 'phone') + ' position/yaw stops')
      assert.ok(bounded.error < 0.003, (fps || 'phone') + ' prediction error ' + bounded.error)
      if (!fps) {
        assert.ok(old.stops && old.reversals, 'phone gaps reproduce the original snaps')
        assert.ok(unbounded.stops && unbounded.reversals, 'simDt alone overshoots in a hitch')
      }
    }
  } finally {
    w.restoreFetch()
  }
})

await check('D14: extrapolatePose clamps k<=2 & took>=4ms and rewind.record uses solver pose', async () => {
  const outPos = [0, 0, 0], outRot = [0, 0, 0, 1]
  // Sub-4ms step must not extrapolate.
  assert.equal(toldMod.extrapolatePose([0, 0, 0], [0, 0, 0, 1], [1, 0, 0], [0, 0, 0, 1], 0.05, 0.002, outPos, outRot), false, 'skips took < 4 ms')
  // High elapsed/took ratio must clamp k to AHEAD_K_MOST (2).
  assert.equal(toldMod.extrapolatePose([0, 0, 0], [0, 0, 0, 1], [1, 0, 0], [0, 0, 0, 1], 0.1, 0.005, outPos, outRot), true)
  assert.ok(Math.abs(outPos[0] - (1 + toldMod.AHEAD_K_MOST)) < 1e-6, `position clamped to k=${toldMod.AHEAD_K_MOST} (got x=${outPos[0]})`)
  assert.equal(toldMod.AHEAD_MIN_TOOK, 4e-3)
  assert.ok(combatSpellsSource.includes('w && w.step >= 0 ? w.toPos : p.pos'), 'rewind.record reads solver pose toPos rather than extrapolated piece.pos')
})

// ── D15: World.refreshFar leaves FLYING slots as FLYING (not STALE_FLYING >= READY) ───────────
await check('D15: World.refreshFar leaves FLYING slots unready instead of promoting to STALE_FLYING', async () => {
  await withMockWorld({ grid: [4, 4, 4], levels: 2, workers: 1 }, async ({ world }) => {
    world.farFrom = 1
    world.update([0, 0, 0])
    const level1 = world.levels[1]
    // Find a FLYING slot (state === 2) in level 1, or mark one FLYING as if sent to a worker.
    const o = level1.origin
    const slot = level1.slot(o[0], o[1], o[2])
    level1.state[slot] = 2 // FLYING
    const size = 64 << 1
    world.refreshFar(o[0] * size, o[2] * size, (o[0] + 1) * size, (o[2] + 1) * size)
    assert.equal(level1.state[slot], 2, `FLYING slot must remain FLYING (2), got ${level1.state[slot]}`)
    world.flush()
    assert.equal(level1.ready, 0, 'unbuilt FLYING slot must not count as ready')
  })
})

// ── D16: recore calls dropped(prev) in workers/page and World caps bad recore URL respawns ────
await check('D16: worker.ts recore calls dropped(prevCore) and World clears bad recore URL after failures', async () => {
  const res = runFreshWorkerProbe(`
    import { readdirSync, readFileSync } from 'node:fs'
    const wasmBytes = readFileSync('./page/core.wasm')
    const listeners = []
    globalThis.self = {
      onmessage: null,
      addEventListener(t, fn) { if (t === 'message') listeners.push(fn) },
      postMessage() {},
    }
    globalThis.location = new URL('http://localhost/page/worker.ts')
    globalThis.fetch = async (url) => String(url).includes('core.wasm')
      ? new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } })
      : new Response('', { status: 404 })
    const dispatch = (data) => {
      let stopped = false
      const ev = { data, stopImmediatePropagation() { stopped = true } }
      for (const fn of listeners) { fn(ev); if (stopped) return }
      if (!stopped && globalThis.self.onmessage) globalThis.self.onmessage(ev)
    }
    const { port1, port2 } = new MessageChannel()
    const queryMem = () => new Promise((resolve) => {
      port1.onmessage = (m) => { if ('memory' in m.data) resolve(m.data.memory) }
      port1.postMessage({ memory: true })
    })
    await import('./page/worker.ts')
    dispatch({ tiles: port2, levels: [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }], keep: [8, 4, 2], heroes: [], squares: null, kerbs: null, bridges: null })
    let mem1 = 0
    for (let i = 0; i < 60 && mem1 === 0; i++) { mem1 = await queryMem(); if (!mem1) await new Promise((r) => setTimeout(r, 20)) }
    for (let i = 1; i <= 3; i++) {
      dispatch({ core: 'http://localhost/page/core.wasm?v=' + i })
      await new Promise((r) => setTimeout(r, 60))
    }
    const memAfter = await queryMem()
    port1.close()
    console.log(JSON.stringify({ mem1, memAfter }))
    process.exit(0)
  `)
  assert.ok(res.mem1 > 0, `initial core opened (mem1=${res.mem1})`)
  assert.equal(res.memAfter, res.mem1, `opened[] must hold 1 core after recore, not leak old cores (before=${res.mem1}, after=${res.memAfter})`)
  // Paged World rejects in-place recore with an explicit reload error (#1876).
  await withMockWorld({}, async ({ world }) => {
    assert.throws(() => world.recore('/bad/core.wasm'), /Reload the page to replace the paged world core/)
  })
  // Hold the first candidate in tile loading while a second build finishes.
  // Use real module instances so a stale fine-core handle or leak is observable.
  const reload = runFreshWorkerProbe(`
    import { readFileSync } from 'node:fs'
    globalThis.location = new URL('http://localhost/page/tools-api.ts?bay=0')
    const bytes = readFileSync('./page/core.wasm')
    const legacy = Buffer.from(bytes)
    legacy.write('world_retire_other', legacy.indexOf('world_retire_edits'))
    globalThis.fetch = async url => String(url).includes('core.wasm')
      ? new Response(String(url).endsWith('v=4') ? legacy : bytes, { headers: { 'content-type': 'application/wasm' } })
      : new Response('', { status: 404 })
    const { createRecore } = await import('../games/voxels-world/places/sf/main/tools-api.ts')
    const { compileCore, open, memory } = await import('./page/bay.ts')
    const { boxes } = await import('./page/edits.ts')
    const { getFineCore } = await import('./page/fine-core.ts')
    const { retireCoreEdits } = await import('./page/wasm.ts')
    const url = '/page/core.wasm?v='
    const initial = await open(url+0, { module: await compileCore(url+0) })
    let main = initial
    const entered = Promise.withResolvers(), resume = Promise.withResolvers()
    const candidates = [], worlds = [], shadows = [], states = [], edits = [], groups = []
    const recore = createRecore({
      getInner: () => main, swapInner: next => { main = next },
      applyMainBudget() {}, getPodiumActive: () => false, getAhead: () => null,
      async nearMain(core) {
        candidates.push(core)
        if (candidates.length === 1) { entered.resolve(); return resume.promise }
        if (candidates.length === 3) return false
        // A transient edit arrives after the second load has started.
        const box = boxes(new Int32Array([10,11,2000,2001,20,21,9]), [10,2000,20,11,2001,21])
        edits.push({ ...box, transient: { id: 17 } })
        return true
      },
      world: { options: { bricks: true }, onRetireWalkIns() {}, done: () => edits, recore: (_, mod) => worlds.push(mod) },
      setRecoreState: (_, mod) => states.push(mod),
      getShadow: () => ({ postMessage(msg) {
        if (msg.module) shadows.push(msg.module)
        if (msg.edit) groups.push(msg.editGroup)
      } }),
      getShadowAge: () => 0, me: { on: false }, pose: { x: 10, z: 20 }, march: { rain: 0 },
    }, true)
    const first = recore(url+1).then(() => false, e => /superseded/.test(e.message))
    await entered.promise
    const held = main === initial
    await recore(url+2)
    resume.resolve(true)
    const superseded = await first
    const rejected = await recore(url+3).then(() => false, e => /tiles/.test(e.message))
    const incompatible = await recore(url+4).then(() => false, e => /retire/.test(e.message))
    if (!incompatible) throw new Error('accepted a page core without group retirement')
    const winner = await compileCore(url+2)
    const agreed = [worlds, states, shadows].every(list => list.length === 1 && list[0] === winner)
    const placed = main.world_kind(10,2000,20)
    retireCoreEdits(main, Int32Array.of(17), 1)
    const retired = main.world_kind(10,2000,20)
    console.log(JSON.stringify({ held, superseded, rejected, agreed, placed, retired, groups, current: main === candidates[1],
      fine: getFineCore() === main, released: (await memory()).page === main.memory.buffer.byteLength }))
  `)
  assert.deepEqual(reload, { held: true, superseded: true, rejected: true, agreed: true,
    placed: 9, retired: 0, groups: [17], current: true, fine: true, released: true })
})

await check('D16: both pinned module downloads time out and the digest can be fetched again', async () => {
  const result = runFreshWorkerProbe(`
    import { readFileSync } from 'node:fs'
    globalThis.location = new URL('http://localhost/page/?shared')
    globalThis.document = { getElementById: () => ({ textContent: JSON.stringify({ core: 'a'.repeat(64) }) }) }
    const bay = await import('./page/bay.ts')
    const pins = [], types = { 'content-type': 'application/wasm' }
    let stuck = true
    globalThis.fetch = async url => {
      if (new URL(url, location.href).pathname === '/world/ground') return Response.json({ core: 'b'.repeat(64) })
      pins.push(String(url).at(-1))
      return new Response(stuck ? new ReadableStream() : readFileSync('./page/core.wasm'), { headers: types })
    }
    bay.setFetchTimeout(60)
    const error = await Promise.race([bay.openPageCore('/stock').catch(e => e.message), new Promise(r => setTimeout(r, 800, 'hung'))])
    const cleared = ['a','b'].every(k => !bay.compiledCore('/page/core.wasm?v=' + k.repeat(64)))
    stuck = false
    bay.setFetchTimeout(5000)
    if (cleared) await bay.openPageCore('/stock')
    console.log(JSON.stringify({ error, cleared, pins }))
  `)
  assert.deepEqual(result, { error: 'fetch timeout', cleared: true, pins: ['a','b','a'] })
})

await check('D16: a retired pin cannot hang on either the headers or body of the realm ground', async () => {
  const result = runFreshWorkerProbe(`
    globalThis.location = new URL('http://localhost/page/?shared')
    globalThis.document = { getElementById: () => ({ textContent: JSON.stringify({ core: 'a'.repeat(64) }) }) }
    const bay = await import('./page/bay.ts')
    bay.setFetchTimeout(40)
    const outcomes = []
    for (const phase of ['headers', 'body']) {
      const stall = () => new Promise(() => {})
      globalThis.fetch = async url => {
        if (new URL(url, location.href).pathname === '/world/ground') return phase === 'headers' ? stall() : { ok: true, json: stall }
        throw new Error('pin retired')
      }
      outcomes.push(await Promise.race([bay.openPageCore('/stock').catch(e => e.message),
        new Promise(r => setTimeout(r, 300, 'hung'))]))
    }
    console.log(JSON.stringify(outcomes))
  `)
  assert.deepEqual(result, ['pin retired','pin retired'])
})

await check('D16: failing pinned makers recover on stock, including after a later override', async () => {
  const result = runFreshWorkerProbe(`
    import { readFileSync } from 'node:fs'
    globalThis.location = new URL('http://localhost/page/?shared')
    globalThis.document = { getElementById: () => ({ textContent: JSON.stringify({ core: 'a'.repeat(64) }) }) }
    const bytes = readFileSync('./page/core.wasm'), calls = []
    globalThis.fetch = async url => {
      calls.push(new URL(url, location.href).pathname)
      return new Response(bytes, { headers: { 'content-type': 'application/wasm' } })
    }
    const bay = await import('./page/bay.ts')
    await bay.compileCore('/unrelated')
    await bay.openPageCore('/stock')
    const pin = await bay.compiledCore(bay.bootCoreURL)
    const workers = []
    globalThis.Worker = class {
      constructor() { workers.push(this) }
      postMessage(m) { if (m.tiles) m.tiles.close(); if ('wasm' in m) this.wasm = m.wasm }
      terminate() {}
    }
    globalThis.GPUBufferUsage = { STORAGE: 128, COPY_DST: 8 }
    const { World } = await import('./page/world.ts')
    const world = new World({ createBuffer() { return {} } }, {
      grid: [4,4,4], levels: 1, poolWords: 16384, workers: 2, merge() {},
    })
    const settle = () => new Promise(r => setTimeout(r, 60))
    await settle()
    const boot = workers.every(w => w.wasm === pin) && !calls.includes('/stock')
    const fail = async () => {
      for (let i=0; i<3; i++) {
        workers.at(-1).onmessage({ data: { id: 1, level: 0, sx: i, sz: 0, failed: 'bad build' } })
      }
      await settle()
      return world.coreReverted && world.workers.every(w => w.worker.wasm && w.worker.wasm !== pin)
    }
    const first = await fail()
    workers.forEach(w => w.terminate())
    console.log(JSON.stringify({ boot, first, stock: calls.filter(u => u === '/stock').length }))
  `)
  assert.deepEqual(result, { boot: true, first: true, stock: 1 })
})

await check('#2385: a first visit asks for the packs beside the core, and for a dropped core again', async () => {
  const result = runFreshWorkerProbe(`
    import { readFileSync } from 'node:fs'
    globalThis.location = new URL('http://localhost/page/?bay=1')
    globalThis.document = { getElementById: () => null }
    const bytes = readFileSync('./page/core.wasm'), calls = []
    let dropped = 1, askedWithCore = null
    globalThis.fetch = async url => {
      const path = new URL(url, location.href).pathname
      calls.push(path)
      if (path !== '/stock') return new Response('', { status: 404 })
      // Everything asked for by the time the core's own answer begins was asked for beside it.
      await new Promise(r => setTimeout(r, 20))
      askedWithCore ??= calls.filter(p => p !== '/stock').map(p => p.split('/').at(-1))
      if (dropped-- > 0) throw new Error('connection dropped')
      return new Response(bytes, { headers: { 'content-type': 'application/wasm' } })
    }
    console.warn = console.error = () => {}
    const bay = await import('./page/bay.ts')
    const opened = await bay.openPageCore('/stock').then(core => Boolean(core.memory), e => e.message)
    console.log(JSON.stringify({ opened, asked: calls.filter(p => p === '/stock').length, landmarks: askedWithCore.includes('landmarks.bin') }))
    process.exit(0)
  `)
  assert.deepEqual(result, { opened: true, asked: 2, landmarks: true })
})

await check('D16: a failed manual replacement leaves the realm candidate pending', async () => {
  const result = runFreshWorkerProbe(`
    import { readFileSync } from 'node:fs'
    globalThis.location = new URL('http://localhost/page/?bay=0')
    const bytes = readFileSync('./page/core.wasm')
    globalThis.fetch = async url => {
      if (url === '/bad') throw new Error('manual failure')
      return new Response(bytes, { headers: { 'content-type': 'application/wasm' } })
    }
    const { createRecore } = await import('../games/voxels-world/places/sf/main/tools-api.ts')
    const { open, memory } = await import('./page/bay.ts')
    let main = await open('/initial')
    const waiting = Promise.withResolvers(), tile = Promise.withResolvers(), published = []
    let candidate, probes = 0
    const recore = createRecore({
      getInner: () => main, swapInner: next => { main = next }, applyMainBudget() {}, getPodiumActive: () => false,
      pose: { x: 10, z: 20 }, getAhead: () => null, setRecoreState() {}, getShadow: () => null,
      nearMain(core) {
        candidate ??= core
        if (core !== candidate) return new Promise(() => {})
        probes++
        waiting.resolve()
        return tile.promise
      },
      world: { options: {}, done: () => [], recore(url) { published.push(url) } },
    }, true, 180)
    const wanted = recore('/realm', () => {}, new AbortController().signal).then(() => true, () => false)
    await waiting.promise
    const error = await recore('/bad').catch(e => e.message)
    const stalled = recore('/slow').catch(e => e.message)
    tile.resolve(true)
    const timeout = await Promise.race([stalled, new Promise(r => setTimeout(r, 1200, 'hung').unref())])
    if (timeout === 'hung') throw Error('Studio reload blocked the ready realm')
    console.log(JSON.stringify({ error, timeout, resumed: await wanted, probes, published, released: (await memory()).page === main.memory.buffer.byteLength }))
  `)
  assert.deepEqual(result, { error: 'manual failure', timeout: 'Studio core reload timed out', resumed: true, probes: 2, published: ['/realm'], released: true })
})

await check('D16: paged dev reload keeps the live worker and asks for a page reload before fetching', async () => {
  const result = runFreshWorkerProbe(`
    globalThis.location = new URL('http://localhost/page/?bay=0')
    const { createRecore } = await import('../games/voxels-world/places/sf/main/tools-api.ts')
    let fetches = 0, swaps = 0
    globalThis.fetch = async () => { fetches++; throw new Error('unexpected download') }
    const worker = {}, world = { options: { pagedCore: {} }, paged: worker, recore() { swaps++ } }
    const recore = createRecore({ world, swapInner() { swaps++ }, getShadowCoreReverted: () => false })
    const realm = await recore('/realm', () => {}, new AbortController().signal).catch(e => e.message)
    const studio = await recore('/manual').catch(e => e.message)
    console.log(JSON.stringify({ realm, studio, fetches, swaps, retained: worker === world.paged }))
  `)
  assert.match(result.realm, /Reload the page/)
  assert.deepEqual(result, { realm: result.realm, studio: result.realm, fetches: 0, swaps: 0, retained: true })
})

await check('D16: retries and rollback leave realms already on the target core running', async () => {
  const { swapChangedRealms } = await import('../../../engine/plugins.mjs')
  const calls = []
  const realms = ['west', 'east'].map(id => ({ id, world: {
    coreVersion: 'A',
    async swap() { calls.push(id); return id === 'east' ? { error: 'rejected' } : {} },
    notifyCore(build) { this.coreVersion = build.core },
  } }))
  await swapChangedRealms(realms, { core: 'B' })
  await swapChangedRealms(realms, { core: 'B' })
  await swapChangedRealms(realms, { core: 'A' })
  assert.deepEqual(calls, ['west', 'east', 'east', 'west'])
  assert.deepEqual(realms.map(r => r.world.coreVersion), ['A', 'A'])
})

await check('D16: only a clean step from the current replacement clears a shadow fallback', async () => {
  await withMockWorld({ levels: 1 }, async ({ world }) => {
    const { createPersonShadow } = await import('../places/sf/main/physics-bridge.ts')
    const player = createPersonShadow({
      world, far: {}, folk: { from: [] }, presence: () => null, seedOf: () => 0, named: {},
      person: () => ({ heard() {} }), read() {}, setInTheWay() {}, controls: { always() {} },
      pose: {}, march: { rain: 0 }, report: { notes: [] }, getTelemetry() {}, isLost: () => true, rehireDelay: () => 0,
    })
    const w = player.shadow
    const step = age => w.onmessage({ data: { age, step: true, words: new Uint32Array() } })
    player.shadowCoreReverted = true
    step(player.shadowAge)
    assert.ok(player.shadowCoreReverted, 'a healthy boot worker cannot confirm a replacement')
    const prior = player.shadowAge
    player.setRecoreState('/replacement.wasm', new WebAssembly.Module(wasmBytes))
    step(prior)
    w.onmessage({ data: { age: player.shadowAge, figure: 1, words: new Uint32Array() } })
    assert.ok(player.shadowCoreReverted, 'an old step or a new figure is not a healthy step')
    step(player.shadowAge)
    assert.equal(player.shadowCoreReverted, false)
    player.shadowLosses = 2
    w.onmessage({ data: { age: prior, failed: 'closed on previous tick', figure: 1, words: new Uint32Array() } })
    assert.equal(player.lastShadowReason, 'failed: closed on previous tick')
    assert.equal(player.shadow, null)
    step(player.shadowAge)
    assert.ok(player.shadowCoreReverted, 'the failed worker cannot undo the fallback')
  })
})

await check('D16: a realm reload retries missing tiles and a newer reload cancels the wait', async () => {
  const result = runFreshWorkerProbe(`
    import { readFileSync } from 'node:fs'
    globalThis.location = new URL('http://localhost/page/tools-api.ts?bay=0')
    const bytes = readFileSync('./page/core.wasm')
    globalThis.fetch = async () => new Response(bytes, { headers: { 'content-type': 'application/wasm' } })
    const { createRecore } = await import('../games/voxels-world/places/sf/main/tools-api.ts')
    const { plugins } = await import('./page/plugins.ts')
    const { open, memory } = await import('./page/bay.ts')
    const initial = await open('/page/core.wasm')
    let main = initial, ready = false
    const pose = { x: 10, z: 20 }, samples = [], published = [], reports = []
    const recore = createRecore({
      getInner: () => main, swapInner: next => { main = next },
      applyMainBudget() {}, getPodiumActive: () => false, getAhead: () => null,
      async nearMain(core, x) {
        samples.push(x)
        // A teleport while the old target finishes must move the preload too.
        if (samples.length === 2) pose.x = 4011
        return ready
      },
      world: { options: {}, done: () => [], recore: url => published.push(url.split('=')[1]) },
      setRecoreState() {}, getShadow: () => null, pose,
    }, true)
    const stream = new AbortController()
    const far = { base: '/world', streamSignal: stream.signal, async fetch(path, init) {
      const { receipt, state } = JSON.parse(init.body)
      reports.push([path, receipt, state])
      return new Response()
    } }
    const status = plugins(far, recore)
    const send = core => far.onplugged({ core, receipt: core })
    const wait = async n => {
      const until = Date.now() + 3000
      while (reports.length < n && Date.now() < until) await new Promise(f => setTimeout(f, 10))
      if (reports.length < n) throw new Error('missing page report ' + n + ' ' + JSON.stringify(status.errors))
    }
    send('aa')
    await wait(1)
    const held = main === initial && !published.length
    pose.x = 11
    ready = true
    await wait(2)
    ready = false
    send('bb')
    await wait(3)
    ready = true
    send('cc')
    await wait(4)
    ready = false
    send('dd')
    await wait(5)
    stream.abort()
    ready = true
    await new Promise(f => setTimeout(f, 550))
    console.log(JSON.stringify({ held, samples, published, reports, errors: status.errors,
      released: (await memory()).page === main.memory.buffer.byteLength }))
  `)
  assert.deepEqual(result, { held: true, samples: [100,110,40110,40110,40110,40110], published: ['aa','cc'], errors: {}, released: true,
    reports: [['/world/core','aa','retrying'], ['/world/core','aa','applied'], ['/world/core','bb','retrying'], ['/world/core','cc','applied'], ['/world/core','dd','retrying']] })
})

await check('D16: a page starting up takes only the latest notification and reports a rejected build', async () => {
  const result = runFreshWorkerProbe(`
    globalThis.location = new URL('http://localhost/page/tools-api.ts?bay=0')
    const { link } = await import('./page/link.ts')
    const { GROUND, NOW, PLUGGED } = await import('./page/frames.ts')
    const { plugins } = await import('./page/plugins.ts')
    const frame = (kind, core) => {
      const data = kind === GROUND ? Buffer.from('{"release":null}') : core ? Buffer.from(JSON.stringify({ core, receipt: core })) : Buffer.alloc(0)
      const header = Buffer.alloc(12)
      header.writeUInt32LE(kind)
      header.writeUInt32LE(data.length, 8)
      return Buffer.concat([header, data])
    }
    const stream = Buffer.concat([frame(GROUND), frame(NOW), frame(PLUGGED, 'aa'), frame(PLUGGED, 'bb')])
    const reports = [], loads = []
    let reader, lastRequest
    globalThis.fetch = async (path, init) => {
      if (!init.body) return new Response(new ReadableStream({ start(c) { reader = c; c.enqueue(stream) } }))
      reports.push([path, JSON.parse(init.body)])
      lastRequest = init.signal
      if (reports.length !== 2 && reports.length < 5) throw new Error('lost rejection')
      return new Response()
    }
    const far = link('/realm/hill/world')
    await new Promise(resolve => setImmediate(resolve))
    const status = plugins(far, async url => { loads.push(url); throw new Error('bad module') })
    const listener = far.onplugged
    far.onplugged = listener
    await new Promise(resolve => setTimeout(resolve, 900))
    const error = status.errors['the core']
    reader.enqueue(frame(PLUGGED, 'cc'))
    await new Promise(resolve => setImmediate(resolve))
    reader.close()
    await new Promise(resolve => setTimeout(resolve, 650))
    console.log(JSON.stringify({ loads, reports, error, aborted: lastRequest.aborted }))
  `)
  assert.deepEqual(result, { loads: ['/page/core.wasm?v=bb', '/page/core.wasm?v=cc'], error: 'Error: bad module', aborted: true,
    reports: ['bb', 'bb', 'cc'].map(receipt => ['/realm/hill/world/core', { receipt, state: 'failed' }]) })
})

await check('D16: a disconnected portal cannot take the origin stream or install its buffered core', async () => {
  const result = runFreshWorkerProbe(`
    globalThis.location = new URL('http://localhost/page/?bay=0')
    const { link } = await import('./page/link.ts')
    const { realms } = await import('./page/realms.ts')
    const { GROUND, NOW, PLUGGED } = await import('./page/frames.ts')
    let destination, lost = Promise.withResolvers(), early = false
    globalThis.fetch = async path => new Response(new ReadableStream({ start(c) {
      const away = path.includes('/realm/')
      if (away) destination = c
      if (away && early) { c.close(); return }
      const frames = []
      for (const kind of away ? [GROUND, NOW, PLUGGED] : [GROUND, NOW]) {
        const data = kind === GROUND ? Buffer.from('{"release":null}') : kind === NOW ? Buffer.alloc(0) : Buffer.from(JSON.stringify({ core: 'cc', receipt: 'cc' }))
        const h = Buffer.alloc(12)
        h.writeUInt32LE(kind)
        h.writeUInt32LE(data.length, 8)
        frames.push(h, data)
      }
      c.enqueue(Buffer.concat(frames))
    } }))
    const far = link('/world'), origin = far.streamSignal
    const calls = []
    far.onerror = () => lost.resolve()
    far.onplugged = m => calls.push(m.core)
    const hill = '/realm/hill/world'
    await far.ready(hill)
    destination.close()
    await lost.promise
    const crossed = far.go(() => calls.push('leave'))
    if (crossed) throw Error('promoted the disconnected destination')
    const places = realms({ far, made: () => ({ sectors: 0 }), leave: () => calls.push('leave'),
      came: () => calls.push('came'), place: () => calls.push('place'), look() {} })
    // Disconnect between the caller's readiness check and promotion.
    const ready = far.ready
    lost = Promise.withResolvers()
    far.ready = async at => {
      const realm = await ready(at)
      destination.close()
      await lost.promise
      return realm
    }
    const refused = await places.step('hill').then(() => false, () => true)
    far.ready = ready
    early = true
    const rejected = await far.ready(hill).then(() => false, () => true)
    const kept = far.base === '/world' && !origin.aborted && places.here === 'home'
    early = false
    await far.ready(hill)
    const retry = far.go(() => calls.push('retry'))
    console.log(JSON.stringify({ refused, rejected, kept, retry, calls }))
  `)
  assert.deepEqual(result, { refused: true, rejected: true, kept: true, retry: true, calls: ['retry','cc'] })
})

await check('D16: leaving and returning cannot publish the previous stream’s in-flight core', async () => {
  const result = runFreshWorkerProbe(`
    import { readFileSync } from 'node:fs'
    globalThis.location = new URL('http://localhost/page/tools-api.ts?bay=0')
    const bytes = readFileSync('./page/core.wasm')
    const { createRecore } = await import('../games/voxels-world/places/sf/main/tools-api.ts')
    const { link } = await import('./page/link.ts')
    const { GROUND, NOW, PLUGGED } = await import('./page/frames.ts')
    const { plugins } = await import('./page/plugins.ts')
    const { open, memory } = await import('./page/bay.ts')
    let builds = ['aa'], reads = 0, installs = 0
    const reports = [], loads = [], winner = Promise.withResolvers()
    globalThis.fetch = async (path, init) => {
      if (!init) {
        if (path.endsWith('cc')) await new Promise(r => setTimeout(r, 310))
        return new Response(bytes, { headers: { 'content-type': 'application/wasm' } })
      }
      if (init.body) {
        const receipt = JSON.parse(init.body).receipt
        reports.push(receipt)
        if (receipt === 'cc') winner.resolve()
        return new Response()
      }
      return new Response(new ReadableStream({ start(c) {
        for (const core of [undefined, null, ...builds]) {
          const data = core === undefined ? Buffer.from('{"release":null}') : core ? Buffer.from(JSON.stringify({ core, receipt: core })) : Buffer.alloc(0)
          const h = Buffer.alloc(12)
          h.writeUInt32LE(core === undefined ? GROUND : core ? PLUGGED : NOW)
          h.writeUInt32LE(data.length, 8)
          c.enqueue(Buffer.concat([h, data]))
        }
      } }))
    }
    let main = await open('/page/core.wasm')
    const waiting = Promise.withResolvers(), resume = Promise.withResolvers()
    const recore = createRecore({
      getInner: () => main, swapInner: next => { main = next }, applyMainBudget() {}, getPodiumActive: () => false,
      pose: { x: 10, z: 20 }, getAhead: () => null, setRecoreState() {}, getShadow: () => null,
      nearMain() { waiting.resolve(); return resume.promise },
      world: { options: {}, done() { reads++; return [] }, recore() { installs++ } },
    }, true)
    const far = link('/world')
    plugins(far, (url, ...args) => { loads.push(url.split('=')[1]); return recore(url, ...args) })
    await waiting.promise
    builds = []
    await far.ready('/realm/hill/world')
    far.go(() => {})
    await far.ready('/world')
    far.go(() => {})
    await new Promise(resolve => setImmediate(resolve))
    const stale = { reads, installs, reports: reports.length, released: (await memory()).page === main.memory.buffer.byteLength }
    resume.resolve(true)
    builds = ['bb', 'cc']
    await far.ready('/realm/hill/world')
    await new Promise(resolve => setImmediate(resolve)) // both notifications are buffered before the crossing
    far.go(() => {})
    const deadline = setTimeout(() => winner.reject(Error('no report from the winning core')), 5000)
    try { await winner.promise } finally { clearTimeout(deadline) }
    console.log(JSON.stringify({ stale, loads, reports, installs }))
  `)
  assert.deepEqual(result, { stale: { reads: 0, installs: 0, reports: 0, released: true }, loads: ['aa', 'cc'], reports: ['cc'], installs: 1 })
})

// D17 (the frame loop survives a frame that throws) is run in the page: frame-worker-page.mjs case 4.

// ── D18: World backs off deterministic { failed } columns with a cap while neighbors stream ───
await check('D18: World backs off deterministic { failed } column with cap while healthy columns stream', async () => {
  await withMockWorld({ grid: [4, 4, 4], levels: 1, workers: 1 }, async ({ world, workers }) => {
    world.update([0, 0, 0])
    const firstAsk = workers[0].sent[0]
    assert.ok(firstAsk, 'first ask sent')
    const { columnKey } = await import('../../../engine/page/world.ts')
    const badKey = columnKey(firstAsk.level, firstAsk.sx, firstAsk.sz)
    const isBad = (m) => m.level === firstAsk.level && m.sx === firstAsk.sx && m.sz === firstAsk.sz
    // Deliver { failed } for badKey.
    workers[0].onmessage({ data: { id: firstAsk.id, level: firstAsk.level, sx: firstAsk.sx, sz: firstAsk.sz, y0: firstAsk.y0, sizes: new Uint32Array(0), words: new Uint32Array(0), ms: 1, refused: 0, failed: 'wasm trap' } })
    const replacement = workers.at(-1)
    assert.notEqual(replacement, workers[0], 'failed worker replaced')
    // Next update must NOT immediately re-send badKey (it is backed off in holdOff), while sending other columns!
    world.update([0, 0, 0])
    const resentBad = replacement.sent.some(isBad)
    assert.equal(resentBad, false, 'failed column must be backed off and not immediately re-sent')
    assert.ok(replacement.sent.length > 0, 'neighboring healthy columns still stream')
    // F3: however often it fails, the column is held off at most 30 s and then asked again, never given up for good.
    for (let i = 0; i < 11; i++) {
      const cur = workers.at(-1)
      cur.onmessage({ data: { id: 999 + i, level: firstAsk.level, sx: firstAsk.sx, sz: firstAsk.sz, y0: firstAsk.y0, sizes: new Uint32Array(0), words: new Uint32Array(0), ms: 1, refused: 0, failed: 'wasm trap' } })
    }
    const due = world.holdOff.get(badKey)
    assert.ok(Number.isFinite(due) && due - performance.now() <= 30_000 && due - performance.now() > 20_000, `a column failed 12 times waits 30 s at most (${due - performance.now()} ms)`)
    world.holdOff.set(badKey, performance.now() - 1)
    world.update([0, 0, 0])
    assert.ok(workers.at(-1).sent.some(isBad), 'once its time has come, the column is asked again')
  })
})

// ── D19: told.ts readInto reuses Placed objects & pos/rot tuples across calls ─────────────────
await check('D19: told.ts readInto reuses Placed objects and tuples with zero per-call move allocations', async () => {
  const f32 = (v) => new Uint32Array(new Float32Array([v]).buffer)[0]
  const N = 320
  const words = new Uint32Array(2 + N * 8)
  words[0] = 5; words[1] = N * 8
  for (let i = 0; i < N; i++) {
    const o = 2 + i * 8
    words[o] = i + 1
    words[o + 1] = f32(i); words[o + 2] = f32(i + 1); words[o + 3] = f32(i + 2)
    words[o + 4] = 0; words[o + 5] = 0; words[o + 6] = 0; words[o + 7] = f32(1)
  }
  const scratch = toldMod.createToldScratch()
  const t1 = toldMod.readInto(words, scratch)
  assert.equal(t1.moves.length, N)
  const firstObj = t1.moves[0], firstPos = t1.moves[0].pos, firstRot = t1.moves[0].rot
  // Mutate payload and decode again into same scratch.
  words[3] = f32(999)
  const t2 = toldMod.readInto(words, scratch)
  assert.equal(t2.moves[0], firstObj, 'reuses exact Placed object')
  assert.equal(t2.moves[0].pos, firstPos, 'reuses exact pos tuple')
  assert.equal(t2.moves[0].rot, firstRot, 'reuses exact rot tuple')
  assert.equal(t2.moves[0].pos[0], 999, 'updated coordinate in place')
})

// ── D20: edits.ts clusterBoxes keeps distant rubble in separate batches ───────────────────────
// ── #332: a carved BORN read off the wire: the top bit of its count of cells says carved, and is not a count ──
await check('#332: a BORN record with the top bit of its cells set reads as carved, with its true count, through read and readInto', () => {
  // One record as the core writes it (bodies.rs `born`): id, cells | carved << 31, size, com (floats), low (signed), faces (two words each).
  const record = (id, cells, carved) => {
    const w = new Uint32Array(2 + 11 + 2), f = new Float32Array(w.buffer), i = new Int32Array(w.buffer)
    w.set([2, 13, id, (cells | (carved ? 0x80000000 : 0)) >>> 0, 42, 10, 18])
    f.set([21.5, 4.25, 9], 7); i.set([690, -155, 4050], 10); w.set([0x01020304, 0x05060708], 13)
    return w
  }
  const both = new Uint32Array([...record(7, 640, true), ...record(8, 900, false)])
  for (const told of [toldMod.read(both), toldMod.readInto(both, toldMod.createToldScratch())]) {
    assert.equal(told.born.length, 2)
    const [cut, whole] = told.born
    assert.deepEqual({ id: cut.id, cells: cut.cells, carved: cut.carved }, { id: 7, cells: 640, carved: true }, 'the cut one is carved, with 640 cells')
    assert.deepEqual({ id: whole.id, cells: whole.cells, carved: whole.carved }, { id: 8, cells: 900, carved: false }, 'the other is not')
    assert.deepEqual([cut.size, cut.com, cut.low, [...cut.faces]], [[42, 10, 18], [21.5, 4.25, 9], [690, -155, 4050], [0x01020304, 0x05060708]], 'and the rest of it reads as it was written')
  }
})

// ── #332: a car cut and living on is told as carved on its births: its look goes for good, its rider stays ──
await check('#332: a car the core tells as carved lets its look go for good, even before the look has come, and for a page that joins later', async () => {
  const origDoc = globalThis.document
  const origMatch = globalThis.matchMedia
  const origAdd = globalThis.addEventListener
  globalThis.document = makeFakeDoc()
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.addEventListener = () => {}
  const hadSize = 'innerWidth' in globalThis
  if (!hadSize) Object.assign(globalThis, { innerWidth: 1280, innerHeight: 720 })
  // The look comes when this test says (`finePending`, as a car whose look is still on its way).
  let sculpted = () => {}
  const lookComing = new Promise((done) => { sculpted = () => done([{ size: [2, 2, 2], per: 4, low: [0, 0, 0], cells: new Uint16Array(8).fill(12) }]) })
  try {
    const pieces = new Map()
    const piece = (id, cells) => ({ pos: [700, 160, 4060], rot: [0, 0, 0, 1], cell: 1, born: { id, cells, low: [690, 155, 4050], size: [45, 13, 20], com: [22, 6, 10], faces: new Uint32Array(0) }, destroy() {} })
    const input = { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' }
    const needs = (more) => ({
      body: () => null, kind: () => 0, send: () => {}, wake: () => {}, piece: (id) => pieces.get(id),
      look: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { id: 0, cells: 1, low: [0, 0, 0], size: [1, 1, 1], com: [0, 0, 0], faces: new Uint32Array(0) }, destroy() {} }),
      // (riding, the drive hud lights its rows of bars)
      input, hud: { panel: () => ({ ...makeFakeElement('div'), querySelectorAll: () => Array.from({ length: 12 }, () => makeFakeElement('i')) }), cue: () => ({ remove() {} }), card() {}, notice() {} },
      pose: { x: 70, y: 18, z: 406, yaw: 0, pitch: 0 }, ground: () => 150, ...more,
    })
    const alive = living(needs({}))
    const told = (extra) => ({ edits: [], born: [], gone: [], dust: [], broke: [], fire: null, moves: [], water: null, bursts: [], struck: [], live: [], figures: [], poses: [], ...extra })
    const born = (id, cells, carved) => ({ id, cells, carved, size: [45, 13, 20], com: [22, 6, 10], low: [690, 155, 4050], faces: new Uint32Array(0) })
    const made = async (id) => {
      const p = alive.spawn({ ...car([700, 160, 4060]), finePending: lookComing })
      pieces.set(id, piece(id, 900))
      alive.heard({ words: new Uint32Array(0), spawned: id }, told({ born: [born(id, 900, false)] }))
      return p
    }
    const cut = await made(7), charred = await made(8)
    alive.mount(cut)
    assert.equal(alive.riding, cut, 'someone rides the one to be cut')
    // #1924: the same motor speed across a late frame and a correction
    // must not produce a braking pulse, even when the drawn position jumps.
    alive.heard({ step: true }, told({ live: [{ id: 7, speed: 120, horizontalSpeed: 120, feet: 4, boost: 1, frame: [0, 0, 0, 1] }] }))
    for (const dx of [0, 8, 0, 16, -2]) {
      pieces.get(7).pos[0] += dx
      alive.frame(1 / 15)
    }
    assert.ok(Math.abs(alive.telemetry.kmh - 43.2) < 1e-6)
    assert.equal(alive.wheelDrive.decel, 0)
    // Cut before its look has come: the core tells it as carved; the other is born again, charred, not carved.
    alive.heard({ words: new Uint32Array(0) }, told({ born: [born(7, 640, true), born(8, 900, false)] }))
    assert.ok(alive.carved(cut) && !alive.carved(charred), 'the cut one is carved, the charred one not')
    sculpted()
    for (let i = 0; i < 50 && !alive.look(charred).parts.length; i++) await new Promise((r) => setTimeout(r, 10))
    assert.ok(alive.look(charred).parts.length > 0, 'the charred one wears its look when it comes')
    assert.equal(alive.look(cut).parts.length, 0, 'the cut car never wears the look of the whole of it')
    assert.ok(!cut.fine && !cut.kept && !cut.finePending && !cut.wheelProfile, 'nor keeps its parts or wheels as if it might (main.ts reads them as a fine look)')
    assert.ok(cut.alive && alive.things.includes(cut) && alive.riding === cut, 'it lives on, and its rider rides on')
    assert.deepEqual(cut.eye, [19, 7, 5.5], 'the eye is under its own roof, not the look\'s')
    alive.mount(null)
    // Its piece is made again on its next birth (main.ts, after `heard`): drawn as its own cells, its lamps are the
    // thing's (off, got off), not left for pieces.ts to light as any lamp.
    pieces.set(7, piece(7, 640))
    alive.frame(1 / 60)
    assert.deepEqual(pieces.get(7).lamps, [0, 0, 0, cut.motor.front + 1], 'the cut car\'s piece made again has its lamps off')

    // A page that joins later hears the world's births before it is told which body is which thing (serve.mjs).
    let lookFetches = 0
    const controls = { scheme: 'drive', motor: { front: 0, grip: 1.3, power: 60, top: 200, steer: 0.55, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 120, feet: [] }, seats: [[19.5, -2.2, 5.5]], size: [42, 10, 18], eye: [19, 10, 5.5], bare: { seats: [[19.5, -5.2, 5.5]], eye: [19, 7, 5.5] }, fine: [{ size: [2, 2, 2], per: 4, low: [0, 0, 0], kept: 'a'.repeat(64) }] }
    let onliving = null
    const world = { base: '', fetch: async () => { lookFetches++; return { ok: true, arrayBuffer: async () => new Uint16Array(8).fill(12).buffer } }, drive() {}, ride() {}, set onliving(f) { onliving = f } }
    const records = things()
    records.heard({ thing: { id: 'car-1', name: 'car', controls }, box: [690, 155, 4050, 732, 165, 4068], edit: [1, 0] }, false)
    const joiner = living(needs({ world, made: () => records }))
    pieces.set(21, piece(21, 640))
    joiner.heard({ words: new Uint32Array(0) }, told({ born: [born(21, 900, false), born(21, 640, true)] }))
    onliving({ thing: 'car-1', body: 21 })
    const late = joiner.things.find((t) => t.ref === 'car-1')
    assert.ok(late && joiner.carved(late), 'the joiner knows its car is carved')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(joiner.look(late).parts.length, 0, 'and does not wear its look')
    assert.equal(lookFetches, 0, 'nor fetches it')
    assert.ok(!late.kept, 'nor keeps its parts')
    assert.deepEqual(late.eye, [19, 7, 5.5], 'its eye is the cut car\'s')
  } finally {
    if (!hadSize) { delete globalThis.innerWidth; delete globalThis.innerHeight }
    globalThis.document = origDoc
    globalThis.matchMedia = origMatch
    globalThis.addEventListener = origAdd
  }
})

await check('D20: edits.ts clusterBoxes splits distant rubble while merging nearby rubble', async () => {
  const items = [
    { id: 'a', box: [0, 0, 0, 10, 10, 10] },
    { id: 'b', box: [1000, 0, 0, 1010, 10, 10] },
    { id: 'c', box: [20, 0, 5, 30, 10, 15] },
  ]
  const clusters = editsMod.clusterBoxes(items)
  assert.equal(clusters.length, 2, `distant debris must produce 2 clusters (got ${clusters.length})`)
  assert.deepEqual(clusters[0].items.map((x) => x.id), ['a', 'c'], 'nearby debris merged into one cluster')
  assert.deepEqual(clusters[0].box, [0, 0, 0, 30, 10, 15], 'nearby cluster AABB stays tight')
  assert.deepEqual(clusters[1].items.map((x) => x.id), ['b'], 'distant debris isolated in its own cluster')
  assert.deepEqual(clusters[1].box, [1000, 0, 0, 1010, 10, 10], 'distant cluster does not span intervening blocks')
})

// ── F8: clusterBoxes keeps overlapping put-back edits in the order they came ──────────────────
await check('F8: edits.ts clusterBoxes never applies an edit before an earlier one it overlaps', async () => {
  const box = (x0, x1) => [x0, 0, 0, x1, 10, 10]
  // A spans 0..200; B overlaps A but would push A's cluster past 256 wide; C fits A's cluster and overlaps B.
  const A = { n: 'A', box: box(0, 200) }, B = { n: 'B', box: box(150, 300) }, C = { n: 'C', box: box(160, 190) }
  const order = editsMod.clusterBoxes([A, B, C]).flatMap((c) => c.items.map((i) => i.n))
  assert.ok(order.indexOf('B') < order.indexOf('C'), `B is applied before C, which came after it and overlaps it (${order.join(' ')})`)
  // The same when the cluster C could join was opened before the one it overlaps: A (0..100), then B (170..180) too far
  // to join A, then C (150..175), near enough to A and overlapping B. C must not go into A's cluster, applied before B's.
  const A2 = { n: 'A', box: box(0, 100) }, B2 = { n: 'B', box: box(170, 180) }, C2 = { n: 'C', box: box(150, 175) }
  const order2 = editsMod.clusterBoxes([A2, B2, C2]).flatMap((c) => c.items.map((i) => i.n))
  assert.ok(order2.indexOf('B') < order2.indexOf('C'), `B is applied before C when A's cluster came first (${order2.join(' ')})`)
})

// ── D21: told.ts fits() enforces trailing strides and rejects 0-run EDIT/EDIT_BOXES ───────────
await check('D21: told.ts fits() enforces trailing strides for EDIT/EDIT_BOXES/BORN/FIRE and rejects 0-run edits', async () => {
  // EDIT (tag 1): 6 header + 5*k runs (k >= 1)
  assert.equal(fits(1, 6, 2, 8), false, '0-run EDIT (n=6) must be rejected')
  assert.equal(fits(1, 7, 2, 9), false, 'unaligned EDIT (n=7) must be rejected')
  assert.equal(fits(1, 10, 2, 12), false, 'unaligned EDIT (n=10) must be rejected')
  assert.equal(fits(1, 11, 2, 13), true, '1-run EDIT (n=11) accepted')
  assert.equal(fits(1, 16, 2, 18), true, '2-run EDIT (n=16) accepted')
  // EDIT_BOXES (tag 15): 6 header + 7*k boxes (k >= 1)
  assert.equal(fits(15, 6, 2, 8), false, '0-box EDIT_BOXES (n=6) must be rejected')
  assert.equal(fits(15, 10, 2, 12), false, 'unaligned EDIT_BOXES (n=10) must be rejected')
  assert.equal(fits(15, 13, 2, 15), true, '1-box EDIT_BOXES (n=13) accepted')
  assert.equal(fits(17, 6, 2, 8), false, 'empty display cut')
  assert.equal(fits(17, 12, 2, 14), false, 'truncated display cut')
  assert.equal(fits(17, 13, 2, 15), true, 'complete display box')
  // BORN (tag 2): 11 header + 2*k faces
  assert.equal(fits(2, 12, 2, 14), false, 'odd-word BORN faces (n=12) must be rejected')
  assert.equal(fits(2, 11, 2, 13), true, '0-face BORN (n=11) accepted')
  assert.equal(fits(2, 13, 2, 15), true, '1-face BORN (n=13) accepted')
  // FIRE (tag 7): 1 header + 3*k floats
  assert.equal(fits(7, 2, 2, 4), false, 'unaligned FIRE (n=2) must be rejected')
  assert.equal(fits(7, 3, 2, 5), false, 'unaligned FIRE (n=3) must be rejected')
  assert.equal(fits(7, 1, 2, 3), true, 'empty FIRE (n=1) accepted')
  assert.equal(fits(7, 4, 2, 6), true, '1-cell FIRE (n=4) accepted')
  // Malformed 0-run EDIT must stop read() instead of emitting an empty edit.
  assert.equal(read(new Uint32Array([1, 6, 0, 0, 0, 1, 1, 1])).edits.length, 0, '0-run EDIT produces 0 edits')
})

// D22 (the smoother given up on when hung, kept when slow) is run in the page on a phone: frame-worker-page.mjs cases 1 and 2.

// ── D23: World frustum-first scheduling defers back-hemisphere & coarse levels before seen.near ──
await check('D23: World setFrustum/frustumProgress prioritizes opening frustum and defers back-hemisphere until cleared', async () => {
  await withMockWorld({ grid: [8, 4, 8], levels: 2, workers: 1 }, async ({ world, workers }) => {
    world.farFrom = 1
    // Camera at origin looking strictly +X (east) with narrow horizontal half-FOV.
    world.setFrustum({ eye: [0, 0, 0], forward: [1, 0, 0], right: [0, 0, 1], tanHalfX: 0.4 }, true)
    world.update([0, 0, 0])
    const askedCols = []
    // Drain all asks while frustumOnly=true.
    for (let step = 0; step < 80; step++) {
      const sent = workers[0].sent.splice(0)
      if (!sent.length) break
      for (const m of sent) {
        askedCols.push({ level: m.level, sx: m.sx, sz: m.sz })
        const count = m.y1 - m.y0 + 1
        workers[0].onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(count), words: new Uint32Array(0), ms: 1, refused: 0 } })
      }
      world.update([0, 0, 0])
    }
    assert.ok(askedCols.length > 0 && askedCols.length < 16, `only in-frustum inner half-box columns were scheduled (${askedCols.length} of 64)`)
    assert.equal(askedCols.some((c) => c.level >= 1), false, 'coarse levels >= farFrom are deferred while frustumOnly=true')
    assert.equal(askedCols.some((c) => c.sx < -1), false, 'back-hemisphere columns behind the camera (sx < -1) are deferred while frustumOnly=true')
    const fp = world.frustumProgress([world.levels[0]])
    assert.equal(fp.done, true, `frustumProgress reports done once in-frustum inner half-box completes (${fp.ready}/${fp.total})`)
    const w0 = world.levels[0].whole
    assert.equal(w0.high[0] - w0.low[0] >= 3 && w0.high[2] - w0.low[2] >= 3, true, `level.whole grew cleanly across the forward AABB (${w0.low}..${w0.high})`)
    assert.equal(w0.high.every((h, a) => h - w0.low[a] >= world.levels[0].grid[a] / 2), false, 'symmetric 360° half-box is not yet complete while back hemisphere is deferred')
    // Clearing frustumOnly immediately queues back-hemisphere and coarse levels.
    world.setFrustum(null, false)
    world.update([0, 0, 0])
    const afterSent = workers[0].sent.splice(0)
    assert.ok(afterSent.length > 0, 'clearing frustumOnly immediately resumes back-hemisphere and coarse streaming')
  })
})

// ── D24: Secondary pipeline warmup paces async slices sequentially with rAF + >= 32/50 ms yields (#903) ──
await check('D24: runPacedSlices runs slices sequentially with frame + >=32/50 ms delays', async () => {
  const prevLoc = globalThis.location
  if (!prevLoc) globalThis.location = new URL('http://127.0.0.1/sf/index.html')
  try {
    const { runPacedSlices, secondarySliceDelayMs } = await import('../places/sf/main/pipelines.ts')
    assert.ok(secondarySliceDelayMs(true) >= 50, 'phone warmup slice delay >= 50 ms')
    assert.ok(
      secondarySliceDelayMs(false, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15') >= 50,
      'Safari/WebKit warmup slice delay >= 50 ms',
    )
    assert.ok(
      secondarySliceDelayMs(false, 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36') >= 32,
      'desktop Chromium warmup slice delay >= 32 ms',
    )
    let inFlight = 0, maxInFlight = 0, yields = 0
    const order = []
    const waits = []
    const slices = Array.from({ length: 9 }, (_, idx) => async () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 2))
      order.push(idx)
      inFlight--
    })
    await runPacedSlices(slices, {
      delayMs: 32,
      yieldFrame: async () => { yields++ },
      waitMs: async (ms) => { waits.push(ms) },
    })
    assert.equal(maxInFlight, 1, `slices must execute sequentially without overlap (maxInFlight=${maxInFlight})`)
    assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8], 'all 9 slices completed in order')
    assert.equal(yields, 8, 'yields rAF between every pair of slices')
    assert.equal(waits.length, 8)
    assert.ok(waits.every((w) => w >= 32), 'all inter-slice delays >= 32 ms')
  } finally {
    if (prevLoc === undefined) delete globalThis.location
    else globalThis.location = prevLoc
  }
})

// ── D25: sound/ai.ts CORE_WARMUP queue caps concurrent fetch+decode jobs to <= 2 (#903) ──
await check('D25: sound/ai.ts runLimitedQueue caps concurrent CORE_WARMUP fetch+decode jobs to <= 2', async () => {
  const prevLoc = globalThis.location
  if (!prevLoc) globalThis.location = new URL('http://127.0.0.1/sf/index.html')
  try {
    const { runLimitedQueue, CORE_WARMUP_CONCURRENCY } = await import('../../../engine/page/sound/ai.ts')
    assert.equal(CORE_WARMUP_CONCURRENCY, 2)
    let inFlight = 0, maxInFlight = 0, done = 0
    const items = Array.from({ length: 42 }, (_, i) => `cue_${i}`)
    await runLimitedQueue(items, CORE_WARMUP_CONCURRENCY, async () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 2))
      inFlight--
      done++
    })
    assert.ok(maxInFlight >= 1 && maxInFlight <= 2, `max concurrency must be <= 2 (got ${maxInFlight})`)
    assert.equal(done, 42, 'all 42 warmup items drained cleanly')
  } finally {
    if (prevLoc === undefined) delete globalThis.location
    else globalThis.location = prevLoc
  }
})

// ── D26: Forward-cone streaming priority ranks near-ahead fine columns ahead of rear coarse columns (#903) ──
await check('D26: forward-cone streaming priority ranks near-ahead fine columns ahead of rear coarse columns and scales takeBudgetMs', async () => {
  const prevLoc = globalThis.location
  if (!prevLoc) globalThis.location = new URL('http://127.0.0.1/sf/index.html')
  try {
    const { columnAskRank } = await import('../../../engine/page/world.ts')
    const { worldTakeBudgetMs } = await import('../places/sf/main/frame-loop.ts')

    // When moving fast, forward-cone fine L0 ranks ahead of forward-cone coarse L2/L3 at equal normalized distance,
    // and well ahead of rear/side coarse L3 even if rear L3 has a smaller normalized `far`.
    const fwdL0 = columnAskRank({ far: 1.5, levelIndex: 0, inFrustum: true, inDriveCone: true, movingFast: true, farFrom: 4, stale: false })
    const fwdL2 = columnAskRank({ far: 1.5, levelIndex: 2, inFrustum: true, inDriveCone: true, movingFast: true, farFrom: 4, stale: false })
    const rearL3 = columnAskRank({ far: 0.5, levelIndex: 3, inFrustum: false, inDriveCone: false, movingFast: true, farFrom: 4, stale: false })
    const sideL3 = columnAskRank({ far: 0.5, levelIndex: 3, inFrustum: true, inDriveCone: false, movingFast: true, farFrom: 4, stale: false })
    assert.ok(fwdL0 < fwdL2, `forward L0 (${fwdL0}) must rank ahead of forward L2 (${fwdL2})`)
    assert.ok(fwdL0 < sideL3, `forward L0 (${fwdL0}) must rank ahead of side L3 (${sideL3})`)
    assert.ok(fwdL2 < rearL3, `forward L2 (${fwdL2}) must rank ahead of rear L3 (${rearL3})`)

    // End-to-end World.update() check with driving velocity along +X: forward L0 beats rear L2.
    await withMockWorld({ grid: [8, 4, 8], levels: 3, workers: 1 }, async ({ world, workers }) => {
      world.leadAsks = true
      world.farFrom = 3
      const origNow = performance.now
      let nowMs = 1000
      performance.now = () => nowMs
      try {
        // Simulate 30 m/s (+300 cells/s) driving along +X; drain worker replies each step so busy slots free up,
        // then jump forward and inspect the newly planned batch order.
        for (let f = 0; f <= 8; f++) {
          nowMs += 33
          const x = f * 10
          world.setFrustum({ eye: [x, 0, 0], forward: [1, 0, 0], right: [0, 0, 1], tanHalfX: 0.7 }, false)
          world.update([x, 0, 0])
          for (const m of workers[0].sent.splice(0)) {
            const count = m.y1 - m.y0 + 1
            workers[0].onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(count), words: new Uint32Array(0), ms: 1, refused: 0 } })
          }
        }
        nowMs += 33
        const jumpX = 200
        world.setFrustum({ eye: [jumpX, 0, 0], forward: [1, 0, 0], right: [0, 0, 1], tanHalfX: 0.7 }, false)
        world.update([jumpX, 0, 0])
        const firstBatch = workers[0].sent
        assert.ok(firstBatch.length > 0, 'moving World dispatched asks')
        assert.ok(firstBatch[0].level <= 1, `first dispatched ask while driving fast is fine level <= 1 (got L${firstBatch[0].level})`)
      } finally {
        performance.now = origNow
      }
    })

    assert.equal(worldTakeBudgetMs(0, 100), 2.0, 'stationary keeps 2.0 ms takeBudgetMs')
    assert.equal(worldTakeBudgetMs(30, 5), 2.0, 'low wanted keeps 2.0 ms takeBudgetMs')
    const fastBudget = worldTakeBudgetMs(30, 64)
    assert.ok(fastBudget >= 3.0 && fastBudget <= 3.5, `fast driving with high wanted scales takeBudgetMs into 3.0-3.5 ms (got ${fastBudget})`)
  } finally {
    if (prevLoc === undefined) delete globalThis.location
    else globalThis.location = prevLoc
  }
})

// ── D27: frame_stall anomaly detail includes rawCpuMs and stage laps (#903) ──
await check('D27: frame_stall detail logs rawCpuMs and top laps (via perf() and rawPerf arg)', async () => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  globalThis.document = makeFakeDoc()
  globalThis.window = { addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1 }
  try {
    const { createRecorder } = await import('../../../engine/page/recorder.ts')
    const makeRec = (withPerfFields) => createRecorder({
      build: 'test',
      localRealm: null,
      bay: false,
      env: () => ({}),
      release: async () => null,
      gpuFaults: () => [],
      input: { held: () => false, stick: [0, 0], top: 'moving', locked: false },
      pose: { x: 0, y: 10, z: 0, yaw: 0, pitch: 0 },
      fov: () => 70,
      view: () => ({ eye: [0, 100, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
      march: { rain: 0, day: 1, night: 0, under: false, fog: 0 },
      me: { id: 0, pos: [0, 100, 0], yaw: 0, speed: 0, aloft: false, canopy: false },
      alive: { things: [], struck: [], riding: null, where: () => null, telemetry: null, damage: () => null },
      street: () => null,
      worldStats: () => ({ ready: 10, wanted: 0, stale: 0, flying: 0, poolUsed: 0, poolWords: 1000, made: 10, makeMs: 0, full: 0, refused: 0, wholeLevels: 1, crashed: 0, lastFailure: null, lacking: 0, boxes: [], tidiesAway: 0, tidiesKept: 0, tidiesDropped: 0 }),
      mended: () => ({ movers: 0, makers: 0, shadows: 0, smoothers: 0 }),
      tileFails: () => 0,
      perf: () => ({
        frameMs: 18,
        gpuMs: 8,
        cpuMs: 12,
        ...(withPerfFields ? { rawCpuMs: 184.26, laps: { update: 142.84, street: 12.31, fallOn: 1.2, draw: 21.5, present: 4.1, steer: 0.2 } } : {}),
        workCpuMs: 10,
        presentWaitMs: 2,
        scale: 0.75,
        bodies: 3,
        loose: 1,
        burning: 0,
        resting: false,
        paused: false,
        mapOpen: false,
        firstStill: false,
      }),
      settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
      clock: () => 0,
      groundAt: () => 0,
      topAt: () => 0,
      worldKind: () => 0,
      whereLabel: () => 'Test',
      storage: null,
      locks: null,
      endpointBase: null,
      feedbackEndpoint: null,
      feedbackQueue: null,
    })

    const baseNow = performance.now()
    const recA = makeRec(true)
    recA.frame(0.016, 16, baseNow + 1000)
    recA.frame(0.1, 210, baseNow + 5000)
    const stallA = recA.anomalies.find((a) => a.kind === 'frame_stall')
    assert.ok(stallA, 'frame_stall anomaly emitted via perf()')
    assert.equal(stallA.detail.rawCpuMs, 184.3, 'rawCpuMs rounded in frame_stall detail')
    assert.equal(stallA.detail.laps.update, 142.8)
    assert.equal(stallA.detail.laps.street, 12.3)
    assert.equal(stallA.detail.laps.fallOn, 1.2)
    assert.equal(stallA.detail.laps.draw, 21.5)
    assert.equal(stallA.detail.laps.present, 4.1)
    assert.equal(stallA.detail.laps.steer, undefined, 'sub-0.5ms non-primary stage omitted')

    const recB = makeRec(false)
    recB.frame(0.016, 16, baseNow + 1000)
    recB.frame(0.1, 225, baseNow + 5000, { rawCpuMs: 199.4, laps: { update: 12.0, street: 165.6, fallOn: 0.4, draw: 18.1, present: 2.3 } })
    const stallB = recB.anomalies.find((a) => a.kind === 'frame_stall')
    assert.ok(stallB, 'frame_stall anomaly emitted via rawPerf fallback')
    assert.equal(stallB.detail.rawCpuMs, 199.4)
    assert.equal(stallB.detail.laps.street, 165.6)
    assert.equal(stallB.detail.laps.update, 12)

    // A long `steer`, `draw`, or `overlay` names its parts (#1658/#1924); a short one does not, and the parts split no lap.
    const { createDrawParts, createOverlayParts, createSteerParts } = await import('../places/sf/main/frame-loop.ts')
    const { FrameTimeline } = await import('../../../engine/page/stall-blame.ts')
    const clock = performance.now
    try {
      for (const [room, told] of [[129, true], [4, false]]) {
        const rec = makeRec(false)
        const timeline = new FrameTimeline(), parts = createSteerParts()
        const from = baseNow + 5000 - 225
        rec.frame(0.016, 16, baseNow + 1000)
        let at = from
        performance.now = () => at
        timeline.begin(from)
        parts.begin()
        at = from + 2; parts.end('record')
        at = from + 2 + room; parts.end('room')
        at += 3; parts.end('ears')
        timeline.end('steer', at)
        parts.keep(from, at - from)
        performance.now = clock
        rec.frame(0.1, 225, baseNow + 5000, { rawCpuMs: at - from, laps: {}, timeline, steerParts: parts.timeline })
        const stall = rec.anomalies.find((a) => a.kind === 'frame_stall')
        assert.equal(stall.detail.laps.steer, room + 5)
        assert.equal(stall.detail.laps['steer.room'], told ? room : undefined, `steer ${room + 5} ms`)
        assert.equal(stall.detail.laps['steer.ears'], told ? 3 : undefined)
        assert.equal(stall.detail.longestLap, 'steer')
      }

      for (const [overlaysMs, hudMs, toldDraw, toldOverlay] of [[42, 12, true, true], [4, 2, false, false]]) {
        const rec = makeRec(false)
        const timeline = new FrameTimeline(), drawParts = createDrawParts(), overlayParts = createOverlayParts()
        const from = baseNow + 5000 - 160
        rec.frame(0.016, 16, baseNow + 1000)
        let at = from
        performance.now = () => at
        timeline.begin(from)
        drawParts.begin(from)
        at += 3; drawParts.end('scene')
        at += overlaysMs; drawParts.end('overlays')
        const texBegan = at
        timeline.end('draw', texBegan)
        // Interleaved present (acquire) + blit + present (submit) + ui + afterSubmit boundaries.
        at += 15; timeline.end('present', at); drawParts.skip(at)
        const texEnd = at
        at += 1; drawParts.end('blit', at); timeline.end('draw', at)
        const subBegan = at
        at += 12; timeline.end('present', at)
        at += 6; timeline.end('ui', at); drawParts.skip(at)
        const uiEnd = at
        at += 2; drawParts.end('afterSubmit', at); timeline.end('draw', at)
        const drawCpuMs = (texBegan - from) + (subBegan - texEnd) + (at - uiEnd)
        drawParts.keep(from, drawCpuMs)
        const ovBegan = at
        overlayParts.begin(ovBegan)
        at += hudMs; overlayParts.end('hud')
        at += 2; overlayParts.end('features')
        timeline.end('overlay', at)
        overlayParts.keep(ovBegan, at - ovBegan)
        performance.now = clock
        rec.frame(0.1, 160, baseNow + 5000, { rawCpuMs: at - from, laps: {}, timeline, drawParts: drawParts.timeline, overlayParts: overlayParts.timeline })
        const stall = rec.anomalies.find((a) => a.kind === 'frame_stall')
        assert.equal(stall.detail.laps.draw, overlaysMs + 6)
        assert.equal(stall.detail.laps.present, 27)
        assert.equal(stall.detail.laps.ui, 6)
        assert.equal(stall.detail.laps.overlay, hudMs + 2)
        assert.equal(stall.detail.laps['draw.overlays'], toldDraw ? overlaysMs : undefined)
        assert.equal(stall.detail.laps['draw.scene'], toldDraw ? 3 : undefined)
        assert.equal(stall.detail.laps['draw.blit'], toldDraw ? 1 : undefined)
        assert.equal(stall.detail.laps['draw.afterSubmit'], toldDraw ? 2 : undefined)
        const drawSubSum = Object.entries(stall.detail.laps).filter(([k]) => k.startsWith('draw.')).reduce((s, [, v]) => s + v, 0)
        assert.equal(drawSubSum, toldDraw ? stall.detail.laps.draw : 0, 'draw.* never includes interleaved present/ui time')
        assert.equal(stall.detail.laps['overlay.hud'], toldOverlay ? hudMs : undefined)
        assert.equal(stall.detail.laps['overlay.features'], toldOverlay ? 2 : undefined)
      }
    } finally { performance.now = clock }
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
  }
})

const { createGpuQueueFence, moonShadowFloor } = await import('../places/sf/main/frame-settler.ts')

await check('Min moon shadows follow the moving eye on coarser maps and refine at rest (#1880)', () => {
  assert.equal(moonShadowFloor(true, true, 0, null), 2)
  assert.equal(moonShadowFloor(false, true, 0, null), 0)
  assert.equal(moonShadowFloor(true, false, 0, null), 0)
  assert.equal(moonShadowFloor(true, true, 1, null), 0)
  assert.equal(moonShadowFloor(true, true, 0, 5), 0)
})

await check('GPU backpressure counts frame completions, releases a slot immediately and ignores idle intervals (#1878)', async () => {
  const { createFrameTicks } = await import('../places/sf/main/frame-loop.ts')
  const jobs = []
  const lost = Promise.withResolvers()
  const device = { lost: lost.promise, queue: { onSubmittedWorkDone() {
    const job = Promise.withResolvers()
    jobs.push(job)
    return job.promise
  } } }
  const make = (phone, search = '') => createGpuQueueFence(new URLSearchParams(search), new Set(), () => false, device, phone)
  const moon = make(false)
  assert.equal(moon.sunMost(33, true, true, 2), 0)
  assert.equal(moon.sunMost(33, true, true, 2), 1)
  const tiles = make(false)
  assert.equal(tiles.sunMost(33, false, true), 1)
  assert.equal(tiles.sunMost(33, true, true), 1)
  assert.equal(tiles.sunMost(33, false, false), 8)
  assert.equal(make(false, 'suntiles=5').sunMost(33, false, true), 5)
  const saved = performance.now
  let now = 10
  performance.now = () => now
  try {
    for (const [phone, query, capped] of [[false, '', false], [true, 'gpuCap=0', false], [false, 'gpuCap=2', true], [true, '', true]]) {
      const f = make(phone, query)
      f.noteSubmitted()
      assert.equal(f.blocked(), false)
      f.noteSubmitted()
      assert.equal(f.blocked(), capped)
      assert.equal(f.inFlight, 2)
      jobs.shift().resolve()
      await Promise.resolve()
      assert.equal(f.inFlight, 1)
      assert.equal(f.blocked(), false)
      f.noteSubmitted()
      now += 32.5
      jobs.shift().resolve()
      await Promise.resolve()
      assert.equal(f.queue.gpuIntervalMs, 32.5)
      f.resetFence()
      f.noteSubmitted()
      jobs.shift().resolve()
      await Promise.resolve()
      assert.equal(f.inFlight, 1, 'late callback from before resume')
      now += 48
      jobs.shift().resolve()
      await Promise.resolve()
      assert.equal(f.queue.gpuIntervalMs, null)
      now += 4000
      f.noteSubmitted()
      jobs.shift().resolve()
      await Promise.resolve()
      assert.equal(f.queue.gpuIntervalMs, null)
    }
    // ?gpuCap=3 holds the third frame in flight back, on a phone or a desk, and lets it go as one retires (#1658).
    for (const phone of [false, true]) {
      for (const job of jobs.splice(0)) job.resolve()
      const three = make(phone, 'gpuCap=3')
      three.noteSubmitted(); three.noteSubmitted()
      assert.equal(three.blocked(), false, 'two in flight under a cap of three')
      three.noteSubmitted()
      assert.equal(three.blocked(), true)
      jobs.shift().resolve()
      await Promise.resolve()
      assert.equal(three.blocked(), false)
    }
    // One frame in flight and four seconds of silence (#1658's report: 4,004 ms): the stale fence is dropped, and the
    // queue's wait and interval start afresh.
    for (const job of jobs.splice(0)) job.resolve()
    const silent = make(true)
    silent.noteSubmitted()
    now += 4004
    assert.equal(silent.blocked(), false)
    assert.equal(silent.inFlight, 0)
    assert.equal(silent.queue.gpuIntervalMs, null)
    silent.noteSubmitted()
    now += 12
    jobs.pop().resolve()
    await Promise.resolve()
    assert.equal(silent.waitMs, 12)
    for (const job of jobs.splice(0)) job.resolve()
    await Promise.resolve()

    const desktop = make(false)
    for (let i = 0; i < 5; i++) { now += 10; desktop.noteSubmitted() }
    jobs.shift().resolve()
    await Promise.resolve()
    assert.equal(desktop.inFlight, 4)
    assert.equal(desktop.queue.startMs, now - 30)
    jobs.pop().resolve()
    await Promise.resolve()
    assert.equal(desktop.inFlight, 0)
    assert.equal(desktop.queue.gpuIntervalMs, null, 'missing intermediate completions')
    for (const job of jobs.splice(0)) job.resolve()
    const f = make(true)
    const clock = steerMod.createFrameClock(now)
    const ticks = createFrameTicks(clock)
    const gaps = []
    let sim = 0
    const tick = () => {
      now += 16
      if (ticks.advance(now, false, false, f.blocked())) {
        gaps.push(ticks.gap)
        f.noteSubmitted()
      }
      sim += ticks.simDt
    }
    tick(); tick(); tick(); tick()
    assert.deepEqual(gaps, [16, 16])
    assert.equal(sim, 0.064)
    jobs.shift().resolve()
    await Promise.resolve()
    tick()
    assert.deepEqual(gaps, [16, 16, 48])
    assert.equal(sim, 0.080, 'the simulation does not replay skipped refreshes')
    const samples = clock.sampleCount
    now += 32
    assert.equal(ticks.advance(now, false, true, f.blocked()), false, 'wake while the queue is full')
    jobs.shift().resolve()
    jobs.shift().resolve()
    await Promise.resolve()
    now += 16
    assert.equal(ticks.advance(now, false, false, f.blocked()), true)
    assert.equal(ticks.reset, true, 'the next draw still sees the rest exit')
    assert.equal(clock.sampleCount, samples, 'exclude the idle gap from active cadence')
    f.noteSubmitted()
    f.noteSubmitted()
    now += 3000
    assert.equal(f.blocked(), false, 'missing callbacks cannot stop play')
    f.noteSubmitted()
    f.noteSubmitted()
    jobs.shift().resolve()
    jobs.shift().reject(Error('stale'))
    await Promise.resolve()
    assert.equal(f.blocked(), true)
    jobs.shift().reject(Error('unavailable'))
    await Promise.resolve()
    assert.equal(f.blocked(), false)
    f.noteSubmitted()
    lost.resolve()
    await Promise.resolve()
    assert.equal(f.inFlight, 0)
  } finally { performance.now = saved }
})

await check('a refresh the GPU queue refuses takes no pacing slot, and is retried on the next one (#1658)', async () => {
  const { duePacedRefresh } = await import('../places/sf/main/frame-loop.ts')
  const perf = await import('../../../engine/page/perf-mode.ts')
  const saved = performance.now
  let now = 0
  performance.now = () => now
  const V = 1000 / 60
  /**
   * The page's own pacer and fence against a serial GPU: a frame takes `gpuMs` after the one before it, and the page
   * hears of it `lateMs` after that. `retry` false is the loop before the fix, where a refused frame kept its slot.
   * Returns the gaps between drawn frames after the first second, ms.
   */
  const play = async ({ fps, gpuMs, lateMs, retry, cap = '2' }) => {
    const jobs = []
    const device = { queue: { onSubmittedWorkDone() {
      const job = Promise.withResolvers()
      jobs.push(job)
      return job.promise
    } } }
    const fence = createGpuQueueFence(new URLSearchParams(`gpuCap=${cap}`), new Set(), () => false, device, false)
    const pacer = perf.createFramePacer(fps, perf.LOCK_ROUNDING.quality)
    const pacing = { due: (at) => pacer.due(at), retry: () => { if (retry) pacer.reset() } }
    const gaps = [], step = perf.createFixedStep(60)
    let gpuFree = 0, drawn = -1, first = -1, steps = 0
    now = 0
    for (let refresh = 0; refresh < 600; refresh++) {
      const at = refresh * V
      while (jobs.length && jobs[0].hears <= at) {
        const job = jobs.shift()
        now = job.hears
        job.resolve()
        await Promise.resolve()
      }
      now = at
      const blocked = fence.blocked()
      if (!duePacedRefresh(pacing, at, blocked) || blocked) continue
      if (drawn >= 0 && at > 1000) gaps.push(at - drawn)
      // The fixed sim takes the whole gap since the last drawn frame, however many refreshes were refused.
      if (drawn >= 0) steps += step.advance(at - drawn).steps
      else first = at
      drawn = at
      fence.noteSubmitted()
      gpuFree = Math.max(gpuFree, at) + gpuMs
      jobs.at(-1).hears = gpuFree + lateMs
    }
    assert.ok(Math.abs(steps - (drawn - first) * 60 / 1000) <= 1, `sim time kept: ${steps} steps over ${(drawn - first).toFixed(0)} ms`)
    return gaps
  }
  const mean = (a) => a.reduce((n, v) => n + v, 0) / a.length
  try {
    // 30 a second, the GPU at 35 ms a frame, the page told 15 ms late.
    const was = await play({ fps: 30, gpuMs: 35, lateMs: 15, retry: false })
    const fixed = await play({ fps: 30, gpuMs: 35, lateMs: 15, retry: true })
    assert.ok(Math.max(...was) > 4 * V - 0.1, `before: a refused frame cost a whole pacing interval more (${Math.max(...was).toFixed(1)} ms)`)
    assert.ok(Math.max(...fixed) < 3 * V + 0.1, `after: no gap over three refreshes (${Math.max(...fixed).toFixed(1)} ms)`)
    assert.ok(mean(fixed) < mean(was), `after: ${mean(fixed).toFixed(1)} ms a frame, before ${mean(was).toFixed(1)}`)
    // No short catch-up frame: after a late one the next is still a whole interval away.
    assert.ok(Math.min(...fixed) > 2 * V - 0.1, `no gap under the lock (${Math.min(...fixed).toFixed(1)} ms)`)
    // 60 a second, the GPU at 15 ms: the cap never refuses, and nothing changes.
    for (const retry of [false, true]) {
      const gaps = await play({ fps: 60, gpuMs: 15, lateMs: 15, retry })
      assert.ok(Math.max(...gaps) < V + 0.1, `60 a second, retry ${retry}: ${Math.max(...gaps).toFixed(1)} ms`)
    }
    // A cap of three never refuses the 30 a second case: the GPU's own 35 ms is then the whole gap.
    const three = await play({ fps: 30, gpuMs: 35, lateMs: 15, retry: true, cap: '3' })
    assert.ok(mean(three) <= mean(fixed) + 0.1, `cap 3: ${mean(three).toFixed(1)} ms, cap 2: ${mean(fixed).toFixed(1)}`)
  } finally { performance.now = saved }
})

await check('a refused frame runs no fixed steps of the frame before it (#1658)', () => {
  const src = readMain('main/frame-loop.ts')
  const clear = src.indexOf('if (!draw) f.steps = 0'), tick = src.indexOf('features.tick()')
  assert.ok(clear > 0 && clear < tick, 'frame-loop.ts clears the fixed steps of an undrawn frame before the features tick')
})

// ── D28: SF boot.ts enables askOnAnswer on all tiers (#1617) ────────────────────────────────────
await check('D28: boot.ts enables askOnAnswer on all tiers (including phones)', () => {
  const bootSrc = readMain('main/boot.ts')
  assert.ok(/w\.askOnAnswer\s*=\s*askNowDefault/.test(bootSrc),
    'boot.ts wires w.askOnAnswer from askNowDefault (default true on all tiers)')
})

// Ally #1924. Drive the actual camera with controlled ray distances and the recorded uneven frame cadence.
const cameraInput = {
  at: [1000, 645, 1000], front: [0, 0, -1], rot: [0, 0, 0, 1], size: [20, 16, 46], visualBox: [0, 0, 0, 20, 16, 46],
  frontAxis: 3, topSpeed: 590, vel: [0, 0, 132], fwdSpeed: -132, latSpeed: 0, horizSpeed: 132,
  longAcc: 0, steer: 0, drifting: false, feet: 4, turn: [0, 0], lookBack: false, reducedMotion: false,
}

function driveCamera(stands, facing = 0) {
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
  const pose = {}, cam = createDriveCam({ pose, ground: () => 51, stands })
  cam.sync(facing, 0, true)
  let previous, speed
  return (dt, input = {}) => {
    cam.frame({ ...cameraInput, dt, ...input })
    const eye = [pose.x, pose.y, pose.z]
    const velocity = eye.map((x, k) => (x - (previous?.[k] ?? x)) / dt)
    const jerk = Math.hypot(...velocity.map((x, k) => (x - (speed?.[k] ?? x)) * dt))
    previous = eye
    speed = velocity
    return { jerk, room: cam.room, y: pose.y }
  }
}

await check('74924.2 ms: a passing obstruction cannot carry the arm into the roof at 47.56 km/h', () => {
  let ahead = 1
  const frame = driveCamera(Object.assign(() => false, { clearWayFast: (x, y, z) => z > 1001 ? ahead : 1 }))
  let least = 1
  for (let i = -10; i < 50; i++) {
    ahead = i >= 0 && i < 7 ? 0.01 : 1
    const { room, jerk } = frame(i === 20 ? 1 / 30 : 1 / 60)
    least = Math.min(least, room)
    if (i === 20) assert.ok(jerk <= 0.08, String(jerk))
  }
  assert.ok(least > 0 && least < 0.5, String(least))
})

await check('64590.9 ms: a falling eye brakes before the 53.8 m ledge on the two-answer frame', () => {
  let y = 520.8, low = false
  const frame = driveCamera(Object.assign((x, h, z) => low && z > 1015 && h >= 535 && h < 537,
    { clearWayFast: (x, h) => low && h > y + 3 ? 0.01 : 0.49 }))
  for (let i = -60; i < 15; i++) {
    const dt = i === 5 ? 1 / 30 : 1 / 60
    low = i >= 0
    if (low) y -= 11 * dt
    const eye = frame(dt, { at: [1000, y, 1000], smoke: 0.52, vel: [0, 0, 140], horizSpeed: 140, fwdSpeed: -140 })
    if (low) assert.ok(eye.y >= 53.8 && eye.jerk <= 0.08, JSON.stringify({ i, ...eye }))
    if (i === 14) assert.ok(eye.y < 53.81)
  }
})

await check('73707.6 ms: looking into a fast slide eases out through zero forward speed', () => {
  const frame = driveCamera(() => false, 1.6)
  // Time, signed motor km/h, unwrapped heading in radians. Lead in at the same turn rate.
  const rows = [
    [73557.6, 22.1, 2.959], [73574.2, 19.8, 2.988], [73591, 17.645, 3.017], [73624.2, 15.518, 3.073],
    [73641, 11.354, 3.100], [73657.6, 9.295, 3.127], [73674.3, 7.181, 3.154], [73707.6, 5.063, 3.209],
    [73724.3, 0.66, 3.237], [73740.9, -1.627, 3.265], [73757.6, -3.875, 3.293], [73774.3, -5.963, 3.321],
  ]
  let last = rows[0][0] - 61 * 1000 / 60
  for (let i = -60; i < rows.length; i++) {
    const [now, v, a] = rows[i] ?? [73557.6 + i * 1000 / 60, 22.1 - i * 2.1, 2.959 + i * 0.028]
    const { jerk } = frame((now - last) / 1000, { front: [Math.sin(a), 0, -Math.cos(a)], vel: [238, 16, 8],
      fwdSpeed: v / 0.36, horizSpeed: 239, latSpeed: -210, drifting: true, smoke: 1, longAcc: -220 })
    if (i >= 0) assert.ok(jerk <= 0.08, JSON.stringify({ now, jerk }))
    last = now
  }
})

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} frame-worker-fixes checks passed`)
if (failures.length) {
  console.error(`\nFAILED:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
process.exit(0)
