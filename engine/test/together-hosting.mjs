// SPIKE (#2447, hosting): one page hosts San Francisco from Workers of its own; another joins it by its code through the
// real master; both see each other walk, and a hole one makes is in both. And what that costs. Not a check of main's.
//
//   node test/together-hosting.mjs [--built] [--proxy] [--bots 7] [--keep]
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { arg, chrome, has, here } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { mirrorPage } from './lib/mirror.mjs'

const CACHE = join(homedir(), '.cache', 'vw-together'), BUILD = join(CACHE, createHash('sha256').update(resolve(here)).digest('hex').slice(0, 12)), OUT = resolve(arg('out', join(CACHE, 'hosting')))
mkdirSync(OUT, { recursive: true })
const wait = (ms) => new Promise((r) => setTimeout(r, ms)), results = {}, stops = [], failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); return !!ok }
const note = (what, v) => { results[what] = v; console.log(`  ${what}: ${typeof v === 'object' ? JSON.stringify(v) : v}`) }
const done = () => { writeFileSync(join(OUT, 'results.json'), JSON.stringify({ results, failures }, null, 1)); for (const s of stops.reverse()) { try { s() } catch { /* gone */ } } console.log(failures.length ? `${failures.length} failed` : 'ok'); process.exit(failures.length ? 1 : 0) }
for (const ev of ['unhandledRejection', 'uncaughtException']) process.on(ev, (e) => { check(false, String(e?.stack ?? e).slice(0, 900)); done() })
setTimeout(() => { check(false, 'over 13 minutes'); done() }, 13 * 60_000).unref()

if (!has('built') || !existsSync(join(BUILD, 'sf/index.html'))) { const from = Date.now(), r = spawnSync('node', ['sf/build.mjs', '--fast', '--out', BUILD], { cwd: here, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 << 20 }); if (r.status) throw new Error(String(r.stdout).slice(-600)); console.log(`  built in ${Math.round((Date.now() - from) / 1000)} s; ${/hosted world: .*/.exec(String(r.stdout))?.[0]}`) }
if (has('host-only')) { const { buildHost } = await import('../page/host/build.mjs'); console.log(await buildHost({ root: here, out: BUILD })) }
const free = () => new Promise((ok) => import('node:net').then(({ createServer }) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)) }) }))
const port = await free(), MASTER = `http://127.0.0.1:${port}`
const m = spawn(join(CACHE, 'master/release/village-master'), ['--listen', `127.0.0.1:${port}`, '--registrations-per-minute', '100', '--joins-per-minute', '1000', '--lookups-per-minute', '5000', '--max-connections-per-addr', '64'], { stdio: 'ignore' })
stops.push(() => m.kill('SIGKILL'))
for (let i = 0; ; i++) { try { await fetch(MASTER); break } catch { if (i > 100) throw new Error('no master'); await wait(100) } }
const site = await plain(BUILD, '127.0.0.1', 0); stops.push(() => site.stop())
const browser = await chrome(); stops.push(() => browser.close())
const cdp = await browser.newBrowserCDPSession()

/** Private and shared-out memory of a process, MB. */
const pss = (pid) => { try { return [...readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').matchAll(/^(?:Pss|SwapPss):\s+(\d+)/gm)].reduce((n, m) => n + Number(m[1]) / 1024, 0) | 0 } catch { return null } }
const processes = async () => (await cdp.send('SystemInfo.getProcessInfo')).processInfo
async function open(name, query, { from = null } = {}) {
  const was = new Set((await processes()).map((p) => p.id))
  const context = from?.context ?? await browser.newContext({ viewport: { width: 960, height: 540 }, deviceScaleFactor: 1 })
  const page = from?.page ?? await context.newPage()
  if (!from) {
    page.setDefaultTimeout(60_000)
    await mirrorPage(page)
    page.on('pageerror', (e) => check(false, `${name}: ${e.message.slice(0, 300)}`))
    page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/404|preload/.test(m.text()) || /listed with|joined|left/.test(m.text())) console.log(`    ${name}: ${m.text().slice(0, 400)}`) })
    page.on('dialog', (d) => void d.accept())
    await page.addInitScript(() => { globalThis.world = []; new BroadcastChannel('hosted-world').onmessage = (e) => { globalThis.world.push(e.data); if (globalThis.world.length > 400) globalThis.world.shift() } })
  }
  const asked = Date.now()
  await page.goto(`${site.url}/sf/index.html?${query}&name=${name}&first=0&fire=0&sound=0`)
  return { name, page, context, asked, was, pid: from?.pid ?? null }
}
async function playing(p, alone = false) {
  await p.page.waitForFunction((alone) => (alone || (globalThis.engine?.arrival?.state && globalThis.engine.arrival.state !== 'waiting')) && globalThis.engine?.seen?.near > 0 && !document.querySelector('#loading')?.checkVisibility(), alone, { timeout: 180_000, polling: 100 }).catch(async (e) => { await p.page.screenshot({ path: join(OUT, `${p.name}-not-in.png`) }).catch(() => {}); throw e })
  p.played = Date.now()
  // Which process is this page's: the renderer that came with it, and holds the most.
  if (!p.pid) p.pid = (await processes()).filter((x) => x.type === 'renderer' && !p.was.has(x.id)).map((x) => [pss(x.id), x.id]).sort((a, b) => b[0] - a[0])[0]?.[1]
}
/** What each thread of a process used of a core for a while, in hundredths. */
const threads = (pid) => { const out = {}; try { for (const t of readdirSync(`/proc/${pid}/task`)) { const s = readFileSync(`/proc/${pid}/task/${t}/stat`, 'utf8'), name = /\((.*)\)/.exec(s)[1], f = s.slice(s.lastIndexOf(')') + 2).split(' '); out[t] = [name, Number(f[11]) + Number(f[12])] } } catch { /* gone */ } return out }
/** Frames of a page for a while: how long each took, ms; and its memory. */
async function cost(p, what, seconds = 8) {
  const before = threads(p.pid)
  const f = await p.page.evaluate((s) => new Promise((done) => { const t = [], from = performance.now(); let last = from; const tick = (now) => { t.push(now - last); last = now; if (now - from < s * 1000) requestAnimationFrame(tick); else { t.shift(); t.sort((a, b) => a - b); const q = (x) => Math.round(t[Math.min(t.length - 1, Math.floor(t.length * x))] * 10) / 10; done({ fps: Math.round(t.length / s), p50: q(0.5), p95: q(0.95), p99: q(0.99), worst: q(1) }) } }; requestAnimationFrame(tick) }), seconds)
  const world = await p.page.evaluate(() => { const w = globalThis.world.filter((x) => x.wasm); return w.length ? { ...w.at(-1), wasm: Math.round(w.at(-1).wasm / 2 ** 20), worst: Math.max(...w.slice(-8).map((x) => x.worst)) } : null })
  const after = threads(p.pid), busy = Object.entries(after).map(([t, [name, n]]) => [name, Math.round((n - (before[t]?.[1] ?? 0)) / seconds)]).filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 9).map(([n, c]) => `${n} ${c}`).join(', ')
  note(`cost ${what}`, { busy, ...f, pss: pss(p.pid), ...(world ? { worldWasmMB: world.wasm, worldTicks: world.ticks, worldP50: +world.p50.toFixed(1), worldP99: +world.p99.toFixed(1), worldWorst: +world.worst.toFixed(1) } : {}) })
}
/** What the host's lines to its friends carry in all, headers too, KB a second. */
const carried = async (p, seconds = 6) => { const now = () => p.page.evaluate(async () => { const out = { sends: 0, hears: 0, friends: 0 }; for (const pc of globalThis.hosting.peers.values()) for (const s of (await pc.getStats()).values()) if (s.type === 'candidate-pair' && s.nominated) { out.sends += s.bytesSent; out.hears += s.bytesReceived; out.friends++ } return out }), a = await now(); await wait(seconds * 1000); const b = await now(); return { friends: b.friends, sends: +((b.sends - a.sends) / seconds / 1024).toFixed(1), hears: +((b.hears - a.hears) / seconds / 1024).toFixed(1) } }
const feet = (p) => p.page.evaluate(() => { const f = globalThis.engine.me.feet; return f && { at: [...f.at], yaw: f.yaw } })
const base = `lobbies=1&master=${encodeURIComponent(MASTER)}`

// ── Alone first, as anyone plays ──
let ada = await open('Ada', base)
await playing(ada, true)
note('alone: page open to playing, s', (ada.played - ada.asked) / 1000)
await wait(2000)
// A hole made alone, to be carried into the hosted world with where one stood.
const alone = await ada.page.evaluate(async () => {
  const e = globalThis.engine, r = JSON.parse(document.getElementById('realm').textContent).arrive.at
  e.me.walk(false); Object.assign(e.pose, { x: r[0] / 10 + 6, y: r[1] / 10 + 2, z: r[2] / 10 + 6, yaw: 0.4, pitch: -0.2 }); await new Promise((ok) => setTimeout(ok, 6000)); e.me.walk(true); await new Promise((ok) => setTimeout(ok, 1500))
  const struck = await e.blast(12); await new Promise((ok) => setTimeout(ok, 3000))
  const from = performance.now(), edits = e.world.done().map((x) => ({ edit: [...x.words], box: [...(x.box ?? [])] })), feet = e.me.feet?.at ?? [e.pose.x * 10, e.pose.y * 10, e.pose.z * 10]
  sessionStorage.setItem('hosting.left', JSON.stringify({ edits, at: [...feet], yaw: e.pose.yaw }))
  const near = []; if (struck) for (let x = -14; x <= 14; x += 2) for (let y = -14; y <= 14; y += 2) for (let z = -14; z <= 14; z += 2) { const c = struck.at.map((v, a) => Math.round(v + [x, y, z][a])); near.push([...c, e.kind(...c)]) }
  return { feet: [...feet], struck: struck?.at, edits: edits.length, ms: Math.round(performance.now() - from), bytes: sessionStorage.getItem('hosting.left').length, near }
})
note('carried from alone', { edits: alone.edits, bytes: alone.bytes, ms: alone.ms, struck: alone.struck })
await ada.page.screenshot({ path: join(OUT, 'alone-hole.png') })
await wait(4000)
await cost(ada, 'alone, before the button, same place')

// ── The button: the page goes again into a world of its own ──
ada = await open('Ada', `${base}&host=keep${has('proxy') ? '&proxy=1' : ''}`, { from: ada })
await ada.page.waitForFunction(() => globalThis.hosting?.lobby, null, { timeout: 60_000, polling: 50 }).catch(async (e) => { await ada.page.screenshot({ path: join(OUT, 'no-link.png') }); throw e })
await playing(ada)
const at = await ada.page.evaluate(() => ({ ...globalThis.hosting.at, lobby: globalThis.hosting.lobby, kept: globalThis.hosting.kept, ready: globalThis.world.find((w) => w.ready), core: globalThis.world.find((w) => w.core) }))
note('button to a link (phrase from the master), s', (at.link - ada.asked) / 1000)
note('button to the host in their own world, s', (at.in - ada.asked) / 1000)
note('button to the world ready for anyone, s', at.ready ? (at.ready.ready - ada.asked) / 1000 : null)
note('button to playing again, s', (ada.played - ada.asked) / 1000)
note('asked for, by the page itself (after its own load), then: s', Object.fromEntries(['worker', 'packs', 'opened', 'listed', 'link', 'open', 'in'].map((k) => [k, (at[k] - at.asked) / 1000]))); note('the host module asked, after the button, s', (at.asked - ada.asked) / 1000)
note('the world’s own start, ms', { core: at.core?.core, all: at.ready?.took })
await wait(3000)
{ const here = await feet(ada), same = await ada.page.evaluate((near) => near.filter(([x, y, z, k]) => (globalThis.engine.kind(x, y, z) === 0) === (k === 0)).length, alone.near)
  check(alone.near.length && same / alone.near.length > 0.97, `the hole made alone is in the hosted world: ${same} of ${alone.near.length} cells round it are as they were`)
  note('stands from where they stood, m', here ? +(Math.hypot(here.at[0] - alone.feet[0], here.at[2] - alone.feet[2]) / 10).toFixed(1) : null)
  await ada.page.screenshot({ path: join(OUT, 'hosted-hole.png') }) }
note('the link', { phrase: at.lobby.phrase, kept: at.kept })
await wait(6000)
await cost(ada, 'hosting, nobody else')

// ── A friend comes by the code ──
const bram = await open('Bram', `${base}&lobby=${at.lobby.code}`)
await bram.page.waitForFunction(() => globalThis.engine?.lobby?.you, null, { timeout: 200_000, polling: 50 }).catch(async (e) => { await bram.page.screenshot({ path: join(OUT, 'Bram-not-in.png') }); console.log(await bram.page.evaluate(() => document.getElementById('door-notice')?.textContent)); console.log(JSON.stringify(await ada.page.evaluate(() => ({ t: globalThis.hosting.transferred, p: globalThis.hosting.proxied, s: [...globalThis.hosting.peers.values()].map((x) => [x.connectionState, x.iceConnectionState]) })))); throw e })
note('friend: link opened to let in, s', (Date.now() - bram.asked) / 1000)
await playing(bram)
note('friend: link opened to playing, s', (bram.played - bram.asked) / 1000)
note('channels', await ada.page.evaluate(() => ({ handedOver: globalThis.hosting.transferred, proxied: globalThis.hosting.proxied, peer: [...globalThis.hosting.peers.values()].map((x) => x.connectionState) })))

const sees = (p, who) => p.page.waitForFunction((who) => globalThis.engine.folkHere().find((o) => o.name === who)?.at, who, { timeout: 20_000, polling: 100 }).then(async (h) => await h.jsonValue(), () => null)
const lookAt = (p, who) => p.page.evaluate((who) => { const e = globalThis.engine, o = e.folkHere().find((f) => f.name === who); if (o) Object.assign(e.pose, { yaw: Math.atan2(o.at[0] - e.pose.x * 10, -(o.at[2] - e.pose.z * 10)), pitch: -0.1 }) }, who)
const shot = async (what) => { for (const p of [ada, bram]) await p.page.screenshot({ path: join(OUT, `${what}-${p.name.toLowerCase()}.png`) }) }
check(!!(await sees(ada, 'Bram')) && !!(await sees(bram, 'Ada')), 'each has the other in their world')
await lookAt(ada, 'Bram'); await lookAt(bram, 'Ada'); await wait(1500)
await shot('meet')

// ── Walking, and how late the other sees it ──
const follow = (p, who) => p.page.evaluate((who) => { const out = []; globalThis.followed = out; const t = setInterval(() => { const e = globalThis.engine, a = who ? e.folkHere().find((f) => f.name === who)?.at : e.me.feet?.at; if (a) out.push([performance.timeOrigin + performance.now(), a[0], a[2]]) }, 5); setTimeout(() => clearInterval(t), 5000) }, who)
/** The shift that lays one path over the other best, ms. */
const lag = (truth, seen) => {
  const place = (path, t) => { let i = path.findIndex((x) => x[0] >= t); if (i <= 0) return null; const [a, b] = [path[i - 1], path[i]], k = (t - a[0]) / Math.max(1e-6, b[0] - a[0]); return [a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k] }
  let best = [Infinity, 0]
  for (let s = 0; s <= 1000; s += 5) { let sum = 0, n = 0; for (const [t, x, z] of seen) { const at = place(truth, t - s); if (at) { sum += Math.hypot(at[0] - x, at[1] - z); n++ } } if (n > 50 && sum / n < best[0]) best = [sum / n, s] }
  return { ms: best[1], offCm: +(best[0] * 10).toFixed(1) }
}
for (const [mover, other] of [[ada, bram], [bram, ada]]) {
  const was = (await feet(mover))?.at
  await Promise.all([follow(mover, null), follow(other, mover.name)])
  await mover.page.keyboard.down('KeyW'); await wait(1300); await mover.page.keyboard.up('KeyW'); await wait(500); await mover.page.keyboard.down('KeyS'); await wait(900); await mover.page.keyboard.up('KeyS')
  await wait(2800)
  const [truth, seen] = await Promise.all([mover, other].map((p) => p.page.evaluate(() => globalThis.followed))), is = (await feet(mover))?.at
  const far = Math.max(...truth.map((t) => Math.hypot(t[1] - was[0], t[2] - was[2])))
  check(far > 5, `${mover.name} walked ${(far / 10).toFixed(1)} m`)
  const shown = await other.page.evaluate((who) => globalThis.engine.folkHere().find((o) => o.name === who)?.at, mover.name)
  check(shown && Math.hypot(shown[0] - is[0], shown[2] - is[2]) < 3, `${other.name} sees ${mover.name} where they are (${shown ? (Math.hypot(shown[0] - is[0], shown[2] - is[2]) * 10).toFixed(0) : '?'} cm off)`)
  note(`${mover.name} moves, ${other.name} sees it after`, lag(truth, seen))
}
const trip = (p) => p.page.evaluate(async () => { const e = globalThis.engine, f = e.me.feet.at, t = []; for (let i = 0; i < 25; i++) { const a = performance.now(); await e.lobby.fetch(`/world/at?x=${Math.round(f[0])}&y=${Math.round(f[1])}&z=${Math.round(f[2])}`); t.push(performance.now() - a); await new Promise((r) => setTimeout(r, 70)) } t.sort((a, b) => a - b); return { p50: +t[12].toFixed(1), p95: +t[23].toFixed(1) } })
note('question to the world and back, host, ms', await trip(ada))
note('question to the world and back, friend, ms', await trip(bram))

// ── One hole, in both ──
const holesAt = []
for (const [maker, other] of [[bram, ada], [ada, bram]]) {
  await maker.page.evaluate(() => { const e = globalThis.engine; Object.assign(e.pose, { yaw: e.pose.yaw + 1.2, pitch: -0.35 }) }); await wait(700)
  const hole = await maker.page.evaluate(async () => { const e = globalThis.engine, v = e.view(); for (let d = 12; d < 400; d += 0.5) { const p = v.eye.map((x, a) => Math.round(x + v.forward[a] * d)); if (e.kind(...p)) { const at = p.map((x, a) => Math.round(x + v.forward[a] * 2)); return { at, kind: e.kind(...at) } } } return null })
  const same = await other.page.evaluate((h) => globalThis.engine.kind(...h.at), hole)
  const t = Date.now(), struck = await maker.page.evaluate(() => globalThis.engine.blast(12))
  const gone = (p) => p.page.waitForFunction((at) => globalThis.engine.kind(...at) === 0, hole.at, { timeout: 10_000, polling: 10 }).then(() => Date.now() - t, () => null)
  const [mine, theirs] = await Promise.all([gone(maker), gone(other)])
  check(hole.kind && same === hole.kind && mine !== null && theirs !== null, `${maker.name}'s hole at ${hole.at} (it was ${hole.kind}, and ${same} for ${other.name}) is in both: ${mine} ms and ${theirs} ms after`)
  if (hole) holesAt.push(hole.at)
  if (struck) note(`${maker.name}'s blast`, { at: struck.at, ms: struck.t })
}
await wait(2500)
await shot('hole')
await wait(1500)
await cost(ada, 'hosting, one friend’s page beside it (one GPU draws both)')
note('upload with one friend, KB/s: standing', await carried(ada))
{ const go = (async () => { for (let i = 0; i < 3; i++) for (const k of ['KeyW', 'KeyS']) { await bram.page.keyboard.down(k); await wait(900); await bram.page.keyboard.up(k) } })(); note('upload with one friend, KB/s: the friend walking', await carried(ada, 5)); await go }
note('friend page, memory MB', pss(bram.pid))
// Two more, who walk and ask, with no picture of their own: three friends.
const { wire } = await import('./lobby.mjs'), pin = JSON.parse(readFileSync(join(BUILD, 'sf/current.json'), 'utf8')).release, beat = [], extra = []; stops.push(() => beat.forEach(clearInterval))
const walker = async (i, f) => { const t = Date.now(), w = await wire(`Bot${i}`, { master: MASTER, lobby: at.lobby.code, pin, stops }); if (w.why) { check(false, `bot ${i}: ${w.why}`); return null } w.inAt = Date.now() - t; void w.fetch('/world/stream?from=0'); let a = i * 0.8; beat.push(setInterval(() => { a += 0.02; void w.fetch('/world/here', { method: 'POST', body: { at: [f[0] + Math.cos(a) * (30 + i * 12), f[1], f[2] + Math.sin(a) * (30 + i * 12)], yaw: a, pitch: 0, feet: true } }) }, 100)); return w }
for (const i of [0, 1]) { const w = await walker(i, (await feet(ada)).at); if (w) extra.push(w) }
await wait(4000)
note('two more let in after, ms', extra.map((w) => w.inAt))
await cost(ada, 'hosting, three friends (one with a page on the same GPU)')
note('upload with three friends, KB/s', await carried(ada))
for (const t of beat.splice(0)) clearInterval(t)
await wait(300); for (const w of extra) w.close()
// What a friend's page holds of the city, for when its host is gone: kept in the tab, which draws nothing meanwhile.
const copy = await bram.page.evaluate(() => { const e = globalThis.engine, edits = e.world.done().map((x) => ({ edit: [...x.words], box: [...(x.box ?? [])] })), f = e.me.feet; const text = JSON.stringify({ edits, at: [...f.at], yaw: f.yaw }); sessionStorage.setItem('hosting.left', text); return { edits: edits.length, bytes: text.length } })
const theirs = await ada.page.evaluate(() => globalThis.engine.world.done().map((x) => [...x.words].join()).join('|')), his = await bram.page.evaluate(() => globalThis.engine.world.done().map((x) => [...x.words].join()).join('|'))
check(theirs === his, `the friend's page holds all that was done to the city, in the same order (${copy.edits} edits, ${copy.bytes} bytes)`)
const cells = await ada.page.evaluate((at) => { const out = []; for (const [cx, cy, cz] of at) for (let x = -14; x <= 14; x += 2) for (let y = -14; y <= 14; y += 2) for (let z = -14; z <= 14; z += 2) out.push([cx + x, cy + y, cz + z, globalThis.engine.kind(cx + x, cy + y, cz + z)]); return out }, holesAt)
await bram.page.goto('about:blank')
await wait(1500)

// ── More friends: seven who walk and ask, with no picture of their own ──
const bots = Number(arg('bots', '7')); globalThis.bots = []
if (bots) {
  const f = (await feet(ada)).at, here = []
  for (let i = 0; i < bots; i++) {
    const w = await walker(i + 2, f); if (!w) break
    here.push(w); globalThis.bots.push(w)
    if ([0, 2, bots - 1].includes(i)) { await wait(5000); await cost(ada, `hosting, ${i + 1} walking friend${i ? 's' : ''}, no other page`); note(`upload, ${i + 1} walking, KB/s`, await carried(ada)) }
  }
  note('friends here', here.length)
  await ada.page.screenshot({ path: join(OUT, 'seven-ada.png') })
}
const stood = await ada.page.evaluate(() => { const e = globalThis.engine; return { at: [...e.me.feet.at], yaw: e.pose.yaw, pitch: e.pose.pitch } })
note('world log and door', await ada.page.evaluate(() => new Promise((r) => { const w = globalThis.hosting.worker; w.addEventListener('message', (e) => { if (e.data.stats) r(e.data.stats) }); w.postMessage({ stats: true }) })))
// ── The host's tab goes and comes again: the same words, the same city ──
const holes = await ada.page.evaluate(() => globalThis.engine.world.done().length)
for (const t of beat.splice(0)) clearInterval(t)
await wait(300); for (const b of globalThis.bots ?? []) b.close()
ada = await open('Ada', `${base}&host=keep`, { from: ada })
await ada.page.waitForFunction(() => globalThis.hosting?.lobby, null, { timeout: 60_000, polling: 50 })
const next = await ada.page.evaluate(() => ({ at: globalThis.hosting.at, lobby: globalThis.hosting.lobby, kept: globalThis.hosting.kept }))
check(next.kept && next.lobby.phrase === at.lobby.phrase, `opened again it has the same words (${next.lobby.phrase}), ${(next.at.link - ada.asked) / 1000} s after`)
await playing(ada); await wait(3000)
{ const same = await ada.page.evaluate((near) => near.filter(([x, y, z, k]) => (globalThis.engine.kind(x, y, z) === 0) === (k === 0)).length, alone.near)
  check(same / alone.near.length > 0.97, `and the hole made alone (${same} of ${alone.near.length} cells), and ${await ada.page.evaluate(() => globalThis.engine.world.done().length)} edits of ${holes}`) }
await ada.context.close()
await wait(2000)
// ── The host is gone: the friend goes on from their own copy ──
const heir = await open('Bram', `${base}&host=keep`, { from: bram })
await heir.page.waitForFunction(() => globalThis.hosting?.lobby, null, { timeout: 60_000, polling: 50 })
note('the friend hosts from their copy: a link after, s', await heir.page.evaluate((t) => (globalThis.hosting.at.link - t) / 1000, heir.asked))
await playing(heir); await wait(3000); note('and plays after, s', (heir.played - heir.asked) / 1000)
{ const same = await heir.page.evaluate((c) => c.filter(([x, y, z, k]) => (globalThis.engine.kind(x, y, z) === 0) === (k === 0)).length, [...cells, ...alone.near]), all = cells.length + alone.near.length
  check(same / all > 0.97, `all three holes are in the city the friend goes on with (${same} of ${all} cells)`); await heir.page.screenshot({ path: join(OUT, 'heir.png') }) }
await heir.context.close()
await wait(2000)
// ── Alone at the same place, in a page as new, for what hosting is measured against ──
const solo = await open('Solo', base)
await playing(solo, true)
await solo.page.evaluate(async ({ at, yaw, pitch }) => { const e = globalThis.engine; e.me.walk(false); Object.assign(e.pose, { x: at[0] / 10, y: at[1] / 10 + 2, z: at[2] / 10, yaw, pitch }); await new Promise((r) => setTimeout(r, 4000)); e.me.walk(true) }, stood)
await wait(8000)
await cost(solo, 'alone at the same place')
await solo.page.screenshot({ path: join(OUT, 'solo.png') })
done()
