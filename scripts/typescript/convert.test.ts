import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { apartFromDefault, onceEach, oneComma } from './add-types.ts'
import { rawUses } from './convert.ts'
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

test('lists the places that read, copy or load a renamed file as it is', () => {
  const renames = new Map([['site/nav.mjs', 'site/nav.ts'], ['site/sw.js', 'site/sw.ts']])
  const lines = [
    "writeFileSync(out, readFileSync(join(here, 'nav.ts'), 'utf8'))",
    "writeFileSync(out, stripTypeScriptTypes(readFileSync(join(here, 'nav.ts'), 'utf8')))",
    "import { mount } from './nav.ts'",
    '<script type="module" src="./nav.ts"></script>',
    "navigator.serviceWorker.register('/sw.ts')",
    "readFileSync('other.ts')",
  ]
  assert.deepEqual(rawUses(lines.join('\n'), renames), [{ line: 1, text: 'nav.ts' }, { line: 4, text: 'nav.ts' }, { line: 5, text: 'sw.ts' }])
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

test('types what starts empty from what the code puts into it', () => {
  using repo = fixture({
    'a/one.mjs': [
      'const names = [], ages = new Map(), seen = new Set(), counts = {}',
      'let last = null',
      'export const state = { rows: [], at: null }',
      'export function add(/** @type {string} */ name, /** @type {number} */ age) {',
      '  names.push(name); ages.set(name, age); seen.add(age); counts[name] = age; last = name',
      '  state.rows.push([age, age]); state.at = age',
      '  return [names, last]', '}',
      "export const later = () => new Promise((resolve) => setTimeout(() => resolve('done'), 1))",
      'export const wait = () => new Promise((resolve) => setTimeout(() => resolve(), 1))', '',
    ].join('\n'),
  })
  const { status, out } = repo.tool('convert.ts', 'a')
  assert.equal(status, 0, out)
  const text = repo.read('a/one.ts')
  assert.match(text, /names: string\[\] = \[\], ages = new Map<string, number>\(\), seen = new Set<number>\(\), counts: Record<string, number> = \{\}/)
  assert.match(text, /let last: string \| null = null/)
  assert.match(text, /rows: \[\] as number\[\]\[\], at: null as number \| null/)
  assert.match(text, /new Promise<string>\(/)
  assert.match(text, /new Promise<void>\(/)
  assert.match(out, /after automatic typing: 0 /)
})

test('leaves what starts empty alone when something the program does not know goes in, and lists it', () => {
  using repo = fixture({
    'a/one.mjs': [
      "const known = new Map(), nothing = new Set(), told = JSON.parse('{}')",
      "known.set('a', 1); known.set('b', told)",
      'export const state = { rows: [], at: null }',
      'state.rows.push(told); state.at = null',
      'export const passed = () => new Promise((resolve) => setTimeout(resolve, 1))',
      'export const all = [known, nothing]', '',
    ].join('\n'),
  })
  const { status, out } = repo.tool('convert.ts', 'a')
  assert.equal(status, 0, out)
  const text = repo.read('a/one.ts')
  assert.match(text, /known = new Map\(\), nothing = new Set\(\)/)
  assert.match(text, /\{ rows: \[\], at: null \}/)
  assert.match(text, /new Promise\(\(resolve\)/)
  assert.match(out, /5 places that start empty[^\n]*\n(?: +a\/one\.ts:\d+ .*\n){5}/)
})

test('types a parameter from its defaults and from callers it was not given', () => {
  using repo = fixture({
    'a/one.mjs': [
      'export function draw({ size, name = "", far = false }) { return far ? size : name.length }',
      'export function options(o = {}) { return o.deep }',
      'export function late(first, second) { return second ?? first }',
      'export const twice = n => n * 2', '',
    ].join('\n'),
    'b/caller.mjs': "import { draw, late, options, twice } from '../a/one.mjs'\ndraw({ size: 1 }); draw({ size: 2, name: 'x' }); options(); options({ deep: true }); late('a'); late('b', 'c'); twice(2)\n",
  })
  const { status, out } = repo.tool('convert.ts', 'a')
  assert.equal(status, 0, out)
  const text = repo.read('a/one.ts')
  assert.match(text, /\}: \{ size: number; name\?: string; far\?: boolean \}\)/)
  assert.match(text, /options\(o: \{ deep\?: boolean \} = \{\}\)/)
  assert.match(text, /late\(first: string, second\?: string\)/)
  assert.match(text, /\(n: number\) =>/)
  assert.match(out, /1 other files that import them/)
  assert.match(out, /after automatic typing: 0 /)
  assert.match(repo.read('b/caller.mjs'), /from '\.\.\/a\/one\.ts'/)
})

test('a caller that passes any, only null or a test\'s stand-in decides nothing', () => {
  using repo = fixture({
    'a/one.mjs': 'export function draw({ size, name }) { return [size, name] }\nexport const who = (it) => it\nexport const none = (it) => it\n/** @param {object[]} list */\nexport const all = (list) => list\n',
    'b/caller.mjs': "import { draw, none } from '../a/one.mjs'\ndraw({ size: 1, name: JSON.parse('1') }); none({ id: null })\n",
    'b/test/caller.mjs': "import { who } from '../../a/one.mjs'\nwho({ id: 'ada' })\n",
  })
  const { status, out } = repo.tool('convert.ts', 'a')
  assert.equal(status, 0, out)
  assert.equal(repo.read('a/one.ts'), 'export function draw({ size, name }) { return [size, name] }\nexport const who = (it) => it\nexport const none = (it) => it\n/** @param {object[]} list */\nexport const all = (list) => list\n')
})

test('gives an instance of core.wasm the types of the core, and no other module', () => {
  const load = (name: string) => `import { readFileSync } from 'node:fs'\nconst wasm = readFileSync(new URL('./${name}', import.meta.url))\nconst made = await WebAssembly.instantiate(wasm, {})\nexport const core = made.instance.exports\nexport const size = made.instance.exports.memory\n`
  const given = 'export const open = (wasm) => new WebAssembly.Instance(wasm, {}).exports // core.wasm\n'
  using repo = fixture({
    'engine/page/core-abi.d.ts': 'export interface CoreExports { readonly memory: WebAssembly.Memory }\n',
    'engine/page/core.mjs': load('core.wasm'), 'engine/page/other.mjs': load('brotli.wasm'), 'engine/page/given.mjs': given,
    'engine/page/both.mjs': `${load('core.wasm')}export const second = './brotli.wasm'\n`,
  })
  const { status, out } = repo.tool('convert.ts', 'engine/page')
  assert.equal(status, 0, out)
  assert.match(repo.read('engine/page/core.ts'), /core = made\.instance\.exports as unknown as import\('\.\/core-abi\.d\.ts'\)\.CoreExports \/\* .*core\.wasm.* \*\//)
  assert.match(repo.read('engine/page/core.ts'), /size = \(made\.instance\.exports as .*\)\.memory/)
  for (const file of ['other', 'both', 'given']) assert.doesNotMatch(repo.read(`engine/page/${file}.ts`), /CoreExports/)
})

test('--unchecked turns the checker off only where errors are left, after a #! line', () => {
  using repo = fixture({
    'a/good.mjs': 'export const one = 1\n', 'a/bad.mjs': 'export const lost = (thing) => thing\n',
    'a/tool.mjs': '#!/usr/bin/env node\n// A tool.\nexport const lost = (thing) => thing\n',
  })
  repo.commit()
  const { status, out } = repo.tool('convert.ts', 'a', '--unchecked')
  assert.equal(status, 0, out)
  assert.equal(repo.read('a/good.ts'), 'export const one = 1\n')
  assert.match(repo.read('a/bad.ts'), /^\/\/ @ts-nocheck\nexport const lost/)
  assert.match(repo.read('a/tool.ts'), /^#!\/usr\/bin\/env node\n\/\/ @ts-nocheck\n\/\/ A tool\.\n/)
  assert.match(out, /2 converted files still have errors[^\n]*\n {2}a\/(?:bad|tool)\.ts 1\n {2}a\/(?:bad|tool)\.ts 1\n/)
  assert.equal(repo.tool('convert.ts', 'a', '--unchecked', '--no-types').status, 2)
})

test('a @typedef inside a function is not exported', () => {
  using repo = fixture({ 'a/one.mjs': '/** @typedef {{ at: number }} Out */\nexport function f() {\n  /** @typedef {{ at: number }} In */\n  /** @type {In} */\n  const kept = { at: 1 }\n  return kept\n}\n' })
  const { status, out } = repo.tool('convert.ts', 'a')
  assert.equal(status, 0, out)
  assert.match(repo.read('a/one.ts'), /export type Out/)
  assert.doesNotMatch(repo.read('a/one.ts'), /export type In/)
})

test('an import resolves from its own folder only', () => {
  const finder = new ReferenceFinder(new Set(['package.json', 'lib/a.mjs', 'x/user.mjs']), new Map([['lib/a.mjs', 'lib/a.ts']]))
  assert.equal(finder.rewrite('x/user.mjs', "import './lib/a.mjs'").rewritten, 0)
  assert.equal(finder.rewrite('x/user.mjs', "import '../lib/a.mjs'").text, "import '../lib/a.ts'")
  assert.equal(finder.rewrite('x/user.mjs', "run('lib/a.mjs')").text, "run('lib/a.ts')")
  assert.equal(finder.rewrite('x/user.mjs', '`${root}/lib/a.mjs`').text, '`${root}/lib/a.ts`')
})

test('types asked for beside a default import become one line of their own', () => {
  const source = "import a from './a.ts'\nimport make from \"made\"\nimport type { Held } from 'made'\n", at = source.indexOf(' from "made"')
  const beside = (...names: string[]) => names.map((name) => ({ at, length: 0, add: `, { type ${name} }` }))
  assert.deepEqual(apartFromDefault(source, beside('Env', 'Env', 'Page', 'Held')), [{ at: source.indexOf('import make'), length: 0, add: 'import type { Env, Page } from "made"\n' }])
  const other = { at: 0, length: 0, add: "import type { Env } from 'made'\n" }
  assert.deepEqual(apartFromDefault(source, [other, ...beside('Env')]), [other])
})

test('a type added to an import list that ends in a comma leaves one comma', () => {
  assert.equal(oneComma("import {\n  a,\n  type B,\n  type C,,\n} from './a.ts'\nconst holes = [1,, 2]\n"), "import {\n  a,\n  type B,\n  type C,\n} from './a.ts'\nconst holes = [1,, 2]\n")
})

test('a setter that is set in two places gets its type once', () => {
  using repo = fixture({
    'engine/package.json': PACKAGE,
    'engine/size.mjs': "let wide = 0\nexport const box = { set width(v) { wide = v }, wide: () => wide }\nbox.width = 3\nbox.width = 4\n",
  })
  const { status, out } = repo.tool('convert.ts', 'engine/size.mjs')
  assert.equal(status, 0, out)
  assert.match(repo.read('engine/size.ts'), /set width\(v: number\) \{/)
})

test('of changes at one place a repeated type is one, and commas stay', () => {
  const at = (...adds: string[]) => adds.map((add) => ({ at: 9, length: 0, add }))
  assert.deepEqual(onceEach(at(': number', ': number', ',', ' type A', ',', ' type B')), at(': number', ',', ' type A', ',', ' type B'))
})
