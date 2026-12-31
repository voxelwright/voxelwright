// Restock the pinned San Francisco release with mesh or 5-tier sculpted cars (#584, #1260, #2161): one command per car added, no hand edits.
//
//   node engine/sf/ship-cars.ts [--garage <factory garage>] [--sculpted-dir <dir>] [--add id1,id2] [--lib <dir>] [--portraits[=all|missing]] [--skip-portraits] [--no-valet] [--pin] [--no-fetch]
//
// 1. The library starts as the pinned release's own `cars/` (engine/sf/pilot/current.json, read from the paint folder).
//    When the pinned release is not yet staged locally and `services/deploy/data.json` names the same pin, `ship-cars.ts`
//    automatically runs `node services/deploy/data.ts fetch` to restore it (pass `--no-fetch` to fail instead).
// 2. The retired voxel cars (`RETIRED`) leave it, with any sidecar no remaining car names.
// 3. Each `--add` id imports its reviewed 5-tier sculpted VLOD1 package (`<id>_base.vlod` + `<id>_hi.glb` + fitted core
//    from `--sculpted-dir` or `--garage`) or legacy HSK1 pack from `--garage`.
// 4. `release.py --restock --cars` stages it beside the pin in the paint folder and prints the new digest.
// 5. Unless `--no-valet`, updates `engine/page/valet/` and `valet-models.ts` via `sf/valet-fleet.ts`, and unless
//    `--skip-portraits`, photographs newly added or missing mesh/sculpted cars on the podium via `sf/valet-podium.ts`.
// 6. `--pin` verifies Valet portraits (`test/valet-portraits.mjs`), copies the manifest to
//    engine/sf/pilot/releases/<digest>/, points current.json at it, writes the opening's road from it again
//    (`engine/sf/intro/route.ts`), and runs `node engine/sf/build.ts` and `node services/deploy/data.ts pack`
//    (release.md §4). Commit the pin, manifest, data.json, chase-route.ts, and updated valet files together.
//
// Without `--add` it restocks the pinned library minus the retired cars. `--lib` keeps the library somewhere you name
// (default: a fresh folder under ~/.cache/vw-ship-cars); a folder that already holds an index.json is used as it is.
import { addFactoryCar, addSculptedCar, resolveSculptedPackage } from './factory-car.ts'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { findMissingValetPortraits } from './valet-podium.ts'
import { carColors } from '../page/summon.ts'
import type { LibraryIndex } from './cars.ts'
import type { ShippedRecord } from './factory-car.ts'

const DEFAULT_DATA = process.env.VW_FACTORY_DIR ? resolve(process.env.VW_FACTORY_DIR) : join(homedir(), '.village/engine/factory')

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')
/** The blocky cars no mesh car replaced (#584), the one list of them. */
export const RETIRED = ['hatch', 'van', 'truck']
const PAINT = join(homedir(), '.village', 'engine', 'bay', '450-city-paint', 'sf')
const PY = join(homedir(), '.village', 'engine', 'bay', 'venv', 'bin', 'python')

/** The files a car record names beside it (release.py `hero_sidecars`). */
export const sidecarsOf = (car: Pick<ShippedRecord, 'heroMesh' | 'heroLod1' | 'heroSurfaceMask' | 'heroSubMeshes' | 'husk' | 'sculpted'>): string[] => [
  car.heroMesh,
  car.heroLod1,
  car.heroSurfaceMask,
  car.husk?.desktop,
  car.husk?.phone,
  car.husk?.wheel,
  car.sculpted?.base,
  car.sculpted?.hi,
  ...(car.sculpted?.lods ?? []),
  car.sculpted?.understructure,
  ...(car.heroSubMeshes ?? []).map((s) => s?.descriptor),
  // The filter leaves only the files that are named.
].filter(Boolean).map((r) => r!.url)

/** Drops `ids` from the library in `dir` and every sidecar no car left in it names. Returns the ids it dropped. */
export function retire(dir: string, ids = RETIRED) {
  const indexPath = join(dir, 'index.json')
  // Written by cars.ts, and by factory-car.ts when a car is added.
  const index: LibraryIndex = JSON.parse(readFileSync(indexPath, 'utf8'))
  const dropped = index.cars.filter((c) => ids.includes(c.id)).map((c) => c.id)
  index.cars = index.cars.filter((c) => !ids.includes(c.id))
  for (const id of dropped) rmSync(join(dir, `${id}.json`), { force: true })
  const named = new Set(index.cars.flatMap((c) => sidecarsOf(JSON.parse(readFileSync(join(dir, c.path), 'utf8')))))
  for (const f of readdirSync(dir)) if (/^[0-9a-f]{64}\.(hms|png|bin|vlod|glb)$/.test(f) && !named.has(f)) rmSync(join(dir, f))
  writeFileSync(indexPath, JSON.stringify(index, null, 1))
  return dropped
}

const run = (cmd: string, args: string[], opts: { stdio?: 'inherit' } = {}) => {
  console.log('$', cmd, args.join(' '))
  const r = spawnSync(cmd, args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts })
  if (r.stdout) process.stdout.write(r.stdout)
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed (${r.status})`)
  return r.stdout ?? ''
}

export interface StagedReleaseOptions {
  paintDir?: string
  repoDir?: string
  autoFetch?: boolean
  exists?: (path: string) => boolean
  readFile?: (path: string, encoding: 'utf8') => string
  fetchFn?: () => unknown
}
/**
 * Ensures the pinned release is staged under `paintDir` before restocking. When missing locally and `services/deploy/data.json`
 * names the same pin, automatically restores it via `node services/deploy/data.ts fetch` (unless `autoFetch` is false).
 */
export function ensureStagedRelease(
  pin: string,
  {
    paintDir = PAINT,
    repoDir = repo,
    autoFetch = true,
    exists = existsSync,
    readFile = readFileSync,
    fetchFn = () => run(process.execPath, ['services/deploy/data.ts', 'fetch'], { stdio: 'inherit' }),
  }: StagedReleaseOptions = {},
) {
  const from = join(paintDir, 'releases', pin, 'cars')
  if (exists(from)) return from
  const dataRecordPath = join(repoDir, 'services/deploy/data.json')
  if (autoFetch && exists(dataRecordPath)) {
    let recordPin: string | null = null
    try { recordPin = JSON.parse(readFile(dataRecordPath, 'utf8')).pin } catch { recordPin = null }
    if (recordPin === pin) {
      console.log(`pinned release ${pin.slice(0, 12)} is not in ${paintDir}; restoring it with 'node services/deploy/data.ts fetch'`)
      fetchFn()
      if (exists(from)) return from
    }
  }
  throw new Error(
    `the pinned release ${pin} is not in ${paintDir}: run 'node services/deploy/data.ts fetch' to restore the pinned release bundle, or stage it per engine/sf/release.md`,
  )
}

export interface ShipValetOptions {
  /** Ids named by `--add`. */
  add?: string[]
  mesh?: string[]
  cell?: string[]
  missingMeshIds?: string[]
  missingCellIds?: string[]
  pin?: boolean
  /** `all`, `missing`, or null without the flag. */
  portraits?: string | null
  skipPortraits?: boolean
  skipValet?: boolean
}
/** Plans which Valet fleet & podium-portrait steps run for a `ship-cars.ts` invocation. */
export function planShipValet({ add = [], mesh = [], cell = [], missingMeshIds = [], missingCellIds = [], pin = false, portraits = null, skipPortraits = false, skipValet = false }: ShipValetOptions = {}) {
  if (skipValet) return { runFleet: false, portraitIds: [], cellIds: [], verifyPortraits: false }
  const portraitIds = skipPortraits ? []
    : portraits === 'all' ? [...mesh]
      : [...new Set([...add, ...(portraits === 'missing' || pin || add.length ? missingMeshIds : [])])].filter((id) => mesh.includes(id))
  const cellIds = skipPortraits ? []
    : portraits === 'all' ? [...cell]
      : [...new Set([...add, ...(portraits === 'missing' || pin || add.length ? missingCellIds : [])])].filter((id) => cell.includes(id))
  return {
    runFleet: true,
    portraitIds,
    cellIds,
    verifyPortraits: Boolean(pin && !skipPortraits),
  }
}

/**
 * The Valet's fleet as `engine/page/valet-models.ts` holds it now. `valet-fleet.ts` rewrites that file in a child
 * process, so it is imported fresh (a query string makes a new module) rather than read once at start-up.
 */
async function readValetModels(): Promise<{ allModels: string[]; mesh: string[] }> {
  const m: { meshFleet?: unknown; fleetModels?: unknown } = await import(`${pathToFileURL(join(repo, 'engine/page/valet-models.ts')).href}?at=${Date.now()}`)
  if (!Array.isArray(m.meshFleet) || !m.fleetModels || typeof m.fleetModels !== 'object') throw new Error('engine/page/valet-models.ts exports no meshFleet array or fleetModels table')
  return { allModels: Object.keys(m.fleetModels), mesh: [...m.meshFleet] }
}

async function main(argv: string[]) {
  const arg = (name: string) => { const at = argv.indexOf(`--${name}`); return at >= 0 ? argv[at + 1] : undefined }
  const add = (arg('add') ?? '').split(',').filter(Boolean)
  const garage = resolve(arg('garage') ?? join(DEFAULT_DATA, 'garage'))
  if (arg('baked')) throw new Error('--add reads reviewed HSK1 car packs from a garage folder. Use --garage <dir> for a different garage.')
  const sculptedDirs = argv.flatMap((a, i) => (a === '--sculpted-dir' && argv[i + 1] ? [resolve(argv[i + 1])] : []))
  const portraitsFlag = argv.find((a) => a === '--portraits' || a.startsWith('--portraits='))
  const portraitsArg = portraitsFlag === '--portraits' ? 'all'
    : portraitsFlag ? portraitsFlag.slice('--portraits='.length)
      : null
  if (portraitsArg !== null && portraitsArg !== 'all' && portraitsArg !== 'missing') {
    throw new Error(`--portraits must be "all" or "missing" (got "${portraitsArg}")`)
  }
  const skipPortraits = argv.includes('--skip-portraits')
  const skipValet = argv.includes('--no-valet')
  const doPin = argv.includes('--pin')
  const pinHash = (JSON.parse(readFileSync(join(repo, 'engine/sf/pilot/current.json'), 'utf8')) as { release: string }).release
  const from = ensureStagedRelease(pinHash, { autoFetch: !argv.includes('--no-fetch') })
  const lib = resolve(arg('lib') ?? join(homedir(), '.cache', 'vw-ship-cars', `${pinHash.slice(0, 8)}-${Date.now()}`))
  if (!existsSync(join(lib, 'index.json'))) {
    mkdirSync(lib, { recursive: true })
    for (const f of readdirSync(from)) copyFileSync(join(from, f), join(lib, f))
  }
  console.log('retired:', retire(lib).join(' ') || 'none left')
  for (const id of add) {
    const sculptedDir = sculptedDirs.find((dir) => resolveSculptedPackage(dir, id))
    if (sculptedDir) addSculptedCar(lib, sculptedDir, id, { dropHusk: true })
    else addFactoryCar(lib, garage, id)
  }
  // The same library restocked again is the release already staged (release.py refuses to overwrite it).
  const staged = spawnSync(PY, ['engine/sf/release.py', '--restock', '--cars', lib, '--base', pinHash, '-', PAINT], { cwd: repo, encoding: 'utf8' })
  const again = staged.stderr.match(/releases\/([0-9a-f]{64}) already exists/)
  if (staged.status !== 0 && !again) throw new Error(`release.py --restock failed: ${staged.stderr}`)
  const digest = again ? again[1] : staged.stdout.trim().split(/\s+/)[0]
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`no digest from release.py: ${staged.stdout}${staged.stderr}`)
  console.log('library', lib, 'staged as', digest)

  if (!skipValet) {
    run(process.execPath, [
      'engine/sf/valet-fleet.ts',
      lib,
      ...sculptedDirs.flatMap((d) => ['--sculpted-dir', d]),
    ], { stdio: 'inherit' })
    const { allModels, mesh } = await readValetModels()
    const cell = allModels.filter((id) => !mesh.includes(id))
    const missing = findMissingValetPortraits({
      models: allModels,
      mesh,
      colors: Object.keys(carColors),
      outDir: join(repo, 'engine/page/valet'),
      rolesOutDir: join(repo, 'engine/test/fixtures/valet-roles'),
    })
    const plan = planShipValet({ add, mesh, cell, missingMeshIds: missing.missingMeshIds, missingCellIds: missing.missingCellIds, pin: doPin, portraits: portraitsArg, skipPortraits, skipValet })
    if (plan.portraitIds.length) {
      run(process.execPath, [
        'engine/sf/valet-podium.ts',
        '--assets', lib,
        ...sculptedDirs.flatMap((d) => ['--sculpted-dir', d]),
        ...plan.portraitIds,
      ], { stdio: 'inherit' })
    }
    if (plan.cellIds.length) {
      run(process.execPath, ['engine/sf/valet-portraits.ts', ...plan.cellIds], { stdio: 'inherit' })
    }
    if (plan.verifyPortraits) {
      run(process.execPath, ['engine/test/valet-portraits.mjs'], { stdio: 'inherit' })
    }
  }

  if (!doPin) return
  const dest = join(repo, 'engine/sf/pilot/releases', digest)
  mkdirSync(dest, { recursive: true })
  copyFileSync(join(PAINT, 'releases', digest, 'manifest.json'), join(dest, 'manifest.json'))
  writeFileSync(join(repo, 'engine/sf/pilot/current.json'), JSON.stringify({ version: 1, release: digest, manifest: `releases/${digest}/manifest.json` }, null, 2) + '\n')
  run(process.execPath, ['engine/sf/intro/route.ts'], { stdio: 'inherit' })
  run(process.execPath, [
    'engine/sf/build.ts',
    ...sculptedDirs.flatMap((d) => ['--sculpted-dir', d]),
  ], { stdio: 'inherit' })
  run(process.execPath, ['services/deploy/data.ts', 'pack'], { stdio: 'inherit' })
  console.log(`pinned ${digest}: commit engine/sf/pilot/current.json, engine/sf/pilot/releases/${digest}/manifest.json, services/deploy/data.json, games/voxels-world/places/sf/intro/chase-route.ts, and engine/page/valet/ together`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2))
