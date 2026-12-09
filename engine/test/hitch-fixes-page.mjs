// Browser regression tests for #255 hitch-branch review findings (#1, #2, #3, #4).
// Uses engine/test/kit.mjs against the real WebGPU page in Chrome, nothing stubbed.
//
//   node engine/test/hitch-fixes-page.mjs [--dist /tmp/vw-hitch2-dist]
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { arg, here, shotBuffer, start, still } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const dist = arg('dist', '') || join('/tmp', 'vw-hitch-fixes-page-dist')
if (!arg('dist', '') || !existsSync(join(dist, 'index.html'))) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--fast', '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}

const { browser, city, check, failures, finish } = await start()
let sfSite = null

try {
  // ── 1, 3, 4 on the city page (real mover worker + world + WASM core) ──
  console.log('1/3/4. Reset atomicity, reentry during tail, and KeyB blocking on city page')
  const page = await city('fire=0&people=0', { size: [1280, 720], dpr: 1 })
  await still(page)

  // Finding #1: `engine.set()` right after `engine.reset()` begins (between frame 0 mover forget and frame 1 world swap)
  // must NOT leave an invisible crater in mover that bodies fall into while world/core think the ground is intact.
  const f1 = await page.evaluate(async () => {
    const e = globalThis.engine
    const x = 760, z = 4074
    const g0 = Math.round(e.ground(x / 10, z / 10) * 10)
    // Start reset (synchronously runs frame 0), then immediately carve a 1.6 m radius crater at street level!
    const p = e.reset()
    e.strike([x, g0 - 2, z], 16, false)
    e.set([x + 30, g0 + 4, z], 8, 8)
    await p
    // Wait a couple frames for mover/world to settle.
    for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r))
    const editsAfter = e.world.done().length
    // Spawn a car directly over [x, z] and let it settle on the mover's ground.
    const thing = await e.alive.spawn(e.car([x - 21, g0 + 6, z - 9]))
    const until = performance.now() + 10_000
    while (performance.now() < until) {
      if (e.bodies === 0 && e.alive.where(thing)) break
      await new Promise((r) => setTimeout(r, 80))
    }
    const w = e.alive.where(thing)
    const carY = w ? w.at[1] : -999
    // Car center of mass stands ~5 cells above ground g0 (chassis half-height). If mover has an invisible 16-cell crater,
    // car falls well below g0 (e.g. g0 - 8 or deeper).
    e.alive.vanish(thing)
    return { g0, carY, dropBelowGround: g0 - carY, editsAfter }
  })
  check(
    f1.editsAfter === 0 && f1.carY > f1.g0 + 2,
    `Finding #1: edit during reset frame 0 leaves no invisible mover crater (ground=${f1.g0}, carY=${f1.carY.toFixed(1)}, edits=${f1.editsAfter})`,
  )

  // Finding #3: A second `reset()` called during the post-teardown tail (`resetInProgress === false`, `resettingNow` still set)
  // after a new edit is made must actually clear that new edit (never falsely return the first promise and leave edits behind).
  const f3 = await page.evaluate(async () => {
    const e = globalThis.engine
    const x = 780, z = 4074
    const g0 = Math.round(e.ground(x / 10, z / 10) * 10)
    let firstDone = false
    const p1 = e.reset().then(() => { firstDone = true })
    // Advance until teardown finished (4 frames -> pose reset, resetInProgress = false) while p1 is still in its tail!
    let editApplied = false
    let p2 = null
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => requestAnimationFrame(r))
      if (firstDone) break
      // Try applying an edit; once teardown ends (resetInProgress = false), engine.set() will take effect.
      e.set([x, g0 + 4, z], 6, 8)
      if (e.world.done().length > 0 && !firstDone) {
        editApplied = true
        p2 = e.reset()
        break
      }
    }
    await (p2 ?? p1)
    for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r))
    return { editApplied, editsAfterSecondReset: e.world.done().length, samePromise: p2 === p1 }
  })
  check(
    f3.editApplied && f3.editsAfterSecondReset === 0,
    `Finding #3: second reset during reset tail clears new edit instead of returning stale promise (editApplied=${f3.editApplied}, editsAfter=${f3.editsAfterSecondReset}, samePromise=${f3.samePromise})`,
  )

  // Finding #4: KeyB during frames 0-3 of reset must NOT spawn a walking body at the old spot.
  const f4 = await page.evaluate(async () => {
    const e = globalThis.engine
    if (e.me.on) e.me.walk(false)
    // Move far away from began pose.
    e.pose.x += 40
    e.pose.z += 40
    const farX = e.pose.x
    const p = e.reset()
    // Dispatch KeyB immediately on frame 0/1 (during reset teardown frames 0-3).
    await new Promise((r) => requestAnimationFrame(r))
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyB', bubbles: true }))
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyB', bubbles: true }))
    const walkedMidReset = e.me.on
    await p
    return { walkedMidReset, finalWalk: e.me.on, returnedToBegan: Math.abs(e.pose.x - farX) > 20 }
  })
  check(
    !f4.walkedMidReset && !f4.finalWalk && f4.returnedToBegan,
    `Finding #4: KeyB during reset frames 0-3 does not spawn a body at the old spot (walkedMidReset=${f4.walkedMidReset}, finalWalk=${f4.finalWalk}, returnedToBegan=${f4.returnedToBegan})`,
  )

  // Post-reset settled state check (#255): once reset() settles, no 'resetting' mode remains on the input stack,
  // 'moving' is live again, me.frame() advances, and Space opens the parachute canopy in the air.
  const fResetSettled = await page.evaluate(async () => {
    const e = globalThis.engine
    await e.reset()
    const resettingLive = e.input.live('resetting')
    const inputTop = e.input.top
    const movingLive = e.input.live('moving')
    e.me.walk(false)
    e.pose.y += 80
    e.me.walk(true)
    const deadline = performance.now() + 8000
    while (performance.now() < deadline && !(e.me.aloft && e.me.feet)) {
      await new Promise((r) => setTimeout(r, 50))
    }
    const aloftBefore = e.me.aloft
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true }))
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', bubbles: true }))
    await new Promise((r) => setTimeout(r, 300))
    const canopyAfter = e.me.canopy
    e.me.walk(false)
    return { resettingLive, inputTop, movingLive, aloftBefore, canopyAfter }
  })
  check(
    !fResetSettled.resettingLive && fResetSettled.inputTop !== 'resetting' && fResetSettled.movingLive && fResetSettled.aloftBefore && fResetSettled.canopyAfter,
    `Post-reset settled: no 'resetting' mode remains, movement is live, and Space opens the canopy (${JSON.stringify(fResetSettled)})`,
  )
  await page.close()

  // ── 2. SF realm lettering board far picture after blast + move away + reset ──
  console.log('2. SF lettering board far picture repainted on reset')
  sfSite = await plain(dist)
  const sfPage = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
  await sfPage.goto(`${sfSite.url}/sf/index.html?boards=1&fire=0&people=0&scale=1&rest=0`, { waitUntil: 'domcontentloaded' })
  await sfPage.waitForFunction(() => globalThis.engine?.seen?.near > 0 && globalThis.engine?.boards?.records?.length > 0, null, { timeout: 60_000 })

  const park = await sfPage.evaluate(() => {
    const e = globalThis.engine
    e.first?.engage?.()
    e.hour = 12
    const parkPose = { x: e.pose.x, y: e.pose.y, z: e.pose.z }
    const board = e.boards.records.find((r) => r.type === 'lettering' && e.boards.faced(r.id)) ?? e.boards.records.find((r) => r.type === 'lettering')
    return { parkPose, id: board?.id ?? null }
  })
  const boardId = park.id
  check(!!boardId, `found SF lettering board (${boardId})`)

  // Position camera at the park (unobstructed line of sight, > 1 km away so boards.faced(id) === true) zoomed onto the board.
  const setupFarView = async (id) => {
    return sfPage.evaluate(async ({ id: bid, p }) => {
      const e = globalThis.engine, b = e.boards
      const l = b.letters(bid)
      e.pose.x = p.x; e.pose.y = p.y; e.pose.z = p.z
      const dx = l.middle[0] - p.x * 10, dy = l.middle[1] - p.y * 10, dz = l.middle[2] - p.z * 10
      e.pose.yaw = Math.atan2(dx, -dz)
      e.pose.pitch = Math.atan2(dy, Math.hypot(dx, dz))
      e.fov = 0.22
      e.hour = 12
      e.scale = 1
      for (let i = 0; i < 15; i++) await new Promise((r) => requestAnimationFrame(r))
      return { faced: b.faced(bid), where: b.where(bid) }
    }, { id, p: park.parkPose })
  }

  const countBright = async (where) => {
    const buf = await shotBuffer(sfPage, { requireCanvas: true })
    return sfPage.evaluate(async ({ b64, w }) => {
      const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob())
      const c = new OffscreenCanvas(bmp.width, bmp.height)
      const g = c.getContext('2d')
      g.drawImage(bmp, 0, 0)
      const data = g.getImageData(0, 0, bmp.width, bmp.height).data
      const x0 = Math.max(0, Math.floor(w.x - w.wide / 2))
      const x1 = Math.min(bmp.width - 1, Math.ceil(w.x + w.wide / 2))
      const y0 = Math.max(0, Math.floor(w.y - w.high / 2))
      const y1 = Math.min(bmp.height - 1, Math.ceil(w.y + w.high / 2))
      let bright = 0, dark = 0, total = 0
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const i = (y * bmp.width + x) * 4
          const r = data[i], gr = data[i + 1], b = data[i + 2]
          const lum = 0.299 * r + 0.587 * gr + 0.114 * b
          total++
          // Board panel is very dark (~20), lamp letters are bright (~198+). Distinguish panel+letter vs blue sky!
          if (lum < 75) dark++
          else if (r > 155 && gr > 155 && b > 140 && Math.abs(r - b) < 40) bright++
        }
      }
      return { bright, dark, total, boardPixels: bright + dark }
    }, { b64: buf.toString('base64'), w: where })
  }

  const beforeView = await setupFarView(boardId)
  check(beforeView.faced && !!beforeView.where, `far camera renders lettering board as far face (faced=${beforeView.faced})`)
  const intact = await countBright(beforeView.where)

  // Blast/wipe the lettering board cells, wait for stale detection, then return to park so paintFar(s, true) paints the damaged board and clears s.stale!
  await sfPage.evaluate(async (id) => {
    const e = globalThis.engine, b = e.boards
    const laid = b.letters(id)
    // Move briefly beside the board so sectors are loaded, wipe all letters, and wait for stale flag.
    e.pose.x = (laid.middle[0] + laid.normal[0] * 300) / 10
    e.pose.y = laid.middle[1] / 10
    e.pose.z = (laid.middle[2] + laid.normal[2] * 300) / 10
    for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r))
    for (const m of laid.middles) {
      e.set([Math.round(m.at[0]), Math.round(m.at[1]), Math.round(m.at[2])], Math.ceil(Math.max(m.wide, laid.cap) * 0.9), 0)
    }
    await new Promise((r) => setTimeout(r, 800))
  }, boardId)

  // Move back to park so faced === true and paintFar(s, true) paints the damaged board and clears s.stale!
  const damagedView = await setupFarView(boardId)
  await sfPage.waitForTimeout(400)
  const damaged = await countBright(damagedView.where)
  check(
    damaged.boardPixels < intact.boardPixels * 0.45,
    `damaged lettering board shows missing letters from afar (intact=${intact.boardPixels} px [dark=${intact.dark}, bright=${intact.bright}], damaged=${damaged.boardPixels} px)`,
  )

  // Now reset the world and look from the exact same far camera!
  await sfPage.evaluate(async () => {
    await globalThis.engine.reset()
    for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r))
  })
  const afterView = await setupFarView(boardId)
  const restored = await countBright(afterView.where)
  check(
    restored.boardPixels >= intact.boardPixels * 0.85,
    `Finding #2: reset repaints lettering board far picture from shape.runs (intact=${intact.boardPixels}, damaged=${damaged.boardPixels}, restored=${restored.boardPixels})`,
  )

  await sfPage.close()
} catch (e) {
  console.error('  EXCEPTION:', e?.stack ?? e)
  failures.push(`exception: ${e instanceof Error ? e.message : String(e)}`)
} finally {
  sfSite?.stop()
  await finish('hitch-fixes-page')
}
