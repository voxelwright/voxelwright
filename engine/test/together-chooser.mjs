// The body a player wears in a shared San Francisco (#2447): the one last picked is on as they arrive, and one picked in
// Settings while they play is the one drawn, on their own page and on a friend's, with no page load and their feet where
// they were.
//
//   node test/together-chooser.mjs [--out <dir>] [--spot x,z] [--built]
import { together } from './lib/together.mjs'

const FIRST = 'resident-03-marina-runner', PICKED = 'resident-15-muni-commuter'
const t = await together(['Ada', 'Bram'], { wears: { Ada: FIRST } })
try {
  const { ada, bram } = t
  const drawn = () => ada.eval((e) => e.avatar.status()?.playerAvatar ?? null)
  const wears = (slug) => ada.page.waitForFunction((slug) => globalThis.engine.avatar.status()?.playerAvatar === slug, slug, { timeout: 60_000, polling: 200 }).then(() => true, () => false)
  t.check(await wears(FIRST), `Ada arrives in what she wore last (${await drawn()})`)
  await ada.page.evaluate(() => { globalThis.sameVisit = true })
  await bram.lookAt('Ada')
  /** What Bram's page draws Ada in. */
  const seen = (slug) => bram.page.waitForFunction((slug) => globalThis.engine.folkHere().find((o) => o.name === 'Ada')?.wears === slug, slug, { timeout: 30_000, polling: 200 }).then(() => true, () => false)
  const drawnBy = () => bram.eval((e) => JSON.stringify({ ada: e.folkHere().map((o) => [o.name, o.skin, o.wears]), own: e.avatar.status()?.playerAvatar, error: e.avatar.status()?.lastError }))
  t.check(await seen(FIRST), `and Bram sees her in it (${await drawnBy()})`)
  await t.shots('chooser-before')
  const from = (await ada.feet()).at

  await ada.press('Escape')
  await ada.page.locator('#esc-tab-comfort').click()
  await ada.page.waitForFunction(() => { const i = document.querySelector('#realm-sky .face-glass img'); return i && !i.hidden && i.complete && i.naturalWidth === 240 })
  t.check((await ada.page.locator('#realm-sky .face-says b').innerText()) === 'Marina runner', 'Settings shows the one worn')
  t.check(!await ada.page.locator('#lobby-tag').isVisible(), "the server's tag does not stand on the words of Settings")
  await t.wait(3000)   // (The console's metal and glass are drawn by the GPU, some frames after its words.)
  await t.shots('chooser-settings')
  // Quickly past everyone between: what is drawn is the one stopped at.
  await ada.page.locator('#realm-sky .face-glass').focus()
  await ada.press('End')
  for (const key of ['ArrowRight', 'ArrowLeft']) await ada.press(key)
  const pressed = Date.now()
  t.check(await wears(PICKED), `what is picked in Settings is what is drawn (${await drawn()}, ${((Date.now() - pressed) / 1000).toFixed(1)} s)`)
  await t.wait(1500)
  t.check(await drawn() === PICKED, 'and it stays: nobody passed on the way is put on after it')
  t.check(await seen(PICKED), `Bram sees her change (${await drawnBy()})`)
  await t.shots('chooser-picked')
  await ada.press('Escape')
  await t.wait(3000)
  const feet = (await ada.feet())?.at
  t.check(await ada.page.evaluate(() => globalThis.sameVisit === true) && !!feet && Math.hypot(feet[0] - from[0], feet[2] - from[2]) < 5, 'with no page load, and Ada where she was')
  await t.shots('chooser-after')
  await ada.hold('KeyW', 900)
  await t.wait(400)
  const on = (await ada.feet())?.at
  t.check(!!on && Math.hypot(on[0] - feet[0], on[2] - feet[2]) > 5, 'the new body walks')
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 600)) }
await t.done()
