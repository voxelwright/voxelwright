// The streetfaces smoother's watchdog and the places.json fetch, on a phone's opening zoom (#1706). A real iPhone report
// had `streetfaces worker said nothing for 32208 ms` and `20552 ms` (worker_lost x2) and a `places.json: fetch timeout`
// error while the page's own thread was held 7 to 9 s at a time: a check ran late with the worker's answers still queued
// behind it. Driven in Node under a fake clock and a fake worker, with no GPU and no browser:
//
//   1. The report itself: a worker made, the page's thread held 8 s at a time between checks that all come on time.
//   2. A check held 32 s by the page's thread does not give up a worker that answers once the thread is free.
//   3. A worker silent while the page listens is still given up at 20 s.
//   4. A worker silent under a page that keeps stalling is still given up, on the time the page listened.
//   5. A tab put away and brought back is not a silent worker.
//   6. places.json: a fetch that times out or fails and is asked again is a warning; only the last miss is an error.
//
//   node games/voxels-world/test/smoother-watchdog.mjs
import { createSmoother } from '../places/sf/main/smoother.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// ── a clock this check holds: `stall` is the page's thread held, `step` is it free ──
const real = { now: performance.now.bind(performance), setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }
const clock = { t: 1000, timers: new Map(), next: 1 }
const runDue = () => {
  for (;;) {
    let first = null
    for (const [id, tm] of clock.timers) if (tm.at <= clock.t && (!first || tm.at < first[1].at)) first = [id, tm]
    if (!first) return
    clock.timers.delete(first[0])
    first[1].fn()
  }
}
const fake = {
  setTimeout: (fn, ms = 0) => { const id = clock.next++; clock.timers.set(id, { at: clock.t + Math.max(0, ms), fn }); return id },
  clearTimeout: (id) => { clock.timers.delete(id) },
}
const install = () => { performance.now = () => clock.t; globalThis.setTimeout = fake.setTimeout; globalThis.clearTimeout = fake.clearTimeout }
const restore = () => { performance.now = real.now; globalThis.setTimeout = real.setTimeout; globalThis.clearTimeout = real.clearTimeout }
/** The page's thread is free: time passes in 250 ms steps, every timer runs when it is due. */
const step = (ms) => { for (let left = ms; left > 0; left -= 250) { clock.t += Math.min(250, left); runDue() } }
/** The page's thread is held: time passes, and every timer that was due runs only after, late. */
const stall = (ms) => { clock.t += ms; runDue() }

// ── a smoother over a fake worker ──
const visibility = []
const doc = { hidden: false, addEventListener: (type, fn) => { if (type === 'visibilitychange') visibility.push(fn) } }
const rig = () => {
  visibility.length = 0
  const posted = []
  const state = { heard: clock.t, live: true, ended: 0 }
  const fakeLent = () => ({
    get: () => ({ postMessage: (m) => { state.live = true; posted.push(m) } }),
    rest() {},
    end() { state.live = false; state.ended++ },
    fail() { state.live = false },
    quiet: () => (state.live ? clock.t - state.heard : 0),
    get live() { return state.live },
  })
  const smoother = createSmoother({ lent: fakeLent, sharedLent: fakeLent, refit() {}, fineCarSpec: {}, adoptFineCarLook() {} })
  /** The worker speaks: what it posted reaches the page, and its quiet starts again. */
  const answer = (key) => { state.heard = clock.t; smoother.heardSmoothNow({ data: { key, faces: new Uint32Array(2), filled: 1 } }) }
  return { smoother, posted, answer }
}
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
/** Watches an ask's outcome without waiting for it. */
const watch = (p) => { const o = { done: false, ok: false, err: '' }; p.then(() => { o.done = true; o.ok = true }, (e) => { o.done = true; o.err = String(e?.message ?? e) }); return o }

globalThis.document = doc
try {
  install()

  console.log('1. the page\'s thread is held 8 s at a time, every check on time (the report)')
  {
    const { smoother, posted, answer } = rig()
    const out = watch(smoother.askSmoother({ raw: 1 }, 15_000))
    // Each round the thread is held 8 s, then free for 1 s: the checks are set for later than the holds and run on time.
    for (let i = 0; i < 5; i++) { stall(8_000); await settle(); step(1_000); await settle() }
    check(smoother.losses === 0 && !out.done, `45 s with the worker quiet but the page listening ~7 s of it: kept (losses ${smoother.losses}, "${smoother.lastReason}")`)
    answer(posted[0].key)
    await settle()
    check(out.ok, 'and its answer comes')
  }

  console.log('2. a check is held 32 s, the worker answered meanwhile')
  {
    const { smoother, posted, answer } = rig()
    const out = watch(smoother.askSmoother({ raw: 1 }, 10_000))
    stall(32_000)
    await settle()
    check(smoother.losses === 0 && !out.done, `a check that came 32 s late gives up nothing (losses ${smoother.losses}, ask ${out.done ? out.err || 'answered' : 'waiting'})`)
    step(500)
    answer(posted[0].key)
    await settle()
    check(out.ok && smoother.losses === 0, 'the answer that was queued behind the check is received')
  }

  console.log('3. a worker silent while the page listens is given up at 20 s')
  {
    const { smoother } = rig()
    const out = watch(smoother.askSmoother({ raw: 1 }, 10_000))
    step(19_000)
    await settle()
    check(smoother.losses === 0, `kept at 19 s (losses ${smoother.losses})`)
    step(3_000)
    await settle()
    check(smoother.losses === 1 && /said nothing for \d+ ms/.test(smoother.lastReason), `given up by 22 s (losses ${smoother.losses}, "${smoother.lastReason}")`)
    check(out.done && !out.ok, 'and its ask is failed, so it is asked again')
  }

  console.log('4. a silent worker under a page that keeps stalling is still given up')
  {
    const { smoother } = rig()
    watch(smoother.askSmoother({ raw: 1 }, 1_000))
    const t0 = clock.t
    while (smoother.losses === 0 && clock.t - t0 < 55_000) { stall(2_000); await settle(); step(2_000); await settle() }
    check(smoother.losses === 1 && /said nothing/.test(smoother.lastReason), `given up on the time the page listened, within 55 s (after ${Math.round((clock.t - t0) / 1000)} s: "${smoother.lastReason}")`)
  }

  console.log('5. a tab put away and brought back is not a silent worker')
  {
    const { smoother, posted, answer } = rig()
    const out = watch(smoother.askSmoother({ raw: 1 }, 10_000))
    doc.hidden = true
    step(5_000)
    stall(50_000)
    step(1_000)
    doc.hidden = false
    for (const fn of visibility) fn()
    step(500)
    await settle()
    check(smoother.losses === 0, `kept while hidden and just back (losses ${smoother.losses})`)
    answer(posted[0].key)
    await settle()
    check(out.ok, 'and it answers')
  }
} finally {
  restore()
  delete globalThis.document
}

// ── 6. places.json ──
console.log('6. places.json: a miss that is asked again is a warning, the last miss is the error')
{
  const origDoc = globalThis.document, origLoc = globalThis.location, origFetch = globalThis.fetch
  const origError = console.error, origWarn = console.warn
  const errors = [], warns = []
  const fileBody = new TextEncoder().encode('{"shops":[],"plazas":[]}')
  let fails = 0, hangs = 0, asked = 0
  globalThis.document = { documentElement: {}, head: {}, body: {}, createElement: () => ({ style: {} }), getElementById: () => null, addEventListener() {}, removeEventListener() {}, hidden: false }
  globalThis.location = new URL('http://localhost/city?bay=1')
  globalThis.fetch = async (url, init) => {
    const s = String(url)
    if (s.endsWith('places.json')) {
      asked++
      if (asked <= hangs) return new Promise((_, rej) => { init?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true }) })
      if (asked <= hangs + fails) return new Response('busy', { status: 503 })
      return new Response(fileBody, { status: 200 })
    }
    return new Response('', { status: 404 })
  }
  console.error = (...a) => { errors.push(a.join(' ')) }
  console.warn = (...a) => { warns.push(a.join(' ')) }
  try {
    const bay = await import(`../../../engine/page/bay.ts?watchdog=${Date.now()}`)
    bay.setFetchTimeout(80)
    hangs = 1; fails = 1
    const buf = await bay.placesData()
    check(buf instanceof ArrayBuffer && buf.byteLength === fileBody.length, `a fetch that times out, a 503, then the file: it is had (asked ${asked}, ${buf?.byteLength ?? 'null'} bytes)`)
    check(!errors.some((e) => e.includes('places.json')), `and no error was logged for the misses (${errors.filter((e) => e.includes('places.json')).length} errors, ${warns.filter((w) => w.includes('places.json')).length} warnings)`)
    bay.releasePlacesData()

    asked = 0; hangs = 1; fails = 99; errors.length = 0; warns.length = 0
    const none = await bay.placesData()
    const placesErrors = errors.filter((e) => e.includes('places.json'))
    check(none === null && asked === 3, `a timeout then two 503s: it is null after three asks (asked ${asked})`)
    check(placesErrors.length === 1 && placesErrors[0].includes('unavailable until loaded'), `and exactly one error, for the last miss (${placesErrors.length})`)
    asked = 0; hangs = 0; fails = 0
    const again = await bay.placesData()
    check(again instanceof ArrayBuffer, 'a failed load is not kept: the next ask loads it')
  } finally {
    console.error = origError; console.warn = origWarn
    globalThis.document = origDoc; globalThis.location = origLoc; globalThis.fetch = origFetch
  }
}

if (failures.length) { console.error(`\nFAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nsmoother-watchdog: ok')
process.exit(0)
