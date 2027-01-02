// The way into the SF realm, checked (#450, #429, #23, page/entry.ts): the folder `node sf/build.ts` writes, served
// as plain files and held in a frame by a host page, as the site holds it. Chrome with WebGPU; one GPU is shared, so a
// failed run is worth one more before it is believed.
//
//   node test/sf-explore.mjs [--no-build] [--dist dist-sf] [--shots ~/.village/engine/sf/explore/check] [--mbit 25]
//
// It fails unless:
//   - the park is shown within 10 MB over the wire on a cold cache (25 Mbit/s, 40 ms, #427), and the way in (entry.js)
//     is fetched after the park is shown, not before;
//   - the first view has no Explore key, and the PLAY sign (the neon board `explore`, #429) is in it at 1280 x 720 and
//     on an upright phone, under nothing, over no other board, 200 px tall or more on a desk (150 on a phone), and read
//     from the picture's own pixels (12% of its box lit neon or more);
//   - each part of the PLAY sign (its vertical blade and its arched PLAY arrow) is easy to hit from the park, wide and
//     on a phone (44 px or more each way on every part, 70+ px across the arrow on desk), without swallowing clicks in
//     the clear corner beside the blade;
//   - nothing done by chance enters: keys (none means what it means in the realm), a drag across the sky ending over a
//     board, a click on the picture that is on no board; Enter and the slash open the eggs' line and nothing else, and
//     no Enter said on it, however quick, asks for the way in;
//   - one click or tap on the PLAY sign opens the 3D map picker (`state === 'picking'`, North Beach selected, Start
//     ready) without engaging the realm; Esc closes it cleanly back to `idle`; confirming Start runs the Optical Dive
//     and lands on foot in North Beach with the host told `engaged` once and the hour's panel folded;
//   - a parachute opens in the air (Space), sinks slowly, is steered and lands; B flies;
//   - Backquote (or `Back to the view` in Settings) returns cleanly to the park (`idle`, host told `back`, eye and
//     picture restored, broken edits kept, boards clickable again, reduced motion cross-fades with no flight, key cuts);
//   - the host's `explore` enters directly (including sent before `ready`), keyboard Tab + Enter opens the map picker,
//     reduced motion shows `#entry-still` + `#entry-stage` with no intermediate flight frames, `?boards=0` and refused
//     entry-chunk fetch still let a visitor enter, and upright phone reframing + thumb keys (`Fly`, `Jump`/`Chute`) work.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { arg, CHROME, has, here, launchChrome, sfDistTarget, turn } from './kit.mjs'
import { plain } from '../player/serve.ts'
import { TOWERS } from './sf-towers.mjs'

const { dist, cleanup: cleanupDist } = sfDistTarget('sf-explore')
const shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'explore', 'check')), mbit = Number(arg('mbit', '25'))
const round = (n, to = 1) => Math.round(n * 10 ** to) / 10 ** to
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
let back = () => {}
// (Before the build, whose folder a signal must remove too.)
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); cleanupDist(); process.exit(1) })
if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.ts'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
mkdirSync(shots, { recursive: true })
const pointer = JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8')), releaseAt = `/sf/${pointer.manifest.replace(/manifest\.json$/, '')}`
// The host: a page with the realm in a frame over the whole of it, keeping what the realm tells it.
const HOST = `<!doctype html><meta charset="utf-8"><title>host</title><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style>
<iframe id="realm" src="/sf/index.html?boards=1" allow="autoplay"></iframe><script>window.told=[];addEventListener('message',(e)=>{if(e.data&&e.data.village==='realm')told.push(e.data)});window.ask=(m)=>document.getElementById('realm').contentWindow.postMessage({village:'realm',...m},'*')</script>`
// A host that does not wait: it says `explore` once, when its frame has loaded, long before it is told `ready` (the
// realm has no GPU, no core and no tile yet), and never again.
const EARLY = HOST.replace('</script>', ';document.getElementById(\'realm\').addEventListener(\'load\',()=>ask({type:\'explore\'}))</script>')
const site = await plain(dist, '127.0.0.1', 0, { extra: (req, res) => { const path = new URL(req.url, 'http://x').pathname; if (path !== '/host.html' && path !== '/host-early.html') return false; res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(path === '/host.html' ? HOST : EARLY); return true } })
back = await turn()
const browser = await launchChrome({ ...CHROME, headless: !has('headed') })
const results = {}, errors = []
const mb = (n) => round(n / 1048576, 2)
const WIDE = { viewport: { width: 1280, height: 720 } }, PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }
/** What was sent between two moments (ms since 1970): how many requests, the bytes on the wire, and of what. */
const sent = (from, to) => {
  const all = { requests: 0, wire: 0 }, kinds = {}
  for (const a of site.asked) {
    if (a.status !== 200 || a.at < from || a.at > to) continue
    all.requests++; all.wire += a.wire
    const kind = a.path.startsWith(releaseAt + 'tiles/') ? 'tiles' : a.path.startsWith(releaseAt) ? a.path.slice(releaseAt.length).split('/')[0] : a.path.startsWith('/page/') || a.path.startsWith('/kit/') || a.path.startsWith('/blocks/') ? 'code' : 'other'
    kinds[kind] = (kinds[kind] ?? 0) + a.wire
  }
  return { requests: all.requests, wireMB: mb(all.wire), of: Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, mb(v)])) }
}
/** A page of the realm: in the host's frame or by itself, throttled or not. Returns the page, the realm's frame and what lifts the throttle. */
const open = async (options, { hosted = false, slow = false, early = false, query = '' } = {}) => {
  const context = await browser.newContext(options), page = await context.newPage()
  page.on('pageerror', (e) => errors.push(e.message))
  let lift = async () => {}
  if (slow) { const cdp = await context.newCDPSession(page); await cdp.send('Network.enable'); await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: (mbit * 1e6) / 8, uploadThroughput: (5 * 1e6) / 8 }); lift = () => cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }) }
  const from = Date.now()
  await page.goto(hosted ? `${site.url}/${early ? 'host-early' : 'host'}.html` : `${site.url}/sf/index.html?boards=1${query.replace(/^\?/, "&")}`)
  const realm = hosted ? page.frames().find((f) => f.url().includes('/sf/index.html')) : page.mainFrame()
  await realm.waitForFunction(() => globalThis.engine?.seen?.near > 0, null, { timeout: 240_000 })
  const shown = await realm.evaluate(() => performance.timeOrigin + globalThis.engine.seen.near)
  await realm.waitForFunction(() => globalThis.engine.seen.whole > 0 && globalThis.engine.boards && globalThis.engine.far.whole && globalThis.engine.explore, null, { timeout: 300_000 })
  return { context, page, realm, lift, from, shown }
}
const at = (realm) => realm.evaluate(() => { const w = globalThis.engine.boards.where('explore'); return w && { x: w.x, y: w.y, wide: w.wide, high: w.high, tall: w.tall, parts: w.parts } })
/** A guaranteed hit point inside a board's visible face (the blade center for multi-part neon signs, not the clear corner). */
const hitPoint = (w) => {
  const p = w?.parts?.[0]
  return p ? { x: (p.x0 + p.x1) / 2, y: (p.y0 + p.y1) / 2 } : w && { x: w.x, y: w.y }
}
/** What of the first view is wholly in the picture (4 px in from its edges): BLOG, the four logos, EXPLORE, the banner's cloth and the Pyramid from 120 m up to its spire's tip, 30 m across (sf-towers.mjs); and whether BLOG is clear of the credits' key. */
const framed = async (realm) => realm.evaluate(({ towers }) => {
  const b = globalThis.engine.boards, p = b.plane?.box, key = document.querySelector('#first .credits')?.getBoundingClientRect(), t = towers.landmarks
  const box = (id) => { const w = b.where(id); return w && { x0: w.x - w.wide / 2, y0: w.y - w.high / 2, x1: w.x + w.wide / 2, y1: w.y + w.high / 2 } }
  const whole = (r) => !!r && r.x0 >= 4 && r.y0 >= 4 && r.x1 <= innerWidth - 4 && r.y1 <= innerHeight - 4
  // (TOWERS' box is the middle 10 m of its body, for its windows' light; the body is about 30 m across 120 m up.)
  const pyramid = t.pyramid && t["pyramid's spire"] && { x0: t.pyramid.x0 - (t.pyramid.x1 - t.pyramid.x0), y0: t["pyramid's spire"].y0, x1: t.pyramid.x1 + (t.pyramid.x1 - t.pyramid.x0), y1: t.pyramid.y1 }
  const all = { blog: box('blog'), x: box('x'), linkedin: box('linkedin'), twitch: box('twitch'), github: box('github'), explore: box('explore'), banner: p && { x0: p.x0, y0: p.y0, x1: p.x1, y1: p.y1 }, pyramid }
  const out = Object.entries(all).filter(([, r]) => !whole(r)).map(([id, r]) => (r ? `${id} at ${Math.round(r.x0)},${Math.round(r.y0)} to ${Math.round(r.x1)},${Math.round(r.y1)}` : `${id} not seen`))
  const blog = all.blog, under = !!blog && !!key && blog.x0 < key.right && blog.x1 > key.left && blog.y0 < key.bottom && blog.y1 > key.top
  return { out, under }
}, { towers: await realm.evaluate(TOWERS) })
const state = (realm) => realm.evaluate(() => globalThis.engine.explore.state)
const eye = (realm) => realm.evaluate(() => { const e = globalThis.engine, p = e.pose; return { at: [p.x, p.y, p.z], yaw: p.yaw, pitch: p.pitch, fov: e.fov, engaged: e.first.engaged, locked: e.input.locked, top: e.input.top } })
const same = (a, b) => Math.hypot(a.at[0] - b.at[0], a.at[1] - b.at[1], a.at[2] - b.at[2]) < 0.01 && Math.abs(a.yaw - b.yaw) < 1e-4 && Math.abs(a.pitch - b.pitch) < 1e-4 && Math.abs(a.fov - b.fov) < 1e-3
/**
 * How much of the PLAY sign's box on the picture is lit neon, from a screenshot of the page (0 to 1): pixels bright and
 * of one strong colour (its cyan tubes, its red or warm letters, its gold bulbs), which nothing else in the park is.
 */
const read = async (page, realm) => {
  const w = await at(realm)
  const clip = { x: Math.max(0, Math.floor(w.x - w.wide / 2)), y: Math.max(0, Math.floor(w.y - w.high / 2)), width: Math.ceil(w.wide), height: Math.ceil(w.high) }
  const png = await page.screenshot({ clip })
  const neon = await page.evaluate(async ({ data }) => {
    const image = await createImageBitmap(await (await fetch(data)).blob()), c = new OffscreenCanvas(image.width, image.height), g = c.getContext('2d'); g.drawImage(image, 0, 0)
    const d = g.getImageData(0, 0, image.width, image.height).data
    let n = 0
    for (let i = 0; i < d.length; i += 4) { const hi = Math.max(d[i], d[i + 1], d[i + 2]), lo = Math.min(d[i], d[i + 1], d[i + 2]); if (hi > 150 && (hi - lo) / hi > 0.45) n++ }
    return n / (d.length / 4)
  }, { data: `data:image/png;base64,${png.toString('base64')}` })
  return { neon: round(neon, 3), marks: 0 }
}
/** How far round each visible part of the board a pointer is on it, as the page's own hand says (boards.ts: cursor pointer): px across and down. */
const target = async (page, realm) => {
  const w = await at(realm), on = async (x, y) => { await page.mouse.move(x, y); return realm.evaluate(() => document.querySelector('canvas').style.cursor === 'pointer') }
  // (No further than the picture's edge: off it the pointer is on nothing.)
  const size = await page.evaluate(() => [innerWidth, innerHeight])
  const spanAt = async (cx, cy) => {
    if (!(await on(cx, cy))) return { wide: 0, high: 0 }
    const reach = async (dx, dy) => { let n = 0; const inside = (k) => { const x = cx + dx * k, y = cy + dy * k; return x >= 0 && x < size[0] && y >= 0 && y < size[1] }; while (n < 260 && inside(n + 2) && (await on(cx + dx * (n + 2), cy + dy * (n + 2)))) n += 2; return n }
    return { wide: (await reach(-1, 0)) + (await reach(1, 0)), high: (await reach(0, -1)) + (await reach(0, 1)) }
  }
  const boxes = w.parts?.length ? w.parts : [{ x0: w.x - w.wide / 2, y0: w.y - w.high / 2, x1: w.x + w.wide / 2, y1: w.y + w.high / 2 }]
  const parts = []
  for (const p of boxes) parts.push(await spanAt((p.x0 + p.x1) / 2, (p.y0 + p.y1) / 2))
  await page.mouse.move(5, 5)
  return { wide: Math.max(...parts.map((p) => p.wide)), high: Math.max(...parts.map((p) => p.high)), parts }
}
const click = (page, phone, x, y) => (phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y))
const until = (realm, what, ms = 60_000, arg = null) => realm.waitForFunction(what, arg, { timeout: ms }).then(() => true, () => false)

/**
 * There and back, then in again, then out again (page/explore.ts `back`), in the host's frame. In by the board, and back
 * by the way back's own control (on a desk the backquote key, by touch Back to the view in the hour's panel), with a
 * flight between: the first view is then as the page opened it (the eye, the boards a click opens, the controls hidden,
 * the host told `back`, the banner kept in the picture, a picture like the one before). In again by the board, a cell
 * of the roof broken, and out again by the panel's key (on a desk where motion is not wanted: no flight, the same
 * eye): the cell is still broken, and on a desk the picture is still the first one: only a box round the change is
 * the cells' (far.ts `edited`), not the 500 m of city round 555 California, which had taken X's tower out of it.
 */
const thereAndBack = async (options, phone) => {
  const size = `${options.viewport.width}x${options.viewport.height}`
  console.log(`\nthere and back, then in again (${size})`)
  const { context, page, realm } = await open(options, { hosted: true })
  const told = () => page.evaluate(() => window.told.map((m) => m.type))
  const press = (x, y) => click(page, phone, x, y)
  /** The picture with nothing still to make, all banner planes held where they were in the first picture (phase, direction and text), and a screenshot of it. */
  const settledShot = async (name, saved) => {
    await realm.evaluate((saved) => {
      const e = globalThis.engine, list = e.boards.planes ?? (e.boards.plane ? [e.boards.plane] : [])
      e.scale = 0.75
      list.forEach((p, i) => {
        const s = saved?.[i]
        if (s) {
          if (s.dir === 1 || s.dir === -1) p.dir = s.dir
          if (typeof s.text === 'string') p.overrideText?.(s.text)
        }
        p.hold = s?.phase ?? p.phase
      })
    }, saved)
    await until(realm, () => { const e = globalThis.engine; return e.world.stats.wanted === 0 && e.world.stats.stale === 0 && e.far.whole }, 20_000)
    await page.waitForTimeout(1200)
    const png = await page.screenshot({ path: join(shots, `${name}-${size}.png`) })
    return { png, phase: await realm.evaluate(() => (globalThis.engine.boards.planes ?? (globalThis.engine.boards.plane ? [globalThis.engine.boards.plane] : [])).map((p) => ({ phase: p.hold ?? null, dir: p.dir, text: p.text }))) }
  }
  /** How far apart two screenshots are: on average (0 to 255), and the share of their pixels more than 32 apart (%). */
  const differ = (a, b) => realm.evaluate(async ([a, b]) => {
    const load = async (s) => { const i = await createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob()), c = new OffscreenCanvas(i.width, i.height), g = c.getContext('2d'); g.drawImage(i, 0, 0); return g.getImageData(0, 0, i.width, i.height).data }
    const p = await load(a), q = await load(b); let sum = 0, off = 0
    for (let i = 0; i < p.length; i += 4) { const d = (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2])) / 3; sum += d; if (d > 32) off++ }
    return { mean: Math.round((sum / (p.length / 4)) * 100) / 100, off: Math.round((10000 * off) / (p.length / 4)) / 100 }
  }, [a.toString('base64'), b.toString('base64')])
  /** What of the first view a pointer opens: over each board that leads somewhere, and EXPLORE, the picture's cursor is a hand. */
  const clickable = async () => {
    const out = []
    for (const id of ['blog', 'x', 'linkedin', 'twitch', 'github', 'explore']) { const w = await realm.evaluate((id) => globalThis.engine.boards.where(id), id); if (!w) { out.push(`${id} unseen`); continue } const pt = hitPoint(w); await page.mouse.move(pt.x, pt.y); await page.waitForTimeout(60); if (!(await realm.evaluate(() => document.querySelector('canvas').style.cursor === 'pointer'))) out.push(id) }
    await page.mouse.move(5, 5)
    return out
  }
  /** The first view as the page has it: what is over the picture, who has the keys, and the body. */
  const view = () => realm.evaluate(() => {
    const e = globalThis.engine, seen = (s) => [...document.querySelectorAll(s)].some((el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
    return { first: document.documentElement.classList.contains('first'), engaged: e.first.engaged, state: e.explore.state, controls: [...document.querySelectorAll('#realm > *:not(.fold), #hud, #aim, #where, #over, #realm .home')].filter((el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })).map((el) => el.id ? `#${el.id}` : `.${[...el.classList].join('.')}`), fold: seen('#realm .fold'), landing: e.input.live('landing'), locked: e.input.locked, on: e.me.on, called: e.boards.plane?.called ?? null, cue: e.eggs?.things?.words ?? null, cues: [...document.querySelectorAll('#cues p')].filter((p) => p.checkVisibility({ visibilityProperty: true, opacityProperty: true })).length }
  })
  /** Every frame from now until the first view is back: how far the eye is from where it was (m), and the way's state. */
  const path = () => realm.evaluate(() => new Promise((done) => { const e = globalThis.engine, from = [e.pose.x, e.pose.y, e.pose.z], seen = []; const stop = e.watch(() => { seen.push([Math.hypot(e.pose.x - from[0], e.pose.y - from[1], e.pose.z - from[2]), e.explore.state]); if (e.explore.state === 'idle' && seen.length > 2) { stop(); done(seen) } }); setTimeout(() => { stop(); done(seen) }, 30_000) }))
  /** In by the board (1 click/tap opens the 3D map picker, Start confirms the Optical Dive): whether the visitor stands in the city. */
  const enter = async () => {
    const w = await at(realm), pt = hitPoint(w)
    await press(pt.x, pt.y)
    const picked = await until(realm, () => globalThis.engine.explore.state === 'picking' && globalThis.engine.map?.open && globalThis.engine.map?.picking, 10_000)
    if (!picked) return false
    await until(realm, () => globalThis.engine.map?.ready, 30_000)
    await page.waitForTimeout(450)
    const startBtn = realm.locator('#world-map .wm-visit')
    if (phone) await startBtn.tap(); else await startBtn.click()
    const went = await until(realm, () => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 60_000)
    await page.waitForTimeout(1200)
    return went
  }
  /** The panel's key, by touch or the pointer: the hour's panel opened, then Back to the view. What it says and how big it is. */
  const panelKey = async () => {
    const fold = await realm.evaluate(() => { const r = document.querySelector('#realm .fold').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })
    await press(...fold); await page.waitForTimeout(500)
    // (An entry of Experimental settings, #2436: switched on as a player would have it.)
    await realm.evaluate(() => { const i = document.querySelector('#realm input.acc-experimental-settings'); if (!i.checked) i.click() })
    const home = await realm.evaluate(() => { const b = document.querySelector('#realm .home'), r = b?.getBoundingClientRect(); return b && b.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ? { at: [r.x + r.width / 2, r.y + r.height / 2], size: [Math.round(r.width), Math.round(r.height)], words: b.textContent.trim() } : null })
    await page.screenshot({ path: join(shots, `back-panel-${size}.png`) })
    if (home) await press(...home.at)
    return home
  }
  const leave = async (how, meanwhile = null) => {
    const watching = path(), t0 = Date.now()
    const key = how === 'key' ? await page.keyboard.press('Backquote') : await panelKey()
    await meanwhile?.()
    const leaving = await realm.evaluate(() => globalThis.engine.explore.state)
    const frames = await watching, took = (Date.now() - t0) / 1000
    await page.waitForTimeout(1200)
    const steps = frames.filter((f) => f[1] === 'leaving').map((f) => f[0])
    const home = frames.at(-1)?.[0] ?? 0
    return { key, leaving, took, between: steps.length, far: Math.max(0, ...steps), mid: frames.filter(([d]) => d > 30 && d < home - 30).length }
  }
  try {
    const began = await eye(realm), first = await view(), before = await settledShot('back-before')
    check(!first.engaged && first.state === 'idle' && first.landing, 'the first view as it opens: nobody in, the board idle, the first view\'s mode live')
    await realm.evaluate(() => { for (const p of globalThis.engine.boards.planes ?? (globalThis.engine.boards.plane ? [globalThis.engine.boards.plane] : [])) { p.hold = null; p.overrideText?.(null) } })

    // ── In, and back by the way back's own control ──
    const went = await enter()
    // (On a desk the picture is clicked first, as a visitor who looks round does: the pointer is the picture's when the key goes back.)
    if (!phone) { await page.mouse.click(Math.round(options.viewport.width / 2), Math.round(options.viewport.height * 0.3)); await page.waitForTimeout(300) }
    const lockedIn = !phone && (await realm.evaluate(() => globalThis.engine.input.locked))
    const out = await leave(phone ? 'panel' : 'key')
    if (phone) check(!!out.key && out.key.size[1] >= 44, `by touch the hour's panel has ${out.key ? `"${out.key.words}", ${out.key.size.join(' x ')} px` : 'no way back'}`)
    check(went && out.leaving === 'leaving' && out.mid > 10 && out.far > 100 && out.took < 8, `in by the board, and ${phone ? 'Back to the view' : `the backquote key${lockedIn ? ', the pointer the picture\'s,' : ''}`} goes back: a flight, ${out.mid} of ${out.between} frames between the city and the park, the eye up to ${Math.round(out.far)} m away, ${round(out.took, 1)} s`)
    const after = await eye(realm), back = await view(), words = await told()
    check(same(after, began), `the eye is the first view's own: ${same(after, began) ? 'the same place, look and lens' : `at ${after.at.map((n) => round(n, 2))} looking ${round(after.yaw, 4)}, ${round(after.pitch, 4)} with ${round(after.fov, 2)} degrees, not ${began.at.map((n) => round(n, 2))} ${round(began.yaw, 4)}, ${round(began.pitch, 4)}, ${round(began.fov, 2)}`}`)
    check(back.first && !back.engaged && back.state === 'idle' && !back.controls.length && back.fold && back.landing && !back.on && back.called && back.cue === null && !back.cues, `the first view again: the controls hidden${back.controls.length ? ` (but ${back.controls.join(', ')})` : ''}, no cue left (${back.cue ?? 'none offered'}, ${back.cues} seen), the settings key there, the first view's mode live: ${back.landing}, no body, the board idle (${back.state}), the banner kept in the picture: ${back.called}`)
    check(words.filter((t) => t === 'engaged').length === 1 && words.filter((t) => t === 'back').length === 1 && words.lastIndexOf('back') > words.lastIndexOf('engaged'), `the host is told \`engaged\` then \`back\` (${words.join(', ')})`)
    const shut = await clickable()
    check(!shut.length, `the boards a pointer opens are open again: BLOG, X, LinkedIn, Twitch, GitHub, EXPLORE${shut.length ? ` (not ${shut.join(', ')})` : ''}`)
    const again1 = await settledShot('back-after', before.phase)
    const apart = await differ(before.png, again1.png)
    results[`back-${size}`] = { flight: { frames: out.between, seconds: round(out.took, 2), farM: Math.round(out.far) }, picture: apart }
    check(apart.mean < 2 && apart.off < 1, `the picture is the first view's: ${apart.mean} of 255 apart on average, ${apart.off}% of its pixels more than 32 apart (people and cars walk on)`)
    // A click on the sky is a click: no pointer is taken, nobody goes in.
    await press(Math.round(options.viewport.width * 0.8), Math.round(options.viewport.height * 0.12)); await page.waitForTimeout(400)
    const sky = await view()
    check(!sky.locked && !sky.engaged && sky.state === 'idle' && (phone || lockedIn), `a ${phone ? 'tap' : 'click'} on the sky takes no pointer and brings nothing${phone ? '' : `, the pointer let go on the way back (it was ${lockedIn ? 'the picture\'s' : 'NOT the picture\'s'} when the key was pressed)`}`)

    // ── In again, a cell broken, and out again by the panel's key ──
    await realm.evaluate(() => { for (const p of globalThis.engine.boards.planes ?? (globalThis.engine.boards.plane ? [globalThis.engine.boards.plane] : [])) { p.hold = null; p.overrideText?.(null) } })
    const again = await enter()
    const inside = await realm.evaluate(() => ({ home: document.querySelectorAll('#realm .home').length, walks: document.querySelectorAll('#realm .walks').length, help: document.querySelectorAll('#realm .help').length, engaged: globalThis.engine.first.engaged, first: document.documentElement.classList.contains('first') }))
    await page.screenshot({ path: join(shots, `back-again-${size}.png`) })
    check(again && inside.engaged && !inside.first && (await told()).filter((t) => t === 'engaged').length === 2 && inside.home === 1 && inside.walks <= 1 && inside.help <= 1, `in again by the board: the controls back, the host told \`engaged\` again, and each of the realm's own keys once (Back to the view ${inside.home}, Fly ${inside.walks}, the card ${inside.help})`)
    // A cell of the roof broken, two metres from the body.
    const hole = await realm.evaluate(() => { const e = globalThis.engine, f = e.me.feet.at; for (const [dx, dz] of [[20, 0], [-20, 0], [0, 20], [0, -20]]) { const at = [Math.round(f[0] + dx), Math.round(f[1] - 1), Math.round(f[2] + dz)], was = e.kind(...at); if (was) { e.set(at, 3, 0); return { at, was } } } return null })
    const broken = !!hole && (await until(realm, (at) => globalThis.engine.kind(...at) === 0, 5000, hole.at))
    if (!phone) await page.emulateMedia({ reducedMotion: 'reduce' })
    // (A phone is turned on its side on the way back: the first view it comes to is framed as a phone on its side has it, local.ts `upright`.)
    const realmFile = JSON.parse(readFileSync(join(here, 'sf/realm.json'), 'utf8'))
    const out2 = await leave('panel', phone ? async () => { await page.waitForTimeout(450); await page.setViewportSize({ width: options.viewport.height, height: options.viewport.width }) } : null)
    const kept = broken && (await realm.evaluate((at) => globalThis.engine.kind(...at) === 0 && globalThis.engine.world.done().length >= 1, hole.at)), back2 = await view(), eye2 = await eye(realm)
    const wide = { at: began.at, yaw: realmFile.arrive.yaw, pitch: realmFile.arrive.pitch, fov: realmFile.fov }
    check(broken && kept && back2.state === 'idle' && same(eye2, phone ? wide : began), `a cell broken (${hole ? `${hole.at.join(',')}, was ${hole.was}` : 'no solid cell beside the body'}), then out again by the panel's key${phone ? ', the phone turned on its side on the way' : ''}: the first view's eye${phone ? ` framed wide (${round(eye2.fov, 2)} degrees)` : ''}, and the cell still broken`)
    if (phone) {
      await page.setViewportSize(options.viewport); await page.waitForTimeout(1500)
      const eye3 = await eye(realm)
      check(same(eye3, began), `turned upright again in the first view, it is framed as an upright phone (${round(eye3.fov, 2)} degrees, as the page opened)`)
    }
    if (!phone) {
      // (A broken cell is not to be seen from the park; what it once took with it, the 500 m tile round it, was: X's tower.)
      const broke = await differ(before.png, (await settledShot('back-broken', before.phase)).png)
      results[`broken-${size}`] = { picture: broke }
      check(broke.mean < 2 && broke.off < 1, `with the cell broken the picture is still the first view's: ${broke.mean} of 255 apart on average, ${broke.off}% of its pixels more than 32 apart`)
    }
    if (!phone) check(!!out2.key && out2.mid === 0 && out2.between > 0, `where motion is not wanted it goes back with no flight: the eye in the city, then at the park (${out2.mid} of ${out2.between} frames between)`)
    if (!phone) {
      // A key on the way back cuts to the first view immediately (entry.ts skipping after 420 ms).
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      await enter()
      await page.keyboard.press('Backquote'); await page.waitForTimeout(500)
      await page.keyboard.press('KeyW')
      const t0 = Date.now(), cut = await until(realm, () => globalThis.engine.explore.state === 'idle', 5_000), took = (Date.now() - t0) / 1000
      await until(realm, () => { const e = globalThis.engine; return e.world.stats.wanted === 0 && e.world.stats.stale === 0 }, 15_000)
      const made = await realm.evaluate(() => { const e = globalThis.engine; return { whole: e.world.stats.wanted === 0 && e.world.stats.stale === 0, still: !!document.querySelector('#entry-still') } })
      check(cut && took < 1.2 && same(await eye(realm), began) && made.whole && !made.still, `a key on the way back cuts straight to the first view (${cut}, ${round(took, 2)} s): the same eye, its world made (${made.whole}), no still overlay left (${!made.still})`)
    }
  } finally {
    await context.close()
  }
}

// `--only back`: that step alone, wide and on a phone.
if (arg('only') === 'back') {
  try { await thereAndBack(WIDE, false); await thereAndBack(PHONE, true); check(errors.length === 0, `no errors on any page${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`) } catch (e) { console.log(`  FAIL ${e.message.split('\n')[0]}`); failures.push(e.message.split('\n')[0]) } finally { await browser.close(); site.stop(); back(); cleanupDist() }
  console.log(failures.length ? `\nsf-explore --only back: ${failures.length} failed\n${failures.map((f) => `  - ${f}`).join('\n')}` : '\nsf-explore --only back: passed')
  process.exit(failures.length ? 1 : 0)
}
try {
  // ── The first view on an ordinary link, in the host's frame ──
  console.log(`\nthe first view (cold cache, ${mbit} Mbit/s, 40 ms)`)
  const first = await open(WIDE, { hosted: true, slow: true })
  const { page, realm } = first
  const untilPark = sent(0, first.shown), parkCode = site.asked.filter((a) => a.at <= first.shown && /\/(page\/(entry|explore)|assets\/(c-)?(entry|explore)-[^/]+)\.js/.test(a.path)).length
  results.park = untilPark
  // Measured on Mac (#427, #431): 8.96–9.32 MB local (code 3.64 + tiles 3.32–3.69 + packs 0.99 + other 0.78 + manifest 0.23).
  check(untilPark.wireMB < 10, `${untilPark.wireMB} MB over the wire until the park is shown (bound 10 MB, #427): ${JSON.stringify(untilPark.of)}`)
  check(parkCode === 0, 'the way in (entry.js / explore.js) is fetched after the park is shown, not before')
  const view = await realm.evaluate(() => {
    const b = globalThis.engine.boards, box = (id) => { const w = b.where(id); return w && { x0: w.x - w.wide / 2, y0: w.y - w.high / 2, x1: w.x + w.wide / 2, y1: w.y + w.high / 2 } }
    const meet = (p, q) => p.x0 < q.x1 && p.x1 > q.x0 && p.y0 < q.y1 && p.y1 > q.y0, mine = box('explore'), parts = b.where('explore')?.parts ?? (mine ? [mine] : [])
    const laid = [...document.querySelectorAll('#first .corner > button, #realm .fold, #realm .sky, #realm .tools, #hud')].filter((el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })).map((el) => { const r = el.getBoundingClientRect(); return { x0: r.left, y0: r.top, x1: r.right, y1: r.bottom } })
    return { key: !!document.querySelector('#first .explore'), mine, inside: mine && mine.x0 > 0 && mine.y0 > 0 && mine.x1 < innerWidth && mine.y1 < innerHeight, over: b.records.filter((r) => r.id !== 'explore').filter((r) => { const o = box(r.id); return o && parts.some((p) => meet(p, o)) }).map((r) => r.id), under: laid.filter((l) => parts.some((p) => meet(p, l))).length, faced: b.faced('explore'), blogFaced: b.faced('blog'), button: document.querySelector('nav [data-board="explore"]')?.tagName, record: b.records.find((r) => r.id === 'explore'), tall: b.where('explore').tall, wide: b.where('explore').wide, blog: b.where('blog').tall, state: globalThis.engine.explore.state, engaged: globalThis.engine.first.engaged }
  })
  // (The picture's own scale held where a quiet machine has it: the GPU is shared with other checks, and at a third of the pixels no sign of 56 px is read.)
  await realm.evaluate(() => { globalThis.engine.scale = 0.75 })
  await page.waitForTimeout(1500)
  await page.screenshot({ path: join(shots, 'first-1280x720.png') })
  check(!view.key && view.state === 'idle' && !view.engaged, 'the first view has no Explore key, and nobody is in the realm yet')
  check(view.record?.type === 'neon' && view.record.does === 'explore' && view.button === 'BUTTON', `the PLAY sign is a neon board of the file that does "explore", and a button in the page for a keyboard (${view.button})`)
  check(view.inside && view.over.length === 0 && view.under === 0, `the board is in the picture at 1280 x 720, over no other board and under nothing${view.over.length ? ` (over ${view.over})` : ''}`)
  check(view.faced && !view.blogFaced, 'from the park the PLAY sign is shown as its face and BLOG as its cells, as it always was')
  const hit = await target(page, realm)
  results.board = { wide: { face: [round(view.wide), round(view.tall)], target: hit } }
  // (#429: the EXPLORE board it replaced was 67 px wide and 22 tall from here; the owner could not find the way in.
  // Each visible part of the neon blade — its vertical blade and arched PLAY arrow — is measured from its own center
  // so the clear corner beside the blade stays open for LinkedIn behind it.)
  const partsDesc = hit.parts.map((p) => `${p.wide}x${p.high}`).join(', ')
  check(view.tall >= 200 && view.wide >= 56 && hit.wide >= 70 && hit.high >= 180 && hit.parts.every((p) => p.wide >= 44 && p.high >= 44), `its face is ${round(view.wide)} px wide and ${round(view.tall)} tall (56 and 200 or more), and a click is on its parts ${partsDesc} px (max ${hit.wide} x ${hit.high}, every part >= 44 each way)`)
  const idle = await read(page, realm)
  check(idle.neon >= 0.12, `read from the picture: ${round(idle.neon * 100)}% of its box is lit neon (12% or more)`)
  const began = await eye(realm), told = () => page.evaluate(() => window.told.map((m) => m.type))
  check((await told()).includes('ready') && (await page.evaluate(() => window.told.find((m) => m.type === 'ready').boards.some((b) => b.id === 'explore'))), 'the host is told `ready` with the board')

  // ── Nothing done by chance ──
  console.log('\nnothing done by chance')
  await realm.evaluate(() => window.focus())
  // (B, which takes a body up or sets it down everywhere in the realm: each alone, and what has the keys looked at after each.)
  const keyed = []
  const writing = () => realm.evaluate(() => ({ on: globalThis.engine.me.on, writing: document.activeElement?.tagName === 'INPUT' || document.activeElement?.tagName === 'TEXTAREA', state: globalThis.engine.explore.state, line: (() => { const l = document.querySelector('.egg-line'); return !!l && !l.hidden && l.checkVisibility({ visibilityProperty: true, opacityProperty: true }) })() }))
  for (const key of ['KeyB', 'KeyW', 'Space', 'KeyO', 'Backspace', 'ArrowUp']) { await page.keyboard.press(key); await page.waitForTimeout(120); const e = await eye(realm), body = await writing(); if (!same(e, began) || e.engaged || e.top !== began.top || body.on || body.writing) keyed.push(key) }
  await page.keyboard.down('KeyW'); await page.waitForTimeout(600); await page.keyboard.up('KeyW')
  check(keyed.length === 0 && same(await eye(realm), began) && !(await eye(realm)).engaged, `keys move nothing, bring nothing and mean nothing: B, W, Space, O, Backspace, W held${keyed.length ? ` (${keyed.join(', ')} did something)` : ''}`)
  // Enter and the slash open the eggs' line, and do nothing else: what is typed shows on the banner, its Enter shuts
  // it, and however fast Enter is pressed after that it opens the line again and never asks for the way in.
  await realm.waitForFunction(() => globalThis.engine.eggs, null, { timeout: 30_000 })
  const lines = []
  for (const key of ['Enter', 'Slash']) { await page.keyboard.press(key); await page.waitForTimeout(200); lines.push({ key, ...(await writing()), eye: same(await eye(realm), began), engaged: (await eye(realm)).engaged }); await page.keyboard.press('Escape'); await page.waitForTimeout(200) }
  check(lines.every((l) => l.writing && l.line && l.eye && !l.engaged && l.state === 'idle' && !l.on), `in the first view Enter and the slash open the eggs' line and nothing else: ${lines.map((l) => `${l.key} ${l.line ? 'line shown' : 'no line'}${l.writing ? ', writing' : ''}, ${l.state}${l.engaged ? ', ENGAGED' : ''}`).join('; ')}`)
  await page.keyboard.press('Enter'); await page.waitForTimeout(150)
  await page.keyboard.type('hello city', { delay: 30 })
  const echoed = await realm.evaluate(() => globalThis.engine.signs.list().find((x) => x.id === 'banner')?.content?.text ?? null).catch(() => null)
  await page.keyboard.press('Enter')
  for (let i = 0; i < 6; i++) { await page.keyboard.press('Enter'); await page.waitForTimeout(45) }
  await page.keyboard.press('Escape'); await page.waitForTimeout(400)
  const afterLine = { ...(await writing()), eye: await eye(realm) }
  // A real egg said on that line works in the first view, and what it lays over the picture is seen there: the moon,
  // and a video's player with its keys. Esc puts each back; nobody is in the realm meanwhile.
  const eggSaid = async (words) => { await page.keyboard.press('Enter'); await page.waitForTimeout(150); await page.keyboard.type(words, { delay: 25 }); await page.keyboard.press('Enter'); await page.waitForTimeout(2500); return realm.evaluate(() => { const st = globalThis.engine.eggs.state, p = document.querySelector('.egg-player'), said = document.querySelector('.egg-status'); return { said: said?.textContent ?? '', saidHere: said?.parentElement?.id === 'first', hour: globalThis.engine.hour, running: st.running, player: !!p && !p.hidden && p.checkVisibility({ visibilityProperty: true, opacityProperty: true }), engaged: globalThis.engine.first.engaged, state: globalThis.engine.explore.state } }) }
  const mooned = await eggSaid('moon')
  await page.keyboard.press('Escape'); await page.waitForTimeout(800)
  const rolled = await eggSaid('rickroll')
  await page.keyboard.press('Escape'); await page.waitForTimeout(1500)
  check(/moon is up/.test(mooned.said) && mooned.saidHere && mooned.hour !== null && !mooned.engaged && mooned.state === 'idle' && (rolled.running !== 'rickroll' || rolled.player) && !rolled.engaged && rolled.state === 'idle', `eggs said on the line in the first view work there: "moon" brings the night ("${mooned.said}", said ${mooned.saidHere ? 'beside the first view\'s keys' : 'where it is hidden'}, the hour ${mooned.hour === null ? 'unset' : round(mooned.hour, 1)}); "rickroll" ${rolled.running === 'rickroll' ? `plays, its player ${rolled.player ? 'seen' : 'HIDDEN'}` : `did not start here (${rolled.running}), so its player was not looked at`}; nobody is in the realm`)
  await page.waitForTimeout(6500)
  check(/hello city/.test(echoed ?? '') && afterLine.state === 'idle' && !afterLine.eye.engaged && same(afterLine.eye, began) && !afterLine.writing && !(await told()).includes('engaged'), `a line typed and said, then Enter pressed six times fast: nobody is in the realm, the way in is not asked (${afterLine.state}), the eye where it was; as it was typed the banner said "${echoed}"`)
  await page.mouse.move(300, 200); await page.mouse.down(); await page.mouse.move(520, 260, { steps: 8 }); await page.mouse.up()
  await page.mouse.click(1000, 120)
  await page.waitForTimeout(400)
  const afterClicks = await eye(realm)
  check(same(afterClicks, began) && !afterClicks.engaged && !afterClicks.locked && (await state(realm)) === 'idle', 'a drag and a click on the sky move nothing, take no pointer and bring nothing')

  // ── Asked once: 1-click PLAY opens the 3D map picker without engaging (#23, #99, page/entry.ts) ──
  console.log('\nasked once (3D map picker)')
  const armAt = Date.now()
  let w = await at(realm), pt = hitPoint(w)
  await page.mouse.click(pt.x, pt.y)
  const pickerOpened = await until(realm, () => globalThis.engine.explore.state === 'picking' && globalThis.engine.map?.open && globalThis.engine.map?.picking, 10_000)
  await until(realm, () => globalThis.engine.map?.ready, 30_000)
  await page.waitForTimeout(450)
  const picked = await realm.evaluate(() => ({
    state: globalThis.engine.explore.state,
    engaged: globalThis.engine.first.engaged,
    mapOpen: !!globalThis.engine.map?.open,
    picking: !!globalThis.engine.map?.picking,
    name: document.querySelector('#world-map .wm-route-name')?.textContent ?? '',
    start: document.querySelector('#world-map .wm-visit')?.textContent ?? '',
  }))
  await page.screenshot({ path: join(shots, 'armed-1280x720.png') })
  check(pickerOpened && picked.state === 'picking' && !picked.engaged && !(await told()).includes('engaged') && picked.mapOpen && picked.picking && picked.name === 'North Beach' && picked.start === 'Play here', `one click opens the 3D map picker (${picked.name} / ${picked.start}), nobody is in the realm, the host is told nothing`)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(400)
  const escaped = await realm.evaluate(() => ({ state: globalThis.engine.explore.state, mapOpen: !!globalThis.engine.map?.open, picking: !!globalThis.engine.map?.picking }))
  check(escaped.state === 'idle' && !escaped.mapOpen && !escaped.picking && same(await eye(realm), began), 'Esc closes the map picker cleanly: back to idle, the eye where it was')
  // A double click opens the map picker once without engaging the realm.
  w = await at(realm); pt = hitPoint(w)
  await page.mouse.click(pt.x, pt.y); await page.waitForTimeout(90); await page.mouse.click(pt.x, pt.y)
  await page.waitForTimeout(400)
  const doubled = await realm.evaluate(() => ({ state: globalThis.engine.explore.state, engaged: globalThis.engine.first.engaged }))
  await page.keyboard.press('Escape'); await page.waitForTimeout(350)
  check(doubled.state === 'picking' && !doubled.engaged && (await state(realm)) === 'idle', `a double click opens the map picker without engaging (${doubled.state}), and Esc returns to idle`)

  // ── Enter via Start, on the throttled link ──
  console.log(`\nenter via Start (${mbit} Mbit/s, 40 ms)`)
  w = await at(realm); pt = hitPoint(w)
  await page.mouse.click(pt.x, pt.y)
  await until(realm, () => globalThis.engine.explore.state === 'picking' && globalThis.engine.map?.ready, 30_000)
  await page.waitForTimeout(450)
  const wentAt = Date.now()
  await realm.locator('#world-map .wm-visit').click()
  const settled = await until(realm, () => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 60_000)
  const settledAt = Date.now()
  const took = (settledAt - wentAt) / 1000, fetched = sent(armAt, settledAt)
  results.flight = { seconds: round(took, 2), sinceFirstClick: fetched, afterGo: sent(wentAt, settledAt) }
  console.log(JSON.stringify(results.flight, null, 1))
  check(settled, `Start dives into San Francisco and lands on foot (${round(took, 1)} s)`)
  if (!settled) throw new Error('the entry dive did not end')
  check(fetched.requests > 0, `${fetched.wireMB} MB in ${fetched.requests} requests between the first click and landing: ${JSON.stringify(fetched.of)}`)
  await first.lift()
  await page.waitForTimeout(1200)
  const inside = await realm.evaluate(() => {
    const e = globalThis.engine, f = e.me.feet, s = e.explore.stand, vis = (el) => !!el && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    const sky = document.querySelector('#realm .sky'), fold = document.querySelector('#realm .fold')
    return { engaged: e.first.engaged, first: document.documentElement.classList.contains('first'), on: e.me.on, view: e.me.view, stand: s, off: f && Math.hypot(f.at[0] - s.x, f.at[2] - s.z), sky: vis(sky), fold: vis(fold), home: document.querySelectorAll('#realm .home').length }
  })
  await page.screenshot({ path: join(shots, 'third-1280x720.png') })
  check(inside.engaged && !inside.first && (await told()).filter((t) => t === 'engaged').length === 1, 'the visitor is in: the controls are shown, and the host is told `engaged` once')
  check(inside.on && inside.view === 'behind' && inside.off !== null && inside.off < 30 && Math.hypot(inside.stand.x / 10 - 52125, inside.stand.z / 10 - 66340) < 40, `the visitor stands on foot in North Beach (${round((inside.off ?? 0) / 10, 2)} m from stand, at ${Math.round(inside.stand.x / 10)}, ${Math.round(inside.stand.z / 10)})`)
  check(!inside.sky && inside.fold && inside.home === 1, 'the hour\'s panel is folded behind its key, with one Back to the view button inside')

  // ── Parachute canopy and flying ──
  console.log('\ncanopy and flying')
  const track = () => realm.evaluate(() => { const m = globalThis.engine.me, f = m.feet; return { t: performance.now(), y: f.at[1], x: f.at[0], z: f.at[2], aloft: m.aloft, canopy: m.canopy } })
  const streetY = await realm.evaluate(() => globalThis.engine.me.feet.at[1])
  await realm.evaluate(() => { const e = globalThis.engine; e.me.walk(false); e.pose.y += 60; e.me.walk(true) })
  const aloft = await until(realm, () => globalThis.engine.me.aloft && globalThis.engine.me.feet, 10_000)
  await page.waitForTimeout(500)
  await page.keyboard.press('Space')
  await page.waitForTimeout(900)
  const c0 = await track()
  await page.keyboard.down('KeyW'); await page.waitForTimeout(1500); const c1 = await track(); await page.keyboard.up('KeyW')
  await page.screenshot({ path: join(shots, 'canopy-1280x720.png') })
  const sink = (c0.y - c1.y) / (c1.t - c0.t) * 100, glide = Math.hypot(c1.x - c0.x, c1.z - c0.z) / (c1.t - c0.t) * 100
  check(aloft && c0.canopy && c1.canopy && sink > 2.5 && sink < 5.5, `Space in the air opens a canopy that sinks at ${round(sink)} m/s (4)`)
  check(glide > 3, `it is steered: ${round(glide)} m/s across with W held`)
  const landed = await until(realm, () => !globalThis.engine.me.aloft && !globalThis.engine.me.canopy, 40_000), down = await track()
  await page.screenshot({ path: join(shots, 'landed-1280x720.png') })
  check(landed && down.y < streetY + 600, `it lands and the canopy is gone (${round(down.y / 10)} m, on its feet: ${!down.aloft})`)
  await page.keyboard.press('KeyB')
  await page.waitForTimeout(400)
  check(await realm.evaluate(() => globalThis.engine.me.on && !globalThis.engine.me.jet.on && !globalThis.engine.me.aloft), 'B lifts nobody who has not found the jetpack')
  await first.context.close()

  // ── The host's word ──
  console.log('\nthe host\'s `explore`')
  {
    const { context, page, realm } = await open(WIDE, { hosted: true })
    await page.evaluate(() => window.ask({ type: 'explore' }))
    await page.waitForTimeout(250)
    const going = await state(realm)
    // Click mid-dive after the 420 ms skip window: cuts cleanly without opening a board or locking the pointer.
    await page.waitForTimeout(350)
    await page.mouse.click(640, 360)
    const in1 = await until(realm, () => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 30_000)
    await page.waitForTimeout(800)
    const after = await realm.evaluate(() => { const e = globalThis.engine, f = e.me.feet, s = e.explore.stand; return { off: f ? Math.hypot(f.at[0] - s.x, f.at[2] - s.z) : null, on: e.me.on, locked: !!document.pointerLockElement || e.input.locked } })
    const heard = await page.evaluate(() => window.told.map((m) => m.type))
    check((going === 'going' || going === 'in') && in1 && heard.filter((t) => t === 'engaged').length === 1, 'host `explore` enters directly without asking twice, and tells the host `engaged` once')
    check(!heard.includes('navigate') && !after.locked && after.on && after.off !== null && after.off < 30, `a click mid-dive opens no board and takes no pointer (${after.locked ? 'taken' : 'free'}), body on foot (${after.off === null ? 'no body' : `${round(after.off / 10, 1)} m off`})`)
    await page.mouse.click(120, 300); await page.waitForTimeout(400)
    check(await realm.evaluate(() => !!document.pointerLockElement || globalThis.engine.input.locked), 'once in, a click on the canvas takes the pointer')
    await context.close()
  }
  {
    // Said before `ready`, by a host that does not wait for it, on the throttled link from a cold cache.
    const context = await browser.newContext(WIDE), page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.message))
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: (mbit * 1e6) / 8, uploadThroughput: (5 * 1e6) / 8 })
    const lift = () => cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    await page.goto(`${site.url}/host-early.html`)
    const realm = page.frames().find((f) => f.url().includes('/sf/index.html'))
    await realm.waitForFunction(() => globalThis.engine?.explore && globalThis.engine.watch, null, { timeout: 240_000, polling: 'raf' })
    const settled = await until(realm, () => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 90_000)
    const stood = await realm.evaluate(() => { const e = globalThis.engine, f = e.me.feet, s = e.explore.stand; return f ? { on: e.me.on, off: Math.hypot(f.at[0] - s.x, f.at[2] - s.z), aloft: e.me.aloft } : null })
    await lift()
    check(settled && (await page.evaluate(() => window.told.filter((m) => m.type === 'engaged').length)) === 1, 'said before `ready` it is kept: dives as soon as the way in has come and tells `engaged` once')
    check(!!stood && stood.on && stood.off < 30 && !stood.aloft, `stands on foot after early host explore (${stood ? `${round(stood.off / 10, 1)} m off, aloft: ${stood.aloft}` : 'no body'})`)
    await context.close()
  }

  // ── The keyboard; a key in the dive ──
  console.log('\nthe keyboard')
  {
    const { context, page, realm } = await open(WIDE)
    let focused = false
    for (let i = 0; i < 12 && !focused; i++) { await page.keyboard.press('Tab'); focused = await realm.evaluate(() => document.activeElement?.dataset?.board === 'explore') }
    const seen = focused && (await realm.evaluate(() => { const r = document.activeElement.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.width > 20 }))
    await page.keyboard.press('Enter')
    const picked = await until(realm, () => globalThis.engine.explore.state === 'picking' && globalThis.engine.map?.open && globalThis.engine.map?.picking, 10_000)
    await page.keyboard.press('Escape'); await page.waitForTimeout(350)
    const backIdle = await state(realm)
    await realm.evaluate(() => document.querySelector('nav [data-board="explore"]').focus())
    await page.keyboard.press('Enter')
    await until(realm, () => globalThis.engine.explore.state === 'picking' && globalThis.engine.map?.ready, 30_000)
    await page.waitForTimeout(350)
    await realm.locator('#world-map .wm-visit').click()
    await page.waitForTimeout(600)
    await page.keyboard.press('Backspace')
    const cut = await until(realm, () => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 25_000)
    await page.waitForTimeout(1000)
    const there = await realm.evaluate(() => { const e = globalThis.engine, f = e.me.feet, s = e.explore.stand; return { off: f ? Math.hypot(f.at[0] - s.x, f.at[2] - s.z) : null, on: e.me.on, modal: !!document.querySelector('dialog[open]') } })
    check(focused && seen && picked && backIdle === 'idle', `Tab reaches the board's button, which is then seen; Enter opens the 3D map picker, Esc returns to ${backIdle}`)
    check(cut && there.on && !there.modal && there.off !== null && there.off < 30, `Backspace mid-dive does not reset the world or open a confirm dialog (in: ${cut}, on foot: ${there.on}, dialog: ${there.modal})`)
    await context.close()
  }

  // ── A realm with no board that leads in ──
  console.log('\nno way in')
  {
    const context = await browser.newContext(WIDE), page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${site.url}/sf/index.html?boards=0`)
    await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && globalThis.engine.first, null, { timeout: 300_000 })
    await page.waitForTimeout(1500)
    const before = await page.evaluate(() => globalThis.engine.first.engaged)
    await page.keyboard.press('KeyW')
    await page.waitForTimeout(600)
    check(!before && (await page.evaluate(() => globalThis.engine.first.engaged)), 'with ?boards=0 nothing leads in: a key ends the first view, as it used to')
    await context.close()
  }
  {
    // The board is there and what it does could not be fetched: a click on the board itself ends the first view.
    const context = await browser.newContext(WIDE), page = await context.newPage()
    await page.route(/\/(page\/(entry|explore)|assets\/(c-)?(entry|explore)-[^/]+)\.js/, (route) => route.abort())
    await page.goto(`${site.url}/sf/index.html?boards=1`)
    await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && globalThis.engine.first && globalThis.engine.boards?.where('explore') && globalThis.engine.eggs, null, { timeout: 300_000 })
    await page.waitForTimeout(1500)
    const before = await page.evaluate(() => ({ engaged: globalThis.engine.first.engaged, way: !!globalThis.engine.explore }))
    const w = await at(page), pt = hitPoint(w)
    await page.mouse.click(pt.x, pt.y)
    await page.waitForTimeout(600)
    check(!before.engaged && !before.way && (await page.evaluate(() => globalThis.engine.first.engaged)), 'with the board there and its flow not to be had (the fetch refused), a click on the board itself ends the first view')
    await context.close()
  }

  // ── Where motion is not wanted ──
  console.log('\nreduced motion')
  {
    const { context, page, realm } = await open({ ...WIDE, reducedMotion: 'reduce' })
    const before = await eye(realm)
    // Watch for `#entry-still` and `#entry-stage` (#385 stage cue over the still) and track eye frames during reduced-motion entry.
    const watching = realm.evaluate(() => new Promise((done) => {
      const e = globalThis.engine, from = [e.pose.x, e.pose.z], seen = []
      let stage = '', stillOk = null
      const stop = e.watch(() => {
        const st = document.querySelector('#entry-stage')
        if (st && !stage) stage = st.textContent ?? ''
        const c = document.querySelector('#entry-still')
        if (c && !stillOk) {
          const small = new OffscreenCanvas(64, 36), g = small.getContext('2d')
          g.drawImage(c, 0, 0, 64, 36)
          const d = g.getImageData(0, 0, 64, 36).data
          let sum = 0, sq = 0
          for (let i = 0; i < d.length; i += 4) { const l = (d[i] + d[i + 1] + d[i + 2]) / 3; sum += l; sq += l * l }
          const mean = sum / (d.length / 4)
          stillOk = { mean: Math.round(mean), spread: Math.round(Math.sqrt(Math.max(0, sq / (d.length / 4) - mean * mean))) }
        }
        const s = e.explore.stand
        seen.push([Math.hypot(e.pose.x - from[0], e.pose.z - from[1]), Math.hypot(e.pose.x - s.x / 10, e.pose.z - s.z / 10)])
        if (e.explore.state === 'in') { stop(); done({ seen, stage, stillOk }) }
      })
      setTimeout(() => { stop(); done({ seen, stage, stillOk }) }, 30_000)
    }))
    await realm.evaluate(() => { void globalThis.engine.explore.go() })
    const rm = await watching
    await page.waitForTimeout(1000)
    const between = rm.seen.filter(([park, dest]) => park > 30 && dest > 40).length
    const clean = await realm.evaluate(() => ({ state: globalThis.engine.explore.state, still: !!document.querySelector('#entry-still'), stage: !!document.querySelector('#entry-stage') }))
    check(clean.state === 'in' && between === 0 && !clean.still && !clean.stage, `reduced motion enters with no flight (${between} of ${rm.seen.length} frames between) and clears still & stage cue`)
    check(!!rm.stillOk && rm.stillOk.spread > 20 && rm.stillOk.mean > 40 && /Heading to North Beach/.test(rm.stage), `reduced motion shows the first-view still (mean ${rm.stillOk?.mean}, spread ${rm.stillOk?.spread}) with a stage cue ("${rm.stage}")`)
    void before
    await context.close()
  }

  // ── There and back, then in again: wide and on a phone ──
  await thereAndBack(WIDE, false)
  await thereAndBack(PHONE, true)

  // ── A phone opened on its side, then turned upright: framed as an upright phone is, the board in its picture ──
  console.log('\na phone turned upright')
  {
    const { context, page, realm } = await open({ ...PHONE, viewport: { width: 844, height: 390 } })
    const wide = await at(realm)
    await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(1500)
    const w = await at(realm), fov = await realm.evaluate(() => globalThis.engine.fov)
    const lens = JSON.parse(readFileSync(join(here, 'sf/realm.json'), 'utf8')).upright.fov
    check(!!w && w.x - w.wide / 2 > 0 && w.x + w.wide / 2 < 390 && w.y > 0 && w.y < 844 && Math.abs(fov - lens) < 0.01, `opened on its side (the board at ${wide ? Math.round(wide.x) : 'none'} of 844 px) and turned upright, it is framed as an upright phone: the board at ${w ? `${Math.round(w.x - w.wide / 2)} to ${Math.round(w.x + w.wide / 2)}` : 'none'} of 390 px, the lens ${round(fov, 2)} degrees`)
    await context.close()
  }

  // ── A phone ──
  console.log('\nan upright phone')
  {
    const { context, page, realm } = await open(PHONE)
    await realm.evaluate(() => { globalThis.engine.scale = 0.5 })
    await page.waitForTimeout(1500)
    const v = await realm.evaluate(() => { const b = globalThis.engine.boards, w = b.where('explore'), o = b.where('blog'); return { inside: w.x - w.wide / 2 > 0 && w.x + w.wide / 2 < innerWidth && w.y > 0 && w.y < innerHeight, wide: w.wide, tall: w.tall, blog: o.tall, faced: b.faced('explore'), blogFaced: b.faced('blog'), clear: Math.abs(w.y - o.y) > (w.high + o.high) / 2 } })
    await page.screenshot({ path: join(shots, 'first-390x844.png') })
    const idleP = await read(page, realm)
    const hitP = await target(page, realm)
    results.board.phone = { face: [round(v.wide), round(v.tall)], target: hitP }
    const partsP = hitP.parts.map((p) => `${p.wide}x${p.high}`).join(', ')
    check(v.inside && v.clear && v.tall >= 150 && v.wide >= 36 && hitP.parts.every((p) => p.wide >= 44 && p.high >= 44), `the board is in the phone's picture, ${round(v.wide)} px wide and ${round(v.tall)} tall (150 or more), clear of BLOG; a tap is on its parts ${partsP} px (44 each way or more)`)
    check(v.faced && !v.blogFaced && idleP.neon >= 0.12, `shown as its face there (BLOG as its cells, as it always was), and read from the picture: ${round(idleP.neon * 100)}% of its box lit neon`)
    // Without the far model covering 555 California (still loading, failed, or ?farreach=0), the coarse marched voxels
    // must not occlude the PLAY sign's face.
    {
      const nf = await open(PHONE, { query: '&farreach=0' })
      await nf.page.waitForTimeout(1500)
      const nfFaced = await nf.realm.evaluate(() => globalThis.engine.boards.faced('explore'))
      const nfRead = await read(nf.page, nf.realm)
      check(nfFaced && nfRead.neon >= 0.12, `with coarse voxels (?farreach=0) on a phone, the PLAY sign still reads: ${round(nfRead.neon * 100)}% of its box lit neon`)
      await nf.context.close()
    }
    // The whole first view on the phone: BLOG, the four logos, PLAY, the banner and the Pyramid in the picture.
    await until(realm, () => { const p = globalThis.engine.boards.plane?.box; return !!p && p.x0 >= 4 && p.x1 <= innerWidth - 4 }, 20_000)
    const restP = await framed(realm)
    check(!restP.out.length && !restP.under, `the phone's first view holds BLOG, X, LinkedIn, Twitch, GitHub, EXPLORE, the banner and the Pyramid whole${restP.out.length ? `; out of it: ${restP.out.join(', ')}` : ''}${restP.under ? '; BLOG is under the credits key' : ''}`)
    let w = await at(realm), ptP = hitPoint(w)
    await page.touchscreen.tap(ptP.x, ptP.y)
    const pickedP = await until(realm, () => globalThis.engine.explore.state === 'picking' && globalThis.engine.map?.open && globalThis.engine.map?.ready, 30_000)
    await page.waitForTimeout(500)
    const once = await realm.evaluate(() => ({ state: globalThis.engine.explore.state, engaged: globalThis.engine.first.engaged, start: document.querySelector('#world-map .wm-visit')?.textContent ?? '' }))
    await page.screenshot({ path: join(shots, 'armed-390x844.png') })
    await realm.locator('#world-map .wm-visit').tap()
    const in2 = await until(realm, () => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 60_000)
    await page.waitForTimeout(2000)
    await page.screenshot({ path: join(shots, 'third-390x844.png') })
    const thumbs = await realm.evaluate(() => { const vis = (el) => !!el && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }), t = (s) => document.querySelector(s)?.textContent.trim(); return { walks: vis(document.querySelector('#realm .walks')) && t('#realm .walks'), up: vis(document.querySelector('#realm .act .up')) && t('#realm .act .up'), fov: globalThis.engine.fov } })
    check(pickedP && once.state === 'picking' && !once.engaged && once.start === 'Play here' && in2, `one tap opens the map picker ("${once.start}"), tapping Play here enters`)
    check(thumbs.walks === 'Fly' && thumbs.up === 'Jump', `a thumb has the keys: ${thumbs.up} (in the air: Chute), ${thumbs.walks}`)
    // The key that rises opens the canopy in the air.
    await realm.evaluate(() => { const e = globalThis.engine; e.me.walk(false); e.pose.y += 60; e.me.walk(true) })
    await until(realm, () => globalThis.engine.me.aloft && globalThis.engine.me.feet, 10_000)
    await page.waitForTimeout(400)
    const label = await realm.evaluate(() => document.querySelector('#realm .act .up').textContent.trim()), key = await realm.evaluate(() => { const r = document.querySelector('#realm .act .up').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] })
    await page.touchscreen.tap(key[0], key[1])
    await page.waitForTimeout(700)
    await page.screenshot({ path: join(shots, 'canopy-390x844.png') })
    check(label === 'Chute' && (await realm.evaluate(() => globalThis.engine.me.canopy)), 'in the air that key says Chute, and a tap on it opens the canopy')
    await context.close()
  }
  check(errors.length === 0, `no errors on any page${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`)
} catch (e) {
  console.log(`  FAIL ${e.message.split('\n')[0]}`)
  failures.push(e.message.split('\n')[0])
} finally {
  await browser.close()
  site.stop()
  back()
  cleanupDist()
}
writeFileSync(join(shots, 'results.json'), JSON.stringify(results, null, 1))
console.log(failures.length ? `\nsf-explore: ${failures.length} failed\n${failures.map((f) => `  - ${f}`).join('\n')}` : '\nsf-explore: passed')
process.exit(failures.length ? 1 : 0)
