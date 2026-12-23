// Weapons in one shared San Francisco (#2447): Ada and Bram stand in a street with Bram's car beside them and another
// a long way off. A rocket opens the same crater on both pages, a wall takes rifle rounds, a window breaks for both,
// Bram's car is hurt on both by a rifle and by a rocket, and ten seconds of automatic fire cost neither page its frame
// nor the server its time.
//
//   node test/together-blasts.mjs [--out <dir>] [--spot x,z] [--built]
import { readFileSync } from 'node:fs'
import { together } from './lib/together.mjs'

const t = await together(['Ada', 'Bram'])
const { ada, bram } = t, both = [ada, bram]
/** The world's process: how much of a processor it has used, seconds (its port is the only one the rig's server has). */
const cpu = (pid) => { const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return (Number(f[11]) + Number(f[12])) / 100 }
/** What a page has of a box of cells: a string of its kinds, to be compared with another page's. */
const cells = (p, [x, y, z], r) => p.eval((e, at, r) => { let s = ''; for (let y = -r; y <= r; y++) for (let z = -r; z <= r; z++) for (let x = -r; x <= r; x++) s += e.kind(at[0] + x, at[1] + y, at[2] + z) ? 1 : 0; return s }, [x, y, z], r)
const same = async (at, r) => { const [a, b] = await Promise.all(both.map((p) => cells(p, at, r))); let off = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) off++; return { off, solid: a.split('1').length - 1 } }
const until = async (f, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await t.wait(200)) { const v = await f(); if (v) return v } return null }
const take = (p, i) => p.eval((e, i) => void e.pickTool(i), i)
/** Holds the trigger. */
const fires = async (p, ms) => { const { width, height } = p.page.viewportSize(); await p.page.mouse.move(width / 2, height / 2); await p.page.mouse.down(); await t.wait(ms); await p.page.mouse.up() }
/** Fills the magazine, and waits for it. */
const loads = async (p) => { await p.press('KeyR'); await t.wait(2900) }
/** Looks at a place (cells): the eye rides behind the shoulder and moves as the head turns, so a few times over. Answers the cell the middle of the picture then meets. */
const aims = async (p, at) => {
  for (let i = 0; i < 8; i++) { await p.eval((e, at) => { const v = e.view().eye, d = at.map((c, i) => c + 0.5 - v[i]); Object.assign(e.pose, { yaw: Math.atan2(d[0], -d[2]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) }) }, at); await t.wait(200) }
  return p.eval((e) => { const { eye, forward } = e.view(); for (let k = 45; k < 900; k++) { const c = forward.map((v, i) => Math.floor(eye[i] + v * k)); if (e.kind(...c)) return c } return null })
}
/** The nearest of some materials in plain sight of someone's head, 6 to 60 m off, between two rises: where, how far and what. */
const sight = (p, like, rises) => p.eval((e, like, rises) => {
  const f = e.me.feet.at, o = [f[0], f[1] + 16, f[2]]
  let best = null
  for (let a = 0; a < 360; a += 2) for (const rise of rises) {
    const d = [Math.sin(a * Math.PI / 180), rise, -Math.cos(a * Math.PI / 180)]
    for (let k = 5; k < 600; k++) { const c = d.map((v, i) => Math.floor(o[i] + v * k)), m = e.kind(...c) & 15; if (!m) continue; if (k > 60 && like.includes(m) && (!best || k < best.k)) best = { at: c, k, m }; break }
  }
  return best
}, like, rises)
/** Clear, nearly level ground for a car, 5 to 14 m from someone: the middle of its lowest cells. */
const room = (p) => p.eval((e) => {
  const f = e.me.feet.at, others = e.folkHere().map((o) => o.at)
  let best = null
  for (let r = 50; r <= 140; r += 10) for (let a = 0; a < 360; a += 15) {
    const x = Math.round(f[0] + Math.sin(a * Math.PI / 180) * r), z = Math.round(f[2] - Math.cos(a * Math.PI / 180) * r), g = []
    for (let i = -24; i <= 24; i += 8) for (let j = -12; j <= 12; j += 6) g.push(Math.round(e.ground((x + i) / 10, (z + j) / 10) * 10))
    const lo = Math.min(...g), hi = Math.max(...g)
    let clear = Math.abs(hi - f[1]) < 40 && others.every((o) => Math.hypot(o[0] - x, o[2] - z) > 80)
    for (let y = hi + 2; y < hi + 20 && clear; y += 3) for (let i = -24; i <= 24 && clear; i += 4) for (let j = -12; j <= 12 && clear; j += 4) if (e.kind(x + i, y, z + j)) clear = false
    if (clear && (!best || hi - lo < best.tilt)) best = { at: [x, hi + 2, z], tilt: hi - lo }
  }
  return best
})
/** A plain car of Bram's, set down past the door by whoever keeps the server (the Valet's own are its lane's). */
const car = async (id, [x, y, z]) => {
  const rows = []
  for (let h = 0; h < 11; h++) for (let j = 0; j < 18; j++) for (const [a, b] of h < 6 ? [[0, 42]] : [[10, 32]]) rows.push([x - 21 + a, x - 21 + b, y + 2 + h, z - 9 + j, h > 6 && h < 10 && (j === 0 || j === 17) ? 11 : 12 + 256 * 180])
  const foot = (i, j) => ({ at: [i, 0, j], reach: 4, steers: i < 20, drives: true })
  const motor = { front: 0, grip: 1.3, power: 60, top: 300, steer: 0.5, hover: 0, lift: 0, upright: 1, turns: 0, jump: 0, tough: 1000, feet: [foot(7, 2), foot(35, 2), foot(7, 15), foot(35, 15)] }
  return t.world('ask', { by: bram.by, edit: [1, rows.length, ...rows.flat()], release: [x, y, z], thing: { id, name: "Bram's car", at: [x, y + 2, z], size: [42, 11, 18], facing: 'north', controls: { scheme: 'drive', motor } } })
}
/** Both pages have drawn what they were told, and what flew has come down. */
const drawn = async () => { await t.wait(2500); await until(async () => (await Promise.all(both.map((p) => p.eval((e) => !e.settling)))).every(Boolean), 30_000) }
const hits = async (p) => p.eval((e) => e.alive.things.map((c) => ({ ref: c.ref, alive: c.alive, damage: c.durableDamage ?? null })))

try {
  t.check(await ada.sees('Bram') && await bram.sees('Ada'), 'each has the other in their world')
  // Bram's car, and one Bram left a long way up the street: neither keeps anyone from firing.
  const by = await room(ada), put = by && await car('brams-car', by.at), off = by && await car('brams-other-car', [by.at[0] + 1500, by.at[1] + 200, by.at[2]])
  t.check(put?.status === 202 && off?.status === 202, `Bram has a car here and one 150 m away (${put?.status} ${off?.status} ${put?.text?.slice(0, 80)}, on ${by?.tilt} cells of slope)`)
  const stands = () => ada.eval((e) => { const c = e.alive.things.find((c) => c.ref === 'brams-car'), w = c && e.alive.where(c); return w ? [...w.at] : null })
  t.check(!!await until(stands), 'and Ada sees it')
  await t.wait(1500)

  // (A page's first click only takes the picture's keys.)
  for (const p of both) await fires(p, 60)

  // ── The rocket ──
  await take(ada, 6)
  const road = await sight(ada, [2, 6, 7], [-0.12, -0.16, -0.2]), street = road && await aims(ada, road.at)
  t.check(!!street, `Ada aims at the street (${road && (road.k / 10).toFixed(0)} m)`)
  await aims(bram, street)
  const before = await cells(ada, street, 24)
  await fires(ada, 120); await t.wait(200); await t.shots('rocket')
  // What was there and is not. (The rubble comes down in the hole, so how much is left there says little.)
  const dug = async () => { const [a, b] = await Promise.all(both.map((p) => cells(p, street, 24))); let gone = 0, off = 0; for (let i = 0; i < a.length; i++) { if (a[i] !== b[i]) off++; if (before[i] === '1' && a[i] === '0') gone++ } return { off, gone } }
  const crater = await until(async () => { const s = await dug(); return s.off === 0 && s.gone > 200 && s })
  t.check(!!crater, `the same crater on both pages (${JSON.stringify(crater ?? await dug())})`)
  await drawn(); await t.shots('rocket-after')

  // ── Bram's car ──
  const parked = await until(stands)
  if (parked) {
    await take(ada, 3); await aims(ada, parked); await t.wait(500)
    const burst = fires(ada, 1500); await t.wait(700); await t.shots('car'); await burst
    const hurt = await until(async () => { const [a, b] = (await Promise.all(both.map(hits))).map((l) => l.find((c) => c.ref === 'brams-car')?.damage); return a && b && a.rev === b.rev && (a.impacts.length || a.cuts?.length || a.bulletGlass || a.tire_punctured) ? a : null })
    t.check(!!hurt, `Bram's car is hurt, and the same on both pages (${hurt && `${hurt.impacts.length} dents, ${hurt.cuts?.length ?? 0} cuts, glass ${JSON.stringify(hurt.bulletGlass ?? null)}, tyres ${hurt.tire_punctured ?? 0}`})`)
    await drawn(); await t.shots('car-after')

    // And a rocket into it: thrown, or hurt further, or in pieces, and the same on both pages.
    const told = () => Promise.all(both.map((p) => p.eval((e) => { const c = e.alive.things.find((c) => c.ref === 'brams-car'), w = c && c.alive && e.alive.where(c); return w ? { at: [...w.at], rev: c.durableDamage?.rev ?? 0 } : null })))
    const [was] = await told(), far = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]))
    await take(ada, 6); await aims(ada, was?.at ?? parked); await aims(bram, was?.at ?? parked)
    await fires(ada, 120); await t.wait(200); await t.shots('car-rocket'); await drawn()
    const [a, b] = await told()
    t.check(!!was && !a === !b && (!a || far(a.at, b.at) < 3 && (far(a.at, was.at) > 2 || a.rev > was.rev)), `Ada's rocket hits it, the same on both pages (${a && b && was ? `moved ${(far(a.at, was.at) / 10).toFixed(1)} m, damage ${was.rev} to ${a.rev}, ${far(a.at, b.at).toFixed(1)} cells apart` : JSON.stringify([was, a, b])})`)
    await t.shots('car-rocket-after')
  }

  // ── A wall and a window under rifle fire ──
  for (const [what, like] of [['a wall', [7, 8, 9, 10]], ['a window', [11]]]) {
    const name = what.replace(' ', '-'), w = await sight(ada, like, [0.02, 0.1, 0.2, 0.3])
    if (!t.check(!!w, `${what} is in sight (${w && (w.k / 10).toFixed(0)} m)`)) continue
    await take(ada, 3); await loads(ada)
    const at = await aims(ada, w.at) ?? w.at
    await aims(bram, at)
    await t.wait(800)
    const was = (await cells(bram, at, 12)).split('1').length - 1
    const burst = fires(ada, 1500)
    await t.wait(700); await t.shots(name); await burst
    const now = await until(async () => { const s = await same(at, 12); return s.off === 0 && s.solid < was && s })
    t.check(!!now, `${what} is shot open, the same on both pages (${now ? was - now.solid : JSON.stringify([await same(at, 12), was])} cells gone, ${Math.hypot(...at.map((v, i) => v - w.at[i])).toFixed(0)} cells from where Ada meant)`)
    await drawn(); await t.shots(`${name}-after`)
  }

  // ── Ada holds the trigger for ten seconds ──
  const { pid, size } = t.server
  for (const p of both) { await take(p, 3); await p.eval((e) => { e.pose.pitch = -0.25 }) }
  await loads(ada)
  const lines = await Promise.all(both.map(async (p) => { const c = await p.page.context().newCDPSession(p.page); await c.send('Performance.enable'); return c }))
  const work = async (c) => (await c.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration').value * 1000
  /** Each page's frames for a while: how long between two, and how much of the page's own thread each took (the picture's time hangs on what else the machine's GPU has to do). */
  const frames = (ms) => Promise.all(both.map(async (p, i) => {
    const from = await work(lines[i])
    const f = await p.eval((e, ms) => new Promise((ok) => { const at = []; let last = performance.now(); const end = last + ms; const step = (n) => { at.push(n - last); last = n; if (n < end) requestAnimationFrame(step); else { const n = at.length; at.sort((a, b) => a - b); ok({ n, p50: at[n >> 1], p95: at[Math.floor(n * 0.95)] }) } }; requestAnimationFrame(step) }), ms)
    return { ...f, own: (await work(lines[i]) - from) / f.n }
  }))
  await t.wait(1000)
  const idle0 = cpu(pid), calm = await frames(5000), idle = (cpu(pid) - idle0) / 5
  const was = await Promise.all(both.map((p) => p.eval((e) => ({ ...e.fired })))), log = size(), used = cpu(pid)
  const guns = Promise.all([ada].map((p) => (async () => { for (let i = 0; i < 2; i++) { await fires(p, 3200); await loads(p) } })()))
  const hot = await frames(10_000)
  const busy = (cpu(pid) - used) / 10, grown = size() - log
  await guns
  const told = (await Promise.all(both.map((p) => p.eval((e) => ({ ...e.fired }))))).map((s, i) => ({ asks: s.asks - was[i].asks, shots: s.shots - was[i].shots, refused: s.refused - was[i].refused, dropped: s.dropped - was[i].dropped }))
  console.log(`  frames, ms (p50/p95): calm ${calm.map((f) => `${f.p50.toFixed(1)}/${f.p95.toFixed(1)}`).join(' and ')}, firing ${hot.map((f) => `${f.p50.toFixed(1)}/${f.p95.toFixed(1)}`).join(' and ')}`)
  console.log(`  the server: ${(idle * 100).toFixed(0)}% of a core calm, ${(busy * 100).toFixed(0)}% firing; its file grew ${(grown / 1024).toFixed(0)} KB in ten seconds`)
  console.log(`  told: ${JSON.stringify(told)}`)
  t.check(told[0].shots > 40 && told[0].asks <= 45, 'a trigger held down is a few asks a second')
  t.check(told.every((s) => s.refused === 0), 'none of them refused')
  t.check(busy < 0.6, 'the server keeps up on part of one core')
  t.check(hot.every((f, i) => f.own < calm[i].own + 6), `a frame costs a page's own thread little more under fire (${calm.map((f, i) => `${f.own.toFixed(1)} ms, then ${hot[i].own.toFixed(1)}`).join('; ')})`)
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 900)) }
await t.done()
