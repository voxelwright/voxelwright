// Unit + negative CLI regression tests for the 3-layer one-way architectural import linter (#1508).
// Proves every forbidden import direction fails CI immediately with non-zero exit & actionable message.
//
//   node --test scripts/arch-lint.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { extractSpecifiers, lintWorkspace, prefilterForTokens } from './arch-lint.ts'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const LINT_SCRIPT = join(REPO_ROOT, 'scripts', 'arch-lint.ts')

function writeFixture(root, rel, content) {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

function runLintCli(rootDir) {
  return spawnSync(process.execPath, [LINT_SCRIPT, '--root', rootDir], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  })
}

function cliDiagnostics(r) {
  return `status=${r.status}, signal=${r.signal ?? 'none'}, error=${r.error?.message ?? 'none'}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`
}

test('real repository passes one-way 3-layer architectural import lint with zero violations', () => {
  const r = runLintCli(REPO_ROOT)
  assert.equal(r.status, 0, cliDiagnostics(r))
  assert.match(r.stdout, /arch-lint ok: scanned \d+ files across engine\/, kits\/, games\/ \(0 violations\)/)
})

test('negative: engine/ importing from kits/ or games/ fails CI immediately', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vw-arch-engine-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeFixture(root, 'kits/vehicles/index.ts', 'export const car = 1\n')
  writeFixture(root, 'games/voxels-world/src/index.ts', 'export const world = 1\n')
  writeFixture(
    root,
    'engine/runtime/bad.ts',
    [
      "import { car } from '../../kits/vehicles/index.ts'",
      "export async function leak() { return import('../../games/voxels-world/src/index.ts') }",
      'export const x = car',
    ].join('\n'),
  )

  const cli = runLintCli(root)
  assert.equal(cli.status, 1, cliDiagnostics(cli))
  assert.match(cli.stderr, /engine\/runtime\/bad\.ts:1: \[engine-no-kits-or-games\]/)
  assert.match(cli.stderr, /engine\/runtime\/bad\.ts:2: \[engine-no-kits-or-games\]/)
})

test('negative: kits/ importing from games/ fails CI immediately (including re-exports and new URL)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vw-arch-kits-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeFixture(root, 'games/voxels-world/catalog/index.ts', 'export const fleet = []\n')
  writeFixture(
    root,
    'kits/open-world/bad.ts',
    [
      "export { fleet } from '../../games/voxels-world/catalog/index.ts'",
      "export const placeUrl = new URL('../../games/voxels-world/places/sf/place.json', import.meta.url)",
    ].join('\n'),
  )

  const cli = runLintCli(root)
  assert.equal(cli.status, 1, cliDiagnostics(cli))
  assert.match(cli.stderr, /kits\/open-world\/bad\.ts:1: \[kits-no-games\]/)
  assert.match(cli.stderr, /kits\/open-world\/bad\.ts:2: \[kits-no-games\]/)
})

test('negative: games/voxels-world/src/ importing from places/* fails CI immediately', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vw-arch-places-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeFixture(root, 'games/voxels-world/places/sf/place.json', '{"id":"sf"}\n')
  writeFixture(
    root,
    'games/voxels-world/src/bad-place-import.ts',
    "import sf from '../places/sf/place.json'\nexport const id = sf.id\n",
  )

  const cli = runLintCli(root)
  assert.equal(cli.status, 1, cliDiagnostics(cli))
  assert.match(cli.stderr, /games\/voxels-world\/src\/bad-place-import\.ts:1: \[voxels-world-src-no-places\]/)
})

test('negative: games/sandbox/ importing from games/voxels-world/ or kits/open-world/ fails CI immediately', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vw-arch-sandbox-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeFixture(root, 'kits/open-world/index.ts', 'export const ow = 1\n')
  writeFixture(root, 'games/voxels-world/src/index.ts', 'export const vw = 1\n')
  writeFixture(
    root,
    'games/sandbox/bad.ts',
    [
      "import { ow } from '../../kits/open-world/index.ts'",
      "import { vw } from '../voxels-world/src/index.ts'",
      'export const bad = ow + vw',
    ].join('\n'),
  )

  const cli = runLintCli(root)
  assert.equal(cli.status, 1, cliDiagnostics(cli))
  assert.match(cli.stderr, /games\/sandbox\/bad\.ts:1: \[sandbox-decoupled\]/)
  assert.match(cli.stderr, /games\/sandbox\/bad\.ts:2: \[sandbox-decoupled\]/)
})

test('negative: import() type nodes, import = require, require.resolve, and import.meta.resolve are all caught', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vw-arch-advanced-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeFixture(root, 'kits/vehicles/index.ts', 'export interface Car { id: string }\n')
  writeFixture(
    root,
    'engine/runtime/sneaky.ts',
    [
      "export type SneakyCar = import('../../kits/vehicles/index.ts').Car",
      "import eq = require('../../kits/vehicles/index.ts')",
      "export const a = require.resolve('../../kits/vehicles/index.ts')",
      "export const b = import.meta.resolve('../../kits/vehicles/index.ts')",
      'export const c = eq',
    ].join('\n'),
  )

  const cli = runLintCli(root)
  assert.equal(cli.status, 1, cliDiagnostics(cli))
  assert.match(cli.stderr, /engine\/runtime\/sneaky\.ts:1: \[engine-no-kits-or-games\] forbidden import-type/)
  assert.match(cli.stderr, /engine\/runtime\/sneaky\.ts:2: \[engine-no-kits-or-games\] forbidden import-equals/)
  assert.match(cli.stderr, /engine\/runtime\/sneaky\.ts:3: \[engine-no-kits-or-games\] forbidden require-resolve/)
  assert.match(cli.stderr, /engine\/runtime\/sneaky\.ts:4: \[engine-no-kits-or-games\] forbidden import-meta-resolve/)
})

test('valid one-way imports pass and comments/strings mentioning other layers do not false-positive', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vw-arch-valid-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeFixture(
    root,
    'engine/runtime/index.ts',
    [
      '// Docs mention: kits/vehicles/index.ts and games/voxels-world/src/index.ts',
      'export const docHint = "See ../../kits/vehicles/index.ts or ../../games/sandbox/main.ts"',
      'export function createEngine() { return {} }',
    ].join('\n'),
  )
  writeFixture(
    root,
    'kits/vehicles/index.ts',
    "import { createEngine } from '../../engine/runtime/index.ts'\nexport const kit = () => createEngine()\n",
  )
  writeFixture(
    root,
    'games/sandbox/main.ts',
    [
      "import { createEngine } from '../../engine/runtime/index.ts'",
      "import { kit } from '../../kits/vehicles/index.ts'",
      'export const run = () => [createEngine(), kit()]',
    ].join('\n'),
  )
  writeFixture(
    root,
    'games/voxels-world/src/runtime.ts',
    [
      "import { createEngine } from '../../../engine/runtime/index.ts'",
      "import { kit } from '../../../kits/vehicles/index.ts'",
      'export const run = () => [createEngine(), kit()]',
    ].join('\n'),
  )

  const result = lintWorkspace(root)
  assert.equal(result.scannedFiles, 4)
  assert.deepEqual(result.violations, [])
})

test('escaped imports still reach the AST even when the raw token is absent', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vw-arch-escapes-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const cases = [
    ['engine/runtime/a.ts', 'kits', "import '../../\\u006bits/vehicles/index.ts'", 'kits/vehicles/index.ts'],
    ['engine/runtime/b.ts', 'games', "import '../../\\x67ames/voxels-world/src/index.ts'", 'games/voxels-world/src/index.ts'],
    ['engine/runtime/c.ts', 'kits', "import '../../k\\its/vehicles/index.ts'", 'kits/vehicles/index.ts'],
    ['engine/runtime/d.ts', 'kits', "import '../../ki\\\nts/vehicles/index.ts'", 'kits/vehicles/index.ts'],
    ['engine/runtime/e.js', 'kits', "require('../../\\153its/vehicles/index.js')", 'kits/vehicles/index.js'],
    ['games/sandbox/f.ts', 'open-world', 'import(`../../kits/open\\-world/index.ts`)', 'kits/open-world/index.ts'],
    ['games/voxels-world/src/g.ts', 'places', "import '../p\\laces/sf/place.json'", 'games/voxels-world/places/sf/place.json'],
  ]
  for (const [file, token, source] of cases) {
    writeFixture(root, file, source)
    assert.ok(!source.includes(token))
    assert.match(source, prefilterForTokens([token]))
  }
  const { violations } = lintWorkspace(root)
  assert.deepEqual(violations.map(({ file, target }) => [file, target]), cases.map(([file, , , target]) => [file, target]))
})

test('prefilter skips unrelated text and accepts all line continuations', () => {
  const filter = prefilterForTokens(['kits', 'games'])
  assert.doesNotMatch("import './local.ts'\nconst tab = '\\t'", filter)
  for (const token of ['kits', 'games']) assert.match(token, filter)
  for (const newline of ['\n', '\r', '\r\n', '\u2028', '\u2029']) assert.match('ki\\' + newline + 'ts', filter)
  assert.doesNotMatch('axb', prefilterForTokens(['a.b']))
})

test('mixed workspace matches full AST extraction including scan count and ordered diagnostics', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vw-arch-mixed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = {
    'engine/clean.ts': "import './local.ts'",
    'engine/comment.ts': "// import '../kits/a.ts'\nconst example = 'games/demo'",
    'engine/leak.ts': "\nimport '../kits/a.ts'\nrequire('../games/b.js')",
    'games/demo/free.ts': "import './local.ts'",
    'games/sandbox/leak.ts': "import '../voxels-world/index.ts'",
    'games/voxels-world/src/leak.ts': "import '../places/a.ts'",
    'kits/leak.ts': "export * from '../games/b.js'",
  }
  for (const [file, source] of Object.entries(files)) writeFixture(root, file, source)
  const actual = lintWorkspace(root)
  assert.equal(actual.scannedFiles, Object.keys(files).length)
  assert.equal(actual.violations.length, 5)
  assert.deepEqual(extractSpecifiers('engine/clean.ts', files['engine/clean.ts']), [
    { specifier: './local.ts', line: 1, kind: 'import' },
  ])

  // Force every active rule through the AST without shifting any source positions.
  for (const [file, source] of Object.entries(files)) {
    writeFixture(root, file, source + '\n// kits games places voxels-world open-world')
  }
  assert.deepEqual(actual, lintWorkspace(root))
})
