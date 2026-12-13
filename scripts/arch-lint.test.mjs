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
import { lintWorkspace } from './arch-lint.mjs'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const LINT_SCRIPT = join(REPO_ROOT, 'scripts', 'arch-lint.mjs')

function writeFixture(root, rel, content) {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

function runLintCli(rootDir) {
  return spawnSync(process.execPath, [LINT_SCRIPT, '--root', rootDir], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  })
}

test('real repository passes one-way 3-layer architectural import lint with zero violations', () => {
  const r = runLintCli(REPO_ROOT)
  assert.equal(r.status, 0, `expected real repo to pass arch-lint:\nstdout: ${r.stdout}\nstderr: ${r.stderr}`)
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
  assert.notEqual(cli.status, 0, 'CLI must exit non-zero when engine/ imports kits/ or games/')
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
  assert.notEqual(cli.status, 0, 'CLI must exit non-zero when kits/ imports games/')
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
  assert.notEqual(cli.status, 0, 'CLI must exit non-zero when games/voxels-world/src/ imports places/*')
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
  assert.notEqual(cli.status, 0, 'CLI must exit non-zero when games/sandbox/ imports open-world or voxels-world')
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
  assert.notEqual(cli.status, 0, 'CLI must exit non-zero on advanced import/resolve forms')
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
