// The mover never takes longer over a step than the page can wait for (#1924, report bf7a12a3): in the streamed city a
// desktop's step took the most there was, a tenth of a second, whatever it cost, and 640 awake bodies made that 177 ms. The
// real mover.ts under a fake `self`, with a clock held by the test: each solver step takes just what it is said to.
//   node engine/test/mover-pace.mjs      (after npm run core)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const engine = new URL('..', import.meta.url).pathname
const { exports: real } = await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(join(engine, 'page/core.wasm'))), {})
let clock = 0, each = 0, once = 0, steps = 0
performance.now = () => (clock += 0.001)
const core = {
  ...real,
  // The streamed city's step (`step_budget`): all it is asked for, up to 12 solver steps.
  bodies_advance: (dt) => { steps = Math.min(12, Math.round(dt * 120)); clock += once + steps * each; return real.bodies_flush() },
  bodies_last_steps: () => steps,
  bodies_pose_horizon: () => 0.1,
}
globalThis.fetch = () => Promise.resolve(new Response(new Uint8Array(0)))
WebAssembly.instantiateStreaming = async () => ({ instance: { exports: core } })
const posted = []
globalThis.self = { onmessage: null, addEventListener() {}, postMessage: (m) => posted.push(m), close() {} }
await import('../page/mover.ts')
let ask = {}
const tick = async () => {
  const before = posted.length
  self.onmessage({ data: { tick: 0.1, ...ask } })
  for (let i = 0; i < 400; i++) {
    const answer = posted.slice(before).find((m) => m.words && m.timing)
    if (answer) { assert.equal(answer.failed, undefined); return { ms: answer.timing.ms, steps: answer.steps, horizon: answer.poseHorizon, ...('smashed' in answer ? { smashed: answer.smashed } : {}), ...('footless' in answer ? { footless: answer.footless } : {}) } }
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.fail('no answer to a tick')
}
/** Ten steps at `ms` a solver step and `fixed` more a call; the last of them. */
const settled = async (ms, fixed = 0) => { each = ms; once = fixed; let last; for (let i = 0; i < 10; i++) last = await tick(); return last }
const AIM = 1000 / 30

self.onmessage({ data: { budget: { tier: 0, keeps: 64, maxBodies: 240, maxFires: 1000 } } })
// A quiet city: all the time asked for is moved on.
const quick = await settled(1)
assert.equal(quick.steps, 12, 'a step that is cheap moves on all that is asked of it')
assert.equal(quick.horizon, 0.1)
// The report's load: told at least 30 times a second, by fewer solver steps, and drawn on no further than the next may go.
for (const [ms, fixed] of [[5, 0], [8, 0], [14.8, 0], [4, 12]]) {
  const busy = await settled(ms, fixed)
  assert.ok(busy.ms <= AIM * 1.05 + 1, `${ms} ms a solver step and ${fixed} a call: a step took ${busy.ms.toFixed(0)} ms`)
  assert.ok(busy.steps >= 2 && busy.horizon <= (busy.steps + 1) / 120 + 1e-9, `${JSON.stringify(busy)}`)
}
// One far over the aim still moves on, and gets its time back when the load is gone.
assert.equal((await settled(40)).steps, 2)
assert.equal((await settled(1)).steps, 12)
// A phone's caps are its own.
self.onmessage({ data: { budget: { tier: 2, keeps: 8, maxBodies: 48, maxFires: 100 } } })
assert.equal((await settled(40)).steps, 12)

// What a runner goes through thin things with (#2969) is told to the core for the one step it came with, and then taken
// back: a page that stops saying it, for whatever reason, leaves nobody strong. A step without it asks the core nothing.
const told = []
delete core.living_smashed
delete core.living_footless
core.living_smash = (id, mass) => { told.push([id, mass]); return 1 }
const advance = core.bodies_advance
core.bodies_advance = (dt) => { told.push('step'); return advance(dt) }
for (const smash of [undefined, { id: 7, mass: 3000 }, undefined]) { ask = { smash }; assert.equal('smashed' in await tick(), false, 'this core counts nothing') }
assert.deepEqual(told, ['step', [7, 3000], 'step', [7, 0], 'step'])
// Whether walls tear open round them is told after the strength, for that step too, and to a core that knows of it.
told.length = 0
core.living_rupture = (id, on) => { told.push(['tears', id, on]); return 1 }
for (const rupture of [undefined, true]) { ask = { smash: { id: 7, mass: 3000, rupture } }; await tick() }
assert.deepEqual(told, [[7, 3000], 'step', [7, 0], [7, 3000], ['tears', 7, 1], 'step', [7, 0]])
// What they went through in that step alone is told back, from the core's running count, and only when it was asked for.
let through = 5
core.living_smashed = () => through
core.bodies_advance = (dt) => { through += 2; return advance(dt) }
ask = { smash: { id: 7, mass: 3000 } }
assert.equal((await tick()).smashed, 2)
ask = {}
assert.equal('smashed' in await tick(), false)
// How long they were without a foot on anything is told with every step from then on: in a step down they are given none.
assert.equal('footless' in await tick(), false, 'this core does not count it')
const asked = []
core.living_footless = (id) => { asked.push(id); return 9 }
assert.equal((await tick()).footless, 9 / 120)
assert.deepEqual(asked, [7])
// The world reset takes their body with it: nobody is asked about from then on, until someone is given strength again.
self.onmessage({ data: { forget: true } })
assert.equal('footless' in await tick(), false, 'nobody is known to be strong after a reset')
assert.deepEqual(asked, [7])
console.log('mover-pace: ok')
