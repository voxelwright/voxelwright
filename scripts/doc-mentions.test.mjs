import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { mentions, workingTree } from './doc-mentions.ts'
import { options } from './doc-options.ts'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))

test('renaming only leaves a diagnostic at the documented command, even with a stale comment', () => {
  const page = 'README.md'
  const content = workingTree.read(page)
  const line = content.split('\n').findIndex(line => line.startsWith('npm run check -- --only ')) + 1
  assert.ok(line)
  const fs = {
    ...workingTree,
    read(path) {
      const source = workingTree.read(path)
      return path === 'scripts/check.ts' ? source.replace('    only:', '    // --only\n    selected:') : source
    },
  }
  const ignores = JSON.parse(workingTree.read('guide/mention-ignores.json'))
  assert.deepEqual(mentions(page, content, fs, ignores[page]), [
    `${page}:${line}: unknown --only in scripts/check.ts`,
  ])
})

test('look up scripts, paths, and flags in the documented package', () => {
  const content = [
    '`npm --prefix engine run missing-script`',
    '```sh', 'cd engine', 'node missing-entry', '```',
    '[missing link](guide/missing-page.md)',
    '`python engine/sf/street_sheet.py --not-an-option`',
    '`./target/release/village-master --not-an-option`',
  ].join('\n')
  assert.deepEqual(mentions('README.md', content), [
    'README.md:1: missing npm script missing-script in engine/package.json',
    'README.md:4: missing command file missing-entry',
    'README.md:6: missing link guide/missing-page.md',
    'README.md:7: unknown --not-an-option in engine/sf/street_sheet.py',
    'README.md:8: unknown --not-an-option in services/master/src/config.rs',
  ])
})

test('read parser declarations despite stale comments', () => {
  const snippets = {
    'engine/sf/street_sheet.py': '#!/usr/bin/env python3\n# parser.add_argument("--gone")\nparser.add_argument("--kept")',
    'services/master/src/config.rs': '// #[arg(long = "gone")] pub gone: bool,\n#[arg(long)] pub kept: bool,',
  }
  const fs = {...workingTree, read: path => snippets[path] ?? workingTree.read(path)}
  assert.deepEqual(mentions('README.md', [
    '`engine/sf/street_sheet.py --gone --kept`',
    '`./target/release/village-master --gone --kept`',
  ].join('\n'), fs), [
    'README.md:1: unknown --gone in engine/sf/street_sheet.py',
    'README.md:2: unknown --gone in services/master/src/config.rs',
  ])
})

test('a table of options is read however its type is given', () => {
  for (const typed of ['', ' as const', ' satisfies ParseArgsOptionsConfig']) {
    const source = `import { parseArgs } from 'node:util'\nconst TABLE = { kept: { type: 'string' } }${typed}\nparseArgs({ options: TABLE })\n`
    assert.deepEqual(options('scripts/any.ts', source).map(([name]) => name), ['kept'], typed)
  }
})

test('resolves engine/perf/cli.mjs subcommand flags against the target Perf Lab script', () => {
  const content = [
    '`npm --prefix engine run -s perf -- sim-lab --causes`',
    '`npm --prefix engine run -s perf -- damage run --scene drive --impacts --transitions --causes`',
    '`node engine/perf/cli.mjs sim-lab --scenario all --causes`',
    '`npm --prefix engine run -s perf -- sim-lab --not-a-flag`',
    '`node engine/perf/cli.mjs sim-lab --bogus-flag`',
  ].join('\n')
  assert.deepEqual(mentions('README.md', content), [
    'README.md:4: unknown --not-a-flag in engine/perf/sim-lab.ts',
    'README.md:5: unknown --bogus-flag in engine/perf/sim-lab.ts',
  ])
})
