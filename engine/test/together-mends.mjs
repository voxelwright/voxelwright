// The shared city mends itself (#2447), as two players see it: Ada shoots a wall open and leaves a crater in a street of
// San Francisco, both go away, the server's mending clock is moved on (nothing is waited for), and both come back: the
// street is whole, cell by cell, on both pages, and on that of someone who only joins now.
//
//   node test/together-mends.mjs [--out <dir>] [--spot x,z] [--built]
import { together } from './lib/together.mjs'

const t = await together(['Ada', 'Bram'])
const { ada, bram } = t, both = [ada, bram]
/** What a page has of a box of cells, as text to be compared: each cell's kind. */
const cells = (p, [x, y, z], r) => p.eval((e, at, r) => { const s = []; for (let y = -r; y <= r; y++) for (let z = -r; z <= r; z++) for (let x = -r; x <= r; x++) s.push(e.kind(at[0] + x, at[1] + y, at[2] + z)); return s.join() }, [x, y, z], r)
/** How many cells of a box of r round a place are not as they were. `graded`: a page that saw the place touched answers there
 *  with what it draws (core paged/confirmed.rs), and it draws road, pavement and verge with their slope in finer cells,
 *  touched or not, where an untouched place is answered with the plain ones. Such a cell has the finer cells' mark (kinds.rs
 *  FINE, which nobody's edit makes here), and what it is made of is what was there before or right beside it: the slope
 *  reaches into the next cell. Of anything else it is damage. (Of a marked cell on the box's edge not all of what is beside
 *  it is known: it is left out.) Who joins later saw nothing, and has to have every cell as it was. */
const FINE = 64
const differ = (a, b, r, graded = false) => {
  const was = a.split(',').map(Number), is = b.split(',').map(Number), w = 2 * r + 1
  const slopes = (i) => {
    const at = [i % w, Math.floor(i / w) % w, Math.floor(i / w / w)], kind = is[i] - FINE
    if (at.some((v) => v === 0 || v === w - 1)) return true
    for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) for (let x = -1; x <= 1; x++) if (was[i + x + w * (z + w * y)] === kind) return true
    return false
  }
  return was.reduce((n, k, i) => n + (k !== is[i] && !(graded && is[i] & FINE && slopes(i))), 0)
}
/** What the cells that are not the same were and are, and where the first of them is. */
const which = (a, b, [x, y, z], r) => { const p = a.split(','), q = b.split(','), n = {}, w = 2 * r + 1; let first = null; p.forEach((k, i) => { if (k === q[i]) return; const way = `${k}>${q[i]}`; n[way] = (n[way] ?? 0) + 1; first ??= [x - r + i % w, y - r + Math.floor(i / w / w), z - r + Math.floor(i / w) % w] }); return `${Object.entries(n).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k} x${v}`).join(' ')} from ${first}` }
const until = async (f, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await t.wait(250)) { const v = await f(); if (v) return v } return null }
const fires = async (p, ms) => { const { width, height } = p.page.viewportSize(); await p.page.mouse.move(width / 2, height / 2); await p.page.mouse.down(); await t.wait(ms); await p.page.mouse.up() }
const take = (p, i) => p.eval((e, i) => void e.pickTool(i), i)
/** Looks at a place (cells), and answers the cell the middle of the picture then meets. */
const aims = async (p, at) => {
  for (let i = 0; i < 8; i++) { await p.eval((e, at) => { const v = e.view().eye, d = at.map((c, i) => c + 0.5 - v[i]); Object.assign(e.pose, { yaw: Math.atan2(d[0], -d[2]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) }) }, at); await t.wait(200) }
  return p.eval((e) => { const { eye, forward } = e.view(); for (let k = 45; k < 900; k++) { const c = forward.map((v, i) => Math.floor(eye[i] + v * k)); if (e.kind(...c)) return c } return null })
}
/** The nearest of some materials in plain sight of someone's head, 8 to 50 m off, between two rises. */
const sight = (p, like, rises) => p.eval((e, like, rises) => {
  const f = e.me.feet.at, o = [f[0], f[1] + 16, f[2]]
  let best = null
  for (let a = 0; a < 360; a += 2) for (const rise of rises) {
    const d = [Math.sin(a * Math.PI / 180), rise, -Math.cos(a * Math.PI / 180)]
    for (let k = 5; k < 500; k++) { const c = d.map((v, i) => Math.floor(o[i] + v * k)), m = e.kind(...c) & 15; if (!m) continue; if (k > 80 && like.includes(m) && (!best || k < best.k)) best = { at: c, k, m }; break }
  }
  return best
}, like, rises)
const drawn = async (who = both) => { await t.wait(2500); await until(async () => (await Promise.all(who.map((p) => p.eval((e) => !e.settling)))).every(Boolean), 30_000) }
const mends = async (ahead) => JSON.parse((await t.world('mends', ahead === undefined ? undefined : { ahead })).text)

try {
  t.check(await ada.sees('Bram') && await bram.sees('Ada'), 'each has the other in their world')
  const stood = await Promise.all(both.map((p) => p.feet()))
  for (const p of both) await fires(p, 60)
  await take(ada, 6)
  const road = await sight(ada, [2, 6, 7], [-0.12, -0.16, -0.2]), wall = await sight(ada, [7, 8, 9, 10], [0.02, 0.1, 0.2, 0.3])
  if (!t.check(!!road && !!wall, `a street and a wall are in sight (${road && (road.k / 10).toFixed(0)} and ${wall && (wall.k / 10).toFixed(0)} m)`)) t.done()
  const places = {}
  for (const [name, at, r] of [['crater', road.at, 24], ['wall', wall.at, 24]]) {
    for (const p of both) await aims(p, at)
    await drawn()
    const pose = await Promise.all(both.map((p) => p.eval((e) => ({ x: e.pose.x, z: e.pose.z, yaw: e.pose.yaw, pitch: e.pose.pitch }))))
    places[name] = { at: await aims(ada, at) ?? at, r, pose }
    places[name].was = await cells(ada, places[name].at, r)
    await t.shots(`${name}-1-before`)
  }
  await aims(ada, places.crater.at); await fires(ada, 120); await t.wait(1200)
  for (let i = 0; i < 2; i++) { await aims(ada, places.wall.at); await fires(ada, 120); await t.wait(2500) }
  await take(ada, 3); await fires(ada, 1500)
  await drawn()
  for (const [name, p] of Object.entries(places)) {
    for (const [i, who] of both.entries()) await who.eval((e, q) => Object.assign(e.pose, { yaw: q.yaw, pitch: q.pitch }), p.pose[i])
    await t.wait(1500)
    p.hurt = differ(p.was, await cells(ada, p.at, p.r), p.r)
    t.check(p.hurt > 150, `the ${name} is there: ${p.hurt} cells are not as they were`)
    await t.shots(`${name}-2-after`)
  }
  const bytes = t.server.size()

  // Its time comes with both of them 100 m away: nothing happens.
  const [x, , z] = stood[0].at
  for (const [i, p] of both.entries()) await p.put(x + 1000 + i * 30, z)
  await mends(13 * 60_000); await t.wait(4000)
  const waits = await mends()
  t.check(waits.places > 0 && waits.mended === 0, `with them 100 m away nothing is mended (${waits.places} places wait)`)

  // They go on, 400 m, and are away for a while.
  for (const [i, p] of both.entries()) await p.put(x + 4000 + i * 30, z)
  const done = await until(async () => { const m = await mends(60_000); await t.wait(1000); return m.places === 0 && m }, 60_000)
  t.check(!!done, `once they are 400 m away all of it is mended: ${JSON.stringify(done ?? await mends())}`)
  await until(async () => (await mends(60_000)).file.runs > 0, 20_000)
  t.check(t.server.size() < bytes, `and the world's file is smaller: ${bytes} bytes with the holes, ${t.server.size()} now`)

  // And come back.
  for (const [i, p] of both.entries()) await p.put(stood[i].at[0], stood[i].at[2], stood[i].yaw)
  const cleo = await t.comes('Cleo')
  await cleo.put(stood[0].at[0] + 60, stood[0].at[2])
  for (const [name, p] of Object.entries(places)) {
    for (const [i, who] of both.entries()) await who.eval((e, q) => Object.assign(e.pose, { yaw: q.yaw, pitch: q.pitch }), p.pose[i])
    await aims(cleo, p.at)
    await drawn([...both, cleo])
    const now = await Promise.all([...both, cleo].map((who) => cells(who, p.at, p.r))), off = now.map((c, i) => differ(p.was, c, p.r, i < 2))
    for (const [i, who] of both.entries()) if (differ(p.was, now[i], p.r)) console.log(`       ${who.name} saw it and answers with the street's finer cells: ${which(p.was, now[i], p.at, p.r)}`)
    t.check(off.every((n) => n === 0), `the ${name} is gone, cell by cell, for Ada, for Bram and for Cleo who joins only now (${off.join(', ')} of ${p.hurt} cells are not as they were)`)
    await t.shots(`${name}-3-mended`)
  }
  for (const p of [...both, cleo]) t.check(!p.errors.length, `${p.name}'s page threw nothing`)
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 800)) }
t.done()
