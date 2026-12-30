// The gone plugin's check: an actor a rule sends away is no longer there, and nobody else's body can be sent away.
// (That a taken resident walks back to its round is checked with pages, in test/taken.mjs.)
//
//   node plugins/gone/check.ts
import { guideFor, type RuleState } from '../../make/rules.ts'
import { until, world } from '../../test/plugkit.mjs'

/** A rule as `GET /world/rules` tells it. */
type How = Required<RuleState>
/** `GET /world/around`, as far as it is read here. */
interface Around { people: { name: string; at: number[] }[]; heard: { text: string }[] }
const w = await world(), { check } = w
try {
  check(guideFor(await (await fetch(`${w.url}/world/`)).text()).includes('world.gone(id)   the actor leaves'), 'a model writing rules is shown world.gone')
  await w.post('join', { by: 'wren', at: [700, 4060] })
  await w.rule('door', `
on('start', (world) => world.actor('caller', { name: 'Odile', at: [700, 4009] }))
on('said', (world, e) => { if (/goodbye/.test(e.text)) world.gone('caller'); if (/begone/.test(e.text)) world.gone(e.by) })`)
  const there = async (name: string) => ((await w.get('around?by=wren&within=1200')) as Around).people.some((p: { name: string }) => p.name === name)
  await until('the actor is there', () => there('Odile'))
  await w.post('join', { by: 'finch', at: [720, 4060] })
  await w.post('say', { by: 'finch', text: 'begone' })
  await w.post('say', { by: 'wren', text: 'goodbye' })
  await until('the actor has left', async () => !(await there('Odile')))
  const how: How = await w.how('door')
  check(how.actors === 0 && how.error === '' && await there('finch'), 'sent away, the rule\'s actor is no longer there; someone who is not its actor stays')
} catch (e) { w.failures.push(String((e as Error | undefined)?.stack ?? e)) }
w.finish('plugin gone')
