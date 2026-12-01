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

// ── 5. Flag 7 (#334): burnt-out fire must not come back after a workshop core swap while another body moves ──
{
  const w2 = new Worker(worldUrl, { workerData: { core: corePath } })
  const pending2 = new Map()
  let nextId2 = 1
  let readyResolve2
  const ready2 = new Promise((r) => { readyResolve2 = r })
  let lastCounts = [0, 0, 0, 0]
  let sawBurning = false
  let sawExtinguishedWhileMoving = false
  w2.on('message', (m) => {
    if (m.ready === true) readyResolve2()
    if (m.id !== undefined && pending2.has(m.id)) {
      const fn = pending2.get(m.id)
      pending2.delete(m.id)
      fn(m)
    }
    if (Array.isArray(m.counts)) {
      lastCounts = m.counts
      if (m.counts[1] > 0) sawBurning = true
      if (sawBurning && m.counts[1] === 0 && m.counts[0] > 0) sawExtinguishedWhileMoving = true
    }
  })
  const ask2 = (msg) => new Promise((resolve) => {
    const id = nextId2++
    pending2.set(id, resolve)
    w2.postMessage({ ...msg, id })
  })
  try {
    await ready2
    await ask2({ seat: { op: 'join', by: 'tester', at: [700, 4050] } })
    w2.postMessage({ ask: { by: 'test', rule: { id: 'fastburn', name: 'Fast burn', source: `on('start', (w) => { w.clock({ rate: 4 }) })` } } })
    await wait(100)
    const topRes = await ask2({ tops: { box: [700, 4050, 701, 4051], from: 400 } })
    const gy = (topRes.high?.[0] ?? 80) + 1
    // Put one isolated leaves cell (kind 13) standing on the ground so `bodies_release` keeps it anchored, ignite it,
    // and drop balls high in the air so `bodies_count() > 0` throughout burnout (the worker never hits its idle branch).
    await ask2({ ask: { by: 'test', edit: [1, 1, 700, 701, gy, 4050, 13], release: [700, gy, 4050] } })
    await ask2({ ask: { by: 'test', ignite: [700, gy, 4050], radius: 2 } })
    for (let k = 0; k < 4; k++) {
      w2.postMessage({ ask: { by: 'test', ball: { from: [740 + k * 8, gy + 600, 4050], speed: [0, 0, 0], radius: 2, kind: 8 } } })
    }
    const deadline = Date.now() + 6000
    while (!sawExtinguishedWhileMoving && Date.now() < deadline) {
      // Keep a ball airborne if needed while waiting for the single leaf cell to burn out.
      if (lastCounts[0] === 0) {
        w2.postMessage({ ask: { by: 'test', ball: { from: [740, gy + 600, 4050], speed: [0, 0, 0], radius: 2, kind: 8 } } })
      }
      await wait(40)
    }
    check(sawBurning && sawExtinguishedWhileMoving, `isolated leaf burned out while bodies stayed moving (sawBurning=${sawBurning}, extWhileMoving=${sawExtinguishedWhileMoving}, counts=${lastCounts.join(',')})`)
    const swapReady = await ask2({ swap: corePath })
    check(!swapReady.ready?.error, `core swap instantiated cleanly (err=${swapReady.ready?.error ?? ''})`)
    const swapDone = await ask2({ swapped: true })
    check(
      swapDone.swapped?.relit === 0,
      `burnt-out fire must not re-light on core swap while bodies move (relit=${swapDone.swapped?.relit})`,
    )
  } finally {
    await w2.terminate()
  }
}

// ── 6. Flag 8 (#334): under rate=4 with > 48 awake bodies, host rule/actor clock follows Bodies::advance cap ──
{
  const w3 = new Worker(worldUrl, { workerData: { core: corePath } })
  const pending3 = new Map()
  const said3 = []
  let nextId3 = 1
  let readyResolve3
  const ready3 = new Promise((r) => { readyResolve3 = r })
  w3.on('message', (m) => {
    if (m.ready === true) readyResolve3()
    if (m.id !== undefined && pending3.has(m.id)) {
      const fn = pending3.get(m.id)
      pending3.delete(m.id)
      fn(m)
    }
    if (m.said?.text) said3.push(m.said.text)
  })
  const ask3 = (msg) => new Promise((resolve) => {
    const id = nextId3++
    pending3.set(id, resolve)
    w3.postMessage({ ...msg, id })
  })
  const HEAVY_RULE = `
on('start', (world) => {
  world.clock({ rate: 4 })
  world.actor('ref', { name: 'Ref', at: [710, 4050] })
})
on('tick', (world, e) => {
  world.actor('ref', { say: 'heavy dt=' + e.dt })
})
`
  try {
    await ready3
    await ask3({ seat: { op: 'join', by: 'watcher', at: [700, 4050] } })
    const topRes = await ask3({ tops: { box: [700, 4050, 701, 4051], from: 400 } })
    const gy = (topRes.high?.[0] ?? 80) + 1
    // Launch 56 airborne bodies (> MANY=48) high enough to stay awake for > 2s at rate=4.
    for (let k = 0; k < 56; k++) {
      w3.postMessage({ ask: { by: 'test', ball: { from: [660 + (k % 14) * 8, gy + 700 + Math.floor(k / 14) * 16, 4020 + Math.floor(k / 14) * 8], speed: [0, 0, 0], radius: 2, kind: 8 } } })
    }
    w3.postMessage({ ask: { by: 'test', rule: { id: 'heavyclock', name: 'Heavy clock', source: HEAVY_RULE } } })
    await wait(1200)
    const dts = said3.filter((t) => /^heavy dt=/.test(t)).map((t) => Number(t.slice('heavy dt='.length))).filter(Number.isFinite)
    const latestDt = dts.at(-1) ?? NaN
    // At 60 Hz with >48 bodies, Bodies::advance caps each tick at 0.025s => ~0.78s sim per 0.5s wall (never 2.0s = 4x).
    check(
      Number.isFinite(latestDt) && latestDt > 0.2 && latestDt < 1.35,
      `under rate=4 with >48 awake bodies, rule tick dt follows Bodies::advance cap (<1.35s, got ${latestDt}, all=${dts.join(',')})`,
    )
  } finally {
    await w3.terminate()
  }
}

if (failures.length) {
  console.error(`\nhost-timing FAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('\nhost-timing: all checks passed')
