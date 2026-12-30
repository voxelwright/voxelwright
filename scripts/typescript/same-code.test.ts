import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.ts'
import { git } from './repo.ts'

const SUM = "import { two } from './two.mjs'\n// Adds two.\nexport const sum = (a, b = two) => { const both = a + b; return both }\n"
const TYPED = "import { two } from './two.ts'\nimport type { Unused } from './two.ts'\ninterface Pair { a: number }\n/** Adds. */\nexport const sum = (a: number, b: number = two): number => {\n  const both = (a as number) + b!\n  return both satisfies Pair['a']\n}\n"

function converted(sum: string) {
  const repo = fixture({ 'a/sum.mjs': SUM, 'a/two.mjs': 'export const two = 2\n' })
  const base = repo.commit()
  git(repo.root, 'mv', 'a/sum.mjs', 'a/sum.ts')
  git(repo.root, 'mv', 'a/two.mjs', 'a/two.ts')
  repo.write({ 'a/sum.ts': sum })
  return { repo, check: () => repo.tool('same-code.ts', '--base', base) }
}

test('passes when only types, comments and renamed paths changed', () => {
  const { repo, check } = converted(TYPED)
  using _ = repo
  const { status, out } = check()
  assert.equal(status, 0, out)
  assert.match(out, /2 converted files: 2 run the same code, 0 excepted, 0 differ/)
})

test('fails on a changed operator, until an exception with that exact code gives a reason', () => {
  const { repo, check } = converted(TYPED.replace(') + b!', ') - b!'))
  using _ = repo
  const { status, out } = check()
  assert.equal(status, 1)
  assert.match(out, /FAIL a\/sum\.ts does not run the same code as a\/sum\.mjs/)
  const code = /code ([0-9a-f]{16})/.exec(out)?.[1]
  assert.ok(code, out)
  repo.write({ 'scripts/typescript/same-code-exceptions.json': JSON.stringify({ 'a/sum.ts': { code, reason: 'the sign was wrong' } }) })
  assert.equal(check().status, 0)
  repo.write({ 'a/sum.ts': TYPED.replace(') + b!', ') * b!') })
  assert.equal(check().status, 1, 'the exception must not cover another change')
})

test('fails when a path still has the old name', () => {
  const { repo, check } = converted(TYPED.replace("from './two.ts'\nimport type", "from './two.mjs'\nimport type"))
  using _ = repo
  const { status, out } = check()
  assert.equal(status, 1)
  assert.match(out, /still names a\/two\.ts by an old name/)
})

test('fails on an import that types left behind, and on a field that types added', () => {
  for (const extra of ["import { type Unused as U } from './two.ts'\n", 'class A { x?: number }\n']) {
    const { repo, check } = converted(TYPED + extra)
    using _ = repo
    assert.equal(check().status, 1, extra)
  }
})

test('prints the type escapes each file gained, and fails on @ts-ignore and @ts-nocheck', () => {
  const some = converted(TYPED + "// any @ts-ignore in prose\n// @ts-expect-error a reason\nexport type Loose = any\n")
  using _a = some.repo
  const passed = some.check()
  assert.equal(passed.status, 0, passed.out)
  assert.match(passed.out, /a\/sum\.ts: any 1, ! 1, @ts-expect-error 1/)
  for (const [comment, text] of [['@ts-ignore', TYPED + '// @ts-ignore\nexport type Loose = Missing\n'], ['@ts-nocheck', '// @ts-nocheck\n' + TYPED]] as const) {
    const { repo, check } = converted(text)
    using _ = repo
    const { status, out } = check()
    assert.equal(status, 1)
    assert.match(out, new RegExp(`FAIL a/sum\\.ts: .*${comment} 1 .*not allowed`))
  }
})

test('counts a cast through unknown, and not what the base already had', () => {
  using repo = fixture({ 'a.ts': 'export const a = (1 as unknown) as string\n' })
  const base = repo.commit()
  repo.write({ 'a.ts': 'export const a = (1 as unknown) as string\nexport const b = 2 as unknown as string\n' })
  assert.match(repo.tool('same-code.ts', '--base', base).out, /a\.ts: as unknown as 1\n/)
})

test('names a base it cannot find', () => {
  using repo = fixture({ 'a.mjs': '\n' })
  repo.commit()
  const { status, out } = repo.tool('same-code.ts', '--base', 'nowhere')
  assert.equal(status, 2)
  assert.match(out, /no commit "nowhere"/)
})
