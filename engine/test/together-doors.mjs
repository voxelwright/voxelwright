// Friends see each other get in and out of cars (#2447): Ada takes the wheel by the right-hand door while Bram looks on,
// Bram gets in at the front beside Ada and in the back, and gets out again. On the page of the one who looks, the door
// swings, the figure's hand is on it, and nobody is in the seat before they have climbed in or away from it in one frame.
//
//   node heavy.mjs submit gpu --ram 9500 --label doors-2p -- node test/together-doors.mjs [--out <dir>] [--built] [--car saloon]
import { together } from './lib/together.mjs'

const car = process.argv.includes('--car') ? process.argv[process.argv.indexOf('--car') + 1] : 'saloon'
const t = await together(['Ada', 'Bram'], { query: '&street=0&quality=med' })
const { ada, bram } = t
const until = (p, f, arg, ms = 25_000) => p.page.waitForFunction(`(${f})(globalThis.engine, ${JSON.stringify(arg ?? null)})`, null, { timeout: ms, polling: 50 }).then(() => true, () => false)

/** Notes on `p`'s page, each frame, where `who` is drawn against the car, what they are at, and its doors; a small picture four times a second. */
const looks = (p, who, ref) => p.page.evaluate(([who, ref]) => {
  const e = globalThis.engine, w = (globalThis.__doors = { rows: [], shots: [], last: -1000, from: performance.now() }), pen = document.createElement('canvas')
  pen.width = 640; pen.height = 360
  w.off = e.watch(() => {
    const now = performance.now() - w.from, o = e.folkHere().find((f) => f.name === who), thing = e.alive.things.find((c) => c.ref === ref), at = thing && e.alive.where(thing), j = o && e.folk.characters?.drawnJoints(o.seed)
    if (at && j) {
      const local = (v) => { const d = v.map((n, a) => n - at.at[a]); return [d[0] * -at.front[2] + d[2] * at.front[0], d[1], d[0] * at.front[0] + d[2] * at.front[2]] }
      w.rows.push({ now, phase: o.door?.phase ?? null, seat: o.door?.seat ?? null, side: o.door?.side ?? null, riding: o.riding ?? null, car: [...at.at], hips: local(j.hips), doors: { frontLeft: thing.doorFL ?? 0, frontRight: thing.doorFR ?? 0, rearLeft: thing.doorRL ?? 0, rearRight: thing.doorRR ?? 0 } })
    }
    const seen = document.querySelector('body > canvas[data-hw-overlay=mirror]')
    if (seen && now - w.last > 240) { w.last = now; pen.getContext('2d').drawImage(seen, 0, 0, 640, 360); w.shots.push({ now, phase: o?.door?.phase ?? null, png: pen.toDataURL('image/jpeg', 0.85) }) }
  })
}, [who, ref])
const looked = (p) => p.page.evaluate(() => { const w = globalThis.__doors; w.off(); return { rows: w.rows, shots: w.shots } })

/** What was drawn from the first sign of it to the last, in one picture. */
const strip = async (name, shots) => {
  const from = shots.findIndex((s) => s.phase), to = shots.findLastIndex((s) => s.phase), some = shots.slice(Math.max(0, from - 1), to + 2), many = Math.min(12, some.length)
  if (!many) return
  const all = Array.from({ length: many }, (_, i) => some[Math.round(i * (some.length - 1) / Math.max(1, many - 1))])
  const page = await t.browser.newPage({ viewport: { width: 4 * 644, height: Math.ceil(many / 4) * 384 }, deviceScaleFactor: 1 })
  await page.setContent(`<body style="margin:0;background:#111;color:#eee;font:15px sans-serif"><div style="display:grid;grid-template-columns:repeat(4,644px)">${all.map((s) => `<div style="height:384px"><div style="height:22px">${(s.now / 1000).toFixed(1)} s ${s.phase ?? ''}</div><img src="${s.png}"></div>`).join('')}</div></body>`)
  const { join, resolve } = await import('node:path'), { homedir } = await import('node:os'), { arg } = await import('./kit.mjs')
  const path = join(resolve(arg('out', join(homedir(), '.village', 'engine', 'together'))), `${name}.png`)
  await page.screenshot({ path }); await page.close()
  console.log(`  picture ${path}`)
}

/** Judges what one page saw of somebody's way in or out by `door`. */
const judge = (rows, what, door, side, phases) => {
  const on = rows.filter((r) => r.phase), swung = Math.max(...rows.map((r) => r.doors[door])), others = Object.keys(rows[0]?.doors ?? {}).filter((d) => d !== door && rows.some((r) => r.doors[d] > 0.05))
  t.check(phases.every((p) => on.some((r) => r.phase === p)), `${what}: seen at it (${[...new Set(on.map((r) => r.phase))].join(', ')}; ${on.length} frames)`)
  t.check(on.every((r) => (r.side ?? 'left') === side), `${what}: by the ${side}`)
  t.check(swung > 0.9 && !others.length, `${what}: the ${door} door swings ${swung.toFixed(2)} rad there${others.length ? `, and so does ${others}` : ' and no other'}`)
  t.check(rows.at(-1).doors[door] < 0.05, `${what}: and is shut again`)
  const stood = rows[0].car, pushed = Math.max(...rows.map((r) => Math.hypot(r.car[0] - stood[0], r.car[2] - stood[2])))
  t.check(pushed < 0.5, `${what}: the car stays where it stands (${(pushed * 10).toFixed(1)} cm)`)
  let jump = 0, at = ''
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i], ms = b.now - a.now
    if (ms > 100) continue
    const d = Math.hypot(...a.hips.map((v, k) => v - b.hips[k])) - 0.06 * ms
    if (d > jump) { jump = d; at = `${a.phase} to ${b.phase} at ${(b.now / 1000).toFixed(2)} s, ${a.hips.map((v) => v.toFixed(1))} to ${b.hips.map((v) => v.toFixed(1))} in ${ms.toFixed(0)} ms` }
  }
  // (Faster than 6 m/s by 15 cm in one frame is a jump to the seat, not a movement.)
  t.check(jump < 1.5, `${what}: the figure never jumps (${(jump * 10).toFixed(1)} cm at most${at && `: ${at}`})`)
}

try {
  const [x, , z] = (await ada.feet()).at.map(Math.round)
  const made = await ada.eval(async (e, car, x, z) => {
    const m = await e.fleetCar(car)
    // The most level place near by that is free of anything, for the car and those who walk round it.
    let best = null
    for (let dz = -900; dz <= 900; dz += 30) for (let dx = -900; dx <= 900; dx += 30) {
      const g = [[0, 0], [-35, -40], [70, -40], [-35, 40], [70, 40], [20, 0], [20, -25], [20, 25]].map(([a, b]) => { const c = [x + dx + a, z + dz + b]; return (e.top(c[0], c[1]) & 15) === 6 ? e.ground(c[0] / 10, c[1] / 10) * 10 : NaN })
      const steep = Math.max(...g) - Math.min(...g), cost = steep * 60 + Math.hypot(dx, dz)
      if (Number.isFinite(cost) && (!best || cost < best.cost)) best = { cost, steep, at: [x + dx, z + dz], y: Math.max(...g) }
    }
    if (!best) return null
    const thing = await e.alive.spawn({ ...m, low: [best.at[0], Math.round(best.y) + 3, best.at[1] - (m.size[2] >> 1)] })
    return { ref: thing.ref, at: best.at, size: m.size, steep: best.steep, seats: e.alive.seats(thing).map((s) => s.seat) }
  }, car, x, z)
  if (!t.check(!!made, 'a level bit of street near by')) throw new Error('nowhere to put a car')
  console.log(`      ${JSON.stringify(made)}`)
  t.check(await until(bram, (e, ref) => e.alive.things.some((o) => o.ref === ref), made.ref), 'Bram has the car too')
  await t.wait(1500)
  // Which way it faces and where its sides are.
  const c = await ada.eval((e, ref) => { const w = e.alive.where(e.alive.things.find((o) => o.ref === ref)); return { at: [...w.at], front: [...w.front] } }, made.ref)
  const spot = (along, right) => [c.at[0] + c.front[0] * along - c.front[2] * right, c.at[2] + c.front[2] * along + c.front[0] * right], facing = ([px, pz], [qx, qz] = [c.at[0], c.at[2]]) => Math.atan2(qx - px, -(qz - pz))
  const stands = (p, along, right) => { const at = spot(along, right); return p.put(Math.round(at[0]), Math.round(at[1]), facing(at)) }
  const see = async (p, who, what, name, door, side, phases, press, done) => {
    await looks(p, who, made.ref)
    await press()
    t.check(await done(), what)
    await t.wait(1500)
    const { rows, shots } = await looked(p)
    await strip(name, shots)
    if (t.check(rows.length > 40, `${what}: drawn in ${rows.length} frames`)) judge(rows, what, door, side, phases)
  }
  const enters = (p, seat) => ({ press: () => p.press('KeyF'), done: () => until(p, (e, seat) => e.alive.seat === seat, seat) })
  const leaves = (p) => ({ press: () => p.press('KeyF'), done: () => until(p, (e) => !e.alive.riding && !!e.me.feet) })

  // (Set down from a little above the ground: they land first.) Ada goes in by the right and over to the wheel. Bram stands off the bonnet on that side.
  await Promise.all([stands(ada, -6, 24), stands(bram, 42, 26)])
  await t.wait(2200)
  let how = enters(ada, 'driver')
  await see(bram, 'Ada', 'Ada gets in by the right-hand door', '1-ada-in-by-the-right', 'frontRight', 'right', ['open', 'enter', 'climb'], how.press, how.done)

  // Bram gets in beside Ada, who sees it from the seat; from outside, a camera would be a third player's.
  await stands(bram, 3, 24)
  await t.wait(2200)
  how = enters(bram, 'front')
  await see(ada, 'Bram', 'Bram gets in beside Ada', '2-bram-in-front', 'frontRight', 'right', ['open', 'enter'], how.press, how.done)
  how = leaves(bram)
  await see(ada, 'Bram', 'Bram gets out again', '3-bram-out', 'frontRight', 'right', ['enter'], how.press, how.done)

  // In the back, by the door Bram stands at.
  if (t.check(made.seats.includes('rearRight'), `the car has a seat at the back (${made.seats})`)) {
    await stands(bram, -16, 22)
    await t.wait(2200)
    how = enters(bram, 'rearRight')
    await see(ada, 'Bram', 'Bram gets in at the back', '4-bram-in-the-back', 'rearRight', 'right', ['open', 'enter'], how.press, how.done)
    how = leaves(bram)
    await see(ada, 'Bram', 'Bram gets out of the back', '5-bram-out-of-the-back', 'rearRight', 'right', ['enter'], how.press, how.done)
  }

  // And Ada out by the driver's door, with Bram looking on from the left.
  await stands(bram, 42, -28)
  await t.wait(2200)
  how = leaves(ada)
  await see(bram, 'Ada', 'Ada gets out', '6-ada-out', 'frontLeft', 'left', ['enter'], how.press, how.done)
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 900)); await t.shots('failed').catch(() => {}) }
await t.done()
