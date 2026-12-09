// Making in the page (#526, page/maker.ts), checked: the folder `node sf/build.mjs` writes, served as plain files, with
// no helper and no world's server. Chrome with WebGPU; one GPU is shared, so a failed run is worth one more.
//
//   node test/sf-make.mjs [--no-build] [--dist dist-sf] [--shots ~/.village/engine/sf/make/check] [--headed]
//
// It fails unless:
//   - on the roof where the way in leaves a visitor, on foot, a kept thing asked for by the keys alone is made there,
//     on what they stand on (with no `?making=1` query flag);
//   - in the first view (before exploring) there is no bar, and nothing of the maker or its shelf is asked for;
//   - once in the realm: the bar is there, nothing of the maker is asked for until it is used, Enter opens the bar to
//     make on and the slash opens the line to the city; typing the words for a kept car shows its ghost, Enter makes
//     it, and there is one living thing more than before, which drives a metre and more;
//   - words for a kept thing of cells make it: its record is in `engine.things`, and its cells are in the page's own
//     core at places sampled from that record;
//   - `engine.unmake()` takes the last one out (record and cells), and "undo" on the bar takes out the car;
//   - with no model seam, words nothing kept answers make nothing, and say so (page/connect.ts: test/sf-connect.mjs);
//   - nothing of the maker or the shelf was asked for before the bar was used;
//   - with a model handed in (`engine.making.model`, a stand-in that answers with a reply kept here): a wish nobody typed
//     never reaches it; a typed one is made from its reply; a reply with a script and keys of its own makes the same
//     cells and the same record as the plain one (nothing in it runs); a picture given goes to it as a picture.
// No model is run: the stand-in proves the pipeline only.
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const dist = join(here, arg('dist', 'dist-sf')), shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'make', 'check'))
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
mkdirSync(shots, { recursive: true })
const site = await plain(dist, '127.0.0.1', 0)
const back = await turn()
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
const browser = await chromium.launch({ ...CHROME, headless: !has('headed') })
const errors = []
/** What of the maker a page asked for: its module (bundled or unbundled), the modules only it reaches, its shelf. */
const MAKER = /^\/(page\/maker\.js|assets\/c-maker-[^/]+\.js|make\/|text\.js|sf\/shelf\/)/
const makerAsked = (from = 0) => site.asked.filter((a) => a.at >= from && MAKER.test(a.path)).map((a) => a.path)

/** A page of the realm, in once the park is whole: by the host's way in (explore.ts `go`), then stood on the street at the kept car's kerb, looking along it. */
const open = async (query, { roof = false } = {}) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } }), page = await context.newPage()
  page.on('pageerror', (e) => errors.push(e.message))
  const from = Date.now()
  await page.goto(`${site.url}/sf/index.html?boards=1${query.replace(/^\?/, '&')}`)
  await page.waitForFunction(() => globalThis.engine?.explore && globalThis.engine.seen?.whole > 0, null, { timeout: 300_000 })
  const before = makerAsked(from).length
  await page.evaluate(() => globalThis.engine.explore.go())
  await page.waitForFunction(() => globalThis.engine.first.engaged && globalThis.engine.explore.state === 'in', null, { timeout: 60_000 })
  // (`roof`: left where the flight leaves a visitor, on the roof by the sign, on foot.)
  if (roof) { await page.waitForTimeout(5000); return { context, page, from, before } }
  // Off the roof the flight leaves the visitor on, to the street the realm parks its car in (sf/realm.json `kept`),
  // looking west along it; once the page holds the tiles there, the eye 1.7 m over the street's top.
  const stand = () => page.evaluate(() => {
    const e = globalThis.engine, k = e.local.kept[0].at, x = k[0] + 80, z = k[2] + 2
    let y = 1500
    for (; y > 0 && !e.kind(x, y, z); y--);
    e.me.walk(false)
    Object.assign(e.pose, { x: x / 10, y: (y + 18) / 10, z: z / 10, yaw: -Math.PI / 2, pitch: -0.3 })
    return y
  })
  await stand()
  await page.waitForTimeout(3000)
  await stand()
  await page.waitForFunction(() => { const e = globalThis.engine; return e.world.stats.wanted === 0 && e.world.stats.stale === 0 }, null, { timeout: 120_000 }).catch(() => {})
  await page.waitForTimeout(1500)
  return { context, page, from, before }
}
/** Types words on the bar as a person would, and waits for the ghost (or a while for none). */
const type = async (page, words) => {
  await page.evaluate(() => globalThis.engine.hud.line.show())
  await page.fill('#line', '')
  await page.type('#line', words, { delay: 40 })
}

// ── On the EXPLORE arrival roof (555 California St, #9), by the keys alone ──
// (Found on the live site: on the EXPLORE roof facing the sign, Enter, "a car", Enter landed under the EXPLORE sign
// in its shadow, clipping the sign's legs/overhang. It must land in open sunlit space clearly separated from the sign
// legs/box, with clear sky overhead, solid roof underfoot, and visible in the picture.)
{
  const { context, page } = await open('', { roof: true })
  // First verify where the default way in leaves a visitor also accepts a wish by keys alone.
  const arrivalStood = await page.evaluate(() => { const e = globalThis.engine, f = e.me.feet?.at; return f ? { feet: f.map(Math.round), on: e.me.on } : null })
  // Move onto the 555 California EXPLORE arrival roof stand (sf/boards.json `explore.stand`), on foot, facing the sign.
  await page.evaluate(async () => {
    const e = globalThis.engine
    const board = e.boards.records.find((b) => b.does === 'explore')
    const [sx, sz, yawDeg] = board.stand
    const yaw = (yawDeg * Math.PI) / 180
    e.me.walk(false)
    // (Over every roof: the board's `at` is its own point, which hangs beside the tower, not the roof.)
    Object.assign(e.pose, { x: sx / 10, y: 300, z: sz / 10, yaw, pitch: -0.1 })
    await new Promise((r) => setTimeout(r, 1500))
    const foot = e.core ? e.core.feet_at(sx, sz) : (() => { let y = 3000; for (; y > 0 && !e.kind(sx, y, sz); y--); return y + 1 })()
    Object.assign(e.pose, { x: sx / 10, y: (foot + 18.5) / 10, z: sz / 10, yaw, pitch: -0.1 })
    e.me.view = 'behind'
    e.me.standOff = 1
    e.me.walk(true)
  })
  await page.waitForFunction(() => { const e = globalThis.engine; return e.me.on && !!e.me.feet && e.world.stats.wanted === 0 && e.world.stats.stale === 0 }, null, { timeout: 120_000 }).catch(() => {})
  await page.waitForTimeout(2000)
  const stood = await page.evaluate(() => { const e = globalThis.engine, f = e.me.feet?.at; return f ? { feet: f.map(Math.round), on: e.me.on } : null })
  await page.keyboard.press('Enter'); await page.waitForTimeout(600)
  await page.keyboard.type('a car', { delay: 40 }); await page.waitForTimeout(2500)
  await page.keyboard.press('Enter')
  const made = await page.waitForFunction(() => globalThis.engine.things.all.size > 0, null, { timeout: 60_000 }).then(() => true, () => false)
  await page.waitForTimeout(1500)
  const roofEval = await page.evaluate(() => {
    const e = globalThis.engine, t = [...e.things.all.values()][0]
    if (!t) return null
    const signBox = e.boards.box('explore')
    const across = t.facing === 'east' || t.facing === 'west'
    const hx = Math.ceil((across ? t.size[2] : t.size[0]) / 2)
    const hz = Math.ceil((across ? t.size[0] : t.size[2]) / 2)
    const cx = t.at[0], cy = t.at[1], cz = t.at[2]
    const topY = cy + t.size[1]
    // Horizontal clearance from the PLAY sign's box (its point, beside the tower: boards.box) in cells.
    const gapX = signBox ? Math.max(0, signBox[0] - (cx + hx), (cx - hx) - signBox[3]) : Infinity
    const gapZ = signBox ? Math.max(0, signBox[2] - (cz + hz), (cz - hz) - signBox[5]) : Infinity
    const signClear = Math.hypot(gapX, gapZ)
    // Open sky overhead: zero solid cells from topY + 2 up to topY + 200 across the car's footprint.
    let overheadBlocked = 0
    for (let dx = -hx; dx <= hx; dx += 5) for (let dz = -hz; dz <= hz; dz += 5) {
      for (let y = topY + 2; y <= topY + 200; y += 2) {
        if (e.kind(cx + dx, y, cz + dz)) { overheadBlocked++; break }
      }
    }
    // Direct sunlight along the realm's afternoon sun vector (sf/realm.json `air.sun`).
    const sun = [-0.54006, 0.82279, 0.17708]
    let sunlit = true
    for (let d = 6; d <= 240; d += 2) {
      if (e.kind(Math.floor(cx + sun[0] * d), Math.floor(cy + 10 + sun[1] * d), Math.floor(cz + sun[2] * d))) { sunlit = false; break }
    }
    // Roof support under the car's corners (clear of roof edges / drops).
    const feetY = e.me.feet?.at?.[1] ?? cy
    let cornersOnRoof = 0
    for (const sx of [-hx + 2, hx - 2]) for (const sz of [-hz + 2, hz - 2]) {
      let y = cy + 6
      for (; y > cy - 30 && !e.kind(cx + sx, y, cz + sz); y--);
      if (Math.abs(y - feetY) <= 12) cornersOnRoof++
    }
    // Visibility in the camera picture.
    const v = e.view(), aspect = innerWidth / innerHeight
    const rel = [cx - v.eye[0], cy + t.size[1] / 2 - v.eye[1], cz - v.eye[2]]
    const z = rel[0] * v.forward[0] + rel[1] * v.forward[1] + rel[2] * v.forward[2]
    const nx = z > 1 ? (rel[0] * v.right[0] + rel[1] * v.right[1] + rel[2] * v.right[2]) / (z * v.tanHalf * aspect) : 9
    const ny = z > 1 ? (rel[0] * v.up[0] + rel[1] * v.up[1] + rel[2] * v.up[2]) / (z * v.tanHalf) : 9
    const inView = z > 5 && Math.abs(nx) < 0.92 && Math.abs(ny) < 0.92
    return { name: t.name, at: t.at, size: t.size, facing: t.facing, signBox, signClear: Math.round(signClear), overheadBlocked, sunlit, cornersOnRoof, inView, ndc: [+nx.toFixed(2), +ny.toFixed(2)] }
  })
  const said = await page.evaluate(() => [...document.querySelectorAll('body *')].filter((n) => n.children.length === 0 && /Not made|no ground/.test(n.textContent ?? '') && n.getClientRects().length).map((n) => n.textContent.trim()).join(' | '))
  await page.screenshot({ path: join(shots, 'roof.png') })
  const level = roofEval && stood ? Math.abs(roofEval.at[1] - stood.feet[1]) : null
  check(!!arrivalStood && arrivalStood.on && !!stood && stood.on && made && roofEval !== null && level !== null && level <= 20, `on the EXPLORE roof (${stood ? `feet ${(stood.feet[1] / 10).toFixed(0)} m up, on foot ${stood.on}` : 'no body'}), Enter, "a car", Enter makes it on the roof: ${roofEval ? `${roofEval.name}, ${level} cells from feet` : `nothing${said ? ` ("${said}")` : ''}`}`)
  check(!!roofEval && roofEval.signClear >= 15 && roofEval.overheadBlocked === 0 && roofEval.sunlit && roofEval.cornersOnRoof === 4 && roofEval.inView, `first wish on EXPLORE roof lands in open sunlit space clear of sign legs and roof edges (#9): ${roofEval ? `signClear ${roofEval.signClear} cells, overheadBlocked ${roofEval.overheadBlocked}, sunlit ${roofEval.sunlit}, cornersOnRoof ${roofEval.cornersOnRoof}/4, inView ${roofEval.inView} (${roofEval.ndc.join(', ')})` : 'nothing made'}`)
  await context.close()
}

// ── In the first view (before exploring) ──
{
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } }), page = await context.newPage()
  page.on('pageerror', (e) => errors.push(e.message))
  const from = Date.now()
  await page.goto(`${site.url}/sf/index.html`)
  await page.waitForFunction(() => globalThis.engine?.explore && globalThis.engine.seen?.whole > 0, null, { timeout: 300_000 })
  const firstView = await page.evaluate(() => ({ bar: getComputedStyle(document.querySelector('#ask')).display, engaged: !!globalThis.engine.first?.engaged }))
  check(!firstView.engaged && firstView.bar === 'none', `in the first view: no bar (${firstView.bar}, engaged ${firstView.engaged})`)
  check(makerAsked(from).length === 0, `in the first view: nothing of the maker or its shelf asked for (${makerAsked(from).join(', ') || 'none'})`)
  await context.close()
}

// ── In the realm (no ?making=1 needed) ──
{
  const { context, page, from, before } = await open('')
  check(before === 0, `nothing of the maker asked for before the park is shown and the visitor is in (${before})`)
  const bar = await page.evaluate(() => getComputedStyle(document.querySelector('#ask')).display)
  check(bar !== 'none' && makerAsked(from).length === 0, `in the realm the bar is there (${bar}), and nothing of the maker is asked for until it is used`)
  // As a person does it, on the keys: Enter opens the bar to make on, not the line to the city (eggs.ts), which keeps
  // the slash. (Found on the live site on November 25: the eggs had Enter, so a wish typed after it made nothing, and
  // every step below opened the bar by `engine.hud.line.show()` and did not see it.)
  await page.waitForFunction(() => !!globalThis.engine.eggs, null, { timeout: 60_000 }).catch(() => {})
  const keyed = async (key) => { await page.keyboard.press(key); await page.waitForTimeout(500); const at = await page.evaluate(() => ({ bar: document.activeElement?.id === 'line', city: !!document.activeElement?.closest('.egg-line') })); await page.keyboard.press('Escape'); await page.waitForTimeout(300); return at }
  const onEnter = await keyed('Enter'), onSlash = await keyed('/')
  check(onEnter.bar && !onEnter.city && onSlash.city, `Enter opens the bar to make on (${onEnter.bar}, the city's line ${onEnter.city}); the slash opens the city's line (${onSlash.city})`)

  // A kept car: its ghost as it is typed, then Enter.
  const alive0 = await page.evaluate(() => globalThis.engine.alive.things.length)
  await type(page, 'a car')
  const ghost = await page.waitForFunction(() => globalThis.engine.kept.shown, null, { timeout: 30_000 }).then((h) => h.jsonValue(), () => null)
  check(!!ghost && /car/.test(ghost.name), `typing "a car" shows the kept car's ghost (${ghost ? ghost.name : 'none'})`)
  check(makerAsked(from).some((p) => /\/(?:page\/maker|assets\/c-maker-[^/]+)\.js$/.test(p)) && makerAsked(from).some((p) => p.endsWith('/shelf/index.json')), `the maker and the shelf came when the bar was used (${makerAsked(from).length} files)`)
  const madeCar = page.evaluate(() => new Promise((done) => { const off = globalThis.engine.wish.on((s) => { if (s.stage === 'done') { off(); done(s) } }) }))
  await page.keyboard.press('Enter')
  const car = await madeCar
  await page.waitForTimeout(500)
  const alive1 = await page.evaluate(() => globalThis.engine.alive.things.length)
  check(car.state === 'there' && alive1 === alive0 + 1, `Enter made it: ${car.state}${car.why ? ` (${car.why})` : ''}, ${car.name}; living things ${alive0} then ${alive1}`)
  const drove = await page.evaluate(async () => {
    const e = globalThis.engine, t = e.alive.things.at(-1), start = e.alive.where(t)?.at
    // Copy `at`: main.ts `writePiecePose` rewrites the piece's double-buffered position array in place each frame (#431).
    const a = start ? [...start] : null
    // Drive for 3 s of the page's own play time (capped at 0.1 s/frame as main.ts does), at least 3 s wall and at most 90 s.
    const held = { frames: 0, seconds: 0 }, t0 = performance.now()
    const stop = e.watch((gap) => { held.frames++; held.seconds += Math.min(0.1, gap / 1000) })
    try {
      while ((held.seconds < 3 || performance.now() - t0 < 3000) && performance.now() - t0 < 90_000) {
        e.alive.drive(t, 1, 0, 0)
        await new Promise((r) => setTimeout(r, 100))
      }
    } finally { stop() }
    const end = e.alive.where(t)?.at, b = end ? [...end] : null
    return { moved: a && b ? Math.hypot(b[0] - a[0], b[2] - a[2]) / 10 : -1, frames: held.frames, seconds: Math.round(held.seconds * 100) / 100, wallS: Math.round((performance.now() - t0) / 100) / 10 }
  })
  check(drove.moved > 1, `it drives: ${drove.moved.toFixed(2)} m in ${drove.seconds} s of play (${drove.frames} frames, ${drove.wallS} s on the wall)`)
  await page.screenshot({ path: join(shots, 'car.png') })

  // A kept thing of cells: its record, and its cells in the page's own core.
  const things0 = await page.evaluate(() => globalThis.engine.things.all.size)
  await page.evaluate(() => { const e = globalThis.engine; Object.assign(e.pose, { yaw: e.pose.yaw + Math.PI }) })
  await page.waitForTimeout(500)
  const chair = await page.evaluate(async () => {
    const e = globalThis.engine, done = await e.ask({ wish: 'a market stall with a striped awning', typed: true })
    const t = done.id && e.things.all.get(done.id)
    if (!t) return { done, things: e.things.all.size }
    const g = t.grain ?? 1, cells = []
    for (let i = 0; i + 4 < t.cells.length; i += 5 * Math.max(1, Math.floor(t.cells.length / 5 / 24))) cells.push([Math.floor(t.cells[i] / g), Math.floor(t.cells[i + 2] / g), Math.floor(t.cells[i + 3] / g)])
    return { done, things: e.things.all.size, grain: g, sampled: cells.length, held: cells.filter(([x, y, z]) => e.kind(x, y, z) !== 0).length, cells }
  })
  check(chair.done.state === 'there' && chair.things === things0 + 1, `a kept thing of cells is made: ${chair.done.state}${chair.done.why ? ` (${chair.done.why})` : ''}, ${chair.done.name}; its record in engine.things (${things0} then ${chair.things})`)
  check(chair.sampled > 0 && chair.held === chair.sampled, `its cells are in the page's core: ${chair.held} of ${chair.sampled} sampled (grain ${chair.grain})`)
  await page.waitForTimeout(800)
  await page.screenshot({ path: join(shots, 'stall.png') })

  // Taken out again.
  const out = await page.evaluate(async (cells) => {
    const e = globalThis.engine, done = await e.unmake()
    // (A cell of it that lay in the land's own top is the land again, as a world's server takes a thing out.)
    return { done, things: e.things.all.size, left: cells.filter(([x, y, z]) => e.kind(x, y, z) !== 0 && y > e.ground(x / 10, z / 10) * 10 + 1).length }
  }, chair.cells ?? [])
  check(out.done.state === 'there' && out.things === things0 && out.left === 0, `engine.unmake() takes it out: ${out.done.state}${out.done.why ? ` (${out.done.why})` : ''}, ${out.things} records, ${out.left} of its cells left`)
  const undo = await page.evaluate(async () => { const e = globalThis.engine, n = e.alive.things.length; const done = await e.wish({ wish: 'undo' }); return { done, before: n, after: e.alive.things.length } })
  check(undo.done.state === 'there' && undo.after === undo.before - 1, `"undo" on the bar takes out the car: ${undo.done.state}${undo.done.why ? ` (${undo.done.why})` : ''}, living ${undo.before} then ${undo.after}`)

  // Words nothing kept answers.
  // (With no model seam at all: page/connect.ts, which asks the visitor to connect their own, is checked by test/sf-connect.mjs.)
  const none = await page.evaluate(async () => { const e = globalThis.engine, n = e.things.all.size, seam = e.making.model; e.making.model = null; const done = await e.ask({ wish: 'a purple submarine', typed: true }); e.making.model = seam; return { done, more: e.things.all.size - n } })
  check(none.done.state === 'refused' && /AI/.test(none.done.why ?? '') && none.more === 0, `words nothing kept answers make nothing, and say so: ${none.done.why}`)

  // A model handed in (#526 step 2), stood in for by a reply kept here: the form, with a script and keys of its own.
  const STALL = { name: 'fruit stall', size: [34, 25, 18], parts: [
    ['box', 'wood', '2:6', 2, 0, 2, 4, 24, 4], ['box', 'wood', '2:6', 30, 0, 2, 32, 24, 4], ['box', 'wood', '2:6', 2, 0, 14, 4, 24, 16], ['box', 'wood', '2:6', 30, 0, 14, 32, 24, 16],
    ['box', 'wood', 'own', 2, 8, 2, 32, 9, 16], ['box', 'wood', '2:5', 4, 0, 3, 30, 8, 4],
    ['stripes', 'plaster', '0:4', 0, 24, 0, 34, 25, 18, 'x', 4, 'white'],
    ['box', 'leaves', '2:4', 6, 9, 5, 9, 11, 8], ['box', 'leaves', '0:4', 11, 9, 5, 14, 11, 8], ['ball', 'leaves', '8:4', 16, 9, 5, 19, 12, 8],
    ['cyl', 'wood', 'own', 22, 9, 5, 26, 13, 9, 'y'], ['text', 'lamp', '3:1', 3, 1, 2, 'FRUIT'],
  ] }
  const plainReply = JSON.stringify(STALL)
  const wildReply = JSON.stringify({ ...STALL, script: 'globalThis.__ran = 1', onload: 'globalThis.__ran = 2', controls: { scheme: 'drive' }, parts: [...STALL.parts, ['script', 'wood', 'own', 0, 0, 0, 2, 2, 2, 'globalThis.__ran = 3']] })
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const modelled = await page.evaluate(async ({ plainReply, wildReply, PNG }) => {
    const e = globalThis.engine, asked = [], cellsOf = (t) => { const g = t.grain ?? 1, out = []; for (let i = 0; i + 4 < t.cells.length; i += 5) for (let x = t.cells[i]; x < t.cells[i + 1]; x++) out.push(`${x},${t.cells[i + 2]},${t.cells[i + 3]},${t.cells[i + 4]}`); return out.sort().join(' ') }
    e.making.model = async (q) => { asked.push({ system: q.system.length, prompt: q.prompt, pictures: q.pictures.length }); return { text: asked.length === 1 ? plainReply : wildReply } }
    // Not typed by a visitor (a rule's world.make): nothing reaches the model.
    const untyped = await e.ask({ wish: 'a fruit stall' })
    const plain = await e.ask({ wish: 'a fruit stall', typed: true })
    const one = plain.id && e.things.all.get(plain.id), plainCells = one && cellsOf(one), plainKeys = one && Object.keys(one).sort().join()
    await e.unmake()
    const wild = await e.ask({ wish: 'a fruit stall', typed: true })
    const two = wild.id && e.things.all.get(wild.id), wildCells = two && cellsOf(two), wildKeys = two && Object.keys(two).sort().join()
    await e.unmake()
    const pictured = await e.ask({ wish: 'a fruit stall', typed: true, picture: { type: 'image/png', data: PNG } })
    if (pictured.id) await e.unmake()
    e.making.model = null
    return { untyped, plain, wild, pictured, asked, ran: globalThis.__ran ?? null, keys: [plainKeys, wildKeys], same: !!plainCells && plainCells === wildCells, cells: [plainCells?.length ?? 0, wildCells?.length ?? 0], alive: e.alive.things.length }
  }, { plainReply, wildReply, PNG })
  check(modelled.untyped.state === 'refused' && modelled.asked.length === 3, `a wish nobody typed reaches no model (${modelled.untyped.why}); the model was asked ${modelled.asked.length} times for 3 typed wishes`)
  check(modelled.plain.state === 'there' && modelled.asked[0]?.prompt === 'a fruit stall' && modelled.asked[0]?.system > 1000 && modelled.asked[0]?.pictures === 0, `with a stand-in model a new wish is made: ${modelled.plain.state}${modelled.plain.why ? ` (${modelled.plain.why})` : ''}, ${modelled.plain.name}; the model got the brief and the wish`)
  check(modelled.wild.state === 'there' && modelled.ran === null && modelled.keys[0] === modelled.keys[1] && !/script|onload/.test(modelled.keys[1] ?? ''), `a reply with a script and keys of its own: ${modelled.wild.state}, nothing of it ran (${modelled.ran}), the record's keys are the plain one's (${modelled.keys[1]})`)
  check(modelled.same && modelled.cells[0] > 0 && modelled.cells[0] === modelled.cells[1], `and only its cells could differ: the same ${modelled.cells[0]} cells as the plain reply's, its own part left out`)
  check(modelled.pictured.state === 'there' && modelled.asked[2]?.pictures === 1, `a picture given goes to the model as a picture (${modelled.asked[2]?.pictures ?? 0}): ${modelled.pictured.state}`)
  await context.close()
}

check(!errors.length, `no errors on the page${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`)
await browser.close()
back()
console.log(failures.length ? `sf-make: ${failures.length} failed` : 'sf-make: ok (no model was run)')
process.exit(failures.length ? 1 : 0)
