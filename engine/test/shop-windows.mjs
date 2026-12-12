// #1443. Columbus at the delivery deli, over the same released SF tiles.
// node engine/test/shop-windows.mjs [--code PATH/engine] [--out DIR] [--walk] [--night]
// node engine/test/shop-windows.mjs --measure [--phone]  (performance host only)
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, CHROME, film, has, here, launchChrome, turn } from './kit.mjs'
import { overlay } from './sf-overlay.mjs'
import { decodePng } from './sf-towers.mjs'
import { rawShopToMeta } from '../page/delivery.ts'

const out = resolve(arg('out', '/tmp/shop-windows'))
const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST || join(here, 'dist-sf')))
const places = JSON.parse(readFileSync(join(dist, 'bay/places.json')))
const shop = rawShopToMeta(places.shops.find(s => s.n === 'Molinari Delicatessen'), places)
const measure = has('measure'), phone = has('phone'), walk = has('walk'), night = has('night')

// A stationary camera, 120 frame intervals before, through and after one room.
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
      if (!room.placementFor(id) || room.isWalkInReady(id) || edits.length !== 1) throw Error('Expected one unfurnished shell')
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
function changedOutside(before, after, checkBottle = false) {
  const { w, h, data: a } = decodePng(before), { data: b } = decodePng(after)
  let changed = 0, total = 0, local = 0
  for (let y = Math.floor(h * 0.31); y < h * 0.71; y++) {
    for (let x = Math.floor(w * 0.30); x < w * 0.70; x++) {
      const i = (y * w + x) * 4
      const different = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i+1] - b[i+1]), Math.abs(a[i+2] - b[i+2])) > 32
      if (Math.hypot(x - w / 2, y - h / 2) < h * 0.14) {
        if (different) local++
        continue
      }
      if (different) changed++
      total++
    }
  }
  console.log('Outside impact:', changed, '/', total, (100 * changed / total).toFixed(2) + '%')
  // Even the 10 cm neck projects to over 1/50 of the frame height at 4.3 m.
  if (checkBottle) assert.ok(local >= (h / 50) ** 2, 'breaking the bottle left no visible gap')
  assert.ok(changed / total < 0.05, 'a glass hit changed the shop outside the impact')
}

// Sample patches on the shoulders, above the paper bands. Under either
// daylight or warm shop lighting the green bottle must be greener than
// both neighbours. The second sky reflection reversed that relationship.
function checkPigment(window) {
  const { w, h, data } = decodePng(window)
  const green = u => {
    let sum = 0, count = 0
    for (let y = Math.round(h * 0.47); y < h * 0.485; y++) {
      for (let x = Math.round(w * (u - 0.006)); x < w * (u + 0.006); x++) {
        const i = (y * w + x) * 4
        sum += data[i+1] - data[i]
        count++
      }
    }
    return sum / count
  }
  assert.ok(green(0.5) > Math.max(green(0.444), green(0.55)) + 16, 'bottle pigments did not survive the glass')
}

async function capture(page, frames, settle) {
  mkdirSync(out, { recursive: true })
  const shot = name => page.screenshot({ path: join(out, name + '.png'), timeout: 120_000 })
  await shot('anchor')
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
    return [1.5, 1.9, 2.3].map(x => e.kind(
      (r.doorX - x * r.nz - 0.5 * r.nx) * 10, r.floorYCells + 16, (r.doorZ + x * r.nx - 0.5 * r.nz) * 10))
  }, shop.id)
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
    // Smoke and the impact flash change the lighting across the entire frame.
    // Keep them in the movie, compare the cells once the flash has passed.
    await frames(48)
    await settle()
    return pick
  }
  const act = async () => {
    await approach(1.85, 3.8, walk ? 24 : 1)
    await settle()
    const full = await stock()
    const window = await shot('window')
    const pane = await hit()
    const chipped = await shot('pane')
    changedOutside(window, chipped)
    assert.equal(pane?.material, 11, 'first hit must pick glass')
    assert.ok(full?.every(kind => (kind & 15) === 11 && (kind >> 8) >= 16), 'missing glass stock')
    assert.deepEqual(await stock(), full, 'the glass chip also broke a bottle')
    const bottle = await hit()
    const broken = await shot('broken')
    changedOutside(window, broken, true)
    assert.equal(bottle?.material, 11, 'second hit must pick the bottle')
    assert.equal(bottle?.colour, full[1] >> 8, 'picked something other than the label')
    assert.ok(bottle.t > pane.t, 'the bottle must be behind the glass')
    const remaining = [full[0], 0, full[2]]
    assert.deepEqual(await stock(), remaining, 'only the targeted bottle should break')
    checkPigment(window)
    if (!walk) return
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
    await shot('inside')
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
    await shot('shelves')
    assert.deepEqual(await stock(), remaining, 'entering the deli replaced the window')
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
  const errors = []
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message) })
  const frames = n => page.evaluate(async n => {
    for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame)
  }, n)
  const settle = async () => {
    await frames(4)
    await page.waitForFunction(() => {
      const e = globalThis.engine, s = e.world.stats
      return e.march.glassReady && e.march.shadeDrawn.wanted && !e.settling &&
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
