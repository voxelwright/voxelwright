// voxels.world/studio: the hub and the latest podium build,
// each the engine's page from its own commit with that commit's car bake (engine/podium/build.mjs).
//
//   node deploy/studio.mjs publish --car <baked car json> [--allow-dirty] [--allow-unpushed] [--replace] [--no-deploy] [--dry-run]
//   node deploy/studio.mjs assemble [--out deploy/dist-studio] [--cache <dir>] [--local <builds> | --release <tag> --sha256 <digest>] [--no-waveforms]
//
// The car is baked on the machine that has its sources (the workbench, ~/.village), never in CI, so a build is
// published from there: `publish` builds this checkout's podium with the car beside it, packs it, and uploads it as the
// GitHub prerelease `studio-<12 hex>` (never Latest, so the realm's releases keep that), then asks the `studio`
// workflow to deploy. Assembly mounts the showroom, Audio Studio and Finish & Fittings in one asset tree.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { all, copyRadioIcons } from '../engine/podium/build.mjs'
import { finishHtml, landingHtml } from './finish-page.mjs'
import { studioStyle } from './finish-style.mjs'
import { assembleAudio } from './assemble-audio.mjs'
import { AUDIO_PREFIX, STUDIO_PREFIX } from './public-routes.mjs'

export { landingHtml }

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(here)
const podiumPreview = 'richter-k3.webp'

export const AUDIO_STUDIO = `${AUDIO_PREFIX}/`
/** The asset a studio release carries. */
export const PACK = 'podium.tar.gz'
/** Workers Static Assets on the Free plan: at most 25 MiB a file and 20,000 files a version. */
export const MAX_FILE = 25 * 1024 * 1024, MAX_FILES = 20_000

export const tagOf = (commit) => {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a full commit: ${commit}`)
  return `studio-${commit.slice(0, 12)}`
}
export const isStudioTag = (tag) => /^studio-[0-9a-f]{12}$/.test(tag)

/** Timestamp used to choose a local build, or the release time when it was published. */
function publishedTime(raw, publishedAt = raw.builtAt) {
  const time = Date.parse(publishedAt)
  if (!Number.isFinite(time)) throw new Error('build has no publish time')
  return time
}

/** Studio's Content-Security-Policy. The Podium needs Wasm and workers. */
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
    '# voxels.world/studio (deploy/studio.mjs)',
    `${STUDIO_PREFIX}/*`,
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '  Strict-Transport-Security: max-age=31536000; includeSubDomains',
    '  Permissions-Policy: camera=(), microphone=(), geolocation=()',
    `  Content-Security-Policy: ${studioCsp()}`,
    `${STUDIO_PREFIX}/index.json`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/podium/*`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/finish/*`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/${podiumPreview}`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/`,
    '  Cache-Control: no-cache',
    '',
  ].join('\n')
}

const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))

/**
 * Checks an unpacked build before it is served: only plain files and folders, each small enough for the host, and a
 * page whose record names the commit it is filed under. Returns its build.json.
 */
export function checkBuild(dir, commit) {
  tagOf(commit)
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

/** Install only the most recently published showroom. Old build bookmarks open it too. */
export async function writeSite(out, builds, audioOptions) {
  const latest = builds.toSorted((a, b) => b.time - a.time)[0]
  if (!latest) throw new Error('no podium builds to publish')
  rmSync(out, { recursive: true, force: true })
  const studio = join(out, STUDIO_PREFIX.slice(1))
  mkdirSync(studio, { recursive: true })
  const newest = join(studio, 'podium')
  cpSync(latest.dir, newest, { recursive: true })
  // Published Podium bundles still carry the original navigation markup. Update the copy we serve.
  const oldLinks = '<a href="/">Studio</a><a href="https://audio.voxelwright.world/">Audio Studio</a>'
  const links = `<a href="${STUDIO_PREFIX}/">Studio</a><a href="${AUDIO_STUDIO}">Audio Studio</a>`
  for (const file of files(newest).filter((path) => /\.(?:js|html)$/.test(path))) {
    const text = readFileSync(file, 'utf8')
    if (text.includes(oldLinks)) writeFileSync(file, text.replaceAll(oldLinks, links))
  }
  copyRadioIcons(studio)
  cpSync(join(newest, 'kit'), join(studio, 'kit'), { recursive: true })
  const kitCss = readdirSync(join(studio, 'kit')).find((f) => /^voxelmorphism-[0-9a-f]{8}\.css$/.test(f))
  if (!kitCss) throw new Error('the newest build has no kit stylesheet')
  const audio = await assembleAudio(join(out, AUDIO_PREFIX.slice(1)), audioOptions)
  // Build the UI with the current hardware kit even when the latest Podium archive predates it.
  const require = createRequire(import.meta.url)
  const { build } = require(require.resolve('esbuild', { paths: [here, join(repo, 'engine'), join(repo, 'site')] }))
  await build({ entryPoints: [join(here, 'finish-controls.mjs')], outfile: join(studio, 'hardware.js'), bundle: true, format: 'esm', minify: true })
  const craft = readFileSync(join(repo, 'engine/kit/css/hardware-craft.css'), 'utf8')
  writeFileSync(join(studio, 'hardware.css'), craft + studioStyle)
  mkdirSync(join(studio, 'finish'))
  writeFileSync(join(studio, 'finish/index.html'), finishHtml(`../kit/${kitCss}`))
  copyFileSync(join(repo, 'engine/page/valet/suv-Red.webp'), join(studio, podiumPreview))
  writeFileSync(join(studio, 'index.html'), landingHtml(`./kit/${kitCss}`, { cueCount: audio.cues }))
  writeFileSync(join(out, '_headers'), studioHeaders() + audio.headers)
  // The deployment health check reads index.latest and probes the versioned page and build.json.
  // Serve those URLs from the same files. Bookmarks for earlier releases open the current showroom.
  const buildsPath = `${STUDIO_PREFIX}/b`
  const podiumPath = `${STUDIO_PREFIX}/podium/`
  writeFileSync(join(studio, 'index.json'), `${JSON.stringify({ latest: latest.commit })}\n`)
  writeFileSync(join(out, '_redirects'), `${STUDIO_PREFIX}/customize ${STUDIO_PREFIX}/finish/ 301\n${STUDIO_PREFIX}/customize/ ${STUDIO_PREFIX}/finish/ 301\n${buildsPath}/${latest.commit.slice(0, 12)}/* ${podiumPath}:splat 200\n${buildsPath}/:commit/ ${podiumPath} 302\n${buildsPath}/:commit ${podiumPath} 302\n`)
  writeFileSync(join(studio, '404.html'), `<!doctype html><meta charset="utf-8"><title>Not here</title><style>body{background:#10141a;color:#e8ecf1;font:16px system-ui;padding:40px}</style><p>Nothing here. <a style="color:inherit" href="${STUDIO_PREFIX}/">Voxelwright Studio</a></p>\n`)
  const all = files(out)
  if (all.length > MAX_FILES) throw new Error(`${all.length} files, over the host's ${MAX_FILES}`)
  let bytes = 0
  for (const f of all) {
    const size = statSync(f).size
    if (size > MAX_FILE) throw new Error(`${relative(out, f)} is over the host's 25 MiB limit`)
    bytes += size
  }
  return { commit: latest.commit, files: all.length, bytes }
}

// ── The command line ──

const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const flag = (name) => process.argv.includes(`--${name}`)
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }).trim()

async function publish() {
  const cars = all('--car').map((file) => resolve(file))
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
      ['node', [join('engine', 'podium', 'build.mjs'), ...cars.flatMap((file) => ['--car', file]), '--out', out, '--commit', commit, '--branch', branch]],
      ['tar', ['-czf', join(work, PACK), '-C', out, '.']],
      ...(exists ? [['gh', ['release', 'delete', tag, '--yes', '--cleanup-tag']]] : []),
      ['gh', ['release', 'create', tag, join(work, PACK), join(out, 'build.json'), '--target', commit, '--prerelease', '--latest=false',
        '--title', `Car Podium ${commit.slice(0, 7)} (${branch})`, '--notes', `The Car Podium as built from ${commit} on ${branch}, for voxels.world/studio. Made by deploy/studio.mjs.`]],
      ...(flag('no-deploy') ? [] : [['gh', ['workflow', 'run', 'studio.yml', '--ref', 'main', '-f', 'target=dev']]]),
    ]
    for (const [cmd, args] of steps) {
      console.log(`${dry ? '[dry-run] ' : ''}${cmd} ${args.join(' ')}`)
      if (dry && cmd !== 'node' && cmd !== 'tar') continue
      const r = spawnSync(cmd, args, { cwd: repo, stdio: 'inherit' })
      if (r.status !== 0) throw new Error(`${cmd} failed (${r.status})`)
    }
    if (dry) console.log(`built ${out}; nothing uploaded`)
    else console.log(`published ${tag}${flag('no-deploy') ? '' : '; requested a Studio staging deploy'}`)
  } finally {
    if (!dry) rmSync(work, { recursive: true, force: true })
  }
}

async function assemble() {
  const out = resolve(repo, arg('out', join('deploy', 'dist-studio')))
  const builds = []
  const local = arg('local', null)
  if (local) {
    // A folder of unpacked builds (each with its build.json), for trying the site without GitHub.
    for (const name of readdirSync(resolve(local))) {
      const dir = join(resolve(local), name)
      if (!existsSync(join(dir, 'build.json'))) continue
      const raw = JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8'))
      checkBuild(dir, raw.commit)
      builds.push({ dir, time: publishedTime(raw), commit: raw.commit })
    }
  } else {
    const cache = resolve(arg('cache', join(homedir(), '.cache', 'vw-studio')))
    const release = arg('release', null), expectedDigest = arg('sha256', null)
    if ((release || expectedDigest) && (!isStudioTag(release) || !/^[0-9a-f]{64}$/.test(expectedDigest))) {
      throw new Error('pin both --release studio-<12 hex> and --sha256 <64 hex>')
    }
    const listed = JSON.parse(run('gh', ['release', 'list', '--limit', '1000', '--json', 'tagName,publishedAt,isPrerelease']))
    const tags = listed.filter((r) => r.isPrerelease && (release ? r.tagName === release : isStudioTag(r.tagName)))
      .sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1)).slice(0, 1)
    for (const { tagName, publishedAt } of tags) {
      // Cache the archive, then verify and extract it afresh for each deployment.
      const dir = join(cache, `${tagName}-${Date.parse(publishedAt)}`), unpacked = join(dir, 'build')
      const archive = join(dir, PACK)
      if (!existsSync(archive)) {
        mkdirSync(dir, { recursive: true })
        run('gh', ['release', 'download', tagName, '--pattern', PACK, '--dir', dir])
      }
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(archive)) hash.update(chunk)
      const digest = hash.digest('hex')
      if (expectedDigest && digest !== expectedDigest) throw new Error(`Podium archive SHA-256 does not match the approved ${tagName} build`)
      console.log(`Podium archive ${tagName} SHA-256 ${digest}`)
      rmSync(unpacked, { recursive: true, force: true })
      mkdirSync(unpacked, { recursive: true })
      run('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', archive, '-C', unpacked])
      const raw = JSON.parse(readFileSync(join(unpacked, 'build.json'), 'utf8'))
      if (tagOf(raw.commit) !== tagName) throw new Error(`${tagName} holds a build of ${raw.commit}`)
      checkBuild(unpacked, raw.commit)
      builds.push({ dir: unpacked, time: publishedTime(raw, publishedAt), commit: raw.commit })
    }
  }
  const made = await writeSite(out, builds, { includeWaveforms: !flag('no-waveforms') })
  console.log(`${relative(process.cwd(), out).split(sep).join('/')}: showroom ${made.commit.slice(0, 12)}, ${made.files} files, ${(made.bytes / 1048576).toFixed(1)} MB`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const what = process.argv[2]
  try {
    if (what === 'publish') await publish()
    else if (what === 'assemble') await assemble()
    else { console.log('usage: node deploy/studio.mjs publish --car <baked car json> | assemble [--out dir] [--local dir]'); process.exit(what ? 1 : 0) }
  } catch (err) {
    console.error(`studio: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
