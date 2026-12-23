// Passive mode in one shared San Francisco (#2447), as two people have it: Bram turns it on in the quick menu and Ada
// sees a ghost; her rocket at his feet leaves him standing; his car, with him at its wheel, takes none of her rounds; he
// leaves it, and once the ten seconds are over the same rocket puts him down. The pictures are to be looked at: a ghost
// at 3 m, at 40 m, walking, in his car, all the way round beside the same body whole, against the sky and against a wall in
// the shade, and with `--night` all of it in the dark. `--cost` times a page with seven people near it of whom none, one
// and all seven are ghosts (submit that one with --alone).
//
//   node test/together-passive.mjs [--out <dir>] [--spot x,z] [--built] [--night | --cost]
import { tmpdir } from 'node:os'
import { together } from './lib/together.mjs'

const night = process.argv.includes('--night'), cost = process.argv.includes('--cost')
const t = await together(cost ? ['Ada'] : ['Ada', 'Bram'], { query: `&street=0${night ? '&hour=22' : ''}`, ...(cost ? { size: [1920, 1080] } : {}) })
const { ada, bram } = t, both = cost ? [ada] : [ada, bram], at = night ? 'night-' : ''
const until = async (f, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await t.wait(150)) { const v = await f(); if (v) return v } return null }
const take = (p, i) => p.eval((e, i) => void e.pickTool(i), i)
const fires = async (p, ms) => { const { width, height } = p.page.viewportSize(); await p.page.mouse.move(width / 2, height / 2); await p.page.mouse.down(); await t.wait(ms); await p.page.mouse.up() }
/** Looks at a place (cells), a few times over: the eye rides behind the shoulder and moves as the head turns. */
const aims = async (p, to, times = 8) => { for (let i = 0; i < times; i++) { await p.eval((e, to) => { const v = e.view().eye, d = to.map((c, i) => c + 0.5 - v[i]); Object.assign(e.pose, { yaw: Math.atan2(d[0], -d[2]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) }) }, to); await t.wait(60) } }
/** How one's page has the other: where, whether passive, how much of a ghost, whether they lie on the ground. */
const sees = (p, who) => p.eval((e, who) => { const o = e.folkHere().find((f) => f.name === who); return o && { at: [...o.at], passive: o.passive, ends: o.ends, ghost: o.ghost, down: o.doing.down, riding: o.riding ?? null, wears: o.wears } }, who)
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : tmpdir()
const chest = async () => { const o = await sees(ada, 'Bram'); return [o.at[0], o.at[1] + 9, o.at[2]] }
const isDown = () => bram.eval((e) => !!e.me.isDown)
const reads = (p, like) => p.page.evaluate((like) => new RegExp(like, 'i').test(document.body.innerText), like)
/** People no page plays, told to the world past the door, ten times a second: `stands` puts one's feet at a place (cells). Numbered as a page's tellings are: from any other the server takes no word of what they do. */
const extras = new Map()
setInterval(() => { for (const e of extras.values()) void t.world('here', { ...e, seq: Date.now() }).catch(() => {}) }, 100).unref()
const stands = (by, [x, y, z], yaw = 0, skin = 'resident-03-marina-runner', aloft = false) => extras.set(by, { by, name: by, at: [x, y + 16.5, z], yaw, skin, ...(aloft && { act: { f: 2 } }) })
const goes = (by, on) => t.world('passive', { by, on })
const floor = (x, z) => ada.eval((e, x, z) => e.ground(x / 10, z / 10) * 10, x, z)
const amount = (by) => ada.eval((e, by) => e.folkHere().find((f) => f.name === by)?.ghost ?? null, by)
/** A straight, nearly level piece of street `long` cells long near where someone stands: its end, and its way from +x toward +z. */
const straight = (p, long) => p.eval((e, long) => {
  const road = (x, z) => (e.top(Math.round(x), Math.round(z)) & 15) === 6, high = (x, z) => e.ground(x / 10, z / 10) * 10, ox = e.pose.x * 10, oz = e.pose.z * 10
  let best = null
  for (let dz = -2000; dz <= 2000; dz += 25) for (let dx = -2000; dx <= 2000; dx += 100) {
    const x0 = ox + dx, z0 = oz + dz
    if (!road(x0, z0)) continue
    for (let a = -0.4; a <= 0.4; a += 0.04) {
      const c = Math.cos(a), s = Math.sin(a)
      let ok = true, least = Infinity, most = -Infinity
      for (let d = -40; ok && d <= long; d += 40) { const x = x0 + c * d, z = z0 + s * d; ok = road(x, z) && road(x - s * 28, z + c * 28) && road(x + s * 28, z - c * 28); if (ok) { const y = high(x, z); least = Math.min(least, y); most = Math.max(most, y) } }
      const far = Math.hypot(dx, dz) + (most - least) * 40
      if (ok && (!best || far < best.far)) best = { x: x0, z: z0, a, far }
    }
  }
  return best
}, long)
/** Pictures beside each other, four to a line: the middle of each, `px` by `high`, at twice its size. */
const strip = async (name, pngs, px = 240, high = 300) => {
  const { width, height } = ada.page.viewportSize(), context = await t.browser.newContext({ deviceScaleFactor: 1, viewport: { width: Math.min(pngs.length, 4) * (px * 2 + 6), height: Math.ceil(pngs.length / 4) * (high * 2 + 6) } }), page = await context.newPage()
  await page.setContent(`<body style="margin:0;background:#111;display:flex;flex-wrap:wrap;gap:6px">${pngs.map((b) => `<div style="width:${px * 2}px;height:${high * 2}px;overflow:hidden;position:relative"><img style="position:absolute;image-rendering:pixelated;width:${width * 2}px;left:${px - width}px;top:${high - height}px" src="data:image/png;base64,${b.toString('base64')}"></div>`).join('')}</body>`)
  const path = `${OUT}/${name}.png`
  await page.screenshot({ path }); await context.close()
  console.log(`  picture ${path}`)
}

/**
 * How much of a body is drawn, from three pictures of one place: with it as a ghost, with it whole, and with nobody there.
 * A solid figure is 1 and one that is not there 0. Of the pixels (within `px` by `high` round the middle, `x` right of it) that the whole one changes.
 */
const shows = async (pngs, { px = 240, high = 300, x = 0 } = {}) => ada.page.evaluate(async ([pngs, px, high, x]) => {
  const [ghost, whole, none] = await Promise.all(pngs.map(async (png) => {
    const p = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob()), c = new OffscreenCanvas(p.width, p.height), g = c.getContext('2d', { willReadFrequently: true })
    g.drawImage(p, 0, 0)
    return g.getImageData((p.width - px) / 2 + x, (p.height - high) / 2, px, high).data
  }))
  let some = 0, all = 0, n = 0
  for (let i = 0; i < whole.length; i += 4) {
    const d = [0, 1, 2].map((k) => whole[i + k] - none[i + k]), long = d[0] ** 2 + d[1] ** 2 + d[2] ** 2
    if (long < 3 * 24 ** 2) continue
    n++; all += long; some += [0, 1, 2].reduce((s, k) => s + d[k] * (ghost[i + k] - none[i + k]), 0)
  }
  return { of: n, share: n ? some / all : null }
}, [pngs.map((b) => b.toString('base64')), px, high, x])
/** Whether it is a ghost that is drawn: neither whole (nor nearly) nor missing. */
const seenThrough = ({ of, share }, least = 400) => of >= least && share > 0.25 && share < 0.88

/** How much a pixel changes from one picture to the next, on the average and out of 255, in upright bands of the middle (from, to: pixels right of it). */
const flicker = async (pngs, bands) => ada.page.evaluate(async ([pngs, bands]) => {
  let was = null
  const sums = bands.map(() => 0)
  for (const png of pngs) {
    const p = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob()), c = new OffscreenCanvas(p.width, p.height), g = c.getContext('2d', { willReadFrequently: true })
    g.drawImage(p, 0, 0)
    const now = bands.map(([a, b]) => g.getImageData(p.width / 2 + a, p.height * 0.25, b - a, p.height * 0.5).data)
    if (was) for (const [k, d] of now.entries()) { let n = 0; for (let i = 0; i < d.length; i += 4) n += (Math.abs(d[i] - was[k][i]) + Math.abs(d[i + 1] - was[k][i + 1]) + Math.abs(d[i + 2] - was[k][i + 2])) / 3; sums[k] += n / (d.length / 4) }
    was = now
  }
  return sums.map((v) => v / (pngs.length - 1))
}, [pngs.map((b) => b.toString('base64')), bands])

try {
  if (!cost) t.check(await ada.sees('Bram') && await bram.sees('Ada'), 'each has the other in their world')
  const road = await straight(ada, 640), on = (d, side = 0) => [road.x + Math.cos(road.a) * d - Math.sin(road.a) * side, road.z + Math.sin(road.a) * d + Math.cos(road.a) * side]
  t.check(!!road, `a straight street (${JSON.stringify(road)})`)
  const east = road.a + Math.PI / 2
  if (cost) {
    // Seven people three to seven metres off, each in another body: none of them a ghost, one, all, and back, three times over.
    const names = ['Cy', 'Dee', 'Eli', 'Flo', 'Gus', 'Hal', 'Ivy'], bodies = ['01-tech-founder', '02-ai-engineer', '03-marina-runner', '04-fidi-executive', '05-dog-walker', '06-mission-muralist', '07-haight-musician']
    await ada.put(...on(100), east)
    for (const [i, by] of names.entries()) { const [x, z] = on(130 + i * 6, [0, -10, 10, -18, 18, -5, 7][i]); stands(by, [x, await floor(x, z), z], east + Math.PI + (i - 3) * 0.5, `resident-${bodies[i]}`) }
    t.check(await until(async () => (await Promise.all(names.map((n) => sees(ada, n)))).every((o) => o?.wears), 30_000), 'seven people stand before her, each in a body')
    const [x, z] = on(140); await aims(ada, [x, await floor(x, z) + 9, z]); await t.wait(8000)
    const are = async (n) => { for (const [i, by] of names.entries()) await goes(by, i < n); t.check(await until(async () => { for (const [i, by] of names.entries()) if (await amount(by) !== (i < n ? 1 : 0)) return false; return true }, 25_000), `${n} of them ghosts`); await t.wait(1500) }
    const mid = (r) => r.filter(Number.isFinite).sort((a, b) => a - b)[r.length >> 1], rows = { 0: [], 1: [], 7: [] }
    for (const n of [0, 1, 7, 7, 1, 0, 0, 1, 7]) {
      await are(n)
      const r = []
      for (let i = 0; i < 40; i++) { await t.wait(150); r.push(await ada.eval((e) => [e.totalGpuMs, e.frameMs, e.scale])) }
      rows[n].push([0, 1, 2].map((k) => mid(r.map((v) => v[k])))); console.log(`  ${n} ghosts: GPU ${rows[n].at(-1)[0]} ms, frame ${rows[n].at(-1)[1]} ms, scale ${rows[n].at(-1)[2]}`)
      if (rows[n].length === 1 && n !== 1) await strip(`cost-${n}`, [await ada.picture()], 640, 640)
    }
    const gpu = (n) => mid(rows[n].map((r) => r[0]))
    console.log(`  a frame's GPU time at 1920 x 1080: ${gpu(0)} ms with none, ${gpu(1)} with one ghost, ${gpu(7)} with seven`)
    // (A quarter of a frame at 60 is far more than seven people may cost by being seen through.)
    t.check(gpu(7) - gpu(0) < 1, `seven ghosts cost ${(gpu(7) - gpu(0)).toFixed(2)} ms more than the same seven whole`)
    await t.done()
  }
  await ada.put(...on(100), east); await bram.put(...on(130), east + 0.6)
  for (const p of both) await fires(p, 60)
  await take(bram, 3); await take(ada, 0)
  await t.wait(1500)
  await aims(ada, await chest()); await t.wait(700)
  // (Figures whose shader does not compile are drawn by boxes or not at all, and every rule below still holds.)
  t.check(await until(async () => !!(await sees(ada, 'Bram')).wears), 'Ada sees Bram in the body he wears')
  await strip(`${at}3m-before`, [await ada.picture()], 270, 270)

  // ── Bram turns it on, in the quick menu ──
  await bram.press('KeyK')
  const row = bram.page.locator('.qm-passive')
  t.check(await until(() => row.isVisible(), 5000), 'the quick menu has a row for it')
  await t.shots(`${at}menu`, [bram])
  if (await row.isVisible()) await row.click()
  // (Looked for from now on: the line stands for five seconds, and the pictures below can take longer.)
  const told = until(() => reads(bram, "players can.t hurt you"), 8000)
  t.check(await until(async () => (await sees(ada, 'Bram'))?.passive, 8000), 'he picks it, and Ada\'s page is told')
  await t.wait(400); const passing = [await ada.picture()]
  for (let i = 0; i < 3; i++) { await t.wait(450); passing.push(await ada.picture()) }
  await strip(`${at}passage`, passing)
  t.check(await told, 'his page says so')
  await t.shots(`${at}menu-on`, [bram])
  await bram.press('Escape')
  t.check(await until(async () => (await sees(ada, 'Bram')).ghost === 1), 'and he is a ghost two seconds later')
  // Nobody makes another passive: written into the ask, Bram's id is Ada's own by the door.
  if (!night) {
    await ada.page.evaluate((by) => globalThis.engine.lobby.fetch('/world/passive', { method: 'POST', body: JSON.stringify({ by, on: false }) }).then((r) => r.status), bram.by)
    // (Leaving it, he would be passive for ten seconds more: that he has not so much as begun to is what counts.)
    let kept = true
    for (const end = Date.now() + 2000; Date.now() < end; await t.wait(60)) { const him = await sees(ada, 'Bram'); kept &&= him.passive && !him.ends }
    t.check(kept, 'Ada cannot take it off him by writing his name in')
  }

  // ── What Ada sees ──
  await aims(ada, await chest()); await t.wait(800)
  await t.shots(`${at}3m`); await strip(`${at}3m-still`, [await ada.picture(), await (await t.wait(120), ada.picture()), await (await t.wait(120), ada.picture()), await (await t.wait(120), ada.picture())])
  const walk = bram.hold('KeyW', 2200), steps = []
  await t.wait(300)
  for (let i = 0; i < 8; i++) { await aims(ada, await chest(), 1); steps.push(await ada.picture()) }
  await walk
  await strip(`${at}walking`, steps)
  await bram.eval((e) => { e.pose.pitch = -0.15 }); await t.wait(500)
  await strip(`${at}own`, [await bram.picture(), await (await t.wait(150), bram.picture())], 270, 270)
  await ada.put(...on(0), east); await bram.put(...on(400), east + 2.4)
  // (Looked at from a little beside him: the dot of her sight would lie over him.)
  const nearHim = async () => { const [x, y, z] = await chest(); return [x + Math.sin(road.a) * 16, y, z - Math.cos(road.a) * 16] }
  await aims(ada, await nearHim()); await t.wait(1200)
  if (!night) { await ada.press('KeyM'); await t.wait(2500); await t.shots('map', [ada]); await ada.press('KeyM'); await t.wait(1200); await aims(ada, await nearHim()); await t.wait(600) }
  await t.shots(`${at}40m`); await strip(`${at}40m-close`, [await ada.picture(), await (await t.wait(200), ada.picture())], 100, 80)

  // ── All the way round, beside the same body whole: against the street, the sky, and a wall in the shade ──
  {
    const [x0, z0] = on(200), y0 = await floor(x0, z0), beside = (d, side) => { const [x, z] = on(200 + d, side); return [x, z] }
    await ada.put(x0, z0, east)
    const pair = async (d, up, yaw, way = null) => {
      for (const [by, side] of [['Cleo', -6], ['Dee', 6]]) {
        const [x, z] = way ? [way.at[0] + side, way.at[1]] : beside(d, side)
        stands(by, [x, way ? way.y : up ? y0 + up : await floor(x, z), z], yaw, undefined, !!up && !way)
      }
    }
    await pair(24, 0, east + Math.PI)
    t.check(await until(async () => (await sees(ada, 'Cleo'))?.wears && (await sees(ada, 'Dee'))?.wears, 30_000), 'two more come, in one and the same body')
    await goes('Cleo', true)
    t.check(await until(async () => await amount('Cleo') === 1, 8000), 'and one of them is a ghost')
    // (Her own body stands left of the middle of her picture: both of them are kept right of it.)
    const mids = async (k = -0.4) => { const a = (await sees(ada, 'Cleo')).at, b = (await sees(ada, 'Dee')).at; return [a[0] + (b[0] - a[0]) * k, a[1] + 9, a[2] + (b[2] - a[2]) * k] }
    const round = []
    for (let i = 0; i < 4; i++) { await pair(24, 0, east + Math.PI + i * Math.PI / 2); await t.wait(1200); await aims(ada, await mids()); await t.wait(500); round.push(await ada.picture()) }
    await strip(`${at}round`, round, 420, 500)
    // One place, and in it the ghost, then the same body whole, then nobody.
    {
      const [x, z] = beside(24, 0), y = await floor(x, z), look = [x, y + 9, z], stood = []
      extras.clear(); await t.wait(6000)
      for (const by of ['Cleo', 'Dee', null]) {
        if (by) { stands(by, [x, y, z], east + Math.PI); if (by === 'Cleo') { await until(async () => !!(await sees(ada, by))?.wears, 8000); await goes(by, true); await until(async () => await amount(by) === 1, 8000) } else await until(async () => !!(await sees(ada, by))?.wears, 8000) }
        await aims(ada, look); await t.wait(1200); stood.push(await ada.picture())
        extras.clear(); await until(async () => !by || !(await sees(ada, by)), 9000)
      }
      await strip(`${at}through`, stood, 240, 300)
      const is = await shows(stood, { px: 60, high: 200 })
      t.check(seenThrough(is), `a ghost is seen through, and is there: ${is.share?.toFixed(2)} of the whole body over ${is.of} pixels`)
      await pair(24, 0, east + Math.PI); await until(async () => (await sees(ada, 'Cleo'))?.wears && (await sees(ada, 'Dee'))?.wears, 8000); await goes('Cleo', true); await until(async () => await amount('Cleo') === 1, 8000)
      await aims(ada, await mids()); await t.wait(500)
    }
    const steady = []
    for (let i = 0; i < 8; i++) steady.push(await ada.picture())
    const [ghost, whole] = await flicker(steady, [[-150, 0], [0, 150]])
    console.log(`  from one frame to the next a pixel of the ghost's half changes by ${ghost.toFixed(2)} of 255, of the whole one's by ${whole.toFixed(2)}`)
    t.check(ghost < 3, 'the ghost stands as steady as anyone')
    await pair(34, 38, east + Math.PI); await t.wait(1500); await aims(ada, await mids()); await t.wait(700)
    await strip(`${at}sky`, [await ada.picture()], 640, 500)
    // The nearest wall on the street's south side, which has the sun behind it.
    const wall = await ada.eval((e, x0, z0) => {
      const y = (x, z) => e.ground(x / 10, z / 10) * 10, solid = (x, z) => [8, 20, 34].every((h) => e.kind(x, y(x, z) + h, z) !== 0), clear = (x, z) => [3, 8, 14, 20].every((h) => e.kind(x, y(x, z) + h, z) === 0)
      for (let dx = 0; dx < 900; dx += 12) for (const x of [x0 + dx, x0 - dx]) for (let dz = 60; dz < 320; dz += 2) {
        const z = z0 + dz
        if (!solid(x, z)) continue
        if ([-24, 0, 24].every((s) => solid(x + s, z + 3)) && [5, 12, 20, 30, 40, 52].every((d) => [-12, 0, 12].every((s) => clear(x + s, z - d)))) return { x, z, y: y(x, z - 12) }
        break
      }
      return null
    }, x0, z0)
    if (wall) {
      await ada.put(wall.x, wall.z - 46, Math.PI)
      await pair(0, 0, 0, { at: [wall.x, wall.z - 12], y: wall.y }); await t.wait(1500); await aims(ada, await mids(0.5)); await t.wait(700)
      await strip(`${at}wall`, [await ada.picture()], 640, 500)
    } else t.check(false, 'a wall in the shade near the street')
    extras.clear()
  }

  // ── Her rocket at his feet ──
  const rocket = async (d) => {
    await bram.put(...on(d + 130, 10), east + 2); await ada.put(...on(d), east)
    await take(ada, 6); await ada.press('KeyR'); await t.wait(2600)
    const { at: feet } = await sees(ada, 'Bram')
    await aims(ada, [feet[0], feet[1] - 1, feet[2]])
    await fires(ada, 120)
    let fell = false
    for (const end = Date.now() + 3500; Date.now() < end && !fell; await t.wait(100)) fell = await isDown()
    return fell
  }
  if (!night) {
    const fell = rocket(120)
    await fell
    await t.shots('rocket-passive', both, 'picture')
    t.check(!await fell, 'Ada\'s rocket at his feet leaves him standing')
  }

  // ── In his car ──
  await bram.put(...on(300), east); await ada.put(...on(230, 24), east)
  await bram.eval((e) => Object.assign(e.garageChoice ?? {}, { model: 'toro_furia_60', color: 'Red' }))
  await bram.press('KeyG')
  const car = await until(() => bram.eval((e) => { const c = e.myCar(); return c && e.alive.things.find((o) => o.ref === c.id)?.husk ? c : null }), 30_000)
  t.check(!!car, 'his car comes')
  if (car) {
    await t.wait(2500)
    for (let i = 0; i < 40; i++) {
      const far = await bram.eval((e, id) => { const at = e.myCar().at, f = e.me.feet?.at; if (!f) return 0; Object.assign(e.pose, { yaw: Math.atan2(at[0] - f[0], -(at[2] - f[2])), pitch: -0.2 }); return Math.hypot(f[0] - at[0], f[2] - at[2]) })
      if (far < 24) break
      await bram.hold('KeyW', Math.min(900, far * 14))
    }
    await bram.press('KeyF')
    t.check(await until(() => bram.eval((e) => !!e.alive.riding), 12_000), 'he gets in')
    const its = (p) => p.eval((e, id) => { const c = e.alive.things.find((o) => o.ref === id), w = c && e.alive.where(c); return w && { at: [...w.at], ghost: c.ghost ?? 0, damage: c.durableDamage ?? null } }, car.id)
    t.check(await until(async () => (await its(ada))?.ghost === 1, 8000), 'and Ada sees the car as the ghost its driver is')
    const at0 = (await its(ada)).at
    await ada.put(at0[0] - 60, at0[2] - 45, east); await aims(ada, at0); await t.wait(1500)
    await t.shots(`${at}car`); await strip(`${at}car-close`, [await ada.picture(), await (await t.wait(150), ada.picture())], 400, 240)
    if (!night) {
      const hurts = (d) => (d ? d.impacts.length + (d.cuts?.length ?? 0) + (d.bulletGlass ? 1 : 0) + (d.tire_punctured ? 1 : 0) : 0)
      await take(ada, 3); await aims(ada, (await its(ada)).at); await fires(ada, 1500); await t.wait(1500)
      const [a, b] = await Promise.all(both.map(its))
      t.check(!!a && !!b && hurts(a.damage) === 0 && hurts(b.damage) === 0, `her rounds leave no mark on it (${JSON.stringify([a?.damage, b?.damage])?.slice(0, 160)})`)
      const drive = bram.hold('KeyW', 1500), film = []
      for (let i = 0; i < 4; i++) { await aims(ada, (await its(ada)).at, 3); film.push(await ada.picture()) }
      await drive; await strip('car-moving', film, 400, 240)
      await bram.hold('KeyS', 900); await t.wait(1200)
      await bram.press('KeyF')
      t.check(await until(() => bram.eval((e) => !e.alive.riding), 12_000), 'he gets out')
      t.check(await until(async () => (await its(ada))?.ghost === 0, 8000), 'and the car he left is anyone\'s')

      // ── He leaves it ──
      await bram.press('KeyK')
      await until(() => row.isVisible(), 5000); await row.click()
      const left = Date.now()
      t.check(await until(() => reads(bram, 'Passive ends in'), 4000), 'he leaves it, and is told it lasts a little longer')
      await t.shots('ending', [bram]); await bram.press('Escape')
      t.check(await until(async () => !(await sees(ada, 'Bram')).passive, 14_000) && Date.now() - left > 9500, `ten seconds later he is anyone again (${((Date.now() - left) / 1000).toFixed(1)} s)`)
      // The same car with the same driver, whole, to hold the ghost of it against.
      await bram.press('KeyF')
      if (await until(() => bram.eval((e) => !!e.alive.riding), 12_000)) {
        const [x, , z] = (await its(ada)).at
        await ada.put(x - 60, z - 45, east); await aims(ada, (await its(ada)).at); await t.wait(1500)
        // One place, and in it his car whole, then as the ghost he is again, then nothing. And her rounds, which do mark it when he is not one.
        const spot = (await its(ada)).at, whole = await ada.picture(), turns = async () => { await bram.press('KeyK'); await until(() => row.isVisible(), 5000); await row.click(); await bram.press('Escape') }
        await turns()
        t.check(await until(async () => (await its(ada))?.ghost === 1, 8000), 'passive again at its wheel, he takes the car with him')
        await aims(ada, spot); await t.wait(800); const thin = await ada.picture()
        await bram.hold('KeyW', 3000); await aims(ada, spot); await t.wait(1500); const none = await ada.picture()
        await strip('car-through', [thin, whole, none], 400, 240)
        const is = await shows([thin, whole, none], { px: 240, high: 60 })
        t.check(seenThrough(is), `his car is seen through, and is there: ${is.share?.toFixed(2)} of the whole one over ${is.of} pixels`)
        await turns(); await until(async () => !(await sees(ada, 'Bram')).passive, 14_000)
        { const [x, , z] = (await its(ada)).at; await ada.put(x - 60, z - 45, east) }
        await take(ada, 3); await aims(ada, (await its(ada)).at); await fires(ada, 1500)
        t.check(await until(async () => hurts((await its(ada))?.damage) > 0, 4000), 'and her rounds mark it, once he is not passive')
        await bram.press('KeyF'); await until(() => bram.eval((e) => !e.alive.riding), 12_000)
      }
      const down = await rocket(420)
      await t.shots('rocket-after', both, 'picture')
      t.check(down, 'and the same rocket puts him down')
    }
  }
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 800)); await t.shots('failed').catch(() => {}) }
await t.done()
