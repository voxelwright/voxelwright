// Restock the pinned San Francisco release with mesh cars (#584): one command per car added, no hand edits.
//
//   node engine/sf/ship-cars.mjs --baked <glb dir> [--add id1,id2] [--lib <dir>] [--pin] [--no-fetch]
//
// 1. The library starts as the pinned release's own `cars/` (engine/sf/pilot/current.json, read from the paint folder).
//    When the pinned release is not yet staged locally and `deploy/data.json` names the same pin, `ship-cars.mjs`
//    automatically runs `node deploy/data.mjs fetch` to restore it (pass `--no-fetch` to fail instead).
// 2. The retired voxel cars (`RETIRED`) leave it, with any sidecar no remaining car names.
// 3. Each `--add` id is baked into it from its GLB in `--baked` (sf/cars.mjs `--cars`, which merges the index).
// 4. `release.py --restock --cars` stages it beside the pin in the paint folder and prints the new digest.
// 5. `--pin` copies the manifest to engine/sf/pilot/releases/<digest>/, points current.json at it, and runs
//    `node engine/sf/build.mjs` and `node deploy/data.mjs pack` (release.md §4). Commit the three together.
//
// Without `--add` it restocks the pinned library minus the retired cars. `--lib` keeps the library somewhere you name
// (default: a fresh folder under ~/.cache/vw-ship-cars); a folder that already holds an index.json is used as it is.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')
/** The blocky cars the mesh cars replace (#584), the one list of them: the Marconi 3 (`saloon`) and the PayMo robotaxi
 * stay until their mesh rebuilds ship, then join it. Transit (bus, streetcar, trolley, cable car) stays. */
export const RETIRED = ['coupe', 'hatch', 'van', 'truck']
const PAINT = join(homedir(), '.village', 'engine', 'bay', '450-city-paint', 'sf')
const PY = join(homedir(), '.village', 'engine', 'bay', 'venv', 'bin', 'python')

/** The files a car record names beside it (release.py `hero_sidecars`). */
export const sidecarsOf = (car) => [car.heroMesh, car.heroLod1, car.heroSurfaceMask, ...(car.heroSubMeshes ?? []).map((s) => s?.descriptor)]
  .filter(Boolean).map((r) => r.url)

/** Drops `ids` from the library in `dir` and every sidecar no car left in it names. Returns the ids it dropped. */
export function retire(dir, ids = RETIRED) {
  const indexPath = join(dir, 'index.json')
  const index = JSON.parse(readFileSync(indexPath, 'utf8'))
  const dropped = index.cars.filter((c) => ids.includes(c.id)).map((c) => c.id)
  index.cars = index.cars.filter((c) => !ids.includes(c.id))
  for (const id of dropped) rmSync(join(dir, `${id}.json`), { force: true })
  const named = new Set(index.cars.flatMap((c) => sidecarsOf(JSON.parse(readFileSync(join(dir, c.path), 'utf8')))))
  for (const f of readdirSync(dir)) if (/^[0-9a-f]{64}\.(hms|png)$/.test(f) && !named.has(f)) rmSync(join(dir, f))
  writeFileSync(indexPath, JSON.stringify(index, null, 1))
  return dropped
}

const run = (cmd, args, opts = {}) => {
  console.log('$', cmd, args.join(' '))
  const r = spawnSync(cmd, args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts })
  if (r.stdout) process.stdout.write(r.stdout)
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed (${r.status})`)
  return r.stdout ?? ''
}

/**
 * Ensures the pinned release is staged under `paintDir` before restocking. When missing locally and `deploy/data.json`
 * names the same pin, automatically restores it via `node deploy/data.mjs fetch` (unless `autoFetch` is false).
 */
export function ensureStagedRelease(
  pin,
  {
    paintDir = PAINT,
    repoDir = repo,
    autoFetch = true,
    exists = existsSync,
    readFile = readFileSync,
    fetchFn = () => run(process.execPath, ['deploy/data.mjs', 'fetch'], { stdio: 'inherit' }),
  } = {},
) {
  const from = join(paintDir, 'releases', pin, 'cars')
  if (exists(from)) return from
  const dataRecordPath = join(repoDir, 'deploy/data.json')
  if (autoFetch && exists(dataRecordPath)) {
    let recordPin = null
    try { recordPin = JSON.parse(readFile(dataRecordPath, 'utf8')).pin } catch { recordPin = null }
    if (recordPin === pin) {
      console.log(`pinned release ${pin.slice(0, 12)} is not in ${paintDir}; restoring it with 'node deploy/data.mjs fetch'`)
      fetchFn()
      if (exists(from)) return from
    }
  }
  throw new Error(
    `the pinned release ${pin} is not in ${paintDir}: run 'node deploy/data.mjs fetch' to restore the pinned release bundle, or stage it per engine/sf/release.md`,
  )
}

function main(argv) {
  const arg = (name) => { const at = argv.indexOf(`--${name}`); return at >= 0 ? argv[at + 1] : undefined }
  const add = (arg('add') ?? '').split(',').filter(Boolean)
  const baked = arg('baked')
  if (add.length && !baked) throw new Error('--add needs --baked <glb dir>')
  const pin = JSON.parse(readFileSync(join(repo, 'engine/sf/pilot/current.json'), 'utf8')).release
  const from = ensureStagedRelease(pin, { autoFetch: !argv.includes('--no-fetch') })
  const lib = resolve(arg('lib') ?? join(homedir(), '.cache', 'vw-ship-cars', `${pin.slice(0, 8)}-${Date.now()}`))
  if (!existsSync(join(lib, 'index.json'))) {
    mkdirSync(lib, { recursive: true })
    for (const f of readdirSync(from)) copyFileSync(join(from, f), join(lib, f))
  }
  console.log('retired:', retire(lib).join(' ') || 'none left')
  for (const id of add) run(process.execPath, ['engine/sf/cars.mjs', lib, '--baked', baked, '--cars', id], { stdio: ['ignore', 'pipe', 'inherit'] })
  // The same library restocked again is the release already staged (release.py refuses to overwrite it).
  const staged = spawnSync(PY, ['engine/sf/release.py', '--restock', '--cars', lib, '--base', pin, '-', PAINT], { cwd: repo, encoding: 'utf8' })
  const again = staged.stderr.match(/releases\/([0-9a-f]{64}) already exists/)
  if (staged.status !== 0 && !again) throw new Error(`release.py --restock failed: ${staged.stderr}`)
  const digest = again ? again[1] : staged.stdout.trim().split(/\s+/)[0]
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`no digest from release.py: ${staged.stdout}${staged.stderr}`)
  console.log('library', lib, 'staged as', digest)
  if (!argv.includes('--pin')) return
  const dest = join(repo, 'engine/sf/pilot/releases', digest)
  mkdirSync(dest, { recursive: true })
  copyFileSync(join(PAINT, 'releases', digest, 'manifest.json'), join(dest, 'manifest.json'))
  writeFileSync(join(repo, 'engine/sf/pilot/current.json'), JSON.stringify({ version: 1, release: digest, manifest: `releases/${digest}/manifest.json` }, null, 2) + '\n')
  run(process.execPath, ['engine/sf/build.mjs'], { stdio: 'inherit' })
  run(process.execPath, ['deploy/data.mjs', 'pack'], { stdio: 'inherit' })
  console.log(`pinned ${digest}: commit engine/sf/pilot/current.json, engine/sf/pilot/releases/${digest}/manifest.json and deploy/data.json together`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
