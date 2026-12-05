// studio.voxelwright.world: a landing page with two doors (Car Podium, Audio Studio) and every published podium build,
// each the engine's page from its own commit with that commit's car bake (engine/podium/build.mjs).
//
//   node deploy/studio.mjs publish --car <baked car json> [--allow-dirty] [--allow-unpushed] [--replace] [--no-deploy] [--dry-run]
//   node deploy/studio.mjs assemble [--out deploy/dist-studio] [--keep 40] [--cache <dir>] [--local <folder of builds>]
//
// The car is baked on the machine that has its sources (the workbench, ~/.village), never in CI, so a build is
// published from there: `publish` builds this checkout's podium with the car beside it, packs it, and uploads it as the
// GitHub prerelease `studio-<12 hex>` (never Latest, so the realm's releases keep that), then asks the `studio`
// workflow to deploy. `assemble`, in that workflow or by hand, unpacks the newest `--keep` builds under `/b/<12 hex>/`
// and writes `/index.json` (branches and commits, for the podium's Settings), the landing page, `/podium` (a redirect
// to the newest build), `_headers` and `_redirects`. The Worker serves only static assets: no code runs.
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(here)

export const AUDIO_STUDIO = 'https://audio.voxelwright.world/'
/** The asset a studio release carries. */
export const PACK = 'podium.tar.gz'
/** Workers Static Assets on the Free plan: at most 25 MiB a file and 20,000 files a version. */
export const MAX_FILE = 25 * 1024 * 1024, MAX_FILES = 20_000

export const tagOf = (commit) => {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a full commit: ${commit}`)
  return `studio-${commit.slice(0, 12)}`
}
export const isStudioTag = (tag) => /^studio-[0-9a-f]{12}$/.test(tag)
export const buildPath = (commit) => `/b/${commit.slice(0, 12)}/`

/** A build's record (its build.json) as the index keeps it, or an error saying what is wrong with it. */
export function buildEntry(raw, publishedAt) {
  if (!raw || typeof raw !== 'object') throw new Error('build.json is not an object')
  const { commit, branch, subject, date, carName } = raw
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) throw new Error('build.json has no full commit')
  if (typeof branch !== 'string' || !/^[\w./-]{1,200}$/.test(branch) || branch.includes('..')) throw new Error(`build.json has a strange branch: ${String(branch)}`)
  const at = publishedAt ?? raw.builtAt
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) throw new Error('build has no publish time')
  return {
    commit, branch,
    subject: typeof subject === 'string' ? subject.slice(0, 200) : '',
    date: typeof date === 'string' ? date : '',
    publishedAt: new Date(at).toISOString(),
    carName: typeof carName === 'string' ? carName.slice(0, 80) : 'Car',
    path: buildPath(commit),
  }
}

/**
 * The index the podium's Settings read: newest first, one entry a commit (a later publish of the same commit wins),
 * at most `keep` of them, and `latest` the newest. Builds that did not make the cut are not listed.
 */
export function studioIndex(entries, { keep = 40 } = {}) {
  const byCommit = new Map()
  for (const e of entries) {
    const had = byCommit.get(e.commit)
    if (!had || had.publishedAt < e.publishedAt) byCommit.set(e.commit, e)
  }
  const builds = [...byCommit.values()].sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : a.publishedAt > b.publishedAt ? -1 : a.commit.localeCompare(b.commit))).slice(0, keep)
  if (!builds.length) throw new Error('no podium builds to publish: run `node deploy/studio.mjs publish --car …` on the machine with the bake')
  return { version: 1, latest: builds[0].commit, builds }
}

/** studio.voxelwright.world's Content-Security-Policy: the engine's page needs wasm and workers, nothing off the site. */
export function studioCsp() {
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    // The workbench decodes the car's detail atlas by fetching it as a data: URL (workbench.ts decodeImageRgba).
    "connect-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join('; ')
}

export function studioHeaders() {
  return [
    '# studio.voxelwright.world (deploy/studio.mjs)',
    '/*',
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '  Strict-Transport-Security: max-age=31536000; includeSubDomains',
    '  Permissions-Policy: camera=(), microphone=(), geolocation=()',
    `  Content-Security-Policy: ${studioCsp()}`,
    // A build is one commit's: it changes only when that commit is published again (--replace).
    '/b/*',
    '  Cache-Control: public, max-age=600, stale-while-revalidate=86400',
    '/index.json',
    '  Cache-Control: no-cache',
    '/',
    '  Cache-Control: no-cache',
    '',
  ].join('\n')
}

export function studioRedirects(index) {
  const to = buildPath(index.latest)
  return `/podium ${to} 302\n/podium/ ${to} 302\n`
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/**
 * The landing page: two doors, on the kit's own page (its ground follows the visitor's light or dark setting).
 * `kitCss` is the kit's stylesheet as published beside it; `/landing.js` gives the parts their voxels where it can.
 */
export function landingHtml(index, kitCss) {
  const latest = index.builds[0]
  return `<!doctype html>
<html lang="en" data-vx-look="lit">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Voxelwright Studio</title>
<meta name="description" content="Look at Voxelwright's newest car on the podium, or listen through the game's sound.">
<link rel="icon" href="data:,">
<link rel="stylesheet" href="${esc(kitCss)}">
<style>
  .hero h1 { margin: 0; font: 600 clamp(30px, 6vw, 48px)/1.05 var(--vx-font); letter-spacing: 0.04em; text-transform: uppercase; }
  .hero p { margin: 10px 0 0; color: var(--vx-ink-quiet); max-inline-size: 46ch; font-size: 18px; }
  .doors { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); gap: calc(var(--vx) * 8); }
  .door { box-sizing: border-box; display: grid; gap: 14px; align-content: start; padding: calc(var(--vx) * 8); }
  .door h2 { margin: 0; font: 600 24px/1.15 var(--vx-font); }
  .door p { margin: 0; color: var(--vx-ink-quiet); }
  .door .meta { font: 400 12px/1.4 var(--vx-mono); overflow-wrap: anywhere; }
  .door .vx-button { justify-self: start; text-decoration: none; margin-block-start: 6px; margin-inline-start: calc(var(--vx) * 2); }
</style>
</head>
<body class="vx-page">
<div class="vx-page-column">
  <header class="hero">
    <h1>Voxelwright Studio</h1>
    <p>Where the game's cars and sound are made, open to look at and listen to.</p>
  </header>
  <main class="doors">
    <article class="vx-card door">
      <h2>Car Podium</h2>
      <p>The newest ${esc(latest.carName)} on a lit stage. Turn around it, repaint it, change the lights, or pick an earlier build in Settings.</p>
      <p class="meta">${esc(latest.branch)} · ${esc(latest.commit.slice(0, 7))} · ${esc(latest.publishedAt.slice(0, 10))}</p>
      <a class="vx-button" href="${esc(buildPath(latest.commit))}">Open the podium</a>
    </article>
    <article class="vx-card door">
      <h2>Audio Studio</h2>
      <p>Every sound, song and radio station in the game: browse them, read how each was made, and play them.</p>
      <p class="meta">audio.voxelwright.world</p>
      <a class="vx-button" href="${AUDIO_STUDIO}">Open the audio studio</a>
    </article>
  </main>
  <footer class="vx-page-foot"><p>A part of <a href="https://voxelwright.world/">Voxelwright</a>. The podium needs a browser with WebGPU.</p></footer>
</div>
<script type="module" src="/landing.js"></script>
</body>
</html>
`
}

/** The landing's one script: the kit, from the newest build, gives its parts their voxels. */
export const landingScript = (kitModule) => `import { adopt } from ${JSON.stringify(kitModule)}\nadopt()\n`

const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))

/**
 * Checks an unpacked build before it is served: only plain files and folders, each small enough for the host, and a
 * page whose record names the commit it is filed under. Returns its build.json.
 */
export function checkBuild(dir, commit) {
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name), st = lstatSync(p)
      if (st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) throw new Error(`${relative(dir, p)} is not a plain file`)
      if (st.isDirectory()) walk(p)
      else if (st.size > MAX_FILE) throw new Error(`${relative(dir, p)} is ${(st.size / 1048576).toFixed(1)} MiB, over the host's 25 MiB`)
    }
  }
  walk(dir)
  const page = join(dir, 'index.html'), record = join(dir, 'build.json')
  if (!existsSync(page) || !existsSync(record)) throw new Error('a build has index.html and build.json')
  const built = JSON.parse(readFileSync(record, 'utf8'))
  if (built.commit !== commit) throw new Error(`build.json says ${built.commit}, filed as ${commit}`)
  const m = /<script type="application\/json" id="podium">([^<]*)<\/script>/.exec(readFileSync(page, 'utf8'))
  if (!m || JSON.parse(m[1]).commit !== commit) throw new Error('index.html does not carry this commit\'s podium record')
  return built
}

/** Writes the site: `builds` is [{ dir, entry }] (unpacked folders and their index entries). */
export function writeSite(out, builds, { keep = 40 } = {}) {
  const index = studioIndex(builds.map((b) => b.entry), { keep })
  const kept = new Set(index.builds.map((b) => b.commit))
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  for (const b of builds) {
    if (!kept.has(b.entry.commit)) continue
    const to = join(out, 'b', b.entry.commit.slice(0, 12))
    if (existsSync(to)) continue
    cpSync(b.dir, to, { recursive: true })
  }
  // The landing page wears the newest build's kit (its stylesheet and fonts), copied to /kit/.
  const newest = join(out, 'b', index.latest.slice(0, 12))
  cpSync(join(newest, 'kit'), join(out, 'kit'), { recursive: true })
  const kitCss = readdirSync(join(out, 'kit')).find((f) => /^voxelmorphism-[0-9a-f]{8}\.css$/.test(f))
  if (!kitCss) throw new Error('the newest build has no kit stylesheet')
  const kitModule = readdirSync(join(newest, 'assets')).find((f) => /^kit-[0-9a-f]{8}\.js$/.test(f))
  if (!kitModule) throw new Error('the newest build has no kit module')
  writeFileSync(join(out, 'index.html'), landingHtml(index, `/kit/${kitCss}`))
  writeFileSync(join(out, 'landing.js'), landingScript(`${buildPath(index.latest)}assets/${kitModule}`))
  writeFileSync(join(out, 'index.json'), `${JSON.stringify(index, null, 1)}\n`)
  writeFileSync(join(out, '_headers'), studioHeaders())
  writeFileSync(join(out, '_redirects'), studioRedirects(index))
  writeFileSync(join(out, '404.html'), '<!doctype html><meta charset="utf-8"><title>Not here</title><style>body{background:#10141a;color:#e8ecf1;font:16px system-ui;padding:40px}</style><p>Nothing here. <a style="color:inherit" href="/">Voxelwright Studio</a></p>\n')
  writeFileSync(join(out, 'robots.txt'), 'User-agent: *\nAllow: /\n')
  const all = files(out)
  if (all.length > MAX_FILES) throw new Error(`${all.length} files, over the host's ${MAX_FILES}: lower --keep`)
  return { index, files: all.length, bytes: all.reduce((n, f) => n + statSync(f).size, 0) }
}

// ── The command line ──

const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const flag = (name) => process.argv.includes(`--${name}`)
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }).trim()

async function publish() {
  const car = arg('car', null)
  if (!car) throw new Error('--car <baked car json> is required (the workbench writes it, e.g. <worktree>/.voxelwright/workbench/assets/suv.json)')
  const dry = flag('dry-run')
  const commit = run('git', ['rev-parse', 'HEAD'])
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch === 'HEAD') throw new Error('HEAD is detached: check out the branch the build belongs to')
  if (!flag('allow-dirty') && run('git', ['status', '--porcelain', '--untracked-files=no'])) throw new Error('the checkout has changes: commit them, or pass --allow-dirty (the build would not be its commit)')
  if (!flag('allow-unpushed')) {
    spawnSync('git', ['fetch', '--quiet', 'origin', branch], { cwd: repo, stdio: 'ignore' })
    const remote = spawnSync('git', ['branch', '-r', '--contains', commit], { cwd: repo, encoding: 'utf8' }).stdout.trim()
    if (!remote) throw new Error(`${commit.slice(0, 12)} is not on GitHub yet: push ${branch} first, or pass --allow-unpushed`)
  }
  const tag = tagOf(commit)
  const exists = spawnSync('gh', ['release', 'view', tag], { cwd: repo, stdio: 'ignore' }).status === 0
  if (exists && !flag('replace')) throw new Error(`${tag} is published already: pass --replace to publish this commit again`)

  const work = mkdtempSync(join(tmpdir(), 'vw-studio-'))
  try {
    const out = join(work, 'build')
    const steps = [
      ['node', [join('engine', 'podium', 'build.mjs'), '--car', resolve(car), '--out', out, '--commit', commit, '--branch', branch, '--index', '/index.json']],
      ['tar', ['-czf', join(work, PACK), '-C', out, '.']],
      ...(exists ? [['gh', ['release', 'delete', tag, '--yes', '--cleanup-tag']]] : []),
      ['gh', ['release', 'create', tag, join(work, PACK), join(out, 'build.json'), '--target', commit, '--prerelease', '--latest=false',
        '--title', `Car Podium ${commit.slice(0, 7)} (${branch})`, '--notes', `The Car Podium as built from ${commit} on ${branch}, for studio.voxelwright.world. Made by deploy/studio.mjs.`]],
      ...(flag('no-deploy') ? [] : [['gh', ['workflow', 'run', 'studio.yml', '--ref', 'main']]]),
    ]
    for (const [cmd, args] of steps) {
      console.log(`${dry ? '[dry-run] ' : ''}${cmd} ${args.join(' ')}`)
      if (dry && cmd !== 'node' && cmd !== 'tar') continue
      const r = spawnSync(cmd, args, { cwd: repo, stdio: 'inherit' })
      if (r.status !== 0) throw new Error(`${cmd} failed (${r.status})`)
    }
    if (dry) console.log(`built ${out}; nothing uploaded`)
    else console.log(`published ${tag}${flag('no-deploy') ? '' : '; the studio workflow will deploy it'}`)
  } finally {
    if (!dry) rmSync(work, { recursive: true, force: true })
  }
}

async function assemble() {
  const out = resolve(repo, arg('out', join('deploy', 'dist-studio')))
  const keep = Number(arg('keep', '40'))
  if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep is a whole number of builds')
  const builds = []
  const local = arg('local', null)
  if (local) {
    // A folder of unpacked builds (each with its build.json), for trying the site without GitHub.
    for (const name of readdirSync(resolve(local))) {
      const dir = join(resolve(local), name)
      if (!existsSync(join(dir, 'build.json'))) continue
      const raw = JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8'))
      checkBuild(dir, raw.commit)
      builds.push({ dir, entry: buildEntry(raw) })
    }
  } else {
    const cache = resolve(arg('cache', join(homedir(), '.cache', 'vw-studio')))
    const listed = JSON.parse(run('gh', ['release', 'list', '--limit', '1000', '--json', 'tagName,publishedAt,isPrerelease']))
    const tags = listed.filter((r) => isStudioTag(r.tagName)).sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1)).slice(0, keep)
    for (const { tagName, publishedAt } of tags) {
      // A folder per tag and publish time: a replaced release is fetched again.
      const dir = join(cache, `${tagName}-${Date.parse(publishedAt)}`), unpacked = join(dir, 'build')
      if (!existsSync(join(unpacked, 'build.json'))) {
        rmSync(dir, { recursive: true, force: true })
        mkdirSync(unpacked, { recursive: true })
        run('gh', ['release', 'download', tagName, '--pattern', PACK, '--dir', dir])
        run('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', join(dir, PACK), '-C', unpacked])
      }
      const raw = JSON.parse(readFileSync(join(unpacked, 'build.json'), 'utf8'))
      if (tagOf(raw.commit) !== tagName) throw new Error(`${tagName} holds a build of ${raw.commit}`)
      checkBuild(unpacked, raw.commit)
      builds.push({ dir: unpacked, entry: buildEntry(raw, publishedAt) })
    }
  }
  const made = writeSite(out, builds, { keep })
  console.log(`${relative(process.cwd(), out).split(sep).join('/')}: ${made.index.builds.length} builds on ${new Set(made.index.builds.map((b) => b.branch)).size} branches, newest ${made.index.latest.slice(0, 12)}, ${made.files} files, ${(made.bytes / 1048576).toFixed(1)} MB`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const what = process.argv[2]
  try {
    if (what === 'publish') await publish()
    else if (what === 'assemble') await assemble()
    else { console.log('usage: node deploy/studio.mjs publish --car <baked car json> | assemble [--out dir] [--keep 40] [--local dir]'); process.exit(what ? 1 : 0) }
  } catch (err) {
    console.error(`studio: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
