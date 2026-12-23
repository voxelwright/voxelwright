// Players can hurt each other in one shared San Francisco (#2447): Ada shoots Bram with a rifle. He loses health and goes
// down, both pages show him lie in the same place, he looks about, gives up and is at the hospital with the world's
// leave. A wall between them saves him. The laser and the blade hurt him too. Then both hold the trigger on each other,
// and what that costs the pages and the server is said. With `--cars` instead of all that: shot at the wheel, he is set
// down beside his car, which rolls on without him. With `--help`: Ada knocks him out and helps him up again, and once
// more, where she first lets go of the key halfway. `--phone` with it: both of them on a phone, by the touch keys.
//
//   node test/together-hurt.mjs [--out <dir>] [--built] [--cars | --help [--phone]]
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { arg, has } from './kit.mjs'
import { together } from './lib/together.mjs'

const out = resolve(arg('out', join(homedir(), '.cache', 'vw-together', 'hurt')))
const phones = has('phone'), t = await together(['Ada', 'Bram'], { out, ...(phones ? { phone: ['Ada', 'Bram'] } : has('help') ? { size: [1280, 720] } : {}) })
const { ada, bram } = t, both = [ada, bram]
const cpu = (pid) => { const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return (Number(f[11]) + Number(f[12])) / 100 }
const until = async (f, ms = 15_000, every = 100) => { for (const end = Date.now() + ms; Date.now() < end; await t.wait(every)) { const v = await f(); if (v) return v } return null }
const far = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]))
const hurt = (p) => p.eval((e) => e.hurt)
const take = async (p, name) => { const i = await p.eval((e, name) => { const i = e.getTools().findIndex((n) => new RegExp(name, 'i').test(n)); if (i >= 0) e.pickTool(i); return i }, name); await t.wait(500); return i }
const lines = new Map()
/** A thumb goes down on one of a phone's keys, or up again. */
const thumb = async (p, down, of) => {
  if (!lines.has(p)) lines.set(p, await p.page.context().newCDPSession(p.page))
  const b = down && await p.page.locator(of).first().boundingBox({ timeout: 5000 })
  await lines.get(p).send('Input.dispatchTouchEvent', { type: down ? 'touchStart' : 'touchEnd', touchPoints: down ? [{ x: b.x + b.width / 2, y: b.y + b.height / 2 }] : [] })
}
const trigger = async (p, down) => {
  if (phones) return thumb(p, down, 'button:visible:has-text("Shoot")')
  const { width, height } = p.page.viewportSize(); await p.page.mouse.move(width / 2, height / 2); await (down ? p.page.mouse.down() : p.page.mouse.up())
}
const fires = async (p, ms) => { await trigger(p, true); await t.wait(ms); await trigger(p, false) }
const loads = async (p) => { await p.press('KeyR'); await t.wait(2900) }
/** Where someone's page draws another: their feet, and what it says of them. */
const drawn = (p, who) => p.eval((e, who) => { const o = e.folkHere().find((o) => o.name === who); return o ? { at: [...o.at], down: o.doing.down, riding: o.riding ?? null } : null }, who)
/** Aims at the chest of another as this page draws them: the eye rides behind the shoulder and moves as the head turns, so a few times over. */
const aims = async (p, who, up = 12, times = 5) => { for (let i = 0; i < times; i++) { await p.eval((e, who, up) => { const o = e.folkHere().find((o) => o.name === who); if (!o) return; const v = e.view().eye, d = [o.at[0] - v[0], o.at[1] + up - v[1], o.at[2] - v[2]]; Object.assign(e.pose, { yaw: Math.atan2(d[0], -d[2]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) }) }, who, up); await t.wait(120) } }
/** Open, nearly level ground `r` cells from someone that they see the whole way to: a place, or null. */
const open = (p, r) => p.eval((e, r) => {
  const f = e.me.feet.at
  let best = null
  for (let a = 0; a < 360; a += 5) {
    const s = Math.sin(a * Math.PI / 180), c = -Math.cos(a * Math.PI / 180)
    let clear = true, tilt = 0
    for (let k = 4; k <= r + 40 && clear; k += 2) for (const side of [-14, -7, 0, 7, 14]) {
      const x = Math.round(f[0] + s * k + c * side), z = Math.round(f[2] + c * k - s * side), y = Math.round(e.ground(x / 10, z / 10) * 10)
      tilt = Math.max(tilt, Math.abs(y - f[1]))
      for (let h = 3; h < 22; h += 3) if (e.kind(x, y + h, z)) clear = false
    }
    if (clear && tilt < r / 6 && (!best || tilt < best.tilt)) best = { x: Math.round(f[0] + s * r), z: Math.round(f[2] + c * r), way: a, tilt }
  }
  return best
}, r)
/**
 * Where to stand to see someone drive off from `from` along +x: a place on open ground 8 to 25 m from there that the most
 * of the next 40 m is in sight of, for the eye behind the shoulder and for the gun. (A street that goes over a brow hides
 * a car 20 m on, and whoever aims at it then shoots the road.) How far on it is seen, cells.
 */
const overlooks = (p, from) => p.eval((e, from) => {
  const top = (x, z) => Math.round(e.ground(x / 10, z / 10) * 10), sees = (a, b) => { const d = b.map((v, i) => v - a[i]), l = Math.hypot(...d); for (let s = 0; s < l - 14; s++) if (e.kind(Math.floor(a[0] + d[0] * s / l), Math.floor(a[1] + d[1] * s / l), Math.floor(a[2] + d[2] * s / l))) return false; return true }
  const way = []
  for (let k = 0; k <= 400; k += 20) way.push([from[0] + k, top(from[0] + k, from[2]) + 10, from[2]])
  let best = null
  for (let x = -100; x <= 240; x += 20) for (const z of [-120, -100, -80, -60, 60, 80, 100, 120]) {
    const at = [from[0] + x, 0, from[2] + z], y = top(at[0], at[2])
    if (Math.hypot(x, z) < 80 || Math.abs(y - top(at[0] + 8, at[2])) > 3 || Math.abs(y - top(at[0], at[2] + 8)) > 3 || !sees([at[0], y + 3, at[2]], [at[0], y + 45, at[2]])) continue
    let far = 0
    while (far < way.length) {
      const d = [way[far][0] - at[0], way[far][2] - at[2]], l = Math.hypot(...d)
      if (!sees([at[0], y + 13, at[2]], way[far]) || !sees([at[0] - d[0] / l * 45, y + 30, at[2] - d[1] / l * 45], way[far])) break
      far++
    }
    if (far && (!best || far > best.far)) best = { x: at[0], z: at[2], far }
  }
  return best && { ...best, far: (best.far - 1) * 20 }
}, from)
/** Keeps the aim on another at every picture, as a good hand does, until told to stop. */
const holds = (p, who, up) => p.eval((e, who, up) => {
  const mine = (globalThis.aiming = {})
  const step = () => {
    if (globalThis.aiming !== mine) return
    const o = e.folkHere().find((o) => o.name === who), v = e.view().eye
    if (o) {
      const d = [o.at[0] - v[0], o.at[1] + up - v[1], o.at[2] - v[2]], f = e.view().forward, yaw = Math.atan2(d[0], -d[2]), pitch = Math.atan2(d[1], Math.hypot(d[0], d[2]))
      // (Where the eye looks is the pose and the gun's kick: pulled down by as much as it climbs.)
      const kick = f ? Math.asin(Math.max(-1, Math.min(1, f[1] / Math.hypot(...f)))) - e.pose.pitch : 0
      Object.assign(e.pose, { yaw, pitch: pitch - (Number.isFinite(kick) ? Math.max(0, Math.min(0.4, kick)) : 0) })
    }
    requestAnimationFrame(step)
  }
  step()
}, who, up)
/** Walks up to another as a player does, looking at them, till they are `near` cells off: how far they are then. */
const walksTo = async (p, who, near) => {
  const off = async () => { const o = await drawn(p, who), f = await p.feet(); return o && f ? Math.hypot(o.at[0] - f.at[0], o.at[2] - f.at[2]) : Infinity }
  await holds(p, who, 11); await p.page.keyboard.down('KeyW')
  await until(async () => await off() < near, 25_000, 30)
  await p.page.keyboard.up('KeyW'); await p.eval(() => { globalThis.aiming = null }); await t.wait(400)
  return off()
}
/** How far a place is outside a box seen from above, by its corners (cells); less than nothing inside it. (Its floor is the corners without 2 in their number: on a hill they are not its four lowest.) */
const outside = (corners, at) => {
  const mid = [0, 2].map((i) => corners.reduce((s, c) => s + c[i], 0) / corners.length), base = corners.filter((_, i) => !(i & 2))
  let most = -Infinity
  for (const c of base) for (const d of base) {
    const e = [d[0] - c[0], d[2] - c[2]], l = Math.hypot(...e)
    if (l < 1) continue
    // (A side has every corner on one hand; a diagonal does not.)
    let n = [e[1] / l, -e[0] / l]
    if ((mid[0] - c[0]) * n[0] + (mid[1] - c[2]) * n[1] > 0) n = [-n[0], -n[1]]
    if (base.some((b) => (b[0] - c[0]) * n[0] + (b[2] - c[2]) * n[1] > 1)) continue
    most = Math.max(most, (at[0] - c[0]) * n[0] + (at[2] - c[2]) * n[1])
  }
  return most
}
/** Both of what they see: their screens, and the drawn city alone, which is never an old frame. */
const shows = async (name) => { await t.shots(name); await t.shots(`${name}-drawn`, t.players, 'picture') }
/** Shot at till they are down, or for `ms`. */
const downs = async (p, who, q, ms = 6000, up = 11) => { await holds(p, who, up); await t.wait(500); await trigger(p, true); const v = await until(async () => (await hurt(q)).out, ms); await trigger(p, false); await p.eval(() => { globalThis.aiming = null }); return v }

try {
  t.check(await ada.sees('Bram') && await bram.sees('Ada'), 'each has the other in their world')
  const at = await open(ada, 100)
  if (!at) throw new Error('no open street round Ada')
  await bram.put(at.x, at.z, (at.way + 180) * Math.PI / 180)
  const there = await until(async () => { const o = await drawn(ada, 'Bram'), f = await bram.feet(); return o && f && far(o.at, f.at) < 5 && f }, 20_000)
  t.check(!!there, `Bram stands 10 m from Ada (${at.tilt} cells of slope)`)
  for (const p of both) await fires(p, 60)
  await t.wait(6000)

  await (has('cars') ? inCar() : has('help') ? helpsUp() : onFoot(at))
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 900)); await t.shots('failed').catch(() => {}) }
await t.done()

/** Bram drives a saloon off along the street, and Ada shoots at him. */
async function inCar() {
  const ref = await bram.eval(async (e) => { const m = await e.fleetCar('saloon'), f = e.me.feet.at; return (await e.alive.spawn({ ...m, low: [Math.round(f[0]) - 20, Math.round(f[1]) + 4, Math.round(f[2]) + 14] })).ref })
  t.check(!!await until(() => ada.eval((e, ref) => e.alive.things.some((o) => o.ref === ref), ref)), 'a saloon stands beside Bram, for Ada too')
  await t.wait(1500)
  await bram.look(Math.PI)
  t.check(!!await until(() => bram.eval((e) => !!e.alive.near)), 'he is at its door')
  await bram.press('KeyF')
  t.check(!!await until(() => bram.eval((e) => e.alive.seat === 'driver'), 40_000), 'and gets in at the wheel')
  await t.wait(1500)
  await take(ada, 'rifle|ak'); await loads(ada); await aims(ada, 'Bram', 6)
  await t.shots('c1-drives')
  const where = (p) => p.eval((e, ref) => { const o = e.alive.things.find((o) => o.ref === ref); return o ? [...e.alive.where(o).at] : null }, ref)
  await trigger(ada, true); await t.wait(250); const mid = t.shots('c2-shot-at'); await t.wait(150); await trigger(ada, false); await mid
  const some = await hurt(bram), sits = await bram.eval((e) => e.alive.seat)
  t.check(some.health < 100 && !some.out && sits === 'driver', `shot at the wheel he is hurt, and sits on (${some.health.toFixed(0)} left, ${sits})`)
  console.log(`  told: ${JSON.stringify(await ada.eval((e) => e.fired))}; Bram as Ada draws him ${JSON.stringify(await drawn(ada, 'Bram'))}, as he sits ${JSON.stringify(await bram.eval((e) => e.alive.rider?.at))}, the car ${JSON.stringify(await where(ada))}`)
  const stand = await overlooks(ada, (await where(bram)).map(Math.round))
  t.check(stand?.far >= 200, `Ada goes to where she sees the street he drives off along (${stand && stand.far / 10} m of it)`)
  if (stand) await ada.put(stand.x, stand.z, 0)
  await loads(ada); await t.wait(1500)
  await holds(ada, 'Bram', 6); await bram.page.keyboard.down('KeyW'); await t.wait(500)
  // (Where the car is at the very picture he goes down in: asked for from here, a busy machine answers when it has long rolled out.)
  await bram.eval((e, ref) => { globalThis.fell = null; const step = () => { const o = e.alive.things.find((o) => o.ref === ref); if (e.hurt.out && o) globalThis.fell = [...e.alive.where(o).at]; else requestAnimationFrame(step) }; step() }, ref)
  const before = await ada.eval((e) => ({ ...e.fired })), from = await where(bram)
  const out = await downs(ada, 'Bram', bram, 8000, 6), here = await where(bram)
  { const now = await ada.eval((e) => ({ ...e.fired })); console.log(`  as he drove ${(far(here, from) / 10).toFixed(1)} m: ${now.shots - before.shots} rounds and ${now.hits - before.hits} hits told, ${now.refused - before.refused} refused`) }
  await bram.page.keyboard.up('KeyW')
  t.check(out, `driving off, he goes down (${JSON.stringify(await hurt(bram))})`)
  await t.wait(1500)
  const after = await where(bram), own = await bram.feet(), lies = await drawn(ada, 'Bram'), fell = await bram.eval(() => globalThis.fell)
  t.check(!await bram.eval((e) => e.alive.riding) && !!own, 'he is out of the car')
  t.check(!!own && !!fell && far(own.at, fell) < 60, `set down beside where it was (${own && fell && (far(own.at, fell) / 10).toFixed(1)} m from its middle)`)
  t.check(!!after && !!fell && far(after, fell) > 3, `it rolls on without him (${after && fell && (far(after, fell) / 10).toFixed(1)} m)`)
  t.check(!!lies?.down && !lies.riding && !!own && far(lies.at, own.at) < 5, `and Ada sees him lie there (${lies && own && far(lies.at, own.at).toFixed(1)} cells apart)`)
  // (The box he sat in, turned as the car stands: how far outside of it he lies, cells.)
  const box = await bram.eval((e, ref) => e.alive.corners(e.alive.things.find((o) => o.ref === ref)), ref), off = own && box && outside(box, own.at)
  t.check(off > 0, `beside the car and not in it (${off?.toFixed(0)} cells from its side; feet ${JSON.stringify(own?.at.map(Math.round))}, the car ${JSON.stringify(after?.map(Math.round))})`)
  await ada.lookAt('Bram', -0.25); await t.wait(600)
  await shows('c3-down')
}

async function onFoot(at) {
  // ── The rifle ──
  await take(ada, 'rifle|ak'); await loads(ada); await aims(ada, 'Bram'); await bram.lookAt('Ada')
  await t.shots('1-aim')
  await trigger(ada, true); await t.wait(180); const mid = t.shots('2-hit'); await t.wait(120); await trigger(ada, false); await mid
  const some = await hurt(bram)
  t.check(some.health < 100 && some.health > 0 && !some.out, `a short burst hurts Bram, and he stands (${some.health.toFixed(0)} left)`)
  t.check(await downs(ada, 'Bram', bram), 'shot on, he goes down')
  await t.wait(400); await t.shots('3-falls')
  await t.wait(1600)
  const lies = await drawn(ada, 'Bram'), own = await bram.feet()
  t.check(!!lies?.down && !!own && far(lies.at, own.at) < 5, `Ada sees him lie where he lies (${lies && own && far(lies.at, own.at).toFixed(1)} cells apart)`)
  await shows('4-down')
  await aims(ada, 'Bram', 3); await fires(ada, 600)
  const still = await hurt(bram), left = still.left
  t.check(still.out && left > 35 && left < 45, `he lies there, whoever shoots on (${left.toFixed(0)} s to go)`)
  const facing = await bram.eval((e) => e.pose.yaw)
  await bram.page.mouse.move(480, 270); await bram.page.mouse.move(700, 270, { steps: 8 }); await t.wait(300)
  t.check(await bram.eval((e, y) => Math.abs(e.pose.yaw - y) > 0.05, facing), 'and looks about')
  await bram.hold('KeyW', 700)
  t.check(far((await bram.feet()).at, own.at) < 3, 'but goes nowhere')
  await t.shots('5-looks-about')
  // ── The hospital ──
  await bram.press('Space')
  await t.wait(900); await t.shots('6-gives-up')
  const back = await until(async () => { const h = await hurt(bram), f = await bram.feet(); return !h.out && h.health === 100 && f && far(f.at, own.at) > 100 && f }, 45_000)
  t.check(!!back, `he gives up, and is at the hospital with all his health (${back && (far(back.at, own.at) / 10).toFixed(0)} m away)`)
  const seen = back && await until(async () => { const o = await drawn(ada, 'Bram'), f = await bram.feet(); return o && f && far(o.at, f.at) < 5 && !o.down && o }, 10_000)
  t.check(!!seen, 'and so the world has it: Ada\'s page has him there, on his feet')
  await t.wait(1500); await shows('7-hospital')

  // ── A wall between them ──
  await t.wait(9000)
  await bram.put(at.x, at.z, (at.way + 180) * Math.PI / 180); await t.wait(7000)
  const [a, b] = [(await ada.feet()).at, (await bram.feet()).at], mx = Math.round((a[0] + b[0]) / 2), mz = Math.round((a[2] + b[2]) / 2), rows = []
  // (On the road and not in it: what is taken away again leaves no pit.)
  const low = await ada.eval((e, mx, mz) => { let top = -Infinity; for (let x = -16; x <= 16; x += 4) for (let z = -16; z <= 16; z += 4) top = Math.max(top, e.ground((mx + x) / 10, (mz + z) / 10) * 10); return Math.round(top) + 1 }, mx, mz)
  for (let y = 0; y < 48; y++) for (let z = -16; z <= 16; z++) rows.push([mx - 16, mx + 17, low + y, mz + z, 8])
  // (A block of brick as thick as it is wide, whichever way they stand.)
  const wall = await t.world('ask', { by: 'owner', edit: [1, rows.length, ...rows.flat()], release: [mx, low + 60, mz] })
  await t.wait(1500); await loads(ada); await aims(ada, 'Bram')
  const burst = fires(ada, 900); await t.wait(400); await t.shots('8-wall'); await burst
  t.check(wall.status === 202 && (await hurt(bram)).health === 100, `a wall between them saves him (${wall.status}, ${(await hurt(bram)).health} left)`)
  await t.world('ask', { by: 'owner', edit: [1, rows.length, ...rows.map((r) => [...r.slice(0, 4), 0]).flat()], release: [mx, low + 60, mz] })
  await t.wait(2500)

  await t.wait(9000)
  await ada.put(at.x - Math.round(Math.sin(at.way * Math.PI / 180) * 100), at.z + Math.round(Math.cos(at.way * Math.PI / 180) * 100), at.way * Math.PI / 180)
  await bram.put(at.x, at.z, (at.way + 180) * Math.PI / 180)

  // ── Both at once ──
  // (Before the laser and the blade: after them a page was at times kept waiting by the graphics card, in `writeBuffer`, whoever was hit. Their smoke is the likely cause, not a proven one.)
  const { pid } = t.server, lines = await Promise.all(both.map(async (p) => { const c = await p.page.context().newCDPSession(p.page); await c.send('Performance.enable'); return c }))
  const work = async (c) => (await c.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration').value * 1000
  const frames = (ms) => Promise.all(both.map(async (p, i) => {
    const from = await work(lines[i])
    const f = await p.eval((e, ms) => new Promise((ok) => { const at = []; let last = performance.now(); const end = last + ms; const step = (n) => { at.push(n - last); last = n; if (n < end) requestAnimationFrame(step); else { at.sort((a, b) => a - b); ok({ n: at.length, p50: at[at.length >> 1], p95: at[Math.floor(at.length * 0.95)] }) } }; requestAnimationFrame(step) }), ms)
    return { ...f, own: (await work(lines[i]) - from) / f.n }
  }))
  for (const p of both) await take(p, 'rifle|ak')
  await Promise.all(both.map(loads))
  // (Over each other's heads first, a whole magazine each; then at each other, till one is down. What the hits cost is the one beside the other.)
  const over = (up) => Promise.all([holds(ada, 'Bram', up), holds(bram, 'Ada', up)])
  await over(34); await t.wait(600)
  const seen9 = Promise.all(both.map((p) => fires(p, 900))); await t.wait(300); await t.shots('9-both'); await seen9
  await Promise.all(both.map(loads))
  /** What `ms` cost with whatever is `done` meanwhile: frames, the server, and what was asked of the world. */
  const window = async (ms, done = async () => {}) => {
    const told = await Promise.all(both.map((p) => p.eval((e) => ({ ...e.fired })))), used = cpu(pid)
    const [f] = await Promise.all([frames(ms), done()]), server = (cpu(pid) - used) / ms * 1000
    const now = await Promise.all(both.map((p) => p.eval((e) => ({ ...e.fired }))))
    return { frames: f, server, asked: now.map((s, i) => Object.fromEntries(['asks', 'shots', 'hits', 'refused'].map((k) => [k, s[k] - told[i][k]]))) }
  }
  const both3 = () => Promise.all(both.map((p) => fires(p, 2800)))
  const calm = await window(3000), past = await window(3000, both3)
  await Promise.all(both.map(loads)); await over(11); await t.wait(400)
  const hot = await window(3000, both3)
  for (const p of both) await p.eval(() => { globalThis.aiming = null })
  const ends = await Promise.all(both.map(hurt))
  for (const [name, w] of [['calm', calm], ['firing past each other', past], ['firing at each other', hot]]) console.log(`  ${name}: frames ${w.frames.map((f) => `${f.p50.toFixed(1)}/${f.p95.toFixed(1)}`).join(' and ')} ms (p50/p95), the page's own thread ${w.frames.map((f) => f.own.toFixed(1)).join(' and ')} ms a frame, the server ${(w.server * 100).toFixed(0)}% of a core; told ${JSON.stringify(w.asked)}`)
  console.log(`  left: ${ends.map((h) => h.out ? 'down' : h.health.toFixed(0)).join(' and ')}`)
  t.check(ends.some((h) => h.out), 'one of them at least is down')
  t.check([...past.asked, ...hot.asked].every((s) => s.refused === 0), 'no ask was refused')
  t.check(Math.max(past.server, hot.server) < 0.6, 'the server keeps up on part of one core')
  t.check(hot.frames.every((f, i) => f.own < past.frames[i].own + 6), 'hits cost a page little more than the rounds do')
  await t.wait(1500); await t.shots('10-after')
  // Each with all their health again, by way of the hospital.
  for (const [p, by] of [[ada, bram], [bram, ada]]) {
    if ((await hurt(p)).health === 100) continue
    for (let i = 0; i < 4 && !(await hurt(p)).out; i++) { await loads(by); await aims(by, p === ada ? 'Ada' : 'Bram'); await fires(by, 900); await t.wait(300) }
    await t.wait(1500); await p.press('Space'); await until(async () => (await hurt(p)).health === 100, 20_000); await t.wait(1500)
    await (p === ada ? ada.put(at.x - Math.round(Math.sin(at.way * Math.PI / 180) * 100), at.z + Math.round(Math.cos(at.way * Math.PI / 180) * 100), at.way * Math.PI / 180) : bram.put(at.x, at.z, (at.way + 180) * Math.PI / 180))
    await t.wait(7000)
  }

  // ── The laser, and the blade ──
  if (t.check(await take(ada, 'laser') >= 0, 'Ada has the laser in hand')) {
    await aims(ada, 'Bram'); await fires(ada, 700); await t.wait(400)
    const h = await hurt(bram)
    t.check(h.health < 95 && !h.out, `the laser hurts him (${h.health.toFixed(0)} left)`)
  }
  if (t.check(await take(ada, 'saber|sword|blade') >= 0, 'Ada has the blade in hand')) {
    const near = await walksTo(ada, 'Bram', 13)
    t.check(near < 18, `Ada walks up to him (${near.toFixed(0)} cells)`)
    const was = (await hurt(bram)).health
    await aims(ada, 'Bram', 10)
    const told = (await ada.eval((e) => ({ ...e.fired }))).hits
    for (let i = 0; i < 4 && !(await hurt(bram)).out; i++) { await fires(ada, 250); await t.wait(500) }
    console.log(`  four swings: ${(await ada.eval((e) => ({ ...e.fired }))).hits - told} hits told`)
    await t.shots('8b-blade')
    const h = await hurt(bram)
    t.check(h.health < was - 10 || h.out, `the blade hurts him (${was.toFixed(0)}, then ${h.out ? 'down' : h.health.toFixed(0)})`)
  }
}

async function helpsUp() {
  /** What the page says of a hand, and of who lies: the words on the screen, or nothing. */
  const says = (p, id) => p.eval((e, id) => { const el = document.querySelector(`#${id} span`); return el?.checkVisibility() ? el.innerText.trim() : '' }, id)
  const bar = (p, id) => p.eval((e, id) => { const b = document.querySelector(`#${id} .hand-bar`); return b?.checkVisibility() ? parseFloat(b.firstElementChild.style.width) : null }, id)
  const pics = (name) => Promise.all(both.map((p) => p.picture(join(out, `${name}-${p.name.toLowerCase()}.png`))))
  /** What of the two of them the words lie over, on somebody's screen: the head, chest and ends of each, or nothing. */
  const covered = (p, id) => p.eval((e, id) => {
    const v = e.view(), f = v.forward, w = innerWidth, h = innerHeight, l = Math.hypot(...f), F = f.map((c) => c / l), flat = Math.hypot(F[0], F[2]), R = [-F[2] / flat, 0, F[0] / flat]
    const U = [R[1] * F[2] - R[2] * F[1], R[2] * F[0] - R[0] * F[2], R[0] * F[1] - R[1] * F[0]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
    const on = (at) => { const d = at.map((c, i) => c - v.eye[i]), k = h / 2 / v.tanHalf / dot(d, F); return [w / 2 + dot(d, R) * k, h / 2 - dot(d, U) * k] }
    const other = e.folkHere()[0], me = e.me.feet, boxes = [...document.querySelectorAll(`#${id} > :not([hidden])`)].map((b) => b.getBoundingClientRect()), hit = []
    for (const [who, o, lies] of [['me', me, e.hurt.out], ['the other', other, other.doing.down]]) {
      const points = lies ? [-6, 0, 6].map((k) => [o.at[0] + Math.sin(o.yaw) * k, o.at[1] + 2, o.at[2] - Math.cos(o.yaw) * k]) : [1, 6, 11].map((k) => [o.at[0], o.at[1] + k, o.at[2]])
      points.forEach((q, i) => { const [x, y] = on(q); if (boxes.some((b) => x > b.left && x < b.right && y > b.top && y < b.bottom)) hit.push(`${who} ${['low', 'middle', 'high'][i]} at ${Math.round(x)},${Math.round(y)}`) })
    }
    return hit
  }, id)
  /** The key that helps, down or up: F, or by touch the one beside the others. */
  const key = (down) => (phones ? thumb(ada, down, '.vw-enter-key') : ada.page.keyboard[down ? 'down' : 'up']('KeyF'))
  const offer = phones ? /^Hold Help to help Bram up$/ : /^Hold F to help Bram up$/
  /** Shot till he is down, and she goes over to him. */
  const fells = async () => {
    await take(ada, 'rifle|ak'); await loads(ada)
    t.check(await downs(ada, 'Bram', bram), 'shot at, Bram goes down')
    await t.wait(1800)
    const near = await walksTo(ada, 'Bram', 14)
    t.check(near < 18, `Ada walks up to him (${near.toFixed(0)} cells)`)
    return (await bram.feet()).at
  }
  const helps = async () => { await key(true); return until(async () => (await hurt(bram)).helper === 'Ada' && await ada.eval((e) => e.hurt.helping), 3000, 30) }

  const lay = await fells()
  // (She went there by a key. A thumb on the picture, and the words are a phone's.)
  if (phones) { await thumb(ada, true, 'canvas'); await thumb(ada, false); await t.wait(200) }
  const offered = await says(ada, 'help-up')
  t.check(offer.test(offered), `she is offered it: "${offered}"`)
  await pics('h1-offer')
  const had = (await hurt(bram)).left, asked = Date.now()
  t.check(await helps() === bram.by, `the key held, the world has it on both pages (${Date.now() - asked} ms)`)
  await t.wait(1100)
  const [words, wordsHis, far1, far2, mid, over1, over2] = await Promise.all([says(ada, 'help-up'), says(bram, 'knocked-out'), bar(ada, 'help-up'), bar(bram, 'knocked-out'), hurt(bram), covered(ada, 'help-up'), covered(bram, 'knocked-out')])
  await pics('h2-helping')
  t.check(words === 'Helping Bram up' && /^Ada is helping you up/.test(wordsHis), `both read who helps whom ("${words}", "${wordsHis}")`)
  t.check(far1 > 15 && far1 < 90 && Math.abs(far1 - far2) < 15, `and how far it is, the same (${far1} and ${far2} of 100)`)
  t.check(!over1.length && !over2.length, `the words lie over neither of them (${[...over1.map((s) => `for Ada ${s}`), ...over2.map((s) => `for Bram ${s}`)].join('; ') || 'clear'})`)
  t.check(mid.out && Math.abs(mid.left - had) < 1.5, `his seconds to the hospital stand still (${had.toFixed(1)}, then ${mid.left.toFixed(1)})`)
  const bent = await bram.eval((e) => { const o = e.folkHere().find((o) => o.name === 'Ada'); return o && { at: [...o.at], crouch: o.doing.crouch } })
  t.check(bent?.crouch && far(bent.at, lay) < 12, `on his page she is bent down beside him (${bent && far(bent.at, lay).toFixed(0)} cells from his middle)`)
  const up = await until(async () => { const h = await hurt(bram); return !h.out && h }, 5000, 20), took = Date.now() - asked
  t.check(!!up && Math.round(up.health) === 30 && took > 2900, `after ${took} ms he is up, with ${up?.health.toFixed(0)} of 100`)
  await key(false)
  await t.wait(500); await pics('h3-gets-up')
  await aims(ada, 'Bram', 11, 2); await fires(ada, 500)
  const safe = await hurt(bram), since = Date.now() - asked - took
  t.check(!safe.out && Math.round(safe.health) === 30 && since < 2900, `shot at ${since} ms later, nothing hurts him (${safe.health.toFixed(0)})`)
  await t.wait(1500)
  const stood = (await bram.feet()).at, seen = await drawn(ada, 'Bram')
  t.check(far(stood, lay) < 15 && !seen.down && far(seen.at, stood) < 5, `he stands where he lay, on her page too (${(far(stood, lay) / 10).toFixed(1)} m from it)`)
  await bram.hold('KeyS', 1500); await t.wait(600)
  const walked = (await bram.feet()).at, seen2 = await drawn(ada, 'Bram')
  t.check(far(walked, stood) > 12 && far(seen2.at, walked) < 6, `and walks (${(far(walked, stood) / 10).toFixed(1)} m), for her too`)
  await pics('h4-walks')

  // ── She lets go halfway ──
  await t.wait(2500)
  await fells()
  t.check(await helps() === bram.by, 'she helps him again')
  await t.wait(1400); await key(false)
  t.check(!!await until(async () => !(await hurt(bram)).helper && !await ada.eval((e) => e.hurt.helping), 3000, 30), 'let go halfway, nobody helps him, on both pages')
  const left = (await hurt(bram)).left
  await t.wait(2500)
  const lies = await hurt(bram)
  t.check(lies.out && lies.left < left - 1.5, `he lies there still, and his seconds run again (${left.toFixed(1)}, then ${lies.left.toFixed(1)})`)
  t.check(offer.test(await says(ada, 'help-up')), 'and she is offered it again')
  await pics('h5-let-go')
  const again = Date.now()
  t.check(await helps() === bram.by, 'the key held once more')
  await t.wait(2000 - (Date.now() - again))
  t.check((await hurt(bram)).out, 'it begins from nothing: after 2 s he lies there yet')
  const up2 = await until(async () => { const h = await hurt(bram); return !h.out && h }, 5000, 20)
  t.check(!!up2 && Date.now() - again > 2900, `and he is up after ${Date.now() - again} ms`)
  await key(false)
}
