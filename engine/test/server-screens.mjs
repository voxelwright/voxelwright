// The servers' screens (#2386, page/lobbies.ts, latency.ts, join-link.ts) in a browser with no GPU: a bare page that
// runs the game's own join (start-join.ts) and the console, at the address a friend's link has. The states first,
// on a master that says what it is told to; then the whole way in on the real master with a real server.mjs.
//
//   node test/server-screens.mjs [--ports 6700] [--shots <dir>] [--backdrop <picture>] [--only states|join|game]
//        [--release dist-sf-lobby]   the built game as well: how long from the address to a card one can type in;
//                               with `--only game`, on a GPU, that link to the city and back out (npm run lobby)
//
// It fails unless:
//   - what people type or paste (a phrase as they write it, a link to this site, a code) is read, and a link to another
//     site, half a phrase or markup is not;
//   - a ping measures a server behind a line 60 ms long as 60 to 90 ms, and one that says nothing is null within 2.5 s;
//     an address that is not an IP and a port is never asked;
//   - the list has every server at once, before any ping is back: those one can join first, then by how many are there,
//     then by how far; another release is shown as Updating and cannot be picked, by the keyboard either; a name of
//     markup is text; empty, unreachable and full say so;
//   - `/foggy-pelican-trolley` asks a newcomer for a name and a password, once; a wrong password keeps the name; a
//     right one is in; the page loaded again is in with nothing asked; the server started again, the page is back by
//     itself; a kick ends it, and does not come back; leaving goes to `/`; nothing asks with the browser's own dialog;
//   - the password is in no address, storage, DOM text, console line or request but the hello.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { brotliCompressSync, constants } from 'node:zlib'
import { answerPings } from '../ping.mjs'
import { plain } from '../player/serve.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { arg, chrome, here, loadPlaywright, serve, shotBuffer } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const PORTS = Number(arg('ports', '6700')), port = (n) => PORTS + n, only = arg('only', '')
const release = arg('release', ''), shots = arg('shots', ''), backdrop = arg('backdrop', '')
if (shots) mkdirSync(shots, { recursive: true })
const scratch = mkdtempSync(join(tmpdir(), 'engine-screens-')), stops = []
let ending = false
const finish = (code) => { if (ending) return; ending = true; for (const s of stops.reverse()) { try { s() } catch { /* gone */ } } rmSync(scratch, { recursive: true, force: true }); process.exit(code) }
for (const e of ['uncaughtException', 'unhandledRejection']) process.on(e, async (x) => {
  console.error(x)
  // What each page showed as it stopped.
  for (const c of globalThis.pages?.() ?? []) for (const p of c.pages()) console.error(`    ${p.url()}: ${await p.evaluate(() => (document.querySelector('#lobbies[open]') ?? document.body).innerText.replace(/\s+/g, ' ').slice(0, 300)).catch(() => 'gone')}`)
  finish(1)
})
setTimeout(() => { console.error('  FAIL over 4 minutes'); finish(1) }, 240_000).unref()

// ── What is typed or pasted ──
globalThis.location ??= new URL('https://game.example/')
const { joinOf, awayFrom, linkTo } = await import('../page/join-link.ts')
const SITE = 'https://game.example/', PHRASE = 'foggy-pelican-trolley', CODE = 'a1b2c3d4e5f6g7h8i9j0'
for (const typed of [PHRASE, ' Foggy Pelican  Trolley ', 'FOGGY-pelican-trolley', 'foggy_pelican.trolley', `game.example/${PHRASE}`, `https://game.example/${PHRASE}/`, `https://www.game.example/Foggy-Pelican-Trolley?x=1#y`, `/${PHRASE}`.replace('/', 'game.example/'), `https://game.example/?join=${PHRASE}`, 'https://game.example/foggy%20pelican%20trolley']) assert.equal(joinOf(typed, SITE), PHRASE, typed)
for (const typed of ['', 'foggy-pelican', 'foggy-pelican-trolley-car', 'foggy-pel1can-trolley', `https://evil.example/${PHRASE}`, `javascript:${PHRASE}`, '<b>-pelican-trolley', `https://game.example/studio`, `https://game.example.evil.example/${PHRASE}`, 'a'.repeat(400), 'a1b2c3d4e5f6']) assert.equal(joinOf(typed, SITE), null, typed)
assert.equal(joinOf(CODE.toUpperCase(), SITE), CODE)
assert.equal(joinOf(`https://game.example/?lobby=${CODE}`, SITE), CODE)
assert.equal(awayFrom(`https://game.example/${PHRASE}?quality=1&join=${PHRASE}`), 'https://game.example/?quality=1')
assert.equal(awayFrom(`https://game.example/sf/?lobbies=1&lobby=${CODE}`), 'https://game.example/sf/?lobbies=1')
assert.equal(linkTo(PHRASE, 'https://game.example/sf/?x=1'), `https://game.example/${PHRASE}`)
check(true, 'phrases, links and codes are read, and what is none of them is not')

// ── The page ──
const site = await serve()
stops.push(() => site.stop())
const { chromium } = await loadPlaywright()
const browser = await chromium.launch({ headless: true, args: ['--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests'] })
stops.push(() => browser.close())
globalThis.pages = () => browser.contexts()
const picture = backdrop ? `data:image/png;base64,${readFileSync(backdrop).toString('base64')}` : ''
const consoled = [], errors = [], dialogs = [], requests = []
/** The page a friend's link opens, with nothing of the game in it but the join and the console. Its `bench` is what the game would have made of it. */
const html = (master) => `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>html,body{height:100%;margin:0;background:#7f95a8 ${picture ? `url(${picture}) center/cover` : ''}}</style>
<script type="application/json" id="realm">{"name":"San Francisco","id":"sf","rules":{"lobbies":{"master":"${master}"}}}</script>
<body><script type="module">
const hud = { notice(t) { bench.said.push(t) } }, keys = new Map(), input = { push: () => () => {}, always: (code, f) => { keys.set(code, f); return () => {} } }
const bench = window.bench = { said: [], hud, input, door: undefined }
addEventListener('keydown', (e) => { keys.get(e.code)?.(e) })
const [{ startJoin }, L, { latency }, { MASTER }] = await Promise.all([import('/games/voxels-world/places/sf/main/start-join.ts'), import('/page/lobbies.ts'), import('/page/latency.ts'), import('/page/local.ts')])
Object.assign(bench, { L, latency, list: () => L.open({ master: MASTER, hud, input, door: null }) })
const under = startJoin({ hud, input })
bench.door = under ? await under.joined : null
if (bench.door) L.inside({ master: MASTER, hud, input, door: bench.door })
bench.ready = true
</script>`
const SIZES = { small: [1344, 756], desk: [1920, 1080], phone: [390, 844] }
async function open(master, path = '/bench', size = 'small', init) {
  const [width, height] = SIZES[size], phone = size === 'phone'
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: phone ? 2 : 1, ...(phone ? { isMobile: true, hasTouch: true } : {}) })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: site.url })
  if (init) await context.addInitScript(init)
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  page.on('console', (m) => { consoled.push(m.text()); if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) console.log(`    page: ${m.text().slice(0, 300)}`) })
  page.on('pageerror', (e) => { errors.push(e.message); console.log(`    page: ${e.message}`) })
  page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss() })
  page.on('request', (r) => requests.push(`${r.url()} ${r.postData() ?? ''}`))
  // The site serves the game itself at a friend's link and at `/` (services/deploy).
  await page.route((u) => u.origin === site.url && /^\/(bench|[a-z]+-[a-z]+-[a-z]+)?$/.test(u.pathname), (r) => r.fulfill({ contentType: 'text/html', body: html(master) }))
  await page.goto(`${site.url}${path}`)
  return page
}
const shot = async (page, name) => { if (shots) { await page.evaluate(() => document.fonts.ready); await wait(250); await page.screenshot({ path: join(shots, `${name}.png`) }) } }
const text = (page, s) => page.locator(s).innerText()

// ── The states, on a master that says what it is told ──
if (!['join', 'game'].includes(only)) {
  const pings = await answerPings(0, '127.0.0.1'), LINE = 60
  stops.push(() => pings.close())
  // A line 60 ms long to it: each datagram waits its half each way.
  const line = createSocket('udp4')
  stops.push(() => line.close())
  await new Promise((done) => line.bind(0, '127.0.0.1', done))
  line.on('message', (m, from) => {
    const out = createSocket('udp4')
    out.on('message', (said) => { out.close(); setTimeout(() => line.send(said, from.port, from.address), LINE / 2) })
    setTimeout(() => out.send(m, pings.port, '127.0.0.1'), LINE / 2)
  })
  const mute = createSocket('udp4')
  stops.push(() => mute.close())
  await new Promise((done) => mute.bind(0, '127.0.0.1', done))
  const near = `127.0.0.1:${pings.port}`, away = `127.0.0.1:${line.address().port}`, silent = `127.0.0.1:${mute.address().port}`

  let lobbies = [], down = false
  const master = createServer((q, r) => {
    if (down) return void q.socket.destroy()
    r.setHeader('Access-Control-Allow-Origin', '*'); r.setHeader('Content-Type', 'application/json')
    const id = /^\/lobbies\/([^/?]+)/.exec(q.url)?.[1]
    if (id) { const l = lobbies.find((x) => x.id === id || x.phrase === id); r.statusCode = l ? 200 : 404; return void r.end(JSON.stringify(l ?? { why: 'no such lobby' })) }
    r.end(JSON.stringify(q.url.startsWith('/lobbies') ? { lobbies, next: null } : { iceServers: [] }))
  })
  await new Promise((done) => master.listen(0, '127.0.0.1', done))
  stops.push(() => master.close())
  const at = `http://127.0.0.1:${master.address().port}`
  const server = (id, name, about, players, more = {}) => ({ id, name, about, players, most: 8, locked: false, pin: 'town', proto: 1, since: 0, ping: away, ...more })
  const GOLDEN = server('voxelwright1', 'Voxelwright', 'San Francisco, together', 3, { locked: true, phrase: PHRASE })
  const FOUR = [server('outersunset1', 'Outer Sunset', 'by the sea', 2, { pin: 'f'.repeat(64) }), server('fernhollow12', 'Fern Hollow', 'bricks and talk', 0), server('nightdrivers', 'Night Drivers', 'Bay Bridge runs after dark', 2, { ping: near }), GOLDEN]

  // Pings.
  const page = await open(at)
  await page.waitForFunction(() => window.bench?.ready)
  const [one, two, three, none] = await page.evaluate(async ([a, b, c]) => {
    const began = performance.now()
    const got = await Promise.all([a, a, a].map((p) => bench.latency(p)))
    const last = await bench.latency(c)
    return [...got.map((v) => v), { last, took: performance.now() - began }]
  }, [away, near, silent])
  check([one, two, three].every((ms) => ms >= LINE && ms <= LINE + 30), `a line of ${LINE} ms measures ${one}, ${two} and ${three} ms`)
  check(none.last === null && none.took < 3000, `a server that says nothing is null (${Math.round(none.took)} ms for all four)`)
  const odd = await page.evaluate(async (list) => { const was = window.RTCPeerConnection; let made = 0; window.RTCPeerConnection = class extends was { constructor(c) { super(c); made++ } }; const got = []; for (const v of list) got.push(await bench.latency(v)); window.RTCPeerConnection = was; return { got, made } }, ['evil.example:5000', '1.2.3.4', '1.2.3.4:80', '1.2.3.999:5000', '1.2.3.4:5000?transport=tcp', 'turn:1.2.3.4:5000', '[::g]:5000', null, 7])
  check(odd.made === 0 && odd.got.every((v) => v === null), 'an address that is not an IP and a port is never asked')

  // The list.
  lobbies = FOUR
  const names = (p) => p.locator('#lobbies .rows .nm b').allInnerTexts()
  const list = async (size, init) => { const p = await open(at, '/bench', size, init); await p.waitForFunction(() => window.bench?.ready); await p.evaluate(() => bench.list()); return p }
  const slow = await list('small', () => { window.RTCPeerConnection = class extends EventTarget { createDataChannel() {} createOffer() { return new Promise(() => {}) } close() {} } })
  await slow.waitForSelector('#lobbies .rows label')
  check((await names(slow)).length === 4 && (await text(slow, '#lobbies .rows label[data-id="voxelwright1"] .ms')) === '', 'every server is there before any ping is back')
  await slow.context().close()
  for (const size of ['small', 'desk', 'phone']) {
    const p = await list(size)
    await p.waitForFunction(() => /\d ms/.test(document.querySelector('#lobbies label[data-id="fernhollow12"] .ms')?.textContent ?? ''))
    if (size === 'small') {
      check((await names(p)).join() === 'Voxelwright,Night Drivers,Fern Hollow,Outer Sunset', `one can join first, then by how many are there (${await names(p)})`)
      check((await p.locator('#lobbies label[data-id="outersunset1"]').innerText()).includes('Updating') && await p.locator('#lobbies input[value="outersunset1"]').isDisabled(), 'another release is Updating, and cannot be picked')
      check(await p.evaluate(() => document.activeElement?.value) === 'voxelwright1', 'the first is picked and has the keys')
      for (let i = 0; i < 3; i++) await p.keyboard.press('ArrowDown')
      check(await p.evaluate(() => document.activeElement?.value) === 'voxelwright1', 'the arrows go round those one can join, past the one that is updating')
      await p.keyboard.press('ArrowDown')
      check(await p.evaluate(() => document.activeElement?.value) === 'nightdrivers', 'down is the next')
      await p.keyboard.press('ArrowUp')
    }
    await shot(p, `servers-${size}`)
    // Many, one of them markup and one full.
    lobbies = [...FOUR, server('fullhouse123', 'Full House', 'no room', 8), server('markup123456', '<img src=x onerror=alert(1)>', '<b>bold</b>', 1), ...Array.from({ length: 16 }, (_, i) => server(`many${String(i).padStart(8, '0')}`, `Bay Server ${i + 1}`, 'a street or two', 0))]
    if (size === 'phone') await p.locator('.refresh').click(); else await p.keyboard.press('r')
    await p.waitForFunction(() => document.querySelectorAll('#lobbies .rows label').length === 22)
    if (size === 'small') {
      check((await names(p)).includes('<img src=x onerror=alert(1)>') && await p.locator('#lobbies .rows img').count() === 0, 'a name of markup is text')
      check((await names(p)).slice(-2).join() === 'Full House,Outer Sunset' && await p.locator('#lobbies input[value="fullhouse123"]').isDisabled(), 'a full one is last but for those updating, and cannot be picked')
    }
    await p.locator('#lobbies label[data-id="fullhouse123"]').scrollIntoViewIfNeeded()
    await shot(p, `servers-many-full-${size}`)
    lobbies = []
    await p.locator('.refresh').click()
    await p.waitForFunction(() => document.querySelector('#lobbies .empty')?.textContent === 'No servers up right now')
    check(await p.locator('.k-join').isDisabled(), `${size}: an empty list says so`)
    await shot(p, `servers-empty-${size}`)
    down = true
    await p.locator('.refresh').click()
    await p.waitForFunction(() => document.querySelector('#lobbies .empty')?.textContent === 'Could not reach the server list')
    check(true, `${size}: a list that cannot be reached says so`)
    await shot(p, `servers-unreachable-${size}`)
    down = false; lobbies = FOUR
    await p.locator('#lobbies-phrase').fill('not a phrase')
    await p.keyboard.press('Enter')
    check((await text(p, '.list-line')) === 'Could not connect. Check the link or try again.', `${size}: words that are no phrase say so`)
    await p.context().close()
  }

  // The card's own states, by a friend's link.
  for (const size of ['small', 'desk', 'phone']) {
    lobbies = FOUR
    const p = await open(at, `/${PHRASE}`, size)
    await p.waitForFunction(() => /ms/.test(document.querySelector('#lobbies .readout .ms')?.textContent ?? ''))
    check((await text(p, '.card-form .to')) === 'Voxelwright' && (await text(p, '.readout .of')) === '3 of 8 players' && await p.locator('#lobbies-pw').isVisible(), `${size}: a link shows whose server it is, a name and a password to fill in`)
    check(await p.evaluate(() => document.activeElement?.id) === 'lobbies-name', `${size}: the name has the keys`)
    if (size === 'phone') {
      // The keyboard up: what is seen is half as tall.
      await p.setViewportSize({ width: 390, height: 480 })
      await wait(200)
      const key = await p.locator('.k-go').boundingBox()
      check(key.y + key.height <= 480, 'with the keyboard up, Join is still in reach')
      await shot(p, 'join-phone-keyboard')
      await p.setViewportSize({ width: 390, height: 844 })
      check(await p.evaluate(() => [...document.querySelectorAll('#lobbies input')].filter((i) => i.checkVisibility() && i.type !== 'radio').every((i) => parseFloat(getComputedStyle(i).fontSize) >= 16)), 'no field is small enough for a phone to zoom to')
      check(await p.evaluate(() => [...document.querySelectorAll('#lobbies .vx-craft-key')].filter((k) => k.checkVisibility()).every((k) => k.getBoundingClientRect().height >= 48)), 'every key is 48 px or more')
    }
    await shot(p, `join-${size}`)
    for (const [state, rows, words] of [['full', [{ ...GOLDEN, players: 8 }], 'This server is full.'], ['updating', [{ ...GOLDEN, pin: 'e'.repeat(64) }], 'This server is updating. Try again in a few minutes.'], ['gone', [], 'Could not connect. Check the link or try again.']]) {
      lobbies = rows
      const q = await open(at, `/${PHRASE}`, size, () => { localStorage.setItem('vw.save.test', '1') })
      await q.waitForFunction((w) => document.querySelector('#lobbies .card-line')?.textContent === w, words)
      check(await q.locator('.k-list').isVisible(), `${size}: ${state}: "${words}"`)
      await shot(q, `join-${state}-${size}`)
      if (size === 'small') {
        lobbies = FOUR
        await q.waitForFunction(() => document.querySelector('#lobbies-name')?.checkVisibility(), null, { timeout: 8000 })
        check(true, `${state}: the card goes on by itself once the server is there`)
      }
      await q.context().close()
    }
    if (size === 'small') {
      await p.keyboard.press('Escape')
      await p.waitForSelector('#lobbies[data-view="list"] .rows label')
      check(new URL(p.url()).pathname === '/', 'Escape goes to the servers, and the address joins nothing any more')
    }
    await p.context().close()
  }
}

/** The built game (sf/build.mjs) on a plain host, with `master` for its own as the public site has. */
async function builtGame(master) {
  const dir = resolve(here, release), index = readFileSync(join(dir, 'sf', 'index.html'), 'utf8').replace(/(<script type="application\/json" id="realm">)([^<]*)/, (_, tag, realm) => { const r = JSON.parse(realm); r.rules.lobbies = { master }; return tag + JSON.stringify(r) })
  const built = await plain(dir, '127.0.0.1', port(10), { extra: (req, res) => { if (new URL(req.url, 'http://x').pathname !== '/sf/') return false; const br = brotliCompressSync(index, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'br', 'Content-Length': br.length }); res.end(br); return true } })
  stops.push(() => built.stop())
  return built
}
/**
 * The built game opened by a friend's link in a browser that has none of it: how long from the address to
 * a card whose name can be typed. On this machine's own wire, then as a phone has it (4G as browsers' tools have it:
 * 9 Mbit/s, 165 ms there and back, and a processor a quarter as fast).
 */
async function toCard(built, phrase) {
  for (const [name, size, most] of [['this machine', 'small', 800], ['a phone on 4G', 'phone', 3500]]) {
    const took = []
    for (let i = 0; i < 3; i++) {
      const [width, height] = SIZES[size], phone = size === 'phone'
      const context = await browser.newContext({ viewport: { width, height }, ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) }), page = await context.newPage()
      if (phone) {
        const cdp = await context.newCDPSession(page)
        await cdp.send('Network.enable')
        await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 165, downloadThroughput: 9e6 / 8, uploadThroughput: 1.5e6 / 8 })
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
      }
      await page.goto(`${built.url}/sf/?join=${phrase}`, { waitUntil: 'commit' })
      took.push(await page.waitForFunction(() => { const f = document.querySelector('#lobbies-name'); return f?.checkVisibility({ visibilityProperty: true }) && document.activeElement === f && !f.disabled && Math.round(performance.now()) }, null, { timeout: 60_000, polling: 'raf' }).then((h) => h.jsonValue()))
      if (!i) { await shot(page, `real-${size}`); if (arg('files', '')) console.log(built.asked.map((a) => `${a.at - built.asked[0].at} ${a.path} ${a.wire}`).join('\n')) }
      await context.close()
    }
    check(took.every((t) => t <= most), `${name}: from the address to a card to type in, ${took.join(', ')} ms (${most} at most)`)
  }
}

/** The built game itself, on a GPU: a friend's link to standing in the city with the others, the server restarted, and out. */
async function inGame(built, server, again, password) {
  const real = await chrome()
  stops.push(() => real.close())
  const page = await (await real.newContext({ viewport: { width: 1344, height: 756 } })).newPage()
  await mirrorPage(page)
  const from = Date.now()
  page.setDefaultTimeout(90_000)
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss() })
  // (The world's canvas is not in a headless browser's own picture of the page: kit.mjs `shotBuffer`.)
  const pictured = async (name) => { if (shots) writeFileSync(join(shots, `${name}.png`), await shotBuffer(page)) }
  const there = () => page.waitForFunction(() => !window.old && globalThis.engine?.lobby?.you && globalThis.engine.seen?.near > 0 && !document.querySelector('#loading')?.checkVisibility() && document.querySelector('#lobby-tag'), null, { polling: 250 })
  await page.goto(`${built.url}/sf/?join=${server.phrase}&sound=0&scale=0.5`, { waitUntil: 'commit' })
  await page.waitForFunction(() => document.activeElement?.id === 'lobbies-name')
  await page.keyboard.type('Ada'); await page.keyboard.press('Tab'); await page.keyboard.type(password); await page.keyboard.press('Enter')
  await there()
  check(true, `the game: from a friend's link to the city, with them in it, ${Date.now() - from} ms`)
  await wait(3000); await pictured('game-in')
  await page.keyboard.press('F7')
  await page.waitForFunction(() => document.querySelector('#lobbies[open][data-view="here"]') && document.querySelectorAll('.people li').length === 1)
  check(await text(page, '#lobbies .phrase b') === server.phrase, 'the game: F7 shows the phrase')
  await wait(500); await pictured('game-invite')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('#lobbies').open)
  await page.evaluate(() => { window.old = true })
  await server.stop()
  await page.waitForFunction(() => document.querySelector('.out-line')?.textContent === 'Reconnecting…')
  await wait(500); await pictured('game-reconnecting')
  const next = await again(), up = Date.now()
  await there()
  check(await page.evaluate(() => document.querySelector('#lobbies')?.open !== true), `the game: the server started again, and the page is back in the city, ${Date.now() - up} ms after`)
  await page.evaluate(() => { window.old = true })
  await page.locator('#lobby-tag').click()
  await page.locator('.k-leave').click()
  await page.waitForFunction(() => !window.old && globalThis.engine?.seen?.near > 0 && !document.querySelector('#loading')?.checkVisibility(), null, { polling: 250 })
  check(await page.evaluate(() => globalThis.engine.lobby === undefined && !document.querySelector('#lobby-tag') && !location.search.includes('join=')), 'the game: leaving is the city on their own')
  // (The Settings may be open already, over the picture.)
  await wait(1500)
  if (!(await page.locator('button.esc-servers').isVisible())) await page.keyboard.press('Escape')
  await page.evaluate(() => document.querySelector('button.esc-servers').click())
  await page.waitForFunction(() => document.querySelector('#lobbies[open] .rows input:checked'))
  await wait(1500)
  const ms = parseInt(await text(page, '#lobbies .rows .ms'))
  check(await text(page, '#lobbies .rows .nm b') === 'Fern Hollow' && ms <= 100, `the game: Settings has the servers, and one on this machine is ${ms} ms away while the city loads (100 at most)`)
  await wait(500); await pictured('game-servers')
  check(dialogs.length === 0 && errors.length === 0, `the game: nothing asks with the browser's dialog, and no page error (${[...dialogs, ...errors].slice(0, 3).join('; ') || 'none'})`)
  return next
}

// ── The whole way in, on the real master and a real server ──
if (only !== 'states') {
  const file = (name, words) => { const f = join(scratch, name); if (words) writeFileSync(f, `${words}\n`, { mode: 0o600 }); return f }
  const masterDir = resolve(here, '..', 'services', 'master'), MASTER = `http://127.0.0.1:${port(1)}`, PASSWORD = 'fern-gate-7'
  if (spawnSync('cargo', ['build', '--release', '--quiet'], { cwd: masterDir, stdio: 'inherit' }).status !== 0) throw new Error('the master did not build')
  const m = spawn(join(masterDir, 'target', 'release', 'village-master'), ['--listen', `127.0.0.1:${port(1)}`, '--phrase-key-file', file('phrase-key', 'a phrase key for this check, 32 or over'), '--registrations-per-minute', '100', '--joins-per-minute', '1000', '--lookups-per-minute', '5000'], { stdio: 'ignore' })
  stops.push(() => m.kill('SIGKILL'))
  for (let i = 0; ; i++) { try { await fetch(MASTER); break } catch { if (i > 100) throw new Error('the master did not start'); await wait(100) } }
  const start = async (...more) => {
    const p = spawn('node', ['server.mjs', '--world', file('world.log'), '--port', String(port(2)), '--master', MASTER, '--name', 'Fern Hollow', '--about', 'bricks and talk', '--password-file', file('password', PASSWORD), '--admin-password-file', file('admin', 'amber-lantern-42'), '--ice-ports', `${port(4)}-${port(9)}`, '--ping-port', String(port(3)), ...more], { cwd: here, stdio: ['ignore', 'pipe', 'pipe'] })
    stops.push(() => p.kill('SIGKILL'))
    const said = []
    const phrase = await new Promise((done, no) => {
      p.stdout.on('data', (d) => { said.push(String(d)); const f = /phrase ([a-z]+-[a-z]+-[a-z]+):/.exec(said.join('')); if (f) done(f[1]) })
      p.stderr.on('data', (d) => said.push(String(d)))
      p.on('exit', (code) => no(new Error(`the server ended (${code}): ${said.join('').slice(-400)}`)))
    })
    return { phrase, stop: () => new Promise((done) => { p.on('exit', done); p.kill('SIGINT') }) }
  }
  if (release) {
    const again = () => start('--release', resolve(here, release)), built = await builtGame(MASTER)
    let s = await again()
    if (only !== 'game') await toCard(built, s.phrase)
    else s = await inGame(built, s, again, PASSWORD)
    await s.stop()
  }
  if (only === 'game') finish(failures.length ? 1 : 0)
  let server = await start()
  const link = `/${server.phrase}`, inside = (p) => p.waitForFunction(() => window.bench?.door?.you, null, { timeout: 60_000 })
  const p = await open(MASTER, link)
  await p.waitForFunction(() => document.querySelector('.card-form .to')?.textContent === 'Fern Hollow' && document.activeElement?.id === 'lobbies-name')
  await p.keyboard.type('Ada'); await p.keyboard.press('Tab')
  check(await p.evaluate(() => document.activeElement?.id) === 'lobbies-pw', 'Tab goes from the name to the password')
  await p.keyboard.type('not-the-one'); await p.keyboard.press('Enter')
  await p.waitForFunction(() => document.querySelector('.pw-line')?.textContent === 'Wrong password. Try again.' && !document.querySelector('#lobbies-pw').disabled)
  await wait(100)
  check(await p.inputValue('#lobbies-name') === 'Ada' && await p.evaluate(() => { const a = document.activeElement; return a.id === 'lobbies-pw' && a.selectionStart === 0 && a.selectionEnd === a.value.length }), 'a wrong password says so, keeps the name, and the next letter typed replaces it')
  await shot(p, 'join-wrong-password-small')
  await p.keyboard.type(PASSWORD)
  const pressed = Date.now()
  await p.keyboard.press('Enter')
  await inside(p)
  console.log(`  · in ${Date.now() - pressed} ms after the right password`)
  check(await p.evaluate(() => bench.door.name === 'Ada' && !document.querySelector('#lobbies').open), 'the right one is in, by that name, and the card is gone')
  await p.waitForFunction(() => /1 of 8/.test(document.querySelector('#lobby-tag')?.textContent ?? ''))
  for (const [size, name] of [['phone', 'Bram'], ['desk', 'Yoba']]) {
    const q = await open(MASTER, link, size, size === 'phone' ? () => { Object.defineProperty(Navigator.prototype, 'share', { value: async () => {}, configurable: true }) } : undefined)
    await q.waitForFunction(() => document.querySelector('#lobbies-pw')?.checkVisibility())
    await q.fill('#lobbies-name', name); await q.fill('#lobbies-pw', 'nope')
    await q.locator('.k-go').click()
    await q.waitForFunction(() => document.querySelector('.pw-line')?.textContent)
    await shot(q, `join-wrong-password-${size}`)
    await q.fill('#lobbies-pw', PASSWORD)
    await q.locator('.k-go').click()
    await inside(q)
    await q.locator('#lobby-tag').click()
    await q.waitForFunction(() => document.querySelectorAll('.people li').length >= 2)
    await shot(q, `invite-${size}`)
    if (size === 'phone') { const ways = (await q.locator('section[data-view=here] .give .vx-craft-legend').allTextContents()).join(); check(ways === 'Share link,Copy link', `a phone shares the link first (${ways})`) }
  }
  await p.keyboard.press('F7')
  await p.waitForFunction(() => document.querySelectorAll('.people li').length === 3)
  check((await text(p, '.phrase b')) === server.phrase && (await text(p, '.phrase .link')) === `${new URL(site.url).host}${link}`, 'one key from play: the phrase, and the link it makes')
  await shot(p, 'invite-small')
  await p.keyboard.press('c')
  await p.waitForFunction(() => document.querySelector('.k-link .vx-craft-legend')?.textContent === 'Copied')
  check(await p.evaluate(() => navigator.clipboard.readText()) === `${site.url}${link}`, 'C copies the link')
  await p.keyboard.press('Escape')

  // Loaded again: nothing is asked.
  let before = Date.now()
  await p.reload(); await inside(p)
  console.log(`  · loaded again and in, ${Date.now() - before} ms`)
  check(await p.evaluate(() => !document.querySelector('#lobbies').open && bench.door.name === 'Ada'), 'loaded again, the page is in with nothing asked')

  // The server starts again.
  before = Date.now()
  await p.evaluate(() => { window.old = true })
  await server.stop()
  await p.waitForFunction(() => document.querySelector('.out-line')?.textContent === 'Reconnecting…' && document.querySelector('#lobbies').open)
  check(true, 'the server stopped: the page says it is reconnecting')
  await shot(p, 'reconnecting-small')
  server = await start()
  const up = Date.now()
  await p.waitForFunction(() => !window.old && window.bench?.door?.you, null, { timeout: 60_000 })
  check(await p.evaluate(() => bench.door.name === 'Ada'), `the server is back, and so is the page, by itself (${Date.now() - up} ms after)`)

  // Kicked: out, and not back.
  await p.evaluate(() => { window.old = true })
  const admin = (await browser.contexts().at(-1).pages())[0]
  await admin.waitForFunction(() => !document.querySelector('#lobbies')?.open && window.bench?.door?.you, null, { timeout: 60_000 })
  await admin.keyboard.press('F7')
  await admin.locator('.k-admin').click()
  await admin.fill('#lobbies-admin', 'amber-lantern-42'); await admin.keyboard.press('Enter')
  await admin.waitForSelector('.players button[aria-label="Kick Ada"]')
  await shot(admin, 'admin-desk')
  await admin.locator('.players button[aria-label="Kick Ada"]').click()
  await p.waitForFunction(() => document.querySelector('.out-line')?.textContent === 'An admin kicked you out.')
  await wait(3000)
  check(await p.evaluate(() => window.old === true) && !(await p.locator('.k-again').isVisible()), 'someone kicked is told, and is not taken back in')
  await shot(p, 'kicked-small')
  await p.locator('.k-home').click()
  await p.waitForFunction(() => !window.old && window.bench?.ready)
  check(new URL(p.url()).pathname === '/' && await p.evaluate(() => bench.door === null), 'leaving goes to the city, and joins nothing')

  // By the list, as somebody the server has let in before and then kicked: the password again.
  await p.evaluate(() => bench.list())
  await p.waitForFunction(() => document.activeElement?.matches('#lobbies .rows input:checked'))
  await p.evaluate(() => { window.old = true })
  await p.keyboard.press('Enter')
  await p.waitForFunction(() => !window.old && document.querySelector('#lobbies-pw')?.checkVisibility() && !document.querySelector('#lobbies-pw').disabled, null, { timeout: 30_000 })
  check(await p.inputValue('#lobbies-name') === 'Ada', 'joined from the list, the password is asked for and the name is not')
  const kept = JSON.stringify(await p.evaluate(() => [{ ...localStorage }, { ...sessionStorage }, document.documentElement.outerHTML, location.href]))
  for (const secret of [PASSWORD, 'not-the-one', 'amber-lantern-42']) check(![kept, ...consoled, ...requests, ...errors].some((s) => s.includes(secret)), 'a password is in no address, storage, page, console line or request')
}
check(dialogs.length === 0, `the browser's own dialog never asked (${dialogs.join('; ') || 'none'})`)
check(errors.length === 0, `no page error (${errors.slice(0, 3).join('; ') || 'none'})`)
console.log(failures.length ? `\nserver-screens: ${failures.length} failed` : '\nserver-screens: all passed')
finish(failures.length ? 1 : 0)
