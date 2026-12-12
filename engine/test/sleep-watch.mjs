// Bodies asleep with nothing under them (#370), outside the core: when the mover asks after them and what a soak
// makes of the answer. No browser.
//
//   - sleep-watch.ts: the mover asks all of it once as a scene comes to rest, and otherwise a bounded look at most
//     twice a second, on every path. (At 18880400 it asked the whole on every step while nothing moved: with the
//     world alight or water running that is every frame, 600 whole looks in the ten seconds below.) The watch alone,
//     and the real mover.ts booted on a fake core that counts what it is asked.
//   - soak-faults.mjs: one `asleep_unsupported` anomaly fails a soak, and drive-soak.mjs and chaos-soak.mjs both put
//     it to their verdict. (At 18880400 both passed `checkAnomalies: false` and nothing read the kind.)
//
//   node test/sleep-watch.mjs
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { LOOK_EVERY_MS, SLEEPERS_A_LOOK, sleepWatch } from '../page/sleep-watch.ts'
import { SOAK_FAULTS, soakFaults, windowedStallCheck } from './soak-faults.mjs'

const check = (what, run) => { run(); console.log(`ok   ${what}`) }
const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8')

/** What a watch says over so many seconds of frames at 60 a second, `busy` told for each. */
const looks = (seconds, busy) => {
  const look = sleepWatch(), said = []
  for (let frame = 0; frame < seconds * 60; frame++) { const what = look(busy(frame / 60), frame * 1000 / 60); if (what) said.push(what) }
  return said
}

check('nothing moving but the world alight: a bounded look at most twice a second, never the whole', () => {
  const said = looks(10, () => false)
  assert.ok(said.length <= 10 * 1000 / LOOK_EVERY_MS + 1, `${said.length} looks in ten seconds`)
  assert.ok(said.length >= 10 * 1000 / LOOK_EVERY_MS - 1, `it still looks (${said.length} in ten seconds)`)
  assert.ok(said.every((what) => what === 'some'), `only bounded looks: ${[...new Set(said)]}`)
})

check('while things move: a bounded look at most twice a second', () => {
  const said = looks(10, () => true)
  assert.ok(said.length <= 10 * 1000 / LOOK_EVERY_MS + 1 && said.every((what) => what === 'some'), `${said.length} looks`)
})

check('as a scene comes to rest: the whole of it, once, whenever it was last asked', () => {
  const said = looks(10, (t) => t < 2.01 || (t >= 6 && t < 6.5))
  assert.equal(said.filter((what) => what === 'all').length, 2, `the whole at each coming to rest: ${said}`)
  const look = sleepWatch()
  assert.equal(look(true, 0), 'some')
  assert.equal(look(true, 10), null)
  assert.equal(look(false, 20), 'all', 'asked a moment before, and all the same')
  assert.equal(look(false, 30), null)
})

check('a look is of a bounded number of sleepers', () => assert.ok(SLEEPERS_A_LOOK > 0 && SLEEPERS_A_LOOK <= 64))

check('hard soak faults fail a soak while soft pile-up counts pass', () => {
  const quiet = () => {}
  const expectedKinds = ['asleep_unsupported', 'nan_state', 'worker_lost', 'gpu_fault', 'tile_load_failure', 'physics_explosion']
  assert.deepEqual(SOAK_FAULTS.map((f) => f.kind), expectedKinds)
  for (const none of [undefined, null, {}, { asleep_unsupported: 0 }, { frame_stall: 89, vehicle_overlap: 13 }]) {
    const judged = soakFaults(none, quiet)
    assert.ok(judged.ok && judged.failures.length === 0 && judged.checks.length === expectedKinds.length, JSON.stringify(none))
  }
  for (const kind of expectedKinds) {
    for (const n of [1, 163]) {
      const judged = soakFaults({ frame_stall: 3, [kind]: n }, quiet)
      assert.equal(judged.ok, false)
      assert.equal(judged.failures.length, 1)
      assert.match(judged.failures[0], new RegExp(`${kind} ${n}\\b`))
    }
  }
  const said = []
  soakFaults({ asleep_unsupported: 2 }, (line) => said.push(line))
  assert.match(said[0], /^\s+FAIL nothing sleeps with nothing under it/)

  const passWindow = windowedStallCheck({ stalls: 0, worstGapMs: 85 }, { maxStalls: 0, maxWorstGapMs: 250 }, quiet)
  assert.equal(passWindow.ok, true)
  assert.equal(passWindow.failures.length, 0)
  const failWindow = windowedStallCheck({ stalls: 2, worstGapMs: 412 }, { maxStalls: 0, maxWorstGapMs: 250 }, quiet)
  assert.equal(failWindow.ok, false)
  assert.equal(failWindow.failures.length, 2)
})

check('drive-soak and chaos-soak both put it to their verdict', () => {
  for (const file of ['drive-soak.mjs', 'chaos-soak.mjs']) {
    const source = read(file)
    assert.match(source, /import \{ soakFaults \} from '\.\/soak-faults\.mjs'/, `${file} reads soak-faults.mjs`)
    const judged = source.match(/const faults = soakFaults\((recorded\.anomaliesByKind|byKind)\)/)
    assert.ok(judged, `${file} judges what the recorder filed by kind`)
    const after = source.slice(judged.index)
    assert.match(after, /faults\.failures/, `${file} adds its failures to the run's`)
    assert.match(after, /verdict\.ok = false|&& faults\.ok/, `${file} fails the run on them`)
    assert.match(after.slice(0, after.indexOf('finally')), /return \{[^}]*\bok\b/, `${file} returns that verdict`)
  }
})

// The real mover.ts, booted as its worker is under a fake `self` and a fake core that counts what it is asked
// (as test/worker-recovery.mjs does), stepped at 60 frames a second of a clock this check holds.
const asked = new Map()
let awake = 0, leaves = 0, now = 10_000
const memory = new WebAssembly.Memory({ initial: 2 })
const fakeCore = new Proxy({}, {
  get(_, name) {
    if (name === 'memory') return memory
    if (typeof name !== 'string' || name === 'then') return undefined
    return () => { asked.set(name, (asked.get(name) ?? 0) + 1); if (name.startsWith('world_edit')) awake = leaves; return name === 'bodies_count' ? awake : name === 'edits_room' || name === 'bodies_words' ? 64 : 0 }
  },
  has: () => true,
})
const realNow = performance.now, realFetch = globalThis.fetch, realInstantiate = WebAssembly.instantiateStreaming
performance.now = () => now
globalThis.fetch = () => Promise.resolve(new Response(new Uint8Array(0)))
WebAssembly.instantiateStreaming = async () => ({ instance: { exports: fakeCore } })
const posted = []
globalThis.self = { onmessage: null, addEventListener() {}, postMessage(msg) { posted.push(msg) }, close() {} }
await import('../page/mover.ts')
const step = globalThis.self.onmessage
/** So many seconds of steps, `bodies` awake through each; what the core was asked, whole and bounded, meanwhile. */
const moverLooks = async (seconds, bodies) => {
  const whole = asked.get('bodies_asleep_unsupported') ?? 0, some = asked.get('bodies_asleep_unsupported_some') ?? 0
  awake = bodies
  for (let frame = 0; frame < seconds * 60; frame++) {
    now += 1000 / 60
    const n = posted.length
    step({ data: { tick: 1 / 60, age: 1 } })
    while (posted.length === n) await new Promise((r) => setTimeout(r, 0))
  }
  return { whole: (asked.get('bodies_asleep_unsupported') ?? 0) - whole, some: (asked.get('bodies_asleep_unsupported_some') ?? 0) - some }
}
const atRest = await moverLooks(10, 0), moving = await moverLooks(2, 3), cameToRest = await moverLooks(3, 0)
// An edit told on its own, to a world at rest that it leaves so, to one it leaves something to do in, and to one that moves.
const toldOf = async (before, after) => {
  awake = before; leaves = after
  const n = posted.length
  step({ data: { edit: new Int32Array([1, 1, 0, 1, 0, 0, 0]), after: 0, age: 1 } })
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
  return posted.slice(n)
}
const quietEdit = await toldOf(0, 0), busyEdit = await toldOf(0, 1), movingEdit = await toldOf(2, 3)
performance.now = realNow
globalThis.fetch = realFetch
WebAssembly.instantiateStreaming = realInstantiate

check('the mover asks by the watch: at rest a bounded look at most twice a second, never the whole', () => {
  assert.equal(atRest.whole, 0, `the whole asked ${atRest.whole} times in ten seconds at rest`)
  assert.ok(atRest.some <= 10 * 1000 / LOOK_EVERY_MS + 1 && atRest.some >= 10 * 1000 / LOOK_EVERY_MS - 1, `${atRest.some} bounded looks in ten seconds`)
  assert.ok(posted.some((a) => a.asleepUnsupported), 'and its answers say what it found')
})

check('the mover asks the whole once as things come to rest, and bounded looks while they move', () => {
  assert.equal(moving.whole, 0, `the whole asked ${moving.whole} times while things moved`)
  assert.ok(moving.some >= 2 * 1000 / LOOK_EVERY_MS - 1 && moving.some <= 2 * 1000 / LOOK_EVERY_MS + 1, `${moving.some} bounded looks in two seconds of moving`)
  assert.equal(cameToRest.whole, 1, `the whole asked ${cameToRest.whole} times as they came to rest`)
})

check('an edit that leaves the solver something to do is answered, so that a page at rest steps it; another is not', () => {
  assert.deepEqual([quietEdit.length, movingEdit.length], [0, 0])
  assert.deepEqual(busyEdit.map((a) => [a.bodies, a.released, a.step, a.failed]), [[1, false, undefined, undefined]])
})

console.log('sleep-watch: all ok')
