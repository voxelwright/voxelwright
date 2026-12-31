import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { component, uncovered } from './doc-coverage.ts'
import { navigation, pageProblems, site } from './doc-site.ts'
import { mentions } from './doc-mentions.ts'
import { fileURLToPath, pathToFileURL } from 'node:url'

const execFileAsync = promisify(execFile)
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
process.chdir(REPO_ROOT)

const bindings = {
  'guide/engine-page.md': {'engine/page/march.ts': 'lines:^export'},
  'engine/kit/README.md': {'engine/kit/package.json': ['exports']},
  'master/README.md': {'master/src/config.rs': 'lines:^pub'},
}

test('engine, kits, games, and services parts are components of their own', () => {
  assert.equal(component('engine/page/march.ts'), 'engine/page')
  assert.equal(component('engine/runtime/create-engine.ts'), 'engine/runtime')
  assert.equal(component('kits/vehicles/index.ts'), 'kits/vehicles')
  assert.equal(component('games/voxels-world/src/runtime.ts'), 'games/voxels-world')
  assert.equal(component('services/master/src/lib.rs'), 'services/master')
  assert.equal(component('engine/serve.ts'), 'engine')
  assert.equal(component('master/src/lib.rs'), 'master')
  assert.equal(component('package.json'), null)
})

test('a source change with no page touched fails and names the pages', () => {
  assert.deepEqual(uncovered(['engine/page/sky.ts'], bindings, new Set()), [
    {name: 'engine/page', files: ['engine/page/sky.ts'], pages: ['guide/engine-page.md']},
  ])
})

test('touching a page or its stamp covers the component', () => {
  assert.deepEqual(uncovered(['engine/page/sky.ts'], bindings, new Set(['guide/engine-page.md'])), [])
  assert.deepEqual(uncovered(['engine/kit/src/x.js', 'engine/kit/README.md'], bindings, new Set(['engine/kit/README.md'])), [])
})

test('tests, assets and lockfiles ask for no review; an undocumented component is named', () => {
  const quiet = ['engine/page/sky.test.ts', 'master/tests/limits.rs', 'engine/kit/fonts/a.woff2', 'master/Cargo.lock']
  assert.deepEqual(uncovered(quiet, bindings, new Set()), [])
  assert.deepEqual(uncovered(['engine/mind/brain.ts'], bindings, new Set()), [
    {name: 'engine/mind', files: ['engine/mind/brain.ts'], pages: []},
  ])
})

test('a guide page needs frontmatter, MDX comments and no H1', () => {
  assert.deepEqual(pageProblems('guide/a.md', '# A\n\nText.\n'), ['guide/a.md: start with YAML frontmatter holding a title and a description'])
  assert.deepEqual(pageProblems('guide/a.md', '---\ntitle: A\ndescription: The A: b\n---\n\n# A\n\n<!-- x -->\n'), [
    'guide/a.md: quote the frontmatter description, or drop its colon',
    'guide/a.md: Mintlify reads pages as MDX; use {/* comment */}, not <!-- comment -->',
    'guide/a.md: the frontmatter title is the page heading; start sections at ##',
  ])
  assert.deepEqual(pageProblems('guide/a.md', '---\ntitle: A\ndescription: "The A: b"\n---\n\nUse `<!-- x -->`.\n\n```sh\n# a comment\n```\n'), [])
})

test('every guide page is in the navigation once, and every listed page exists', () => {
  const docs = JSON.stringify({navigation: {groups: [{group: 'A', pages: ['a', {group: 'B', pages: ['b', 'gone']}]}, {group: 'C', pages: ['a']}]}})
  assert.deepEqual(navigation(JSON.parse(docs)), ['a', 'b', 'gone', 'a'])
  assert.deepEqual(site(['guide/a.md', 'guide/b.md', 'guide/new.md', 'README.md'], docs), [
    'guide/new.md is missing from the navigation in guide/docs.json',
    'guide/docs.json lists gone, which has no page',
    'guide/docs.json lists a twice',
  ])
})

test('a guide page links pages as /slug and repository files by GitHub URL', () => {
  const content = [
    '[ok](/engine) [ok](/engine#frames) [ok](https://github.com/voxelwright/voxelwright/blob/main/engine/README.md)',
    '[relative](engine.md) [up](../AGENTS.md)',
    '[gone](/no-such-page) [gone](https://github.com/voxelwright/voxelwright/blob/main/no/such.md)',
  ].join('\n')
  assert.deepEqual(mentions('guide/x.md', content), [
    'guide/x.md:2: link engine.md: link a guide page as /slug and a repository file by its https://github.com/voxelwright/voxelwright URL',
    'guide/x.md:2: link ../AGENTS.md: link a guide page as /slug and a repository file by its https://github.com/voxelwright/voxelwright URL',
    'guide/x.md:3: missing page /no-such-page',
    'guide/x.md:3: missing link no/such.md',
  ])
})

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trimEnd()
}

function writeFile(root, rel, content) {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

function makeCoverageRepo({ withRemote = true } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'vw-doc-cov-'))
  const repo = join(scratch, 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-b', 'main')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  copyFileSync(join(REPO_ROOT, 'scripts/doc-coverage.ts'), join(repo, 'scripts/doc-coverage.ts'))
  writeFile(repo, 'guide/bindings.json', JSON.stringify(bindings, null, 2) + '\n')
  writeFile(repo, 'guide/stamps.json', '{}\n')
  writeFile(repo, 'guide/engine-page.md', '# Engine page\n')
  writeFile(repo, 'master/README.md', '# Master\n')
  writeFile(repo, 'engine/page/march.ts', 'export const a = 1\n')
  writeFile(repo, 'master/src/config.rs', 'pub const X: u32 = 1;\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'base')
  if (withRemote) {
    const bare = join(scratch, 'origin.git')
    git(scratch, 'init', '--bare', bare)
    git(repo, 'remote', 'add', 'origin', bare)
    git(repo, 'push', '-u', 'origin', 'main')
  }
  return { scratch, repo }
}

function cleanCoverageEnv(env = {}) {
  const cleanEnv = { ...process.env }
  for (const key of ['CI', 'GITHUB_ACTIONS', 'GITHUB_EVENT_NAME', 'GITHUB_EVENT_PATH', 'GITHUB_BASE_REF', 'GITHUB_REF', 'GITHUB_REPOSITORY', 'GITHUB_API_URL', 'GITHUB_TOKEN', 'GH_TOKEN']) {
    delete cleanEnv[key]
  }
  return { ...cleanEnv, ...env }
}

function runCoverage(repo, { args = [], env = {}, scriptPath = join(repo, 'scripts/doc-coverage.ts') } = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: cleanCoverageEnv(env),
  })
}

async function runCoverageAsync(repo, { args = [], env = {} } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [join(repo, 'scripts/doc-coverage.ts'), ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: cleanCoverageEnv(env),
    })
    return { status: 0, stdout, stderr }
  } catch (err) {
    return { status: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

test('pull_request honors Docs-unchanged in a commit message and in the PR body', () => {
  const { scratch, repo } = makeCoverageRepo()
  try {
    const baseSha = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'checkout', '-b', 'feature/test')
    writeFile(repo, 'engine/page/sky.ts', 'export const sky = 1\n')
    git(repo, 'add', 'engine/page/sky.ts')
    git(repo, 'commit', '-m', '[#375] internal sky tweak\n\nDocs-unchanged: internal helper not documented')
    const headSha = git(repo, 'rev-parse', 'HEAD')
    // Simulate GitHub Actions' pull_request merge commit checkout.
    git(repo, 'checkout', '--detach', baseSha)
    git(repo, 'merge', '--no-ff', headSha, '-m', `Merge ${headSha} into ${baseSha}`)

    const eventPath = join(scratch, 'pr-event.json')
    writeFileSync(eventPath, JSON.stringify({
      pull_request: { body: '', base: { sha: baseSha }, head: { sha: headSha } },
    }))
    const res = runCoverage(repo, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_BASE_REF: 'main',
        GITHUB_EVENT_PATH: eventPath,
      },
    })
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
    assert.match(res.stdout, /Docs-unchanged.*engine\/page/)

    // A PR whose commits have no excuse still honors Docs-unchanged in the PR body (including CRLF).
    git(repo, 'checkout', '-b', 'feature/pr-body-only', baseSha)
    writeFile(repo, 'engine/page/sky.ts', 'export const sky = 2\n')
    git(repo, 'add', 'engine/page/sky.ts')
    git(repo, 'commit', '-m', '[#375] internal sky tweak without commit excuse')
    const headSha2 = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'checkout', '--detach', baseSha)
    git(repo, 'merge', '--no-ff', headSha2, '-m', `Merge ${headSha2} into ${baseSha}`)
    writeFileSync(eventPath, JSON.stringify({
      pull_request: { body: 'Summary\r\n\r\nDocs-unchanged: body excuse\r\n', base: { sha: baseSha }, head: { sha: headSha2 } },
    }))
    const bodyRes = runCoverage(repo, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_BASE_REF: 'main',
        GITHUB_EVENT_PATH: eventPath,
      },
    })
    assert.equal(bodyRes.status, 0, `expected PR body excuse to pass\nstdout: ${bodyRes.stdout}\nstderr: ${bodyRes.stderr}`)
    assert.match(bodyRes.stdout, /Docs-unchanged \(covers engine\/page\): body excuse/)

    // A shallow depth-1 actions/checkout of refs/pull/1/merge still deepens and reads commit excuses.
    git(repo, 'checkout', '--detach', baseSha)
    git(repo, 'merge', '--no-ff', headSha, '-m', `Merge ${headSha} into ${baseSha}`)
    git(repo, 'push', 'origin', 'HEAD:refs/pull/1/merge')
    const shallowPr = join(scratch, 'shallow-pr')
    mkdirSync(shallowPr, { recursive: true })
    git(shallowPr, 'init')
    git(shallowPr, 'remote', 'add', 'origin', join(scratch, 'origin.git'))
    git(shallowPr, 'fetch', '--no-tags', '--depth=1', 'origin', '+refs/pull/1/merge:refs/remotes/pull/1/merge')
    git(shallowPr, 'checkout', '--detach', 'FETCH_HEAD')
    writeFileSync(eventPath, JSON.stringify({
      pull_request: { number: 1, body: '', base: { sha: baseSha }, head: { sha: headSha } },
    }))
    const shallowRes = runCoverage(shallowPr, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_BASE_REF: 'main',
        GITHUB_REF: 'refs/pull/1/merge',
        GITHUB_EVENT_PATH: eventPath,
      },
    })
    assert.equal(shallowRes.status, 0, `expected shallow PR checkout to deepen and pass\nstdout: ${shallowRes.stdout}\nstderr: ${shallowRes.stderr}`)
    assert.match(shallowRes.stdout, /Docs-unchanged \(covers engine\/page\): internal helper not documented/)

    // At depth 2 the merge base is there at once, but the branch's earlier commits are not:
    // the excuse in the first of two commits must still be found.
    git(repo, 'checkout', '-b', 'feature/two-commits', headSha)
    writeFile(repo, 'engine/page/sky.ts', 'export const sky = 3\n')
    git(repo, 'add', 'engine/page/sky.ts')
    git(repo, 'commit', '-m', '[#2877] a later commit with no excuse')
    const headSha3 = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'checkout', '--detach', baseSha)
    git(repo, 'merge', '--no-ff', headSha3, '-m', `Merge ${headSha3} into ${baseSha}`)
    git(repo, 'push', 'origin', 'HEAD:refs/pull/2/merge')
    const depthTwo = join(scratch, 'depth-two')
    mkdirSync(depthTwo, { recursive: true })
    git(depthTwo, 'init')
    git(depthTwo, 'remote', 'add', 'origin', pathToFileURL(join(scratch, 'origin.git')).href)
    git(depthTwo, 'fetch', '--no-tags', '--depth=2', 'origin', '+refs/pull/2/merge:refs/remotes/pull/2/merge')
    git(depthTwo, 'checkout', '--detach', 'FETCH_HEAD')
    assert.equal(git(depthTwo, 'log', '--format=%s', 'HEAD^2'), '[#2877] a later commit with no excuse', 'the checkout must not hold the first commit yet')
    writeFileSync(eventPath, JSON.stringify({
      pull_request: { number: 2, body: '', base: { sha: baseSha }, head: { sha: headSha3 } },
    }))
    const depthTwoRes = runCoverage(depthTwo, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_BASE_REF: 'main',
        GITHUB_REF: 'refs/pull/2/merge',
        GITHUB_EVENT_PATH: eventPath,
      },
    })
    assert.equal(depthTwoRes.status, 0, `expected a depth-2 checkout to deepen past its first commit\nstdout: ${depthTwoRes.stdout}\nstderr: ${depthTwoRes.stderr}`)
    assert.match(depthTwoRes.stdout, /Docs-unchanged \(covers engine\/page\): internal helper not documented/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('push to main compares against the event before commit instead of HEAD', () => {
  const { scratch, repo } = makeCoverageRepo()
  try {
    const beforeSha = git(repo, 'rev-parse', 'HEAD')
    writeFile(repo, 'engine/page/sky.ts', 'export const sky = 1\n')
    git(repo, 'add', 'engine/page/sky.ts')
    git(repo, 'commit', '-m', '[#375] uncovered source change')
    git(repo, 'push', 'origin', 'main')
    const afterSha = git(repo, 'rev-parse', 'HEAD')

    const eventPath = join(scratch, 'push-event.json')
    writeFileSync(eventPath, JSON.stringify({ before: beforeSha, after: afterSha }))
    const res = runCoverage(repo, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_PATH: eventPath,
      },
    })
    assert.equal(res.status, 1, `expected push without docs/excuse to fail\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
    assert.match(res.stderr, /engine\/page/)

    // A push whose commit carries Docs-unchanged passes against before.
    const before2 = afterSha
    writeFile(repo, 'engine/page/sky.ts', 'export const sky = 2\n')
    git(repo, 'add', 'engine/page/sky.ts')
    git(repo, 'commit', '-m', '[#375] internal tweak\n\nDocs-unchanged: push commit excuse')
    git(repo, 'push', 'origin', 'main')
    const after2 = git(repo, 'rev-parse', 'HEAD')
    writeFileSync(eventPath, JSON.stringify({ before: before2, after: after2 }))
    const excused = runCoverage(repo, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_PATH: eventPath,
      },
    })
    assert.equal(excused.status, 0, `expected excused push to pass\nstdout: ${excused.stdout}\nstderr: ${excused.stderr}`)
    assert.match(excused.stdout, /Docs-unchanged \(covers engine\/page\): push commit excuse/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('missing origin/main fails in CI and skips locally', () => {
  const { scratch, repo } = makeCoverageRepo({ withRemote: false })
  try {
    const ci = runCoverage(repo, { env: { CI: 'true' } })
    assert.equal(ci.status, 1, `expected missing origin/main to fail in CI\nstdout: ${ci.stdout}\nstderr: ${ci.stderr}`)
    assert.match(ci.stderr, /origin\/main/)

    const local = runCoverage(repo)
    assert.equal(local.status, 0, `expected missing origin/main to skip locally\nstdout: ${local.stdout}\nstderr: ${local.stderr}`)
    assert.match(local.stdout, /skipped/i)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('Docs-unchanged output names every component the excuse covered', () => {
  const { scratch, repo } = makeCoverageRepo()
  try {
    git(repo, 'checkout', '-b', 'feature/multi')
    writeFile(repo, 'engine/page/sky.ts', 'export const sky = 1\n')
    writeFile(repo, 'master/src/lib.rs', 'pub fn f() {}\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', '[#375] internal changes\n\nDocs-unchanged: internal refactor across two crates')

    const res = runCoverage(repo)
    assert.equal(res.status, 0, `expected exit 0\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
    assert.match(res.stdout, /engine\/page/)
    assert.match(res.stdout, /master/)
    assert.match(res.stdout, /internal refactor across two crates/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('docs.ts prints clean help and actionable errors without stack traces', () => {
  const runDocs = (...args) => spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/docs.ts'), ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })

  const help = runDocs('--help')
  assert.equal(help.status, 0, `expected --help exit 0, got ${help.status}\nstderr: ${help.stderr}`)
  assert.match(help.stdout, /node scripts\/docs\.ts/)
  assert.doesNotMatch(help.stderr, /\n\s+at /)

  const wrongAction = runDocs('verify', 'guide/checks.md')
  assert.notEqual(wrongAction.status, 0)
  assert.doesNotMatch(wrongAction.stderr, /\n\s+at /)
  assert.match(wrongAction.stderr, /generated/i)
  assert.match(wrongAction.stderr, /node scripts\/docs\.ts generate guide\/checks\.md/)

  const wrongGen = runDocs('generate', 'guide/documentation.md')
  assert.notEqual(wrongGen.status, 0)
  assert.doesNotMatch(wrongGen.stderr, /\n\s+at /)
  assert.match(wrongGen.stderr, /node scripts\/docs\.ts verify guide\/documentation\.md/)

  const unknown = runDocs('bogus')
  assert.notEqual(unknown.status, 0)
  assert.doesNotMatch(unknown.stderr, /\n\s+at /)
  assert.match(unknown.stderr, /node scripts\/docs\.ts/)
})

/** A repository with two hand-written and two generated pages, none of them stamped, and docs.ts to run in it. */
function docsFixture() {
  const root = mkdtempSync(join(tmpdir(), 'vw-docs-pages-'))
  git(root, 'init', '-b', 'main')
  mkdirSync(join(root, 'scripts'), { recursive: true })
  for (const file of ['docs.ts', 'doc-options.ts', 'doc-mentions.ts', 'doc-site.ts', 'json-merge.mjs']) {
    copyFileSync(join(REPO_ROOT, 'scripts', file), join(root, 'scripts', file))
  }
  const json = (rel, value) => writeFile(root, rel, JSON.stringify(value) + '\n')
  json('package.json', { scripts: { check: 'true' } })
  json('engine/package.json', {})
  writeFile(root, 'engine/page/plugins.ts', 'export interface Pass { name: string }\n')
  writeFile(root, 'scripts/check.ts', '')
  writeFile(root, 'scripts/checks.mjs', "export const CHECKS = [{ name: 'docs' }]\n")
  writeFile(root, 'src.txt', 'fact\n')
  json('guide/bindings.json', {
    'guide/one.md': { 'src.txt': 'file' }, 'guide/two.md': { 'src.txt': 'file' },
    'guide/checks.md': { 'scripts/checks.mjs': 'checks' }, 'guide/plugin-types.md': { 'engine/page/plugins.ts': 'types' },
  })
  json('guide/stamps.json', {})
  json('guide/mention-ignores.json', { 'guide/checks.md': { '--only': 'the fixture has no check runner' }, 'guide/plugin-types.md': { '/render-passes': 'not in the fixture' } })
  json('guide/docs.json', { navigation: { groups: [{ group: 'G', pages: ['one', 'two', 'checks', 'plugin-types'] }] } })
  for (const name of ['one', 'two', 'checks', 'plugin-types']) writeFile(root, `guide/${name}.md`, `---\ntitle: ${name}\ndescription: A page.\n---\n\nText.\n`)
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'pages')
  return {
    root,
    run: (...args) => spawnSync(process.execPath, [join(root, 'scripts/docs.ts'), ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, NODE_PATH: join(REPO_ROOT, 'engine', 'node_modules') },
    }),
    stamped: () => Object.keys(JSON.parse(readFileSync(join(root, 'guide/stamps.json'), 'utf8'))),
    changed: () => git(root, 'status', '--porcelain').trim(),
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  }
}

test('docs.ts verify and generate take one page or several (#2883)', () => {
  using docs = docsFixture()
  const ok = (args, stdout, stamped) => {
    const res = docs.run(...args)
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, stdout)
    assert.deepEqual(docs.stamped(), stamped)
  }
  ok(['verify', 'guide/one.md'], 'Verified guide/one.md\n', ['guide/one.md'])
  // A page named twice is verified once, and the order given is kept.
  ok(['verify', 'guide/two.md', 'guide/one.md', 'guide/two.md'], 'Verified guide/two.md\nVerified guide/one.md\n', ['guide/one.md', 'guide/two.md'])
  ok(['generate', 'guide/checks.md', 'guide/plugin-types.md'], 'Verified guide/checks.md\nVerified guide/plugin-types.md\n', ['guide/checks.md', 'guide/one.md', 'guide/plugin-types.md', 'guide/two.md'])
  assert.match(readFileSync(join(docs.root, 'guide/checks.md'), 'utf8'), /\| `docs` \| ci \|/)
  assert.match(readFileSync(join(docs.root, 'guide/plugin-types.md'), 'utf8'), /export interface Pass/)
})

test('docs.ts refuses a bad page list before it writes anything (#2883)', () => {
  using docs = docsFixture()
  for (const [args, ...errors] of [
    [['verify'], /"verify" needs at least one page path: run `node scripts\/docs\.ts verify PAGE \[PAGE \.\.\.\]`/],
    [['generate'], /"generate" needs at least one page path: run `node scripts\/docs\.ts generate PAGE \[PAGE \.\.\.\]`/],
    [['verify', 'guide/one.md', 'guide/none.md'], /"guide\/none\.md" is not in guide\/bindings\.json/],
    [['verify', 'guide/one.md', 'guide/checks.md', 'guide/none.md'], /"guide\/checks\.md" is a generated page/, /"guide\/none\.md" is not in/],
    [['generate', 'guide/checks.md', 'guide/one.md'], /"guide\/one\.md" is not a generated page/],
  ]) {
    const res = docs.run(...args)
    assert.equal(res.status, 2, `${args}: ${res.stderr}`)
    for (const error of errors) assert.match(res.stderr, error)
    assert.equal(res.stdout, '')
    assert.equal(docs.changed(), '', `${args} wrote to the repository`)
  }
})

test('docs.ts verify exits 1 when one of several pages does not hold, and names only the ones it stamped (#2883)', () => {
  using docs = docsFixture()
  writeFile(docs.root, 'guide/one.md', '---\ntitle: one\n---\n\nText.\n')
  const res = docs.run('verify', 'guide/one.md', 'guide/two.md')
  assert.equal(res.status, 1, res.stderr)
  assert.match(res.stderr, /STALE guide\/one\.md\n.*frontmatter needs a description/)
  assert.equal(res.stdout, 'Verified guide/two.md\n')
  assert.deepEqual(docs.stamped(), ['guide/two.md'])
})

test('docs.ts inventory includes guide/*.mdx pages', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'vw-docs-mdx-'))
  try {
    git(scratch, 'init', '-b', 'main')
    mkdirSync(join(scratch, 'scripts'), { recursive: true })
    for (const file of ['docs.ts', 'doc-options.ts', 'doc-mentions.ts', 'doc-site.ts', 'json-merge.mjs']) {
      copyFileSync(join(REPO_ROOT, 'scripts', file), join(scratch, 'scripts', file))
    }
    writeFile(scratch, 'engine/package.json', '{}\n')
    writeFile(scratch, 'guide/bindings.json', '{}\n')
    writeFile(scratch, 'guide/stamps.json', '{}\n')
    writeFile(scratch, 'guide/mention-ignores.json', '{}\n')
    writeFile(scratch, 'guide/docs.json', JSON.stringify({ navigation: { groups: [{ group: 'G', pages: [] }] } }) + '\n')
    writeFile(scratch, 'guide/sample.mdx', '---\ntitle: Sample\ndescription: A sample mdx page.\n---\n\nText.\n')

    const res = spawnSync(process.execPath, [join(scratch, 'scripts/docs.ts'), 'mentions'], {
      cwd: scratch,
      encoding: 'utf8',
      env: { ...process.env, NODE_PATH: join(REPO_ROOT, 'engine', 'node_modules') },
    })
    assert.equal(res.status, 1, `expected unbound guide/sample.mdx to fail inventory\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
    assert.match(res.stderr, /guide\/sample\.mdx needs a source in guide\/bindings\.json/)
    assert.match(res.stderr, /guide\/sample\.mdx is missing from the navigation in guide\/docs\.json/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('guide/documentation.md lists all five CI docs checks', () => {
  const doc = readFileSync(join(REPO_ROOT, 'guide/documentation.md'), 'utf8')
  assert.doesNotMatch(doc, /Three checks run in `npm run check -- --ci`/i)
  for (const name of ['skills', 'docs', 'docs-mentions', 'docs-coverage', 'docs-site']) {
    assert.match(doc, new RegExp(`\\*\\*\\\`${name}\\\`\\*\\*`), `expected guide/documentation.md to list ${name}`)
  }
})

test('setup docs include Playwright Chromium on Linux and uv', () => {
  for (const rel of ['CONTRIBUTING.md', 'engine/README.md']) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    assert.match(text, /npx playwright install chromium/, `${rel} should document npx playwright install chromium`)
    assert.match(text, /\buv\b/, `${rel} should document uv`)
  }
})

test('the bay README runs mapped_water.py by its path from the repository root', () => {
  // The sound README's command is checked by the docs gate (node scripts/docs.ts: missing command file).
  const bayReadme = readFileSync(join(REPO_ROOT, 'engine/bay/README.md'), 'utf8')
  assert.doesNotMatch(bayReadme, /`python mapped_water\.py\b/)
  assert.match(bayReadme, /engine\/bay\/mapped_water\.py/)
})

test('doc-coverage runs when invoked through a symlinked path (macOS tmpdir)', () => {
  const { scratch, repo } = makeCoverageRepo()
  try {
    git(repo, 'checkout', '-b', 'feature/symlink')
    writeFile(repo, 'engine/page/sky.ts', 'export const sky = 1\n')
    git(repo, 'add', 'engine/page/sky.ts')
    git(repo, 'commit', '-m', '[#375] uncovered change')

    const linkedRepo = join(scratch, 'linked-repo')
    symlinkSync(repo, linkedRepo)
    const res = runCoverage(linkedRepo, { scriptPath: join(linkedRepo, 'scripts/doc-coverage.ts') })
    assert.equal(res.status, 1, `expected symlinked invocation to run and fail\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
    assert.match(res.stderr, /engine\/page/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('push and rerun PR checks honor PR-body Docs-unchanged via GitHub API and ignore unmerged PRs', async () => {
  const { scratch, repo } = makeCoverageRepo()
  let prResponses = {}
  const server = createServer((req, res) => {
    const body = prResponses[req.url]
    if (body === undefined) {
      res.writeHead(404)
      res.end('{}')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const apiUrl = `http://127.0.0.1:${server.address().port}`
  try {
    const beforeSha = git(repo, 'rev-parse', 'HEAD')
    writeFile(repo, 'engine/page/sky.ts', 'export const sky = 1\n')
    git(repo, 'add', 'engine/page/sky.ts')
    git(repo, 'commit', '-m', '[#375] merged commit without commit-message excuse')
    git(repo, 'push', 'origin', 'main')
    const afterSha = git(repo, 'rev-parse', 'HEAD')

    const eventPath = join(scratch, 'push-api.json')
    writeFileSync(eventPath, JSON.stringify({ before: beforeSha, after: afterSha }))

    // An unmerged closed PR cannot excuse a push to main.
    prResponses = {
      [`/repos/owner/repo/commits/${afterSha}/pulls`]: [
        { number: 99, merged_at: null, body: 'Docs-unchanged: unmerged spoof' },
      ],
    }
    const unmerged = await runCoverageAsync(repo, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_API_URL: apiUrl,
      },
    })
    assert.equal(unmerged.status, 1, `expected unmerged PR body to be ignored\nstdout: ${unmerged.stdout}\nstderr: ${unmerged.stderr}`)

    // A merged PR whose body has Docs-unchanged excuses the push to main.
    prResponses = {
      [`/repos/owner/repo/commits/${afterSha}/pulls`]: [
        { number: 100, merged_at: '2026-12-01T00:00:00Z', body: 'Summary\r\nDocs-unchanged: excused in PR body\r\n' },
      ],
    }
    const merged = await runCoverageAsync(repo, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_API_URL: apiUrl,
      },
    })
    assert.equal(merged.status, 0, `expected merged PR body excuse to pass on push\nstdout: ${merged.stdout}\nstderr: ${merged.stderr}`)
    assert.match(merged.stdout, /Docs-unchanged \(covers engine\/page\): excused in PR body/)

    // A custom-message squash push with an empty PR body still honors a merged PR's commit-message excuse.
    prResponses = {
      [`/repos/owner/repo/commits/${afterSha}/pulls`]: [
        { number: 103, merged_at: '2026-12-01T00:00:00Z', body: 'No excuse in body' },
      ],
      '/repos/owner/repo/pulls/103/commits?per_page=100': [
        { commit: { message: '[#375] work\n\nDocs-unchanged: PR commit excuse' } },
      ],
    }
    const prCommitExcuse = await runCoverageAsync(repo, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_API_URL: apiUrl,
      },
    })
    assert.equal(prCommitExcuse.status, 0, `expected merged PR commit excuse to pass on push\nstdout: ${prCommitExcuse.stdout}\nstderr: ${prCommitExcuse.stderr}`)
    assert.match(prCommitExcuse.stdout, /Docs-unchanged \(covers engine\/page\): PR commit excuse/)

    // A PR rerun with a stale empty event payload reads the updated PR body from the API.
    const prEventPath = join(scratch, 'pr-stale.json')
    writeFileSync(prEventPath, JSON.stringify({
      pull_request: { number: 101, body: '', base: { sha: beforeSha }, head: { sha: afterSha } },
    }))
    prResponses = {
      '/repos/owner/repo/pulls/101': { number: 101, body: 'Docs-unchanged: added after rerun' },
    }
    const prRerun = await runCoverageAsync(repo, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: prEventPath,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_API_URL: apiUrl,
      },
    })
    assert.equal(prRerun.status, 0, `expected PR rerun API body lookup to pass\nstdout: ${prRerun.stdout}\nstderr: ${prRerun.stderr}`)
    assert.match(prRerun.stdout, /Docs-unchanged \(covers engine\/page\): added after rerun/)

    // A PR rerun after REMOVING Docs-unchanged from the PR body fails despite the stale event payload.
    const prRemovedPath = join(scratch, 'pr-removed.json')
    writeFileSync(prRemovedPath, JSON.stringify({
      pull_request: { number: 102, body: 'Docs-unchanged: stale deleted excuse', base: { sha: beforeSha }, head: { sha: afterSha } },
    }))
    prResponses = {
      '/repos/owner/repo/pulls/102': { number: 102, body: 'Excuse removed' },
    }
    const prRemoved = await runCoverageAsync(repo, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: prRemovedPath,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_API_URL: apiUrl,
      },
    })
    assert.equal(prRemoved.status, 1, `expected removed PR-body excuse to fail on rerun\nstdout: ${prRemoved.stdout}\nstderr: ${prRemoved.stderr}`)

    // On a multi-commit push, an API error on one commit does not abort lookup of another commit's merged PR.
    writeFile(repo, 'engine/page/sky.ts', 'export const sky = 2\n')
    git(repo, 'add', 'engine/page/sky.ts')
    git(repo, 'commit', '-m', '[#375] second commit')
    git(repo, 'push', 'origin', 'main')
    const tipSha = git(repo, 'rev-parse', 'HEAD')
    writeFileSync(eventPath, JSON.stringify({ before: beforeSha, after: tipSha }))
    prResponses = {
      // tipSha returns 404 (not in prResponses), while afterSha has the merged excused PR.
      [`/repos/owner/repo/commits/${afterSha}/pulls`]: [
        { number: 100, merged_at: '2026-12-01T00:00:00Z', body: 'Docs-unchanged: earlier commit PR excuse' },
      ],
    }
    const partialErr = await runCoverageAsync(repo, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_API_URL: apiUrl,
      },
    })
    assert.equal(partialErr.status, 0, `expected per-commit API error not to block earlier commit PR excuse\nstdout: ${partialErr.stdout}\nstderr: ${partialErr.stderr}`)
    assert.match(partialErr.stdout, /earlier commit PR excuse/)

    // A shallow depth-1 push checkout deepens to reach event.before and catches uncovered changes.
    const shallowPush = join(scratch, 'shallow-push')
    mkdirSync(shallowPush, { recursive: true })
    git(shallowPush, 'init')
    git(shallowPush, 'remote', 'add', 'origin', join(scratch, 'origin.git'))
    git(shallowPush, 'fetch', '--no-tags', '--depth=1', 'origin', 'main')
    git(shallowPush, 'checkout', '--detach', 'FETCH_HEAD')
    writeFileSync(eventPath, JSON.stringify({ before: beforeSha, after: tipSha }))
    const shallowPushRes = runCoverage(shallowPush, {
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_EVENT_PATH: eventPath,
      },
    })
    assert.equal(shallowPushRes.status, 1, `expected shallow push checkout to deepen and fail\nstdout: ${shallowPushRes.stdout}\nstderr: ${shallowPushRes.stderr}`)
    assert.match(shallowPushRes.stderr, /engine\/page/)
  } finally {
    await new Promise(resolve => server.close(resolve))
    rmSync(scratch, { recursive: true, force: true })
  }
})
