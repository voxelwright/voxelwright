// The page side of #330's frame-loop and worker fixes, run in the real page in Chrome. Nothing in the page is added
// for it: each case wraps the page's `Worker` before the page starts and drives the workers from outside, as a hung,
// slow or failing worker would.
//
//   1. Phone, a face worker that hangs: the shared `streetfaces` worker answers nothing. It is given up, the next ask
//      goes to a new worker (its faces come), and every face worker is ended once nothing is owed (F1).
//   2. Phone, a face worker that is slow: every answer comes 12 s late. A worker answering in turn is not hung, so it
//      is never ended while it owes an answer (F1: a 10 s timer once killed it, and the street with it).
//   3. A ragdoll that fails in the mover (`{ ragdoll: 0, failed }`, mover.ts) is a failure: the mover is replaced (M1).
//   5. A step in flight when the world is put back, then a fire lit more than the mover's patience later: the mover
//      is not taken for stalled (D2: an ignite set `ticking` and reset() left the old step's `tickSentAt`).
//   6. A step in flight while the page's thread stalls 3 s: the mover is not taken for stalled on the next frame (D6).
//   4. Last, a watcher that throws on 120 frames: the frame loop goes on, and the error is noted once (D17, F2).
//
// The street (street.ts) runs only in San Francisco, so the phone cases open a fast build of it (sf/build.mjs --fast).
//
//   node test/frame-worker-page.mjs [--dist <a built San Francisco folder>] [--desk-only]
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { plain } from '../player/serve.mjs'
import { arg, here, start } from './kit.mjs'

const dist = arg('dist', '') || join(tmpdir(), 'vw-frame-worker-page-dist')
if (!arg('dist', '') || !existsSync(join(dist, 'sf', 'index.html'))) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--fast', '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
const { url, page, check, finish } = await start()
const sf = await plain(dist, '127.0.0.1', 0)

/** Wraps `Worker` in the page: counts face workers made and ended, what each was asked and answered, and lets a check hang them, slow them or forge a mover's answer. */
const WRAP = () => {
  const Real = globalThis.Worker
  const t = globalThis.__workers = { faces: [], movers: [], hangFirstFace: false, faceDelayMs: 0, moverHold: false }
  globalThis.Worker = class extends Real {
    constructor(u, o) {
      super(u, o)
      const s = String(u)
      if (s.includes('streetfaces')) {
        const me = { n: t.faces.length, asked: [], answered: new Set(), ended: false, owedAtEnd: -1, hung: t.hangFirstFace && t.faces.length === 0 }
        t.faces.push(me)
        this.__face = me
        // Before any listener of the page's: a hung worker's answers never reach the page, a slow one's come late.
        super.addEventListener('message', (e) => {
          if (e.__late) { me.answered.add(e.data?.key); return }
          if (me.hung) { e.stopImmediatePropagation(); return }
          if (t.faceDelayMs > 0) {
            e.stopImmediatePropagation()
            const data = e.data
            setTimeout(() => { if (me.ended) return; const late = new MessageEvent('message', { data }); late.__late = true; this.dispatchEvent(late) }, t.faceDelayMs)
            return
          }
          me.answered.add(e.data?.key)
        })
      } else if (s.includes('/mover.ts')) {
        const me = { n: t.movers.length, age: 0, ended: false, ticks: 0, tickAt: 0, open: false, held: [] }
        t.movers.push(me)
        this.__mover = me
        globalThis.__moverWorker = this
        // Held, the mover's answers wait here: a step stays in flight for as long as a check likes.
        super.addEventListener('message', (e) => {
          if (e.__late || !t.moverHold) { me.open = false; return }
          e.stopImmediatePropagation()
          me.held.push(e.data)
        })
      }
    }
    postMessage(m, tr) {
      if (this.__face && m && m.key !== undefined) this.__face.asked.push({ key: m.key, what: Object.keys(m).filter((k) => k !== 'key')[0], at: performance.now() })
      if (this.__mover && m && typeof m.age === 'number') this.__mover.age = m.age
      if (this.__mover && m && m.tick !== undefined) { this.__mover.ticks++; this.__mover.tickAt = performance.now(); this.__mover.open = true }
      return super.postMessage(m, tr)
    }
    terminate() {
      const me = this.__face ?? this.__mover
      if (me && !me.ended) {
        me.ended = true
        if (this.__face) me.owedAtEnd = me.asked.filter((a) => !me.answered.has(a.key)).length
      }
      return super.terminate()
    }
  }
  /** Hands the newest mover an answer as if it had come from the worker. */
  globalThis.__releaseMover = () => {
    const w = globalThis.__moverWorker
    for (const data of w.__mover.held.splice(0)) { const ev = new MessageEvent('message', { data }); ev.__late = true; w.dispatchEvent(ev) }
  }
  globalThis.__forgeMover = (data) => {
    const w = globalThis.__moverWorker
    w.dispatchEvent(new MessageEvent('message', { data: { ...data, age: w.__mover.age } }))
  }
}

/** A page made with the wrapper in place and the given switches set, before the page's code runs. */
const wrapped = async (where, options, switches) => {
  const p = await page(options)
  await p.addInitScript(WRAP)
  await p.addInitScript((s) => Object.assign(globalThis.__workers, s), switches)
  await p.goto(where)
  await p.waitForFunction(() => globalThis.engine?.tiles, null, { timeout: 120_000 })
  return p
}
const PHONE = { size: [390, 844], dpr: 3, phone: true }
/** San Francisco on a phone, entered at once so that the street starts asking for its cars' faces. */
const phoneCity = async (switches) => {
  const p = await wrapped(`${sf.url}/sf/index.html?fire=0&rest=0&fault-injection=1`, PHONE, switches)
  await p.waitForFunction(() => globalThis.engine?.explore, null, { timeout: 120_000 })
  await p.evaluate(() => void globalThis.engine.explore.go())
  return p
}
const faceState = (p) => p.evaluate(() => {
  const t = globalThis.__workers, d = globalThis.engine.street?.debug
  return {
    device: globalThis.engine.tiles?.device,
    faces: t.faces.map((f) => ({ n: f.n, ended: f.ended, owedAtEnd: f.owedAtEnd, asked: f.asked.length, streetAsked: f.asked.filter((a) => typeof a.key === 'string').length, mainAsked: f.asked.filter((a) => typeof a.key === 'number').map((a) => a.what), answered: f.answered.size })),
    asking: d?.asking ?? -1,
    askedFaces: d ? d.faces.filter((f) => f.endsWith(':asked')).length : -1,
    madeFaces: d ? d.faces.filter((f) => f.endsWith(':made')).length : -1,
  }
})
const waitFor = async (p, test, ms, step = 500) => {
  const until = Date.now() + ms
  let s = await faceState(p)
  while (!test(s) && Date.now() < until) { await p.waitForTimeout(step); s = await faceState(p) }
  return s
}

/**
 * A thing with a fine look stood in the street ahead: its smooth faces are asked of the face worker (main/smoother.ts
 * `smoothen`), the shared `streetfaces` worker on a phone. The street itself no longer asks it at boot: every street car
 * is a sculpted mesh since the voxel cars went (#2239), so the cases bring their own asker.
 */
const fineThing = (p) => p.evaluate(async () => {
  const e = globalThis.engine, x = Math.round(e.pose.x * 10) + 60, z = Math.round(e.pose.z * 10) + 4
  const m = e.car([x - 21, Math.round(e.ground(x / 10, z / 10) * 10) + 5, z - 9])
  const size = [40, 20, 40], cells = new Uint16Array(size[0] * size[1] * size[2]), hue = 16 + Math.floor(Math.random() * 24) * 10
  for (let y = 0; y < size[1]; y++) for (let zz = 0; zz < size[2]; zz++) for (let xx = 0; xx < size[0]; xx++) {
    const dx = (xx - 19.5) / 19, dy = (y - 9.5) / 9.5, dz = (zz - 19.5) / 19
    if (dx * dx + dy * dy + dz * dz <= 1) cells[xx + size[0] * (zz + size[2] * y)] = 12 + 256 * hue
  }
  m.fine = [{ size, per: 4, low: [0, 0, 0], cells }]
  await e.alive.spawn(m)
})

const deskOnly = process.argv.includes('--desk-only')
try {
  // ── 1. A hung face worker on a phone ──
  if (!deskOnly) {
  console.log('1. phone: the shared face worker hangs')
  {
    const p = await phoneCity({ hangFirstFace: true })
    await fineThing(p)
    const s0 = await waitFor(p, (s) => s.faces[0]?.mainAsked.length > 0, 90_000)
    check(s0.device === 'phone', `the page is on the phone tier (${s0.device})`)
    check(s0.faces[0]?.mainAsked.length > 0, `the page asked the hung worker for a fine look's faces (${s0.faces[0]?.mainAsked.join('+') || 'none'})`)
    const s1 = await waitFor(p, (s) => s.faces[0]?.ended, 60_000)
    check(!!s1.faces[0]?.ended, `the hung worker was ended (${s1.faces.length} made)`)
    // The next look asks a new worker, its faces come, and once nothing is owed every face worker is ended.
    await fineThing(p)
    const s2 = await waitFor(p, (s) => s.faces.slice(1).some((f) => f.mainAsked.length > 0 && f.answered > 0) && s.faces.every((f) => f.ended), 90_000)
    check(s2.faces.slice(1).some((f) => f.mainAsked.length > 0 && f.answered > 0), `the page asked a new worker and was answered (${s2.faces.slice(1).map((f) => `${f.asked} asked/${f.answered} answered`).join(', ') || 'none made'})`)
    check(s2.faces.length > 1 && s2.faces.every((f) => f.ended), `every face worker is ended once nothing is owed, its memory given back (${s2.faces.map((f) => f.ended ? 'ended' : 'live').join(', ')})`)
    await p.context().close()
  }

  // ── 2. A slow face worker on a phone ──
  console.log('2. phone: every face answer comes 12 s late')
  {
    const p = await phoneCity({ faceDelayMs: 12_000 })
    await fineThing(p)
    const s0 = await waitFor(p, (s) => s.faces[0]?.mainAsked.length > 0, 90_000)
    check(s0.faces[0]?.mainAsked.length > 0, `the page asked the slow worker for a fine look's faces (${s0.faces[0]?.mainAsked.join('+') || 'none'})`)
    // Past the ask's own 15 s patience, with the answer coming 12 s late.
    const s1 = await waitFor(p, (s) => s.faces[0]?.answered >= 1, 45_000)
    const killed = s1.faces.filter((f) => f.ended && f.owedAtEnd > 0)
    check(s1.faces[0]?.answered >= 1 && killed.length === 0, `the slow worker answered and was not ended while it owed answers (${s1.faces.map((f) => `#${f.n} ${f.ended ? `ended owing ${f.owedAtEnd}` : 'live'}, ${f.answered} answered`).join('; ')})`)
    await p.context().close()
  }
  }

  // ── 3–6 on one desktop city page ──
  const p = await wrapped(`${url}/city?fly=0&fire=0&people=0&rest=0&fault-injection=1`, { size: [1280, 720], dpr: 1 }, {})
  // Past the page's first 2 s, whose failures main.ts once let by (its limiter began at 0): case 3 is about M1 alone.
  await p.waitForFunction(() => globalThis.engine.world.stats.ready > 0 && performance.now() > 3000, null, { timeout: 120_000 })

  console.log('3. the mover answers a ragdoll with a failure')
  {
    const r = await p.evaluate(async () => {
      const e = globalThis.engine, before = e.mended.movers, moversBefore = globalThis.__workers.movers.length
      globalThis.__forgeMover({ words: new Uint32Array(0), ms: 0, bodies: 0, tried: 0, released: false, ragdoll: 0, burning: 0, flowing: false, failed: 'RuntimeError: unreachable' })
      const until = performance.now() + 5000
      while (performance.now() < until && e.mended.movers === before) await new Promise((r) => setTimeout(r, 100))
      return { before, after: e.mended.movers, moversBefore, moversAfter: globalThis.__workers.movers.length, firstEnded: globalThis.__workers.movers[moversBefore - 1]?.ended }
    })
    check(r.after === r.before + 1 && r.moversAfter === r.moversBefore + 1 && r.firstEnded, `a failed ragdoll loses the mover and hires another (mended ${r.before}→${r.after}, movers ${r.moversBefore}→${r.moversAfter})`)
  }

  /** Throws a ball so that something moves and the page asks the mover for steps; resolves once a step is asked. */
  const moving = () => p.evaluate(async () => {
    const e = globalThis.engine, m = globalThis.__moverWorker.__mover
    e.patience = 2000
    const x = Math.round(e.pose.x * 10), z = Math.round(e.pose.z * 10), g = Math.round(e.ground(x / 10, z / 10) * 10)
    const ticks = m.ticks
    e.replayEdit({ op: 'shoot', from: [x + 40, g + 60, z + 40], speed: [0, 60, 0], radius: 4 })
    const until = performance.now() + 5000
    while (m.ticks === ticks && performance.now() < until) await new Promise((r) => setTimeout(r, 20))
    return { x, z, g, asked: m.ticks > ticks }
  })

  console.log('5. the world is put back with a step in flight, and a fire lit after the mover\'s patience')
  {
    const at = await moving()
    const r = await p.evaluate(async ({ x, z, g }) => {
      const e = globalThis.engine, t = globalThis.__workers, m = globalThis.__moverWorker.__mover, before = e.mended.movers
      // Hold the mover's answers until a step is asked whose answer is then held: that step is in flight.
      t.moverHold = true
      // A step asked from now on, or one asked before whose answer has not come, is held: in flight.
      const ticks = m.open ? m.ticks - 1 : m.ticks, until = performance.now() + 5000
      let shot = performance.now()
      while (m.ticks === ticks && performance.now() < until) {
        await new Promise((r) => setTimeout(r, 5))
        // Nothing moving, no step asked: throw again (its answer is held, so the page asks steps once it is heard of).
        if (performance.now() - shot > 1000) { shot = performance.now(); t.moverHold = false; globalThis.__releaseMover(); e.replayEdit({ op: 'shoot', from: [Math.round(e.pose.x * 10) + 40, Math.round(e.ground(e.pose.x, e.pose.z) * 10) + 60, Math.round(e.pose.z * 10) + 40], speed: [0, 60, 0], radius: 4 }); await new Promise((r) => setTimeout(r, 300)); t.moverHold = true }
      }
      const stepAt = m.tickAt, held = m.ticks > ticks
      const back = e.reset()
      t.moverHold = false
      m.held.length = 0   // answers about the world before it was put back: the page lets them by anyway
      await back
      const ticksAfterReset = m.ticks
      while (performance.now() - stepAt < 2600) await new Promise((r) => setTimeout(r, 50))
      e.replayEdit({ op: 'ignite', at: [x, g + 1, z], radius: 4 })
      await new Promise((r) => setTimeout(r, 1500))
      return { held, before, after: e.mended.movers, stepsBetween: ticksAfterReset - ticks - 1 }
    }, at)
    check(at.asked && r.held, `a step was in flight as the world was put back (asked ${at.asked}, held ${r.held})`)
    check(r.after === r.before, `the fire lit 2.6 s after that step did not lose the mover (mended ${r.before}→${r.after}, steps asked after the reset ${r.stepsBetween})`)
  }

  console.log('6. the page\'s thread stalls 3 s with a step in flight')
  {
    const at = await moving()
    const r = await p.evaluate(async () => {
      const e = globalThis.engine, t = globalThis.__workers, m = globalThis.__moverWorker.__mover, before = e.mended.movers
      t.moverHold = true
      // A step asked from now on, or one asked before whose answer has not come, is held: in flight.
      const ticks = m.open ? m.ticks - 1 : m.ticks, until = performance.now() + 5000
      let shot = performance.now()
      while (m.ticks === ticks && performance.now() < until) {
        await new Promise((r) => setTimeout(r, 5))
        // Nothing moving, no step asked: throw again (its answer is held, so the page asks steps once it is heard of).
        if (performance.now() - shot > 1000) { shot = performance.now(); t.moverHold = false; globalThis.__releaseMover(); e.replayEdit({ op: 'shoot', from: [Math.round(e.pose.x * 10) + 40, Math.round(e.ground(e.pose.x, e.pose.z) * 10) + 60, Math.round(e.pose.z * 10) + 40], speed: [0, 60, 0], radius: 4 }); await new Promise((r) => setTimeout(r, 300)); t.moverHold = true }
      }
      const held = m.ticks > ticks
      const stall = performance.now() + 3000
      while (performance.now() < stall) { /* the page's thread is busy */ }
      // Two frames see the gap before the held step's answer is let through.
      for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r))
      t.moverHold = false
      globalThis.__releaseMover()
      await new Promise((r) => setTimeout(r, 500))
      const notes = e.mended.movers === before ? [] : ((await e.recorder?.snapshot({ reason: 'check' }))?.diagnostics?.notes ?? []).slice(-4)
      return { held, before, after: e.mended.movers, notes }
    })
    check(at.asked && r.held, `a step was in flight as the thread stalled (asked ${at.asked}, held ${r.held})`)
    check(r.after === r.before, `the frame after the stall did not take the mover for stalled (mended ${r.before}→${r.after}${r.notes.length ? `; ${r.notes.join(' | ')}` : ''})`)
  }
  // Last: before #330 a frame that threw ended the loop, and nothing after it would run.
  console.log('4. a watcher throws on 120 frames')
  {
    const r = await p.evaluate(async () => {
      const e = globalThis.engine
      let frames = 0, thrown = 0
      const counting = e.watch(() => { frames++ })
      const throwing = e.watch(() => { if (thrown < 120) { thrown++; throw new Error('a watcher that throws (#330 check)') } })
      const until = performance.now() + 15_000
      while (thrown < 120 && performance.now() < until) await new Promise((r) => setTimeout(r, 50))
      const at = frames
      await new Promise((r) => setTimeout(r, 1000))
      const after = frames - at
      throwing(); counting()
      const notes = (await e.recorder?.snapshot({ reason: 'check' }))?.diagnostics?.notes ?? null
      return { thrown, after, frameNotes: notes ? notes.filter((n) => n.startsWith('frame error')).length : -1 }
    })
    check(r.thrown === 120 && r.after > 10, `the frame loop goes on through 120 frames that throw (${r.thrown} thrown, ${r.after} frames in the next second)`)
    check(r.frameNotes === 1, `120 throws of one error leave one note, not 120 (${r.frameNotes})`)
  }

  await p.context().close()
} catch (err) {
  check(false, `the check ran to the end (${err.message.split('\n')[0]})`)
}
sf.stop()
await finish('frame-worker-page')
