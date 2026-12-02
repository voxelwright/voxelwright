// The ask plugin's check: one rule is a library for another (a clerk who keeps a tally for whoever asks), both in
// their boxes. How long an ask and its answer take is measured by the asker's own clock.
//
//   node plugins/ask/check.mjs
import { guideFor } from '../../make/rules.mjs'
import { until, wait, world } from '../../test/plugkit.mjs'

const w = await world(), { check } = w
try {
  const guide = guideFor(await (await fetch(`${w.url}/world/`)).text())
  check(guide.includes('world.ask(id, {of, ...})') && guide.includes("on('asked'"), 'a model writing rules is shown world.ask and what the other rule hears')
  await w.post('join', { by: 'wren', at: [700, 4060] })
  // The library: it keeps a tally a name, and says it aloud through its own actor. It moves nobody else's.
  await w.rule('clerk', `
on('start', (world) => world.actor('clerk', { name: 'Bram', at: [704, 4009] }))
on('asked', (world, e) => {
  if (typeof e.name !== 'string' || !Number.isFinite(e.add)) return world.answer(e.ask, { to: e.by, error: 'a tally is {name, add}' })
  world.keep[e.name] = (world.keep[e.name] || 0) + e.add
  world.answer(e.ask, { to: e.by, name: e.name.slice(0, 20), total: world.keep[e.name], sent: e.sent })
})`)
  await w.rule('game', `
on('start', (world) => world.actor('host', { name: 'Odile', at: [696, 4009] }))
on('said', (world, e) => {
  if (/point/.test(e.text)) world.ask('p', { of: 'clerk', name: e.name, add: 1, sent: world.now })
  if (/nonsense/.test(e.text)) world.ask('n', { of: 'clerk', add: 'lots' })
  if (/myself/.test(e.text)) world.ask('m', { of: 'game' })
  if (/ghost/.test(e.text)) world.ask('g', { of: 'no-such-rule' })
  if (/pong/.test(e.text)) world.ask('pong', { of: 'clerk', name: 'p', add: 1, sent: world.now })
  if (/flood/.test(e.text)) for (let i = 0; i < 40; i++) world.ask('f', { of: 'clerk', name: 'x', add: 1 })
  if (/relay/.test(e.text)) world.ask('rel', { of: 'broker', name: e.name, add: 3, sent: world.now })
  if (/paging/.test(e.text)) { world.keep.page = 1; world.ask('pg1', { of: 'clerk', name: 'pager', add: 1, sent: world.now }) }
})
on('answered', (world, e) => {
  if (e.ask === 'pong') { world.answer('pong', { to: 'clerk', back: true }); return }
  if (e.ask === 'rel') { world.actor('host', { say: 'Relayed ' + e.name + ' total ' + e.total }); return }
  if (e.ask.startsWith('pg')) {
    const n = (world.keep.page || 1) + 1
    if (n <= 5) { world.keep.page = n; world.ask('pg' + n, { of: 'clerk', name: 'pager', add: 1, sent: world.now }) }
    else world.actor('host', { say: 'Paged 5 total ' + e.total })
    return
  }
  if (e.ask !== 'f') world.actor('host', { say: e.error ? 'The clerk says: ' + e.error : e.name + ' has ' + e.total + ' (' + Math.round((world.now - e.sent) * 1000) + ' ms)' })
})`)
  // Broker relays an ask to clerk, then answers game from inside its own `answered` handler (A -> B -> C library relay).
  await w.rule('broker', `
on('asked', (world, e) => {
  world.keep[e.ask] = e.by
  world.ask('sub-' + e.ask, { of: 'clerk', name: e.name, add: e.add, sent: e.sent })
})
on('answered', (world, e) => {
  const orig = e.ask.slice(4), to = world.keep[orig]
  if (to) world.answer(orig, { to, name: e.name, total: e.total })
})`)
  // Recursive ask-to-ask ping-pong must stop at DEPTH_MOST (4).
  await w.rule('loop1', `
on('said', (world, e) => { if (/deep/.test(e.text)) world.ask('d0', { of: 'loop2', n: 0 }) })
on('asked', (world, e) => world.ask('d' + (e.n + 1), { of: 'loop2', n: e.n + 1 }))`)
  await w.rule('loop2', `
on('asked', (world, e) => world.ask('d' + (e.n + 1), { of: 'loop1', n: e.n + 1 }))`)
  await until('both run', async () => (await w.how('game'))?.actors === 1 && (await w.how('clerk'))?.actors === 1 && (await w.how('broker'))?.running && (await w.how('loop1'))?.running && (await w.how('loop2'))?.running)
  const heard = (re) => until(`heard ${re}`, async () => (await w.get('around?by=wren')).heard.find((h) => re.test(h.text)))
  await w.post('say', { by: 'wren', text: 'a point for me' })
  await heard(/wren has 1 /)
  await w.post('say', { by: 'wren', text: 'another point' })
  const two = await heard(/wren has 2 \((\d+) ms\)/)
  check(true, `one rule keeps a tally for another, each in its box: "${two.text}" (the ask and its answer, by the asker's clock)`)
  await w.post('say', { by: 'wren', text: 'nonsense' })
  check(!!(await heard(/The clerk says: a tally is/)), 'what the library is sent is data it checks: nonsense is answered in words')
  // A -> B -> C library relay: broker answers game from inside its own `answered` handler.
  await w.post('say', { by: 'wren', text: 'relay' })
  const relayed = await heard(/Relayed wren total 5/)
  check(!!relayed && (await w.how('broker')).error === '', `library relay (game -> broker -> clerk -> broker -> game) works inside answered ("${relayed?.text}")`)
  // Sequential paging (5 consecutive ask/answer steps chained inside `answered`) does not trip depth cap.
  await w.post('say', { by: 'wren', text: 'paging' })
  const paged = await heard(/Paged 5 total 5/)
  check(!!paged && (await w.how('game')).error === '', `sequential 5-step paging inside answered succeeds without tripping depth cap ("${paged?.text}")`)
  // Nested ask-to-ask recursion stops at depth 4.
  await w.post('say', { by: 'wren', text: 'deep' })
  const deepErr = await until('depth refused', async () => {
    const r1 = await w.how('loop1'), r2 = await w.how('loop2')
    return /ask chain is deeper than 4/.test(r1.error) ? r1 : /ask chain is deeper than 4/.test(r2.error) ? r2 : null
  })
  check(!!deepErr && deepErr.running, `recursive ask-to-ask chain stops at depth 4 (${deepErr?.error})`)
  for (const [say, why] of [['myself', /another rule of this world/], ['ghost', /no rule called "no-such-rule"/], ['pong', /no open ask "pong" from "clerk"/], ['flood', /at most 32 times a second/]]) {
    if (say === 'flood') await wait(1100)
    await w.post('say', { by: 'wren', text: say })
    const how = await until(`refused: ${say}`, async () => { const r = await w.how('game'); return why.test(r.error) && r })
    check(how.running, `"${say}" is refused in words and the rule goes on: ${how.error.slice(0, 60)}`)
  }
  const clerk = await w.how('clerk')
  check(clerk.running && clerk.ms < 5, `the library ran ${clerk.calls} calls at ${clerk.ms} ms each, inside a rule's budget`)
} catch (e) { w.failures.push(String(e?.stack ?? e)) }
w.finish('plugin ask')
