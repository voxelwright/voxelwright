// The play server as friends meet it (#2353): two browsers open the one link, type a name, wait for the game to ask for
// the password, and end up in one world. Every step is a click or a key; the page's state is only read.
//
//   node services/deploy/play-server/smoke.mjs --bundle dist-play                      # the bundle, run here on ports 6700+
//   node services/deploy/play-server/smoke.mjs --url https://<host> --password-file f  # the one that is live
//
// It fails unless: /play names the server; a wrong password is refused and the right one lets both in; each page gets
// past its loading screen and sees the other; the master's /host is closed to a stranger; and the password is in no address or request. --shots <dir> keeps pictures.
import { spawn } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { arg, chrome, shotBuffer } from '../../../engine/test/kit.mjs'
import { mirrorPage } from '../../../engine/test/lib/mirror.mjs'
import { MIME_TYPES } from '../../../engine/http-util.mjs'

const failures = [], stops = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const finish = (code) => { for (const s of stops.reverse()) { try { s() } catch { /* gone */ } } process.exit(code) }
for (const ev of ['unhandledRejection', 'uncaughtException']) process.on(ev, (e) => { console.error(`  FAIL ${e?.stack ?? e}`); finish(1) })
const shots = arg('shots', '')
if (shots) mkdirSync(shots, { recursive: true })

/** Runs a bundle here with play.caddy's routes: the public ones, and the listener only this machine has. */
async function local(bundle) {
  const home = mkdtempSync(join(tmpdir(), 'voxelwright-play-')), page = join(bundle, 'page')
  stops.push(() => rmSync(home, { recursive: true, force: true }))
  const run = (cmd, argv, env = {}) => { const p = spawn(cmd, argv, { cwd: home, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); stops.push(() => p.kill('SIGKILL')); for (const s of [p.stdout, p.stderr]) s.on('data', (d) => process.stdout.write(`    ${String(d).trimEnd().slice(0, 300)}\n`)); return p }
  run(join(bundle, 'master', 'village-master'), ['--listen', '127.0.0.1:6700', '--behind-proxy', 'x-real-ip'])
  const serve = (inside) => createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (/^\/(lobbies(\/.*)?|ice)$/.test(url.pathname)) return void req.pipe(request({ port: 6700, method: req.method, path: req.url, headers: { ...req.headers, 'x-real-ip': '127.0.0.1' } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) }))
    if (url.pathname === '/' && !url.search) return void res.writeHead(302, { Location: '/play' }).end()
    const file = resolve(page, `.${url.pathname === '/play' ? '/play.html' : url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)}`)
    const stored = /^\/(releases|bay)\//.test(url.pathname) && existsSync(`${file}.br`)
    if (!file.startsWith(page + sep) || !(stored || (existsSync(file) && statSync(file).isFile()))) return void res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': MIME_TYPES[extname(file)] ?? 'application/octet-stream', ...(stored ? { 'Content-Encoding': 'br' } : {}) })
    createReadStream(stored ? `${file}.br` : file).pipe(res)
  }).on('upgrade', (req, socket) => {
    if (!inside || req.url !== '/host') return socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
    request({ port: 6700, path: '/host', headers: { ...req.headers, 'x-real-ip': '127.0.0.1' } }).on('upgrade', (r, up) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(r.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`)
      up.pipe(socket).pipe(up); for (const s of [up, socket]) s.on('error', () => {})
    }).end()
  })
  for (const [port, inside] of [[6701, false], [6702, true]]) { const s = serve(inside); await new Promise((done) => s.listen(port, '127.0.0.1', done)); stops.push(() => s.close()) }
  const secret = (name, text) => { const f = join(home, name); writeFileSync(f, `${text}\n`, { mode: 0o600 }); return f }
  const passwordFile = secret('password', 'kettle-moss-17')
  run(join(bundle, 'server', 'bin', 'voxelwright-server'), ['--world', join(home, 'world.log'), '--port', '6703', '--release', 'http://127.0.0.1:6702/current.json', '--master', 'http://127.0.0.1:6702', '--name', 'Rehearsal', '--password-file', passwordFile, '--admin-password-file', secret('admin', 'amber-lantern-42'), '--ice-ports', '6710-6741'])
  return { url: 'http://127.0.0.1:6701', passwordFile }
}

const bundle = arg('bundle', '')
const target = bundle ? await local(resolve(bundle)) : { url: arg('url', '').replace(/\/$/, ''), passwordFile: arg('password-file', '') }
if (!target.url || !target.passwordFile) { console.error('give --bundle <dir>, or --url and --password-file'); finish(2) }
const password = readFileSync(target.passwordFile, 'utf8').replace(/\r?\n$/, '')

const refused = await new Promise((done) => { const ws = new WebSocket(`${target.url.replace(/^http/, 'ws')}/host`); ws.onopen = () => { ws.close(); done(false) }; ws.onerror = () => done(true) })
check(refused, 'a stranger cannot register a server of their own beside this one (/host is closed)')

const browser = await chrome()
stops.push(() => browser.close())
const requests = []
/** One friend, from the link to the world. `wrong`: a wrong password is tried first. */
async function friend(name, wrong) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } }), page = await context.newPage()
  page.setDefaultTimeout(180_000)
  if (shots) await mirrorPage(page)
  page.on('request', (r) => requests.push(`${r.url()} ${r.postData() ?? ''}`))
  page.on('pageerror', (e) => console.log(`    ${name}'s page: ${e.message.slice(0, 200)}`))
  // (The city is drawn by the GPU, which a plain screenshot leaves white: kit.mjs `shotBuffer`, mirror.mjs.)
  const shot = async (what, city = false) => { if (shots) writeFileSync(join(shots, `${name}-${what}.png`), city ? await shotBuffer(page, { requireCanvas: true }) : await page.screenshot()) }
  const from = Date.now()
  await page.goto(`${target.url}/`)
  await page.waitForSelector('#join button:not([disabled])')
  await shot('1-link')
  check(await page.evaluate(() => location.pathname === '/play'), `${name}: the bare address is the join page, which finds "${await page.textContent('#name')}"`)
  await page.fill('#who', name)
  await page.click('#join button')
  await page.waitForSelector('#lobbies-pw', { state: 'visible' })
  await shot('2-password')
  if (wrong) {
    await page.fill('#lobbies-pw', 'not the password')
    await page.click('#lobbies .k-join')
    await page.waitForFunction(() => /wrong|not the/i.test(document.querySelector('#lobbies .join-line')?.textContent ?? ''))
    check(await page.evaluate(() => !globalThis.engine?.lobby?.you), `${name}: a wrong password is refused ("${await page.textContent('#lobbies .join-line')}")`)
    await page.waitForSelector('#lobbies .k-join:not([disabled])')
    await page.waitForTimeout(2500)
  }
  await page.fill('#lobbies-pw', password)
  await page.click('#lobbies .k-join')
  await page.waitForFunction(() => globalThis.engine?.lobby?.you, null, { polling: 250 })
  check(true, `${name}: the password lets them in, ${Math.round((Date.now() - from) / 1000)} s after opening the link`)
  return { name, page, shot }
}
/** In the world, not on its way there: the loading screen is gone and the ground near them is drawn. */
async function arrives(p) {
  const from = Date.now()
  const inside = await p.page.waitForFunction(() => { const l = document.querySelector('#loading'); return !l?.checkVisibility() && globalThis.engine?.seen?.near > 0 }, null, { timeout: 240_000, polling: 250 }).then(() => true, () => false)
  check(inside, `${p.name} is in the city, the loading screen gone, ${Math.round((Date.now() - from) / 1000)} s after the password`)
}
// One after the other: two new browsers building their shaders at once on one GPU measure that GPU, not the server.
const ada = await friend('Ada', true); await arrives(ada)
const bram = await friend('Bram', false); await arrives(bram)
for (const p of [ada, bram]) {
  const sees = await p.page.waitForFunction(() => globalThis.engine.others >= 1, null, { timeout: 60_000, polling: 250 }).then(() => true, () => false)
  check(sees, `${p.name} sees the other`)
  await p.page.waitForTimeout(8000)
  await p.shot('3-world', true)
}
check(!requests.some((r) => r.includes(password) || r.includes(encodeURIComponent(password))), 'the password is in no address and no request: it went to the server alone')
console.log(failures.length ? `\nplay-server: ${failures.length} failed` : '\nplay-server: ok')
finish(failures.length ? 1 : 0)
