// Page-level regression check for B1 (#255): on the phone tier, a blast hole in a building wall must survive
// > 550 subsequent edits AND full column eviction + rebuild (moving away and back), and `world.done().length`
// must keep increasing so lettering boards (`boards.ts:711/800`) continue updating.
//
//   node test/phone-edits-persist.mjs
import { start } from './kit.mjs'

const { city, check, failures, finish } = await start()
const WALLS = [8, 9, 10]
try {
  const page = await city('scale=1&fire=0', { size: [440, 755], dpr: 2, phone: true })
  const made = () =>
    page.waitForFunction(
      () => globalThis.engine.world.stats.wanted === 0 && globalThis.engine.world.stats.stale === 0 && globalThis.engine.world.stats.ready > 0,
      null,
      { timeout: 120_000 },
    )
  await made()

  const tier = await page.evaluate(() => globalThis.engine.tiles.device)
  check(tier === 'phone', `page booted in phone tier (${tier})`)

  // Stand in the street and face a solid wall within 25 m.
  await page.evaluate(() => { const p = globalThis.engine.pose; p.y -= 10.2; p.yaw = 0; p.pitch = 0.12 })
  await page.waitForTimeout(300)
  await made()

  const target = await page.evaluate(async (walls) => {
    const e = globalThis.engine
    for (let pitch = 0.05; pitch < 0.7; pitch += 0.05) {
      for (let yaw = -1.2; yaw < 1.2; yaw += 0.08) {
        e.pose.yaw = yaw; e.pose.pitch = pitch
        const hit = await e.pick(0, 0)
        if (hit && walls.includes(hit.material) && hit.t > 20 && hit.t < 240) {
          return { yaw, pitch, t: hit.t, material: hit.material, at: [e.pose.x, e.pose.y, e.pose.z] }
        }
      }
    }
    return null
  }, WALLS)
  check(!!target, `found a wall to blast (${target ? `material ${target.material} at ${target.t.toFixed(1)} cells` : 'none'})`)

  if (target) {
    // Blast a hole into the wall and wait for sectors & settling.
    await page.evaluate(() => globalThis.engine.blast(10))
    await page.waitForFunction(
      () => {
        const e = globalThis.engine
        return e.world.stats.wanted === 0 && e.world.stats.stale === 0 && !e.settling && e.dropping === 0
      },
      null,
      { timeout: 45_000 },
    )
    await page.waitForTimeout(300)
    const afterBlast = await page.evaluate(() => globalThis.engine.pick(0, 0))
    check(!afterBlast || afterBlast.t > target.t + 3,
      `blast opened a hole in the wall (was ${target.t.toFixed(1)}, now ${afterBlast ? afterBlast.t.toFixed(1) : 'sky'})`)

    // Push 560 distant edits (> old 500 phone cap) so any edit-pruning code would drop the original blast.
    const editsAfter = await page.evaluate(() => {
      const e = globalThis.engine
      const y = Math.round(e.ground(500, 900) * 10) + 20
      for (let i = 0; i < 560; i++) {
        e.set([5000 + i * 4, y, 9000], 1, 8)
      }
      return e.world.done().length
    })
    check(editsAfter >= 560, `edit history kept all edits without truncation at 500 (${editsAfter} edits; boards.ts done() advances)`)

    // Teleport 200 m away so the phone's 8x8x8 sector box (128 m wide) completely evicts the blasted column, then return to rebuild it.
    await page.evaluate(() => { globalThis.engine.pose.x += 200 })
    await page.waitForTimeout(300)
    await made()

    await page.evaluate((t) => {
      const p = globalThis.engine.pose
      p.x = t.at[0]; p.y = t.at[1]; p.z = t.at[2]; p.yaw = t.yaw; p.pitch = t.pitch
    }, target)
    await page.waitForTimeout(300)
    await made()
    await page.waitForTimeout(300)

    const afterRebuild = await page.evaluate(() => globalThis.engine.pick(0, 0))
    check(!afterRebuild || afterRebuild.t > target.t + 3,
      `B1: blast hole persists after >550 edits and column eviction/rebuild (original wall ${target.t.toFixed(1)}, after rebuild ${afterRebuild ? afterRebuild.t.toFixed(1) : 'sky'})`)
  }
} catch (e) {
  failures.push(String(e))
}
await finish('phone-edits-persist')
