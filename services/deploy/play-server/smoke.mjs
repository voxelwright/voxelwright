// The shared server as friends meet it (#2353, #2386): two browsers open its link, give a name and the password, and end
// up in one world. Every step is a click or a key; the page's state is only read.
//
//   # what is about to ship, all of it here on ports 6700+: a page built for this master, the bundle's master and server
//   WORLD_MASTER=https://localhost:6701 node services/deploy/assemble.mjs --world-only --realm engine/dist-sf
//   node services/deploy/play-server/smoke.mjs --bundle dist-play --page services/deploy/dist-world
//   # the one that is live
//   node services/deploy/play-server/smoke.mjs --url https://voxels.world/<phrase> --master https://<master> --password-file f
//
// It fails unless: the master lists the server, locked, with its phrase; its /host, /bans and the rest are closed to a
// stranger; the list in the game shows it with how far it is; a wrong password is refused and the right one lets both in,
// one from the link and one from that list; each page gets past its loading screen and sees the other; who comes back is
// not asked again; and the password is in no address and no request. --shots <dir> keeps pictures. With --ride they also
// play a little: one has a car brought, both get in, they drive, and the other takes the wheel (a minute more). With --hurt
// one shoots the other till they lie there, and helps them up again (under a minute).
import { execFileSync, spawn } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { createServer as createSecure } from 'node:https'
import { tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { arg, chrome, has, shotBuffer } from '../../../engine/test/kit.mjs'
import { mirrorPage } from '../../../engine/test/lib/mirror.mjs'
import { MIME_TYPES } from '../../../engine/http-util.mjs'

const failures = [], stops = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const finish = (code) => { for (const s of stops.reverse()) { try { s() } catch { /* gone */ } } process.exit(code) }
for (const ev of ['unhandledRejection', 'uncaughtException']) process.on(ev, (e) => { console.error(`  FAIL ${e?.stack ?? e}`); finish(1) })
const shots = arg('shots', '')
if (shots) mkdirSync(shots, { recursive: true })

/** The page's own headers (assemble.mjs `_headers`): its policy decides whether it may reach the master at all. */
function pageHeaders(page) {
  const rules = []
  for (const raw of existsSync(join(page, '_headers')) ? readFileSync(join(page, '_headers'), 'utf8').split('\n') : []) {
    if (!raw.trim() || raw.startsWith('#')) continue
    if (!/^\s/.test(raw)) { rules.push({ of: raw.trim(), set: [] }); continue }
    const at = raw.indexOf(':')
    rules.at(-1).set.push([raw.slice(0, at).trim(), raw.slice(at + 1).trim()])
  }
  return (path) => Object.fromEntries(rules.filter((r) => (r.of.endsWith('*') ? path.startsWith(r.of.slice(0, -1)) : r.of === path)).flatMap((r) => r.set))
}

/** Runs a bundle here: the site as Cloudflare serves it, the master behind front.caddy's rules, and the server. */
async function local(bundle, page) {
  const home = mkdtempSync(join(tmpdir(), 'voxelwright-play-'))
  stops.push(() => rmSync(home, { recursive: true, force: true }))
  const run = (cmd, argv) => { const p = spawn(cmd, argv, { cwd: home, stdio: ['ignore', 'pipe', 'pipe'] }); stops.push(() => p.kill('SIGKILL')); for (const s of [p.stdout, p.stderr]) s.on('data', (d) => process.stdout.write(`    ${String(d).trimEnd().slice(0, 300)}\n`)); return p }
  const secret = (name, text) => { const f = join(home, name); writeFileSync(f, `${text}\n`, { mode: 0o600 }); return f }
  run(join(bundle, 'master', 'village-master'), ['--listen', '127.0.0.1:6700', '--hosts-listen', '127.0.0.1:6704', '--behind-proxy', 'x-real-ip', '--phrase-key-file', secret('phrase-key', 'a rehearsal has a key of its own, forty characters long')])
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(home, 'key.pem'), '-out', join(home, 'cert.pem')], { stdio: 'ignore' })
  const front = createSecure({ key: readFileSync(join(home, 'key.pem')), cert: readFileSync(join(home, 'cert.pem')) }, (req, res) => {
    const { pathname } = new URL(req.url, 'http://x'), get = ['GET', 'OPTIONS'].includes(req.method) && /^\/(ice|lobbies(\/.*)?)$/.test(pathname), joins = ['POST', 'OPTIONS'].includes(req.method) && /^\/lobbies\/[A-Za-z0-9-]{1,48}\/join$/.test(pathname)
    if (!get && !joins) return void res.writeHead(404).end()
    req.pipe(request({ port: 6700, method: req.method, path: req.url, headers: { ...req.headers, 'x-real-ip': '127.0.0.1' } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) }))
  })
  const headers = pageHeaders(page)
  const site = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x'), path = /^\/[a-z]+-[a-z]+-[a-z]+$/.test(pathname) || pathname === '/' ? '/index.html' : decodeURIComponent(pathname)
    const file = resolve(page, `.${path}`), stored = /^\/(releases|bay)\//.test(path) && existsSync(`${file}.br`)
    if (!file.startsWith(page + sep) || !(stored || (existsSync(file) && statSync(file).isFile()))) return void res.writeHead(404).end()
    res.writeHead(200, { ...headers(pathname), 'Content-Type': MIME_TYPES[extname(file)] ?? 'application/octet-stream', ...(stored ? { 'Content-Encoding': 'br' } : {}) })
    createReadStream(stored ? `${file}.br` : file).pipe(res)
  })
  for (const [port, s] of [[6701, front], [6702, site]]) { await new Promise((done) => s.listen(port, 'localhost', done)); stops.push(() => s.close()) }
  const passwordFile = secret('password', 'kettle-moss-17')
  run(join(bundle, 'server', 'bin', 'voxelwright-server'), ['--world', join(home, 'world.log'), '--port', '6703', '--release', 'http://localhost:6702/current.json', '--master', 'http://127.0.0.1:6704', '--name', 'Rehearsal', '--password-file', passwordFile, '--admin-password-file', secret('admin', 'amber-lantern-42'), '--ice-ports', '6710-6741', '--ping-port', '6742'])
  return { url: 'http://localhost:6702', master: 'https://localhost:6701', passwordFile }
}

const bundle = arg('bundle', '')
const target = bundle ? await local(resolve(bundle), resolve(arg('page', 'services/deploy/dist-world'))) : { url: arg('url', '').replace(/\/$/, ''), master: arg('master', '').replace(/\/$/, ''), passwordFile: arg('password-file', '') }
if (!target.url || !target.master || !target.passwordFile) { console.error('give --bundle <dir> and --page <dir>, or --url, --master and --password-file'); finish(2) }
const password = readFileSync(target.passwordFile, 'utf8').replace(/\r?\n$/, '')
// (The rehearsal's certificate is its own.)
if (bundle) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

const origin = new URL(target.url).origin
let wanted = new URL(target.url).pathname.slice(1), listed = null
for (const until = Date.now() + 90_000; Date.now() < until && !listed; await new Promise((r) => setTimeout(r, 500))) {
  const all = await fetch(`${target.master}/lobbies`).then((r) => r.json(), () => null)
  listed = all?.lobbies?.find((l) => (wanted ? l.phrase === wanted : l.phrase)) ?? null
}
if (!listed) { check(false, 'the master lists the server'); finish(1) }
wanted = listed.phrase
check(listed.locked === true && !!listed.ping, `the master lists "${listed.name}" as ${wanted}, locked, with a way to ask how far it is`)
for (const [method, path] of [['GET', '/host'], ['GET', '/bans'], ['GET', '/'], ['DELETE', `/lobbies/${wanted}`]]) check((await fetch(`${target.master}${path}`, { method })).status === 404, `${method} ${path.replace(wanted, '<phrase>')} is closed to a stranger`)
check(await new Promise((done) => { const ws = new WebSocket(`${target.master.replace(/^http/, 'ws')}/host`); ws.onopen = () => { ws.close(); done(false) }; ws.onerror = () => done(true) }), 'a stranger cannot register a server of their own beside this one')

const browser = await chrome()
stops.push(() => browser.close())
const requests = []
async function opened(name) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, ignoreHTTPSErrors: !!bundle }), page = await context.newPage()
  page.setDefaultTimeout(180_000)
  if (shots) await mirrorPage(page)
  page.on('request', (r) => requests.push(`${r.url()} ${r.postData() ?? ''}`))
  page.on('pageerror', (e) => console.log(`    ${name}'s page: ${e.message.slice(0, 200)}`))
  // Cloudflare puts its own analytics script into pages it serves, and the page's policy keeps it out: not a fault.
  page.on('console', (m) => { if (/Content Security Policy|CORS/.test(m.text()) && !m.text().includes('https://static.cloudflareinsights.com/')) { check(false, `${name}'s page: ${m.text().slice(0, 200)}`) } })
  // (The city is drawn by the GPU, which a plain screenshot leaves white: kit.mjs `shotBuffer`, mirror.mjs.)
  return { name, page, shot: async (what, city = false) => { if (shots) writeFileSync(join(shots, `${name}-${what}.png`), city ? await shotBuffer(page, { requireCanvas: true }) : await page.screenshot()) } }
}
const isIn = (page) => page.waitForFunction(() => globalThis.engine?.lobby?.you, null, { polling: 250 })
/** One friend, from the link to the world. `wrong`: a wrong password is tried first. `list`: by way of the game's list of servers. */
async function friend(name, { wrong = false, list = false } = {}) {
  const p = await opened(name), { page, shot } = p, from = Date.now()
  await page.goto(`${origin}/${wanted}`)
  await page.waitForSelector('#lobbies-pw', { state: 'visible' })
  check(true, `${name}: the link opens a card for "${(await page.textContent('#lobbies .to')).trim()}" in ${((Date.now() - from) / 1000).toFixed(1)} s`)
  await shot('1-link')
  if (list) {
    await page.click('#lobbies .k-list')
    const row = `#lobbies-rows label[data-id="${listed.id}"]`
    const far = await page.waitForFunction((r) => /^\d+ ms$/.exec(document.querySelector(`${r} .ms`)?.textContent.trim() ?? '')?.[0], row, { timeout: 15_000, polling: 100 }).then((h) => h.jsonValue(), () => null)
    check(!!far && (await page.textContent(row)).includes(listed.name), `${name}: the list in the game shows "${listed.name}", ${far} away`)
    await shot('1-list')
    await page.click(row)
    await page.click('#lobbies .k-join')
    await page.waitForSelector('#lobbies-pw', { state: 'visible' })
  }
  await page.fill('#lobbies-name', name)
  if (wrong) {
    await page.fill('#lobbies-pw', 'not the password')
    await page.click('#lobbies .k-go')
    await page.waitForFunction(() => /wrong/i.test(document.querySelector('#lobbies-pw-line')?.textContent ?? ''))
    check(await page.evaluate(() => !globalThis.engine?.lobby?.you), `${name}: a wrong password is refused ("${await page.textContent('#lobbies-pw-line')}")`)
    await shot('2-wrong')
  }
  await page.fill('#lobbies-pw', password)
  await page.press('#lobbies-pw', 'Enter')
  await isIn(page)
  check(true, `${name}: the password lets them in, ${Math.round((Date.now() - from) / 1000)} s after opening the link`)
  return p
}
/** In the world, not on its way there: the loading screen is gone and the ground near them is drawn. */
async function arrives(p) {
  const from = Date.now()
  const inside = await p.page.waitForFunction(() => { const l = document.querySelector('#loading'); return !l?.checkVisibility() && globalThis.engine?.seen?.near > 0 }, null, { timeout: 240_000, polling: 250 }).then(() => true, () => false)
  check(inside, `${p.name} is in the city, the loading screen gone, ${Math.round((Date.now() - from) / 1000)} s after the password`)
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
// (Asked again and again from here: the site's policy lets no page wait by itself on words handed to it.)
const until = async (p, ask, what, a = null) => { for (const end = Date.now() + 30_000; Date.now() < end; await wait(80)) if (await p.page.evaluate(ask, a)) return check(true, what); check(false, what); throw new Error(what) }
/** Waits till both pages draw at a pace to aim at, a minute at the most: one that is still building its city is no hand to aim with, and slow to be hit. */
async function steady() {
  const paces = () => Promise.all([ada, bram].map((p) => p.page.evaluate(() => new Promise((done) => { let n = 0; const from = performance.now(), step = () => { n++; const been = performance.now() - from; if (been < 1000) requestAnimationFrame(step); else done(Math.round(n / been * 1000)) }; requestAnimationFrame(step) }))))
  let now = await paces()
  for (const end = Date.now() + 60_000; Date.now() < end && Math.min(...now) < 15;) now = await paces()
  console.log(`  (the pages draw ${now.join(' and ')} pictures a second${Math.min(...now) < 15 ? ': this machine is too busy for what follows' : ''})`)
}
/** One shoots the other till they lie there, goes over to them and helps them up, and they walk. The mouse and the keys a person has. */
async function hurt() {
  const from = Date.now(), both = (what) => Promise.all([ada, bram].map((p) => p.shot(what, true)))
  /** Ada looks at Bram as her page draws him, `up` cells above his feet: how far he is and whether she sees him, or null. */
  const looks = (up) => ada.page.evaluate((up) => {
    const e = globalThis.engine, o = e.folkHere().find((o) => o.name === 'Bram'), f = e.me.feet?.at
    if (!o || !f) return null
    const v = e.view(), d = [o.at[0] - v.eye[0], o.at[1] + up - v.eye[1], o.at[2] - v.eye[2]], l = Math.hypot(...d)
    // (Where the eye looks is the pose and the gun's kick: pulled down by as much as it climbs.)
    const kick = Math.asin(Math.max(-1, Math.min(1, v.forward[1] / Math.hypot(...v.forward)))) - e.pose.pitch
    Object.assign(e.pose, { yaw: Math.atan2(d[0], -d[2]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) - Math.max(0, Math.min(0.4, kick)) })
    let seen = true
    for (let s = 45; s < l - 12 && seen; s++) if (e.kind(...v.eye.map((c, i) => Math.floor(c + d[i] * s / l)))) seen = false
    return { far: Math.hypot(o.at[0] - f[0], o.at[2] - f[2]), seen, down: o.doing.down }
  }, up)
  /** On her way to him till `near` cells off, and with a line to him where that is asked. */
  const goes = async (near, line) => {
    let there = await looks(10)
    await ada.page.keyboard.down('KeyW')
    for (const end = Date.now() + 25_000; Date.now() < end && there && !(there.far < near && (!line || there.seen)); there = await looks(10)) await wait(40)
    await ada.page.keyboard.up('KeyW'); await wait(300)
    return there?.far ?? Infinity
  }
  const says = (p, id) => p.page.evaluate((id) => { const el = document.querySelector(`#${id} span`); return el?.checkVisibility() ? el.textContent : '' }, id)
  const out = () => bram.page.evaluate(() => globalThis.engine.hurt.out)
  try {
    await goes(120, true)
    await ada.page.mouse.move(640, 360)
    // (Whoever has just come, or was hurt a moment ago, cannot be hurt for some seconds: she shoots on.)
    for (const end = Date.now() + 25_000; Date.now() < end && !await out();) { await looks(11); await ada.page.mouse.down(); await wait(140); await looks(11); await ada.page.mouse.up(); await wait(60) }
    await until(bram, () => globalThis.engine.hurt.out, 'Ada shoots Bram, and he goes down')
    await until(ada, () => globalThis.engine.folkHere().find((o) => o.name === 'Bram')?.doing.down, 'her page sees him lie there too')
    const near = await goes(12, false)
    await until(ada, () => { const el = document.querySelector('#help-up span'); return el?.checkVisibility() && /Bram/.test(el.textContent) }, `she walks up to him (${(near / 10).toFixed(1)} m), and is offered to help him up`)
    await ada.page.keyboard.down('KeyF')
    await until(bram, () => globalThis.engine.hurt.helper === 'Ada', 'F held, his page has her helping him')
    await wait(500)
    check(/Helping Bram up/.test(await says(ada, 'help-up')) && /Ada is helping you up/.test(await says(bram, 'knocked-out')), 'both read who helps whom')
    if (shots) await both('6-helps')
    await until(bram, () => { const h = globalThis.engine.hurt; return !h.out && h.health >= 29 && h.health < 60 }, 'he is up again, where he lay')
    await ada.page.keyboard.up('KeyF')
    await wait(2200)
    const feet = () => bram.page.evaluate(() => globalThis.engine.me.feet && [...globalThis.engine.me.feet.at]), was = await feet()
    // (Whichever way is free.)
    let far = 0
    for (const k of ['KeyS', 'KeyA', 'KeyD']) { if (far > 10) break; await bram.page.keyboard.down(k); await wait(1200); await bram.page.keyboard.up(k); const now = await feet(); far = was && now ? Math.hypot(now[0] - was[0], now[2] - was[2]) : 0 }
    check(far > 10, `and walks (${(far / 10).toFixed(1)} m)`)
    await until(ada, () => globalThis.engine.folkHere().find((o) => o.name === 'Bram')?.doing.down === false, 'on her page he is on his feet')
  } catch (e) {
    console.log(`  told: ${JSON.stringify(await ada.page.evaluate(() => globalThis.engine.fired))}; Bram ${JSON.stringify(await bram.page.evaluate(() => globalThis.engine.hurt))}; from her ${JSON.stringify(await looks(11))}`)
    await both('hurt-failed'); if (!failures.length) check(false, String(e.message).slice(0, 300))
  }
  await ada.page.keyboard.up('KeyF'); await ada.page.keyboard.up('KeyW'); await ada.page.mouse.up()
  console.log(`  (hurt and helped up in ${Math.round((Date.now() - from) / 1000)} s)`)
}
/** What two friends do first: a car, both in it, a street of driving, and the wheel handed over. Keys only. */
async function ride() {
  const both = async (what) => { for (const p of [ada, bram]) await p.shot(what) }
  const carAt = (p, id) => p.page.evaluate((id) => { const e = globalThis.engine, c = e.alive.things.find((t) => t.ref === id); return c && [...e.alive.where(c).at] }, id)
  const walks = async (p, id) => {
    await p.page.keyboard.down('KeyW')
    for (const end = Date.now() + 25_000; Date.now() < end; await wait(60)) if (await p.page.evaluate((at) => { const e = globalThis.engine, f = e.me.feet?.at; if (!f || !at) return true; Object.assign(e.pose, { yaw: Math.atan2(at[0] - f[0], f[2] - at[2]), pitch: -0.12 }); return Math.hypot(at[0] - f[0], at[2] - f[2]) < 26 }, await carAt(p, id))) break
    await p.page.keyboard.up('KeyW'); await wait(300); await p.page.keyboard.press('KeyF')
  }
  try {
    await ada.page.keyboard.press('KeyG')
    await until(ada, () => !!globalThis.engine.myCar(), 'Ada has a car brought')
    const id = await ada.page.evaluate(() => globalThis.engine.myCar().id)
    await until(bram, (id) => globalThis.engine.alive.things.some((t) => t.ref === id), 'Bram has it too', id)
    await wait(1500)
    await walks(ada, id); await until(ada, () => globalThis.engine.alive.seat === 'driver', 'Ada is at the wheel')
    await walks(bram, id); await until(bram, () => !!globalThis.engine.alive.riding && globalThis.engine.alive.seat !== 'driver', 'Bram sits in the same car')
    const from = await carAt(ada, id)
    await ada.page.keyboard.down('KeyW'); await wait(2600); await both('4-ride'); await wait(700); await ada.page.keyboard.up('KeyW')
    // (On the brake until it stands: F in a car that still rolls is a jump out of it, and they slide.)
    const far = (p, q) => Math.hypot(p[0] - q[0], p[2] - q[2]) / 10
    await ada.page.keyboard.down('Space')
    for (let last = await carAt(ada, id), end = Date.now() + 15_000; Date.now() < end;) { await wait(400); const now = await carAt(ada, id), step = far(last, now); last = now; if (step < 0.1) break }
    await ada.page.keyboard.up('Space')
    const [a, b] = await Promise.all([ada, bram].map((p) => carAt(p, id)))
    check(far(from, a) > 20 && far(a, b) < 5, `they drove ${far(from, a).toFixed(0)} m, their car in one place on both pages (${far(a, b).toFixed(1)} m apart)`)
    await ada.page.keyboard.press('KeyF'); await until(ada, () => !!globalThis.engine.me.feet, 'Ada gets out')
    const out = await ada.page.evaluate(() => [...globalThis.engine.me.feet.at])
    // (Again if need be: the seat is free only once the other's leaving has come round.)
    for (let n = 0; n < 12 && await bram.page.evaluate(() => globalThis.engine.alive.seat !== 'driver'); n++) { await bram.page.keyboard.press('KeyR'); await wait(1000) }
    await until(bram, () => globalThis.engine.alive.seat === 'driver', 'Bram takes the wheel')
    await wait(4000)
    const now = await ada.page.evaluate(() => globalThis.engine.me.feet && [...globalThis.engine.me.feet.at])
    check(!!now && far(out, now) < 10, `Ada stands where they got out (${now ? far(out, now).toFixed(0) : '?'} m from it)`)
    await both('5-after')
  } catch (e) { await both('ride-failed'); if (!failures.length) check(false, String(e.message).slice(0, 300)) }
}
// One after the other: two new browsers building their shaders at once on one GPU measure that GPU, not the server.
const ada = await friend('Ada', { wrong: true }); await arrives(ada)
const bram = await friend('Bram', { list: true }); await arrives(bram)
for (const p of [ada, bram]) {
  const sees = await p.page.waitForFunction(() => globalThis.engine.others >= 1, null, { timeout: 60_000, polling: 250 }).then(() => true, () => false)
  check(sees, `${p.name} sees the other`)
  await p.page.waitForTimeout(8000)
  await p.shot('3-world', true)
}
// Back through the link: this browser gave the password, so it is not asked for it again.
await bram.page.goto(`${origin}/${wanted}`)
const again = await Promise.race([isIn(bram.page).then(() => 'in'), bram.page.waitForSelector('#lobbies-pw', { state: 'visible' }).then(() => 'asked')])
check(again === 'in', 'Bram opens the link again and is let straight in')
await arrives(bram)
check(!requests.some((r) => r.includes(password) || r.includes(encodeURIComponent(password))), 'the password is in no address and no request: it went to the server alone')
if (has('hurt')) { await steady(); await hurt() }
if (has('ride')) await ride()
console.log(failures.length ? `\nplay-server: ${failures.length} failed` : '\nplay-server: ok')
finish(failures.length ? 1 : 0)
