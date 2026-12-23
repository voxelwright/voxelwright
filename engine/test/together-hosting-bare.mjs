// SPIKE (#2447, hosting): the hosted world alone: the page's half of it (page/host/start.ts) on a page that draws
// nothing, San Francisco in its Workers, the real master, and friends on the wire (test/lobby.mjs). No GPU. What a host's
// Workers cost with 1 to 7 friends, how long a join takes, how late a word comes, and a hole made by one told to all.
//   node test/together-hosting-bare.mjs [--proxy]      (the game built by together.mjs or together-hosting.mjs before)
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { has, here } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { buildHost } from '../page/host/build.mjs'
import { wire } from './lobby.mjs'

const CACHE = join(homedir(), '.cache', 'vw-together'), BUILD = join(CACHE, createHash('sha256').update(resolve(here)).digest('hex').slice(0, 12))
const wait = (ms) => new Promise((r) => setTimeout(r, ms)), stops = [], note = (what, v) => console.log(`  ${what}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
const over = (code) => { for (const s of stops.reverse()) { try { s() } catch { /* gone */ } } setTimeout(() => process.exit(code), 300) }
for (const ev of ['unhandledRejection', 'uncaughtException']) process.on(ev, (e) => { console.log('FAIL', String(e?.stack ?? e).slice(0, 900)); over(1) })
setTimeout(() => { console.log('FAIL over 4 minutes'); over(1) }, 240_000).unref()
const core = readdirSync(join(BUILD, 'assets')).find((f) => /^core-.*\.wasm$/.test(f))
await buildHost({ root: here, out: BUILD, bare: core })
const realm = /<script type="application\/json" id="realm">.*?<\/script>/s.exec(readFileSync(join(BUILD, 'sf/index.html'), 'utf8'))[0]
writeFileSync(join(BUILD, 'sf/bare.html'), `<!doctype html><title>bare</title>${realm}<script type="module">globalThis.start = async (o) => { const { host } = await import('../assets/host-bare.js'); globalThis.world = []; new BroadcastChannel('hosted-world').onmessage = (e) => world.push(e.data); globalThis.door = await host(o); return door.you }</script>`)
const site = await plain(BUILD, '127.0.0.1', 0); stops.push(() => site.stop())
const port = 21000 + Math.floor(Math.random() * 9000), MASTER = `http://127.0.0.1:${port}`
const m = spawn(join(CACHE, 'master/release/village-master'), ['--listen', `127.0.0.1:${port}`, '--registrations-per-minute', '100', '--joins-per-minute', '1000', '--lookups-per-minute', '5000', '--max-connections-per-addr', '64'], { stdio: 'ignore' }); stops.push(() => m.kill('SIGKILL'))
for (let i = 0; i < 100; i++) { try { await fetch(MASTER); break } catch { await wait(50) } }
const browser = await chromium.launch({ channel: 'chromium', args: ['--disable-gpu'] }); stops.push(() => browser.close())
const cdp = await browser.newBrowserCDPSession(), context = await browser.newContext(), page = await context.newPage()
page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/could not be read/.test(m.text())) console.log('    page:', m.text().slice(0, 300)) }); page.on('pageerror', (e) => console.log('    page error:', e.message))
await page.goto(`${site.url}/sf/bare.html`)
const pid = async () => { const all = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.filter((p) => p.type === 'renderer'); return all.map((p) => [pss(p.id), p.id]).sort((a, b) => b[0] - a[0])[0][1] }
const threads = (p) => { const out = {}; for (const t of readdirSync(`/proc/${p}/task`)) try { const s = readFileSync(`/proc/${p}/task/${t}/stat`, 'utf8'), f = s.slice(s.lastIndexOf(')') + 2).split(' '); out[t] = [/\((.*)\)/.exec(s)[1], Number(f[11]) + Number(f[12])] } catch { /* gone */ } return out }
const pss = (p) => { try { return [...readFileSync(`/proc/${p}/smaps_rollup`, 'utf8').matchAll(/^(?:Pss|SwapPss):\s+(\d+)/gm)].reduce((n, m) => n + Number(m[1]) / 1024, 0) | 0 } catch { return 0 } }
page.on('response', (r) => { if (r.status() >= 400) console.log('    ', r.status(), r.url().replace(/[0-9a-f]{64}/g, '<sha>')) }); page.on('requestfailed', (r) => console.log('    failed', r.url().replace(/[0-9a-f]{64}/g, '<sha>'), r.failure()?.errorText))
const small = Object.fromEntries((await cdp.send('SystemInfo.getProcessInfo')).processInfo.map((p) => [p.id, pss(p.id)]))
const from = Date.now()
await page.evaluate(({ master, proxy }) => globalThis.start({ master, name: 'Ada', keep: true, proxy }), { master: MASTER, proxy: has('proxy') })
await page.waitForFunction(() => globalThis.hosting.lobby, null, { polling: 10 })
const h = await page.evaluate(() => ({ at: globalThis.hosting.at, lobby: globalThis.hosting.lobby, kept: globalThis.hosting.kept }))
note('from asked, ms', Object.fromEntries(['worker', 'packs', 'opened', 'listed', 'link', 'in'].map((k) => [k, h.at[k] - h.at.asked])))
await page.waitForFunction(() => globalThis.world.some((w) => w.ready), null, { timeout: 60_000 })
note('the world ready, ms', await page.evaluate(() => globalThis.world.find((w) => w.ready).ready - globalThis.hosting.at.asked))
const p0 = await pid(), bare = small[p0] ?? 0
note('the page before, MB', bare)
const cost = async (what, seconds = 6) => { const a = threads(p0); await wait(seconds * 1000); const b = threads(p0), w = await page.evaluate(() => globalThis.world.filter((x) => x.wasm).slice(-6)); note(`cost ${what}`, { MB: pss(p0) - bare, wasmMB: Math.round(w.at(-1).wasm / 2 ** 20), coreShare: Object.entries(b).map(([t, [n, c]]) => [n, Math.round((c - (a[t]?.[1] ?? 0)) / seconds)]).filter(([, c]) => c >= 1).sort((x, y) => y[1] - x[1]).map((x) => x.join(' ')).join(', '), tickP99: +Math.max(...w.map((x) => x.p99)).toFixed(1), tickWorst: +Math.max(...w.map((x) => x.worst)).toFixed(1) }) }
await wait(1500); await cost('nobody else')
note('ground', (await (await page.evaluateHandle(() => globalThis.door.fetch('/world/ground').then((r) => r.text()))).jsonValue()).slice(0, 700))
note('at', await page.evaluate(async () => { const a = JSON.parse(document.getElementById('realm').textContent).arrive.at.map(Math.round); return (await globalThis.door.fetch(`/world/at?x=${a[0]}&y=${a[1]}&z=${a[2]}`)).text() }))
if (has('short')) { console.log(JSON.stringify(await page.evaluate(() => globalThis.world.filter((x) => x.url)), null, 0).replaceAll('},{', '},\n{')); over(0); await wait(5000) }
const pin = JSON.parse(readFileSync(join(BUILD, 'sf/current.json'), 'utf8')).release, bots = [], at = await page.evaluate(() => JSON.parse(document.getElementById('realm').textContent).arrive.at)
/** What every friend's line carries, both ways, headers and all: what a relay would carry for them. */
const carried = async () => { const now = () => page.evaluate(async () => { let up = 0, down = 0; for (const pc of globalThis.hosting.peers.values()) for (const s of (await pc.getStats()).values()) if (s.type === 'candidate-pair' && s.nominated) { up += s.bytesSent; down += s.bytesReceived } return [up, down] }), a = await now(); await wait(5000); const b = await now(); return { sends: +((b[0] - a[0]) / 5120).toFixed(1), hears: +((b[1] - a[1]) / 5120).toFixed(1) } }
const beats = []; stops.push(() => beats.forEach(clearInterval))
for (let i = 0; i < 7; i++) {
  const t = performance.now(), w = await wire(`Bot${i}`, { master: MASTER, lobby: h.lobby.code, pin, stops })
  if (w.why) { console.log(`FAIL bot ${i}: ${w.why}`); break }
  const inAt = performance.now() - t; bots.push(w); void w.fetch('/world/stream?from=0')
  let a = i, n = 0
  beats.push(setInterval(() => { a += 0.05; void w.fetch('/world/here', { method: 'POST', body: { at: [Math.round(at[0] + Math.cos(a) * 60), at[1], Math.round(at[2] + Math.sin(a) * 60)], yaw: a, pitch: 0, feet: true } }).then((r) => { if (r.status !== 202 && r.status !== 200 && !n++) console.log('    here:', r.status, r.text) }) }, 100))
  if ([0, 3, 6].includes(i)) { await wait(1500); note(`${i + 1} walking: what the host sends and hears in all, KB/s`, await carried())
    const trips = []; for (let k = 0; k < 15; k++) { const s = performance.now(); await w.fetch(`/world/at?x=${Math.round(at[0])}&y=${Math.round(at[1])}&z=${Math.round(at[2])}`); trips.push(performance.now() - s); await wait(70) } trips.sort((x, y) => x - y); note(`friend ${i + 1}: let in after ${Math.round(inAt)} ms; question and answer, ms`, { p50: +trips[7].toFixed(1), worst: +trips[14].toFixed(1) }); await cost(`${i + 1} walking friend${i ? 's' : ''}`) }
}
// One of them makes a hole: told to all.
const was = bots.map((b) => b.frames().length), said = (await bots[0].fetch(`/world/look?x=${Math.round(at[0])}&y=${Math.round(at[1]) + 40}&z=${Math.round(at[2])}&dx=0&dy=-1&dz=0`)).text
note('looked down', said)
const y = JSON.parse(said)
const hole = y.at ?? y.cell, s = performance.now(), r = await bots[0].fetch('/world/ask', { method: 'POST', body: { blast: hole, radius: 12 } })
await wait(400)
const kinds = await Promise.all(bots.map((b) => b.fetch(`/world/at?x=${hole[0]}&y=${hole[1]}&z=${hole[2]}`).then((x) => JSON.parse(x.text).kind)))
note('a hole', { status: r.status, ms: Math.round(performance.now() - s - 400), hole, kindNow: kinds, toldTo: bots.filter((b, i) => b.frames().slice(was[i]).some((f) => f.data.blast)).length })
await cost('a moment after a blast')
note('kept on disk', await page.evaluate(() => new Promise((r) => { const w = globalThis.hosting.worker; w.addEventListener('message', (e) => { if (e.data.stats) r(e.data.stats.fsCost) }); w.postMessage({ stats: true }) })))
note('friends in', bots.length)
// The first of them goes 1.5 km off, to ground nobody has had yet. (Playwright keeps every tab awake: hidden is together-hosting-hidden.mjs.)
if (has('far')) {
  clearInterval(beats[0])
  const far = [Math.round(at[0]) - 15000, 1500, Math.round(at[2])], s = performance.now()
  const walk = setInterval(() => void bots[0].fetch('/world/here', { method: 'POST', body: { at: far, yaw: 0, pitch: 0, feet: false } }), 100); stops.push(() => clearInterval(walk))
  let r = null; while (performance.now() - s < 30_000) { r = await bots[0].fetch(`/world/at?x=${far[0]}&y=${far[1]}&z=${far[2]}`); if (r.status === 200 && /"ground":\d/.test(r.text)) break; await wait(50) }
  note('new ground 1.5 km off, had after ms', [Math.round(performance.now() - s), r.status, r.text.slice(0, 160)])
  await cost('7 friends, one far off')
}
over(0)
