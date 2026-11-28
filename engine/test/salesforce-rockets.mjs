// Rockets on Salesforce Tower: the SF realm in real Chrome with WebGPU, a player in the street off a corner of the
// tower firing the Rocket along the foot of the two faces in sight, the way a person brings it down, then watching
// it fall. Smooth from the first rocket to the last piece landing, or it fails.
//
//   node test/salesforce-rockets.mjs [--no-build] [--dist dist-sf] [--rockets 160] [--rate 4] [--watch 40]
//        [--aim sweep|spot|high|grid] [--tool rocket|charge|bigcharge] [--tower salesforce|transamerica | --foot x,y,z]
//        [--phone] [--headed] [--beside] [--out DIR] [--trace] [--profile] [--profile-mover] [--remnant]
//
// `--aim sweep` sweeps the foot of the face in sight; `spot` hammers one place (it tunnels in); `high` flies 150 m up
// beside the tower and fires at the face there; `grid` strikes the whole base cross-section (radius 24, as charges
// laid inside), to measure the fall alone.
//
// Frame gaps are the engine's own (engine.watch: the time between frames it drew), with each second's dynamic
// resolution, GPU and CPU time, the mover's step time and the world's stale sectors beside them.
//
// It fails unless:
//   - no page error, no crashed page or lost GPU device, no world worker crashed, no mover given up on;
//   - no tool's aim (a pick) compiled its pipeline where a frame stood: the first rocket hitched 220 ms;
//   - every frame from the first rocket to the end of the watch comes within 100 ms, and at most 1% beyond 50 ms;
//   - the mover answers every step within 250 ms;
//   - the tower comes down: under a tenth of its columns still stand above 100 m when the watch ends, and nothing of
//     it is left hanging where its crown was, in the page's cells or in the coarser copies the picture is drawn from
//     (the GPU's picks from 400 m and 160 m off);
//   - the buildings round it still stand.
import { mkdirSync, writeFileSync } from 'node:fs'
import { loadavg, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { arg, chrome, has, here, quiet, still } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const dist = join(here, arg('dist', 'dist-sf'))
const ROCKETS = Number(arg('rockets', '160')), RATE = Number(arg('rate', '4')), WATCH = Number(arg('watch', '40'))
const phone = has('phone'), TOOL = arg('tool', 'rocket'), AIM = arg('aim', 'sweep'), CALM = Number(arg('calm', '5'))
const out = arg('out', join(tmpdir(), `salesforce-rockets-${Date.now()}`))
mkdirSync(out, { recursive: true })
if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
const failures = []
// How busy the machine is (other checks, builds): the mover's step times rise with it.
const loadAtStart = loadavg().map((l) => l.toFixed(1)).join(' ')
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const site = await plain(dist)
const browser = await chrome()
// Alone on the GPU from before the page loads (`--beside` shares it): loaded beside two other checks' pages the realm
// did not finish in two minutes and its device was lost.
const giveBack = has('beside') ? null : await quiet({ within: 20 * 60_000 })
if (!has('beside') && !giveBack) console.log('  (could not have the GPU alone: timed beside other checks)')
const errors = []
browser.on('disconnected', () => errors.push('the browser went away'))
const size = phone ? [430, 932] : [1280, 720]
const context = await browser.newContext({ viewport: { width: size[0], height: size[1] }, deviceScaleFactor: phone ? 3 : 2, ...(phone ? { hasTouch: true, isMobile: true } : {}) })
const page = await context.newPage()
page.on('pageerror', (e) => errors.push(e.message))
page.on('crash', () => errors.push('the page crashed'))
page.on('console', (m) => { const t = m.text(); if (m.type() === 'error' || /device (was )?lost|mover|crash/i.test(t)) console.log(`  page ${m.type()}: ${t.slice(0, 300)}`); if (/device (was )?lost/i.test(t)) errors.push(t) })

// The tower's foot (heroes.json, as the realm places it): metres. The page opens over it. `--tower transamerica`
// checks the Pyramid instead, whose fall #251 tuned.
const FOOTS = { salesforce: [53099.1, 4.1, 67338.1], transamerica: [52579.5, 3.5, 66742.8] }
// (`--foot x,y,z`, metres: any other building, by where it stands.)
const FOOT = arg('foot') ? arg('foot').split(',').map(Number) : FOOTS[arg('tower', 'salesforce')]
await page.goto(`${site.url}/sf/index.html?first=0&boards=0&rest=0&hour=13&sound=0&people=0&at=${FOOT[0]},60,${FOOT[2] + 80}&look=0,-10${phone ? '&pool=64&workers=2' : ''}`)
await page.waitForFunction(() => globalThis.engine?.world?.stats && globalThis.engine.combat, null, { timeout: 120_000 })
/** The town round the eye made: as kit.mjs `still`, but a stray piece still dropping or a sector made again does not hold it up past `limit`. */
const settle = async (limit) => {
  try { await still(page, { limit }) } catch { console.log(`  (not still after ${limit / 1000} s: ${JSON.stringify(await page.evaluate(() => { const e = globalThis.engine, s = e.world.stats; return { wanted: s.wanted, stale: s.stale, ready: s.ready, settling: e.settling, dropping: e.dropping } }))})`) }
}
await settle(120_000)

/** What the mover's core last found of a tall tower (lib.rs `tall_far_said`), read in the mover worker itself. */
const TALL = ['checks', 'scars', 'footprint', 'atEdge', 'area', 'weakest', 'plane', 'tall', 'sheared', 'loose', 'lowX', 'lowY', 'lowZ', 'centreX', 'centreZ', 'ring']
const tallSaid = async () => {
  const mover = page.workers().find((w) => w.url().includes('mover'))
  if (!mover) return null
  const said = await mover.evaluate(async () => { const c = await globalThis.moverCore; if (!c?.tall_far_said) return null; const at = c.tall_far_said(); return Array.from(new Int32Array(c.memory.buffer, at, 16)) }).catch(() => null)
  return said && Object.fromEntries(TALL.map((k, i) => [k, said[i]]))
}
/** The tower as the page has it: the beacon's foot (cells), and how many of a grid of its columns still stand above 100 m and above 200 m. */
const tower = () => page.evaluate((foot) => {
  const e = globalThis.engine, [fx, fy, fz] = foot.map((v) => Math.round(v * 10))
  let above100 = 0, above200 = 0, n = 0, crown = 0
  for (let dx = -240; dx <= 240; dx += 40) for (let dz = -240; dz <= 240; dz += 40) {
    n++
    if (e.kind(fx + dx, fy + 1000, fz + dz)) above100++
    if (e.kind(fx + dx, fy + 2000, fz + dz)) above200++
  }
  // And what is left up where its crown was, at its foot, middle and top (285, 300 and 320 m), every 2 m across its
  // 64 m: nothing is to hang there. (Three heights: each sector asked of the page's core is made on its thread.)
  for (const y of [2850, 3000, 3200]) for (let dx = -320; dx <= 320; dx += 20) for (let dz = -320; dz <= 320; dz += 20) if (e.kind(fx + dx, fy + y, fz + dz)) crown++
  return { foot: [fx, fy, fz], above100, above200, n, crown }
}, FOOT)
/** The buildings round it, which must stand: of a ring of columns 70 to 130 m from its middle, how many hold something 20 m and 40 m up. */
const neighbours = () => page.evaluate((foot) => {
  const e = globalThis.engine, [fx, fy, fz] = foot.map((v) => Math.round(v * 10))
  let n = 0
  for (let r = 700; r <= 1300; r += 150) for (let a = 0; a < 48; a++) {
    const x = fx + Math.round(Math.cos((a / 48) * 2 * Math.PI) * r), z = fz + Math.round(Math.sin((a / 48) * 2 * Math.PI) * r)
    if (e.kind(x, fy + 200, z)) n++
    if (e.kind(x, fy + 400, z)) n++
  }
  return n
}, FOOT)

// A place to stand: on the street (or what is underfoot) 45 to 110 m from the tower, the nearest ring of places from
// where a ray to its foot meets the tower and nothing before it. Found by the page's own pick, on the GPU, as the
// crosshair would.
// Of those, the one looking most at a corner (its foot met furthest from the middle): two faces in reach, as a
// person standing to bring it down would choose.
const vantage = await page.evaluate(async ([foot, high]) => {
  const e = globalThis.engine, c = [foot[0] * 10, foot[1] * 10 + (high ? 1500 : 50), foot[2] * 10]
  let best = null
  for (const dist of [55, 70, 90, 110, 45]) { for (let a = 0; a < 24; a++) {
    const ang = (a / 24) * 2 * Math.PI, x = foot[0] + Math.cos(ang) * dist, z = foot[2] + Math.sin(ang) * dist
    const f = e.feet(Math.round(x * 10), Math.round(z * 10)) / 10
    if (!Number.isFinite(f) || (!high && f > foot[1] + 12)) continue
    const eye = [x, high ? c[1] / 10 : f + 1.7, z], d = [c[0] / 10 - eye[0], c[1] / 10 - eye[1], c[2] / 10 - eye[2]]
    Object.assign(e.pose, { x: eye[0], y: eye[1], z: eye[2], yaw: Math.atan2(d[0], -d[2]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) })
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const v = e.view(), hit = await e.pick(0, 0)
    if (!hit) continue
    const p = v.eye.map((q, i) => q + v.forward[i] * hit.t)
    // On the tower: within its 26.9 m half width of the middle (and its rounded corners), at the height aimed at.
    const off = Math.hypot(p[0] - c[0], p[2] - c[2])
    if (off < 360 && Math.abs(p[1] - c[1]) < 60 && (!best || off > best.off)) best = { off, eye, yaw: e.pose.yaw, pitch: e.pose.pitch, dist, hitFromMiddle: Math.round(off) / 10, material: hit.material }
  } if (best) break }
  return best
}, [FOOT, AIM === 'high'])
console.log(`  vantage: ${JSON.stringify(vantage)}`)
if (!vantage) { console.log('  FAIL no place in sight of the tower'); process.exit(1) }
await page.evaluate((v) => { Object.assign(globalThis.engine.pose, { x: v.eye[0], y: v.eye[1], z: v.eye[2], yaw: v.yaw, pitch: v.pitch }); globalThis.engine.pickTool(9) }, vantage)
await page.waitForTimeout(500)
await settle(60_000)
// The whole tower (or where it stood) from 400 m off and 120 m up, the panel folded away: the picture to look at.
// A picture of where the tower stands from `away` metres off, `up` metres high, looking at `toward` metres up it.
const shot = async (name, { away = 400, up = 120, toward = 150 } = {}) => {
  const back = await page.evaluate(([foot, eye, away, up, toward]) => {
    const e = globalThis.engine, was = { ...e.pose }, h = Math.hypot(eye[0] - foot[0], eye[2] - foot[2])
    const at = [foot[0] + ((eye[0] - foot[0]) / h) * away, up, foot[2] + ((eye[2] - foot[2]) / h) * away], d = [foot[0] - at[0], toward - at[1], foot[2] - at[2]]
    Object.assign(e.pose, { x: at[0], y: at[1], z: at[2], yaw: Math.atan2(d[0], -d[2]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) })
    for (const el of document.querySelectorAll('#realm, .realm')) el.style.visibility = 'hidden'
    return was
  }, [FOOT, vantage.eye, away, up, toward])
  await page.waitForTimeout(400)
  await settle(30_000)
  await page.screenshot({ path: join(out, `${name}.png`) })
  // What of it is there to be seen from here, high up: the GPU's picks over the top half of the picture, each hit
  // over 200 m up within 60 m of its foot, and whether the page's own cells hold anything there (a hit they do not
  // hold is the picture's coarser cells only).
  const high = await page.evaluate(async (foot) => {
    const e = globalThis.engine, found = []
    for (let up = 0.02; up <= 0.5; up += 0.04) for (let right = -0.3; right <= 0.3; right += 0.025) {
      e.pose.yaw += right; e.pose.pitch += up
      const v = e.view(), hit = await e.pick(0, 0)
      e.pose.yaw -= right; e.pose.pitch -= up
      if (!hit) continue
      const p = v.eye.map((q, a) => q + v.forward[a] * hit.t)
      if (p[1] - foot[1] * 10 > 2000 && Math.hypot(p[0] - foot[0] * 10, p[2] - foot[2] * 10) < 600) found.push({ at: p.map(Math.round), cells: e.kind(p[0] + v.forward[0] * 2, p[1] + v.forward[1] * 2, p[2] + v.forward[2] * 2), material: hit.material })
    }
    return found
  }, FOOT)
  console.log(`  ${name}: ${high.length} picks met something over 200 m up near its foot${high.length ? `: ${JSON.stringify(high.slice(0, 8))}` : ''}`)
  await page.evaluate((was) => { Object.assign(globalThis.engine.pose, was); for (const el of document.querySelectorAll('#realm, .realm')) el.style.visibility = '' }, back)
  await page.waitForTimeout(400)
  await settle(30_000)
  return high
}
const before = await tower(), standing = await neighbours()
console.log(`  tower before: ${JSON.stringify(before)}; neighbours ${standing}`)
await page.screenshot({ path: join(out, 'before.png') })
await shot('far-before')

// From here: every frame the engine draws (its own gap), and each second what the page says of itself.
await page.evaluate(() => {
  const e = globalThis.engine, gaps = [], seconds = [], p = { gaps, seconds, t0: performance.now() }
  const stop = e.watch((gap) => gaps.push([performance.now() - p.t0, gap]))
  const read = async () => {
    const s = e.world.stats, f = e.fell
    let memory = null
    try { memory = await e.tiles.memory() } catch {}
    seconds.push({ t: Math.round(performance.now() - p.t0), scale: Math.round(e.scale * 100) / 100, gpu: Math.round(e.gpuMs * 10) / 10, cpu: Math.round(e.cpuMs * 10) / 10, step: Math.round(f.stepMs), worstStep: Math.round(f.worstMs), released: Math.round(f.ms), bodies: e.bodies, dropping: e.dropping, pieces: f.pieces, stale: s.stale, wanted: s.wanted, made: s.made, makeMs: Math.round(s.makeMs), pool: Math.round(s.poolUsed / 1e6), full: s.full, crashed: s.crashed, burning: e.burning, billows: e.billows?.stats ? { ...e.billows.stats } : null, lights: e.localLights ? { count: e.localLights.count ?? e.localLights.active ?? null } : null, heap: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e6) : null, memory: memory && { page: Math.round(memory.page / 1e6), workers: memory.workers.map((w) => Math.round(w / 1e6)) } })
  }
  const timer = setInterval(read, 1000)
  // Every change to the world this page draws: when, its box (cells, high corner exclusive) and its first word (its tag).
  const edits = [], made = e.world.edit.bind(e.world)
  e.world.edit = (edit) => { edits.push([Math.round(performance.now() - p.t0), ...edit.box, edit.words?.[0] ?? -1]); return made(edit) }
  globalThis.rocketsProbe = Object.assign(p, { edits, stop: () => { stop(); clearInterval(timer) } })
})

await page.evaluate(() => { const p = globalThis.rocketsProbe; p.gaps.length = 0; p.seconds.length = 0; p.edits.length = 0; p.t0 = performance.now() })
console.log(`  pipelines compiled on the spot before the first rocket: ${JSON.stringify(await page.evaluate(() => [...(globalThis.engine.march.compiledOnTheSpot ?? [])]))}`)
// A few seconds of the street as it is, before anything is fired: what the frames and the GPU are without the fall.
await page.waitForTimeout(CALM * 1000)
const calm = await page.evaluate((ms) => { const p = globalThis.rocketsProbe, g = p.gaps.filter(([t]) => t < ms).map(([, g]) => g).sort((a, b) => a - b), s = p.seconds.filter((x) => x.t < ms); return { frames: g.length, p50: g[g.length >> 1], p95: g[Math.floor(g.length * 0.95)], max: g.at(-1), scale: s.map((x) => x.scale), gpu: s.map((x) => x.gpu) } }, CALM * 1000)
console.log(`  calm: ${JSON.stringify(calm)}`)
// `--profile`: the page's own thread, sampled from the first rocket to the end of the watch (profile.cpuprofile).
const cdp = has('profile') ? await page.context().newCDPSession(page) : null
if (cdp) { await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 500 }) }
const profiledAt = await page.evaluate(() => performance.now())
if (cdp) await cdp.send('Profiler.start')
// `--profile-mover`: the mover's thread (the worker that makes the world's bodies), sampled the same way; its longest
// run inside the core is its slowest step, told by what it spent the time in.
const moverCdp = has('profile-mover') ? await (async () => {
  const b = await browser.newBrowserCDPSession(), { targetInfos } = await b.send('Target.getTargets')
  const w = targetInfos.find((t) => t.type === 'worker' && /mover/.test(t.url))
  if (!w) { console.log('  (no mover worker to profile)'); return null }
  const { sessionId } = await b.send('Target.attachToTarget', { targetId: w.targetId, flatten: false })
  let n = 0
  const waiting = new Map()
  b.on('Target.receivedMessageFromTarget', (m) => { const r = JSON.parse(m.message); if (m.sessionId === sessionId && waiting.has(r.id)) { waiting.get(r.id)(r.result); waiting.delete(r.id) } })
  const send = (method, params = {}) => new Promise((done) => { const id = ++n; waiting.set(id, done); void b.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) }) })
  await send('Profiler.enable'); await send('Profiler.setSamplingInterval', { interval: 500 }); await send('Profiler.start')
  return send
})() : null
// The barrage, `RATE` a second.
const t0 = Date.now()
const marks = []
const fire = (i) => page.evaluate(([i, foot, tool, aim]) => {
  const e = globalThis.engine, v = e.view()
  const c = [foot[0] * 10, foot[1] * 10 + (aim === 'high' ? 1500 : 0), foot[2] * 10]
  if (aim === 'grid') {
    // A grid over the base's cross-section, 3 m up, 4.4 m apart and overlapping: what charges laid all through it would do.
    const n = 13, gx = i % n, gz = Math.floor(i / n) % n
    e.strike([Math.round(c[0] + (gx - (n - 1) / 2) * 44), Math.round(c[1] + 30), Math.round(c[2] + (gz - (n - 1) / 2) * 44)], 26)
    return null
  }
  const s = aim === 'spot' ? 0.5 + ((i % 3) - 1) * 0.02 : (i * 0.618) % 1, row = aim === 'spot' ? 0.3 : (i * 0.381) % 1
  // Along its foot as a person sweeps it, the crosshair low on the wall: -30..30 m from its middle, square to the line
  // of sight (both faces seen from a corner), 1.5 to 3.5 m up from where aimed.
  const h = Math.hypot(c[0] - v.eye[0], c[2] - v.eye[2]), right = [-(c[2] - v.eye[2]) / h, 0, (c[0] - v.eye[0]) / h]
  const target = [c[0] + right[0] * (s - 0.5) * 600, c[1] + 15 + row * 20, c[2] + right[2] * (s - 0.5) * 600]
  const d = [target[0] - v.eye[0], target[1] - v.eye[1], target[2] - v.eye[2]], l = Math.hypot(...d), dir = [d[0] / l, d[1] / l, d[2] / l]
  if (tool === 'rocket') {
    e.combat.primary(v.eye, dir, true)
    e.combat.primary(v.eye, dir, false)
  } else {
    // The Charge or the Big charge, thrown where the crosshair is (as the tool's own click does).
    const { yaw, pitch } = e.pose
    Object.assign(e.pose, { yaw: Math.atan2(d[0], -d[2]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) })
    e.blast(tool === 'charge' ? 12 : 32)
    Object.assign(e.pose, { yaw, pitch })
  }
  return null
}, [i, FOOT, TOOL, AIM])
// `--bisect-during`: rockets go on firing (in the page, `RATE` a second) while each switchable pass is turned off in turn.
if (has('bisect-during')) {
  await page.evaluate(([foot, rate]) => {
    const e = globalThis.engine
    let i = 0
    globalThis.barrage = setInterval(() => {
      const v = e.view(), c = [foot[0] * 10, foot[1] * 10, foot[2] * 10], s = 0.5 + ((i++ % 3) - 1) * 0.02
      const h = Math.hypot(c[0] - v.eye[0], c[2] - v.eye[2]), right = [-(c[2] - v.eye[2]) / h, 0, (c[0] - v.eye[0]) / h]
      const target = [c[0] + right[0] * (s - 0.5) * 480, c[1] + 31, c[2] + right[2] * (s - 0.5) * 480]
      const d = [target[0] - v.eye[0], target[1] - v.eye[1], target[2] - v.eye[2]], l = Math.hypot(...d)
      e.combat.primary(v.eye, [d[0] / l, d[1] / l, d[2] / l], true); e.combat.primary(v.eye, [d[0] / l, d[1] / l, d[2] / l], false)
    }, 1000 / rate)
  }, [FOOT, RATE])
  await page.waitForTimeout(6000)
  const each = ['puffs', 'billows', 'crumbs', 'crumbdepth', 'flames', 'pieces', 'avbd', 'combat', 'postfx', 'gi', 'restir', 'froxelFog', 'volClouds', 'dynShadows', 'clusterLights', 'lights', 'taa', 'grass', 'under', 'signs', 'people', 'wheels', 'water', 'spoil']
  const frames = (ms) => page.evaluate((ms) => new Promise((done) => { const e = globalThis.engine, g = [], stop = e.watch((x) => g.push(x)), s0 = { ...e.spent }; setTimeout(() => { stop(); g.sort((a, b) => a - b); done({ n: g.length, p50: Math.round(g[g.length >> 1] * 10) / 10, p95: Math.round(g[Math.floor(g.length * 0.95)] * 10) / 10, gpu: Math.round(e.gpuMs * 10) / 10, cpu: Math.round(e.cpuMs * 10) / 10 }) }, ms) }), ms)
  console.log(`  during, all on: ${JSON.stringify(await frames(3000))}; spent ${JSON.stringify(await page.evaluate(() => Object.fromEntries(Object.entries(globalThis.engine.spent).map(([k, v]) => [k, Math.round(v * 100) / 100]))))}`)
  for (const name of each) {
    await page.evaluate((n) => globalThis.engine.off.add(n), name)
    await page.waitForTimeout(500)
    console.log(`  during, ${name} off: ${JSON.stringify(await frames(2500))}`)
    await page.evaluate((n) => globalThis.engine.off.delete(n), name)
  }
  for (const name of each) {
    await page.evaluate((n) => globalThis.engine.off.add(n), name)
    await page.waitForTimeout(400)
    console.log(`  during, up to ${name} off: ${JSON.stringify(await frames(2000))}`)
  }
  await page.evaluate((all) => { clearInterval(globalThis.barrage); for (const n of all) globalThis.engine.off.delete(n) }, each)
  giveBack?.()
  await browser.close()
  site.stop()
  process.exit(0)
}
// When it gave: the rocket after which the core first said a tower sheared, and what was left of its ring before.
let shearedAt = null, ringLeft = null
for (let i = 0; i < ROCKETS && !errors.length; i++) {
  await fire(i)
  // `--trace`: every check the core makes of a tall tower, as it makes it, for 2.5 s after each rocket.
  if (has('trace')) {
    let seen = (await tallSaid())?.checks ?? 0
    for (const until = Date.now() + 2500; Date.now() < until;) {
      const t = await tallSaid()
      if (t && t.checks !== seen) { seen = t.checks; console.log(`  rocket ${i + 1}, check ${t.checks}: ${JSON.stringify(t)}`) }
      await page.waitForTimeout(30)
    }
  }
  if (shearedAt === null && i % 4 === 3) {
    const t = await tallSaid()
    if (t?.sheared) shearedAt = { rocket: i + 1, s: (Date.now() - t0) / 1000, how: t.sheared === 2 ? 'ring' : 'cross-section', ringLeft }
    else if (t?.tall && t.ring >= 0) ringLeft = t.ring
  }
  await page.waitForTimeout(Math.max(0, (i + 1) * (1000 / RATE) - (Date.now() - t0)))
}
console.log(`  sheared: ${shearedAt ? JSON.stringify(shearedAt) : `not during the barrage (ring left at the last check: ${ringLeft}%)`}`)
const fired = (Date.now() - t0) / 1000
// `--bisect`: as soon as the last rocket is fired (the tower coming down), each of the page's switchable passes off in turn.
if (has('bisect')) {
  const each = ['puffs', 'billows', 'crumbs', 'pieces', 'avbd', 'flames', 'postfx', 'gi', 'restir', 'dynShadows', 'clusterLights', 'lights', 'spoil']
  const frames = (ms) => page.evaluate((ms) => new Promise((done) => { const g = [], stop = globalThis.engine.watch((x) => g.push(x)); setTimeout(() => { stop(); g.sort((a, b) => a - b); done({ n: g.length, p50: Math.round(g[g.length >> 1] * 10) / 10, gpu: Math.round(globalThis.engine.gpuMs * 10) / 10, cpu: Math.round(globalThis.engine.cpuMs * 10) / 10, stale: globalThis.engine.world.stats.stale, dropping: globalThis.engine.dropping }) }, ms) }), ms)
  console.log(`  bisect, all on: ${JSON.stringify(await frames(3000))}`)
  for (const name of each) {
    await page.evaluate((n) => globalThis.engine.off.add(n), name)
    await page.waitForTimeout(500)
    console.log(`  bisect, ${name} off: ${JSON.stringify(await frames(2000))}`)
    await page.evaluate((n) => globalThis.engine.off.delete(n), name)
  }
  // And one after another, each left off: what each adds to what is off before it.
  for (const name of each) {
    await page.evaluate((n) => globalThis.engine.off.add(n), name)
    await page.waitForTimeout(400)
    console.log(`  bisect, up to ${name} off: ${JSON.stringify(await frames(1500))}`)
  }
  await page.evaluate((all) => { for (const n of all) globalThis.engine.off.delete(n) }, each)
}
// The watch: until the tower has stopped coming down, or WATCH seconds.
for (let s = 0; s < WATCH && !errors.length; s += 5) {
  await page.waitForTimeout(5000)
  // (Not the tower's columns here: asking the page's core of cells 100 m up makes their sectors on this thread, 600 ms.)
  const last = await page.evaluate(() => globalThis.rocketsProbe.seconds.at(-1)), tall = await tallSaid()
  marks.push({ s: (Date.now() - t0) / 1000, tall, ...last })
  console.log(`  +${Math.round((Date.now() - t0) / 1000)} s: tall ${JSON.stringify(tall)}; ${JSON.stringify({ gpu: last?.gpu, scale: last?.scale, step: last?.worstStep, dropping: last?.dropping, pieces: last?.pieces, stale: last?.stale })}`)
}
if (errors.length) {
  console.log(`  FAIL ${errors.join(' | ')}`)
  await browser.close().catch(() => {})
  site.stop()
  process.exit(1)
}
if (cdp) {
  const { profile } = await cdp.send('Profiler.stop')
  writeFileSync(join(out, 'profile.cpuprofile'), JSON.stringify(profile))
  // Self time by function; then, inside each frame longer than 100 ms, the samples by function and who called it.
  const byId = new Map(profile.nodes.map((n) => [n.id, n])), parent = new Map()
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id)
  const at = (n) => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber + 1}`
  let t = profile.startTime
  const samples = profile.samples.map((id, i) => { t += profile.timeDeltas[i]; return [profiledAt + (t - profile.startTime) / 1000, id] })
  const self = new Map()
  for (const [, id] of samples) { const k = at(byId.get(id)); self.set(k, (self.get(k) ?? 0) + 1) }
  console.log(`  profile, most self time (samples of 0.5 ms): ${[...self].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, n]) => `${k} ${n}`).join(' | ')}`)
  const p0 = await page.evaluate(() => globalThis.rocketsProbe.t0)
  const long = await page.evaluate(() => globalThis.rocketsProbe.gaps.filter(([, g]) => g > 100))
  for (const [end, gap] of long.slice(0, 4)) {
    const lo = p0 + end - gap, hi = p0 + end, inside = new Map()
    for (const [ms, id] of samples) {
      if (ms < lo || ms > hi) continue
      const path = []
      for (let n = id; n !== undefined && path.length < 6; n = parent.get(n)) path.push(at(byId.get(n)))
      const k = path.join(' < ')
      inside.set(k, (inside.get(k) ?? 0) + 1)
    }
    console.log(`  in the ${Math.round(gap)} ms frame ending ${Math.round(end)} ms in:\n    ${[...inside].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([k, n]) => `x${n} ${k}`).join('\n    ')}`)
  }
}
if (moverCdp) {
  const { profile } = await moverCdp('Profiler.stop')
  writeFileSync(join(out, 'mover.cpuprofile'), JSON.stringify(profile))
  const byId = new Map(profile.nodes.map((n) => [n.id, n])), parent = new Map()
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id)
  const name = (n) => (n.callFrame.functionName || '(anon)').replace(/^_ZN12village_core/, '').replace(/17h[0-9a-f]{16}E$/, '').replace(/\d+/g, ':').replace(/^:/, '')
  const core = (n) => /\.wasm$/.test(n.callFrame.url) && !/js-to-wasm/.test(n.callFrame.functionName)
  const stack = (id) => { const s = []; for (let n = id; n !== undefined; n = parent.get(n)) s.push(byId.get(n)); return s }
  // Each sample's call into the core: its frame nearest the root (`bodies_advance`, `bodies_blast`). A sample whose
  // stack V8 could not walk to an export (a leaf such as fmodf) belongs to the call it falls in.
  const calls = []
  let call = null, t = 0
  profile.samples.forEach((id, i) => {
    t += profile.timeDeltas[i] / 1000
    const s = stack(id), top = s.filter(core).at(-1)
    let what = top ? top.callFrame.functionName : null
    if (what && /^_[ZR]/.test(what) && call) what = call.what
    if (what && call && call.what === what && t - call.end < 6) { call.end = t; call.samples.push(s) } else { if (call) calls.push(call); call = what ? { what, start: t, end: t, samples: [s] } : null }
  })
  if (call) calls.push(call)
  const by = new Map()
  for (const c of calls) by.set(c.what, [...(by.get(c.what) ?? []), c])
  for (const [what, cs] of [...by].filter(([w]) => !/^_[ZR]/.test(w)).sort((a, b) => b[1].length - a[1].length).slice(0, 4)) {
    const ms = cs.map((c) => c.end - c.start).sort((a, b) => a - b)
    console.log(`  mover ${what}: ${cs.length} calls, ${Math.round(ms.reduce((a, b) => a + b, 0))} ms, p50 ${Math.round(ms[ms.length >> 1])} p90 ${Math.round(ms[Math.floor(ms.length * 0.9)])} max ${Math.round(ms.at(-1))} ms`)
  }
  for (const c of calls.sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, 3)) {
    const every = new Map()
    for (const s of c.samples) for (const k of new Set(s.filter(core).map(name))) every.set(k, (every.get(k) ?? 0) + 1)
    console.log(`  mover's slowest: ${c.what}, ${Math.round(c.end - c.start)} ms, by what it was in (samples of 0.5 ms, counted in each caller):\n    ${[...every].sort((x, y) => y[1] - x[1]).slice(0, 14).map(([k, n]) => `${n} ${k}`).join('\n    ')}`)
  }
}
// (Measured up to here: a screenshot holds the page up for a third of a second.)
await page.evaluate(() => globalThis.rocketsProbe.stop())
await page.screenshot({ path: join(out, 'after.png') })
const after = await tower(), round = await neighbours()
const farAfter = await shot('far-after')
// Close by, level with where the crown was: what the far copies hold that the near ones do not.
const crownAfter = await shot('crown-after', { away: 160, up: 290, toward: 290 })
// `--remnant`: where a pick met something up there that the page's cells do not hold, which copy of the world holds
// it. For each level whose box holds the sector there: what the GPU has in it, and what the core makes of it from the
// level's own (tidied) edits and from every edit in the order it came, in the mover's core.
if (has('remnant') && crownAfter.length) {
  const at = crownAfter[0].at
  // What the GPU holds there at each level, and how many edits reach it (tidied: the level's own list; ordered: every one, in order).
  const levels = await page.evaluate((at) => {
    const w = globalThis.engine.world, column = (sx, sz) => (sx + 0x200000) * 0x400000 + (sz + 0x200000), all = w.done()
    return w.levels.map((l) => {
      const size = 64 << l.index, k = at.map((v) => Math.floor(v / size))
      if (!l.holds(k[0], k[1], k[2])) return { level: l.index, held: false }
      const slot = l.slot(k[0], k[1], k[2]), lo = k.map((v) => v * size), hi = lo.map((v) => v + size)
      const tidied = w.reach[l.index]?.get(column(k[0], k[2])) ?? [], ordered = all.filter((e) => e.box[0] < hi[0] && e.box[3] > lo[0] && e.box[1] < hi[1] && e.box[4] > lo[1] && e.box[2] < hi[2] && e.box[5] > lo[2])
      const n = (edits) => edits.reduce((a, e) => a + e.words.length, 0)
      return { level: l.index, key: k, held: true, state: l.state[slot], keyed: [...l.key.slice(slot * 3, slot * 3 + 3)], word: l.top[slot], high: l.high[slot], counts: [tidied.length, ordered.length], words: [n(tidied), n(ordered)] }
    })
  }, at)
  const mover = page.workers().find((w) => /mover/.test(w.url()))
  for (const l of levels) {
    if (!l.held) { console.log(`  remnant at ${at}: level ${l.level} does not hold it`); continue }
    let made = null
    if (l.word !== 0 && l.words[1] < 4e6) {
      // The edits as base64, a level at a time (all of them at once took the page down).
      const lists = await page.evaluate(([at, index]) => {
        const w = globalThis.engine.world, column = (sx, sz) => (sx + 0x200000) * 0x400000 + (sz + 0x200000), l = w.levels[index], size = 64 << index
        const k = at.map((v) => Math.floor(v / size)), lo = k.map((v) => v * size), hi = lo.map((v) => v + size)
        const b64 = (edits) => { const n = edits.reduce((a, e) => a + e.words.length, 0), out = new Int32Array(n); let i = 0; for (const e of edits) { out.set(e.words, i); i += e.words.length } const u = new Uint8Array(out.buffer); let s = ''; for (let j = 0; j < u.length; j += 0x8000) s += String.fromCharCode(...u.subarray(j, j + 0x8000)); return btoa(s) }
        return [b64(w.reach[l.index]?.get(column(k[0], k[2])) ?? []), b64(w.done().filter((e) => e.box[0] < hi[0] && e.box[3] > lo[0] && e.box[1] < hi[1] && e.box[4] > lo[1] && e.box[2] < hi[2] && e.box[5] > lo[2]))]
      }, [at, l.level])
      made = await mover.evaluate(async ({ key, level, lists }) => {
        const core = await globalThis.moverCore
        const make = (b64) => { const bin = atob(b64), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); const words = new Int32Array(u.buffer); const room = core.edits_room(words.length); new Int32Array(core.memory.buffer, room, words.length).set(words); return core.make_sector(key[0], key[1], key[2], level) }
        return { tidied: make(lists[0]), ordered: make(lists[1]), none: make('') }
      }, { key: l.key, level: l.level, lists })
    }
    console.log(`  remnant at ${at}: level ${l.level} sector ${l.key} state ${l.state} slot of ${l.keyed} word ${l.word} high ${l.high}; edits ${l.counts} (${l.words} words)${made ? `; made (tree words, 0 air): tidied ${made.tidied}, ordered ${made.ordered}, none ${made.none}` : ''}`)
  }
}

const probe = await page.evaluate(() => {
  const p = globalThis.rocketsProbe
  const e = globalThis.engine
  return { gaps: p.gaps.map(([t, g]) => [Math.round(t), Math.round(g * 10) / 10]), seconds: p.seconds, summary: e.recorder?.summary?.() ?? null, anomalies: (e.recorder?.anomalies ?? []).map((a) => ({ kind: a.kind, severity: a.severity, at: a.at, detail: a.detail })).slice(-40), stats: { ...e.world.stats, boxes: undefined }, rockets: e.combat.state().rocket, onTheSpot: [...(e.march.compiledOnTheSpot ?? [])], fell: { ...e.fell }, spent: Object.fromEntries(Object.entries(e.spent).map(([k, v]) => [k, Math.round(v * 100) / 100])), laps: Object.fromEntries(Object.entries(e.laps).map(([k, v]) => [k, Math.round(v * 100) / 100])), localLights: e.localLights, combat: e.combat.state() }
})
// What was changed away from the tower: any edit whose box reaches above 50 m and lies wholly over 40 m from its middle.
const away = await page.evaluate((foot) => globalThis.rocketsProbe.edits.filter(([, x0, y0, z0, x1, y1, z1]) => {
  const c = [foot[0] * 10, foot[2] * 10], dx = Math.max(x0 - c[0], 0, c[0] - x1), dz = Math.max(z0 - c[1], 0, c[1] - z1)
  return y1 > 500 && Math.hypot(dx, dz) > 400
}), FOOT)
console.log(`  edits away from the tower above 50 m: ${away.length}${away.length ? `: ${away.slice(0, 12).map((e) => JSON.stringify(e)).join(' ')}` : ''}`)
probe.away = away
writeFileSync(join(out, 'probe.json'), JSON.stringify({ args: process.argv.slice(2), vantage, before, after, marks, standing, round, ...probe }, null, 1))
probe.gaps = probe.gaps.filter(([t]) => t >= CALM * 1000)
const gaps = probe.gaps.map(([, g]) => g), sorted = [...gaps].sort((a, b) => a - b)
const q = (f) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))]
const over50 = gaps.filter((g) => g > 50).length, over100 = probe.gaps.filter(([, g]) => g > 100)
const worstStep = Math.max(0, ...probe.seconds.map((s) => s.worstStep)), minScale = Math.min(...probe.seconds.map((s) => s.scale)), maxStale = Math.max(...probe.seconds.map((s) => s.stale))
console.log(`  ${TOOL} x ${ROCKETS} (${AIM}) in ${fired.toFixed(1)} s (${probe.rockets.blasts} rocket blasts); ${gaps.length} frames drawn: p50 ${q(0.5)} p95 ${q(0.95)} p99 ${q(0.99)} max ${sorted.at(-1)} ms; over 50 ms ${over50}, over 100 ms ${over100.length}`)
if (over100.length) console.log(`  long frames (ms since the first rocket: gap): ${over100.slice(0, 30).map(([t, g]) => `${t}:${g}`).join(' ')}`)
// Each part of it on its own: the street before, the barrage, the fall (the watch), with each 5 s of the fall.
const phase = (lo, hi) => { const g = probe.gaps.filter(([t]) => t >= lo && t < hi).map(([, g]) => g).sort((a, b) => a - b); return g.length ? `${g.length} frames, p50 ${g[g.length >> 1]} p95 ${g[Math.floor(g.length * 0.95)]} max ${g.at(-1)}` : 'no frames' }
const calmEnd = CALM * 1000, barrageEnd = calmEnd + fired * 1000
console.log(`  phases: barrage ${phase(calmEnd, barrageEnd)}; fall ${phase(barrageEnd, Infinity)}`)
const fives = []
for (let lo = barrageEnd; lo < barrageEnd + WATCH * 1000; lo += 5000) fives.push(phase(lo, lo + 5000).replace(/ frames, /, ':').replace(/ max .*/, ''))
console.log(`  the fall by 5 s: ${fives.join(' | ')}`)
probe.shearedAt = shearedAt
console.log(`  slowest blast or release the mover answered ${Math.round(probe.fell.worstReleasedMs ?? 0)} ms; load average ${loadAtStart} at the start, ${loadavg().map((l) => l.toFixed(1)).join(' ')} at the end`)
console.log(`  worst mover step ${worstStep} ms; lowest scale ${minScale}; most stale sectors ${maxStale}; world ${JSON.stringify(probe.stats)}; fell ${JSON.stringify(probe.fell)}`)
console.log(`  spent (ms a frame, smoothed): ${JSON.stringify(probe.spent)}`)
console.log(`  lights ${JSON.stringify(probe.localLights)}; last second ${JSON.stringify(probe.seconds.at(-1))}`)
console.log(`  pipelines compiled on the spot: ${JSON.stringify(probe.onTheSpot)}`)
console.log(`  anomalies: ${JSON.stringify(probe.anomalies.map((a) => `${a.kind}${a.detail?.gapMs ? ` ${a.detail.gapMs} ms` : ''}`))}`)
console.log(`  shots and probe.json in ${out}`)

check(probe.stats.crashed === 0, `no world worker crashed (${probe.stats.crashed})`)
const aimed = probe.onTheSpot.filter((k) => k.includes(':rb:'))
check(aimed.length === 0, `no tool's aim compiled its pipeline where a frame stood (${aimed.join(', ')})`)
const lost = (probe.anomalies ?? []).filter((a) => /mover|worker/i.test(a.kind))
check(lost.length === 0, `no mover lost (${lost.map((a) => a.kind).join(', ')})`)
check(over100.length === 0, `every frame within 100 ms (${over100.length} over, worst ${sorted.at(-1)} ms)`)
check(over50 <= gaps.length * 0.01, `at most 1% of frames beyond 50 ms (${over50} of ${gaps.length})`)
check(worstStep <= 250, `the mover answers every step within 250 ms (worst ${worstStep} ms)`)
check(after && after.above100 <= after.n * 0.1, `the tower comes down (${after?.above100} of ${after?.n} columns above 100 m, from ${before?.above100})`)
check(!after || after.above100 > after.n * 0.1 || after.crown === 0, `nothing of it hangs where its crown was (${after?.crown} cells sampled 285 to 320 m up, from ${before?.crown})`)
// The picture's coarser copies too (#256: 3.2 m blocks of it hung there, seen from 160 m and from 400 m).
check(!after || after.above100 > after.n * 0.1 || farAfter.length + crownAfter.length === 0, `nor in the coarser copies the picture is drawn from (${farAfter.length} picks 400 m off and ${crownAfter.length} 160 m off met something over 200 m up)`)
check(round >= standing * 0.9, `the buildings round it stand (${standing} -> ${round} of their cells 20 and 40 m up)`)

giveBack?.()
await browser.close()
site.stop()
if (failures.length) { console.log(`salesforce-rockets: ${failures.length} failed`); process.exit(1) }
console.log('salesforce-rockets: all passed')
process.exit(0)
