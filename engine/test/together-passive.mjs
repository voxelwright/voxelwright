// Passive mode in one shared San Francisco (#2447), as two people have it: Bram turns it on in the quick menu and Ada
// sees a ghost; her rocket at his feet leaves him standing; his car, with him at its wheel, takes none of her rounds; he
// leaves it, and once the ten seconds are over the same rocket puts him down. The pictures are to be looked at: a ghost
// at 3 m, at 40 m, walking, in his car, and with `--night` all of it in the dark. `--cost` times a ghost on the screen
// against the same person as anyone else (submit that one with --exclusive).
//
//   node test/together-passive.mjs [--out <dir>] [--spot x,z] [--built] [--night | --cost]
import { tmpdir } from 'node:os'
import { together } from './lib/together.mjs'

const night = process.argv.includes('--night'), cost = process.argv.includes('--cost')
const t = await together(['Ada', 'Bram'], { query: `&street=0${night ? '&hour=22' : ''}` })
const { ada, bram } = t, both = [ada, bram], at = night ? 'night-' : ''
const until = async (f, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await t.wait(150)) { const v = await f(); if (v) return v } return null }
const take = (p, i) => p.eval((e, i) => void e.pickTool(i), i)
const fires = async (p, ms) => { const { width, height } = p.page.viewportSize(); await p.page.mouse.move(width / 2, height / 2); await p.page.mouse.down(); await t.wait(ms); await p.page.mouse.up() }
/** Looks at a place (cells), a few times over: the eye rides behind the shoulder and moves as the head turns. */
const aims = async (p, to, times = 8) => { for (let i = 0; i < times; i++) { await p.eval((e, to) => { const v = e.view().eye, d = to.map((c, i) => c + 0.5 - v[i]); Object.assign(e.pose, { yaw: Math.atan2(d[0], -d[2]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) }) }, to); await t.wait(60) } }
/** How one's page has the other: where, whether passive, how much of a ghost, whether they lie on the ground. */
const sees = (p, who) => p.eval((e, who) => { const o = e.folkHere().find((f) => f.name === who); return o && { at: [...o.at], passive: o.passive, ghost: o.ghost, down: o.doing.down, riding: o.riding ?? null, wears: o.wears } }, who)
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : tmpdir()
const chest = async () => { const o = await sees(ada, 'Bram'); return [o.at[0], o.at[1] + 9, o.at[2]] }
const isDown = () => bram.eval((e) => !!e.me.isDown)
const reads = (p, like) => p.page.evaluate((like) => new RegExp(like, 'i').test(document.body.innerText), like)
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

try {
  t.check(await ada.sees('Bram') && await bram.sees('Ada'), 'each has the other in their world')
  const road = await straight(ada, 640), on = (d, side = 0) => [road.x + Math.cos(road.a) * d - Math.sin(road.a) * side, road.z + Math.sin(road.a) * d + Math.cos(road.a) * side]
  t.check(!!road, `a straight street (${JSON.stringify(road)})`)
  const east = road.a + Math.PI / 2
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
  t.check(await until(async () => (await sees(ada, 'Bram'))?.passive, 8000), 'he picks it, and Ada\'s page is told')
  await t.wait(400); const passing = [await ada.picture()]
  for (let i = 0; i < 3; i++) { await t.wait(450); passing.push(await ada.picture()) }
  await strip(`${at}passage`, passing)
  t.check(await reads(bram, "players can.t hurt you"), 'his page says so')
  await t.shots(`${at}menu-on`, [bram])
  if (!cost) await bram.press('Escape')
  t.check(await until(async () => (await sees(ada, 'Bram')).ghost === 1), 'and he is a ghost two seconds later')
  // Nobody makes another passive: written into the ask, Bram's id is Ada's own by the door.
  if (!night && !cost) {
    await ada.page.evaluate((by) => globalThis.engine.lobby.fetch('/world/passive', { method: 'POST', body: JSON.stringify({ by, on: false }) }).then((r) => r.status), bram.by)
    await t.wait(1500)
    t.check((await sees(ada, 'Bram')).passive, 'Ada cannot take it off him by writing his name in')
  }

  if (cost) {
    const timed = async () => { const r = []; for (let i = 0; i < 40; i++) { await t.wait(150); r.push(await ada.eval((e) => [e.totalGpuMs, e.frameMs])) } const mid = (k) => r.map((v) => v[k]).filter(Number.isFinite).sort((a, b) => a - b)[r.length >> 1]; return { gpu: mid(0), frame: mid(1) } }
    await aims(ada, await chest()); await t.wait(4000)
    const rows = []
    for (let i = 0; i < 3; i++) {
      const ghost = await timed()
      await row.click()
      await until(async () => (await sees(ada, 'Bram')).ghost === 0, 20_000); await t.wait(500)
      const plain = await timed()
      await row.click()
      await until(async () => (await sees(ada, 'Bram')).ghost === 1, 20_000); await t.wait(500)
      rows.push({ ghost, plain }); console.log(`  ${JSON.stringify(rows.at(-1))}`)
    }
    await t.done()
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
  await aims(ada, await chest()); await t.wait(1200)
  if (!night) { await ada.press('KeyM'); await t.wait(2500); await t.shots('map', [ada]); await ada.press('KeyM'); await t.wait(1200); await aims(ada, await chest()); await t.wait(600) }
  await t.shots(`${at}40m`); await strip(`${at}40m-close`, [await ada.picture(), await (await t.wait(200), ada.picture())], 130, 110)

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
    await t.shots('rocket-passive')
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
      const down = await rocket(420)
      await t.shots('rocket-after')
      t.check(down, 'and the same rocket puts him down')
    }
  }
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 800)); await t.shots('failed').catch(() => {}) }
await t.done()
