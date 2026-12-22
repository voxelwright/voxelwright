// Everything the play server runs, in one folder to copy to the VPS (#2353): the dedicated server and the master
// (scripts/packages.mjs), the game's page on the same release (assemble.mjs --dev, the build that may join a server),
// the join page, the units, Caddy's routes and install.sh. One commit makes all of it, so the page and the world can
// never stand on different releases.
//
//   node engine/sf/build.mjs --out dist-sf-play
//   node scripts/packages.mjs --platforms linux-x64
//   node services/deploy/play-server/bundle.mjs [--realm engine/dist-sf-play] [--out dist-play]
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)), repo = resolve(here, '../../..')

/** Cloudflare's `_headers` text as Caddy `header` lines, so the page keeps the headers assemble.mjs gave it. */
export function caddyHeaders(text) {
  const lines = []
  let path = null
  for (const raw of text.split('\n')) {
    if (!raw.trim() || raw.startsWith('#')) continue
    if (!/^\s/.test(raw)) { path = raw.trim(); continue }
    const at = raw.indexOf(':'), name = raw.slice(0, at).trim(), value = raw.slice(at + 1).trim()
    if (!path || at < 0 || !/^[A-Za-z0-9-]+$/.test(name) || /["{}\\`]/.test(value)) throw new Error(`_headers: cannot carry over "${raw.trim()}"`)
    lines.push(`header ${path === '/*' ? '' : `${path} `}${name} "${value}"`)
  }
  return lines
}

/** play.caddy with the page's headers in it. The host stays `__HOST__`, which install.sh fills in. */
export function caddyFile(template, headers) {
  if (template.split('__HEADERS__').length !== 2) throw new Error('play.caddy holds __HEADERS__ exactly once')
  return template.replace(/^([ \t]*)__HEADERS__$/m, (_, indent) => caddyHeaders(headers).map((l) => indent + l).join('\n'))
}

function main() {
  const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return resolve(repo, at > 0 ? process.argv[at + 1] : fallback) }
  const out = arg('out', 'dist-play'), realm = arg('realm', 'engine/dist-sf-play')
  const page = join(repo, 'services/deploy/dist-world-dev'), packages = join(repo, 'dist-packages')
  const commit = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  // assemble.mjs reads the personal site whatever it is asked to write. None of it is served here, so it is given an empty one.
  const site = mkdtempSync(join(tmpdir(), 'voxelwright-no-site-'))
  try {
    for (const f of ['index.html', 'blog/index.html', 'lite/index.html']) { mkdirSync(dirname(join(site, f)), { recursive: true }); writeFileSync(join(site, f), '<!doctype html><html><head></head><body></body></html>') }
    execFileSync(process.execPath, [join(repo, 'services/deploy/assemble.mjs'), '--dev', '--world-only', '--realm', realm, '--site', site], { cwd: repo, stdio: 'inherit' })
  } finally { rmSync(site, { recursive: true, force: true }) }
  const built = JSON.parse(readFileSync(join(page, 'build.json'), 'utf8')).commit
  if (built && !built.startsWith(commit)) throw new Error(`the page is commit ${built.slice(0, 12)} and this is ${commit}: build it again`)
  rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true })
  for (const kind of ['server', 'master']) {
    const name = `voxelwright-${kind}-${commit}-linux-x64`
    if (!existsSync(join(packages, `${name}.tar.gz`))) throw new Error(`no ${name}.tar.gz: commit, then node scripts/packages.mjs --platforms linux-x64`)
    execFileSync('tar', ['-xzf', join(packages, `${name}.tar.gz`), '-C', out])
    renameSync(join(out, name), join(out, kind))
  }
  cpSync(page, join(out, 'page'), { recursive: true })
  // No service worker here: it keeps a shell from before an update, whose release the server no longer has.
  for (const f of ['sw.js', '_headers']) rmSync(join(out, 'page', f), { force: true })
  for (const f of ['play.html', 'play.js']) cpSync(join(here, f), join(out, 'page', f))
  mkdirSync(join(out, 'units'))
  for (const f of readdirSync(here).filter((f) => f.endsWith('.service'))) cpSync(join(here, f), join(out, 'units', f))
  cpSync(join(here, 'install.sh'), join(out, 'install.sh'))
  writeFileSync(join(out, 'play.caddy'), caddyFile(readFileSync(join(here, 'play.caddy'), 'utf8'), readFileSync(join(page, '_headers'), 'utf8')))
  writeFileSync(join(out, 'VERSION'), `${commit}\n`)
  console.log(`${out}: the play server at ${commit}, release ${JSON.parse(readFileSync(join(page, 'current.json'), 'utf8')).release.slice(0, 12)}`)
}
if (import.meta.main) main()
