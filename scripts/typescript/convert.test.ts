import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture } from './fixture.ts'
import { ReferenceFinder } from './references.ts'

const PACKAGE = '{ "type": "module" }\n'

test('renames files and every reference that resolves to one, and leaves the rest', () => {
  using repo = fixture({
    'engine/package.json': PACKAGE,
    'engine/mind/door.mjs': "import { form } from './form.mjs'\nexport const door = () => form\n",
    'engine/mind/form.mjs': 'export const form = 1\n',
    'engine/mind/kept.mjs': 'export const kept = 1\n',
    'engine/world.mjs': "import { door } from './mind/door.mjs'\nimport { kept } from './mind/kept.mjs'\nconst at = new URL('mind/form.mjs', import.meta.url)\nspawn('node', ['mind/door.mjs'])\njoin(here, 'mind', 'form.mjs')\n",
    'guide/people.md': 'See [the door](../engine/mind/door.mjs) and `engine/mind/form.mjs:12`, and `engine/mind/kept.mjs`.\n',
    'guide/bindings.json': '{ "engine/mind/door.mjs": "lines:mind\\\\/form\\\\.mjs" }\n',
    'engine/changed.mjs': 'export const all = [/^engine\\/mind\\/door\\.mjs$/, /^engine\\/mind\\/[a-z]+\\.mjs$/]\n',
    '.github/workflows/check.yml': '      - run: node engine/mind/door.mjs\n',
  })
  const { status, out } = repo.tool('convert.ts', 'engine/mind/door.mjs', 'engine/mind/form.mjs', '--no-types')
  assert.equal(status, 0, out)
  assert.ok(existsSync(join(repo.root, 'engine/mind/door.ts')) && !existsSync(join(repo.root, 'engine/mind/door.mjs')))
  assert.match(repo.read('engine/mind/door.ts'), /from '\.\/form\.ts'/)
  assert.equal(repo.read('engine/world.mjs'), "import { door } from './mind/door.ts'\nimport { kept } from './mind/kept.mjs'\nconst at = new URL('mind/form.ts', import.meta.url)\nspawn('node', ['mind/door.ts'])\njoin(here, 'mind', 'form.ts')\n")
  assert.equal(repo.read('guide/people.md'), 'See [the door](../engine/mind/door.ts) and `engine/mind/form.ts:12`, and `engine/mind/kept.mjs`.\n')
  assert.match(repo.read('.github/workflows/check.yml'), /engine\/mind\/door\.ts/)
  assert.match(repo.read('engine/changed.mjs'), /door\\\.ts\$/)
  assert.match(repo.read('guide/bindings.json'), /"engine\/mind\/door\.ts"/)
  // Not resolvable from guide/, and a pattern: listed for a person, not guessed.
  assert.match(repo.read('guide/bindings.json'), /form\\\\\.mjs/)
  assert.match(out, /guide\/bindings\.json:1 mind.*does not resolve from here/)
  assert.match(out, /engine\/changed\.mjs:1 .*matches engine\/mind\/door\.mjs but not engine\/mind\/door\.ts/)
})

test('lists a name that could be a renamed file or one that stays', () => {
  using repo = fixture({ 'engine/package.json': PACKAGE, 'engine/door.mjs': '\n', 'engine/mind/door.mjs': '\n', 'engine/mind/README.md': 'The `door.mjs` here.\n' })
  const { out } = repo.tool('convert.ts', 'engine/mind', '--no-types')
  assert.equal(repo.read('engine/mind/README.md'), 'The `door.mjs` here.\n')
  assert.match(out, /README\.md:1 door\.mjs: could be engine\/mind\/door\.mjs or engine\/door\.mjs/)
})

test('refuses a taken name before it changes anything, and a file that stays JavaScript', () => {
  using repo = fixture({
    'a/one.mjs': '\n', 'a/two.mjs': '\n', 'a/two.ts': '\n', 'b/rule.js': '\n',
    'scripts/typescript/js-files.json': '{ "stays": { "b/rule.js": "runs as text" }, "counts": {} }\n',
  })
  const taken = repo.tool('convert.ts', 'a')
  assert.equal(taken.status, 2)
  assert.match(taken.out, /a\/two\.mjs: a\/two\.ts is taken/)
  assert.ok(existsSync(join(repo.root, 'a/one.mjs')))
  const stays = repo.tool('convert.ts', 'b/rule.js')
  assert.equal(stays.status, 2)
  assert.match(stays.out, /stays JavaScript: runs as text/)
})

test('a dry run changes nothing', () => {
  using repo = fixture({ 'a/one.mjs': '\n', 'README.md': '`a/one.mjs`\n' })
  const { status, out } = repo.tool('convert.ts', 'a', '--dry-run')
  assert.equal(status, 0, out)
  assert.match(out, /would rename a\/one\.mjs -> a\/one\.ts[\s\S]*1 references to rewrite/)
  assert.ok(existsSync(join(repo.root, 'a/one.mjs')))
  assert.equal(repo.read('README.md'), '`a/one.mjs`\n')
})

test('writes the types it finds, and lists what came out as any instead of writing it', () => {
  using repo = fixture({
    'a/one.mjs': [
      '/** @param {string} name */', 'export function greet(name) { return `hello ${name}` }',
      'const twice = (n) => n * 2', 'twice(4)',
      'export function lost(thing) { return thing }',
      '/** @returns {nothing} */', 'export function odd() { return 1 }', '',
    ].join('\n'),
  })
  const { status, out } = repo.tool('convert.ts', 'a')
  assert.equal(status, 0, out)
  const text = repo.read('a/one.ts')
  assert.match(text, /greet\(name: string\)/)
  assert.match(text, /\(n: number\) =>/)
  assert.match(text, /lost\(thing\)/)
  assert.doesNotMatch(text, /\bany\b|odd\(\): /)
  assert.match(out, /1 places where inference gave only `any`[\s\S]*a\/one\.ts:5 .*thing/)
  assert.match(out, /1 JSDoc types that name nothing TypeScript can find/)
})

test('in a test, a parameter with no type is not reported, and a JSDoc any still is', () => {
  using repo = fixture({ 'a/test/one.mjs': 'export function lost(thing) { return thing }\n/** @param {any} x */\nexport function told(x) { return x }\n' })
  const { status, out } = repo.tool('convert.ts', 'a')
  assert.equal(status, 0, out)
  assert.match(out, /after renaming: +0 /)
  assert.match(out, /1 places where inference gave only `any`[\s\S]*one\.ts:3 /)
})

test('an import of a type does not hide the global the code constructs', () => {
  using repo = fixture({ 'a/one.mjs': "import { fileURLToPath } from 'node:url'\nexport const path = (at) => fileURLToPath(at)\nexport const here = new URL('.', import.meta.url)\n" })
  const { status, out } = repo.tool('convert.ts', 'a')
  assert.equal(status, 0, out)
  assert.match(repo.read('a/one.ts'), /\(at: string \| URL\)/)
  assert.doesNotMatch(repo.read('a/one.ts'), /type URL/)
})

test('an import resolves from its own folder only', () => {
  const finder = new ReferenceFinder(new Set(['package.json', 'lib/a.mjs', 'x/user.mjs']), new Map([['lib/a.mjs', 'lib/a.ts']]))
  assert.equal(finder.rewrite('x/user.mjs', "import './lib/a.mjs'").rewritten, 0)
  assert.equal(finder.rewrite('x/user.mjs', "import '../lib/a.mjs'").text, "import '../lib/a.ts'")
  assert.equal(finder.rewrite('x/user.mjs', "run('lib/a.mjs')").text, "run('lib/a.ts')")
  assert.equal(finder.rewrite('x/user.mjs', '`${root}/lib/a.mjs`').text, '`${root}/lib/a.ts`')
})
