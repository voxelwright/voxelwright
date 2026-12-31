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

test('compares a file whose old name stays to run the new one', () => {
  const { repo, check } = converted(TYPED.replace('a as number) +', 'a as number) -'))
  using _ = repo
  repo.write({ 'a/sum.mjs': "await import('./sum.ts')\n" })
  git(repo.root, 'add', 'a/sum.mjs')
  const { status, out } = check()
  assert.equal(status, 1, out)
  assert.match(out, /FAIL a\/sum\.ts does not run the same code as a\/sum\.mjs/)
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

test('prints the type escapes each file gained, and fails on @ts-ignore', () => {
  const some = converted(TYPED + "// any @ts-ignore in prose\n// @ts-expect-error a reason\nexport type Loose = Missing\n")
  using _a = some.repo
  const passed = some.check()
  assert.equal(passed.status, 0, passed.out)
  assert.match(passed.out, /a\/sum\.ts: ! 1, @ts-expect-error 1, as 1\n/)
  const { repo, check } = converted(TYPED + '// @ts-ignore\nexport type Loose = Missing\n')
  using _ = repo
  const { status, out } = check()
  assert.equal(status, 1)
  assert.match(out, /FAIL a\/sum\.ts: @ts-ignore is not allowed/)
})

test('fails on more `any` in code that is not a test, and lets one move between files', () => {
  using repo = fixture({ 'a.ts': 'export type A = any\nexport type B = string\n', 'b.ts': 'export type C = 1\n', 'test/t.ts': 'export {}\n' })
  const base = repo.commit(), check = () => repo.tool('same-code.ts', '--base', base)
  repo.write({ 'a.ts': 'export type B = string\n', 'b.ts': 'export type C = 1\nexport type A = any\n', 'test/t.ts': 'export type T = any\n' })
  assert.equal(check().status, 0, check().out)
  repo.write({ 'b.ts': 'export type C = any\nexport type A = any\n' })
  const { status, out } = check()
  assert.equal(status, 1)
  assert.match(out, /FAIL 1 more `any` than before outside tests: .* In b\.ts \(2\)/)
})

test('only a file converted in the same change may carry @ts-nocheck', () => {
  const { repo, check } = converted('// @ts-nocheck\n' + SUM.replace('.mjs', '.ts'))
  using _ = repo
  const waiting = check()
  assert.equal(waiting.status, 0, waiting.out)
  assert.match(waiting.out, /1 TypeScript files wait for their types/)
  for (const path of ['a/new.ts', 'old.ts']) {
    using other = fixture({ 'old.ts': 'export const a = 1\n' })
    const base = other.commit()
    other.write({ [path]: '// @ts-nocheck\nexport const a = 1\n' })
    const { status, out } = other.tool('same-code.ts', '--base', base)
    assert.equal(status, 1)
    assert.match(out, new RegExp(`FAIL ${path}: @ts-nocheck is not allowed`))
  }
})

test('a file that loses @ts-nocheck must run the code it did', () => {
  using repo = fixture({ 'a.ts': '#!/usr/bin/env node\n// @ts-nocheck\nexport const half = (n) => n / 2\n', 'b.ts': '// @ts-nocheck\nexport const b = 1\n' })
  const base = repo.commit(), check = () => repo.tool('same-code.ts', '--base', base)
  repo.write({ 'a.ts': '#!/usr/bin/env node\nexport const half = (n: number): number => n / 2\n' })
  const typed = check()
  assert.equal(typed.status, 0, typed.out)
  assert.match(typed.out, /1 files that lost @ts-nocheck: 1 run the same code/)
  assert.match(typed.out, /1 TypeScript files wait for their types/)
  repo.write({ 'a.ts': '#!/usr/bin/env node\nexport const half = (n?: number): number => (n ?? 0) / 2\n' })
  const { status, out } = check()
  assert.equal(status, 1)
  assert.match(out, /FAIL a\.ts does not run the same code/)
})

test('a cast through unknown and a @ts-expect-error need a reason in a file typed in this change', () => {
  const bare = TYPED.replace('a as number', 'a as unknown as number') + '// @ts-expect-error\nexport type Loose = Missing\n'
  const { repo, check } = converted(bare)
  using _ = repo
  const { status, out } = check()
  assert.equal(status, 1)
  assert.match(out, /FAIL a\/sum\.ts:6: this as unknown as needs a comment/)
  assert.match(out, /FAIL a\/sum\.ts:9: this @ts-expect-error needs a comment/)
  repo.write({ 'a/sum.ts': bare.replace('  const both', '  // The caller has checked it.\n  const both').replace('@ts-expect-error', '@ts-expect-error it is declared by the host') })
  assert.equal(check().status, 0, check().out)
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
