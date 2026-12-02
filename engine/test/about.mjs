// Getting about (#218, for #264): a body the world moves goes round what is in its way, follows someone, keeps
// away from someone, and a rule hears when a person comes near an actor or into a place it marked. The real server
// and world process, a seat for the person, and a rule that is no game (a porter and a shy cat on a street).
//
//   node test/about.mjs [--out directory]
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { about } from '../about.mjs'
import { arg, chrome, serve, still } from './kit.mjs'

const out = arg('out', '')
if (out) mkdirSync(out, { recursive: true })
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// ── Unit checks for about.mjs (#400 items 2, 3, 5, 6, 7, 8 & #410 item 18) ──
{
  // Helper: flat floor at y = 0 (standing feet at y = 1) with an optional solid predicate.
  const makeWorld = (solid = () => false, extra = {}) => {
    const folk = new Map()
    const heard = []
    const kind = (x, y, z) => {
      const rx = Math.round(x), ry = Math.round(y), rz = Math.round(z)
      if (solid(rx, ry, rz)) return 1
      return ry <= 0 ? 1 : 0
    }
    const footing = (x, y, z) => {
      const rx = Math.round(x), ry = Math.round(y), rz = Math.round(z)
      for (let dy = 2; dy >= -2; dy--) {
        const f = ry + dy
        if (kind(rx, f - 1, rz) && !kind(rx, f, rz) && !kind(rx, f + 1, rz) && !kind(rx, f + 17, rz)) {
          let ok = true
          for (let k = 0; k < 18 && ok; k++) if (kind(rx, f + k, rz)) ok = false
          if (ok) return f
        }
      }
      return null
    }
    const ab = about({
      folk, footing, kind, tall: 18, pace: 15,
      say: () => 'wall in the way',
      hear: (rule, ev, e) => heard.push({ rule, ev, e }),
      ...extra,
    })
    return { folk, heard, kind, footing, ab }
  }

  // 1. #400 item 5: 1-cell-thick wall must not be stepped through (stride <= 1).
  {
    const { folk, ab } = makeWorld((x, y) => x === 10 && y >= 1 && y <= 25)
    const p = { by: 'a', name: 'A', at: [9.2, 1, 0], yaw: 0, goal: [20, 0], stopped: '', down: 0 }
    folk.set('a', p)
    ab.step(p, 1000, 1, 0.1)
    check(p.at[0] < 10, `1-cell wall blocks ordinary walk step (x=${p.at[0].toFixed(2)})`)
  }

  // 2. #400 item 2: WASM nav path refused by live stand() falls back to JS way() / noWay after 2 refusals.
  {
    const mem = new WebAssembly.Memory({ initial: 1 })
    let wasmCalls = 0
    const core = {
      memory: mem,
      nav_path_ptr: () => 0,
      nav_path_len: () => 2,
      nav_find_path: () => {
        wasmCalls++
        const f32 = new Float32Array(mem.buffer, 0, 8)
        f32.set([5, 1, 0, 0, 15, 1, 0, 0])
        return 2
      },
    }
    // Completely sealed wall at x = 6 surrounding goal at [15, 0]
    const { folk, ab } = makeWorld((x, y) => x === 6 && y >= 1 && y <= 40, { core })
    const p = { by: 'a', name: 'A', at: [4.8, 1, 0], yaw: 0, goal: [15, 0], stopped: '', down: 0 }
    folk.set('a', p)
    for (let t = 1; t <= 12 && p.goal; t++) ab.step(p, 1000 + t * 100, t, 0.1)
    check(!p.goal && !!p.noWay && wasmCalls <= 3, `refused WASM nav path falls back to JS way()/noWay instead of looping (goal=${p.goal}, wasmCalls=${wasmCalls})`)
  }

  // 3. #400 item 3: wasmWay allows gradual MOVE_WALK (0) climb > HANDS+1, rejects MOVE_VAULT (1) > HANDS+1.
  {
    const mem = new WebAssembly.Memory({ initial: 1 })
    let kindOut = 0
    const core = {
      memory: mem,
      feet_at: (x) => (x === 60 ? 26 : 1),
      nav_path_ptr: () => 0,
      nav_path_len: () => 2,
      nav_find_path: () => {
        const f32 = new Float32Array(mem.buffer, 0, 8)
        f32.set([5, 1, 0, 0, 60, 26, 0, kindOut])
        return 2
      },
    }
    // Wall at x = 6 triggers path search; slope at [60, 0] stands at y = 26.
    const { folk, ab } = makeWorld((x, y) => (x === 6 && y >= 1 && y <= 40) || (x === 60 && y <= 25), { core })
    const p1 = { by: 'a', name: 'A', at: [5, 1, 0], yaw: 0, goal: [60, 0], stopped: '', down: 0 }
    folk.set('a', p1)
    kindOut = 0
    ab.step(p1, 1000, 1, 0.1)
    const walkAccepted = !!p1.path && ab.stats.wasmWays === 1
    const p2 = { by: 'b', name: 'B', at: [5, 1, 20], yaw: 0, goal: [60, 20], stopped: '', down: 0 }
    folk.set('b', p2)
    kindOut = 1
    ab.step(p2, 1100, 2, 0.1)
    const vaultRejected = ab.stats.wasmWays === 1
    check(walkAccepted && vaultRejected, `wasmWay accepts MOVE_WALK slope rise > HANDS+1 and rejects MOVE_VAULT rise > HANDS+1 (walk=${walkAccepted}, vaultRejected=${vaultRejected})`)
  }

  // 4. #400 item 6 & 8: prepareTick sets CROWD_FLAG_IGNORE_WORLD for MOVE_VAULT waypoints; RVO branch cannot jump through 1-cell wall.
  {
    const mem = new WebAssembly.Memory({ initial: 2 })
    const cap = 8
    const flagsSeen = []
    const core = {
      memory: mem,
      crowd_capacity: () => cap,
      crowd_agents_ptr: () => 256,
      crowd_step: (total) => {
        const soa = new Float32Array(mem.buffer, 256, cap * 10)
        flagsSeen.length = 0
        for (let i = 0; i < total; i++) {
          flagsSeen.push(soa[9 * cap + i])
          // Propose a 4-cell jump across the wall at x = 12 for actor 0.
          soa[0 * cap + i] += 4
          soa[3 * cap + i] = 40
        }
      },
    }
    const { folk, ab } = makeWorld((x, y) => x === 12 && y >= 1 && y <= 25, { core })
    const wpVault = [25, 0]; wpVault.move = 1
    const a = { by: 'a', name: 'A', at: [10, 1, 0], yaw: 0, goal: [25, 0], path: [wpVault], stopped: '', down: 0, pace: 40 }
    const b = { by: 'b', name: 'B', at: [10, 1, 20], yaw: 0, goal: [25, 20], stopped: '', down: 0, pace: 40 }
    folk.set('a', a); folk.set('b', b)
    ab.step(a, 1000, 1, 0.1)
    check(flagsSeen[0] === 4 && flagsSeen[1] === 0, `prepareTick sets CROWD_FLAG_IGNORE_WORLD on vault waypoint only (flags=${JSON.stringify(flagsSeen)})`)
    check(a.at[0] < 12, `RVO plan marching rejects 4-cell jump across 1-cell wall (x=${a.at[0].toFixed(2)})`)
  }

  // 5. #400 item 7: p.noWay uses sim clock, not wall clock.
  {
    let sim = 10_000
    const { folk, ab } = makeWorld((x, y) => x === 6 && y >= 1 && y <= 40, { clock: () => sim })
    const p = { by: 'a', name: 'A', at: [5, 1, 0], yaw: 0, goal: [15, 0], stopped: '', down: 0 }
    folk.set('a', p)
    ab.step(p, 1000, 1, 0.1)
    check(!!p.noWay && p.noWay.until === sim + 3000, `p.noWay deadline is on sim clock (${p.noWay?.until})`)
    // Wall clock jumps +20s, sim clock advances only +500ms -> noWay still holds without running JS way() again.
    const waysBefore = ab.stats.none
    p.goal = [15, 0]; sim += 500
    ab.step(p, 21_000, 2, 0.1)
    check(!p.goal && ab.stats.none === waysBefore, `p.noWay still active on sim clock when wall clock jumped`)
  }

  // 6. #400 item 8 & #410 item 18: pace 0 returns false, riding returns false, leap landing checks carved floor, nearness checks height.
  {
    let carved = false
    const { folk, heard, ab } = makeWorld((x, y, z) => false, {})
    const pZero = { by: 'z', name: 'Zero', at: [0, 1, 0], yaw: 0, goal: [20, 0], pace: 0, stopped: '', down: 0 }
    const pRide = { by: 'r', name: 'Rider', at: [0, 1, 10], yaw: 0, goal: [20, 10], riding: 'kart-1', stopped: '', down: 0 }
    folk.set('z', pZero); folk.set('r', pRide)
    check(ab.step(pZero, 1000, 1, 0.1) === false, 'pace: 0 actor returns false instead of broadcasting at 10 Hz')
    check(ab.step(pRide, 1000, 1, 0.1) === false && pRide.at[0] === 0, 'riding actor is skipped by about.step')

    // Leap landing onto carved floor triggers falls.
    const folk2 = new Map()
    const ab2 = about({
      folk: folk2,
      footing: () => null,
      kind: (x, y) => (carved && Math.round(x) === 10 && Math.round(y) === 0 ? 0 : Math.round(y) <= -20 ? 1 : Math.round(y) <= 0 ? 1 : 0),
      tall: 18, pace: 15, say: () => '', hear: () => {},
    })
    const jumper = { by: 'j', name: 'Jumper', at: [0, 1, 0], yaw: 0, goal: [10, 0], leap: { from: [0, 1, 0], to: [10, 1, 0], t: 0.25, long: 0.3, high: 4 }, aloft: true, stopped: '', down: 0 }
    folk2.set('j', jumper)
    carved = true
    ab2.step(jumper, 1000, 1, 0.1)
    check(!jumper.leap && !!jumper.falls && jumper.aloft === true, `leap landing on carved floor starts falling instead of floating (falls=${JSON.stringify(jumper.falls)})`)

    // Actor reach checks 3D height (flyer 100 cells overhead is not near).
    const nearW = makeWorld()
    const actor = { by: 'r1/guard', short: 'guard', rule: 'r1', name: 'Guard', at: [0, 1, 0], reach: 30 }
    const flyer = { by: 'page1', name: 'Flyer', at: [0, 100, 0] }
    nearW.folk.set(actor.by, actor); nearW.folk.set(flyer.by, flyer)
    nearW.ab.nearness()
    check(nearW.heard.length === 0, `actor reach ignores player 100 cells overhead (heard=${nearW.heard.length})`)
    flyer.at = [0, 5, 0]
    nearW.ab.nearness()
    check(nearW.heard.length === 1 && nearW.heard[0].e.actor === 'guard', `actor reach fires when player is at same height (heard=${nearW.heard.length})`)
  }
}

const file = join(mkdtempSync(join(tmpdir(), 'engine-about-')), 'world.log')
let server = await serve('/dev/null', ['--world', file])
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const send = async (path, init) => { for (;;) { const r = await fetch(`${server.url}/world/${path}`, init); if (r.status === 429) { await wait(400); continue } return r.ok ? r.json() : { refused: r.status, why: await r.text() } } }
const post = (path, body) => send(path, { method: 'POST', body: JSON.stringify(body) })
const until = async (what, ask, ms = 10_000) => { for (const began = Date.now(); Date.now() - began < ms; await wait(150)) { const v = await ask(); if (v) return v } throw new Error(`never: ${what}`) }
const how = async (id) => (await send('rules')).find((r) => r.id === id)
const around = () => send('around?by=wren&within=1200')
const person = async (name) => (await around()).people.find((p) => p.name === name)
const heard = async (match) => (await around()).heard.map((h) => h.text).find((t) => match.test(t))
const say = (text) => post('say', { by: 'wren', text })
const walk = async (to) => { await post('walk', { by: 'wren', to }); await until('wren arrives', async () => { const me = (await send('me?by=wren')).you; return !me.walking }, 30_000) }

const STREET = `
on('start', (world) => {
  if (!world.people.some((p) => p.mine)) {
    world.actor('porter', { name: 'Porter', at: [854, 4012], reach: 40, look: { coat: '#5a2a2a', wear: ['uniform', 'cap #5a2a2a'] } })
    world.actor('cat', { name: 'A shy one', at: [760, 4010], look: { tall: 0.8, coat: '#3a3128' } })
  }
  world.mark('door', { at: [700, 4008], within: 25 })
})
on('near', (world, e) => {
  if (e.actor === 'porter') world.actor('porter', { say: (e.left ? 'Goodbye, ' : 'Good day, ') + e.name + '.', move: e.left ? null : 'wave' })
  if (e.place) world.actor('porter', { say: e.name + (e.left ? ' has left the ' : ' is at the ') + e.place })
})
on('said', (world, e) => {
  if (/across/i.test(e.text)) world.actor('porter', { to: [854, 4122] })
  if (/into the house/i.test(e.text)) world.actor('porter', { to: [854, 3960] })
  if (/come with me/i.test(e.text)) world.actor('porter', { follow: e.by, keep: 20, pace: 22 })
  if (/stay/i.test(e.text)) world.actor('porter', { follow: null })
  if (/mark this/i.test(e.text)) world.mark('spot', { at: e.at, within: 20 })
  if (/shoo/i.test(e.text)) world.actor('cat', { flee: e.by, keep: 120, pace: 30 })
  if (/after the moon/i.test(e.text)) world.actor('porter', { follow: 'the-moon' })
  if (/what stopped/i.test(e.text)) { const p = world.people.find((p) => p.mine && p.id === 'porter'); world.actor('porter', { say: p.stopped ? 'Stopped: ' + p.stopped : 'Nothing stopped me.' }) }
})`
let browser
try {
  // The page first (it may wait its turn on the GPU for minutes), then the person: a seat nobody asks anything of goes after three.
  const page = out ? await (async () => { browser = await chrome(); const p = await (await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })).newPage(); await p.goto(`${server.url}/city?fly=0&shared=1&fire=0&scale=0.6&hour=10.5&people=0&name=iris`); await p.waitForFunction(() => globalThis.engine, null, { timeout: 90_000 }); await p.evaluate(() => { const e = globalThis.engine; Object.assign(e.pose, { x: 88.5, y: e.ground(88.5, 409) + 14, z: 413.5, yaw: -0.25, pitch: -0.95 }) }); await still(p); return p })() : null
  await post('join', { by: 'wren', at: [700, 4070] })
  await post('ask', { by: 'tester', rule: { id: 'street', name: 'A porter and a shy cat', source: STREET } })
  await until('they are there', async () => (await how('street'))?.actors === 2)

  // Across the street: a parked car lies on the straight line (it stopped a model on November 12).
  const before = await person('Porter')
  await say('Porter, take this across the street')
  const shots = []
  if (page) for (let i = 0; i < 6; i++) { await wait(1400); shots.push(await page.screenshot({ path: join(out, `about-across-${i}.png`) })) }
  const across = await until('the porter is across', async () => { const p = await person('Porter'); return p && p.doing === 'standing' && Math.hypot(p.at[0] - 854, p.at[2] - 4122) < 8 ? p : null }, 30_000)
  await say('what stopped you?')
  check(await until('it answers', () => heard(/^Nothing stopped me\.$/)), `told to cross where a parked car is in the way, the porter goes round it and arrives (${before.at} to ${across.at})`)

  // Into a house: there is no way, it says what is in the way, and the world goes on answering meanwhile.
  await say('now go into the house')
  let slowest = 0
  const stopped = await until('it gives up', async () => { const t = performance.now(); await send('at?x=700&y=160&z=4070'); slowest = Math.max(slowest, performance.now() - t); await say('what stopped you?'); return heard(/^Stopped: /) }, 40_000)
  check(/in the way/.test(stopped) && slowest < 600, `sent into a house it gets as near as it can and says why (${stopped.slice(9, 70)}...); the world answered a question within ${Math.round(slowest)} ms throughout`)

  // Near: a person comes within the porter's reach, and goes; and into a marked place.
  const porter = await person('Porter')
  await walk([porter.at[0] + 30, porter.at[2] + 10])
  check(await until('greeted', () => heard(/^Good day, wren\.$/)), 'a person who comes within an actor\'s reach is told of to its rule (near), once')
  await say('come with me')
  await walk([760, 4070])
  const beside = await until('the porter has come along', async () => { const p = await person('Porter'); return p && p.far < 32 && p.doing === 'standing' ? p : null }, 30_000)
  check(beside.far >= 14 && beside.far < 32, `told to follow, it comes along and stops ${beside.far} cells off (it was to keep 20)`)
  const greetings = (await around()).heard.filter((h) => /^Good day, wren\.$/.test(h.text)).length
  check(greetings === 1, `walking beside someone who stays within reach, the rule heard near once, not every tick (${greetings})`)
  await say('stay here')
  await walk([760, 4060])
  await walk([700, 4012])
  check(await until('goodbye', () => heard(/^Goodbye, wren\.$/)) && await until('at the door', () => heard(/^wren is at the door$/)), 'going out of reach is told (left), and so is coming into a place the rule marked')

  // Keeping away.
  const cat = await person('A shy one')
  await say('shoo')
  await walk([cat.at[0] - 30, 4012])
  const fled = await until('the shy one keeps away', async () => { const p = await person('A shy one'); return p && p.far > 105 && p.doing === 'standing' ? p : null }, 30_000)
  check(fled.far > 105, `told to keep away, the shy one was ${cat.far} cells off, was walked up to, and is ${fled.far} cells off again`)
  await say('go after the moon')
  await until('the rule is told nobody is called that', async () => /nobody called "the-moon"/.test((await how('street'))?.error ?? ''))
  check(true, 'following someone who is not there is refused, and says so')
  // A place marked while the world ran is marked still when it is started again (the rule's start does not mark it).
  const spot = (await send('me?by=wren')).you.at
  await say('mark this spot')
  await until('told of the spot', () => heard(/^wren is at the spot$/))
  await wait(2600)
  server.stop()
  await wait(400)
  server = await serve('/dev/null', ['--world', file])
  await post('join', { by: 'wren', at: [spot[0] + 80, spot[2]] })
  await until('the rule is back', async () => (await how('street'))?.actors === 2)
  await walk([spot[0], spot[2]])
  check(await until('at the spot again', () => heard(/^wren is at the spot$/)), 'started again, the world has the place the rule marked: walking into it is told')
} catch (e) {
  failures.push(String(e.stack ?? e))
}
await browser?.close().catch(() => {})
server.stop()
if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('about: ok')
process.exit(0)
