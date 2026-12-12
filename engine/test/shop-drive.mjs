// #1443. One continuous drive in each of two fresh desktop sessions, on the same built SF.
// node engine/test/shop-drive.mjs --dist <build> [--json <new-file>]
// For smoothness run the unmodified play-gate separately. This route checks shop coverage and stalls.
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { plain } from '../player/serve.mjs'
import { storefrontId } from '../page/storefront-layout.ts'
import { arg, assertTurn, CHROME, here, holders, launchChrome, quiet } from './kit.mjs'
import { PLAY_BOUNDS } from './play-verdict.mjs'

// Southeast lane of Columbus through the training block. Metres, from the released road graph.
const x = 51896.7, z = 66160.2, dx = 52005 - x, dz = 66252.8 - z
export const route = { x, z, ux: dx / Math.hypot(dx, dz), uz: dz / Math.hypot(dx, dz), length: 155, seed: 1 }
const desktop = { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 }

// Runs on the page thread. Place once, then only press keys. Never warp or unstick the car.
async function drive({ x, z, ux, uz, length, seed }) {
  const e = globalThis.engine, world = e.world
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  if (e.menuPaused) document.querySelector('#realm .fold')?.click()
  await e.ensurePlayFeatures()
  e.street.rng = seed
  e.realmControls.sky.set('clear')
  e.hour = 12.5
  e.rain = e.fog = 0
  if (e.me.on) e.me.walk(false)
  const ground = e.ground(x, z)
  Object.assign(e.pose, { x, y: ground + 1.6, z, yaw: Math.atan2(ux, -uz), pitch: 0 })
  const car = await e.carSummon.summon({ model: 'coupe', color: 'Blue' })
  if (!car?.alive) throw Error('Could not summon the coupe')
  const q = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] - Math.atan2(uz, ux)
  e.alive.place(car, [Math.round(x * 10), Math.round(ground * 10) + 7, Math.round(z * 10)], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
  await wait(1000)
  e.alive.mount(car)
  await wait(1500)
  const readyBy = performance.now() + 60_000
  while (!e.neighborhood?.ready || !world.stats.ready || world.stats.wanted || world.stats.stale || e.settling) {
    if (performance.now() > readyBy) throw Error('Start of route did not settle')
    await wait(200)
  }
  const adapter = (await navigator.gpu.requestAdapter()).info
  const device = { vendor: adapter.vendor, architecture: adapter.architecture, tier: e.tiles.device,
    width: innerWidth, height: innerHeight, dpr: devicePixelRatio, preset: e.graphics.preset, target: e.graphics.resolution.target }
  const realm = JSON.parse(document.querySelector('#realm[type="application/json"]').textContent)
  const frames = []
  const shell = edit => ({ bytes: edit.words.byteLength, box: edit.box, group: edit.walkInGroup })
  const door = ({ id }) => {
    const fit = e.walkIn.placementFor(id)
    return { id, x: fit?.doorX, z: fit?.doorZ }
  }
  let seq = world.editCount, steer = 0, worstSamplerMs = 0, stop, timeout
  const error = await new Promise(resolve => {
    timeout = setTimeout(() => resolve('Drive timed out'), 45_000)
    stop = e.watch(() => {
      const at = performance.now()
      try {
        const stats = e.walkIn.shopStats?.() ?? null // Keep the route evidence even on the pre-telemetry build.
        const pos = e.alive.where(car)
        if (car !== e.alive.riding || !car.alive || !pos) return resolve('Lost the mounted car')
        const cx = pos.at[0] / 10, cz = pos.at[2] / 10, kmh = Math.abs(e.alive.telemetry.kmh)
        const along = (cx - x) * ux + (cz - z) * uz, side = (cz - z) * ux - (cx - x) * uz
        // Independent of shopStats. Read only newly committed edits, including their actual spatial bounds.
        let shells = null
        if (seq !== world.editCount) {
          shells = world.editsSince(seq).filter(edit => edit.walkInShell).map(shell)
          seq = world.editCount
        }
        // The world can prune a shell independently of the manager, even on the passing frame.
        const live = world.done().filter(edit => edit.walkInShell && edit.words.length > 2).map(shell)
        const doors = stats?.active.map(door)
        frames.push({ at, drawn: e.frames, scale: e.scale, preset: e.graphics.preset, pinned: e.graphics.pinned, x: cx, z: cz, kmh, eyeX: e.pose.x, eyeZ: e.pose.z,
          stats, shells, live, doors, crashed: world.stats.crashed, refused: world.stats.refused, full: world.stats.full, failed: e.tiles.tally.failed,
          uploadBytes: world.uploadBytes, editBytes: world.editBytes, poolBytes: world.stats.poolUsed * 4 })
        if (along >= length) return resolve(null)
        // Aim 20 m ahead. As in drive-smooth, integrate steering demand into short key presses.
        const angle = Math.atan2(uz, ux) - Math.atan2(side, 20) - Math.atan2(pos.front[2], pos.front[0])
        steer += Math.max(-1, Math.min(1, 3 * Math.atan2(Math.sin(angle), Math.cos(angle))))
        const turn = Math.round(steer)
        steer -= turn
        e.input.hold('KeyA', turn < 0)
        e.input.hold('KeyD', turn > 0)
        e.input.hold('KeyW', kmh < 40)
      } catch (err) { resolve(String(err)) }
      finally { worstSamplerMs = Math.max(worstSamplerMs, performance.now() - at) }
    })
  })
  stop()
  clearTimeout(timeout)
  for (const key of ['KeyA', 'KeyD', 'KeyW']) e.input.hold(key, false)
  return { frames, device, error, worstSamplerMs, commit: realm.commit, sfRelease: realm.pinned?.release, seed }
}

// A stalled renderer cannot run its own timeout. Bound both evaluations with one Node deadline.
export async function readDrive(page, limitMs = 150_000) {
  const read = async () => {
    const run = await page.evaluate(drive, route)
    const { origin, gpu } = await page.evaluate(() => ({ origin: performance.timeOrigin, gpu: globalThis.shopErrors }))
    return { run, origin, gpu }
  }
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Page stopped responding during drive')), limitMs) })
  try { return await Promise.race([read(), timeout]) }
  finally { clearTimeout(timer) }
}

async function capture(site, enabled) {
  const browser = await launchChrome({ ...CHROME, args: [...CHROME.args, '--disable-blink-features=AutomationControlled'] })
  const errors = [], optionalMisses = []
  try {
    const page = await browser.newPage(desktop)
    page.on('pageerror', err => errors.push({ at: Date.now(), message: err.message }))
    page.on('console', msg => {
      if (msg.type() !== 'error') return
      const path = msg.location().url.replace(site.url, '')
      // Fast builds probe for compressed copies, optional wheel meshes and key sounds.
      // Preserve those misses. A missing plain tile or any other error invalidates the comparison.
      const optional = /^(?:\/(?:sf\/releases|bay)\/.+\.br|\/page\/wheels\/[\w-]+\.bin|\/kit\/src\/core\/audio\/(press|release)\.wav)$/
      if (optional.test(path) && msg.text().includes('status of 404')) optionalMisses.push(path)
      else errors.push({ at: msg.timestamp(), path, message: msg.text().slice(0, 250) })
    })
    await page.addInitScript(() => {
      const errors = globalThis.shopErrors = []
      const record = message => errors.push({ at: performance.now(), message })
      const request = GPUAdapter.prototype.requestDevice
      GPUAdapter.prototype.requestDevice = async function (...args) {
        const device = await request.apply(this, args)
        device.addEventListener('uncapturederror', event => record(event.error.message))
        device.lost.then(info => record('Device lost: ' + info.message))
        return device
      }
    })
    const query = new URLSearchParams({ style: 'c', shopWindows: Number(enabled), first: 0, arrival: 0, at: [x, 33, z], hour: 12.5 })
    await page.goto(site.url + '/sf/index.html?' + query)
    await page.waitForFunction(() => globalThis.engine?.seen?.whole && engine.ensurePlayFeatures && engine.street && engine.world.stats.ready,
      null, { timeout: 180_000 })
    const { run, origin, gpu } = await readDrive(page)
    for (const err of errors) err.at -= origin
    return { ...run, enabled, optionalMisses, errors: [...errors, ...gpu] }
  } finally { await browser.close() }
}

// sf/build.mjs recreates the entry page on every build, even for another
// mesh configuration at the same code and data pins. Ignore read access times.
export function watchBuild(page) {
  const identity = () => {
    const { dev, ino, ctimeNs } = statSync(page, { bigint: true })
    return [dev, ino, ctimeNs]
  }
  const initial = identity()
  return () => assert.deepEqual(identity(), initial, 'SF build changed during capture')
}

// Publish a finished file without replacing another run, even if two callers named the same path.
export function publish(path, report) {
  mkdirSync(dirname(path), { recursive: true })
  const dir = mkdtempSync(join(dirname(path), '.shop-drive-'))
  const staged = join(dir, 'report.json')
  try {
    writeFileSync(staged, JSON.stringify(report), { mode: 0o600 })
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
  try {
    linkSync(staged, path)
  } catch (err) {
    // Keep the complete, private copy on collision or a filesystem without hard links.
    err.saved = staged
    err.message += '\nDrive report retained at ' + staged
    throw err
  }
  rmSync(dir, { recursive: true, force: true })
}

// A later SF build may remove the entire output directory. Check the nearest
// existing ancestor as well as the requested path, before creating any folders.
export function checkDestination(dist, path) {
  const outside = (root, dest) => assert.ok(dest !== root && !dest.startsWith(root + sep), 'Save the report outside the SF build')
  outside(dist, path)
  let parent = dirname(path)
  while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent)
  const build = statSync(dist, { bigint: true })
  // On case-insensitive volumes two real paths can spell the same directory differently.
  for (let dir = realpathSync(parent); ; dir = dirname(dir)) {
    const { dev, ino } = statSync(dir, { bigint: true })
    assert.ok(dev !== build.dev || ino !== build.ino, 'Save the report outside the SF build')
    if (dir === dirname(dir)) break
  }
}

async function main() {
  const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
  const json = resolve(arg('json') ?? join(mkdtempSync(join(tmpdir(), 'shop-drive-')), 'report.json'))
  checkDestination(dist, json)
  const site = await plain(dist)
  const report = { route, runs: [], failures: [] }
  let release
  try {
    release = await quiet()
    // Read after waiting for the GPU. Each browser uses the pin in its own realm record.
    const unchanged = watchBuild(join(dist, 'sf/index.html'))
    report.sfRelease = JSON.parse(readFileSync(join(dist, 'sf/current.json'))).release
    const places = join(dist, 'bay/places.json')
    const bytes = readFileSync(places)
    const catalog = new Map(JSON.parse(bytes).shops.map(s => [storefrontId(s), s]))
    for (const enabled of [false, true]) {
      assertTurn()
      const peers = () => holders().filter(h => h.pid !== process.pid).map(h => h.pid)
      if (peers().length) throw Error('GPU contended at start')
      const run = await capture(site, enabled)
      report.runs.push(run)
      unchanged()
      assertTurn()
      run.peers = peers()
      const first = run.frames[0], last = run.frames.at(-1)
      console.log({ enabled, device: run.device, commit: run.commit, error: run.error, errors: run.errors.slice(0, 3),
        frames: run.frames.length, start: [first?.x, first?.z], end: [last?.x, last?.z], worstSamplerMs: run.worstSamplerMs })
    }
    report.failures = judge(report.runs, catalog, report.sfRelease)
    if (!bytes.equals(readFileSync(places))) report.failures.push('Shop catalog changed during capture')
    for (const run of report.runs) console.log('shopWindows=' + Number(run.enabled), run.summary)
  } catch (err) { report.failures.push(String(err)) }
  finally {
    release?.()
    site.stop()
    if (existsSync(dist)) checkDestination(dist, json)
    publish(json, report)
  }
  console.log('Saved', json)
  if (!report.failures.length) console.log('shop-drive: matched coverage, no stalls')
  if (report.failures.length) {
    console.error(report.failures.join('\n'))
    process.exitCode = 1
  }
}

const along = p => (p.x - x) * route.ux + (p.z - z) * route.uz
const side = p => (p.z - z) * route.ux - (p.x - x) * route.uz
const count = n => Number.isSafeInteger(n) && n >= 0
const ms = n => Number.isFinite(n) && n >= 0

// Derive intervals from the watcher even when the manager skipped a tick.
// The first sample is a baseline. A repeated manager frame still owns the same event list.
export function summarize(frames) {
  const gaps = [], stalls = [], visible = new Set(), actions = { load: 0, upgrade: 0, recover: 0, unload: 0 }
  let peakBays = 0, peakRooms = 0, peakQueued = 0, shells = 0
  const peak = { poolBytes: 0, editBytes: 0, uploadDelta: 0 }
  assert.ok(frames.length >= 2, 'No measured intervals')
  let prev
  for (const f of frames) {
    const s = f.stats
    if (prev) {
      const gapMs = f.at - prev.at
      f.gapMs = gapMs
      gaps.push(gapMs)
      if (gapMs > PLAY_BOUNDS.stallMs) stalls.push({ at: f.at, gapMs, drawn: f.drawn })
      f.uploadDelta = f.uploadBytes - prev.uploadBytes
      f.poolDelta = f.poolBytes - prev.poolBytes
      f.editDelta = f.editBytes - prev.editBytes
      if (s && prev.stats?.frame !== s.frame) for (const event of s.events ?? []) actions[event.action]++
    }
    for (const id of s?.visible ?? []) visible.add(id)
    shells += f.shells?.length ?? 0
    peakBays = Math.max(peakBays, s?.bays ?? 0)
    peakRooms = Math.max(peakRooms, s?.rooms ?? 0)
    peakQueued = Math.max(peakQueued, s?.queued?.length ?? 0)
    for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], f[key] ?? 0)
    prev = f
  }
  gaps.sort((a, b) => a - b)
  const pct = p => gaps[Math.floor(gaps.length * p)]
  const first = frames[0], last = frames.at(-1)
  const complete = frames.every(f => f.stats)
  if (!frames.every(f => count(f.uploadBytes))) peak.uploadDelta = null
  if (!frames.every(f => count(f.editBytes))) peak.editBytes = null
  return { intervals: gaps.length, durationMs: last.at - first.at, travelM: along(last) - along(first),
    p50Ms: pct(.5), p95Ms: pct(.95), p99Ms: pct(.99), worstMs: gaps.at(-1), stalls,
    candidates: complete ? visible.size : null, peakBays: complete ? peakBays : null, peakRooms: complete ? peakRooms : null,
    peakQueued: complete ? peakQueued : null, actions: complete ? actions : null, shells, peak,
    uploadedBytes: peak.uploadDelta === null ? null : last.uploadBytes - first.uploadBytes }
}

// The fitted doorway can be set back from the catalogue point or moved around a corner.
function backs({ bytes, box }, door) {
  const [x0, y0, z0, x1, y1, z1] = box
  return bytes > 8 && y0 < y1 && x0 <= door.x * 10 && door.x * 10 < x1 && z0 <= door.z * 10 && door.z * 10 < z1
}

function checkRun(run, enabled, catalog) {
  const { frames, device, errors, error, peers, worstSamplerMs } = run
  assert.equal(enabled, run.enabled, 'Expected off then on')
  assert.equal(run.seed, route.seed, 'Wrong street seed')
  assert.ok(run.commit && device.vendor && device.architecture && device.preset && device.target > 0, 'Missing build or GPU information')
  assert.ok(device.width === 1920 && device.height === 1080 && device.dpr === 1 && device.tier === 'desktop', 'Expected desktop at 1920 × 1080')
  assert.equal(error, null, error)
  assert.deepEqual(peers, [], 'GPU contention')
  assert.deepEqual(errors, [], 'Page or GPU errors')
  assert.ok(ms(worstSamplerMs) && worstSamplerMs <= 500 / device.target, 'Sampler took over half a frame')
  assert.ok(frames.length > PLAY_BOUNDS.minFrames, 'Too few frames')
  const first = frames[0], last = frames.at(-1)
  assert.ok(Math.abs(along(first)) < 1 && along(last) >= route.length && last.at - first.at >= PLAY_BOUNDS.minSeconds * 1000, 'Incomplete traversal')
  // A drive that spends much of the block stuck or racing away no longer
  // exercises the same streaming rate. Allow acceleration from rest.
  const speed = 3600 * (along(last) - along(first)) / (last.at - first.at)
  assert.ok(speed >= 30 && speed <= 50, 'Average pace outside 40 ± 10 km/h')
  let prev
  const groups = new Map()
  // Each record belongs to one uninterrupted load. An eviction before passing
  // leaves that record incomplete, even if the same tenant is later reloaded.
  const backed = new Map(), together = [], candidates = new Set()
  for (const f of frames) {
    const { stats: s } = f
    assert.ok(s && s.enabled === enabled && count(s.frame) && ms(s.timeMs) && s.timeMs <= f.at && ms(s.gapMs), 'Missing or invalid shopStats clock or switch')
    assert.ok(f.preset === device.preset && f.pinned === false && Number.isFinite(f.scale) && f.scale > 0, 'Missing scale or graphics preset changed')
    assert.ok(count(f.drawn) && ms(f.at) && ms(f.kmh) && Math.abs(side(f)) < 4 && Math.hypot(f.x - f.eyeX, f.z - f.eyeZ) < 15, 'Car or camera left the route')
    assert.ok(count(f.uploadBytes) && count(f.editBytes) && count(f.poolBytes) && f.poolBytes > 0, 'Missing world counters')
    assert.ok(f.crashed === 0 && f.refused === 0 && f.full === 0 && f.failed === 0, 'World or tile failure')
    assert.ok([s.loads, s.upgrades, s.unloads, s.edits, s.editBytes].every(count), 'Missing manager totals')
    assert.ok([s.visible, s.active, s.queued, s.events].every(Array.isArray), 'Missing manager lists')
    const active = new Map(s.active.map(store => [store.id, store.tier]))
    assert.equal(active.size, s.active.length, 'Duplicate active shop')
    assert.equal(s.rooms, s.active.filter(store => store.tier === 'room').length, 'Incorrect room count')
    for (const store of [...s.active, ...s.queued]) {
      assert.ok(catalog.has(store.id) && catalog.get(store.id).c === store.category && ms(store.distanceM), 'Invalid tenant')
      assert.equal(store.tier, 'bay', 'Room streamed during a drive without entry or breach')
    }
    assert.equal(s.bays, s.active.length, 'Incorrect stocked frontage count')
    for (const id of s.visible) {
      const shop = catalog.get(id)
      assert.ok(shop && Math.hypot(f.x - shop.x, f.z - shop.z) < 70, 'Unknown or remote candidate')
      if (along(shop) > along(f) && along(shop) < route.length && Math.abs(side(shop)) < 25) candidates.add(id)
    }
    if (!enabled) assert.ok(!s.loads && !s.upgrades && !s.edits && !s.active.length && !s.queued.length && !s.events.length && !f.shells?.length, 'Control streamed shops')
    if (prev) {
      assert.ok(f.at > prev.at && f.drawn === prev.drawn + 1 && f.uploadBytes >= prev.uploadBytes, 'Broken watcher or upload sequence')
      assert.ok(Math.hypot(f.x - prev.x, f.z - prev.z) < 3, 'Car jumped between frames')
      const before = prev.stats, repeated = before.frame === s.frame
      if (repeated) assert.deepEqual(s, before, 'Manager changed without ticking')
      else assert.ok(s.frame === before.frame + 1 && s.timeMs > before.timeMs, 'Missing manager frame')
      const stores = new Map(before.active.map(store => [store.id, store.tier]))
      const shells = [...(f.shells ?? [])]
      const totals = { loads: 0, upgrades: 0, unloads: 0, edits: 0, editBytes: 0 }
      for (const event of repeated ? [] : s.events) {
        const { id, action, tier, editBytes } = event
        const shop = catalog.get(id)
        assert.ok(shop && count(editBytes) && tier === 'bay', 'Unexpected room or malformed event')
        if (action === 'unload') {
          assert.ok(stores.delete(id) && editBytes === 0, 'Invalid eviction')
          totals.unloads++
          backed.delete(id)
          groups.delete(id)
        } else {
          assert.ok(action === 'load' ? !stores.has(id) : action === 'recover' && stores.has(id), 'Invalid load or recovery')
          stores.set(id, tier)
          if (action === 'load') totals.loads++
          if (editBytes) {
            const door = f.doors.find(d => d.id === id)
            const index = shells.findIndex(shell => shell.bytes === editBytes && door && backs(shell, door))
            assert.ok(index >= 0 && f.editBytes >= editBytes, 'Load without a matching world edit')
            groups.set(id, shells[index].group)
            shells.splice(index, 1)
            totals.edits++
            totals.editBytes += editBytes
            if (action === 'load' && f.kmh > 5) backed.set(id, { id, threshold: along(door), passed: false })
          }
        }
      }
      assert.ok(!shells.length, 'Unreported shell edit')
      assert.deepEqual(active, stores, 'Active set does not match events')
      for (const [key, delta] of Object.entries(totals)) assert.equal(s[key] - before[key], delta, 'Inconsistent ' + key)
    }
    assert.ok(Array.isArray(f.live) && Array.isArray(f.doors), 'Missing live shell or door audit')
    assert.equal(f.live.length, active.size, 'Live shells disagree with active bays after load or eviction')
    const live = new Map(f.live.map(shell => [shell.group, shell]))
    for (const id of active.keys()) {
      const door = f.doors.find(d => d.id === id)
      if (!prev) groups.set(id, f.live.find(shell => door && backs(shell, door))?.group)
      const group = groups.get(id)
      assert.ok(count(group) && live.has(group) && door && backs(live.get(group), door), 'Active bay missing its live shell')
      live.delete(group)
    }
    const seen = new Set(s.visible.filter(id => backed.has(id) && candidates.has(id) && active.has(id) && backed.get(id).threshold >= along(f)))
    if (seen.size >= 2) together.push(Array.from(seen, id => backed.get(id)))
    for (const bay of backed.values()) if (along(f) >= bay.threshold) bay.passed = true
    prev = f
  }
  assert.ok(last.stats.frame > first.stats.frame && last.uploadBytes > first.uploadBytes, 'No manager ticks or terrain uploads')
  assert.ok(candidates.size >= 2, 'No multi-shop coverage')
  if (!enabled) return candidates
  const completed = together.map(frame => frame.filter(bay => bay.passed).map(bay => bay.id)).filter(ids => ids.length >= 2)
  assert.ok(completed.length, 'Never drove past two visible, loaded bays together')
  assert.ok(last.stats.unloads > first.stats.unloads, 'No evictions')
  return completed
}

export function judge(runs, catalog, sfRelease) {
  const failures = []
  if (runs.length !== 2) return ['Expected one off and one on drive']
  const [off, on] = runs
  if (!/^[0-9a-f]{64}$/.test(sfRelease) || runs.some(run => run.sfRelease !== sfRelease)) failures.push('Missing or mismatched SF release')
  if (off.commit !== on.commit || !isDeepStrictEqual(off.device, on.device)) failures.push('Mismatched build or desktop settings')
  const coverage = runs.map((run, i) => {
    const label = i ? 'on' : 'off'
    try {
      const summary = run.summary = summarize(run.frames)
      if (summary.stalls.length) failures.push(label + ': ' + summary.stalls.length + ' watcher gaps over 150 ms')
      return checkRun(run, !!i, catalog)
    } catch (err) { failures.push(label + ': ' + err.message) }
  })
  const [control, completed] = coverage
  if (control && completed && !completed.some(ids => ids.filter(id => control.has(id)).length >= 2))
    failures.push('No matching pair of shops in control')
  return failures
}

if (import.meta.main) await main()
