// SPIKE (#2447, hosting): what becomes of a host's Worker when its tab goes behind another: its clock, the page's clock,
// and a friend's round trip over a data channel the Worker holds. Blank pages, no GPU: a browser as people run it, none
// of a test browser's flags that keep hidden tabs awake.   node test/together-hosting-hidden.mjs [seconds]
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const seconds = Number(process.argv[2] ?? 400), wait = (ms) => new Promise((r) => setTimeout(r, ms))
const page = `<title>x</title><script>
const says = new BroadcastChannel('s'), host = location.pathname === '/host'
const pc = new RTCPeerConnection(); globalThis.pc = pc
pc.onicecandidate = (e) => e.candidate && says.postMessage({ to: !host, ice: e.candidate.toJSON() })
says.onmessage = async ({ data: m }) => { if (m.to !== host) return
  if (m.ice) return pc.addIceCandidate(m.ice)
  if (m.offer) { await pc.setRemoteDescription(m.offer); await pc.setLocalDescription(await pc.createAnswer()); says.postMessage({ to: false, answer: pc.localDescription.toJSON() }) }
  if (m.answer) await pc.setRemoteDescription(m.answer) }
if (host) {
  let ticks = 0, last = performance.now(), worst = 0; setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last); last = n; ticks++ }, 16)
  const w = new Worker(URL.createObjectURL(new Blob([\`
    let ticks = 0, last = performance.now(), worst = 0
    setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last); last = n; ticks++ }, 16)
    let frames = 0; const frame = () => { frames++; requestAnimationFrame(frame) }; requestAnimationFrame(frame)
    onmessage = ({ data }) => { if (data.channel) data.channel.onmessage = (e) => { if (data.channel.readyState === 'open') data.channel.send(e.data) }; else { postMessage({ ticks, worst: Math.round(worst), frames }); ticks = 0; worst = 0; frames = 0 } }\`])))
  pc.ondatachannel = ({ channel }) => w.postMessage({ channel }, [channel])
  globalThis.read = () => new Promise((r) => { w.onmessage = (e) => { r({ seen: document.visibilityState, page: { ticks, worst: Math.round(worst) }, worker: e.data }); ticks = 0; worst = 0 }; w.postMessage({}) })
} else {
  const ch = pc.createDataChannel('x'); let trips = []
  ch.onopen = () => setInterval(() => ch.send(String(performance.now())), 100)
  ch.onmessage = (e) => trips.push(performance.now() - Number(e.data))
  globalThis.go = async () => { await pc.setLocalDescription(await pc.createOffer()); says.postMessage({ to: true, offer: pc.localDescription.toJSON() }) }
  globalThis.read = () => { trips.sort((a, b) => a - b); const r = { seen: document.visibilityState, trips: trips.length, p50: +trips[trips.length >> 1]?.toFixed(1), worst: +trips.at(-1)?.toFixed(1) }; trips = []; return r }
}</script>`
const s = createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(page) }).listen(0, '127.0.0.1'); await new Promise((r) => s.once('listening', r))
const dir = mkdtempSync(join(homedir(), '.cache/vw-together/hidden-'))
const b = spawn(chromium.executablePath(), ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'], { stdio: 'ignore' })
const over = () => { b.kill('SIGKILL'); s.close(); setTimeout(() => { rmSync(dir, { recursive: true, force: true }); process.exit() }, 300) }
for (let i = 0; !existsSync(join(dir, 'DevToolsActivePort')); i++) { if (i > 100) { console.log('no browser'); over() } await wait(100) }
const [port, path] = readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n'), ws = new WebSocket(`ws://127.0.0.1:${port}${path}`)
await new Promise((r) => { ws.onopen = r })
let n = 0; const asked = new Map(); ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { asked.get(m.id)?.(m); asked.delete(m.id) } }
const say = (method, params = {}, sessionId) => new Promise((r) => { asked.set(++n, (m) => r(m.result ?? m.error)); ws.send(JSON.stringify({ id: n, method, params, sessionId })) })
const tab = async (at, more = {}) => { const { targetId } = await say('Target.createTarget', { url: `http://127.0.0.1:${s.address().port}${at}`, ...more }), { sessionId } = await say('Target.attachToTarget', { targetId, flatten: true }); await wait(500); return { targetId, run: async (x) => (await say('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }, sessionId)).result?.value } }
const host = await tab('/host'), friend = await tab('/friend')
await say('Target.activateTarget', { targetId: host.targetId })
await friend.run('go()'); await wait(1500)
await host.run('read()'); await friend.run('read()')
await wait(5000)
console.log('in front  ', JSON.stringify(await host.run('read()')), JSON.stringify(await friend.run('read()')))
// The friend's tab in front of the host's, in one window: the host's is hidden, as behind any other tab.
await say('Target.activateTarget', { targetId: friend.targetId })
await wait(1000); await host.run('read()'); await friend.run('read()')
const from = Date.now()
for (const at of [10, 60, 330, 390].filter((x) => x <= seconds)) { await wait(at * 1000 - (Date.now() - from) - 10_000); await host.run('read()'); await friend.run('read()'); await wait(10_000); console.log(`hidden ${at} s`, JSON.stringify(await host.run('read()')), JSON.stringify(await friend.run('read()'))) }
over()
