// When a driver's axes go to a world on a server (#2387): never more than its door takes, letting go at once and again
// until it is taken, a roll or a jump once, and nothing of a car that was left. In Node, on a clock of its own, against
// a door that counts as engine/door.mjs does, with its answers 150 ms away.
//
//   node ../kits/test/drive-pace.mjs
import { readFileSync } from 'node:fs'
import { createDrivePace } from '../vehicles/living/drive-pace.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const LIMITS = /const LIMITS = \{ asks: (\d+),.*? here: \d+, act: \d+, drive: (\d+),/.exec(readFileSync(new URL('../../engine/door.mjs', import.meta.url), 'utf8'))
check(LIMITS !== null, "the door's own limits are read from engine/door.mjs")
const ASKS = Number(LIMITS?.[1]), DRIVES = Number(LIMITS?.[2]), RTT = 150, FRAME = 1000 / 60

/** A page that drives and says where it is ten times a second, and the door it goes through. `refuse(told, count)` answers some itself (a status, or null for never). */
function drive(refuse = () => undefined) {
  const pace = createDrivePace(), sent = [], answers = [], pools = { asks: ASKS, drive: DRIVES }
  let now = 0, here = 0, hereRefused = 0, filled = 0
  const take = (...names) => {
    for (const k in pools) pools[k] = Math.min(k === 'asks' ? ASKS : DRIVES, pools[k] + (now - filled) / 1000 * (k === 'asks' ? ASKS : DRIVES))
    filled = now
    return names.every((k) => (pools[k] < 1 ? false : (pools[k]--, true)))
  }
  const me = {
    pace, sent,
    get now() { return now },
    get hereRefused() { return hereRefused },
    refused: () => sent.filter((s) => s.status === 429).length,
    /** One frame: what the driver wants of `car`, or null on foot. */
    frame(want, once, car = 1) {
      now += FRAME
      for (let i = answers.length; i--;) if (answers[i].at <= now) { const [a] = answers.splice(i, 1); pace.answered(now, a.n, a.status) }
      if (now - here >= 100) { here = now; if (!take('asks')) hereRefused++ }
      if (!want) return null
      const told = pace.step(now, car, want.go ?? 0, want.turn ?? 0, want.rise ?? 0, false, once)
      if (!told) return null
      const said = refuse(told, sent.length), status = said !== undefined ? said : take('asks', 'drive') ? 202 : 429
      sent.push({ ...told, car, at: now, status })
      if (status !== null) answers.push({ at: now + RTT, n: told.n, status })
      return told
    },
    frames(ms, want, once) { for (const end = now + ms; now < end;) me.frame(typeof want === 'function' ? want(now + FRAME) : want, once) },
  }
  return me
}
const sweep = (t) => ({ go: 1, turn: Math.sin(t / 320) })

console.log('1. a stick that never stands still')
{
  const p = drive()
  p.frame(sweep(0))
  check(p.sent.length === 1, 'the first change goes at once')
  p.frames(10_000, sweep)
  const rate = p.sent.length / 10
  check(p.refused() === 0 && p.hereRefused === 0, `ten seconds at 60 Hz: ${p.refused()} drive and ${p.hereRefused} position requests refused`)
  check(rate > 7 && rate <= 10, `${rate.toFixed(1)} a second go out, under the door's ${DRIVES}`)
  const late = Math.max(...p.sent.slice(1).map((s) => Math.abs(s.turn - sweep(s.at).turn)))
  check(late === 0, 'each says where the stick is then, none where it was')
  const before = p.sent.length
  const told = p.frame({})
  check(told?.go === 0 && told?.turn === 0, 'let go, that goes in the same frame')
  p.frames(3000, {})
  check(p.sent.length === before + 1, 'and once taken it is not said again')
}

console.log('2. pedals and wheel thrown about on every frame')
{
  const p = drive()
  let i = 0
  p.frames(10_000, () => (i++ % 2 ? { go: 1, turn: 1 } : { go: -1, turn: -1 }))
  check(p.refused() === 0 && p.hereRefused === 0, `ten seconds of it: ${p.sent.length} sent, ${p.refused()} drive and ${p.hereRefused} position requests refused`)
  p.frames(110, {})
  check(p.sent.at(-1).go === 0, 'let go straight after, it is out within a tenth of a second')
  const q = drive()
  q.frame({ go: 1 }); q.frame({ go: 1 })
  check(q.frame({ go: -1 })?.go === -1, 'full throttle to brake does not wait its turn')
}

console.log('3. a release the server does not take')
{
  const p = drive((told, i) => (told.go === 0 && i < 4 ? 429 : undefined))
  p.frame({ go: 1 }); p.frames(60, { go: 1 })
  p.frames(3000, {})
  const zeros = p.sent.filter((s) => s.go === 0), taken = zeros.findIndex((s) => s.status === 202)
  check(taken > 0 && zeros.length === taken + 1, `refused ${taken} times it is said again until it is taken, and then no more (${zeros.map((s) => s.status)})`)
  const gap = Math.max(...zeros.slice(1).map((s, i) => s.at - zeros[i].at))
  check(gap <= RTT + 150, `each time soon after the refusal is heard (${gap.toFixed(0)} ms apart, ${RTT} of it the way there and back)`)
  const lost = drive((told, i) => (told.go === 0 && i < 2 ? null : undefined))
  lost.frame({ go: 1 }); lost.frames(3000, {})
  check(lost.sent.map((s) => s.status).join() === '202,,202', `lost with no answer, it is said again (${lost.sent.map((s) => s.status ?? 'lost')})`)
  const again = drive((told) => (told.go === 0 ? 429 : undefined))
  again.frame({ go: 1 }); again.frame({}); again.frame({ go: 0.9 })
  again.frames(2000, { go: 0.9 })
  check(again.sent.filter((s) => s.go === 0).length === 1, 'back on the throttle before the refusal is heard, the release is not said again')
}

console.log('4. a roll, a jump')
{
  const p = drive()
  p.frames(1000, sweep)
  const told = p.frame(sweep(p.now), 'jump')
  check(told?.once === 'jump', 'goes in the frame it is asked for')
  p.frame(sweep(p.now), 'roll')
  p.frames(3000, sweep)
  check(p.sent.filter((s) => s.once).map((s) => s.once).join() === 'jump,roll', 'two asked for in two frames are two, in order, each once')
  const refused = drive((t, i) => (t.once && i < 3 ? 429 : undefined))
  refused.frame({ go: 1 }); refused.frame({ go: 1 }, 'jump'); refused.frames(3000, { go: 1 })
  const shots = refused.sent.filter((s) => s.once).map((s) => s.status)
  check(shots.filter((s) => s === 202).length === 1 && shots.at(-1) === 202, `one the door refused was not done, and is asked again until it is, once (${shots})`)
  const lost = drive((t) => (t.once ? null : undefined))
  lost.frame({ go: 1 }, 'jump'); lost.frames(3000, { go: 1 })
  check(lost.sent.filter((s) => s.once).length === 1, 'one never heard of may have been done, and is not repeated')
}

console.log('5. out of the car')
{
  const p = drive((told, i) => (i >= 1 ? 429 : undefined))
  p.frame({ go: 1 }); p.frame({ go: 1 }, 'jump'); p.frame({})
  p.pace.forget()
  const before = p.sent.length
  p.frames(2000, null)
  check(p.sent.length === before, 'nothing more goes to it, though its last words were refused')
  const back = p.frame({ go: 0.2 })
  check(back?.go === 0.2 && !back.once, 'got into again, it is told what is wanted now and no old jump')
  const q = drive((told, i) => (i === 0 ? 429 : undefined))
  q.frame({ go: 1 }, 'jump', 1)
  const next = []
  for (let i = 0; i < 120; i++) { const t = q.frame({}, undefined, 2); if (t) next.push(t) }
  check(next.length === 1 && next[0].go === 0 && !next[0].once, 'straight into another car, that one hears nothing meant for the first')
}

// 6. The same through the page's own vehicles (living()), the solver and the screen stood in for: that a car driven in a
// world on a server keeps the pace, and one in a world of the page's own does not wait for it.
console.log('6. a stick swept at 60 Hz, in a world on a server and in one of its own')
{
  const element = () => ({
    hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '', firstChild: { data: '' },
    style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    append() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, checkVisibility: () => true,
    querySelector: () => element(), querySelectorAll: () => Array.from({ length: 12 }, element),
  })
  globalThis.document = { documentElement: element(), head: element(), body: element(), createElement: element, getElementById: () => null, querySelector: () => null, addEventListener() {}, removeEventListener() {}, hidden: false }
  globalThis.window = globalThis
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.addEventListener = () => {}
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
  const { car } = await import('../../engine/page/living.ts'), { living } = await import('../vehicles/living/controller.ts')
  const none = { edits: [], born: [], broke: [], moves: [], gone: [], live: [], struck: [], dust: [], bursts: [], figures: [], poses: [] }
  const neutral = () => ({ go: 0, turn: 0, handbrake: 0, boost: 0 }), swept = (t) => ({ ...neutral(), go: 1, turn: 0.6 * Math.sin(t / 320) })
  const real = performance.now
  let now = 0
  performance.now = () => now
  try {
    for (const shared of [true, false]) {
      const told = [], sent = [], pieces = new Map()
      let refuse = false, on = false
      const world = { ride: (ref, on) => { told.push({ on }); return Promise.resolve('ok') }, drive: (ref, go, turn, rise, once) => { told.push({ go, turn, rise, once }); return Promise.resolve(refuse ? 429 : 202) }, onliving: null, fetch: () => Promise.reject(new Error('no')), base: '' }
      const input = { driveAxes: null, held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, movementBlocked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' }
      const alive = living({
        body: () => null, kind: (x, y) => (y < 156 ? 6 : 0), send: (ask) => sent.push(ask), wake() {}, piece: (id) => pieces.get(id), reported: () => undefined, input, ground: () => 15.6,
        look: (kinds, size) => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { id: 0, cells: 1, low: [0, 0, 0], size: [...size], com: [0, 0, 0], faces: new Uint32Array(0) }, destroy() {} }),
        hud: { panel: element, cue: () => ({ remove() {} }), card() {}, notice() {} }, pose: { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 },
        // (There only once the car is: a thing is spawned as one alone.)
        get world() { return on ? world : null },
      })
      const making = car([760, 156, 4074]), com = making.size.map((v) => v / 2), made = alive.spawn(making)
      pieces.set(1, { pos: [770, 162, 4079], rot: [0, 0, 0, 1], cell: 1, born: { id: 1, cells: 1, low: [...making.low], size: [...making.size], com, faces: new Uint32Array(0) }, destroy() {} })
      alive.heard({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, spawned: 1 }, none)
      const thing = await made
      thing.ref ??= 'car-1'
      on = shared
      const run = async (frames, axes) => { for (let i = 0; i < frames; i++) { now += FRAME; input.driveAxes = axes(now); alive.frame(1 / 60); await new Promise(setImmediate) } }
      alive.mount(thing)
      await run(6, swept)
      told.length = sent.length = 0
      await run(300, swept)
      if (!shared) {
        const n = sent.filter((ask) => ask.drive).length
        check(n >= 295 && !told.length, `a world of its own is told on every frame (${n} in 300)`)
        continue
      }
      check(told.length >= 35 && told.length <= 50 && told.every((t) => t.go === 1 && !t.once), `a server is told ${told.length / 5} times a second (its door takes ${DRIVES})`)
      refuse = true; told.length = 0
      await run(1, neutral)
      check(told.length === 1 && told[0].go === 0, 'let go, that goes in the same frame')
      await run(20, neutral)
      refuse = false
      await run(120, neutral)
      check(told.length >= 2 && told.length <= 5 && told.every((t) => t.go === 0 && t.turn === 0), `refused, it is said until it is taken and no longer (${told.length} times)`)
      refuse = true
      await run(6, swept)
      told.length = 0
      alive.mount(null)
      await run(120, neutral)
      check(told.length === 2 && told[0].go === 0 && told[1].on === false, `out of it: told to stop, the seat given up, and nothing after (${JSON.stringify(told)})`)
    }
  } finally { performance.now = real }
}

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('all good')
process.exit(0)
