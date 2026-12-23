// SPIKE (#2447, hosting): can Firefox host at all? The page of together-hosting-away.mjs, and one friend on the wire.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { firefox } from 'playwright'
import { here } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { wire } from './lobby.mjs'
const CACHE = join(homedir(), '.cache', 'vw-together'), BUILD = join(CACHE, createHash('sha256').update(resolve(here)).digest('hex').slice(0, 12)), wait = (ms) => new Promise((r) => setTimeout(r, ms)), stops = []
const over = (c) => { for (const s of stops.reverse()) try { s() } catch { /* gone */ } setTimeout(() => process.exit(c), 500) }
for (const ev of ['unhandledRejection', 'uncaughtException']) process.on(ev, (e) => { console.log('FAIL', String(e?.stack ?? e).slice(0, 700)); over(1) })
setTimeout(() => { console.log('FAIL over a minute'); over(1) }, 60_000).unref()
const site = await plain(BUILD, '127.0.0.1', 0); stops.push(() => site.stop())
const port = 21000 + Math.floor(Math.random() * 9000), MASTER = `http://127.0.0.1:${port}`, m = spawn(join(CACHE, 'master/release/village-master'), ['--listen', `127.0.0.1:${port}`], { stdio: 'ignore' }); stops.push(() => m.kill('SIGKILL'))
await wait(500)
const b = await firefox.launch(); stops.push(() => b.close())
console.log('Firefox', b.version())
const page = await b.newPage(); page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/could not be read/.test(m.text())) console.log('  page:', m.text().slice(0, 300)) }); page.on('pageerror', (e) => console.log('  page error:', e.message))
await page.goto(`${site.url}/sf/away.html`)
await page.waitForFunction(() => globalThis.start); await page.evaluate((o) => globalThis.start(o), { master: MASTER, name: 'Ada', keep: true })
await page.waitForFunction(() => globalThis.kept.ready && globalThis.hosting.lobby, null, { timeout: 20_000 })
const h = await page.evaluate(() => ({ lobby: globalThis.hosting.lobby, kept: globalThis.hosting.kept, ms: globalThis.hosting.at.link - globalThis.hosting.at.asked, at: JSON.parse(document.getElementById('realm').textContent).arrive.at.map(Math.round) }))
console.log('hosting: link after', h.ms, 'ms; kept', h.kept)
const pin = JSON.parse(readFileSync(join(BUILD, 'sf/current.json'), 'utf8')).release, t = performance.now(), w = await wire('Bram', { master: MASTER, lobby: h.lobby.code, pin, stops })
console.log('a friend:', w.why ?? `in after ${Math.round(performance.now() - t)} ms`, JSON.stringify(await page.evaluate(() => ({ handedOver: globalThis.hosting.transferred, proxied: globalThis.hosting.proxied, states: [...globalThis.hosting.peers.values()].map((x) => x.connectionState) }))))
if (!w.why) console.log('  asks the world:', (await w.fetch(`/world/at?x=${h.at[0]}&y=${h.at[1]}&z=${h.at[2]}`)).text.slice(0, 120))
over(0)
