// What a player sees of a friend in a shared San Francisco (#2447): the body they chose, and what they do with it (a
// weapon drawn, aimed and fired, reloading, crouching, a jump, the blade), on the game people play (lib/together.mjs),
// with pictures from close by. The rules on their own are test/figure.mjs.
//
//   node test/together-figures.mjs [--out <dir>] [--built]
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { together } from './lib/together.mjs'

const WEARS = { Ada: 'resident-03-marina-runner', Bram: 'resident-07-haight-musician' }
const o = process.argv.indexOf('--out'), out = o < 0 ? join(homedir(), '.village', 'engine', 'together') : resolve(process.argv[o + 1])
const t = await together(['Ada', 'Bram'], { wears: WEARS, out, size: [1280, 720] })
try {
  const { ada, bram } = t
  /** How a page shows someone, by name. */
  const shown = (p, who) => p.eval((e, who) => { const o = e.folkHere().find((f) => f.name === who); return o ? JSON.parse(JSON.stringify(o)) : null }, who)
  const until = async (p, who, ok, ms = 20_000) => { let o; for (const end = Date.now() + ms; Date.now() < end; await t.wait(200)) { o = await shown(p, who); if (o && ok(o)) return o } return o }
  t.check(await ada.sees('Bram') && await bram.sees('Ada'), 'each has the other in their world')
  // Bodies and weapons come after the first picture: on a busy machine a good while after.
  for (const p of [ada, bram]) await p.page.waitForFunction(() => globalThis.engine.combat && globalThis.engine.avatar?.status().playerAvatar, null, { timeout: 150_000, polling: 500 }).catch(() => t.check(false, `${p.name}'s page has its bodies and weapons within 150 s`))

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

  // ── What Ada does, by her own keys and mouse, as Bram's page draws her ──
  const { page } = ada, mid = [480, 270]
  /** Bram's page notes what it draws of Ada in every one of its frames, so that nothing short is missed. */
  await bram.eval((e) => {
    const seen = globalThis.__seen = { rows: [] }
    const look = () => { const o = e.folkHere().find((f) => f.name === 'Ada'); if (o) seen.rows.push({ t: performance.now(), holds: o.holds, aims: o.aims, pitch: o.pitch, shot: o.played.shot, swing: o.played.swing, reload: o.played.reload, ...o.doing, tracers: e.combat?.state().rifle.tracers ?? 0 }); requestAnimationFrame(look) }
    look()
  })
  /** Does `what`, and answers what Bram's page drew of her from then until `ok` of it. (A machine with other work draws seconds late: it is waited for, not timed.) */
  const during = async (what, ok, ms = 20_000) => {
    const from = await bram.eval(() => performance.now())
    await what()
    for (const end = Date.now() + ms; ; await t.wait(100)) {
      const rows = await bram.eval((_, from) => globalThis.__seen.rows.filter((r) => r.t >= from), from)
      if (Date.now() > end || (rows.length && ok(rows))) return rows
    }
  }
  const some = (rows, k) => rows.some((r) => r[k])
  const last = (rows) => rows.at(-1) ?? {}
  /** Bram's own look at her, through his eyes: read off the GPU, for what the window shows may be a second old on a busy machine. */
  const look = async (what) => { const path = join(out, `${what}.png`); await bram.picture(path); console.log(`  picture ${path}`) }

  // (The first click takes the pointer, and fires nothing.)
  await page.mouse.click(...mid)
  await bram.eval((e) => { e.me.view = 'head'; e.pickTool(-1) })
  await ada.lookAt('Bram'); await ada.hold('KeyW', 2500); await t.wait(1500)
  await bram.lookAt('Ada', -0.1); await bram.eval((e) => { e.pose.yaw += 0.12 })
  await ada.eval((e) => e.pickTool(-1))
  let rows = await during(() => {}, (r) => last(r).holds === null)
  t.check(last(rows).holds === null, 'with nothing drawn, Ada is seen with empty hands')
  // 1 is the wheel's first bay.
  rows = await during(() => ada.press('Digit1'), (r) => last(r).holds === 'ak47')
  t.check(last(rows).holds === 'ak47' && !some(rows, 'aims') && last(rows).shot === 0, `Ada draws the rifle: Bram sees ${last(rows).holds} in her hand, lowered`)
  await t.wait(1200); await look('drawn')

  await ada.lookAt('Bram', -0.05)
  rows = await during(() => page.mouse.down({ button: 'right' }), (r) => last(r).aims)
  t.check(last(rows).aims, 'she aims at Bram: he sees it raised')
  rows = await during(() => ada.lookAt('Bram', 0.45), (r) => last(r).pitch > 0.3)
  const up = last(rows).pitch
  rows = await during(() => ada.lookAt('Bram', -0.05), (r) => last(r).pitch < 0.1)
  t.check(up > 0.3 && last(rows).pitch < 0.1, `its aim goes up and down with hers (${up?.toFixed(2)} and ${last(rows).pitch?.toFixed(2)} radians)`)
  const between = rows.filter((r) => r.pitch > 0.12 && r.pitch < 0.28).length
  t.check(between >= 1, `it turns and does not jump (${between} frames on the way, ${Math.round(rows.length / (last(rows).t - rows[0].t) * 1000)} a second)`)
  await look('aimed')

  const shots = () => ada.eval((e) => e.combat.state().rifle.shots)
  rows = await during(async () => { await page.mouse.down(); await t.wait(900); await page.mouse.up() }, () => false, 3000)
  const at = rows.filter((r, i) => i && r.shot > rows[i - 1].shot).map((r) => r.t), gaps = at.slice(1).map((v, i) => v - at[i]), fired = await shots()
  const most = Math.max(...rows.slice(1).map((r, i) => r.shot - rows[i].shot))
  gaps.sort((a, b) => a - b)
  const usual = Math.round(gaps[gaps.length >> 1])
  t.check(at.length >= 5 && most === 1 && usual > 60 && usual < 160, `a burst: ${at.length} shots seen, at most ${most} in a frame, ${usual} ms apart (longest ${Math.round(gaps.at(-1))} ms)`)
  t.check(fired === last(rows).shot, `as many as she fired (${last(rows).shot} of ${fired})`)
  t.check(rows.some((r) => r.tracers > 0), 'her rounds are seen on their way')
  await during(() => page.mouse.down(), (r) => last(r).shot > fired + 2)
  await look('fired')
  await page.mouse.up(); await page.mouse.up({ button: 'right' })
  await t.wait(1500)

  rows = await during(() => ada.press('KeyR'), (r) => last(r).reload > 0 && !last(r).aims)
  t.check(last(rows).reload === 1 && !last(rows).aims, `she reloads: seen ${last(rows).reload === 1 ? 'once' : `${last(rows).reload} times`}, the rifle ${last(rows).aims ? 'still raised' : 'lowered'}`)
  await t.wait(2500)

  rows = await during(() => page.keyboard.down('KeyC'), (r) => last(r).crouch)
  await look('crouched')
  const low = last(rows).crouch
  rows = await during(() => page.keyboard.up('KeyC'), (r) => !last(r).crouch)
  t.check(low && !last(rows).crouch, 'she crouches and stands up again')
  rows = await during(() => ada.hold('Space', 120), (r) => some(r, 'aloft') && !last(r).aloft)
  t.check(some(rows, 'aloft') && !last(rows).aloft, 'she jumps and lands')

  await ada.eval((e) => e.pickTool(e.getTools().indexOf('Lightsaber')))
  await during(() => {}, (r) => last(r).holds === 'saber')
  rows = await during(async () => { await page.mouse.down(); await t.wait(150); await page.mouse.up() }, (r) => last(r).swing > 0)
  t.check(last(rows).holds === 'saber' && last(rows).swing === 1, `a swing of the blade: seen ${last(rows).swing === 1 ? 'once' : `${last(rows).swing} times`}`)
  rows = await during(() => ada.eval((e) => e.pickTool(-1)), (r) => last(r).holds === null)
  t.check(last(rows).holds === null, 'she puts it away: empty hands again')
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 600)) }
await t.done()
