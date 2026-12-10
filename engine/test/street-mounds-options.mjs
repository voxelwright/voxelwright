// sf/check-street-mounds.mjs refuses options it cannot read before it reads any release (#1115): a sample that
// silently fell back to the default, or read an empty coordinate as 0, would report on tiles nobody asked about.
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const script = new URL('../sf/check-street-mounds.mjs', import.meta.url).pathname
const run = (...args) => spawnSync(process.execPath, [script, '--dist', '/nonexistent-street-mounds-dist', ...args], { encoding: 'utf8' })

for (const [args, says] of [
  [['--strict', '--box'], /--box takes a value/],
  [['--box', '--strict'], /--box takes a value/],
  [['--box', ',1,2,3'], /--box takes x0,z0,x1,z1/],
  [['--box', '1,2,3'], /--box takes x0,z0,x1,z1/],
  [['--box', '5,5,1,9'], /--box takes x0,z0,x1,z1/],
  [['--every', '0'], /--every takes a whole number/],
  [['--every', 'nope'], /--every takes a whole number/],
  [['--list', '-1'], /--list takes a whole number/],
  [['--baseline'], /--baseline takes a value/],
  [['--baseline', '--strict'], /--baseline takes a value/],
  [['--no-regressions'], /--no-regressions requires --baseline/],
]) {
  test(`refuses ${args.join(' ')}`, () => {
    const r = run(...args)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, says)
  })
}

test('reads good options as far as the release', () => {
  const r = run('--box', '1,2,30,40', '--every', '3', '--list', '0', '--no-regressions', '--baseline', '/tmp/missing-base.json')
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /nonexistent-street-mounds-dist/)
})
