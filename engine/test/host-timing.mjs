// Issue #334 item 3: host actor and rule timers measure elapsed dt and read timers from one world.clock-scaled clock.
// Verifies that:
//   1. A slow host (0.5s elapsed in one step) moves an actor by the full elapsed time (5x a 0.1s tick), not hardcoded 0.1s.
//   2. `p.down` and `p.climbs` obey `world.clock` (`rate: 0.2`) instead of wall-clock `Date.now()`.
//   3. Live `world.mjs` keeps a downed actor down for scaled simulation time under `world.clock({ rate: 0.2 })`
//      and passes measured, rate-scaled `dt` to rule `tick` events.
//
//   node engine/test/host-timing.mjs
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { about } from '../about.mjs'
import { PASSING } from '../page/told.ts'
import { blows } from '../rules/blows.mjs'
import { hands } from '../rules/hands.mjs'
import { things as livingThings } from '../rules/things.mjs'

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
  // #410 item 8 / #400 item 7: `around` compares `o.down` with `simNow()`, not wall `Date.now()`.
  await ask({ seat: { op: 'join', by: 'spotter', at: [705, 4050] } })
  const aroundRes = await ask({ seat: { op: 'around', by: 'spotter', within: 200 } })
  const seenRunner = (aroundRes.people ?? []).find((p) => p.name === 'runner')
  check(
    seenRunner?.doing === 'on the ground',
    `seat around reports knocked-down player as "on the ground" on sim clock (doing=${seenRunner?.doing})`,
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

// ── 7. #410 items 2, 6, 8, 11, 16 & #400 items 4, 7: rules/things.mjs & blows.mjs unit checks ──
{
  const turned = (q, v) => {
    const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
    return [v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx]
  }
  const FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
  let sim = 1000, rateVal = 1
  const alive = new Map(), folk = new Map()
  const placed = [], events = [], retuned = [], drives = [], takenIds = []
  const asyncQueue = []
  const t = livingThings({
    alive, folk,
    clock: () => sim,
    rate: () => rateVal,
    drive: (a, go, turn) => drives.push({ a, go, turn }),
    tell: () => {},
    happen: (ev, e) => events.push({ ev, e }),
    stand: () => 100,
    changed: () => {},
    bring: ({ id, done }) => { asyncQueue.push({ id, done }); return 'pending' },
    take: (id) => { takenIds.push(id); alive.delete(id) },
    place: (a, at, rot) => placed.push({ a, at, rot }),
    hear: (rule, ev, e) => events.push({ rule, ev, e }),
    retune: (a, motor) => retuned.push({ a, motor }),
  })

  // 7a. Unwedge yaw preserves world facing for every motor.front (0, 1, 2, 3), and skips when rate === 0.
  for (let front = 0; front < 4; front++) {
    placed.length = 0
    alive.clear()
    const initRot = [0, Math.sin(0.35), 0, Math.cos(0.35)]
    const wantFront = turned(initRot, FRONTS[front])
    alive.set(`car-${front}`, {
      body: front + 1, name: `car-${front}`,
      controls: { scheme: 'car', motor: { front, feet: [{ at: [0, 0, 0] }], top: 140 }, seats: [[0, 0, 0]] },
      pose: { at: [100, 10, 100], rot: initRot }, speed: 0, awake: true, ridden: 5000, asked: 1,
    })
    rateVal = 0
    sim = 1000; t.watch(5000)
    // Advance both wall `now` (4000ms) and `sim` (4000ms) while rate===0 so this fails both on wall-clock parent code and if the `!paused` guard is removed.
    alive.get(`car-${front}`).ridden = 9000
    sim = 5000; t.watch(9000)
    check(placed.length === 0, `front=${front}: unwedge skipped while rate===0 (wall +4s)`)
    rateVal = 1
    alive.get(`car-${front}`).ridden = 9000
    sim = 1000; t.watch(9000)
    sim = 2600; t.watch(9000)
    const gotFront = placed[0] ? turned(placed[0].rot, FRONTS[front]) : [0, 0, 0]
    const dot = gotFront[0] * wantFront[0] + gotFront[2] * wantFront[2]
    check(placed.length === 1 && dot > 0.99, `front=${front}: unwedge preserves world front (dot=${dot.toFixed(3)})`)
  }

  // 7b. Overturned course kart is righted by watch(), and course avoidance ignores high vehicles/peds.
  placed.length = 0; alive.clear(); folk.clear(); drives.length = 0
  const kart = {
    body: 10, name: 'kart',
    controls: { scheme: 'kart', motor: { front: 0, feet: [{ at: [0, 0, 0] }], top: 140 }, seats: [[0, 0, 0]], size: [12, 8, 8] },
    pose: { at: [0, 10, 0], rot: [0, 0, 0, 1] }, speed: 50, awake: true,
  }
  const flyer = {
    body: 11, name: 'broom',
    controls: { scheme: 'broom', motor: { front: 0, feet: [], top: 100 }, seats: [[0, 0, 0]], size: [10, 6, 6] },
    pose: { at: [20, 60, 0], rot: [0, 0, 0, 1] }, speed: 0, awake: true,
  }
  alive.set('k', kart); alive.set('flyer', flyer)
  folk.set('roof-ped', { by: 'roof-ped', name: 'Roof', at: [15, 50, 0], yaw: 0 })
  t.drive({ id: 'r1' }, { id: 'k', to: [[200, 0]] }, 5000, () => {})
  t.step(5000)
  check(drives.length === 1 && drives[0].go > 0.5 && Math.abs(drives[0].turn) < 0.05, `course avoidance ignores overhead flyer & roof pedestrian (go=${drives[0]?.go?.toFixed(2)}, turn=${drives[0]?.turn?.toFixed(2)})`)
  kart.pose.rot = [1, 0, 0, 0]; kart.speed = 0
  sim = 10000; t.watch(5000)
  sim = 11600; t.watch(5000)
  check(placed.length === 1, `overturned course kart is rescued by watch (placed=${placed.length})`)

  // 7c. Async bring (SF released world): no premature refusal, tuning applies once alive, timed tuning on sim clock, tune() on wake/swap.
  alive.clear(); events.length = 0; retuned.length = 0; asyncQueue.length = 0; takenIds.length = 0
  let wrongMsg = ''
  t.thing({ id: 'r2' }, { id: 'c1', like: 'kart', at: [100, 100], yaw: 1 }, 5000, (w) => { wrongMsg = w })
  check(wrongMsg === '' && asyncQueue.length === 1, `async bring does not prematurely refuse before groundFor completes (wrong="${wrongMsg}")`)
  t.thing({ id: 'r2' }, { id: 'c1', top: 320, for: 2 }, 5000, (w) => { wrongMsg = w })
  const spawnedCar = { body: 42, name: 'kart', controls: { scheme: 'kart', motor: { front: 0, feet: [], top: 140 }, seats: [[0, 0, 0]] }, pose: { at: [100, 100, 100], rot: [0, 0, 0, 1] } }
  alive.set('r2-c1', spawnedCar)
  asyncQueue.shift()?.done?.(true)
  check(retuned.length === 1 && retuned[0].motor.top === 320, `async bring applies queued tuning on spawn (top=${retuned[0]?.motor?.top})`)
  retuned.length = 0
  sim = 13000; t.watch(999999)
  check(retuned.length === 0, 'timed tuning stays active on sim clock even when wall clock jumped')
  sim = 14000; t.watch(999999)
  check(retuned.length === 1 && retuned[0].motor.top === 140, `timed tuning expires on sim clock (top=${retuned[0]?.motor?.top})`)
  retuned.length = 0
  t.thing({ id: 'r2' }, { id: 'c1', top: 260 }, 5000, () => {})
  retuned.length = 0
  if (typeof t.tune === 'function') t.tune('r2-c1')
  check(typeof t.tune === 'function' && retuned.length === 1 && retuned[0].motor.top === 260, `driven.tune re-applies rule tuning after wake/swap (hasTune=${typeof t.tune === 'function'}, top=${retuned[0]?.motor?.top})`)

  // 7d. Two pages cannot ride a 1-seat kart; seating clears follow; rider leaving fires ride:false with last known name.
  folk.clear(); events.length = 0
  const p1 = { by: 'page1', name: 'Alice', at: [100, 100, 100], yaw: 0, follow: { by: 'someone', flee: false, keep: 15 } }
  const p2 = { by: 'page2', name: 'Bob', at: [102, 100, 100], yaw: 0 }
  folk.set('page1', p1); folk.set('page2', p2)
  const err1 = t.rides('page1', 'r2-c1', true, 5000)
  const err2 = t.rides('page2', 'r2-c1', true, 5000)
  check(err1 === '' && p1.follow === undefined && /no seat left/.test(err2), `second page refused on 1-seat kart and seating clears follow (err1="${err1}", err2="${err2}", follow=${p1.follow})`)
  folk.delete('page1')
  events.length = 0
  t.carry(5000)
  const offEv = events.find((x) => x.ev === 'ride' && x.e.by === 'page1' && x.e.on === false && x.e.name === 'Alice')
  check(!!offEv, `leaving rider fires ride:false with last known name (${JSON.stringify(offEv?.e ?? null)})`)

  // 7d2. 40-char thing id slicing in things.mjs find() matches thing() for 24-char rule + 16-char thing names.
  {
    const longRule = 'long-rule-name-123456789' // 24 chars
    const longThing = 'long-kart-123456' // 16 chars -> `${longRule}-${longThing}` is 41 chars, sliced to 40
    const wantId = `${longRule}-${longThing}`.slice(0, 40)
    const longErrs = []
    asyncQueue.length = 0
    t.thing({ id: longRule }, { id: longThing, like: 'kart', at: [120, 120], yaw: 0 }, 5000, (w) => longErrs.push(`thing:${w}`))
    const spawnedId = asyncQueue[0]?.id
    alive.set(wantId, { body: 43, name: 'kart', controls: { scheme: 'kart', motor: { front: 0, feet: [], top: 140 }, seats: [[0, 0, 0]] }, pose: { at: [120, 100, 120], rot: [0, 0, 0, 1] } })
    asyncQueue.shift()?.done?.(true)
    const longActor = { by: `${longRule}/driver1`, short: 'driver1', rule: longRule, name: 'Driver', at: [120, 100, 120], yaw: 0 }
    folk.set(longActor.by, longActor)
    drives.length = 0
    t.drive({ id: longRule }, { id: longThing, go: 1 }, 5000, (w) => longErrs.push(`drive:${w}`))
    t.seat({ id: longRule }, { id: 'driver1', on: longThing }, 5000, (w) => longErrs.push(`seat:${w}`))
    check(
      spawnedId === wantId && longErrs.length === 0 && t.seatOf(longActor.by) === wantId,
      `40-char sliced rule-thing id is found by drive and seat (spawned=${spawnedId}, seat=${t.seatOf(longActor.by)}, errs=${JSON.stringify(longErrs)})`,
    )
    t.thing({ id: longRule }, { id: longThing, like: null }, 5000, () => {})
  }

  // 7e. blows.sweep expires thrown things on sim clock, not wall clock.
  const mem = new WebAssembly.Memory({ initial: 2 })
  const bCore = {
    memory: mem,
    bodies_words: () => 0,
    bodies_throw: () => { const u = new Uint32Array(mem.buffer, 0, 4); u[0] = 2; u[1] = 1; u[2] = 99; return 3 },
    bodies_passing: () => {},
  }
  let blowSim = 1000, landedHit = 0
  const bl2 = blows({ core: bCore, clock: () => blowSim, folk: new Map(), tell: () => {}, post: () => {}, told: () => {}, happen: () => {}, hear: (_r, ev) => { if (ev === 'landed') landedHit++ }, thing: () => undefined, blast: () => {}, ignite: () => {} })
  bl2.throw({ id: 'r' }, { from: [0, 10, 0], to: [1, 0, 0], speed: 100 }, 1000, () => {})
  blowSim = 5000
  bl2.sweep(1000 + 30_000)
  const buf = new ArrayBuffer(64), u = new Uint32Array(buf), f = new Float32Array(buf)
  u[0] = 10; u[1] = 10; u[2] = 99; u[3] = 0; f[4] = 1; f[5] = 1; f[6] = 1; f[7] = 50; f[8] = 10; u[9] = 12; u[10] = 6; u[11] = 0
  bl2.heed(u.subarray(0, 12), 1000 + 30_000)
  check(landedHit === 1, `blows.sweep keeps thrown body on sim clock even when wall clock jumped 30s (landed=${landedHit})`)
}

// ── 8. #400 item 1, #410 items 13, 16 & 24, #378 item 1: live world.mjs checks ──
{
  const w4 = new Worker(worldUrl, { workerData: { core: corePath } })
  const pending4 = new Map()
  const said4 = []
  const heres4 = []
  const echoes4 = []
  /** How many records of each kind (bodies/mod.rs) the world logged, and how many it only sent on. */
  const logged4 = new Map(), passed4 = new Map()
  const count4 = (words, into) => { for (let i = 0; i + 2 <= (words?.length ?? 0); i += 2 + words[i + 1]) into.set(words[i], (into.get(words[i]) ?? 0) + 1) }
  let latestKept = null
  let nextId4 = 1
  let readyResolve4
  const ready4 = new Promise((r) => { readyResolve4 = r })
  w4.on('message', (m) => {
    if (m.ready === true) readyResolve4()
    if (m.id !== undefined && pending4.has(m.id)) { const fn = pending4.get(m.id); pending4.delete(m.id); fn(m) }
    if (m.said?.text) said4.push(m.said.text)
    if (m.here) heres4.push(m.here)
    if (m.echo) echoes4.push(m.echo)
    if (m.counts) { count4(m.log, logged4); count4(m.state, passed4) }
    if (m.kept) latestKept = JSON.parse(m.kept)
  })
  const ask4 = (msg) => new Promise((resolve) => { const id = nextId4++; pending4.set(id, resolve); w4.postMessage({ ...msg, id }) })
  let keepKartEcho = null
  let savedKeepActors = null
  try {
    await ready4
    await ask4({ seat: { op: 'join', by: 'player-seat', at: [700, 4050] } })
    // 8a. #378 item 1: malformed `at` on existing actor says "where to put it is at: [x, z]", not "is not in the world yet".
    const ERR_RULE = `
    on('start', (world) => { world.actor('a1', { name: 'A1', at: [705, 4050] }) })
    on('said', (world, e) => { if (e.text === 'bad-at') world.actor('a1', { at: 'oops' }) })
    `
    w4.postMessage({ ask: { by: 'test', rule: { id: 'errcheck', name: 'Err', source: ERR_RULE } } })
    await wait(350)
    await ask4({ seat: { op: 'say', by: 'player-seat', text: 'bad-at' } })
    await wait(350)
    const rulesInfo = await ask4({ rules: true })
    const errMsg = rulesInfo.rules.find((r) => r.id === 'errcheck')?.error ?? ''
    check(errMsg.includes('where to put it is at: [x, z]') && !errMsg.includes('not in the world yet'), `malformed at on existing actor gives accurate error ("${errMsg}")`)

    // 8b. #410 item 24: actorsKept preserves seat, reach, follow, goalY, aimAt; actorsBack restores them across a fresh Worker restart.
    const KEEP_RULE = `
    on('start', (world) => {
      if (!world.things.some((t) => t.id === 'keepcheck-k1')) world.thing('k1', { like: 'kart', at: [730, 4072] })
      if (!world.people.some((p) => p.mine && p.id === 'driver')) {
        world.actor('driver', { name: 'Driver', at: [720, 4060], reach: 40 })
        world.actor('scout', { name: 'Scout', at: [715, 4060], fly: 40, to: [725, 200, 4060], reach: 55, move: 'sit', aim: 'player-seat' })
        world.actor('shadow', { name: 'Shadow', at: [710, 4060], follow: 'player-seat', keep: 20 })
      }
    })
    on('said', (world, e) => { if (e.text === 'seat-driver') world.seat('driver', { on: 'k1' }) })
    `
    w4.postMessage({ ask: { by: 'test', rule: { id: 'keepcheck', name: 'Keep', source: KEEP_RULE } } })
    await wait(450)
    await ask4({ seat: { op: 'say', by: 'player-seat', text: 'seat-driver' } })
    for (let i = 0; i < 30 && !latestKept?.keepcheck?.actors?.some((a) => a.seat); i++) await wait(150)
    keepKartEcho = echoes4.find((e) => e.thing?.id === 'keepcheck-k1')
    savedKeepActors = latestKept?.keepcheck
    const keptActors = savedKeepActors?.actors ?? []
    const kDriver = keptActors.find((a) => a.id === 'driver')
    const kScout = keptActors.find((a) => a.id === 'scout')
    const kShadow = keptActors.find((a) => a.id === 'shadow')
    check(
      kDriver?.seat === 'keepcheck-k1' && kDriver?.reach === 40 && kScout?.goalY === 200 && kScout?.reach === 55 && kScout?.move?.aimAt === 'player-seat' && kShadow?.follow?.by === 'player-seat',
      `actorsKept saves seat, reach, goalY, aimAt and follow (${JSON.stringify({ driver: kDriver?.seat, reach: kDriver?.reach, goalY: kScout?.goalY, aimAt: kScout?.move?.aimAt, follow: kShadow?.follow })})`,
    )

    // 8c. #410 item 13 & #400 item 1: take a resident, walk it away, release it (so it is actively in folk with p.rule === '~'),
    //     then verify world.people skips that '~' resident AND includes late page & rule's own actor over >256 other actors.
    const RES_RULE = `
    on('said', (world, e) => {
      if (e.text === 'take-and-flee' && world.residents.length) {
        world.actor('res1', { take: world.residents[0].id, flee: e.by, keep: 300 })
      }
    })
    `
    w4.postMessage({ ask: { by: 'test', rule: { id: 'rescheck', name: 'Res', source: RES_RULE } } })
    await wait(350)
    heres4.length = 0
    await ask4({ seat: { op: 'say', by: 'player-seat', text: 'take-and-flee' } })
    let takenHere = null
    for (let i = 0; i < 30 && !takenHere; i++) { takenHere = heres4.find((h) => h.by === 'rescheck/res1'); if (!takenHere) await wait(100) }
    check(!!takenHere, 'resident taken by rule before release')
    // Let the fleeing resident move off its round (crowd + seencheck setup adds another ~900ms) so it stays walking back (p.rule === '~') during the world.people check without building a >50-cell opposite-direction gap.
    await wait(250)
    // Add 300 crowd actors AFTER rescheck/res1 so if '~' were NOT skipped, rescheck/res1 would be in the first 256!
    for (let r = 0; r < 5; r++) {
      const crowdSrc = `on('start', (world) => { for (let i = 0; i < 60; i++) world.actor('c' + i, { at: [700 + (i % 10) * 8, 4080 + Math.floor(i / 10) * 8] }) })`
      w4.postMessage({ ask: { by: 'test', rule: { id: `crowd${r}`, name: `Crowd ${r}`, source: crowdSrc } } })
    }
    await wait(500)
    w4.postMessage({ here: { by: 'late-page', name: 'LatePage', at: [700, 174.5, 4050], yaw: 0 } })
    const SEEN_RULE = `
    on('start', (world) => { world.actor('mine1', { name: 'Mine1', at: [702, 4050] }) })
    on('said', (world, e) => {
      if (e.text === 'check-people') {
        const hasPage = world.people.some((p) => p.id === 'late-page' && p.kind === 'page')
        const hasMine = world.people.some((p) => p.id === 'mine1' && p.mine)
        const hasReleasedRes = world.people.some((p) => p.id === 'rescheck/res1')
        world.actor('mine1', { say: 'PEOPLE ' + hasPage + ' ' + hasMine + ' ' + hasReleasedRes + ' ' + world.people.length })
      }
    })
    `
    w4.postMessage({ ask: { by: 'test', rule: { id: 'seencheck', name: 'Seen', source: SEEN_RULE } } })
    await wait(400)
    heres4.length = 0
    said4.length = 0
    // Unrule rescheck so rescheck/res1 enters p.rule === '~' walking back, then immediately query world.people!
    w4.postMessage({ ask: { by: 'test', unrule: 'rescheck' } })
    await wait(50)
    const goneBeforeQuery = heres4.some((h) => h.by === 'rescheck/res1' && h.gone === true)
    await ask4({ seat: { op: 'say', by: 'player-seat', text: 'check-people' } })
    let peopleLine = ''
    for (let i = 0; i < 30 && !peopleLine; i++) { peopleLine = said4.find((s) => s.startsWith('PEOPLE ')) ?? ''; if (!peopleLine) await wait(100) }
    check(!goneBeforeQuery && peopleLine === 'PEOPLE true true false 256', `world.people includes late page & own actor over 300 other actors and skips active '~' resident (goneBefore=${goneBeforeQuery}, "${peopleLine}")`)
    let rejoined = heres4.some((h) => h.by === 'rescheck/res1' && h.gone === true)
    // Allow up to 12s (still far below BACK_WITHIN=45s) so a resident whose round walked opposite its flee direction catches up at BACK_PACE.
    for (let i = 0; i < 80 && !rejoined; i++) {
      rejoined = heres4.some((h) => h.by === 'rescheck/res1' && h.gone === true)
      if (!rejoined) await wait(150)
    }
    check(rejoined, `released resident cleared flee and rejoined its round quickly (rejoined=${rejoined})`)
    for (let r = 0; r < 5; r++) w4.postMessage({ ask: { by: 'test', unrule: `crowd${r}` } })
    await wait(200)

    // 8e. #410 item 16: live world.mjs rise() re-applies rule tuning after a core hot swap (top:0, power:0 stays applied instead of reverting to stock 140),
    // paired with an untuned stock kart on the same open street as a positive control.
    const TUNE_RULE = `
    on('start', (world) => {
      world.thing('stockkart', { like: 'kart', at: [750, 4050], yaw: 1.57 })
      world.thing('tunekart', { like: 'kart', at: [750, 4065], yaw: 1.57 })
      world.thing('tunekart', { top: 0, power: 0 })
      world.actor('tuner', { name: 'Tuner', at: [740, 4050] })
    })
    on('said', (world, e) => {
      if (e.text === 'drive-tuned') {
        world.drive('stockkart', { go: 1 })
        world.drive('tunekart', { go: 1 })
      }
      if (e.text === 'report-tuned') {
        const s = world.things.find((t) => t.id === 'tunecheck-stockkart')
        const k = world.things.find((t) => t.id === 'tunecheck-tunekart')
        const fmt = (t) => (t ? Math.round(t.speed) + ',' + t.top + ',' + t.power : 'missing')
        world.actor('tuner', { say: 'TUNED ' + fmt(s) + ' ' + fmt(k) })
      }
    })
    `
    echoes4.length = 0
    w4.postMessage({ ask: { by: 'test', rule: { id: 'tunecheck', name: 'Tune', source: TUNE_RULE } } })
    let stockEcho = null, tuneEcho = null
    for (let i = 0; i < 30 && (!stockEcho || !tuneEcho); i++) {
      stockEcho = echoes4.find((e) => e.thing?.id === 'tunecheck-stockkart')
      tuneEcho = echoes4.find((e) => e.thing?.id === 'tunecheck-tunekart')
      if (!stockEcho || !tuneEcho) await wait(100)
    }
    check(!!stockEcho && !!tuneEcho, 'tunecheck spawned both stockkart and tunekart before core swap')
    // Perform real core swap + revive (same sequence as serve.mjs).
    const swReady = await ask4({ swap: corePath })
    check(!swReady.ready?.error, `core swap ready for tuning persistence check (${swReady.ready?.error || 'ok'})`)
    w4.postMessage({ revive: { id: stockEcho.thing.id, name: stockEcho.thing.name, controls: stockEcho.thing.controls, rows: stockEcho.edit.slice(2) } })
    w4.postMessage({ revive: { id: tuneEcho.thing.id, name: tuneEcho.thing.name, controls: tuneEcho.thing.controls, rows: tuneEcho.edit.slice(2) } })
    const swDone = await ask4({ swapped: true })
    check(!swDone.swapped?.error, `core swap completed for tuning persistence check (${swDone.swapped?.error || 'ok'})`)
    said4.length = 0
    await ask4({ seat: { op: 'say', by: 'player-seat', text: 'drive-tuned' } })
    await wait(900)
    await ask4({ seat: { op: 'say', by: 'player-seat', text: 'report-tuned' } })
    let tunedLine = ''
    for (let i = 0; i < 20 && !tunedLine; i++) { tunedLine = said4.find((s) => s.startsWith('TUNED ')) ?? ''; if (!tunedLine) await wait(100) }
    const [, stockPart = '', tunedPart = ''] = tunedLine.split(' ')
    const [stockSpeed, stockTop, stockPower] = stockPart.split(',').map(Number)
    const [tunedSpeed, tunedTop, tunedPower] = tunedPart.split(',').map(Number)
    check(
      Number.isFinite(stockSpeed) && stockSpeed >= 15 && stockTop === 140 && stockPower === 70,
      `untuned positive-control kart accelerates on the same street after core swap (${tunedLine})`,
    )
    check(
      Number.isFinite(tunedSpeed) && Math.abs(tunedSpeed) < 5 && tunedTop === 0 && tunedPower === 0,
      `live world.mjs rise() preserves top:0/power:0 tuning after core swap (${tunedLine})`,
    )
    const kept = [...logged4.keys()].filter((tag) => PASSING.has(tag))
    check((passed4.get(21) ?? 0) > 10 && kept.length === 0, `a driven kart's tyres are sent on and never logged (${passed4.get(21) ?? 0} sent, ${kept.map((t) => `${logged4.get(t)} of kind ${t}`).join(', ') || 'none'} logged)`)
  } finally {
    await w4.terminate()
  }

  // 8b part 2: Restart a fresh world.mjs Worker with savedKeepActors (`kept`) and verify actorsBack restores seat, reach, goalY, aimAt and follow!
  if (!keepKartEcho || !savedKeepActors) {
    check(false, `actorsBack restart check skipped because prerequisite state was missing (keepKartEcho=${!!keepKartEcho}, savedKeepActors=${!!savedKeepActors})`)
  } else {
    const w4b = new Worker(worldUrl, { workerData: { core: corePath } })
    const pending4b = new Map()
    let keptAfterRestart = null
    let nextId4b = 1
    let readyResolve4b
    const ready4b = new Promise((r) => { readyResolve4b = r })
    w4b.on('message', (m) => {
      if (m.ready === true) readyResolve4b()
      if (m.id !== undefined && pending4b.has(m.id)) { const fn = pending4b.get(m.id); pending4b.delete(m.id); fn(m) }
      if (m.kept) keptAfterRestart = JSON.parse(m.kept)
    })
    const ask4b = (msg) => new Promise((resolve) => { const id = nextId4b++; pending4b.set(id, resolve); w4b.postMessage({ ...msg, id }) })
    try {
      await ready4b
      await ask4b({ seat: { op: 'join', by: 'player-seat', at: [700, 4050] } })
      w4b.postMessage({ revive: { id: keepKartEcho.thing.id, name: keepKartEcho.thing.name, controls: keepKartEcho.thing.controls, rows: keepKartEcho.edit.slice(2) } })
      w4b.postMessage({ rule: { id: 'keepcheck', name: 'Keep', source: `on('start', () => {})` }, kept: savedKeepActors })
      for (let i = 0; i < 30 && !keptAfterRestart?.keepcheck?.actors?.length; i++) await wait(150)
      const back = keptAfterRestart?.keepcheck?.actors ?? []
      const bDriver = back.find((a) => a.id === 'driver')
      const bScout = back.find((a) => a.id === 'scout')
      const bShadow = back.find((a) => a.id === 'shadow')
      check(
        bDriver?.seat === 'keepcheck-k1' && bDriver?.reach === 40 && bScout?.goalY === 200 && bScout?.reach === 55 && bScout?.move?.aimAt === 'player-seat' && bShadow?.follow?.by === 'player-seat',
        `actorsBack round-trips savedKeepActors on fresh Worker restart (${JSON.stringify({ driver: bDriver?.seat, reach: bDriver?.reach, goalY: bScout?.goalY, aimAt: bScout?.move?.aimAt, follow: bShadow?.follow })})`,
      )
      // Also test actorsBack independently with an explicit full kept payload (so actorsBack is proven even if actorsKept were empty on parent).
      w4b.postMessage({ ask: { by: 'test', unrule: 'keepcheck' } })
      await wait(150)
      keptAfterRestart = null
      const explicitKept = {
        actors: [
          { id: 'driver', name: 'Driver', at: [720, 157, 4050], yaw: 0, seat: 'keepcheck-k1', reach: 40 },
          { id: 'scout', name: 'Scout', at: [715, 157, 4050], yaw: 0, goal: [716, 4050], goalY: 200, reach: 55, move: { name: 'wave', aimAt: 'player-seat' } },
          { id: 'shadow', name: 'Shadow', at: [710, 157, 4050], yaw: 0, follow: { by: 'player-seat', flee: false, keep: 18 } },
        ],
      }
      w4b.postMessage({ rule: { id: 'keepback', name: 'KeepBack', source: `on('start', () => {})` }, kept: explicitKept })
      for (let i = 0; i < 30 && !keptAfterRestart?.keepback?.actors?.length; i++) await wait(150)
      const back2 = keptAfterRestart?.keepback?.actors ?? []
      const d2 = back2.find((a) => a.id === 'driver')
      const s2 = back2.find((a) => a.id === 'scout')
      const sh2 = back2.find((a) => a.id === 'shadow')
      check(
        d2?.seat === 'keepcheck-k1' && d2?.reach === 40 && s2?.goalY === 200 && s2?.reach === 55 && s2?.move?.aimAt === 'player-seat' && sh2?.follow?.by === 'player-seat',
        `actorsBack independently restores seat, reach, goalY, aimAt and follow from explicit kept payload (${JSON.stringify({ driver: d2?.seat, reach: d2?.reach, goalY: s2?.goalY, aimAt: s2?.move?.aimAt, follow: sh2?.follow })})`,
      )
    } finally {
      await w4b.terminate()
    }
  }
}

// ── 9. #410 item 2: REAL released-world (GROUND) async world.thing bring (no mocked bring) ──
{
  const relDir = mkdtempSync(join(tmpdir(), 'engine-rel-bring-'))
  const cacheDir = join(relDir, 'cache')
  const manifestObj = {
    version: 1,
    frame: '10n4250',
    levels: [{ level: 0, size: 2500, gstep: 10, tiles: {}, sea: [] }],
    names: {},
    credits: [],
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj))
  const releaseSha = createHash('sha256').update(manifestBytes).digest('hex')
  const relSubDir = join(relDir, 'releases', releaseSha)
  mkdirSync(relSubDir, { recursive: true })
  writeFileSync(join(relSubDir, 'manifest.json'), manifestBytes)
  const currentPath = join(relDir, 'current.json')
  writeFileSync(currentPath, JSON.stringify({ version: 1, release: releaseSha, manifest: `releases/${releaseSha}/manifest.json` }))

  const w5 = new Worker(worldUrl, {
    workerData: {
      core: corePath,
      ground: {
        release: releaseSha,
        pointer: pathToFileURL(currentPath).href,
        bytes: readFileSync(currentPath),
        cache: cacheDir,
        remote: false,
        heroes: Buffer.from('[]'),
        arrive: { at: [100, 11, 100] },
        wait: 3000,
        most: 16,
        players: 8,
      },
    },
  })
  const pending5 = new Map()
  const echoes5 = []
  const living5 = []
  const said5 = []
  let nextId5 = 1
  let readyResolve5
  const ready5 = new Promise((r) => { readyResolve5 = r })
  w5.on('message', (m) => {
    if (m.ready === true) readyResolve5()
    if (m.id !== undefined && pending5.has(m.id)) { const fn = pending5.get(m.id); pending5.delete(m.id); fn(m) }
    if (m.echo) echoes5.push(m.echo)
    if (m.living) living5.push(m.living)
    if (m.said?.text) said5.push(m.said.text)
  })
  const ask5 = (msg) => new Promise((resolve) => { const id = nextId5++; pending5.set(id, resolve); w5.postMessage({ ...msg, id }) })
  try {
    await ready5
    // Replay a solid 50x50 slab anchored to ground_at (bedrock) up to y=2 so it stands above sea level and bodies_release keeps it solid.
    const gInfo = await ask5({ at: [105, 0, 100] })
    const baseY = Number.isFinite(gInfo.ground) ? Math.max(-40, Math.min(gInfo.ground, 0)) : -20
    const deck = []
    for (let y = baseY; y <= 2; y++) for (let z = 75; z <= 125; z++) deck.push(75, 126, y, z, 7)
    w5.postMessage({ replay: [1, deck.length / 5, ...deck] })
    await wait(150)
    const seat5 = await ask5({ seat: { op: 'join', by: 'sf-tester', at: [88, 100] } })
    check(!!seat5.you, `released-world (GROUND) seat joined on deck (${seat5.you?.at?.join(',') ?? seat5.error})`)

    const SF_RULE = `
    on('start', (world) => {
      world.thing('sfcar', { like: 'kart', at: [105, 100], yaw: 1.5 })
      world.thing('sfcar', { top: 0, power: 0 })
      world.actor('sfref', { name: 'SFRef', at: [95, 100] })
    })
    on('said', (world, e) => {
      if (e.text === 'drive-sf') world.drive('sfcar', { go: 1 })
      if (e.text === 'check-sf') {
        const k = world.things.find((t) => t.id === 'sfrule-sfcar')
        world.actor('sfref', { say: 'SFCAR ' + (k ? Math.round(k.speed) + ' ' + k.yaw + ' ' + k.at.join(',') : 'missing') })
      }
      if (e.text === 'remove-sf') world.thing('sfcar', { like: null })
    })
    `
    w5.postMessage({ ask: { by: 'test', rule: { id: 'sfrule', name: 'SF Rule', source: SF_RULE } } })
    let spawnedLiving = null
    for (let i = 0; i < 40 && !spawnedLiving; i++) {
      spawnedLiving = living5.find((l) => l.thing === 'sfrule-sfcar' && l.body)
      if (!spawnedLiving) await wait(100)
    }
    const rules5 = await ask5({ rules: true })
    const sfErr = rules5.rules.find((r) => r.id === 'sfrule')?.error ?? ''
    check(!!spawnedLiving && sfErr === '', `released-world async world.thing spawns without premature refusal (living=${!!spawnedLiving}, err="${sfErr}")`)

    // Verify yaw and queued tuning (top:0, power:0) took effect after async groundFor spawn.
    said5.length = 0
    await ask5({ seat: { op: 'say', by: 'sf-tester', text: 'drive-sf' } })
    await wait(800)
    await ask5({ seat: { op: 'say', by: 'sf-tester', text: 'check-sf' } })
    let sfLine = ''
    for (let i = 0; i < 20 && !sfLine; i++) { sfLine = said5.find((s) => s.startsWith('SFCAR ')) ?? ''; if (!sfLine) await wait(100) }
    const [, sfSpeedStr, sfYawStr] = sfLine.split(' ')
    const sfSpeed = Number(sfSpeedStr), sfYaw = Number(sfYawStr)
    check(Number.isFinite(sfSpeed) && Math.abs(sfSpeed) < 3 && Math.abs(sfYaw - 1.5) < 0.35, `released-world async world.thing applies yaw and queued tuning once alive (${sfLine})`)

    // Verify made ownership was recorded so like:null removes the car cleanly.
    echoes5.length = 0
    await ask5({ seat: { op: 'say', by: 'sf-tester', text: 'remove-sf' } })
    let sfGone = null
    for (let i = 0; i < 30 && !sfGone; i++) { sfGone = echoes5.find((e) => e.gone === 'sfrule-sfcar'); if (!sfGone) await wait(100) }
    check(!!sfGone, `released-world async world.thing records ownership so like:null removes it (gone=${sfGone?.gone ?? 'none'})`)
  } finally {
    await w5.terminate()
    rmSync(relDir, { recursive: true, force: true })
  }
}

if (failures.length) {
  console.error(`\nhost-timing FAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('\nhost-timing: all checks passed')
