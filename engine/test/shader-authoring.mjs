import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { shaderSelection } from '../shader/selection.ts'
import captures from './fixtures/shader/replacements.json' with { type: 'json' }
import baseline from './fixtures/shader/matched.json' with { type: 'json' }
import { inputs, run } from './fixtures/shader/run.mjs'
import { tasks } from './fixtures/shader/tasks.mjs'

const practice = inputs()
function trial(id, ...attempts) {
  return run({ revision: practice.find(t => t.id === id).revision, attempts })
}

test('v1 task inputs and answers are pinned, with reserved variations excluded by default', () => {
  const hash = split => createHash('sha256').update(JSON.stringify(tasks(split))).digest('hex')
  assert.equal(hash(), '99134e5b6fbc23c9dd3390994ab158192adc6ccd96b77c1887469eb48e7bab18')
  assert.equal(hash('reserved'), '8f044c62f8968cc78b88dcc0f928f3145d2119f88e1819697672368217eb389e')
  assert.equal(practice.length, 10)
  assert.ok(practice.every(t => t.split === 'practice' && !('reference' in t)))
  assert.throws(() => run({ revision: inputs('reserved')[0].revision, attempts: [{ timeout: true }] }), /revision/)
})

test('matched reference edits survive JSON replay with actual fragment programs and uniform bytes', () => {
  for (const split of ['practice', 'reserved']) {
    for (const [i, task] of tasks(split).entries()) {
      const input = inputs(split)[i]
      const partner = inputs(split)[(i + 5) % 10]
      assert.equal(input.id, partner.id)
      assert.deepEqual(input.pose, partner.pose)
      assert.equal(input.source.split(input.edit).length, 2)
      const { first, reference } = JSON.parse(JSON.stringify(run({
        split, revision: input.revision, attempts: [{ source: task.reference }],
      })))
      assert.equal(first.status, 'reference-match')
      assert.deepEqual(first.replay, reference)
      assert.match(first.replay.code, /@fragment fn fragment/)
      assert.deepEqual(first.replay.params, [0, 0, 128, 63, ...Array(12).fill(0)])
      assert.deepEqual(first.diagnostics, task.language === 'wgsl' ? null : [])
      assert.ok(Object.values(first.gpu).every(v => v === null))
    }
  }
})

test('first answer retains the bad type and reported cost through repairs', () => {
  const { source, edit, reference } = tasks()[4]
  const { first, repairs } = trial('type',
    { source: source.replace(edit, 'true'), elapsedMs: 125, tokens: 32 },
    { source: reference, reviewMs: 0 })
  assert.equal(first.status, 'invalid')
  assert.match(first.diagnostics[0].message, /bool/)
  assert.equal(first.replay, null)
  assert.equal(first.tokens, 32)
  assert.equal(first.elapsedMs, 125)
  assert.equal(first.reviewMs, null)
  assert.equal(repairs[0].status, 'reference-match')
  assert.equal(repairs[0].reviewMs, 0)
  assert.equal(repairs[0].tokens, null)
  assert.equal(repairs[0].elapsedMs, null)
})

test('handwritten type errors await validation with the original candidate intact', () => {
  const task = tasks()[9]
  const source = task.source.replace(task.edit, 'true')
  const { first, repairs } = run({ revision: practice[9].revision, attempts: [{ source }, { source: task.reference }] })
  assert.equal(first.status, 'unverified')
  assert.equal(first.diagnostics, null)
  assert.ok(first.replay.code.includes(source))
  assert.equal(repairs[0].status, 'reference-match')
})

for (const language of ['vxshader', 'wgsl']) test(language + ' a timeout, unchanged source and changed exponent are distinct, even with fabricated scores', () => {
  const { source } = practice.find(t => t.id === 'shrink' && t.language === language)
  const { first, repairs } = run({ revision: practice.find(t => t.id === 'shrink' && t.language === language).revision,
    attempts: [{ timeout: true }, { source },
    { source: source.replace('2.0', '1.0'), status: 'reference-match', gpu: { warmMs: 0 } }] })
  assert.equal(first.status, 'timeout')
  assert.equal(first.replay, null)
  assert.equal(repairs[0].status, 'no-op')
  assert.equal(repairs[1].status, 'unverified')
  assert.equal(repairs[1].gpu.warmMs, null)
  assert.notEqual(repairs[0].replay.code, repairs[1].replay.code)
})

test('compiled guard deletions and lost approvals fail source scope before readback', () => {
  for (const task of tasks()) {
    if (task.previous) {
      assert.equal(task.source, tasks().find(t => t.language === task.language && t.id === task.previous).reference)
    }
    const source = task.id === 'fade' ? task.reference.replace('6.0', '2.0')
      : task.reference.replace('> 0.5', '>= 0.0').replace('< 0.5', '<= 1.0')
    const { first, reference } = run({ revision: practice.find(t =>
      t.language === task.language && t.id === task.id).revision, attempts: [{ source }] })
    assert.equal(first.status, 'out-of-scope')
    assert.notEqual(first.replay.code, reference.code)
    assert.equal(first.gpu.protectedDrift, null)
  }
})

test('malformed attempts cannot silently become measurements or timeouts', () => {
  assert.throws(() => trial('create'), /first attempt/)
  assert.throws(() => trial('create', {}), /source/)
  assert.throws(() => trial('create', { timeout: true, source: '' }), /source/)
  assert.throws(() => trial('create', { timeout: true, tokens: -1 }), /measurement/)
})

test('recorded replacements retain raw attempts and reproduce the accepted files offline', () => {
  const hash = createHash('sha256').update(JSON.stringify(captures)).digest('hex')
  assert.equal(hash, '6a30fd1c1cd2709879142f2dc0b421c6b821174d4b45912aed1278f42befb58a')
  for (const { split, revision, answers } of captures) {
    const input = inputs(split).find(t => t.revision === revision)
    const selection = shaderSelection(input)
    const attempts = answers.map(answer => ({ source: selection.candidate(input.source, answer) }))
    const { first, repairs } = run({ split, revision, attempts })
    for (const attempt of [first, ...repairs]) assert.ok(attempt.scope.inScope && attempt.replay)
    if (split === 'reserved') {
      const original = baseline.find(t => t.revision === revision)
      assert.equal(first.source, original.attempts.at(-1).source)
    }
  }
})

test('a one-line answer changes only the selected power, even after the rim is approved', () => {
  const input = inputs('reserved').find(t => t.language === 'vxshader' && t.id === 'shrink')
  const original = run(baseline.find(t => t.revision === input.revision))
  assert.equal(original.first.status, 'out-of-scope')
  const source = shaderSelection(input).candidate(input.source, '9.0')
  assert.equal(source, original.repairs[0].source)
  const { first } = run({ split: input.split, revision: input.revision, attempts: [{ source }] })
  assert.equal(first.status, 'reference-match')
})

test('selection rejects missing, ambiguous or stale text and allows a clean retry', () => {
  const input = practice.find(t => t.id === 'shrink')
  for (const edit of ['', ' ', 'missing', '0.5', 'aaa', 'a\nb']) {
    assert.throws(() => shaderSelection({ ...input, source: input.source + 'aaaa\nb', edit }), /unique/)
  }
  const selection = shaderSelection(input)
  assert.ok(selection.prompt.includes('Return only the replacement for "2.0"'))
  assert.ok(selection.prompt.endsWith(input.source))
  assert.throws(() => selection.candidate(input.source + ' ', '6.0'), /changed/)
  for (const bad of [null, '', '  ', '6.0\n', '6.0\r}', '6.0\u2028}', input.source]) {
    assert.throws(() => selection.candidate(input.source, bad), /one line/)
  }
  assert.equal(selection.candidate(input.source, '6.0'), input.source.replace(input.edit, '6.0'))
})

test('selection copies the answer literally and leaves validation to the compiler', () => {
  const input = practice.find(t => t.id === 'type')
  const selection = shaderSelection(input)
  const literal = selection.candidate(input.source, ' $& ')
  assert.ok(literal.includes('roughness =  $& '))
  const source = selection.candidate(input.source, 'true')
  assert.equal(trial('type', { source }).first.status, 'invalid')
})
