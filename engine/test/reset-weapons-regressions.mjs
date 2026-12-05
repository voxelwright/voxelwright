// Real-browser scenario regression check for Lane G's main.ts wiring (#411 item 8, #412 items 1-4):
//   1. Reset discards an active stunt combo instead of banking it into records (#411 item 8)
//   2. Reset clears grapple cables, in-flight rockets, and in-flight fireballs so nothing lands after Reset (#412 items 1-2)
//   3. IDDQD's golden shield (`eggs.shielded()`) blocks strike, ignite, shoot, and combat weapons (#412 item 3)
//   4. Shared world (`?shared=1`) shows a warm one-time notice when picking/using local-only weapons (#412 item 4)
//
//   node engine/test/reset-weapons-regressions.mjs
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve, start, still } from './kit.mjs'

const { city, page: openPage, check, failures, finish } = await start()
let soloPage = null
try {
  console.log('1. Reset discards active stunt combo without banking (#411 item 8)')
  const page = soloPage = await city('scale=0.5&fire=0&people=0&living=finecar', { size: [960, 540], dpr: 1 })
  await still(page)
  await page.waitForFunction(
    () => globalThis.engine?.stunts && globalThis.engine?.combat && globalThis.engine?.magic && globalThis.engine.alive.things.length === 1 && globalThis.engine.alive.where(globalThis.engine.alive.things[0]),
    null,
    { timeout: 45_000 },
  )

  const stuntBefore = await page.evaluate(() => {
    const e = globalThis.engine
    globalThis.engine.save.prefs.removeItem('voxelwright.stunts.v1')
    e.alive.mount(e.alive.things[0])
    return true
  })
  await page.waitForFunction(() => !!globalThis.engine.alive.riding, null, { timeout: 10_000 })
  await page.waitForTimeout(200)
  const stuntActive = await page.evaluate(() => {
    const e = globalThis.engine
    e.stunts.nearMiss({ kmh: 120, clearance: 0.8 })
    return { phase: e.stunts.state.phase, score: e.stunts.state.score, banked: e.stunts.records.totalBanked }
  })
  check(stuntBefore && stuntActive.phase === 'active' && stuntActive.score > 0 && stuntActive.banked === 0, `active stunt combo before Reset (phase=${stuntActive.phase}, score=${stuntActive.score}, banked=${stuntActive.banked})`)

  await page.evaluate(() => globalThis.engine.reset())
  await page.waitForTimeout(300)
  const stuntAfter = await page.evaluate(() => ({
    phase: globalThis.engine.stunts.state.phase,
    banked: globalThis.engine.stunts.records.totalBanked,
  }))
  check(stuntAfter.phase === 'idle' && stuntAfter.banked === 0, `Reset discards live stunt combo without banking (phase=${stuntAfter.phase}, banked=${stuntAfter.banked})`)

  console.log('2. Reset clears grapple cables, in-flight rockets, and in-flight fireballs (#412 items 1-2)')
  await still(page)
  const armed = await page.evaluate(() => {
    const e = globalThis.engine
    const v = e.view()
    e.combat.select('grapple')
    const a1 = e.combat.grappleClick(v.eye, [0, -1, 0.2])
    const a2 = e.combat.grappleClick(v.eye, [0.4, -1, 0.2])
    e.combat.select('rocket')
    // Aim upward at the open sky so the rocket stays in flight for 6 s (never detonates before Reset runs).
    e.combat.fireRocket(v.eye, [0, 0.9, -0.4])
    // Cast Great Fireball at a distant point (~1100 cells away -> ~2.6 s flight) that always calls strike on arrival.
    const farPt = [v.eye[0], v.eye[1] + 5, v.eye[2] - 1100]
    const spellErr = e.spell('great fireball', { how: 'point', at: farPt })
    return {
      a1,
      a2,
      cables: e.combat.state().grapple.cables,
      inFlight: e.combat.state().rocket.inFlight,
      flying: e.magic.flying,
      spellErr,
      asks: e.fell.asks,
    }
  })
  check(
    armed.a1 === 'anchored' && armed.a2 === 'linked' && armed.cables === 1 && armed.inFlight === 1 && armed.flying === 1 && armed.spellErr === null,
    `armed before Reset (cables=${armed.cables}, rockets=${armed.inFlight}, fireballs=${armed.flying})`,
  )

  await page.evaluate(() => globalThis.engine.reset())
  const cleared = await page.evaluate(() => ({
    cables: globalThis.engine.combat.state().grapple.cables,
    inFlight: globalThis.engine.combat.state().rocket.inFlight,
    flying: globalThis.engine.magic.flying,
    asks: globalThis.engine.fell.asks,
  }))
  check(
    cleared.cables === 0 && cleared.inFlight === 0 && cleared.flying === 0,
    `Reset clears grapple cables, rockets, and fireballs immediately (cables=${cleared.cables}, rockets=${cleared.inFlight}, fireballs=${cleared.flying})`,
  )
  // Wait past the fireball's ~2.6 s arrival window to prove nothing detonates on the fresh world.
  await page.waitForTimeout(3000)
  const asksAfterWait = await page.evaluate(() => globalThis.engine.fell.asks)
  check(asksAfterWait === cleared.asks, `no cleared rocket or fireball landed after Reset (asks ${cleared.asks} -> ${asksAfterWait})`)

  console.log('3. IDDQD golden shield blocks strike, ignite, shoot, and weapons (#412 item 3)')
  const shieldRes = await page.evaluate(async () => {
    const e = globalThis.engine
    let on = true
    e.eggs = { shielded: () => on }
    const asks0 = e.fell.asks
    const bodies0 = e.bodies
    const burning0 = e.burning
    const v = e.view()
    e.strike([Math.round(v.eye[0]), Math.round(v.eye[1] - 5), Math.round(v.eye[2] - 20)], 10, true)
    e.shoot()
    await e.ignite(4)
    e.combat.select('rifle')
    e.combat.fireRifle(v.eye, v.forward)
    const noticeText = document.querySelector('#notices')?.textContent ?? ''
    const blocked = { asks: e.fell.asks, bodies: e.bodies, burning: e.burning, noticeText }

    // Turning shield off lets strike through again.
    on = false
    e.strike([Math.round(v.eye[0]), Math.round(v.eye[1] - 5), Math.round(v.eye[2] - 20)], 8, false)
    const afterOff = e.fell.asks
    delete e.eggs
    return { asks0, bodies0, burning0, blocked, afterOff }
  })
  check(
    shieldRes.blocked.asks === shieldRes.asks0 && shieldRes.blocked.bodies === shieldRes.bodies0 && shieldRes.blocked.burning === shieldRes.burning0,
    `IDDQD shield blocks strike/shoot/ignite/rifle (asks ${shieldRes.asks0}->${shieldRes.blocked.asks}, bodies ${shieldRes.bodies0}->${shieldRes.blocked.bodies})`,
  )
  check(/IDDQD/i.test(shieldRes.blocked.noticeText), `IDDQD shield shows warm notice ("${shieldRes.blocked.noticeText.trim()}")`)
  check(shieldRes.afterOff > shieldRes.asks0, `dropping IDDQD shield lets strike through again (asks ${shieldRes.asks0}->${shieldRes.afterOff})`)
} catch (e) {
  failures.push(String(e))
} finally {
  await soloPage?.context().close().catch(() => {})
}

console.log('4. Shared world shows a warm one-time notice for local-only weapons (#412 item 4)')
const worldFile = join(tmpdir(), `engine-shared-weapons-${process.pid}.log`)
let sharedServer = null
let sharedPage = null
try {
  sharedServer = await serve('/dev/null', ['--world', worldFile])
  sharedPage = await openPage({ size: [640, 360], dpr: 1 })
  await sharedPage.goto(`${sharedServer.url}/city?fly=0&shared=1&fire=0&scale=0.5`)
  await sharedPage.waitForFunction(() => globalThis.engine?.combat, null, { timeout: 60_000 })
  await still(sharedPage)

  const noticeAfterRifle = await sharedPage.evaluate(() => {
    const e = globalThis.engine
    // Pick Rifle (index 8: after 7 tools + Lightsaber) in a shared world.
    e.pickTool(8)
    const text1 = document.querySelector('#notices')?.textContent?.trim() ?? ''
    // Clear notices and pick Grapple (index 11) -> should say it only once, not spam on every switch.
    const box = document.querySelector('#notices')
    if (box) box.textContent = ''
    e.pickTool(11)
    const text2 = document.querySelector('#notices')?.textContent?.trim() ?? ''
    return { text1, text2 }
  })
  check(/only a look|keeps its own shape/i.test(noticeAfterRifle.text1), `shared world explains local-only weapon warmly ("${noticeAfterRifle.text1}")`)
  check(noticeAfterRifle.text2 === '', `shared-world notice is shown once, not repeated on every weapon switch (second="${noticeAfterRifle.text2}")`)
} catch (e) {
  failures.push(`shared weapon check: ${e}`)
} finally {
  await sharedPage?.context().close().catch(() => {})
  try { sharedServer?.stop() } catch {}
  rmSync(worldFile, { force: true })
  rmSync(`${worldFile}.people.json`, { force: true })
}

await finish('reset-weapons-regressions')
