import { shaderSelection } from '../shader/selection.ts'
import captures from './fixtures/shader/replacements.json' with { type: 'json' }
import { start } from './kit.mjs'
import { replay, verdict } from './fixtures/shader/gpu.mjs'
import { inputs } from './fixtures/shader/run.mjs'
import trials from './fixtures/shader/matched.json' with { type: 'json' }

const { revision, source, edit } = inputs().find(t => t.language === 'wgsl' && t.id === 'shrink')
const controls = [source, source.replace(edit, '6.0').replace('> 0.5', '>= 0.0'),
  source.replace(edit, 'true'), source.replace(edit, '3.0')].map(source => ({ revision, attempts: [{ source }] }))

const rim = inputs().find(t => t.language === 'wgsl' && t.id === 'create')
const blend = 'albedo = mix(albedo, vec3f(1.0), pow(1.0 - s.nv, power) * peak * gain);'
for (const line of [blend.replace(' * gain', ''), blend + ' } else { albedo = vec3f(1.0);']) {
  controls.push({ revision: rim.revision, attempts: [{ source: rim.source.replace(rim.edit, line) }] })
}

const { url, page, check, finish } = await start()
try {
  const { results, ...adapter } = await replay(await page(), url, [...trials, ...controls])
  console.log(adapter, adapter.timestamps ? 'GPU timestamps' : 'wall time including queue wait')
  const [noop, leak, invalid, wrong, dropped, spill] = results.splice(-controls.length)
  for (const row of results) console.log(JSON.stringify({ ...row, verdict: verdict(row) }))
  check(verdict(noop) === 'no-op' && noop.gpu.targetError > 0, 'unchanged exponent misses target')
  check(verdict(leak) === 'out-of-scope' && leak.gpu.protectedDrift > 0 && leak.gpu.targetError === 0,
    'compiling guard removal hits target but changes trim')
  check(verdict(invalid) === 'invalid' && invalid.gpu.diagnostics.some(message => message.includes('bool')), 'WGSL diagnostics retained')
  check(verdict(wrong) === 'wrong' && wrong.gpu.protectedDrift === 0, 'wrong exponent preserves trim')
  check(verdict(dropped) === 'wrong' && dropped.gpu.targetError === 0 && dropped.gpu.probe.targetError > 0,
    'half gain exposes omitted multiplier')
  check(verdict(spill) === 'wrong' && spill.gpu.protectedDrift > 0 && spill.gpu.targetError === 0,
    'single-line edit cannot leak onto trim')
  const classify = patch => verdict({ status: 'unverified', gpu: { ...results[0].gpu, ...patch } })
  check(classify({ ratio: 2 }) === 'slow', 'cost regression separate from pixel errors')
  check(classify({ ratio: NaN }) === 'unverified' && classify({ targetError: null }) === 'unverified',
    'missing measurements cannot pass')
  check(classify({ diagnostics: [''] }) === 'invalid', 'empty diagnostic still indicates failure')
  const first = results.filter(r => !r.repair)
  check(first.length === 10 && results.length === 15 && first.every(row => {
    const repairs = results.filter(r => r.repair && r.language === row.language && r.id === row.id)
    return row.status === 'out-of-scope' ? repairs.length === 1 : repairs.length === 0
  }), 'one repair for each of five scope failures')
  check(results.every(r => ['pass', 'slow'].includes(verdict({ ...r, status: 'unverified' }))),
    'even scope failures match handwritten pixels')
  for (const language of ['vxshader', 'wgsl']) {
    const final = results.filter(r => r.language === language && r.status !== 'out-of-scope')
    check(first.filter(r => r.language === language && r.status === 'out-of-scope').length ===
      (language === 'vxshader' ? 3 : 2), language + ' first-attempt scope count')
    check(new Set(final.map(r => r.id)).size === 5 && final.every(r => ['pass', 'slow'].includes(verdict(r))),
      language + ' all five final edits in scope with measured cost')
  }

  // Reconstruct full candidates from raw answers before entering the same v1 scorer.
  const selected = captures.map(({ split, revision, request, answers }) => {
    const input = inputs(split).find(t => t.revision === revision)
    const selection = shaderSelection({ ...input, request: request ?? input.request })
    return { split, revision, attempts: answers.map(answer => ({ source: selection.candidate(input.source, answer) })) }
  })
  const matched = selected.slice(0, trials.length)
  check(matched.length === trials.length && matched.every(({ revision, attempts }, i) =>
    revision === trials[i].revision && attempts.length === 1),
    'same ten revisions in the original order without repairs')
  const held = selected.slice(trials.length)
  const expected = inputs().filter(t => ['shrink', 'markings'].includes(t.id))
  check(held.length === expected.length && expected.every(t => held.some(h => h.revision === t.revision)),
    'both relative tasks in both languages')
  const { results: edits, ...device } = await replay(await page(), url, selected)
  console.log('Replacement trials', device)
  for (const row of edits) console.log(JSON.stringify({ ...row, verdict: verdict(row) }))
  check(edits.slice(0, matched.length).every(r => !r.repair && verdict(r) === 'pass'),
    'ten replacement answers pass on first attempt')
  const relative = edits.slice(matched.length)
  const lost = relative.find(r => r.id === 'markings' && r.language === 'wgsl' && !r.repair)
  check(lost && verdict(lost) === 'wrong' && lost.gpu.protectedDrift === 0 &&
    lost.gpu.targetError <= 2e-6 && lost.gpu.litError <= 1 &&
    lost.gpu.probe.protectedDrift === 0 && lost.gpu.probe.targetError > 2e-6,
    'relative WGSL edit loses amount at half strength')
  check(lost && relative.length === held.length + 1 &&
    relative.some(r => r.id === lost.id && r.language === lost.language && r.repair === 1) &&
    relative.every(r => r === lost || verdict(r) === 'pass'), 'four relative requests pass after one repair')
} catch (error) { check(false, error.stack) }
await finish('shader-trials')
