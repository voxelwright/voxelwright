// SPIKE (#2447, hosting): a host whose tab is behind another for ten minutes. The hosted world of page/host on a page
// that draws nothing, San Francisco in its Workers, the real master: in a browser as people run it, not one of a test's
// that keeps every tab awake, and with nothing attached to the tab meanwhile (a debugger keeps a tab from being frozen).
// Then a friend joins.  No GPU.   (The game built before, as for together-hosting-bare.mjs.)
//   node test/together-hosting-away.mjs [--minutes 10] [--friend] [--saver] [--lock]
//     --friend  a friend is there all the while    --saver  asks the browser to freeze hidden tabs as when it saves energy
//               (Chromium 158 without a window did not: the control tab was not frozen either, so that run proves nothing)
//     --lock    the page holds a Web Lock                  --freeze the tab is frozen by hand, as a browser may at any time
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { arg, has, here } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { buildHost } from '../page/host/build.mjs'
import { wire } from './lobby.mjs'

const CACHE = join(homedir(), '.cache', 'vw-together'), BUILD = join(CACHE, createHash('sha256').update(resolve(here)).digest('hex').slice(0, 12))
const minutes = Number(arg('minutes', '10')), who = ['friend', 'saver', 'lock', 'freeze'].filter(has).join('+') || 'alone'
const wait = (ms) => new Promise((r) => setTimeout(r, ms)), stops = [], note = (what, v) => console.log(`${who}: ${what}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
const over = (code) => { for (const s of stops.reverse()) { try { s() } catch { /* gone */ } } setTimeout(() => process.exit(code), 600) }
for (const ev of ['unhandledRejection', 'uncaughtException']) process.on(ev, (e) => { console.log(`${who}: FAIL`, String(e?.stack ?? e).slice(0, 900)); over(1) })
process.on('SIGTERM', () => over(143))
if (!existsSync(join(BUILD, 'assets/host-bare.js')) || has('host-only')) {
  await buildHost({ root: here, out: BUILD, bare: readdirSync(join(BUILD, 'assets')).find((f) => /^core-.*\.wasm$/.test(f)) })
  if (has('host-only') && minutes === 0) process.exit(0)
}
const realm = /<script type="application\/json" id="realm">.*?<\/script>/s.exec(readFileSync(join(BUILD, 'sf/index.html'), 'utf8'))[0]
writeFileSync(join(BUILD, 'sf/away.html'), `<!doctype html><title>away</title>${realm}<script type="module">
const kept = globalThis.kept = { frozen: 0, resumed: 0, page: { ticks: 0, worst: 0 }, world: { said: 0, worst: 0, late: 0 } }
let last = performance.now(), told = 0
document.addEventListener('freeze', () => kept.frozen++); document.addEventListener('resume', () => kept.resumed++)
setInterval(() => { const n = performance.now(); kept.page.worst = Math.max(kept.page.worst, Math.round(n - last)); last = n; kept.page.ticks++ }, 1000)
new BroadcastChannel('hosted-world').onmessage = (e) => { const m = e.data; if (m.ready) kept.ready = true; if (!m.wasm) return; if (told) kept.world.worst = Math.max(kept.world.worst, Math.round(m.at - told)); told = m.at; kept.world.said++; kept.world.late = Math.max(kept.world.late, Math.round(m.worst)) }
globalThis.read = () => { const r = structuredClone({ ...kept, seen: document.visibilityState, line: globalThis.hosting?.lobby ? 'listed' : 'none' }); kept.page = { ticks: 0, worst: 0 }; kept.world = { said: 0, worst: 0, late: 0 }; return r }
globalThis.start = async (o) => { if (o.lock) void navigator.locks.request('hosting', () => new Promise(() => {})); const { host } = await import('../assets/host-bare.js'); globalThis.door = await host(o); return door.you }</script>`)
// A tab with nothing to keep it awake, busy as a game is: whether this browser freezes hidden tabs at all.
writeFileSync(join(BUILD, 'sf/control.html'), `<!doctype html><title>control</title><script>let frozen = 0; document.addEventListener('freeze', () => frozen++); setInterval(() => { const t = performance.now(); while (performance.now() - t < 200); }, 400); globalThis.read = () => ({ frozen, seen: document.visibilityState })</script>`)
const site = await plain(BUILD, '127.0.0.1', 0); stops.push(() => site.stop())
const port = 21000 + Math.floor(Math.random() * 9000), MASTER = `http://127.0.0.1:${port}`
const m = spawn(join(CACHE, 'master/release/village-master'), ['--listen', `127.0.0.1:${port}`, '--registrations-per-minute', '100', '--joins-per-minute', '1000', '--lookups-per-minute', '5000', '--max-connections-per-addr', '64'], { stdio: 'ignore' }); stops.push(() => m.kill('SIGKILL'))
for (let i = 0; i < 100; i++) { try { await fetch(MASTER); break } catch { await wait(50) } }
const dir = mkdtempSync(join(CACHE, 'tmp/away-'))
const b = spawn(chromium.executablePath(), ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${dir}`, ...(has('saver') ? ['--enable-features=FreezingOnBatterySaver,FreezingOnBatterySaverForTesting'] : []), 'about:blank'], { stdio: 'ignore' })
stops.push(() => { b.kill('SIGTERM'); setTimeout(() => { b.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }) }, 400) })
for (let i = 0; !existsSync(join(dir, 'DevToolsActivePort')); i++) { if (i > 100) throw new Error('no browser'); await wait(100) }
const [bp, path] = readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n'), ws = new WebSocket(`ws://127.0.0.1:${bp}${path}`)
await new Promise((r) => { ws.onopen = r })
let n = 0; const asked = new Map(); ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { asked.get(m.id)?.(m); asked.delete(m.id) } }
const say = (method, params = {}, sessionId) => new Promise((r) => { asked.set(++n, (m) => r(m.result ?? m.error)); ws.send(JSON.stringify({ id: n, method, params, sessionId })) })
/** Runs something in a tab with a debugger attached for as long as that takes, and no longer. */
const run = async (targetId, expression) => { const { sessionId } = await say('Target.attachToTarget', { targetId, flatten: true }), r = await say('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId); await say('Target.detachFromTarget', { sessionId }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 600)); return r.result?.value }
const { targetId: host } = await say('Target.createTarget', { url: `${site.url}/sf/away.html` })
await wait(1500)
await run(host, `start(${JSON.stringify({ master: MASTER, name: 'Ada', keep: true, lock: has('lock') })})`)
let l = null; for (let i = 0; i < 200 && !l; i++) { l = await run(host, 'kept.ready && hosting.lobby ? { lobby: hosting.lobby, at: JSON.parse(document.getElementById("realm").textContent).arrive.at } : null'); await wait(100) }
if (!l) throw new Error('no link')
const pin = JSON.parse(readFileSync(join(BUILD, 'sf/current.json'), 'utf8')).release, [x, y, z] = l.at.map(Math.round)
const comes = async (name) => {
  const t = performance.now(), w = await wire(name, { master: MASTER, lobby: l.lobby.code, pin, stops })
  if (w.why) return { why: w.why }
  const inAt = Math.round(performance.now() - t); void w.fetch('/world/stream?from=0')
  return { w, inAt, trips: async (k = 20) => { const out = []; for (let i = 0; i < k; i++) { const s = performance.now(), r = await w.fetch(`/world/at?x=${x}&y=${y}&z=${z}`); out.push(r.status === 200 ? performance.now() - s : Infinity); await wait(70) } out.sort((a, b) => a - b); return { p50: +out[k >> 1].toFixed(1), worst: +out[k - 1].toFixed(1) } } }
}
let friend = null, lost = null
if (has('friend')) { friend = await comes('Bram'); if (friend.why) throw new Error(friend.why); void friend.w.gone.then((why) => { lost = why }); let a = 0; const beat = setInterval(() => { a += 0.05; void friend.w.fetch('/world/here', { method: 'POST', body: { at: [x + Math.round(Math.cos(a) * 60), y, z + Math.round(Math.sin(a) * 60)], yaw: a, pitch: 0, feet: true } }) }, 100); stops.push(() => clearInterval(beat)); note('in front, the friend’s question and answer, ms', await friend.trips()) }
await wait(5000)
note('in front', await run(host, 'read()'))
const control = has('saver') ? (await say('Target.createTarget', { url: `${site.url.replace('127.0.0.1', 'localhost')}/sf/control.html` })).targetId : null
await say('Target.createTarget', { url: 'about:blank' }) // In front of it, in the same window.
await wait(1500); const hid = await run(host, 'read()'); if (hid.seen !== 'hidden') throw new Error(`the tab is ${hid.seen}`)
if (has('freeze')) { const { sessionId } = await say('Target.attachToTarget', { targetId: host, flatten: true }); await say('Page.enable', {}, sessionId); note('frozen by hand', await say('Page.setWebLifecycleState', { state: 'frozen' }, sessionId)) }
const from = Date.now(); let gaps = 0, asks = 0, worst = null
while (Date.now() - from < minutes * 60_000) {
  await wait(Math.min(15_000, minutes * 60_000 - (Date.now() - from)))
  asks++; const r = await fetch(`${MASTER}/lobbies/${l.lobby.code}`); if (!r.ok) gaps++
  if (friend) { const t = await friend.trips(5); worst = Math.max(worst ?? 0, t.worst) }
}
note(`hidden ${minutes} min, the master still had it`, `${asks - gaps} of ${asks} times`)
if (friend) note('the friend there all the while', { lost, worstTrip: worst, last: await friend.trips() })
const late = await comes('Cleo')
note('a friend who comes now, the tab still hidden', late.why ? { refused: late.why } : { inAfterMs: late.inAt, trips: await late.trips(), ground: (await late.w.fetch(`/world/at?x=${x}&y=${y}&z=${z}`)).text.slice(0, 120) })
if (control) note('the control tab', await run(control, 'read()'))
if (!has('freeze')) note('hidden all that time', await run(host, 'read()'))
if (has('freeze')) { const { sessionId } = await say('Target.attachToTarget', { targetId: host, flatten: true }); await say('Page.setWebLifecycleState', { state: 'active' }, sessionId) }
await say('Target.activateTarget', { targetId: host }); await wait(3000)
note('back in front', await run(host, 'read()'))
if (late.why) { for (let i = 0; i < 60; i++) { const r = await fetch(`${MASTER}/lobbies/${l.lobby.phrase}`); if (r.ok) { l.lobby.code = l.lobby.phrase; note('found again by the same words', { sAfter: 3 + i / 2 }); break } await wait(500) } const again = await comes('Cleo'); note('and one who comes after that', again.why ? { refused: again.why } : { inAfterMs: again.inAt }) }
over(0)
