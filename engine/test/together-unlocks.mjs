// What a player has earned is theirs in a shared city too (#2450): Ada earned the golden RPG in a city of her own and
// Bram did not. Both press the Rocket's key in the one city: she has the golden one and he the plain one, by the page
// and by the words on the screen. Hers breaks the street for both of them.
//
//   node test/together-unlocks.mjs [--out <dir>] [--built]
import { together } from './lib/together.mjs'
import { still } from './kit.mjs'

const GOLDEN = 'Golden RPG', PLAIN = 'Rocket'
const t = await together(['Ada', 'Bram'])
try {
  const { ada, bram } = t
  // (As her own city left it in her save, before she came.)
  await ada.page.evaluate((name) => {
    const kept = JSON.parse(localStorage.getItem('voxelwright.save') ?? '{"v":1,"records":{}}')
    ;(kept.records ??= {})['pref:vw.unlocks.v1'] = { at: Date.now() + 1000, value: JSON.stringify([name]) }
    localStorage.setItem('voxelwright.save', JSON.stringify(kept))
  }, GOLDEN)
  await ada.page.reload()
  await ada.page.waitForFunction(() => globalThis.engine?.lobby?.you && globalThis.engine.arrival?.state && globalThis.engine.arrival.state !== 'waiting' && globalThis.engine.seen?.near > 0 && !document.querySelector('#loading')?.checkVisibility(), null, { timeout: 180_000, polling: 250 })
  await still(ada.page, { limit: 120_000 })
  t.check(await bram.sees('Ada') && await ada.sees('Bram'), 'they are in the one city')

  /** The Rocket's key, and what is in hand by then: as the page has it, and as the screen says. */
  const eight = async (p) => {
    await p.press('Digit8')
    await t.wait(1500)
    return { tool: await p.eval((e) => e.tool), says: await p.page.evaluate(() => document.querySelector('.held .name')?.textContent ?? '') }
  }
  const has = ({ tool, says }, name) => tool === name && says.toLowerCase() === name.toLowerCase()
  const hers = await eight(ada), his = await eight(bram)
  t.check(has(hers, GOLDEN), `Ada, who earned it, holds the golden one (${JSON.stringify(hers)})`)
  t.check(has(his, PLAIN), `Bram, who did not, holds the plain one (${JSON.stringify(his)})`)
  await t.shots('held')
  const again = await eight(ada)
  t.check(has(again, PLAIN), `pressed again, Ada has the plain one (${JSON.stringify(again)})`)
  t.check(has(await eight(ada), GOLDEN), 'and again, the golden one')

  // The ground round her as each of them has it: which columns, one each 20 cm for 25 m about, have their cells
  // just under the top. (Nobody else is about: with no rocket fired not one of them changes. A road is hard, and its hole small.)
  const { yaw, x, z } = await ada.eval((e) => { e.pose.pitch = -0.3; return { yaw: e.pose.yaw, x: e.pose.x, z: e.pose.z } })
  const ACROSS = 250, STEP = 0.2
  const street = (p) => p.eval((e, x, z, n, step) => Array.from({ length: n * n }, (_, i) => {
    const at = [x + ((i % n) - n / 2) * step, z + (Math.floor(i / n) - n / 2) * step]
    return e.kind(at[0] * 10, e.ground(...at) * 10 - 2, at[1] * 10) !== 0
  }), x, z, ACROSS, STEP)
  const before = await Promise.all([ada, bram].map(street))
  // (The first click takes the mouse; the next one fires.)
  const { width, height } = ada.page.viewportSize()
  await ada.page.mouse.click(width / 2, height / 2)
  await t.wait(1000)
  await ada.eval((e, yaw) => { Object.assign(e.pose, { yaw, pitch: -0.3 }) }, yaw)
  await t.wait(400)
  await ada.page.mouse.click(width / 2, height / 2)
  await t.wait(4000)
  const after = await Promise.all([ada, bram].map(street))
  const [forHer, forHim] = after.map((now, p) => now.flatMap((solid, i) => (before[p][i] && !solid ? [i] : [])))
  const same = forHer.filter((i) => forHim.includes(i)).length
  t.check(forHer.length >= 2, `her rocket opened the street (${forHer.length} columns of ${before[0].filter(Boolean).length})`)
  t.check(forHer.length > 0 && same >= 0.9 * Math.max(forHer.length, forHim.length), `and it is open in the same place for Bram (${same} the same of his ${forHim.length})`)
  await t.shots('fired')
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 600)) }
await t.done()
