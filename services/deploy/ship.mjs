// One-command local deploy for Cloudflare Workers:
//   npm --prefix services/deploy run ship [-- --dev | --world-only | --site-only] [--public] [--skip-build] [--skip-live] [--allow-dirty] [--dry-run]
//
// Automatically picks up ~/.village/engine/sf/eggs/media when present (pass --public for procedural eggs only),
// verifies local `cf` auth up front, builds engine/site/assemble, deploys with the HEAD commit SHA message, and
// checks live endpoints plus engine/test/sf-live.mjs.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEV_WORLD_ORIGIN, WORLD_ORIGIN } from './public-routes.mjs'

const here = dirname(fileURLToPath(import.meta.url)), repo = dirname(dirname(here))
const DEFAULT_EGG_MEDIA = join(homedir(), '.village', 'engine', 'sf', 'eggs', 'media')

export function parseShipArgs(argv) {
  const flags = new Set(argv)
  const known = new Set(['--dev', '--world-only', '--site-only', '--public', '--skip-build', '--skip-live', '--allow-dirty', '--dry-run', '--help', '-h'])
  const unknown = argv.filter((a) => !known.has(a))
  if (unknown.length) throw new Error(`unknown argument: ${unknown.join(', ')}`)
  if (flags.has('--world-only') && flags.has('--site-only')) throw new Error('pass at most one of --world-only and --site-only')
  if (flags.has('--dev') && flags.has('--site-only')) throw new Error('pass at most one of --dev and --site-only')
  const dev = flags.has('--dev')
  return {
    help: flags.has('--help') || flags.has('-h'),
    dev,
    world: !flags.has('--site-only'),
    site: !flags.has('--world-only') && !dev,
    publicOnly: flags.has('--public'),
    skipBuild: flags.has('--skip-build'),
    skipLive: flags.has('--skip-live'),
    allowDirty: flags.has('--allow-dirty'),
    dryRun: flags.has('--dry-run'),
  }
}

export function resolveEggMedia({ publicOnly, env = process.env, defaultDir = DEFAULT_EGG_MEDIA, exists = existsSync }) {
  if (publicOnly) return null
  if (env.VOXELWRIGHT_EGG_MEDIA) return env.VOXELWRIGHT_EGG_MEDIA
  return exists(defaultDir) ? defaultDir : null
}

export function buildPlan(opts, sha) {
  const steps = []
  // before anything is built: zahynailo.dev has no posts without it
  if (opts.site) steps.push({ label: 'check that the post store is there', cmd: process.execPath, args: ['blog-db.mjs'], cwd: here })
  if (!opts.skipBuild) {
    steps.push({ label: 'build core wasm', cmd: 'npm', args: ['--prefix', 'engine', 'run', 'core', '--', '--release'], cwd: repo })
    steps.push({ label: 'build SF realm', cmd: process.execPath, args: ['engine/sf/build.mjs', '--placed-things', 'games/voxels-world/places/sf/placed-things.mjs'], cwd: repo })
    steps.push({ label: 'build personal site & blog', cmd: 'npm', args: ['--prefix', 'services/site', 'run', 'build'], cwd: repo })
    steps.push({
      label: 'assemble deploy folders',
      cmd: process.execPath,
      args: opts.dev ? ['services/deploy/assemble.mjs', '--dev', '--carry-from', DEV_WORLD_ORIGIN] : ['services/deploy/assemble.mjs', '--carry-from', WORLD_ORIGIN],
      cwd: repo,
    })
  }
  // Before any upload: the pinned release as it is in every folder that goes, never one with rebuilt buildings (#2580).
  for (const folder of [opts.world && (opts.dev ? 'dist-world-dev' : 'dist-world'), opts.site && 'dist'].filter(Boolean)) {
    steps.push({ label: `check the city in ${folder}`, cmd: process.execPath, args: ['services/deploy/buildings.mjs', 'check', `services/deploy/${folder}`], cwd: repo })
  }
  if (opts.world) {
    if (!opts.dev) steps.push({
      label: 'verify shipped world recordings',
      cmd: process.execPath,
      args: ['engine/sound/packs/game-bank.mjs', 'services/deploy/dist-world/page/sound/ai'],
      cwd: repo,
    })
    steps.push({
      label: opts.dev ? 'deploy dev.voxels.world' : 'deploy voxels.world',
      cmd: 'npx',
      args: ['cf', 'deploy', '--mode', opts.dev ? 'world-dev' : 'world', '--message', sha],
      cwd: here,
    })
  }
  if (opts.site) {
    steps.push({ label: 'deploy zahynailo.dev', cmd: 'npx', args: ['cf', 'deploy', '--message', sha], cwd: here })
  }
  return steps
}

async function verifyLive(opts) {
  if (opts.world) {
    const worldOrigin = opts.dev ? 'https://dev.voxels.world' : 'https://voxels.world'
    const pinned = JSON.parse(readFileSync(join(repo, 'engine/sf/pilot/current.json'), 'utf8'))
    const ptrRes = await fetch(`${worldOrigin}/current.json`, { cache: 'no-store' })
    if (!ptrRes.ok) throw new Error(`${worldOrigin}/current.json returned HTTP ${ptrRes.status}`)
    const livePtr = await ptrRes.json()
    if (livePtr.release !== pinned.release) {
      throw new Error(`live release ${livePtr.release} differs from pinned ${pinned.release}`)
    }
    const mapRes = await fetch(`${worldOrigin}/bay/map.bin`, { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } })
    if (!mapRes.ok) throw new Error(`${worldOrigin}/bay/map.bin returned HTTP ${mapRes.status}`)
    const weatherRes = await fetch(`${worldOrigin}/weather`)
    if (!weatherRes.ok) throw new Error(`${worldOrigin}/weather returned HTTP ${weatherRes.status}`)
    console.log(`live ok: ${worldOrigin} pinned to ${livePtr.release.slice(0, 12)}, /bay/map.bin 200, /weather 200`)
    execFileSync(process.execPath, ['test/sf-live.mjs', '--url', `${worldOrigin}/`], { cwd: join(repo, 'engine'), stdio: 'inherit' })
  }
  if (opts.site) {
    for (const url of ['https://zahynailo.dev/', 'https://zahynailo.dev/blog/']) {
      const res = await fetch(url)
      if (!res.ok) throw new Error(`${url} returned HTTP ${res.status}`)
    }
    console.log('live ok: zahynailo.dev/ and zahynailo.dev/blog/ returned 200')
  }
}

async function main() {
  const opts = parseShipArgs(process.argv.slice(2))
  if (opts.help) {
    console.log('usage: npm --prefix deploy run ship [-- --dev | --world-only | --site-only] [--public] [--skip-build] [--skip-live] [--allow-dirty] [--dry-run]')
    return
  }
  if (process.env.SF_BUILDINGS) throw new Error('SF_BUILDINGS is set: a rehearsal with rebuilt buildings is never deployed. Unset it')
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim()
  if (dirty && !opts.allowDirty && !opts.dryRun) {
    throw new Error('working tree has uncommitted changes (commit first, or pass --allow-dirty)')
  }
  const eggMedia = resolveEggMedia(opts)
  const worldLabel = opts.dev ? 'dev.voxels.world' : 'voxels.world'
  console.log(`ship ${sha.slice(0, 8)}: targets=${[opts.world && worldLabel, opts.site && 'zahynailo.dev'].filter(Boolean).join(', ')}, egg media=${eggMedia ? 'included' : 'procedural-only'}`)
  const steps = buildPlan(opts, sha)
  if (opts.dryRun) {
    for (const s of steps) console.log(`  [dry-run] (${s.cwd === here ? 'deploy' : 'repo'}) ${s.cmd} ${s.args.join(' ')}`)
    if (!opts.skipLive) console.log('  [dry-run] verify live endpoints & sf-live.mjs')
    return
  }
  // Fail fast before building if `cf` CLI is not logged in locally.
  try {
    execFileSync('npx', ['cf', 'accounts', 'list'], { cwd: here, stdio: ['ignore', 'ignore', 'pipe'] })
  } catch {
    throw new Error('local `cf` CLI is not authenticated: run `(cd services/deploy && npx cf auth login)` or set CLOUDFLARE_API_TOKEN')
  }
  const env = { ...process.env }
  if (eggMedia) env.VOXELWRIGHT_EGG_MEDIA = eggMedia
  else delete env.VOXELWRIGHT_EGG_MEDIA
  for (const s of steps) {
    console.log(`\n==> ${s.label}`)
    execFileSync(s.cmd, s.args, { cwd: s.cwd, env, stdio: 'inherit' })
  }
  if (!opts.skipLive) {
    console.log('\n==> live verification')
    await verifyLive(opts)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(`ship: ${err.message}`); process.exit(1) })
}
