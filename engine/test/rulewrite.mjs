// A model writes rules (#264): a reply becomes a rule only after it was tried in a world of its own, one that
// fails is sent back with what went wrong, and what the model said it could not do is kept.
//
// NO MODEL IS RUN HERE. Replies kept in this file stand in for one. The worlds are real: the server and world
// process of this build, one the rule is tried in and one it is put into. No page, no GPU.
//
//   node test/rulewrite.mjs
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BRIEF, guideFor, read, scratch, write } from '../make/rules.ts'
import { found } from '../plugins.mjs'
import { serve } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const dir = mkdtempSync(join(tmpdir(), 'engine-rulewrite-')), cannot = join(dir, 'cannot.jsonl')
const server = await serve('/dev/null', ['--world', join(dir, 'world.log')]), world = server.url
const trial = await scratch()
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const get = async (path) => (await fetch(`${world}/world/${path}`)).json()
const where = { at: [700, 155, 4060], facing: 'north' }
const reply = (source, { name = 'Someone who waves', cannot = ['Wave: an actor has no moves, so it says "waves" instead.'] } = {}) => `NAME: ${name}\nCANNOT:\n${cannot.length ? cannot.map((c) => `- ${c}`).join('\n') : 'nothing'}\nRULE:\n\`\`\`js\n${source}\n\`\`\``
const kept = (...texts) => { let n = 0; const seen = []; return Object.assign(async (q) => { seen.push(q); return { text: texts[Math.min(n++, texts.length - 1)], model: 'a kept reply', ms: 0, cost: 0 } }, { seen }) }

const WAVER = `
on('start', (world) => { if (!world.people.some((p) => p.mine && p.id === 'waver')) world.actor('waver', { name: 'Pim', at: [700, 4010] }) })
on('said', (world, e) => { world.keep.heard = (world.keep.heard || 0) + 1; if (/hello|wave/i.test(e.text)) world.actor('waver', { face: e.at, say: '*waves* hello, ' + e.name }) })`
try {
  // ── The reply's form ──
  const r = read(reply(WAVER))
  check(r.name === 'Someone who waves' && r.cannot.length === 1 && r.source.includes("on('said'"), 'a reply is read: a name, what it could not do, the rule')
  check(read(reply(WAVER, { cannot: [] })).cannot.length === 0, '"nothing" under CANNOT is nothing')
  for (const [what, text] of [['no rule', 'NAME: x\nCANNOT:\nnothing'], ['a rule that listens for nothing', reply('const a = 1')], ['an empty rule', reply('')]]) { let why = ''; try { read(text) } catch (e) { why = e.message } check(why !== '', `refused as a reply: ${what} (${why.slice(0, 60)})`) }
  const guide = guideFor(await (await fetch(`${world}/world/`)).text())
  check(/world\.actor\(id/.test(guide) && /WHERE THINGS ARE/.test(guide) && !/POST \/world/.test(guide) && !/Replies are JSON/.test(guide), 'the model is told what a rule can hear and do in the server\'s own words, and nothing of what only a request can ask')
  check(BRIEF(guide).includes(guide) && !/village|\/Users\//i.test(BRIEF('')), 'the brief holds that guide, and names no project and no place on a disk')

  // ── A rule that works: tried, then put ──
  const good = kept(reply(WAVER))
  const made = await write({ wish: 'someone who waves when you say hello', world, where, model: good, trial: trial.url, cannot })
  check(made.state === 'there' && made.tries === 1 && made.did.actors === 1 && made.did.spoke >= 1, `a rule that works is tried and put in: the trial saw it make ${made.did?.actors} actor, be called ${made.did?.calls} times and speak ${made.did?.spoke} times (${made.state}${made.why ? `: ${made.why}` : ''})`)
  check(good.seen[0].prompt.includes('someone who waves') && good.seen[0].prompt.includes('[700, 4060]') && good.seen[0].system.includes('world.actor(id'), 'the model was given the ask, where the asker stands, and the guide')
  await wait(800)
  const there = (await get('rules')).find((x) => x.id === made.id)
  check(there?.running && there.actors === 1 && there.error === '', 'in the world it was asked for, the rule runs and its actor stands')
  check((await get('rules')).length === 1 && (await (await fetch(`${trial.url}/world/rules`)).json()).length === 0, 'the trial\'s world is left with no rule in it')
  const noted = readFileSync(cannot, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  check(noted.length === 1 && noted[0].cannot[0].startsWith('Wave:') && noted[0].wish.includes('waves'), 'what it said it could not do is kept, with what was asked')

  // ── Ones that fail are sent back, told why ──
  const SYNTAX = "on('start', (world) => { world.actor('a', { name: 'A', at: [700, 4010] }"
  const THROWS = "on('start', (world) => { world.actor('a', { name: 'A', at: [700, 4010] }) })\non('tick', (world) => { world.people.find((p) => p.id === 'nobody').at[0] })"
  const FAR = "on('start', (world) => { world.actor('a', { name: 'A', at: [9000, 9000] }) })"
  const SLOW = "on('start', (world) => { world.actor('a', { name: 'A', at: [700, 4010] }) })\non('tick', () => { for (;;) {} })"
  // The fault of November 14: people with names who stand there, a rule that listens, and nobody ever answers whoever walks up and speaks.
  const DEAD = "on('start', (world) => { for (const [n, name] of ['Joe', 'Kate', 'Maria'].entries()) world.actor('p' + n, { name, at: [694 + n * 6, 4012] }) })\non('said', (world, e) => { if (/the password is swordfish/.test(e.text)) world.actor('p0', { say: 'Come in.' }) })"
  for (const [what, source, told] of [['has people who never answer when spoken to from beside them', DEAD, /nobody said a word/], ['does not parse', SYNTAX, /did not start|before running/], ['throws when the clock runs', THROWS, /world said|stopped/], ['puts its actor far from the asker', FAR, /from the asker/], ['never returns from a call', SLOW, /stopped|world said|interrupted/]]) {
    const model = kept(reply(source), reply(WAVER))
    const fixed = await write({ wish: 'someone who waves', world, where, model, trial: trial.url, cannot })
    check(fixed.state === 'there' && fixed.tries === 2 && told.test(model.seen[1].prompt) && !fixed.rough, `a rule that ${what} is not put in: the model is told (${(/did not work: (.{0,70})/.exec(model.seen[1].prompt) ?? [])[1]}...) and its second is`)
  }
  // A rule that is to read the play and answer it (a director, written with asks): one that watches and asks nothing is sent back.
  {
    const READS = "on('tick', (world) => { if (world.voiced && !world.keep.asked) { world.keep.asked = 1; world.read('first', { said: 'someone has arrived', from: 'the notebook', listening: 'choosing what happens next', notes: { kind: { ask: 'what kind of beat', is: ['a stranger', 'a rival'] } } }) } })\non('read', (world, e) => { world.keep.kind = e.notes ? e.notes.kind : null })"
    const WATCHES = "on('tick', (world) => { world.keep.seen = world.people.length })\non('said', (world, e) => { world.keep.last = e.text })"
    const model = kept(reply(WATCHES), reply(READS))
    const directed = await write({ wish: 'watch how people play', world, where, model, trial: trial.url, cannot, asks: true, seconds: 6 })
    check(directed.state === 'there' && directed.tries === 2 && /asked for no thought and no reading/.test(model.seen[1].prompt) && !directed.rough, 'asked of a rule that is to read the play: one that only watches is sent back, told so, and one that asks for a reading is put in')
    await fetch(`${world}/world/ask`, { method: 'POST', body: JSON.stringify({ by: 'tester', unrule: directed.id }) })
  }
  // Never right: a still-running try is put in as rough; a rule stopped by the engine (#410 item 23) is refused.
  const rough = await write({ wish: 'someone who waves', world, where, model: kept(reply(FAR)), trial: trial.url, cannot })
  check(rough.state === 'there' && rough.tries === 3 && /from the asker/.test(rough.rough ?? ''), `asked three times and never right but still running, the one that ran is put in as rough (${rough.state}, ${(rough.rough ?? rough.why ?? '').slice(0, 60)})`)
  await fetch(`${world}/world/ask`, { method: 'POST', body: JSON.stringify({ by: 'tester', unrule: rough.id }) })
  const stoppedRule = await write({ wish: 'someone who waves', world, where, model: kept(reply(THROWS)), trial: trial.url, cannot })
  check(stoppedRule.state === 'refused' && stoppedRule.tries === 3, `a rule stopped by the engine during trial is refused, never shipped as rough (${stoppedRule.state}: ${(stoppedRule.why ?? '').slice(0, 60)})`)
  // #378 item 2: plugins.mjs found() surfaces bad folder names, oversized guide.txt, and >64 plugin overflow as errors.
  {
    const pdir = join(dir, 'plugs-check')
    mkdirSync(join(pdir, 'BadName'), { recursive: true })
    writeFileSync(join(pdir, 'BadName', 'world.mjs'), 'export default () => ({})')
    mkdirSync(join(pdir, 'longguide'), { recursive: true })
    writeFileSync(join(pdir, 'longguide', 'world.mjs'), 'export default () => ({})')
    writeFileSync(join(pdir, 'longguide', 'guide.txt'), 'a'.repeat(6050))
    for (let i = 0; i < 64; i++) {
      const n = `p${String(i).padStart(2, '0')}`
      mkdirSync(join(pdir, n), { recursive: true })
      writeFileSync(join(pdir, n, 'world.mjs'), 'export default () => ({})')
    }
    const list = found(pdir)
    const bad = list.find((p) => p.name === 'BadName')
    const big = list.find((p) => p.name === 'longguide')
    const overflow = list.find((p) => /at most 64/.test(p.error))
    check(!!bad?.error && /folder name/.test(bad.error) && !!big?.error && /6000/.test(big.error) && !!overflow, `plugins.found surfaces bad folder name, oversized guide.txt and >64 overflow as errors (bad=${!!bad?.error}, big=${!!big?.error}, overflow=${!!overflow})`)
  }
  const never = await write({ wish: 'someone who waves', world, where, model: kept('I would rather not.'), trial: trial.url, cannot })
  check(never.state === 'refused' && never.tries === 3, 'three replies with no rule in them: refused')
  const before = (await get('rules')).length
  const dead = await write({ wish: 'someone who waves', world, where, model: kept(reply(SYNTAX)), trial: trial.url, cannot })
  check(dead.state === 'refused' && (await get('rules')).length === before, 'a rule that never once started is not put in at all')

  // ── A rule changed by asking: its actor stays where it stands, and what it kept stays ──
  await fetch(`${world}/world/join`, { method: 'POST', body: JSON.stringify({ by: 'wren', at: [700, 4040] }) })
  await fetch(`${world}/world/say`, { method: 'POST', body: JSON.stringify({ by: 'wren', text: 'hello' }) })
  await wait(700)
  const change = kept(reply(WAVER.replace("'*waves* hello, '", "'*bows* good day, '") + "\non('said', (world, e) => { if (/count/i.test(e.text)) world.actor('waver', { say: 'heard ' + world.keep.heard }) })", { name: 'Someone who bows' }))
  const changed = await write({ wish: 'make them bow instead of wave', world, where, change: made.id, model: change, trial: trial.url, cannot })
  check(changed.state === 'there' && changed.id === made.id && change.seen[0].prompt.includes('The rule as it stands') && change.seen[0].prompt.includes('*waves*'), 'asked to change a rule, the model is given the rule as it stands, and the change is put under the same id')
  await wait(600)
  await fetch(`${world}/world/say`, { method: 'POST', body: JSON.stringify({ by: 'wren', text: 'count' }) })
  await wait(900)
  const heard = (await get('around?by=wren&within=1200')).heard.map((h) => h.text)
  check(heard.some((t) => /^heard [1-9]/.test(t)) && (await get('rules')).find((x) => x.id === made.id).actors === 1, `changed, it still has its one actor and what it kept (${heard.filter((t) => t.startsWith('heard')).join(', ')})`)

  // ── Quick first, fuller behind: something to play at once, and the better rule in its place when it is ready ──
  // The fuller one comes as steps, each a change to the rule as it stands; asked whether anything is still missing, the model says when nothing is.
  const stepped = (text) => { const seen = []; return Object.assign(async (q) => { seen.push(q); if (seen.length === 1 && text.then) await wait(2500); return { text: seen.length === 1 ? await text : 'COMPLETE', model: 'a kept reply', ms: 0, cost: 0 } }, { seen }) }
  const quick = kept(reply(WAVER, { name: 'A quick waver' })), fuller = stepped("NAME: A fuller waver\nCHANGED: They wave with both arms now.\nCANNOT:\n- nothing\nEDITS:\n<<<<<<< OLD\n'*waves* hello, '\n=======\n'*waves both arms* hello, '\n>>>>>>> NEW\n")
  const grown = []
  const both = await write({ wish: 'someone who waves', world, where, model: fuller, first: quick, trial: trial.url, cannot, grew: (step) => grown.push(step) })
  check(both.state === 'there' && both.name === 'A quick waver' && quick.seen.length === 1 && both.better, 'with a quick model given, its rule is put in first and is what the asker gets')
  const then = await both.better
  const now = await get(`rules?id=${both.id}`)
  check(then.state === 'there' && then.steps.length === 1 && now.source.includes("'*waves both arms* hello, '") && now.source.length === both.source.length + ' both arms'.length && fuller.seen.length === 2 && fuller.seen[0].prompt.includes('The rule as it stands') && fuller.seen[0].prompt.includes('step 1 of') && grown.map((g) => g.state).join() === 'there,complete' && grown[0].changed === 'They wave with both arms now.' && (await get('rules')).find((x) => x.id === both.id).actors === 1, 'it is made fuller a step at a time, each a few edits to the rule as it stands, put under the same id (its actor stays), until the model says nothing is missing')
  // Someone changes the rule while a step is being written: their change stands, and the next step is written from it.
  let racedId = ''
  const slow = Object.assign(async (q) => {
    slow.seen.push(q)
    if (slow.seen.length > 1) return { text: 'COMPLETE', model: 'a kept reply', ms: 0, cost: 0 }
    // While the model writes its step (from the rule as it stood when it was asked), someone puts the rule again, changed by hand.
    await fetch(`${world}/world/ask`, { method: 'POST', body: JSON.stringify({ by: 'wren', rule: { id: racedId, name: 'changed by hand', source: WAVER.replace("'*waves* hello, '", "'*nods* hello, '") } }) })
    await wait(1500)
    return { text: reply(WAVER.replace("'*waves* hello, '", "'*salutes* hello, '")), model: 'a kept reply', ms: 0, cost: 0 }
  }, { seen: [] })
  const raced = await write({ wish: 'someone who waves', world, where, model: slow, first: kept(reply(WAVER)), trial: trial.url, cannot, turn: async (work) => { await wait(300); return work() } })
  racedId = raced.id
  await raced.better
  check(slow.seen.length === 2 && slow.seen[1].prompt.includes('*nods*') && (await get(`rules?id=${raced.id}`)).source.includes('*nods*'), 'a rule changed by someone while a step was being written keeps their change, and the next step is written from it')
} catch (e) { failures.push(`the check did not run to its end: ${e.stack ?? e}`) } finally {
  await trial.stop(); server.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('rulewrite: ok (kept replies stood in for the model: none was run)')
process.exit(0)
