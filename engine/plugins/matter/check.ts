// The matter plugin's check: a rule sets what a material weighs, the core of the world's process is told, what is
// wrong is refused in words. (What a weight does to a fall is the core's own test: kinds.rs, bodies.rs.)
//
//   node plugins/matter/check.ts
import { guideFor, type RuleState } from '../../make/rules.ts'
import { until, world } from '../../test/plugkit.mjs'
import matterPlugin from './world.ts'
import type { Doors } from './world.ts'

/** A rule as `GET /world/rules` tells it. */
type How = Required<RuleState>
/** `GET /world/around`, as far as it is read here. */
interface Around { people: { name: string; at: number[] }[]; heard: { text: string }[] }
const w = await world(), { check } = w
try {
  // Unit check (#410 item 15): dropping the rule that set a material weight resets it in the core.
  {
    const calls: [material: number, value: number][] = []
    const fakeCore = { material_weighs: (m: number, v: number) => { calls.push([m, v]); return v } }
    // A stand-in with the one door and the one export this asks of it.
    const m = matterPlugin({ core: () => fakeCore } as Doors)
    m.does.matter({ id: 'heavy' }, { of: 'steel', weighs: 5 }, 0, () => {})
    m.dropped('other')
    const afterOther = calls.filter(([mat, v]) => mat === 12 && v === 0).length
    m.dropped('heavy')
    const afterOwner = calls.filter(([mat, v]) => mat === 12 && v === 0).length
    check(afterOther === 0 && afterOwner === 1, `matter plugin resets material weight when its owning rule is dropped (afterOther=${afterOther}, afterOwner=${afterOwner})`)
  }
  check(guideFor(await (await fetch(`${w.url}/world/`)).text()).includes('world.matter({of, weighs})'), 'a model writing rules is shown world.matter')
  const plugin = (await w.send('/plugins')).plugins.find((p: { name: string }) => p.name === 'matter')
  check(plugin && !plugin.error && plugin.does.includes('matter'), `the core this server runs has the table to set${plugin?.error ? `: ${plugin.error}` : ''}`)
  await w.post('join', { by: 'wren', at: [700, 4060] })
  await w.rule('moon', `
on('start', (world) => { world.actor('keeper', { name: 'Odile', at: [700, 4009] }); world.matter({ of: 'steel', weighs: 0.5 }) })
on('said', (world, e) => {
  if (/feathers/.test(e.text)) world.matter({ of: 'feathers', weighs: 1 })
  if (/heavy/.test(e.text)) world.matter({ of: 'wood', weighs: 900 })
  if (/back/.test(e.text)) world.matter({ of: 'steel', weighs: null })
  world.actor('keeper', { say: 'done ' + e.text })
})`)
  await until('the rule runs', async () => (await w.how('moon'))?.actors === 1)
  check((await w.how('moon')).error === '', 'a rule sets what steel weighs as it starts, with nothing wrong')
  for (const [say, why] of [['feathers', /what matter is of is one of/], ['heavy', /0\.05 to 50/]] satisfies [string, RegExp][]) {
    await w.post('say', { by: 'wren', text: say })
    const how: How = await until(`refused: ${say}`, async () => { const r: How = await w.how('moon'); return why.test(r.error) && r })
    check(how.running, `"${say}" is refused in words and the rule goes on: ${how.error.slice(0, 60)}`)
  }
  await w.post('say', { by: 'wren', text: 'put it back' })
  await until('it is put back', async () => ((await w.get('around?by=wren')) as Around).heard.some((h: { text: string }) => h.text === 'done put it back'))
} catch (e) { w.failures.push(String((e as Error | undefined)?.stack ?? e)) }
w.finish('plugin matter')
