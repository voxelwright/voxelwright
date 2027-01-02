// Friends find each other on the maps (#2447): Ada, at a desk, and Bram, on a phone, in one shared San Francisco. Bram's
// mark is where he is on Ada's corner map, near and on its rim, and goes with him as he walks; the full map names him;
// the route to him follows; "Go to them" sets her down beside him on solid ground; her own car is marked once she is out
// of it. The sums of it, over many places, are map-people.mjs's.
//
//   node test/together-map.mjs [--out <dir>] [--built]
import { together } from './lib/together.ts'
import { still } from './kit.mjs'
import { cameraMatrices, projectMapPoint } from '../page/map-gpu.ts'

// (The phone first: its page builds its own set of shaders, and beside one that is already drawing it was still at it after two minutes.)
const t = await together(['Bram', 'Ada'], { size: [1280, 720], phone: ['Bram'] })
const { ada, bram, check, wait } = t
const metres = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]) / 10
const until = async (p, f, ms = 15_000, ...args) => { const end = Date.now() + ms; for (;;) { const v = await p.eval(f, ...args); if (v || Date.now() > end) return v; await wait(200) } }
/** The corner map as it is on a page: where the player is on it, its size, and the marks it says it drew. */
const corner = (p) => p.eval((e) => { const c = document.querySelector('#minimap .mm-clip'), f = e.me.feet; return { w: c.clientWidth, h: c.clientHeight, x: f ? f.at[0] / 10 : e.pose.x, z: f ? f.at[2] / 10 : e.pose.z, yaw: e.pose.yaw, marks: e.map.marks.corner.map((m) => ({ ...m })) } })
/** Where something is on that map by the map's own camera (minimap/system.ts, someone standing), worked out here from where it truly is. */
const onMap = (c, x, z) => projectMapPoint(cameraMatrices({ cx: c.x, cz: c.z, yaw: c.yaw, tilt: 0.88, span: 132, targetOffsetY: -0.24 }, c.w / c.h).vp, x, 1, z, c.w, c.h)
/** How much of a colour the corner map's drawing has within `r` px of a place on it. */
const painted = (p, m, colour, r = 9) => p.eval((e, m, colour, r) => {
  const ov = document.querySelector('#minimap .mm-ov'), clip = document.querySelector('#minimap .mm-clip'), k = ov.width / (clip.clientWidth + (clip.clientWidth < 130 ? 10 : 12)), pad = clip.clientWidth < 130 ? 5 : 6
  const n = Math.round(r * k), d = ov.getContext('2d').getImageData(Math.round((m.x + pad) * k) - n, Math.round((m.y + pad) * k) - n, n * 2, n * 2).data, want = [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16))
  let same = 0
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200 && want.every((c, j) => Math.abs(d[i + j] - c) < 26)) same++
  return same / (k * k)
}, m, colour, r)
/** Set down somewhere (cells) once the street there has come in, or after twenty seconds without all of it: the rig's own `put` waits two minutes. Then until the other has them there: the world grants going far at once only every ten seconds (rules/honest-place.ts). */
const stand = async (p, x, z, yaw = 0) => {
  await p.eval((e, x, z, yaw) => { e.me.walk(false); Object.assign(e.pose, { x: x / 10, y: e.ground(x / 10, z / 10) + 3, z: z / 10, yaw, pitch: -0.15 }) }, x, z, yaw)
  await wait(700)
  await still(p.page, { limit: 20_000 }).catch(() => {})
  await p.eval((e) => e.me.walk(true))
  await p.page.waitForFunction(() => globalThis.engine.me.feet, null, { timeout: 15_000 })
  await (p === ada ? bram : ada).page.waitForFunction(([by, x, z]) => { const o = globalThis.engine.folkHere().find((k) => k.by === by); return o && Math.hypot(o.at[0] - x, o.at[2] - z) < 60 }, [p.by, x, z], { timeout: 15_000, polling: 100 })
}
/** One part of it: what goes wrong in one is told, and the next is still played. */
const part = async (what, play) => { const from = Date.now(); console.log(what); try { for (const p of [ada, bram]) await p.eval((e) => e.map.toggle(false)); await play() } catch (e) { check(false, `${what}: ${String(e?.stack ?? e).slice(0, 500)}`) } console.log(`  (${Math.round((Date.now() - from) / 1000)} s)`) }
const opened = async (p) => { await p.eval((e) => e.map.toggle(true)); await wait(1500); return p.eval((e) => ({ open: e.map.open, marks: e.map.marks.full.map((m) => ({ ...m })), row: [...document.querySelectorAll('#world-map .wm-friend')].map((b) => b.textContent) })) }
const card = () => document.querySelector('#world-map .wm-friend-card')

try {
  check(await ada.sees('Bram') && await bram.sees('Ada'), 'each has the other in their world')
  check(!!await until(ada, (e) => e.map?.ready && e.map.marks.corner.length > 0, 60_000), 'Ada\'s corner map is up with a mark on it')
  await until(bram, (e) => e.map?.ready && e.map.marks.corner.length > 0, 60_000)
  const his = await ada.eval((e, by) => e.folkHere().find((p) => p.by === by)?.colour, bram.by), hers = await bram.eval((e, by) => e.folkHere().find((p) => p.by === by)?.colour, ada.by)
  check(!!his && !!hers, `each has a colour of their own there (Ada ${hers}, Bram ${his}), by the id the door knows them by`)

  const home = (await ada.feet()).at
  await part('near', async () => {
    await stand(bram, home[0] + 180, home[2] - 200, 1.2)
    await wait(800)
    const near = async (what, most = 2.5) => {
      const [c, b] = [await corner(ada), await bram.feet()], m = c.marks.find((k) => k.by === bram.by), at = onMap(c, b.at[0] / 10, b.at[2] / 10)
      const off = m && at ? Math.hypot(m.x - at[0], m.y - at[1]) : NaN
      check(m && !m.rim && off <= most, `${what}: his mark is where he is (${off.toFixed(1)} px off, ${metres(b.at, (await ada.feet()).at).toFixed(0)} m away)`)
      return m
    }
    const first = await near('Bram stands near')
    const inIt = await painted(ada, first, his)
    check(inIt > 25, `and it is drawn there in his colour (${inIt.toFixed(0)} px of it)`)
    await t.shots('map-near')
    const before = (await bram.feet()).at
    await bram.hold('KeyW', 1500)
    await wait(700)
    const walked = metres(before, (await bram.feet()).at), then = await near('Bram walked on')
    check(walked > 1 && Math.hypot(then.x - first.x, then.y - first.y) > 0.5, `the mark went with him (${walked.toFixed(1)} m, ${Math.hypot(then.x - first.x, then.y - first.y).toFixed(1)} px)`)
    // While he walks his mark moves with the frames, not in the ten places a second that are told.
    const steps = ada.eval(async (e, by) => { const seen = []; let last = ''; const end = performance.now() + 1200; while (performance.now() < end) { await new Promise((r) => requestAnimationFrame(r)); const m = e.map.marks.corner.find((k) => k.by === by), k = m && `${m.x.toFixed(3)} ${m.y.toFixed(3)}`; if (k && k !== last) { seen.push(performance.now()); last = k } } return seen.length / 1.2 }, bram.by)
    await bram.hold('KeyS', 1300)
    const rate = await steps
    check(rate > 14, `and in small steps (${rate.toFixed(0)} places a second)`)
  })
  await part('on the rim', async () => {
    for (const [dx, dz, way] of [[2600, 300, 'east'], [-1500, 1400, 'south-west']]) {
      await stand(bram, home[0] + dx, home[2] + dz, 0)
      await wait(1000)
      const c = await corner(ada), b = (await bram.feet()).at, a = (await ada.feet()).at, m = c.marks.find((k) => k.by === bram.by)
      const edge = m ? Math.min(m.x, m.y, c.w - m.x, c.h - m.y) : NaN, me = onMap(c, c.x, c.z), f = metres(a, b)
      // The way there on the picture: a few metres along it, by the same camera.
      const on = onMap(c, c.x + (b[0] / 10 - c.x) / f * 8, c.z + (b[2] / 10 - c.z) / f * 8)
      const true_ = Math.atan2(on[0] - me[0], -(on[1] - me[1])), shown = m ? Math.atan2(m.x - me[0], -(m.y - me[1])) : NaN, off = Math.abs(((shown - true_) * 180 / Math.PI + 540) % 360 - 180)
      check(m?.rim && edge < 9 && off < 12, `${f.toFixed(0)} m to the ${way}: on the rim (${edge.toFixed(1)} px from its edge), ${off.toFixed(1)} degrees off his way`)
      check(m && await painted(ada, m, his) > 20, 'in his colour')
    }
    await t.shots('map-rim')
  })
  await part('the full map', async () => {
    const seen = await opened(ada), mark = seen.marks.find((m) => m.by === bram.by)
    check(seen.open && mark?.name === 'Bram' && seen.row.some((r) => r.includes('Bram')), `it names him, on the map and in the row of who is here (${seen.row.join(' / ')})`)
    // He goes on moving on it, though nothing of the city is drawn under it.
    const stood = await ada.eval((e, by) => [...e.folkHere().find((p) => p.by === by).at], bram.by), from = (await bram.feet()).at
    // (The way he faces may be a wall: then he backs off from it.)
    await bram.hold('KeyW', 1000); if (metres(from, (await bram.feet()).at) < 1) await bram.hold('KeyS', 1500)
    await wait(900)
    const now = await ada.eval((e, by) => [...e.folkHere().find((p) => p.by === by).at], bram.by), to = (await bram.feet()).at
    check(metres(from, to) > 1 && metres(now, to) < 0.6, `and follows him with the map open (he walked ${metres(from, to).toFixed(1)} m, she has him ${metres(now, to).toFixed(1)} m off; he was ${metres(stood, from).toFixed(1)} m off before)`)
    const m2 = await ada.eval((e, by) => ({ ...e.map.marks.full.find((m) => m.by === by) }), bram.by)
    await ada.page.mouse.click(m2.x, m2.y)
    await wait(500)
    const said = await ada.eval(`(e) => { const c = (${card})(); return { up: !!c?.checkVisibility(), text: c?.innerText, dest: e.map.destination } }`)
    check(said.up && /Bram/.test(said.text) && /Route to them/i.test(said.text) && /Go to them/i.test(said.text) && !said.dest, `a click on him offers the two things (${String(said.text).replace(/\s+/g, ' ')})`)
    await t.shots('map-chosen', [ada])
    // By keys, as a pad does it: from the row to the card, and pressed.
    await ada.page.locator('#world-map .wm-friend', { hasText: 'Bram' }).focus()
    await ada.press('Enter'); await wait(300)
    const focus = await ada.eval(() => document.activeElement?.textContent)
    await ada.press('Enter'); await wait(600)
    const route = await ada.eval((e) => ({ to: e.map.destination, m: e.map.route?.totalM ?? 0, end: e.map.route && [e.map.route.destX, e.map.route.destZ] }))
    check(route.to?.name === 'Bram' && route.m > 50 && Math.hypot(route.end[0] - to[0] / 10, route.end[1] - to[2] / 10) < 5, `"${focus}" pressed with a key starts a route to where he is (${route.m.toFixed(0)} m)`)
    await t.shots('map-route', [ada])
    await stand(bram, home[0] + 180, home[2] - 200, 0)
    await wait(3000)
    const b3 = (await bram.feet()).at, moved = await ada.eval((e) => ({ to: e.map.destination, end: e.map.route && [e.map.route.destX, e.map.route.destZ] }))
    check(moved.to && Math.hypot(moved.end[0] - b3[0] / 10, moved.end[1] - b3[2] / 10) < 26, `and it follows him when he is somewhere else (${moved.end ? Math.hypot(moved.end[0] - b3[0] / 10, moved.end[1] - b3[2] / 10).toFixed(0) : '?'} m off)`)
  })
  await part('on a phone', async () => {
    const phone = await opened(bram)
    check(phone.marks.some((m) => m.by === ada.by && m.name === 'Ada'), 'on Bram\'s phone Ada is named')
    await bram.page.locator('#world-map .wm-friend', { hasText: 'Ada' }).tap(); await wait(900)
    const fits = await bram.eval(`(e) => { const c = (${card})(), r = c?.getBoundingClientRect(), b = [...(c?.querySelectorAll('.wm-friend-act') ?? [])].map((x) => x.getBoundingClientRect()); return !!c?.checkVisibility() && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight + 1 && b.length === 2 && b.every((q) => q.height >= 44 && [0.1, 0.5, 0.9].every((k) => document.elementFromPoint(q.left + q.width * k, q.top + q.height / 2)?.closest('.wm-friend-act'))) }`)
    check(fits, 'a tap on her name brings the two things up as a sheet, big enough for a thumb, with nothing over them')
    await t.shots('map-phone', [bram])
    await bram.eval((e) => e.map.toggle(false))
  })
  await part('going to him', async () => {
    await stand(bram, home[0] - 1500, home[2] + 1400, 0)
    await ada.eval((e, by) => { e.map.toggle(true); e.map.clearDestination(); e.map.pickFriend(by) }, bram.by)
    await wait(500)
    await ada.page.locator('#world-map .wm-friend-act.go').click()
    // (The trip's own code is fetched on the first one: until it has begun she stands where she was, the map closed, as if she had landed. entry.ts marks the page from its first moment to its last.)
    const asked = Date.now()
    check(await until(ada, () => document.documentElement.classList.contains('entry-going'), 30_000), `the trip to him begins (${((Date.now() - asked) / 1000).toFixed(1)} s after the press)`)
    const landed = await until(ada, (e) => !e.map.open && !document.documentElement.classList.contains('entry-going') && !!e.me.feet && !e.me.aloft, 60_000)
    await wait(1500)
    /** How far someone's feet are over the street's own height (cells), or null off their feet. */
    const over = (p) => p.eval((e) => { const f = e.me.feet; return f && !e.me.aloft ? f.at[1] - e.ground(f.at[0] / 10, f.at[2] / 10) * 10 : null })
    const said = (h) => typeof h === 'number' ? (h / 10).toFixed(1) : '?'
    const [a4, b4] = [await ada.feet(), await bram.feet()], [hers4, his4] = [await over(ada), await over(bram)]
    check(landed && a4 && metres(a4.at, b4.at) <= 15 && metres(a4.at, b4.at) > 1, `Ada is on her feet beside Bram (${a4 ? metres(a4.at, b4.at).toFixed(1) : '?'} m)`)
    check(typeof hers4 === 'number' && Math.abs(hers4) < 25, `on solid ground (${said(hers4)} m over the street's own height; Bram is ${said(his4)} m over it)`)
    await ada.lookAt('Bram'); await wait(500)
    await t.shots('map-beside')
    // The list of who is here has the same colours.
    await ada.press('F7'); await wait(1500)
    const listed = await ada.eval((e, rgb) => [...document.querySelectorAll('body *')].some((x) => x.checkVisibility() && getComputedStyle(x).backgroundColor === rgb && x.parentElement.textContent.includes('Bram')), `rgb(${[1, 3, 5].map((i) => parseInt(his.slice(i, i + 2), 16)).join(', ')})`)
    check(listed, 'the list of who is here has his colour beside his name')
    await t.shots('map-list', [ada])
    await ada.press('Escape'); await wait(500)
    check(await ada.eval((e, by) => { e.map.toggle(true); e.map.pickFriend(by); const g = document.querySelector('#world-map .wm-friend-act.go'), w = document.querySelector('#world-map .wm-friend-why'); const out = g.disabled && !w.hidden && w.textContent; e.map.toggle(false); return out }, bram.by), 'and with him already, going to him is refused with a reason')
  })
  await part('her own car', async () => {
    check(!(await corner(ada)).marks.some((m) => m.by === null), 'no car is marked before she has one')
    await stand(ada, home[0] + 40, home[2], 0)
    const made = await ada.eval(async (e, x, z) => {
      const m = await e.fleetCar('saloon'), low = [x, Math.round(e.ground(x / 10, z / 10) * 10) + 4, z - (m.size[2] >> 1)]
      const thing = await e.alive.spawn({ ...m, low })
      globalThis.__ref = thing.ref; globalThis.__hers = () => e.alive.things.find((o) => o.ref === globalThis.__ref)
      e.alive.mount(thing)
      return thing.alive
    }, Math.round(home[0]), Math.round(home[2]))
    if (!check(made && await until(ada, (e) => !!e.alive.driving, 15_000), 'she is at the wheel of a car')) return
    await wait(1500)
    check(!(await corner(ada)).marks.some((m) => m.by === null), 'no mark while she drives it: the arrow is the car')
    check(await until(bram, (e, by) => e.folkHere().find((k) => k.by === by)?.riding !== undefined && e.map.marks.corner.some((k) => k.by === by), 10_000, ada.by), 'Bram has her in a car, and still marked')
    await t.shots('map-driving')
    await ada.hold('KeyW', 1200); await ada.hold('Space', 1500)
    await ada.eval((e) => { e.alive.mount(null) })
    await until(ada, (e) => !!e.me.feet, 10_000)
    const carAt = () => ada.eval((e) => { const w = e.alive.where(globalThis.__hers()); return w && [...w.at] })
    const own = (c) => c.marks.find((m) => m.by === null)
    await stand(ada, (await carAt())[0] + 250, (await carAt())[2] + 300, 0)
    await wait(1000)
    { const [c, w] = [await corner(ada), await carAt()], m = own(c), at = onMap(c, w[0] / 10, w[2] / 10), off = m && at ? Math.hypot(m.x - at[0], m.y - at[1]) : NaN
      check(m && !m.rim && off < 2.5, `out of it, her car is marked where it stands (${off.toFixed(1)} px off)`) }
    check(await ada.eval((e) => e.myCar()?.id === globalThis.__ref), 'and it is the one the game calls hers (engine.myCar)')
    await t.shots('map-car', [ada])
    const back = await carAt()
    await stand(ada, back[0] - 200, back[2] - 2000, 0)
    await wait(1000)
    { const c = await corner(ada), m = own(c); check(m?.rim, 'a long way from it, the car is on the rim') }
    const full = await opened(ada), w = await carAt(), mk = full.marks.find((m) => m.by === null)
    check(!!mk && full.row.some((r) => /Your car/.test(r)), `the full map has it too, on the map and in the row (${full.row.join(' / ')}; ${w ? 'it stands' : 'it is gone'})`)
    await t.shots('map-car-full', [ada])
  })
  await part('by night', async () => {
    await t.world('sky', { hour: 22 })
    check(await until(ada, (e) => Math.abs(e.hour - 22) < 0.3, 10_000), 'it is ten at night for her')
    await ada.eval((e) => e.map.toggle(false))
    const b = (await bram.feet()).at
    await stand(ada, b[0] - 350, b[2] + 250, 0.6)
    await wait(2500)
    await t.shots('map-near-night')
    await opened(ada)
    await t.shots('map-full-night', [ada])
    await ada.eval((e) => e.map.toggle(false))
    const ref = await ada.eval(() => globalThis.__ref), taken = ref ? await t.world('ask', { by: 'ada', gone: ref }) : null
    check(taken?.status < 300, `the world takes her car away (${taken?.status} ${String(taken?.text).slice(0, 80)})`)
    check(await until(ada, (e) => !e.map.marks.corner.some((m) => m.by === null), 12_000), 'her car gone, its mark is gone')
  })
} catch (e) { check(false, String(e?.stack ?? e).slice(0, 900)) }
await t.done()
