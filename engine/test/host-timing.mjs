// Issue #334 item 3: host actor and rule timers measure elapsed dt and read timers from one world.clock-scaled clock.
// Verifies that:
//   1. A slow host (0.5s elapsed in one step) moves an actor by the full elapsed time (5x a 0.1s tick), not hardcoded 0.1s.
//   2. `p.down` and `p.climbs` obey `world.clock` (`rate: 0.2`) instead of wall-clock `Date.now()`.
//   3. Live `world.mjs` keeps a downed actor down for scaled simulation time under `world.clock({ rate: 0.2 })`
//      and passes measured, rate-scaled `dt` to rule `tick` events.
//
//   node engine/test/host-timing.mjs
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { about } from '../about.mjs'
import { hands } from '../rules/hands.mjs'

const corePath = fileURLToPath(new URL('../page/core.wasm', import.meta.url))
const worldUrl = new URL('../world.mjs', import.meta.url)

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 1. Unit check on `about.mjs`: slow host moves actor by actual elapsed dt ──
{
  const folk = new Map()
  let simMs = 1000
  let rate = 1
  const g = about({
    folk,
    footing: () => 0,
    kind: (_x, y) => (y < 0 ? 1 : 0),
    tall: 17,
    pace: 13,
    say: () => 'wall',
    hear: () => {},
    rate: () => rate,
    clock: () => simMs,
  })

  // Normal host: five 0.1s ticks => 6.5 cells.
  const fast = { by: 'fast', name: 'Fast', seat: true, at: [0, 0, 0], yaw: 0, goal: [100, 0], stopped: '', down: 0 }
  folk.set('fast', fast)
  for (let i = 1; i <= 5; i++) {
    simMs += 100
    g.step(fast, simMs, i, 0.1)
  }

  // Slow host: one 0.5s tick => should also move 6.5 cells (not hardcoded 1.3 cells).
  folk.clear()
  const slow = { by: 'slow', name: 'Slow', seat: true, at: [0, 0, 0], yaw: 0, goal: [100, 0], stopped: '', down: 0 }
  folk.set('slow', slow)
  simMs += 500
  g.step(slow, simMs, 6, 0.5)

  check(
    Math.abs(slow.at[0] - fast.at[0]) < 0.05 && slow.at[0] > 6.0,
    `slow host (dt=0.5s) moves actor the same distance as 5x0.1s ticks (slow=${slow.at[0].toFixed(2)}, fast=${fast.at[0].toFixed(2)})`,
  )

  // Under world.clock rate=0.2, `p.down` compares against `clock()` (simMs), not wall `now`.
  rate = 0.2
  slow.down = simMs + 500
  const wallNow = simMs + 1000 // wall clock passed 1000ms (> 500ms), but sim clock only advanced 200ms
  simMs += 200
  const xBefore = slow.at[0]
  const movedWhileDown = g.step(slow, wallNow, 7, 0.1)
  check(
    !movedWhileDown && slow.at[0] === xBefore,
    `actor stays down under world.clock(0.2) even when wall Date.now() passed expiry (moved=${movedWhileDown})`,
  )
}

// ── 2. Live `world.mjs` check: world.clock scales `world.down` and rule `tick` dt ──
const w = new Worker(worldUrl, { workerData: { core: corePath } })
const pending = new Map()
const said = []
let nextId = 1
let readyResolve
const ready = new Promise((r) => { readyResolve = r })

w.on('message', (m) => {
  if (m.ready === true) readyResolve()
  if (m.id !== undefined && pending.has(m.id)) {
    const fn = pending.get(m.id)
    pending.delete(m.id)
    fn(m)
  }
  if (m.said?.text) said.push(m.said.text)
})

const ask = (msg) => new Promise((resolve) => {
  const id = nextId++
  pending.set(id, resolve)
  w.postMessage({ ...msg, id })
})

const RULE = `
on('start', (world) => {
  world.clock({ rate: 0.2 })
  world.actor('ref', { name: 'Ref', at: [710, 4050] })
})
on('said', (world, e) => {
  if (e.text === 'knock') world.down('runner', { for: 0.5 })
})
on('tick', (world, e) => {
  world.actor('ref', { say: 'tick dt=' + e.dt })
})
`

try {
  await ready
  await ask({ seat: { op: 'join', by: 'runner', at: [700, 4050] } })
  w.postMessage({ ask: { by: 'test', rule: { id: 'clocktest', name: 'Clock test', source: RULE } } })
  await wait(400)

  // Knock runner down for 0.5 sim seconds. At rate=0.2, that is 2.5 wall seconds.
  await ask({ seat: { op: 'say', by: 'runner', text: 'knock' } })
  await wait(800) // > 0.5s wall time, < 2.5s sim time
  const me = await ask({ seat: { op: 'me', by: 'runner' } })
  check(
    me.you?.down === true,
    `under world.clock(0.2), world.down(0.5s) is still active after 0.8s wall time (down=${me.you?.down})`,
  )

  // Verify rule `tick` reported rate-scaled measured `dt` (approx 0.1s at rate=0.2, not hardcoded 0.5s).
  await wait(600)
  const tickMsg = said.find((t) => /^tick dt=/.test(t))
  const tickDt = tickMsg ? Number(tickMsg.slice('tick dt='.length)) : NaN
  check(
    Number.isFinite(tickDt) && tickDt > 0 && tickDt < 0.35,
    `rule tick reports rate-scaled measured dt under world.clock(0.2) (dt=${tickDt})`,
  )
} finally {
  await w.terminate()
}

// ── 4. `p.down` is read on the same clock it is written on: a look at chest height passes over someone knocked down ──
{
  const sim = 5000
  const folk = new Map([['lying', { by: 'lying', name: 'Lying', at: [0, 0, 10], down: sim + 2000 }]])
  const h = hands({ folk, tall: 18, look: () => ({}), text: (t) => t, tell: () => {}, hear: () => {}, clock: () => sim })
  const met = h.meets([0, 10, 0], [0, 0, 1], null, 'r')
  check(met === null, `a look at chest height passes over someone knocked down on world.clock (met ${met?.name ?? 'nobody'})`)
  folk.get('lying').down = sim - 1
  check(h.meets([0, 10, 0], [0, 0, 1], null, 'r')?.name === 'Lying', 'and meets them once they are up again')
}

if (failures.length) {
  console.error(`\nhost-timing FAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('\nhost-timing: all checks passed')
