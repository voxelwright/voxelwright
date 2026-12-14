// #1443. Columbus at the delivery deli, over the same released SF tiles.
// node engine/test/shop-windows.mjs [--code PATH/engine] [--out DIR] [--walk | --interrupt] [--night]
// node engine/test/shop-windows.mjs --columbus-frame PATH/columbus.png
// node engine/test/shop-windows.mjs --measure [--phone]  (performance host only)
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, CHROME, film, has, here, launchChrome, turn } from './kit.mjs'
import { overlay } from './sf-overlay.mjs'
import { decodePng } from './sf-towers.mjs'
import { rawShopToMeta } from '../page/delivery.ts'

// The daytime 80-degree Columbus panel, separate from the close deli
// camera. Check the stock under the awning separately from the doorway.
// A bright shelf beside a solid blue facade used to pass their joint crop.
if (has('columbus-frame')) {
  const { data, w, h } = decodePng(readFileSync(arg('columbus-frame')))
  assert.ok((w === 1280 && h === 720) || (w === 1920 && h === 1080), 'expected the 80° daylight road camera')
  const scale = w / 1280
  let warm = 0, lit = 0, shadow = 0, entry = 0, exterior = 0
  const columns = new Set()
  for (let y = 370; y < 406; y++) for (let x = 391; x < 462; x++) {
    const i = (Math.round(y * scale) * w + Math.round(x * scale)) * 4
    const r = data[i], g = data[i+1], b = data[i+2]
    if (x < 425) {
      entry++
      if (b > r + 40 && g > r + 30) exterior++
    }
    if (x < 441) continue
    if (r > 90 && r > g + 10 && r > b + 16) { warm++; columns.add(x) }
    const light = (2 * r + 5 * g + b) / 8
    if (light >= 100) lit++
    if (light <= 65) shadow++
  }
  console.log('Columbus display', { warm, columns: columns.size, lit, shadow, exterior, entry })
  assert.ok(exterior < entry / 4, 'blue exterior covers the recessed entrance')
  // At this distance a 10 cm cell projects to about 2 pixels. A single
  // bulb or sign reflection cannot stand in for the lit merchandise.
  assert.ok(warm >= 8 * 8 && columns.size >= 10 && lit >= 8 * 8 && shadow >= 8 * 8,
    'the daytime window lacks warm stock or contrast below the awning')
  process.exit(0)
}

const interrupt = has('interrupt')
const measure = has('measure'), phone = measure && has('phone'), walk = has('walk'), night = has('night')
assert.ok(!(interrupt && walk), 'Run --interrupt and --walk separately so both checks complete')
assert.ok(!(measure && (interrupt || walk)), 'Run --measure separately from --interrupt and --walk')
const out = resolve(arg('out', '/tmp/shop-windows'))
const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST || join(here, 'dist-sf')))
const places = JSON.parse(readFileSync(join(dist, 'bay/places.json')))
const shop = rawShopToMeta(places.shops.find(s => s.n === 'Molinari Delicatessen'), places)

// A stationary camera, 120 frame intervals before, through and after one bay.
// The tree pool is preallocated. Report occupancy separately from allocation.
// Enqueue CPU time excludes the fence, which also waits for outstanding renders.
async function measureShop(page) {
  const result = await page.evaluate(async id => {
    const e = globalThis.engine, room = e.walkIn, world = e.world, queue = e.gpu.device.queue
    const sample = () => new Promise(resolve => {
      const gaps = []
      let last
      const stop = e.watch(() => {
        const now = performance.now()
        if (last !== undefined) gaps.push(now - last)
        last = now
        if (gaps.length === 120) {
          stop()
          gaps.sort((a, b) => a - b)
          resolve({ frames: gaps.length, medianMs: gaps[60], p95Ms: gaps[113], maxMs: gaps.at(-1) })
        }
      })
    })
    const memory = () => ({
      poolUsedBytes: world.stats.poolUsed * 4,
      gpuAllocatedBytes: e.gpu.ledger.snapshot().totalBytes,
      editBytes: world.done().reduce((n, edit) => n + edit.words.byteLength, 0),
    })
    const before = await sample(), base = memory(), start = world.editCount
    const write = queue.writeBuffer
    let enqueueMs = 0, bytes = 0, writes = 0, lastFence = null
    queue.writeBuffer = function (buffer, offset, data, first = 0, count) {
      if (buffer !== world.poolBuffer && buffer !== world.topBuffer) return write.apply(this, arguments)
      const t = performance.now()
      write.apply(this, arguments)
      enqueueMs += performance.now() - t
      const unit = data.BYTES_PER_ELEMENT ?? 1
      bytes += count === undefined ? data.byteLength - first * unit : count * unit
      writes++
      lastFence = this.onSubmittedWorkDone().then(() => performance.now() - t)
    }
    let during
    try {
      const stream = globalThis.streamShop
      // Filter the actual candidate list. Forcing a pickup would also furnish the room.
      let deli
      room.frame = (dt, player, candidates) => {
        deli ??= candidates.find(s => s.id === id)
        stream(dt, player, deli ? [deli] : [])
      }
      during = await sample()
      const edits = world.editsSince(start).filter(edit => edit.walkInShell)
      if (!room.placementFor(id) || room.isWalkInReady(id) || edits.length !== 1 ||
        room.shopStats().rooms || room.shopStats().bays !== 1) throw Error('Expected one shallow bay')
      if (world.stats.stale || world.stats.flying || world.stats.wanted) throw Error('World still streaming at end of sample')
    } finally {
      queue.writeBuffer = write
    }
    const uploads = { bytes, writes, enqueueMs, lastFenceMs: await lastFence }
    const after = await sample(), loaded = memory()
    const delta = Object.fromEntries(Object.keys(base).map(key => [key, loaded[key] - base[key]]))
    return { preset: e.graphics.preset, scale: e.scale, before, during, after, uploads, base, loaded, delta }
  }, shop.id)
  assert.ok(result.uploads.writes > 0, 'missing tree uploads')
  console.log(JSON.stringify({ profile: phone ? 'phone' : 'desktop', ...result }, null, 2))
}

// Window and adjacent entrance. Ignore one half-metre around the cut, allow
// small shifts from temporal antialiasing, require 95% of the rest to stay put.
function changedOutside(before, after, pane) {
  const { w, h, data: a } = decodePng(before), { data: b } = decodePng(after)
  const previous = pane ? decodePng(pane).data : a
  let changed = 0, total = 0, local = 0
  for (let y = Math.floor(h * 0.31); y < h * 0.71; y++) {
    for (let x = Math.floor(w * 0.30); x < w * 0.70; x++) {
      const i = (y * w + x) * 4
      const distance = Math.hypot(x - w / 2, y - h / 2)
      const inside = distance < h * 0.14
      const base = inside ? previous : a
      const different = Math.max(Math.abs(base[i] - b[i]), Math.abs(base[i+1] - b[i+1]), Math.abs(base[i+2] - b[i+2])) > 32
      if (inside) {
        if (different && distance < h * 0.08) local++
        continue
      }
      if (different) changed++
      total++
    }
  }
  console.log('Outside impact:', changed, '/', total, (100 * changed / total).toFixed(2) + '%')
  // Even the 10 cm neck projects to over 1/50 of the frame height at 4.3 m.
  assert.ok(changed / total < 0.05, 'a glass hit changed the shop outside the impact')
  assert.ok(local >= (h / 50) ** 2, pane ? 'breaking the bottle left no visible gap' : 'invisible pane break')
}

// Sample patches on the shoulders, above the paper bands. Under either
// daylight or warm shop lighting the green bottle must be greener than
// both neighbours. The second sky reflection reversed that relationship.
function checkPigment(window, pane) {
  const { w, h, data } = decodePng(window)
  const green = (u, pixels = data) => {
    let sum = 0, count = 0
    for (let y = Math.round(h * 0.47); y < h * 0.485; y++) {
      for (let x = Math.round(w * (u - 0.006)); x < w * (u + 0.006); x++) {
        const i = (y * w + x) * 4
        sum += pixels[i+1] - pixels[i]
        count++
      }
    }
    return sum / count
  }
  assert.ok(green(0.5) > Math.max(green(0.435), green(0.565)) + 16, 'bottle pigments did not survive the glass')
  assert.ok(green(0.5) >= green(0.5, decodePng(pane).data) * 0.8, 'glass washed out the green bottle')
}

// Fixed 1280 × 720 Columbus cameras. A sheet of sky across the sash, the old
// teal wall across the lintel and a fire plume above a glass chip are all
// much larger than a glint, a rain streak or the trim at an opening's edge.
function checkFront(anchor, window, pane, furnished) {
  const { data: street, w, h } = decodePng(anchor)
  const { data: before } = decodePng(window), { data: after } = decodePng(pane)
  const fraction = (pixels, x0, x1, y0, y1, matches) => {
    let n = 0
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4
      if (matches(pixels[i], pixels[i + 1], pixels[i + 2], i)) n++
    }
    return n / ((x1 - x0) * (y1 - y0))
  }
  assert.deepEqual([w, h], [1280, 720])
  assert.ok(fraction(street, 880, 930, 446, 563, (r,g,b) => b > 180 && g > 155 && b - r > 40) < 0.1,
    'reflected sky covers the deli window from the street')
  assert.ok(fraction(before, 1188, 1270, 225, 510, (r,g,b) => b > 180 && g > 150 && b - r > 40) < 0.04,
    'reflected sky bars across the second display')
  if (furnished) {
    // The teal header of the cooler spans the doorway, even before entry.
    assert.ok(fraction(before, 805, 949, 275, 330, (r,g,b) => g - r > 45 && b - r > 45 && g > 70 && b > 70) > 0.1,
      'the furnished shop is missing its cooler')
  }
  assert.ok(fraction(before, 765, 945, 135, 190, (r,g,b) => g - r > 20 && b >= g - 8 && b > 40) < 0.25,
    'old wall shows through the lintel')
  assert.ok(fraction(before, 530, 750, 135, 250, (r,g,b,i) =>
    Math.max(Math.abs(after[i] - r), Math.abs(after[i+1] - g), Math.abs(after[i+2] - b)) > 32) < 0.05,
    'glass chip changed the lintel or left a plume above it')
  // A glint may cross a voxel (about 19 pixels), but two whole cells
  // in an unbroken bright line made the hole look like a selection box.
  for (const step of [1, w]) for (let row = 0; row < 112; row++) {
    let run = 0
    const start = w * 286 + 572 + row * (step === 1 ? w : 1)
    for (let j = 0; j < 112; j++) {
      const i = 4 * (start + j * step) + 2
      run = after[i] - before[i] > 42 ? run + 1 : 0
      assert.ok(run < 38, 'continuous bright outline around the cut')
    }
  }
}

function checkInside(inside, shelves) {
  const { data, w, h } = decodePng(inside)
  let white = 0
  for (let i = 0; i < data.length; i += 4) if (Math.min(data[i], data[i+1], data[i+2]) > 245) white++
  assert.ok(white / (w * h) < 0.02, 'near-white glare larger than the shelf lights')
  // Look through the doors of the cooler for at least one bottle of
  // each colour, allowing for a small variation in the walk's end point.
  let red = 0, green = 0, blue = 0
  for (let y = 285; y < 470; y++) for (let x = 500; x < 1120; x++) {
    const i = 4 * (y * w + x)
    const r = data[i], g = data[i+1], b = data[i+2]
    if (r > g + 20 && r > b + 6) red++
    if (g > r + 20 && g > b + 6) green++
    if (b > r + 20 && b > g + 30) blue++
  }
  assert.ok(Math.min(red, green, blue) >= 16 * 32, 'missing stock behind the cooler doors')
  // Look for long, bright streaks slanting across the plain wall left of
  // the cooler. Compare both sides to reject trim and hard shadow edges.
  let streaks = 0
  for (let y = 50; y <= 410; y += 12) for (let x = 180; x < 395; x++) {
    let bright = 0
    for (let r = 0; r < 16; r++) {
      const i = 4 * ((y + r) * w + x - Math.round(0.07 * r)) + 2
      if (data[i] > Math.max(data[i - 16], data[i + 16]) + 8) bright++
    }
    if (bright >= 14) streaks++
  }
  assert.ok(streaks < 4, 'rain falls inside the shop')
  // From the reverse view, the glazed door should show the street below
  // the awning. A mirror on the stepped glass showed sky to the floor.
  const reverse = decodePng(shelves).data
  for (let x = 320; x < 480; x++) {
    let run = 0
    for (let y = 120; y < 520; y++) {
      const i = 4 * (y * w + x)
      run = reverse[i+2] > 180 && reverse[i+1] > 150 && reverse[i+2] - reverse[i] > 40 ? run + 1 : 0
      assert.ok(run < h * 0.15, 'strip of sky across the door glass')
    }
  }
}

async function capture(page, frames, settle) {
  mkdirSync(out, { recursive: true })
  const shot = name => page.screenshot({ path: join(out, name + '.png'), timeout: 120_000 })
  const anchor = await shot('anchor')
  const approach = (across, away, steps) => page.evaluate(async ({ s, across, away, steps }) => {
    const e = globalThis.engine, p = e.pose
    const x = p.x, z = p.z, yaw = Math.atan2(-s.nx, s.nz)
    e.fov = 54
    for (let i = 1; i <= steps; i++) {
      await new Promise(requestAnimationFrame)
      Object.assign(p, { x: x + (s.x - across * s.nz + away * s.nx - x) * i / steps,
        z: z + (s.z + across * s.nx + away * s.nz - z) * i / steps, y: 28.55, yaw, pitch: 0 })
    }
  }, { s: shop, across, away, steps })
  const onFoot = async () => {
    await page.evaluate(() => { engine.me.view = 'head'; engine.me.walk(true) })
    await page.waitForFunction(id => engine.walkIn.isWalkInReady(id) && engine.me.feet, shop.id, { timeout: 90_000 })
  }
  const stock = () => page.evaluate(id => {
    const e = globalThis.engine, r = e.walkIn.placementFor(id)
    if (!r) return null
    // Centre of each of the three labels on the upper shelf in this fitted room.
    return [1.35, 1.85, 2.35].map(x => e.kind(
      (r.doorX - x * r.nz - 0.45 * r.nx) * 10, r.floorYCells + 16, (r.doorZ + x * r.nx - 0.45 * r.nz) * 10))
  }, shop.id)
  // Read the actual writer at the original street camera. "Unfurnished"
  // used to pass even when all of the room had already been allocated.
  const street = await page.evaluate(id => {
    const e = globalThis.engine, r = e.walkIn.placementFor(id)
    const x = Math.floor((r.doorX - 1.85 * r.nz - 0.45 * r.nx) * 10)
    const z = Math.floor((r.doorZ + 1.85 * r.nx - 0.45 * r.nz) * 10)
    const owners = []
    for (const { words: w, walkInShell } of e.world.done()) {
      if (!walkInShell || w[0] !== 1) continue
      let owns = false, depth = -Infinity
      for (let i = 2; i < w.length; i += 5) {
        if (w[i] <= x && x < w[i + 1] && w[i + 2] === r.floorYCells + 16 && w[i + 3] === z) owns = true
        const dx = (r.nx >= 0 ? w[i] : w[i + 1] - 1) + 0.5 - r.doorX * 10
        depth = Math.max(depth, -dx * r.nx - (w[i + 3] + 0.5 - r.doorZ * 10) * r.nz)
      }
      if (owns) owners.push(Math.floor(depth))
    }
    const stats = e.walkIn.shopStats?.()
    return { owners, bays: stats?.bays, rooms: stats?.rooms, tier: stats?.active.find(s => s.id === id)?.tier }
  }, shop.id)
  console.log('Street display', street)
  assert.deepEqual(street.owners, [11], 'the original panel must have one owner only 1.2 m deep')
  assert.ok(street.bays >= 2 && street.rooms === 0 && street.tier === 'bay', 'missing simultaneous shallow shops')
  const fromStreet = await stock()
  await approach(1.85, 5.2, 1)
  if (walk) {
    // Stage the close furniture before the fixed camera comparison.
    await onFoot()
    await page.evaluate(() => engine.me.walk(false))
    await approach(1.85, 5.2, 1)
  }
  await settle()
  const hit = async () => {
    const pick = await page.evaluate(() => engine.blast(1, false))
    // Keep flying shards in the movie and compare the settled cut.
    await frames(48)
    await settle()
    return pick
  }
  const act = async () => {
    await approach(1.85, 3.8, walk ? 24 : 1)
    await settle()
    const full = await stock()
    assert.deepEqual(full, fromStreet, 'approach moved or changed a label')
    assert.equal(await page.evaluate(id => engine.walkIn.shopStats().active.find(s => s.id === id)?.tier, shop.id),
      'room', 'the close inspection must expose the room before a hit')
    const window = await shot('window')
    const pane = await hit()
    const chipped = await shot('pane')
    changedOutside(window, chipped)
    assert.equal(pane?.material, 11, 'first hit must pick glass')
    assert.ok(full?.every(kind => (kind & 15) === 11 && (kind >> 8) >= 16), 'missing glass stock')
    assert.deepEqual(await stock(), full, 'the glass chip also broke a bottle')
    const start = await page.evaluate(() => engine.world.editCount)
    if (interrupt) await page.evaluate(() => {
      if (!globalThis.lostHit.worker) throw new Error('the test did not find the solo mover')
      globalThis.lostHit.armed = true
    })
    const bottle = await hit()
    if (interrupt) {
      await page.waitForFunction(() => globalThis.lostHit.dropped && engine.mended.movers > 0, null, { timeout: 30_000 })
      assert.ok(await page.evaluate(() => globalThis.lostHit.received), 'lost the immediate cut before the blast reply')
      await page.waitForFunction(() => !engine.world.pendingDisplayHits.size, null, { timeout: 45_000 })
      await settle()
    }
    const broken = await shot('broken')
    changedOutside(window, broken, chipped)
    assert.equal(bottle?.material, 11, 'second hit must pick the bottle')
    assert.equal(bottle?.colour, full[1] >> 8, 'picked something other than the label')
    assert.ok(bottle.t > pane.t, 'the bottle must be behind the glass')
    const remaining = [full[0], 0, full[2]]
    assert.deepEqual(await stock(), remaining, 'only the targeted bottle should break')
    // The label hit leaves the neck outside the blast. Its actual solver
    // removal must outlive phone rubble eviction as a permanent box edit.
    const removed = await page.evaluate(({ start, at }) => engine.world.editsSince(start).some(e =>
      !e.transient && e.words[0] === 5 && e.box[1] > at[1] + 2 &&
      Math.abs(e.box[0] - at[0]) <= 2 && Math.abs(e.box[2] - at[2]) <= 2), { start, at: bottle.at })
    assert.ok(removed, 'detached neck was not recorded with the permanent damage')
    checkPigment(window, chipped)
    checkFront(anchor, window, chipped, walk)
    if (interrupt) {
      assert.equal(await page.evaluate(start => engine.world.editsSince(start).filter(e => e.words[0] === 0 && e.words[5] === 0).length, start),
        1, 'recovering a missed cut repeated the blast')
      // Two consecutive failures leave the bridge without a worker during
      // backoff. Hit the next bottle in that very turn, before any rehire.
      const gap = await page.evaluate(id => {
        const e = globalThis.engine, r = e.walkIn.placementFor(id)
        const at = [Math.floor((r.doorX - 2.35 * r.nz - 0.45 * r.nx) * 10), r.floorYCells + 16,
          Math.floor((r.doorZ + 2.35 * r.nx - 0.45 * r.nz) * 10)]
        const start = e.world.editCount, movers = e.mended.movers
        const fail = () => globalThis.lostHit.worker.dispatchEvent(new ErrorEvent('error', { message: 'test mover failure', cancelable: true }))
        fail()
        fail()
        e.strike(at, 1, false)
        const pending = [...e.world.pendingDisplayHits].map(([hit, seq]) => ({
          at: Array.from(hit.words.subarray(1, 4)), atCrater: e.world.editsSince(seq - 1)[0] === hit,
        }))
        return { start, movers, at, during: e.mended.movers, pending }
      }, shop.id)
      assert.equal(gap.during, gap.movers + 1, 'the second failure must trigger rehire backoff')
      assert.deepEqual(gap.pending, [{ at: gap.at, atCrater: true }], 'only the unfinished crater should prevent shell pruning')
      await page.waitForFunction(n => engine.mended.movers > n, gap.during, { timeout: 30_000 })
      await page.waitForFunction(() => !engine.world.pendingDisplayHits.size, null, { timeout: 45_000 })
      await settle()
      assert.deepEqual(await stock(), [full[0], 0, 0])
      assert.equal(await page.evaluate(() => engine.world.pendingDisplayHits.size), 0, 'the finished chip still holds its shell')
      assert.ok(await page.evaluate(({ start, at }) => engine.world.editsSince(start).some(e =>
        !e.transient && e.words[0] === 5 && e.box[4] > at[1] + 2 && Math.abs(e.box[0] - at[0]) <= 2 && Math.abs(e.box[2] - at[2]) <= 2), gap),
        'a hit during rehire backoff left a floating neck')
      // A long shelf in empty sky needs a delayed wide scan. Lose its
      // step reply after the worker has sent the decided rows.
      await page.evaluate(() => {
        const e = globalThis.engine, probe = globalThis.lostHit
        const centre = m => Math.floor(m * 10 / 64) * 64 + 32
        const x = centre(e.pose.x), z = centre(e.pose.z)
        const words = Int32Array.of(5, 2,
          x + 20, x + 96, 800, 808, z, z + 8, 10,
          x + 84, x + 88, 804, 808, z, z + 4, 11 | 128 | (109 << 8))
        const box = [x + 20, 800, z, x + 96, 808, z + 8]
        e.world.edit({ words, box, walkInShell: true })
        probe.worker.postMessage({ edit: words, walkInShell: true, after: -1 })
        probe.wide = { start: e.world.editCount, x, z }
        e.strike([x, 800, z], 12, false)
      })
      await page.waitForFunction(() => globalThis.lostHit.wide.saved !== undefined, null, { timeout: 45_000 })
      assert.equal(await page.evaluate(() => globalThis.lostHit.wide.saved), 1, 'lost the decided glass cut before rehire')
      await page.waitForFunction(() => !engine.world.pendingDisplayHits.size, null, { timeout: 45_000 })
      assert.equal(await page.evaluate(() => globalThis.lostHit.wide.count()), 1, 'replayed a committed glass cut twice')
      return
    }
    if (!walk) {
      // Damage came first. Staging the fine furniture must not redraw stock.
      assert.equal(await page.evaluate(id => engine.walkIn.isWalkInReady(id), shop.id), false)
      await onFoot()
      await settle()
      assert.deepEqual(await stock(), remaining, 'first furnishing replaced the damaged display')
      await shot('furnished')
      return
    }
    // Walk down the display side of the doorway and turn beyond the open leaf.
    await approach(0.25, 3.8, 26)
    await onFoot()
    await page.keyboard.down('w')
    try {
      await page.waitForFunction(id => {
        const e = engine, r = e.walkIn.currentPlacement
        return e.walkIn.currentPlace?.id === id && (r.doorX - e.pose.x) * r.nx + (r.doorZ - e.pose.z) * r.nz > 1.75
      }, shop.id, { timeout: 120_000 })
    } catch (err) {
      await shot('stopped')
      console.error('Walk stopped at', await page.evaluate(() => engine.pose))
      throw err
    } finally { await page.keyboard.up('w') }
    await frames(12)
    const inside = await shot('inside')
    await page.evaluate(async () => {
      const e = engine, r = e.walkIn.currentPlacement, start = e.pose.yaw
      const dx = r.doorX - 1.85 * r.nz - 0.45 * r.nx - e.pose.x
      const dz = r.doorZ + 1.85 * r.nx - 0.45 * r.nz - e.pose.z
      const yaw = Math.atan2(dx, -dz) - start, turn = Math.atan2(Math.sin(yaw), Math.cos(yaw))
      for (let i = 1; i <= 32; i++) {
        await new Promise(requestAnimationFrame)
        e.pose.yaw = start + turn * i / 32
        e.pose.pitch = -0.15 * i / 32
      }
    })
    await settle()
    const shelves = await shot('shelves')
    assert.deepEqual(await stock(), remaining, 'entering the deli replaced the window')
    checkInside(inside, shelves)
  }
  if (!walk) return act()
  let failure
  const { webm } = await film(page, 0, () => act().catch(error => { failure = error }))
  writeFileSync(join(out, 'walk.webm'), webm)
  if (failure) throw failure
}

const release = await turn()
const site = await overlay(dist, arg('code', here))
const browser = await launchChrome({ ...CHROME, headless: !has('headed') })
try {
  const page = await browser.newPage({ bypassCSP: true, ...(phone
    ? { viewport: { width: 440, height: 755 }, screen: { width: 440, height: 956 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true }
    : { viewport: measure ? { width: 1920, height: 1080 } : { width: 1280, height: 720 } }) })
  if (interrupt) await page.addInitScript(() => {
    const probe = globalThis.lostHit = { armed: false, dropped: false }
    globalThis.Worker = class extends Worker {
      postMessage(m, transfer) {
        if (m?.budget?.shopWindows) {
          probe.worker = this
          this.addEventListener('message', event => {
            const wide = probe.wide
            if (wide && this === probe.worker && wide.saved === undefined) {
              if (event.data?.displayCuts?.length) wide.decided = true
              if (wide.decided && event.data?.step) {
                event.stopImmediatePropagation()
                wide.count = () => engine.world.editsSince(wide.start).filter(e => !e.transient && e.words[0] === 5 &&
                  e.box[0] === wide.x + 84 && e.box[1] === 804 && e.box[2] === wide.z).length
                this.dispatchEvent(new ErrorEvent('error', { message: 'test lost step reply', cancelable: true }))
                wide.saved = wide.count()
                return
              }
            }
            if (probe.armed && event.data?.displayCuts?.length) probe.through = event.data.displayThrough
            if (!probe.armed || !event.data?.released) return
            probe.received = probe.through !== undefined && probe.through === event.data.displayThrough
            probe.armed = false
            probe.dropped = true
            event.stopImmediatePropagation()
            this.dispatchEvent(new ErrorEvent('error', { message: 'test lost blast reply', cancelable: true }))
          })
        }
        return super.postMessage(m, transfer)
      }
    }
  })
  const errors = []
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message) })
  page.on('console', msg => {
    if (msg.type() === 'error' && msg.text().includes('pieces pipeline failed')) errors.push(msg.text())
  })
  const frames = n => page.evaluate(async n => {
    for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame)
  }, n)
  const settle = async () => {
    await frames(4)
    await page.waitForFunction(() => {
      const e = globalThis.engine, s = e.world.stats
      // The fallback can be marked wanted while the room-light variant warms.
      // Comparing across that transition darkened the shop even without a hit.
      const shade = e.march.shadeDrawn
      return e.march.glassReady && shade.wanted && (!e.march.localLights.count || shade.localLights !== false) && !e.settling &&
        !s.wanted && !s.stale && !s.flying && s.ready && e.neighborhood?.ready
    }, null, { timeout: 180_000 })
    await frames(24)
  }
  const query = 'style=c&shopWindows=1&first=0&arrival=0&boards=0&street=0&people=0&sound=0&music=0&fire=0&rest=0'
  await page.goto(site.url + '/sf/index.html?' + query + (measure ? '' : '&quality=min&scale=1'))
  await page.waitForFunction(() => globalThis.engine?.seen?.whole && engine.ensurePlayFeatures && engine.realmControls, null, { timeout: 180_000 })
  await page.evaluate(async ({ measure, night }) => {
    const e = globalThis.engine
    if (e.menuPaused) document.querySelector('#realm .fold')?.click()
    await e.ensurePlayFeatures()
    e.off.add('people')
    if (measure) {
      globalThis.streamShop = e.walkIn.frame
      e.walkIn.frame = () => {}
    } else e.scale = 0.25
    e.realmControls.sky.set(night ? 'rain' : 'clear')
    e.hour = night ? 22 : 12.5
    e.rain = night ? 0.8 : 0
    e.fog = night ? 0.12 : 0
    e.fov = 58
    Object.assign(e.pose, { x: 52130, y: 30.2, z: 66362, yaw: 137.2 * Math.PI / 180, pitch: 2.5 * Math.PI / 180 })
  }, { measure, night })
  await page.addStyleTag({ content: 'body > :not(canvas) {visibility:hidden!important}' })
  await settle()
  if (measure) await measureShop(page)
  else {
    await page.evaluate(() => engine.scale = 1)
    await settle()
    await capture(page, frames, settle)
  }
  assert.deepEqual(errors, [])
  console.log('shop-windows: ok')
} finally {
  await browser.close()
  site.stop()
  release()
}
