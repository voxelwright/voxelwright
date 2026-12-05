import assert from 'node:assert/strict'
import test from 'node:test'
import { conventionErrors } from './pr-conventions.mjs'

test('accepts scoped branches and independent issue subjects', () => {
  assert.deepEqual(conventionErrors('feature/695-checks', ['[#695] Add checks', '[#698] Fix typo']), [])
})

test('identifies the wrong branch and each unscoped commit', () => {
  const errors = conventionErrors('feature/misc', ['Update tools', '[#695] ', '[#695] Add checks'])
  assert.equal(errors.length, 3)
  assert.match(errors[0], /branch/)
  assert.match(errors[1], /Update tools/)
  assert.match(errors[2], /695/)
})
