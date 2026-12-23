// What a player sees of a friend in a shared San Francisco (#2447): the body they chose, on the game people play
// (lib/together.mjs), with pictures from close by. The rules on their own are test/figure.mjs.
//
//   node test/together-figures.mjs [--out <dir>] [--built]
import { together } from './lib/together.mjs'

const WEARS = { Ada: 'resident-03-marina-runner', Bram: 'resident-07-haight-musician' }
const t = await together(['Ada', 'Bram'], { wears: WEARS })
try {
  const { ada, bram } = t
  /** How a page shows someone, by name. */
  const shown = (p, who) => p.eval((e, who) => { const o = e.folkHere().find((f) => f.name === who); return o ? JSON.parse(JSON.stringify(o)) : null }, who)
  const until = async (p, who, ok, ms = 20_000) => { let o; for (const end = Date.now() + ms; Date.now() < end; await t.wait(200)) { o = await shown(p, who); if (o && ok(o)) return o } return o }
  t.check(await ada.sees('Bram') && await bram.sees('Ada'), 'each has the other in their world')

  // ── Bodies ──
  await ada.lookAt('Bram'); await bram.lookAt('Ada')
  for (const [p, who] of [[ada, 'Bram'], [bram, 'Ada']]) {
    const o = await until(p, who, (o) => o.wears === WEARS[who])
    t.check(o?.skin === WEARS[who] && o.wears === WEARS[who], `${p.name} sees ${who} in the body ${who} chose (${o?.wears}, not ${o?.wears === WEARS[who] ? 'the default' : WEARS[who]})`)
    const own = await p.eval((e) => e.avatar.status().playerAvatar)
    t.check(own === WEARS[p.name], `${p.name}'s own figure wears it too (${own})`)
  }
  await t.wait(1500)
  await t.shots('bodies')
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 600)) }
await t.done()
