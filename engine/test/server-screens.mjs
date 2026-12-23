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
//   - a join given up is over: no card, no line and no page load comes of it later, from the card or from the list; and
//     a try that fails leaves no connection open;
//   - the console has its keys while the city loads, and the loading page keeps them when it is shut;
//   - Escape does not close what stands in place of a dropped line; no text of a server's has a control or a
//     direction-turning character; a password typed and not sent is gone once the console shuts;
//   - by touch every key is 44 px, and no field cuts its own words;
//   - the card has the player's character (#2447): the one last worn, with its portrait, stepped by its keys, the arrows
//     and a tap; it takes nothing from the name's keys or from Enter, stands on one card with Join on a desk, a phone
//     and a phone held sideways, whole names and all, and is still while a join is under way;
//   - the password is in no address, storage, DOM text, console line or request but the hello.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
import { loaderMarkup } from '../sf/loading-page.mjs'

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
const { SKINS } = await import('../page/player-look.ts')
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
const LOADER = loaderMarkup(readFileSync(join(here, 'page', 'loading.html'), 'utf8')).replaceAll('{{name}}', 'San Francisco')
const html = (master, { loader = false, ...realm } = {}) => `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>html,body{height:100%;margin:0;background:#7f95a8 ${picture ? `url(${picture}) center/cover` : ''}}</style>
<script type="application/json" id="realm">${JSON.stringify({ name: 'San Francisco', id: 'sf', rules: { lobbies: { master } }, ...realm })}</script>
<body>${loader ? LOADER : ''}<script type="module">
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
async function open(master, path = '/bench', size = 'small', init, more) {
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
  await page.route((u) => u.origin === site.url && /^\/(bench|[a-z]+-[a-z]+-[a-z]+)?$/.test(u.pathname), (r) => r.fulfill({ contentType: 'text/html', body: html(master, more) }))
  await page.goto(`${site.url}${path}`)
  return page
}
const shot = async (page, name) => { if (shots) { await page.evaluate(() => document.fonts.ready); await wait(250); await page.screenshot({ path: join(shots, `${name}.png`) }) } }
const text = (page, s) => page.locator(s).innerText()

// ── The states, on a master that says what it is told ──
if (!['join', 'game'].includes(only)) {
  const pings = await answerPings(0, '127.0.0.1'), LINE = 60
  stops.push(() => pings.close())
  /** The port of a server at the end of a line 60 ms long: each datagram waits its half each way. */
  const farOff = async () => {
    const at = await answerPings(0, '127.0.0.1'), line = createSocket('udp4')
    stops.push(() => { line.close(); at.close() })
    await new Promise((done) => line.bind(0, '127.0.0.1', done))
    line.on('message', (m, from) => {
      const out = createSocket('udp4')
      out.on('message', (said) => { out.close(); setTimeout(() => line.send(said, from.port, from.address), LINE / 2) })
      setTimeout(() => out.send(m, at.port, '127.0.0.1'), LINE / 2)
    })
    return line.address().port
  }
  const mute = createSocket('udp4')
  stops.push(() => mute.close())
  await new Promise((done) => mute.bind(0, '127.0.0.1', done))
  const near = `127.0.0.1:${pings.port}`, away = `127.0.0.1:${await farOff()}`, silent = `127.0.0.1:${mute.address().port}`

  // (A server answers one address so many times a second, ping.mjs `EACH`: a crowd of them is not all one.)
  const crowd = []
  for (let i = 0; i < 6; i++) crowd.push(`127.0.0.1:${await farOff()}`)

  let lobbies = [], hosting = true, down = false, answer = 0, joins = { made: 0, hungUp: 0, say: null }
  const master = createServer((q, r) => {
    if (down) return void q.socket.destroy()
    r.setHeader('Access-Control-Allow-Origin', '*'); r.setHeader('Content-Type', 'application/json')
    const id = /^\/lobbies\/([^/?]+)/.exec(q.url)?.[1]
    // A join: answered with `joins.say`, or never.
    if (q.url.endsWith('/join')) { joins.made++; r.on('close', () => { if (!r.writableEnded) joins.hungUp++ }); if (joins.say) r.end(JSON.stringify(joins.say)); return }
    if (id && answer) { const l = lobbies.find((x) => x.id === id || x.phrase === id); return void setTimeout(() => r.end(JSON.stringify(l)), answer) }
    if (id) { const l = lobbies.find((x) => x.id === id || x.phrase === id); r.statusCode = l ? 200 : 404; return void r.end(JSON.stringify(l ?? { why: 'no such lobby' })) }
    r.end(JSON.stringify(q.url.startsWith('/lobbies') ? { lobbies, next: null, hosting } : { iceServers: [] }))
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
    lobbies = [...FOUR, server('fullhouse123', 'Full House', 'no room', 8, { ping: crowd[0] }), server('markup123456', '<img src=x onerror=alert(1)>', '<b>bold</b>', 1), ...Array.from({ length: 16 }, (_, i) => server(`many${String(i).padStart(8, '0')}`, `Bay Server ${i + 1}`, 'a street or two', 0, { ping: crowd[i % 6] }))]
    if (size === 'phone') await p.locator('.refresh').click(); else await p.keyboard.press('r')
    await p.waitForFunction(() => document.querySelectorAll('#lobbies .rows label').length === 22)
    if (size === 'small') {
      check((await names(p)).includes('<img src=x onerror=alert(1)>') && await p.locator('#lobbies .rows img').count() === 0, 'a name of markup is text')
      check((await names(p)).slice(-2).join() === 'Full House,Outer Sunset' && await p.locator('#lobbies input[value="fullhouse123"]').isDisabled(), 'a full one is last but for those updating, and cannot be picked')
    }
    await p.locator('#lobbies label[data-id="fullhouse123"]').scrollIntoViewIfNeeded()
    check(await p.waitForFunction(() => [...document.querySelectorAll('#lobbies label:not([data-id="outersunset1"]) .ms')].every((e) => /^\d?\d ms$/.test(e.textContent)), null, { timeout: 8000 }).then(() => true, () => false), `${size}: each of them is as far as it is, asked together or not`)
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

  /** Fields whose own words (what is in them, or what they ask for) are wider than they are. */
  const CLIPPED = () => [...document.querySelectorAll('#lobbies input.vx-craft-display')].filter((i) => i.checkVisibility()).filter((i) => {
    const css = getComputedStyle(i), pen = document.createElement('canvas').getContext('2d')
    pen.font = css.font
    return pen.measureText(i.placeholder).width > i.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)
  }).map((i) => i.id)
  /** What is pressed by a finger and is under 44 px either way. */
  const SMALL = () => [...document.querySelectorAll('#lobbies :is(button, .build label, .rows label, input:not([type=radio]))')].filter((k) => k.checkVisibility()).map((k) => [k.className || k.id || k.textContent.trim(), k.getBoundingClientRect()]).filter(([, r]) => r.width < 43.9 || r.height < 43.9).map(([n, r]) => `${n} ${Math.round(r.width)}x${Math.round(r.height)}`)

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
      const clipped = await p.evaluate(CLIPPED)
      check(clipped.length === 0, `with the keyboard up, no field cuts its own words (${clipped.join() || 'none'})`)
      const key = await p.locator('.k-go').boundingBox()
      check(key.y + key.height <= 480, 'with the keyboard up, Join is still in reach')
      await shot(p, 'join-phone-keyboard')
      await p.setViewportSize({ width: 390, height: 844 })
      check(await p.evaluate(() => [...document.querySelectorAll('#lobbies input')].filter((i) => i.checkVisibility() && i.type !== 'radio').every((i) => parseFloat(getComputedStyle(i).fontSize) >= 16)), 'no field is small enough for a phone to zoom to')
      check(await p.evaluate(() => [...document.querySelectorAll('#lobbies .vx-craft-key')].filter((k) => k.checkVisibility()).every((k) => k.getBoundingClientRect().height >= 48)), 'every key is 48 px or more')
    }
    await shot(p, `join-${size}`)
    // Who one is (#2447).
    const face = { there: () => p.waitForFunction(() => { const i = document.querySelector('#lobbies[open] .face-glass img'); return !!i && !i.hidden && i.complete && i.naturalWidth === 240 }).then(() => true, () => false), says: () => p.locator('#lobbies .face-says b').innerText() }
    const press = (s) => (size === 'phone' ? p.locator(s).tap() : p.locator(s).click())
    check(await face.there() && await face.says() === SKINS[0].name, `${size}: a newcomer is ${await face.says()}, with a portrait`)
    await p.locator('#lobbies-name').fill('Ada')
    await press('.face-next'); await press('.face-next')
    check(await face.says() === SKINS[2].name && await p.locator('#lobbies-name').inputValue() === 'Ada', `${size}: two presses on is ${await face.says()}, and the name typed stays`)
    if (size !== 'phone') {
      await p.locator('.face-glass').focus()
      await p.keyboard.press('ArrowLeft')
      check(await face.says() === SKINS[1].name, `${size}: the arrows step it as well (${await face.says()})`)
      await p.keyboard.press('End')
    } else for (let i = 0; i < 3; i++) await press('.face-prev')
    check(await face.says() === SKINS.at(-1).name, `${size}: round the end is ${await face.says()}`)
    const room = []
    for (const [w, h] of size === 'phone' ? [[390, 844], [844, 390]] : [[...SIZES[size]]]) {
      await p.setViewportSize({ width: w, height: h })
      await wait(200)
      for (const s of SKINS) {
        await press('.face-next')
        const bad = await p.evaluate(() => {
          const at = (q) => document.querySelector(`#lobbies ${q}`).getBoundingClientRect(), name = at('.face-says b'), glass = at('.face-glass'), prev = at('.face-prev'), next = at('.face-next'), says = document.querySelector('#lobbies .face-says b')
          const over = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5
          const all = [glass, prev, next, at('#lobbies-name'), at('#lobbies-pw'), at('.k-go')]
          return [says.scrollWidth > says.clientWidth + 1 && 'cut', (over(name, prev) || over(name, next) || over(glass, prev) || over(glass, at('#lobbies-name'))) && 'over a key', all.some((r) => r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) && 'off the screen'].filter(Boolean).join()
        })
        if (bad || !await face.there()) room.push(`${await face.says()} at ${w}x${h}: ${bad || 'no portrait'}`)
      }
      if (w > h && size === 'phone') await shot(p, 'join-phone-sideways')
    }
    if (size === 'phone') await p.setViewportSize({ width: 390, height: 844 })
    check(room.length === 0, `${size}: each of the ${SKINS.length} has its portrait and its whole name, on one card with Join (${room.join('; ') || 'none cut'})`)
    await press('.face-prev')
    const wore = await face.says()
    await shot(p, `join-other-${size}`)
    await p.reload()
    check(await face.there() && await face.says() === wore, `${size}: come back, it is still ${wore}`)
    check(await p.evaluate(() => document.activeElement?.id) === 'lobbies-name', `${size}: and the name has the keys`)
    if (size === 'desk') {
      const before = joins.made
      await p.locator('#lobbies-name').fill('Ada')
      await p.keyboard.press('Tab')
      await p.locator('#lobbies-pw').fill('of no use here')
      await p.keyboard.press('Enter')
      await p.waitForFunction(() => document.querySelector('.face-next').disabled)
      await p.locator('.face-glass').press('ArrowRight')
      check(await face.says() === wore, 'Enter joins as whoever is on the card, and it is still while the join is under way')
      for (let i = 0; joins.made === before && i < 50; i++) await wait(100)
    }
    for (const [state, rows, words] of [['full', [{ ...GOLDEN, players: 8 }], 'This server is full.'], ['updating', [{ ...GOLDEN, pin: 'e'.repeat(64) }], 'This server is updating. Try again in a few minutes.'], ['gone', [], 'Could not connect. Check the link or try again.']]) {
      lobbies = rows
      const q = await open(at, `/${PHRASE}`, size, () => { localStorage.setItem('vw.save.test', '1') })
      await q.waitForFunction((w) => document.querySelector('#lobbies .card-line')?.textContent === w, words)
      check(await q.locator('.k-list').isVisible(), `${size}: ${state}: "${words}"`)
      check(await q.evaluate(() => { const r = document.querySelector('#lobbies .readout'); return !r.checkVisibility() || r.textContent.trim() !== '' }), `${size}: ${state}: no display is lit with nothing on it`)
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

  // Given up: the card is gone for good, whatever it was waiting for.
  const FULL = 'very-full-house', LATE = 'late-night-update', OPEN_ = 'open-garden-gate'
  /** Counts the page's own ways to a server: its connections with the door's channel on them. */
  const COUNTED = () => {
    localStorage.setItem('village.name', 'Ada')
    window.doors = []
    const was = window.RTCPeerConnection
    window.RTCPeerConnection = class extends was { createDataChannel(label, o) { if (label === 'ctl') window.doors.push(this); return super.createDataChannel(label, o) } }
  }
  const stillOpen = (p) => p.evaluate(() => window.doors.filter((c) => c.connectionState !== 'closed').length)
  const seen = (p) => p.evaluate(() => { const d = document.querySelector('#lobbies'); return d.open ? d.dataset.view : 'shut' })
  lobbies = [server('fullhouse123', 'Full House', 'no room', 8, { phrase: FULL }), server('outersunset1', 'Outer Sunset', 'by the sea', 2, { pin: 'f'.repeat(64), phrase: LATE }), server('gardengate12', 'Garden Gate', 'come in', 1, { phrase: OPEN_ })]
  const left = []
  for (const [phrase, line, key, shut] of [[FULL, 'This server is full.', 'Escape', true], [LATE, 'This server is updating. Try again in a few minutes.', '.k-list', false], [PHRASE, 'Could not connect. Check the link or try again.', 'Escape', true]]) {
    const q = await open(at, `/${phrase}`, 'small', COUNTED)
    await q.waitForFunction((w) => document.querySelector('#lobbies .card-line')?.textContent === w, line)
    if (key === 'Escape') await q.keyboard.press(key); else await q.locator(key).click()
    await q.waitForSelector('#lobbies[open][data-view="list"]')
    if (shut) { await q.waitForFunction(() => document.activeElement?.matches('#lobbies *')); await q.keyboard.press('Escape'); await q.waitForFunction(() => !document.querySelector('#lobbies').open) }
    left.push([q, shut ? 'shut' : 'list', line])
  }
  // A join under way: the master has the offer and says nothing.
  joins = { made: 0, hungUp: 0, say: null }
  const under = await open(at, `/${OPEN_}`, 'small', COUNTED)
  await under.waitForSelector('#lobbies[open][data-view="card"]')
  for (let i = 0; !joins.made && i < 50; i++) await wait(100)
  check(joins.made === 1 && await stillOpen(under) === 1, 'a join is under way: its offer is with the master, and one connection is open')
  await under.keyboard.press('Escape')
  await under.waitForSelector('#lobbies[open][data-view="list"]')
  await wait(500)
  check(joins.hungUp === 1 && await stillOpen(under) === 0, `given up, its question to the master is hung up on and its connection closed (${joins.hungUp}, ${await stillOpen(under)} open)`)
  left.push([under, 'list', 'a join under way'])
  await wait(4600)
  for (const [q, want, what] of left) { const got = await seen(q); check(got === want, `given up, the card does not come back 5 s later (${what} ${got})`); await q.context().close() }

  // A try that fails half way: an answer that is no answer.
  joins = { made: 0, hungUp: 0, say: { sdp: `v=0\r\na=fingerprint:sha-256 ${Array(32).fill('AB').join(':')}\r\nthis is not one\r\n` } }
  const failing = await open(at, `/${OPEN_}`, 'small', COUNTED)
  for (let i = 0; i < 3; i++) {
    await failing.waitForFunction((n) => window.doors.length === n && document.querySelector('.k-go')?.checkVisibility() && !document.querySelector('.k-go').disabled, i + 1)
    if (i < 2) await failing.keyboard.press('Enter')
  }
  check(await stillOpen(failing) === 0, `three tries that failed leave no connection open (${await stillOpen(failing)})`)
  await failing.context().close()

  // A Join from the list, given up while the master is asked: by shutting the console, by opening it again, by going to another view.
  lobbies = FOUR
  for (const [how, away] of [['shut and opened again', async (p) => { await p.keyboard.press('Escape'); await p.evaluate(() => bench.list()) }], ['at how to host', (p) => p.locator('.k-host').click()]]) {
    const p = await list('small')
    await p.waitForFunction(() => document.activeElement?.matches('#lobbies .rows input:checked'))
    await p.evaluate(() => { window.old = true })
    answer = 700
    const before = requests.length
    await p.keyboard.press('Enter')
    for (let i = 0; !requests.slice(before).some((r) => r.includes(`/lobbies/${PHRASE}`)) && i < 50; i++) await wait(20)
    await away(p)
    await wait(1500)
    answer = 0
    check(await p.evaluate(() => window.old === true && sessionStorage.getItem('village.join') === null).catch(() => false), `a Join given up from the list does not take the page away later (${how})`)
    await p.context().close()
  }

  // How to host is offered where the master takes a player's own server, and nowhere else (--hosts-listen).
  for (const takes of [true, false]) {
    hosting = takes
    const p = await list('small')
    await p.waitForFunction(() => document.activeElement?.matches('#lobbies .rows input:checked'))
    check(await p.locator('.k-host').isVisible() === takes, takes ? 'a master that takes players\' servers: Host a server is offered' : 'a master that takes none of them: Host a server is not offered')
    await p.context().close()
  }
  hosting = true

  // The city still loading behind it (page/loading.html): the console has its own keys, and the loader keeps the rest.
  {
    const p = await open(at, '/bench', 'small', undefined, { loader: true })
    await p.waitForFunction(() => window.bench?.ready)
    await p.evaluate(() => { window.heard = []; addEventListener('keydown', (e) => window.heard.push(e.key)); bench.list() })
    await p.waitForFunction(() => document.activeElement?.matches('#lobbies .rows input:checked'))
    const before = requests.length
    await p.keyboard.press('r')
    await wait(400)
    check(requests.slice(before).some((r) => /\/lobbies /.test(r)), 'while the city loads, R asks the master for the list again')
    await p.keyboard.press('Escape')
    await p.waitForFunction(() => !document.querySelector('#lobbies').open)
    await p.evaluate(() => { window.heard = [] })
    await p.evaluate(() => { window.skipped = 0; villageLoading.step('skyline'); villageLoading.onSkipShaders(() => window.skipped++); villageLoading.shaderProgress(1, 9) })
    await p.locator('#loading .skip button').first().focus()
    await p.keyboard.press('Enter')
    await p.locator('#loading .skip-yes').focus()
    await p.keyboard.press('Enter')
    const skipped = await p.evaluate(() => window.skipped)
    await p.keyboard.press('r'); await p.keyboard.press('w')
    check(skipped === 1 && (await p.evaluate(() => window.heard.length)) === 0, `the console shut, the loader's own key works and the city hears none (${skipped}; ${await p.evaluate(() => window.heard.join())})`)
    await p.evaluate(() => { window.old = true; bench.list() })
    await p.waitForFunction(() => document.activeElement?.matches('#lobbies .rows input:checked'))
    await p.keyboard.press('Enter')
    check(await p.waitForFunction(() => !window.old && window.bench, null, { timeout: 4000 }).then(() => true, () => false), 'while the city loads, Enter on a row joins it')
    await p.context().close()
  }

  // In a server whose words are not to be trusted.
  const TURNED = '\u202egnp.exe\u0007 \u2066Bram\u200f', ODD = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
  /** A page in a server that is not there: a door that says what this says. */
  const within = async (size) => {
    const p = await open(at, '/bench', size)
    await p.waitForFunction(() => window.bench?.ready)
    await p.evaluate(([odd, phrase, master]) => {
      const yes = async () => ({ ok: true }), people = [{ name: 'Ada', me: true, you: 'ada1', admin: true }, { name: odd, me: false, you: 'bram' }]
      const lobby = { admin: yes, kick: yes, ban: yes, unban: yes, lock: yes, most: yes, build: yes, say: yes, rename: yes, sky: async () => ({ ok: true, sky: { hour: 14.5, rain: 0, cloud: 0, fog: 0, day: 48, plan: 'auto' } }), who: async () => ({ ok: true, people }), bans: async () => ({ ok: true, bans: [{ you: 'cy', name: odd }] }) }
      const door = window.door = { you: 'ada1', name: 'Ada', pin: null, spot: 0, server: { name: `Fern ${odd}`, about: odd, most: 8, build: 'everyone', admins: true, phrase }, people: async () => people.map(({ name, me }) => ({ name, me })), lobby, ongone: null, ontold: null, lost() {} }
      bench.L.inside({ master, hud: bench.hud, input: bench.input, door })
    }, [TURNED, PHRASE, at])
    await p.locator('#lobby-tag').click()
    await p.waitForFunction(() => document.querySelectorAll('.people li').length === 2)
    return p
  }
  const said = (p) => p.evaluate(() => [...document.querySelectorAll('#lobbies, #lobby-tag')].flatMap((e) => [e, ...e.querySelectorAll('*')]).flatMap((e) => [...[...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data.replace(/\n/g, '')), e.getAttribute('aria-label') ?? '', e.value ?? '']).concat(window.bench.said).map(String))
  lobbies = []
  for (const size of ['small', 'phone']) {
    const p = await within(size)
    check((await said(p)).every((t) => !ODD.test(t)) && (await p.locator('.people li span').allInnerTexts()).join() === 'Ada,gnp.exe Bram', `${size}: a name in the list of who is here has nothing that turns the text round`)
    const small = await p.evaluate(SMALL)
    await p.locator('.k-admin').click()
    await p.fill('#lobbies-admin', 'amber-lantern-42')
    small.push(...await p.evaluate(SMALL))
    await p.locator('.am-go').click()
    await p.waitForSelector('.players button')
    await p.waitForSelector('.bans button')
    small.push(...await p.evaluate(SMALL))
    if (size === 'phone') check(small.length === 0, `by touch every key in a server, and an admin's, is 44 px or more (${[...new Set(small)].join('; ') || 'none under'})`)
    await p.evaluate((odd) => door.ontold(odd), TURNED)
    check((await said(p)).every((t) => !ODD.test(t)), `${size}: nor has anything in the admin's controls, or what the server says`)
    await shot(p, `admin-made-up-${size}`)
    await p.fill('#lobbies-lock', 'a-new-lock-9')
    await p.locator('.k-close').click()
    await p.waitForFunction(() => !document.querySelector('#lobbies').open)
    check(await p.waitForFunction(() => !document.querySelector('#lobbies-lock').value, null, { timeout: 1000 }).then(() => true, () => false), `${size}: a new password typed and not set is gone once the console is shut`)
    // The line drops, with one typed.
    await p.locator('#lobby-tag').click()
    await p.locator('.k-admin').click()
    await p.fill('#lobbies-lock', 'a-new-lock-9')
    await p.evaluate(() => door.ongone('The server sent this page away: the server is stopping', true))
    await p.waitForFunction(() => document.querySelector('.out-line')?.textContent === 'Reconnecting…')
    check(await p.inputValue('#lobbies-lock') === '', `${size}: and once the line drops`)
    if (size === 'small') {
      for (let i = 0; i < 3; i++) { await p.keyboard.press('Escape'); await wait(150) }
      check(await seen(p) === 'out' && await p.locator('.k-home').isVisible(), 'Escape does not close Reconnecting…')
    }
    await p.context().close()
  }
  {
    const p = await within('small')
    await p.keyboard.press('Escape')
    check(await seen(p) === 'shut', 'Escape closes the console of a server')
    await p.evaluate((odd) => door.ongone(`The server sent this page away: ${odd}`, false), TURNED)
    await p.waitForSelector('#lobbies[open][data-view="out"]')
    for (let i = 0; i < 3; i++) { await p.keyboard.press('Escape'); await wait(150) }
    check(await seen(p) === 'out' && (await said(p)).every((t) => !ODD.test(t)), 'nor what says why the server sent the player away, which is text as well')
    await p.context().close()
  }

  // A server on the release this site serves by now, and a window that keeps no ticket: the page loads again.
  {
    const manifest = JSON.stringify({ version: 1, frame: '10n4250', levels: [], names: {} }), old = createHash('sha256').update(manifest).digest('hex'), now = 'e'.repeat(64)
    lobbies = [server(CODE, 'Voxelwright', 'San Francisco, together', 3, { pin: now })]
    let loads = 0, pointers = 0
    const q = await open(at, '/bench?none', 'small', () => { localStorage.setItem('village.name', 'Ada'); const was = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'village.join') throw new DOMException('full', 'QuotaExceededError'); return was.call(this, k, v) } }, { release: 'bench-release.json' })
    await q.route('**/bench-release.json', (r) => r.fulfill({ json: { version: 1, release: pointers++ === 1 ? now : old, manifest: 'bench-manifest.json' } }))
    await q.route('**/bench-manifest.json', (r) => r.fulfill({ contentType: 'application/json', body: manifest }))
    q.on('load', () => { loads++ })
    await q.goto(`${site.url}/bench?lobby=${CODE}`)
    for (let i = 0; loads < 2 && i < 60; i++) await wait(100)
    check(loads >= 2, `a server on the release this site serves by now loads the page again, whatever the window keeps (${loads} loads)`)
    await q.context().close()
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
