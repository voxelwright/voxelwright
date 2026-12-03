import assert from 'node:assert/strict'
import { test } from 'node:test'
import { failureExcerpt } from './checks.mjs'

test('failureExcerpt prepends earlier FAIL lines that fell above the tail', () => {
  const lines = [
    'PASS  first check',
    'FAIL  Each said word is heard within 20 ms  (21.3, 16, 5.3, 5.3, 5.3 ms)',
    ...Array.from({ length: 16 }, (_, i) => `PASS  later check ${i + 1}`),
    '17/18 checks pass',
  ]
  const excerpt = failureExcerpt(lines.join('\n'), { tail: 12 })
  assert.match(excerpt, /^FAIL {2}Each said word is heard within 20 ms/)
  assert.match(excerpt, /\n--- tail ---\n/)
  assert.match(excerpt, /17\/18 checks pass$/)
})

test('failureExcerpt returns only the tail when no failing lines fell above it', () => {
  const lines = [
    ...Array.from({ length: 15 }, (_, i) => `PASS  check ${i + 1}`),
    'FAIL  final check',
  ]
  const excerpt = failureExcerpt(lines.join('\n'), { tail: 5 })
  assert.doesNotMatch(excerpt, /--- tail ---/)
  assert.match(excerpt, /FAIL {2}final check$/)
})

test('failureExcerpt caps the number of prepended failing lines', () => {
  const lines = [
    ...Array.from({ length: 5 }, (_, i) => `FAIL  broken ${i + 1}`),
    ...Array.from({ length: 6 }, (_, i) => `PASS  ok ${i + 1}`),
  ]
  const excerpt = failureExcerpt(lines.join('\n'), { tail: 3, fails: 2 })
  assert.match(excerpt, /FAIL {2}broken 1\nFAIL {2}broken 2\n\.\.\. \(3 more failing lines\)\n--- tail ---\n/)
})
