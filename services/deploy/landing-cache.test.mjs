import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')
const DEPLOY_FILES = [
  'assemble.mjs', 'carry.mjs', 'landing.mjs', 'world-launch.mjs', 'worker.mjs', 'access.mjs',
  'feedback-store.mjs', 'jev-classifier.mjs', 'encoding.mjs', 'not-found.mjs', 'og-world.png', 'logo-world.png',
  'manifest.webmanifest', 'public-routes.mjs', 'sw.js', 'icons', 'save-transfer',
]

const FRONT_HTML = `<!doctype html>
<html lang="en" data-vx-look="lit">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Personal</title>
<style>.front-page{color:red}</style>
<script>document.documentElement.dataset.early = "1"</script>
</head>
<body class="front-page">
<main class="front-column"><h1>Personal</h1></main>
<script type="module" src="/blog/front/front.js"></script>
</body>
</html>
`

const LANDING_HTML = `<!doctype html>
<html lang="en" data-play="https://voxels.world/">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">
<title>San Francisco</title>
<style>canvas { position: fixed; }</style>
</head>
<body>
<canvas></canvas>
<script type="application/json" id="realm">{"commit":"aaaaaaaaaaaa","to":"/blog/"}</script>
<script type="module" src="./assets/landing-0badf00d.js"></script>
</body>
</html>
`

function stageDeploy(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), text)
  }
  for (const file of DEPLOY_FILES) cpSync(join(here, file), join(root, file), { recursive: true })
  put('site/index.html', FRONT_HTML)
  put('site/lite/index.html', FRONT_HTML)
  put('site/blog/index.html', '<html><body>Blog</body></html>')
  put('site/_headers', '/blog/*\n  Example: personal\n')
  return { root, put }
}

test('assemble --site-only fails when realm/landing/index.html is missing (#2423)', (t) => {
  const { root } = stageDeploy(t, 'site-only-missing-landing-')
  mkdirSync(join(root, 'realm'), { recursive: true })
  const res = spawnSync(
    process.execPath,
    [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site'), '--site-only'],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 1, 'missing landing must exit 1')
  assert.match(res.stderr, /holds no landing at landing\//)
  assert.equal(existsSync(join(root, 'dist', 'index.html')), false, 'must not write a plain front page without the landing')
})

test('assemble fails full production assembly when realm/landing/index.html is missing (#2423)', (t) => {
  const { root, put } = stageDeploy(t, 'prod-missing-landing-')
  put('realm/sf/index.html', '<!doctype html><html lang="en"><head><title>SF</title></head><body><script type="module" src="../assets/main-deadbeef.js"></script></body></html>')
  put('realm/assets/main-deadbeef.js', 'console.log("hi")')
  put('realm/sf/current.json', '{"release":"p"}')
  const res = spawnSync(
    process.execPath,
    [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site')],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 1, 'production assembly without landing must exit 1')
  assert.match(res.stderr, /holds no landing at landing\//)
  assert.equal(existsSync(join(root, 'dist', 'index.html')), false)
})

test('assemble --site-only succeeds with only cached realm/landing/ and no realm/sf/ (#2423)', (t) => {
  const { root, put } = stageDeploy(t, 'site-only-cached-landing-')
  put('realm/landing/index.html', LANDING_HTML)
  put('realm/landing/assets/landing-0badf00d.js', 'console.log("landing")')
  put('realm/landing/current.json', '{"version":1}')
  put('realm/landing/releases/p/tiles/0/1_2.bay.br', 'stored-br')
  execFileSync(process.execPath, [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site'), '--site-only'])
  const index = readFileSync(join(root, 'dist/index.html'), 'utf8')
  assert.match(index, /classList\.add\("landing-live"\)/)
  assert.match(index, /"commit":"aaaaaaaaaaaa"/)
  assert.equal(readFileSync(join(root, 'dist/assets/landing-0badf00d.js'), 'utf8'), 'console.log("landing")')
  assert.equal(readFileSync(join(root, 'dist/releases/p/tiles/0/1_2.bay.br'), 'utf8'), 'stored-br')
  assert.equal(existsSync(join(root, 'dist-world')), false, '--site-only must not write dist-world')
})

/** Compiles one GitHub Actions hashFiles glob pattern into a RegExp over repo-relative POSIX paths. */
function globToRegExp(pattern) {
  let re = '^'
  for (let i = 0; i < pattern.length; ) {
    if (pattern.startsWith('**/', i)) {
      re += '(?:.*/)?'
      i += 3
    } else if (pattern.startsWith('/**', i)) {
      re += '(?:/.*)?'
      i += 3
    } else if (pattern.startsWith('**', i)) {
      re += '.*'
      i += 2
    } else if (pattern[i] === '*') {
      re += '[^/]*'
      i += 1
    } else if (pattern[i] === '?') {
      re += '[^/]'
      i += 1
    } else {
      re += pattern[i].replace(/[.+^${}()|[\]\\]/g, '\\$&')
      i += 1
    }
  }
  return new RegExp(`${re}$`)
}

/** Evaluates ordered @actions/glob patterns (positive patterns include; later !patterns exclude). */
function matchesHashFiles(patterns, relPath) {
  let matched = false
  for (const raw of patterns) {
    if (raw.startsWith('!')) {
      if (globToRegExp(raw.slice(1)).test(relPath)) matched = false
    } else if (globToRegExp(raw).test(relPath)) {
      matched = true
    }
  }
  return matched
}

function extractStepBlock(workflow, stepName) {
  const lines = workflow.split('\n')
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`)
  assert.ok(start >= 0, `workflow step "${stepName}" found`)
  const indent = lines[start].search(/\S/)
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const curIndent = lines[i].search(/\S/)
    if (curIndent < indent || (curIndent === indent && trimmed.startsWith('- '))) {
      end = i
      break
    }
  }
  return lines.slice(start, end).join('\n')
}

function parseHashFilesArgs(keyExpr) {
  const m = /hashFiles\(([^)]+)\)/.exec(keyExpr)
  assert.ok(m, 'landing cache key calls hashFiles(...)')
  return [...m[1].matchAll(/'([^']+)'/g)].map((hit) => hit[1])
}

const REQUIRED_LANDING_FILES = [
  // engine/sf build, landing, bundle, loaders, configs and pin
  'engine/sf/build.mjs',
  'engine/sf/landing.mjs',
  'engine/sf/bundle.mjs',
  'engine/sf/loading-page.mjs',
  'engine/sf/page-html.mjs',
  'engine/sf/realm.json',
  'engine/sf/boards.json',
  'engine/sf/heroes.json',
  'engine/sf/lockers.json',
  'engine/sf/memes.json',
  'engine/sf/loaders/postcards.json',
  'engine/sf/pilot/current.json',
  // engine page, kit, core, runtime, blocks, sound, probe, lockfiles
  'engine/page/index.html',
  'engine/page/loading.html',
  'engine/page/landing-setup.ts',
  'engine/page/landing-view.ts',
  'engine/page/stored.ts',
  'engine/page/core-meta.ts',
  'engine/page/sound/dsp.ts',
  'engine/page/sound/ai/manifest.json',
  'engine/kit/tools/css.mjs',
  'engine/kit/src/index.js',
  'engine/core/Cargo.toml',
  'engine/core/Cargo.lock',
  'engine/core/src/lib.rs',
  'engine/core/brotli/Cargo.toml',
  'engine/core/brotli/Cargo.lock',
  'engine/core/build.mjs',
  'engine/blocks/renderer.ts',
  'engine/build/page-paths.mjs',
  'engine/runtime/place-manifest.ts',
  'engine/sound/packs/game-bank.mjs',
  'engine/probe/gpu.ts',
  'engine/package.json',
  'engine/package-lock.json',
  // games/ and kits/ modules imported by the page and landing
  'games/voxels-world/places/sf/landing.ts',
  'games/voxels-world/places/sf/client.ts',
  'games/voxels-world/places/sf/place.json',
  'games/voxels-world/places/sf/main.ts',
  'kits/open-world/index.ts',
  'kits/characters/index.ts',
  'kits/vehicles/drive-cam.ts',
  'kits/weather/material.ts',
  // data bundle pin, egg overlay helper, and deploy workflow flags
  'services/deploy/data.json',
  'services/site/lib/egg-overlay.mjs',
  '.github/workflows/deploy.yml',
]

const REQUIRED_NON_FILE_TOKENS = [
  'runner.os',
  'env.NODE',
  'env.RUST',
  'env.BINARYEN',
  'vars.EGG_OVERLAY_TAG',
  'vars.SOUND_OVERLAY_TAG',
]

const EXCLUDED_FROM_LANDING_KEY = [
  'services/site/posts/example/index.md',
  'services/site/generator/front.mjs',
  'guide/deploy.md',
  'engine/README.md',
  'kits/open-world/README.md',
  'games/voxels-world/README.md',
  'engine/dist-sf/landing/index.html',
  'engine/page/core.wasm',
  'engine/node_modules/esbuild/package.json',
]

function verifyLandingKey(keyExpr) {
  const missing = []
  for (const token of REQUIRED_NON_FILE_TOKENS) {
    if (!keyExpr.includes(token)) missing.push(`token:${token}`)
  }
  const patterns = parseHashFilesArgs(keyExpr)
  for (const file of REQUIRED_LANDING_FILES) {
    if (!matchesHashFiles(patterns, file)) missing.push(`file:${file}`)
  }
  return { missing, patterns }
}

test('deploy.yml caches engine/dist-sf/landing with all required inputs and skips heavy work on site hit (#2423)', () => {
  const workflow = readFileSync(join(repo, '.github/workflows/deploy.yml'), 'utf8')

  // Every listed required input file must exist in the repo so the list never silently drifts to stale paths.
  for (const file of REQUIRED_LANDING_FILES) {
    assert.equal(existsSync(join(repo, file)), true, `listed landing input exists: ${file}`)
  }

  // Concurrency keeps site and production in the same group (both publish zahynailo), never cancelling in-progress deploys.
  assert.match(workflow, /concurrency:\s*\n\s+group: deploy-\$\{\{ github\.event_name == 'workflow_dispatch' && \(inputs\.target \|\| 'production'\) != 'dev' && 'production' \|\| 'dev' \}\}\s*\n\s+cancel-in-progress: false/)

  // Node version env var is pinned once and used by setup-node in the deploy job.
  assert.match(workflow, /^\s+NODE: '\d+'/m)
  assert.match(workflow, /node-version: \$\{\{ env\.NODE \}\}/)

  const restoreBlock = extractStepBlock(workflow, 'restore sf landing')
  const saveBlock = extractStepBlock(workflow, 'save sf landing')
  assert.match(restoreBlock, /id: landing-cache/)
  assert.match(restoreBlock, /uses: actions\/cache\/restore@/)
  assert.match(restoreBlock, /path: engine\/dist-sf\/landing/)
  assert.match(restoreBlock, /lookup-only: \$\{\{ inputs\.target != 'site' \}\}/)
  assert.doesNotMatch(restoreBlock, /restore-keys:/, 'landing cache must never use restore-keys (exact match only)')

  assert.match(saveBlock, /if: steps\.landing-cache\.outputs\.cache-hit != 'true'/)
  assert.match(saveBlock, /uses: actions\/cache\/save@/)
  assert.match(saveBlock, /path: engine\/dist-sf\/landing/)
  assert.match(saveBlock, /key: \$\{\{ steps\.landing-cache\.outputs\.cache-primary-key \}\}/)

  // Key covers every required file and non-file input, excludes GITHUB_SHA, and excludes blog/docs/build outputs.
  const keyLine = restoreBlock.split('\n').find((line) => /^\s+key: /.test(line))
  assert.ok(keyLine, 'restore sf landing declares a key')
  const keyExpr = keyLine.replace(/^\s+key:\s*/, '')
  assert.doesNotMatch(keyExpr, /github\.sha|GITHUB_SHA/, 'landing cache key must not depend on commit SHA')

  const { missing, patterns } = verifyLandingKey(keyExpr)
  assert.deepEqual(missing, [], `landing cache key is missing inputs: ${missing.join(', ')}`)
  for (const excluded of EXCLUDED_FROM_LANDING_KEY) {
    assert.equal(matchesHashFiles(patterns, excluded), false, `${excluded} must not bust or perturb the landing cache`)
  }

  // Self-check: removing any non-file token or any positive file pattern from the key must make verifyLandingKey fail.
  for (const token of REQUIRED_NON_FILE_TOKENS) {
    const mutated = keyExpr.replaceAll(token, 'REMOVED')
    assert.ok(verifyLandingKey(mutated).missing.includes(`token:${token}`), `removing ${token} must fail verification`)
  }
  for (const positive of patterns.filter((p) => !p.startsWith('!'))) {
    const mutated = keyExpr.replace(`'${positive}'`, "'nonexistent-placeholder'")
    assert.ok(verifyLandingKey(mutated).missing.some((m) => m.startsWith('file:')), `removing pattern ${positive} must fail verification`)
  }

  // Ordering: restore sf landing runs before core.wasm, data bundle, parallel tracks, sf/build.mjs, and save sf landing.
  const pos = (needle) => {
    const i = workflow.indexOf(needle)
    assert.ok(i >= 0, `found "${needle}" in deploy.yml`)
    return i
  }
  assert.ok(pos('- name: restore sf landing') < pos('- name: cache core.wasm'))
  assert.ok(pos('- name: restore sf landing') < pos('- name: cache sf brotli'))
  assert.ok(pos('node sf/build.mjs --br-only releases/,bay/') < pos('- name: save sf landing'))

  // Site hit skips core.wasm, data bundle, Rust, binaryen, engine/data/core tracks, and sf/build.mjs.
  const skipExpr = "inputs.target != 'site' || steps.landing-cache.outputs.cache-hit != 'true'"
  for (const step of ['cache core.wasm', 'cache sf brotli']) {
    const block = extractStepBlock(workflow, step)
    assert.ok(block.includes(`if: ${skipExpr}`), `${step} skips on site landing hit`)
  }
  for (const step of ['install rust toolchain', 'install binaryen (wasm-opt)']) {
    const block = extractStepBlock(workflow, step)
    assert.ok(block.includes(`if: (${skipExpr}) && steps.core-wasm.outputs.cache-hit != 'true'`), `${step} skips on site landing hit`)
  }
  const parallelBlock = extractStepBlock(workflow, 'site, deploy, data and core in parallel')
  assert.match(parallelBlock, /LANDING_ONLY_HIT: \$\{\{ inputs\.target == 'site' && steps\.landing-cache\.outputs\.cache-hit == 'true' \}\}/)
  assert.match(parallelBlock, /if \[\[ "\$LANDING_ONLY_HIT" != "true" \]\]; then[\s\S]*track engine[\s\S]*track data[\s\S]*track core[\s\S]*fi/)
  assert.match(workflow, /if: inputs\.target != 'site' \|\| steps\.landing-cache\.outputs\.cache-hit != 'true'\n\s+run: node sf\/build\.mjs --br-only releases\/,bay\//)
})
