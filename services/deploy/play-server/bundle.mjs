// Everything the shared server's machine runs, in one folder to copy to the VPS (#2353, #2386): the dedicated server and
// the master (scripts/packages.mjs), the updater that keeps the server on voxels.world's version from then on, the units,
// the master's public route and install.sh. The game's page is voxels.world's own: nothing of it is here.
//
//   node scripts/packages.mjs --platforms linux-x64
//   node services/deploy/play-server/bundle.mjs [--out dist-play]
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)), repo = resolve(here, '../../..')
const at = process.argv.indexOf('--out'), out = resolve(repo, at > 0 ? process.argv[at + 1] : 'dist-play'), packages = join(repo, 'dist-packages')
const commit = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true })
for (const kind of ['server', 'master']) {
  const name = `voxelwright-${kind}-${commit}-linux-x64`
  if (!existsSync(join(packages, `${name}.tar.gz`))) throw new Error(`no ${name}.tar.gz: commit, then node scripts/packages.mjs --platforms linux-x64`)
  execFileSync('tar', ['-xzf', join(packages, `${name}.tar.gz`), '-C', out])
  renameSync(join(out, name), join(out, kind))
}
const offer = readFileSync(join(packages, 'voxelwright-server-linux-x64.json'), 'utf8')
if (JSON.parse(offer).commit !== commit) throw new Error('dist-packages names a server of another commit: run scripts/packages.mjs again')
writeFileSync(join(out, 'server', 'server.json'), offer)
for (const d of ['units', 'ops']) mkdirSync(join(out, d))
for (const f of readdirSync(here).filter((f) => /\.(service|timer)$/.test(f))) cpSync(join(here, f), join(out, 'units', f))
cpSync(join(here, 'update.mjs'), join(out, 'ops', 'update.mjs'))
for (const f of ['install.sh', 'front.caddy']) cpSync(join(here, f), join(out, f))
writeFileSync(join(out, 'VERSION'), `${commit}\n`)
console.log(`${out}: the shared server and its master at ${commit}`)
