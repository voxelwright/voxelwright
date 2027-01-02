// The San Francisco realm as a static folder (#450, stage 1): the engine's own page (page/main.ts) run alone, with
// the realm's record (sf/realm.json) in the page, a pinned release of the city's tiles beside it (sf/release.md), and
// its kept living things. Any host of plain files serves it: no page server, no world's process, no helper.
//
//   node sf/build.ts [--out dist-sf] [--from <full_run.py output>] [--far <far.json>] [--staged <a staged sf folder>] [--street-manifest <a release manifest>] [--car <shelf record>] [--quality 11] [--br-only releases/,bay/] [--place reflink,link,copy] [--fast [--reuse <an earlier build>]] [--names]
//   node sf/build.ts --help    every flag; one it does not have, or one without its value, exits 2 before anything is cleared (#3004)
//
// `--place` says how the release's files and their Brotli copies may reach the output, first choice first
// (sf/release-files.ts, #2423): sharing blocks with ~/.village where the disk can, else hard-linked, else copied. Write
// inside the output's release folder only with `writeApart`: a hard-linked file is the original.
//
// `--fast` is for local QA and Studio sessions, never a release: the release's objects (tiles, far, names, graphs,
// street life) are linked from the staged release rather than cloned (the city's 12k files and 6.6 GB), or with
// `--reuse <dist>` from an earlier build of the same release (its manifest the same bytes), and nothing is
// Brotli-compressed (a host sends the plain files). Only `packs/` is written, since it is the build's own. It needs
// an `--out` of its own: never dist-sf, which deploy/assemble.ts ships. `--extra-car <record.json>` (with `--fast`
// only; repeatable) adds one baked car record kept outside the repository (sf/bake-mesh.mjs) to the build's street
// cars beside the release's own, so a local run can show it (`?streetModel=<its id>`): the release's cars folder is
// then a folder of links to its own files, with the record copied in and an index that lists both (#961).
//
// By default the page takes the combined release the data lane staged (`450-city-paint/sf`: tiles, names, graphs,
// street life, cars and the far model), copying its pointer and the one release it names; that release must be the one
// pinned in sf/pilot/current.json. `--staged` takes another staged folder, so the page follows whichever release its
// pointer names. `--from` (with `--far`) makes one with sf/release.py, the data lane's one owner of its layout, from
// the verified output of bay/full_run.py, and points this build at it even before a panel has promoted it. Every file a host sends is also written Brotli-compressed beside itself
// (`<file>.br`), for a host to send with `Content-Encoding: br` (player/serve.ts does, as R2 objects stored with that
// encoding would). A host that does not send the plain file, which is the same release: nothing is lost but bytes.
//
// Modules are written as player/build.ts writes them: Node's own stripper over each module the page reaches, with
// `.ts` addresses written `.js`, nothing bundled. The tiles, the car and this folder never go in git.
import { stripTypeScriptTypes } from 'node:module'
import { copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { availableParallelism, homedir } from 'node:os'
import { Worker } from 'node:worker_threads'
import { eggOverlay, landingVideos } from '../../services/site/lib/egg-overlay.ts'
import { memes } from './add-egg.ts'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { brotliCompressSync, constants } from 'node:zlib'
import { coreDecks, marksBytes, marksIn, said, squaresBytes, underDecks } from './marks.ts'
import { cityGraphs, said as kerbsSaid } from './kerbs.ts'
import { bridgesBin, said as bridgesSaid } from './bridges.ts'
import { landmarksBin } from './landmarks.ts'
import { tunnelsBin } from './tunnels.ts'
import { placeRulesBin, readBuildingTraits, releaseRules, reviewedLots, rulesFile } from './place-rules.ts'
import { checkPlacedInRelease, loadPlacedThings } from './placed-things.ts'
import { give, openCore, readHouseSection } from './houses.ts'
import { said as wiresSaid } from './wires.ts'
import { buildPlaces } from './places.ts'
import { releaseCredits } from '../page/release-credits.ts'
import { bundleHorizon, makePack, streamPacks } from './stream-packs.ts'
import { streamGroups } from '../page/stream-packs.ts'
import { SF_PLAYER_SKIN, sfPackedRoster, sfResidentRosterComplete } from '../page/sf-resident-roster.ts'
import { wornLooks } from '../page/hero-limits.ts'
import { seated } from './boards.ts'
import { loaderPage } from './loading-page.ts'
import { assembleSfPage, placeManifestTag, scriptJson } from './page-html.ts'
import { pageImports } from '../build/page-paths.ts'
import { bundlePage } from './bundle.ts'
import { assembleGameCss } from '../kit/tools/css.mjs'
import { createFreshSfOutput } from './build-output.ts'
import { aside } from './build-aside.ts'
import { WAYS, releaseFiles, sumFiles, writeApart } from './release-files.ts'
import { JUNCTIONS_FILE, junctionsFor } from './junctions.ts'
import { copyGameAudioBank } from '../sound/packs/game-bank.ts'
import type { factoryAssets } from './factory-car.ts'
import { findMissingValetPortraits } from './valet-podium.ts'
import { carColors, carModels } from '../page/summon.ts'
import { meshFleet } from '../page/valet-models.ts'
import { PROTO } from '../page/wire.ts'
import { adPictures } from './ad-pictures.ts'
import { inspectCore } from '../perf/dist-guard.mjs'
import type { Locker } from '../page/eggs-lockers.ts'
import type { Local } from '../page/local.ts'
import type { WireSizes } from '../page/offline.ts'
import type { PackConfig } from '../page/pack.ts'
import type { Fail, LandingScripts } from './bundle.ts'
import type { SculptedFiles, ShippedRecord } from './factory-car.ts'
import type { CityLandmark } from './landmark-tiles.ts'
import type { ReleasePointer } from './place-rules.ts'
import type { PlacedThing } from './placed-things.ts'
import type { Way } from './release-files.ts'
import type { ReleaseLibrary, WholeManifest } from './shapes.ts'
import type { WheelPackInfo } from './wheel-pack.ts'

/**
 * The realm's record as the build fills it: sf/realm.json, then what page/local.ts reads, and what others read of the
 * same record: the protocol its pages speak and the wheel packs beside it.
 */
interface RealmRecord extends Local {
  arrive: { at: [number, number, number]; yaw: number; pitch: number }
  proto?: typeof PROTO
  wheels?: string[]
  bay?: NonNullable<Local['bay']> & { heroes: CityLandmark[] }
}
/** The release's pointer as this build writes it. `trial`: its rules are not the release's own. */
interface BuildPointer extends ReleasePointer { version: number; buildings?: 1; trial?: 1; rulesSha256?: string }
/** `cars/index.json` of a release: what this build reads of a car's row. */
interface CarIndex { cars: { id: string; path: string; [more: string]: unknown }[] }
/** A car's record. What this build only passes on, it does not look into. */
interface CarRecord extends Partial<ShippedRecord> { [more: string]: unknown }
/** A wheel pack the release's own cars name (factory-car.ts `factoryAssets`). */
type WheelAsset = ReturnType<typeof factoryAssets>[number]
/** A sculpted car as the realm's record lists it. */
type SculptedEntry = NonNullable<Local['sculpted']>[number]
/** What JSON holds. */
type Json = { [key: string]: Json } | Json[] | string | number | boolean | null | undefined

const root = dirname(dirname(fileURLToPath(import.meta.url)))

// A module the page reaches is TypeScript (stripped) and so is what it shares with Node (make/*.ts: the
// maker, page/maker.ts), beside a little JavaScript: both are written `.js`, which every host sends as a script.
export const NAMED = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|new URL\(\s*)(['"`])(\.{1,2}\/[^'"`?$]+?)\.(ts|mjs)\b/g
const js = (text: string) => text.replace(NAMED, '$1$2$3.js')
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))
const NODE_IMPORT = /\bfrom\s*['"]node:|\bimport\s*['"]node:/
const SF_ENTRY = '../games/voxels-world/places/sf/client.ts'
export const SF_REQUIRED_MODULES = [
  'page/realm-ui.js', 'page/weather.js', 'page/typeface.js',
  'kit/src/index.js', 'kit/src/engine.js', 'kit/src/core/fonts/block.js', 'kit/src/core/fonts/zakon.js',
  'blocks/renderer.js', 'blocks/stage.js',
] as const

export interface SfMissingImport {
  from: string
  specifier: string
  target: string
}

export interface WalkSfOptions {
  /** Override file reading for engine-root-relative paths (returning `undefined` falls back to disk). */
  read?: (relPath: string) => string | undefined
  /** Called for each emitted module file during a `--no-bundle` build. */
  emit?: (relPath: string, body: string) => void
  /** Optional cache of stripped TypeScript text keyed by absolute file path (bypassed for `read` overrides). */
  cache?: Map<string, string>
}

export interface SfModuleGraph {
  pageModules: Set<string>
  modules: Set<string>
  emitted: Set<string>
  missing: SfMissingImport[]
  outsideEngine: string[]
  nodeImports: string[]
}

/**
 * Walks the `--no-bundle` SF module graph from `games/voxels-world/places/sf/client.ts` plus `kit/src/`,
 * scanning stripped TypeScript with `NAMED` exactly as `sf/build.ts --no-bundle` does.
 */
export function walkSfModules(engineRoot = root, options: WalkSfOptions = {}): SfModuleGraph {
  const { read, emit, cache } = options
  const readModule = (relPath: string): string | null => {
    const custom = read?.(relPath)
    if (custom !== undefined) return relPath.endsWith('.ts') ? stripTypeScriptTypes(custom) : custom
    const key = resolve(engineRoot, relPath)
    const hit = cache?.get(key)
    if (hit !== undefined) return hit
    if (!existsSync(key)) return null
    const source = readFileSync(key, 'utf8')
    const text = relPath.endsWith('.ts') ? stripTypeScriptTypes(source) : source
    cache?.set(key, text)
    return text
  }
  const modules = new Set<string>(), emitted = new Set<string>(), todo: string[] = []
  const origin = new Map<string, { from: string; specifier: string }>()
  const missing: SfMissingImport[] = [], outsideEngine: string[] = [], nodeImports: string[] = []
  const reachOf = (from: string, text: string, queue: string[]) => {
    const fromDir = resolve(engineRoot, dirname(from))
    for (const [, , , path, ext] of text.matchAll(NAMED)) {
      const to = relative(engineRoot, resolve(fromDir, `${path}.${ext}`))
      if (!modules.has(to)) {
        modules.add(to)
        origin.set(to, { from, specifier: `${path}.${ext}` })
        queue.push(to)
      }
    }
  }
  modules.add(SF_ENTRY); todo.push(SF_ENTRY)
  while (todo.length) {
    const path = todo.pop()
    if (path === undefined) break
    const text = readModule(path)
    if (text === null) {
      const via = origin.get(path)
      missing.push({ from: via?.from ?? '<entry>', specifier: via?.specifier ?? path, target: path })
      continue
    }
    reachOf(path, text, todo)
    // Never write an engine-relative ../kits or ../games source outside the output tree.
    const repoModule = path.startsWith('..' + sep)
    const target = repoModule ? relative(dirname(engineRoot), join(engineRoot, path)) : path
    if (repoModule && !/^(kits|games)[/\\]/.test(target)) { outsideEngine.push(path); continue }
    // The maker in the page (page/maker.ts) must reach nothing of Node: a module that imports it would not load there.
    if (/\.(mjs|ts)$/.test(path) && text.includes('node:') && NODE_IMPORT.test(text)) nodeImports.push(path)
    const outPath = target.replace(/\.(ts|mjs)$/, '.js')
    emitted.add(outPath)
    emit?.(outPath, js(repoModule ? pageImports(text) : text))
  }
  const pageModules = new Set(modules)
  // ── The realm's controls (page/realm-ui.ts): the Voxelmorphism kit beside the page ──
  // The page asks for the kit by address, not by import, so the walk above does not reach it: its modules (the .js as
  // they are, with .ts addresses written .js), the engine's renderer they draw with (blocks/renderer.ts and what it
  // reaches), its stylesheet, and every font it names: IBM Plex for text, and the kit's own faces (page/typeface.ts picks
  // which of them sets the legends on the keys and the lettering on the boards).
  const kitFiles = files(join(engineRoot, 'kit/src')).map((f) => relative(engineRoot, f)).filter((file) => /(?<!\.d)\.(js|ts)$/.test(file))
  for (const file of kitFiles) modules.add(file)
  const kitTodo: string[] = []
  for (const file of kitFiles) {
    // (A module of the kit renamed to TypeScript, #2877, is stripped and written .js like the rest.)
    const text = readModule(file)
    if (text === null) continue
    reachOf(file, text, kitTodo)
    const outPath = file.replace(/\.ts$/, '.js')
    emitted.add(outPath)
    emit?.(outPath, js(text))
  }
  while (kitTodo.length) {
    const path = kitTodo.pop()
    if (path === undefined) break
    const text = readModule(path)
    if (text === null) {
      const via = origin.get(path)
      missing.push({ from: via?.from ?? '<kit>', specifier: via?.specifier ?? path, target: path })
      continue
    }
    reachOf(path, text, kitTodo)
    const outPath = path.replace(/\.(ts|mjs)$/, '.js')
    emitted.add(outPath)
    emit?.(outPath, js(text))
  }
  return { pageModules, modules, emitted, missing, outsideEngine, nodeImports }
}

const USAGE = `usage: node engine/sf/build.ts [--out <dir>] [--fast [--reuse <dir>]] [options]

Builds the San Francisco realm as a static folder. It CLEARS its output folder first, unless --fresh-out is given.

Output:
  --out <dir>               where to build (default engine/dist-sf; a folder that is a symlink is refused)
  --fresh-out               refuse an output folder that exists, instead of clearing it
  --fast                    for local QA, never a release: links the release's files, compresses nothing; needs its own --out
  --reuse <dir>             with --fast: link the release's files from this earlier build of the same release
  --place <ways>            how release files reach the output, first choice first (default ${WAYS.join(',')})
  --quality <n>             Brotli quality (default 11)
  --br-only <prefixes>      write Brotli copies only under these folders, e.g. releases/,bay/
  --no-packs                do not write the stream packs
  --no-bundle               write each module by itself instead of bundling
  --names                   keep function names in the bundle, to read a CPU profile

Core:
  --browser-core            ship the slim browser core (the default without --fast)
  --full-core               ship engine/page/core.wasm as it is (the default with --fast)

The city's release (default: the staged pin):
  --staged <dir>            another staged sf folder
  --from <dir>              make the release from this full_run.py output
  --far <far.json>          the far model for a release made here
  --far-folder <dir>        the far model for a release that has none
  --graphs <dir>            the street graphs
  --street-manifest <file>  a release manifest for street life and cars
  --placed-things <module>  check what the place holds at a height of its own
  --road-material <file>    a compiled roadFinish binding
  --houses <file>           a trial's generated buildings, never shipped
  --traits <file>           a trial's building traits, never shipped

Cars:
  --car <record.json>       the kept car's shelf record
  --extra-car <record.json> with --fast: one more baked car (repeatable)
  --sculpted-dir <dir>      sculpted car packages (repeatable)
  --wheel <file>            a wheel pack (repeatable)
  --wheels-dir <dir>        a folder of wheel packs (repeatable)

  --help, -h                print this and build nothing`
// (`--names` is read by bundle.ts.)
const FLAGS = ['--fast', '--browser-core', '--full-core', '--fresh-out', '--no-bundle', '--no-packs', '--names']
const VALUES = ['--out', '--from', '--far', '--staged', '--quality', '--place', '--reuse', '--road-material', '--placed-things', '--street-manifest', '--houses', '--traits', '--far-folder', '--graphs', '--car', '--br-only']
const REPEATED = ['--extra-car', '--sculpted-dir', '--wheel', '--wheels-dir']
/** What is wrong with the command line, or null. */
const argProblem = (given: string[]): string | null => {
  const seen = new Set<string>()
  for (let i = 0; i < given.length; i++) {
    const a = given[i]
    if (FLAGS.includes(a)) continue
    // (Gone, and refused by name in main. It took a file.)
    if (a === '--buildings') { if (given[i + 1] && !given[i + 1].startsWith('-')) i++; continue }
    if (!VALUES.includes(a) && !REPEATED.includes(a)) return a.startsWith('-') ? `unknown option "${a}"` : `unexpected argument "${a}"`
    const value = given[++i]
    if (!value || value.startsWith('-')) return `${a} needs a value${value ? `, not "${value}"` : ''}`
    if (seen.has(a) && !REPEATED.includes(a)) return `${a} is given twice`
    seen.add(a)
  }
  return null
}

async function main(): Promise<void> {
// Before anything is read or cleared: an unknown flag used to start the build, which empties its output (#3004).
const given = process.argv.slice(2)
if (given.includes('--help') || given.includes('-h')) { console.log(USAGE); return }
const problem = argProblem(given)
if (problem) { console.error(`sf/build: ${problem} (see node engine/sf/build.ts --help)`); process.exit(2) }
const arg = <F extends string | null | undefined = undefined>(name: string, fallback?: F): string | F => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback as F }
// (A relative --out is taken from where the command is run, as --reuse and --from are.)
const out = arg('out', null) ? resolve(arg('out')!) : join(root, 'dist-sf')
// A linked worktree's dist-sf is the main checkout's own build (scripts/worktree-link.ts): writing through the link replaces it (#2872).
if (lstatSync(out, { throwIfNoEntry: false })?.isSymbolicLink()) { console.error(`refusing to build into linked symlink ${out}; pass --out <dir> (e.g. node engine/sf/build.ts --fast --out /tmp/sf-qa)`); process.exit(1) }
const VILLAGE = join(homedir(), '.village', 'engine')
const PUBLICATION = join(VILLAGE, 'bay', '450-accuracy', 'publication')
// The combined pilot release (far, street life, cars, graphs, names) as the data lane staged it: the pin.
const STAGED = join(VILLAGE, 'bay', '450-city-paint', 'sf')
const from = resolve(arg('from', PUBLICATION)), far = arg('far', null), staged = arg('staged', arg('from', null) || far ? null : STAGED)
const SHELF = join(VILLAGE, 'kept-cars', 'shelf')
const PYTHON = join(VILLAGE, 'bay', 'venv', 'bin', 'python')
const quality = Number(arg('quality', '11'))
const fast = process.argv.includes('--fast')
const browserCore = process.argv.includes('--browser-core') || (!fast && !process.argv.includes('--full-core'))
const placeWays = arg('place', WAYS.join(',')).split(',') as Way[] // (The next line refuses anything else.)
if (placeWays.some((way) => !WAYS.includes(way))) { console.error(`--place takes ${WAYS.join(', ')}`); process.exit(1) }
const reuse = arg('reuse', null) ? resolve(arg('reuse', null)!) : null
if (reuse && !fast) { console.error('--reuse goes with --fast'); process.exit(1) }
const extraCars = process.argv.flatMap((a, i) => (a === '--extra-car' && process.argv[i + 1] ? [resolve(process.argv[i + 1])] : []))
if (extraCars.length && !fast) { console.error('--extra-car goes with --fast: a release never carries a car from outside it'); process.exit(1) }
const sculptedDirs = process.argv.flatMap((a, i) => (a === '--sculpted-dir' && process.argv[i + 1] ? [resolve(process.argv[i + 1])] : []))
const localSculptedPackages = []
if (sculptedDirs.length) {
  const { localSculptedAssets, resolveSculptedPackage } = await import('./factory-car.ts')
  for (const dir of sculptedDirs) {
    // @ts-expect-error -- `fail` is made further down: a folder that is not there ends the build with that error, not with this line
    if (!existsSync(dir)) fail(`--sculpted-dir ${dir} does not exist`)
    const seenLocal = new Set<string>()
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const id = entry.isDirectory() ? entry.name : entry.name.match(/^([a-z0-9_-]{1,64})_(?:base\.vlod|(?:hi|traffic|L[234])\.glb)$/i)?.[1]
      if (!id || seenLocal.has(id)) continue
      const pkg = resolveSculptedPackage(dir, id)
      if (!pkg) continue
      seenLocal.add(id)
      localSculptedPackages.push(localSculptedAssets(id, pkg))
    }
  }
}
const pinnedSculptedPackages = []
const wheelPackArgs = process.argv.flatMap((a, i) => (a === '--wheel' && process.argv[i + 1] ? [resolve(process.argv[i + 1])] : []))
const wheelDirs = process.argv.flatMap((a, i) => (a === '--wheels-dir' && process.argv[i + 1] ? [resolve(process.argv[i + 1])] : []))
const defaultWheelsDir = join(root, 'page', 'wheels')
const wheelPacks: (string | WheelAsset)[] = [...wheelPackArgs]
for (const dir of [...(existsSync(defaultWheelsDir) ? [defaultWheelsDir] : []), ...wheelDirs]) {
  // @ts-expect-error -- `fail` is made further down, as above
  if (!existsSync(dir)) fail(`--wheels-dir ${dir} does not exist`)
  for (const name of readdirSync(dir).sort()) {
    if (/\.bin$/i.test(name)) wheelPacks.push(join(dir, name))
  }
}
// An old command for a city with rebuilt buildings (#2844) must not clear the ordinary one.
if (process.argv.includes('--buildings') || process.env.SF_BUILDINGS) { console.error('--buildings and SF_BUILDINGS are gone: a release brings its own buildings (guide/sf-release.md)'); process.exit(1) }
// deploy/assemble.ts ships engine/dist-sf as it finds it: a linked, uncompressed build must never land there.
if (fast && (!arg('out', null) || out === resolve(root, 'dist-sf'))) { console.error('--fast needs an --out of its own (not dist-sf, which deploy/assemble.ts ships)'); process.exit(1) }
if (reuse && (reuse === out || reuse.startsWith(out + sep))) { console.error(`--reuse ${reuse} is inside --out ${out}, which the build clears first`); process.exit(1) }
const realm: RealmRecord = JSON.parse(readFileSync(join(root, 'sf', 'realm.json'), 'utf8'))
const roadMaterial = arg('road-material', null)
if (roadMaterial) {
  // The binding is trusted build input. Reject a source document or a stale entry point here.
  const code = readFileSync(roadMaterial, 'utf8')
  if (!/^fn roadFinish\(at: vec3f, level: u32, packed: u32, nv: f32\) -> f32 \{/m.test(code)) {
    throw new Error('--road-material expects the compiled roadFinish binding')
  }
  realm.roadMaterial = code
}
// Stamp the built code commit so telemetry & F8 feedback tie each report to the exact deployed commit (not only the SF data pin).
const rawCommit = (process.env.GITHUB_SHA || spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dirname(root), encoding: 'utf8' }).stdout || '').trim()
if (/^[0-9a-f]{7,40}$/i.test(rawCommit)) realm.commit = rawCommit.slice(0, 12).toLowerCase()
// And which protocol its pages speak to a shared server: /build.json passes it on to the servers that follow the site (#2386).
realm.proto = PROTO
// Its billboards and banner (sf/boards.json, edited with sf/boards.ts): in the page's own record, so nothing more is asked for.
realm.signs = seated(JSON.parse(readFileSync(join(root, 'sf', 'boards.json'), 'utf8')))

const put = (path: string, body: string | Uint8Array) => { mkdirSync(dirname(join(out, path)), { recursive: true }); writeFileSync(join(out, path), body) }
const fail: Fail = (why) => { console.error(why); process.exit(1) }
// Where the build's time goes (#2423): each stage named as it ends, and one line of them at the end.
const stages: string[] = []
let stageFrom = performance.now()
const stage = (name: string) => { const now = performance.now(); stages.push(`${name} ${((now - stageFrom) / 1000).toFixed(1)}`); stageFrom = now }
const saidStages = () => `  seconds: ${stages.join(', ')}; ${(performance.now() / 1000).toFixed(1)} in all`
// What stands in the place at a height of its own, from the module the caller names. A build that names none asks nothing.
let placedThings: PlacedThing[] | null = null
if (process.argv.includes('--placed-things')) {
  const module = arg('placed-things', null)
  if (!module) fail('--placed-things takes a module: what the place holds at a height of its own (guide/sf-release.md)')
  try { placedThings = await loadPlacedThings(module) } catch (e) { fail((e as Error).message) }
}
if (process.argv.includes('--fresh-out')) {
  if (!createFreshSfOutput(out)) {
    fail(`Output already exists at ${out}. Use --no-build to check an existing build or select a new directory.`)
  }
} else {
  rmSync(out, { recursive: true, force: true })
}

// The release pins both the producer indexes and every file they name. Keep their relative URLs.
const streetManifest = arg('street-manifest', '')
if (streetManifest) {
  const source = resolve(streetManifest), bytes = readFileSync(source)
  const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
  // (A manifest of its own, with at least the two libraries. JSON.parse reads the bytes as text by itself.)
  const pin = hash(bytes), manifest: Partial<Record<'life' | 'cars', ReleaseLibrary>> = JSON.parse(bytes as Buffer & string)
  if (basename(dirname(source)) !== pin) throw new Error('street manifest differs from its pin')
  for (const kind of ['life', 'cars'] as const) {
    const lib = manifest[kind]
    if (!lib || lib.index.path !== kind + '/index.json') throw new Error('missing ' + kind + ' index')
    for (const obj of [lib.index, ...Object.values(lib.objects)]) {
      if (!new RegExp('^' + kind + '/[a-zA-Z0-9_.-]+\\.json$').test(obj.path)) throw new Error('invalid library path')
      const body = readFileSync(join(dirname(source), obj.path))
      if (body.length !== obj.bytes || hash(body) !== obj.sha256) throw new Error('changed object ' + obj.path)
      put('sf/releases/' + pin + '/' + obj.path, body)
    }
    // (sf/realm.json has a street.)
    realm.street![kind] = 'releases/' + pin + '/' + kind + '/'
  }
}

// ── The page and every module it reaches ──
const noBundle = process.argv.includes('--no-bundle')
const noPacks = process.argv.includes('--no-packs')
const esbuild = noBundle ? null : await import('esbuild')
let moduleCount = 0
const missingPortraits = findMissingValetPortraits({
  models: Object.keys(carModels),
  mesh: meshFleet,
  colors: Object.keys(carColors),
  outDir: join(root, 'page/valet'),
  rolesOutDir: join(root, 'test/fixtures/valet-roles'),
})
if (missingPortraits.missingFiles.length) {
  const cmds = [
    ...(missingPortraits.missingMeshIds.length ? [`node engine/sf/valet-podium.ts ${missingPortraits.missingMeshIds.join(' ')}`] : []),
    ...(missingPortraits.missingCellIds.length ? [`node engine/sf/valet-portraits.ts ${missingPortraits.missingCellIds.join(' ')}`] : []),
  ].join('; ')
  fail(`Missing Valet portrait(s) or role fixture(s): ${missingPortraits.missingFiles.join(', ')}. Generate them with: ${cmds}`)
}
cpSync(join(root, 'page/valet'), join(out, 'page/valet'), { recursive: true })
cpSync(join(root, 'page/faces'), join(out, 'page/faces'), { recursive: true })
if (existsSync(join(root, 'page/brands'))) cpSync(join(root, 'page/brands'), join(out, 'page/brands'), { recursive: true })
const pageCorePath = join(root, 'page/core.wasm')
const coreSwapLockDir = join(root, 'page/.core-browser.lock')
let holdsCoreSwapLock = false
let savedCoreBackup: string | null = null
let installedTempBrowserCore = false
let slimPath: string | null = null
let restoredCore = false
const acquireCoreSwapLock = () => {
  const deadline = Date.now() + 60_000
  while (true) {
    try {
      mkdirSync(coreSwapLockDir)
      writeFileSync(join(coreSwapLockDir, 'pid'), String(process.pid))
      holdsCoreSwapLock = true
      return
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw err
      try {
        const ownerPid = Number(readFileSync(join(coreSwapLockDir, 'pid'), 'utf8').trim())
        if (Number.isInteger(ownerPid) && ownerPid > 0) {
          try { process.kill(ownerPid, 0) } catch (pidErr) {
            if ((pidErr as NodeJS.ErrnoException | null)?.code === 'ESRCH') {
              rmSync(coreSwapLockDir, { recursive: true, force: true })
              continue
            }
          }
        }
      } catch {}
      if (Date.now() > deadline) fail(`timed out waiting for ${coreSwapLockDir}`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
  }
}
const restoreCore = () => {
  if (restoredCore) return
  restoredCore = true
  try {
    if (savedCoreBackup && existsSync(savedCoreBackup)) {
      renameSync(savedCoreBackup, pageCorePath)
    } else if (installedTempBrowserCore) {
      rmSync(pageCorePath, { force: true })
    }
    if (slimPath) rmSync(slimPath, { force: true })
  } finally {
    if (holdsCoreSwapLock) {
      holdsCoreSwapLock = false
      rmSync(coreSwapLockDir, { recursive: true, force: true })
    }
  }
}
const onSigInt = () => { restoreCore(); process.exit(130) }
const onSigTerm = () => { restoreCore(); process.exit(143) }
const prebuiltBrowserCorePath = join(root, 'page/core.browser.wasm')
let coreWasmBytes: NonSharedBuffer | null = null
if (browserCore) {
  slimPath = join(root, `page/.core-browser.${process.pid}.wasm`)
  if (process.env.CI && existsSync(prebuiltBrowserCorePath)) {
    copyFileSync(prebuiltBrowserCorePath, slimPath)
  } else {
    const built = spawnSync(process.execPath, [join(root, 'core/build.ts'), '--release', '--browser', '--out', slimPath], { cwd: root, stdio: 'inherit' })
    if (built.status !== 0 || !existsSync(slimPath)) {
      rmSync(slimPath, { force: true })
      fail('core/build.ts --release --browser failed')
    }
  }
  coreWasmBytes = readFileSync(slimPath)
  acquireCoreSwapLock()
  process.once('exit', restoreCore)
  process.once('SIGINT', onSigInt)
  process.once('SIGTERM', onSigTerm)
  if (existsSync(pageCorePath)) {
    savedCoreBackup = join(root, `page/.core-full.${process.pid}.bak`)
    renameSync(pageCorePath, savedCoreBackup)
  }
  renameSync(slimPath, pageCorePath)
  installedTempBrowserCore = true
}

const sheet = assembleGameCss(join(root, 'kit'))
let mainScriptHref = '../games/voxels-world/places/sf/client.js'
let coreAssetHref = '../page/core.wasm'
/** The landing's bundle under assets/ (#708): written only where the page is bundled. */
let landingScript: LandingScripts | null = null
let bundleCount = 0

try {
if (!existsSync(pageCorePath)) fail('page/core.wasm is not built: npm run core')
if (!existsSync(join(root, 'page/brotli.wasm'))) fail('page/brotli.wasm is not built: npm run core')
if (!existsSync(join(root, 'page/engine-sound.wasm'))) fail('page/engine-sound.wasm is not built: npm run core')
if (!browserCore) {
  const core = inspectCore(pageCorePath)
  if (!core.release) {
    console.error(`WARN sf/build: bundling non-release page/core.wasm (profile="${core.profile}") into ${out} — ab.mjs will refuse it; build release first: node engine/core/build.ts --release`)
  }
}
coreWasmBytes ??= readFileSync(pageCorePath)
if (esbuild) {
  // Content-hashed immutable bundles under assets/ (#82, sf/bundle.ts): cuts ~240 module fetches and repeat-visit
  // revalidations to ~20 immutable ES module chunks while keeping page/serve.mjs unbundled for local development.
  // `landing` adds the landing's bundle (#2288, places/sf/landing/view.ts, sf/landing.ts) beside the realm's.
  let coreAsset = ''
  const failClean: Fail = (why) => { restoreCore(); fail(why) }
  ;({ mainScriptHref, coreAsset, bundleCount, moduleCount, landingScript } = await bundlePage({ root, out, esbuild, fail: failClean, landing: true, extra: { offline: 'page/offline.ts', join: '../games/voxels-world/places/sf/join.ts' } }))
  if (browserCore) {
    const wantHash = createHash('sha256').update(coreWasmBytes).digest('hex').slice(0, 8)
    if (coreAsset !== `core-${wantHash}.wasm`) failClean(`expected bundled core-${wantHash}.wasm, got ${coreAsset} (page/core.wasm changed mid-build)`)
  }
  coreAssetHref = `../assets/${coreAsset}`
} else {
  const graph = walkSfModules(root, { emit: put })
  if (graph.missing.length) {
    const first = graph.missing[0]
    fail(`Missing module ${first.target} referenced by ${first.from} (${first.specifier})`)
  }
  if (graph.outsideEngine.length) fail('Unexpected module outside engine: ' + graph.outsideEngine[0])
  if (graph.nodeImports.length) fail(`${graph.nodeImports[0]} imports Node at its top, and the page reaches it`)
  moduleCount = graph.pageModules.size
  put('page/core.wasm', coreWasmBytes)
  cpSync(join(root, 'page/brotli.wasm'), join(out, 'page/brotli.wasm'))
  cpSync(join(root, 'page/engine-sound.wasm'), join(out, 'page/engine-sound.wasm'))
  put('kit/voxelmorphism.css', sheet)
  for (const relCss of ['page/minimap/minimap.css', 'page/play-hud/play-hud.css', 'page/realm-ui/realm-ui.css']) {
    if (existsSync(join(root, relCss))) put(relCss, readFileSync(join(root, relCss), 'utf8'))
  }
  cpSync(join(root, 'kit/src/core/audio'), join(out, 'kit/src/core/audio'), { recursive: true, filter: (from) => !from.endsWith('.ts') })
  for (const [, font] of sheet.matchAll(/url\("?(fonts\/[^")]+)/g)) {
    mkdirSync(dirname(join(out, 'kit', font)), { recursive: true })
    copyFileSync(join(root, 'kit', font), join(out, 'kit', font))
    const ofl = join('kit', dirname(font), 'OFL.txt')
    if (existsSync(join(root, ofl))) copyFileSync(join(root, ofl), join(out, ofl))
  }
  // What the controls and the faces need is there.
  for (const need of [...SF_REQUIRED_MODULES, 'kit/voxelmorphism.css', 'kit/fonts/ibm-plex-sans/ibm-plex-sans-latin-wght-normal.woff2', 'kit/fonts/vox-text/vox-text-400-normal.woff2', 'kit/fonts/vox-zakon/vox-zakon-text-400-normal.woff2']) {
    if (!existsSync(join(out, need))) { restoreCore(); console.error(`${need} is not in ${relative(root, out)}: the realm's controls would not work`); process.exit(1) }
  }
}
} finally {
  process.off('SIGINT', onSigInt)
  process.off('SIGTERM', onSigTerm)
  process.off('exit', restoreCore)
  restoreCore()
}
// The engine's page with the realm's record in it, and its script beside it.
const page = readFileSync(join(root, 'page/index.html'), 'utf8')
if (!page.includes('src="/games/voxels-world/places/sf/client.ts"')) fail('page/index.html no longer loads /games/voxels-world/places/sf/client.ts: change the build')

copyGameAudioBank(join(root, 'page/sound/ai'), join(out, 'page/sound/ai'))
// Copy shipped animated characters (`sf/characters/`) when present so static builds serve them at `/characters/`.
const shippedCharsDir = join(root, 'sf/characters')
if (existsSync(shippedCharsDir) && readdirSync(shippedCharsDir).some((f) => f.endsWith('.chr') || f === 'manifest.json')) {
  cpSync(shippedCharsDir, join(out, 'characters'), { recursive: true })
  const characterManifest = join(shippedCharsDir, 'manifest.json')
  if (existsSync(characterManifest)) {
    const roster = sfPackedRoster(JSON.parse(readFileSync(characterManifest, 'utf8')))
    const hasPack = (slug: string) => existsSync(join(shippedCharsDir, `${slug}.chr`))
    realm.residentSkins = sfResidentRosterComplete(roster.residents.filter(hasPack)) || roster.specialists.some(hasPack)
    if (hasPack(SF_PLAYER_SKIN)) realm.playerAvatar = SF_PLAYER_SKIN
  }
}
// Copy shipped normalized weapon GLBs (`sf/weapons/`) when present so static builds serve them at `/weapons/`.
const shippedWeaponsDir = join(root, 'sf/weapons')
if (existsSync(shippedWeaponsDir) && readdirSync(shippedWeaponsDir).some((f) => f.endsWith('.glb') || f === 'manifest.json')) {
  const weaponsOut = join(out, 'weapons')
  mkdirSync(weaponsOut, { recursive: true })
  for (const name of readdirSync(shippedWeaponsDir)) {
    if (name.endsWith('.glb') || name === 'manifest.json') {
      cpSync(join(shippedWeaponsDir, name), join(weaponsOut, name))
    }
  }
}

stage('page')

// ── The city: a release, written by its owner, or as a run staged it ──
if (realm.release !== 'current.json') fail('sf/realm.json must name its release pointer: "release": "current.json"')
const placed = releaseFiles(placeWays)

if (staged) {
  // As a run staged it: a pointer and the one release it names. The data lane's folder keeps releases side by side, so
  // from it the page takes the one this checkout pins (sf/pilot/current.json), and moving one checkout's pin leaves
  // every other checkout's build as it was. Another staged folder: the release its own pointer names.
  const pointerAt = staged === STAGED ? join(root, 'sf', 'pilot', 'current.json') : join(staged, 'current.json')
  if (!existsSync(pointerAt)) fail(`${pointerAt} is missing`)
  const named: ReleasePointer = JSON.parse(readFileSync(pointerAt, 'utf8'))
  const relManifest = join(staged, named.manifest)
  if (!existsSync(relManifest)) fail(`${staged} holds no release ${named.release}: run 'node services/deploy/data.ts fetch' to restore the pinned release, or stage it (sf/release.md)`)
  const relSrc = dirname(relManifest), relDst = join(out, 'sf', dirname(named.manifest))
  mkdirSync(dirname(join(out, 'sf', 'current.json')), { recursive: true })
  copyFileSync(pointerAt, join(out, 'sf', 'current.json'))
  // Compact-stored city releases keep tile payloads in `.bay-store`: export verified objects when `tiles/` is absent.
  if (existsSync(join(relSrc, '.bay-store')) && !existsSync(join(relSrc, 'tiles'))) {
    if (!existsSync(PYTHON)) fail(`${PYTHON} is missing: needed to export compact release ${named.release}`)
    const exported = spawnSync(PYTHON, [join(root, 'bay', 'compact_store.py'), relManifest, relDst], { encoding: 'utf8' })
    if (exported.status !== 0) fail(`bay/compact_store.py failed:\n${exported.stdout}${exported.stderr}`)
  } else if (fast) {
    // Linked, not cloned: each of the release's own folders and files, from an earlier build of the same release where
    // one is named (its tiles have their .br beside them), else from the staged release. `packs/` is this build's.
    const reusedRel = reuse ? join(reuse, 'sf', dirname(named.manifest)) : null
    const same = reusedRel && existsSync(join(reusedRel, 'manifest.json')) && readFileSync(join(reusedRel, 'manifest.json')).equals(readFileSync(relManifest))
    if (reuse && !same) console.log(`  --reuse ${reuse} is not a build of release ${named.release.slice(0, 12)}: linking the staged release`)
    const linkFrom = same ? reusedRel : relSrc
    mkdirSync(relDst, { recursive: true })
    for (const entry of readdirSync(linkFrom)) {
      if (entry.startsWith('.') || entry === 'packs' || entry === 'packs.br') continue
      symlinkSync(join(linkFrom, entry), join(relDst, entry))
    }
    console.log(`  --fast: release ${named.release.slice(0, 12)} linked from ${linkFrom}`)
    if (extraCars.length) addExtraCars(relDst, linkFrom)
  } else {
    // Not what a run keeps beside it for itself (`.bay-store`, a link to its store of objects): only the release's files.
    placed.placeTree(relSrc, relDst)
    console.log(`  release files: ${placed.said()}`)
  }
} else {
  if (!existsSync(PYTHON)) fail(`${PYTHON} is missing: the Bay's Python environment (bay/README.md)`)
  const made = spawnSync(PYTHON, [join(root, 'sf', 'release.py'), from, join(out, 'sf'), ...(far ? ['--far', far] : [])], { encoding: 'utf8' })
  if (made.status !== 0) fail(`sf/release.py failed:\n${made.stdout}${made.stderr}`)
  // A candidate no panel has promoted has no pointer yet: this build's own copy points at it as staged.
  const candidate = /^([0-9a-f]{64}) .*staged/m.exec(made.stdout)?.[1]
  if (!existsSync(join(out, 'sf', 'current.json')) && candidate) writeFileSync(join(out, 'sf', 'current.json'), JSON.stringify({ version: 1, release: candidate, manifest: `releases/${candidate}/manifest.json` }, null, 2) + '\n')
}
stage('release files')
const pointer: BuildPointer = JSON.parse(readFileSync(join(out, 'sf', 'current.json'), 'utf8'))
const pinned: ReleasePointer = JSON.parse(readFileSync(join(root, 'sf', 'pilot', 'current.json'), 'utf8'))
if (staged === STAGED && pointer.release !== pinned.release) fail(`${STAGED} names release ${pointer.release}, not the pinned ${pinned.release} (sf/pilot/current.json)`)
const manifest: WholeManifest = JSON.parse(readFileSync(join(out, 'sf', pointer.manifest), 'utf8'))
if (manifest.buildings || pointer.buildings) fail('this release was made with rebuilt buildings of its own, which no build carries any more: take the pinned one')
const release = join(out, 'sf', dirname(pointer.manifest))
// The release's generated buildings (#2844, release.py `--houses`) are an object of its own, which a page and its server put
// behind these rules. `--houses <records>` stands others in the places of outlines instead, for a trial that never ships:
// they ride in the rules file itself.
// `--traits <json-or-bin>` appends optional `ARC1` per-building compositional facade overrides (#2580); omitted emits zero bytes.
const housesAt = process.argv.indexOf('--houses')
const traitsFile = arg('traits', null)
const baseRules = placeRulesBin(manifest.levels[0].tiles)
const placeRules = Buffer.concat([
  baseRules,
  housesAt < 0 ? Buffer.alloc(0) : readHouseSection(process.argv[housesAt + 1], pageCorePath, baseRules),
  traitsFile ? readBuildingTraits(resolve(traitsFile)) : Buffer.alloc(0),
])
if (housesAt >= 0 || traitsFile) pointer.trial = 1
const housedRules = manifest.houses && housesAt < 0 ? releaseRules(manifest, (path: string) => readFileSync(join(out, 'sf', dirname(pointer.manifest), path))) : null
if (housedRules) {
  // (The rules are housed where the manifest has houses.) The core this page ships takes them, or there is no build.
  const core = openCore(coreWasmBytes)
  give(core, housedRules, core.world_rules_load, 'the release and its generated buildings')
  console.log(`  generated buildings: ${manifest.houses!.houses} houses for ${manifest.houses!.buildings} buildings, ${manifest.houses!.bytes} bytes, baked from ${manifest.houses!.survey.slice(0, 12)}`)
}
const heroesRaw = readFileSync(join(root, 'sf/heroes.json'), 'utf8')
const landmarksPack = landmarksBin()
const tunnelsPack = tunnelsBin()
pointer.rulesSha256 = createHash('sha256').update(placeRules).digest('hex')
const tiles = manifest.levels.reduce((n, l) => n + Object.keys(l.tiles).length, 0), sea = manifest.levels.reduce((n, l) => n + l.sea.length, 0)
// The far model: in the release where it has one (main.ts gives far.ts the pinned manifest), else beside the page as
// sf/far/pack.ts wrote it.
const farFrom = arg('far-folder', join(VILLAGE, 'sf', 'far', 'release'))
const farApart = realm.far && !manifest.far && existsSync(join(farFrom, 'far.json'))
if (farApart) { cpSync(join(farFrom, 'far.json'), join(out, 'sf', 'far.json')); cpSync(join(farFrom, 'far'), join(out, 'sf', 'far'), { recursive: true }) }
else if (realm.far && !manifest.far) console.log(`  no far model in the release or at ${farFrom}: the realm draws cells all the way`)
// Landmarks by rule (#450, core/src/heroes.rs): where each stands, embedded in the page record and copied beside tiles.
mkdirSync(join(out, 'bay'), { recursive: true })
writeFileSync(join(out, 'bay/heroes.json'), heroesRaw)
// Use the graph that clipped these tiles' kerbs. Older pins kept only six squares.
const cachedGraphs = join(VILLAGE, 'bay', 'sf-450-city', 'packs', 'graph')
const GRAPHS = arg('graphs') ?? cityGraphs(join(out, 'sf', dirname(pointer.manifest)), cachedGraphs)
if (!existsSync(GRAPHS)) fail(`no street graphs for the road's marks at ${GRAPHS} (--graphs <the city run's packs/graph>)`)
// Compact pole-to-pole catenary wire metadata (#836, sf/wires.ts): exported beside tiles so future wire-free packs
// and tools share one SFWR binary format; in `--fast --reuse` mode reuse the cached file when the release matches.
const reusedWires = reuse && existsSync(join(reuse, 'bay/wires.bin')) && existsSync(join(reuse, 'sf', pointer.manifest))
  && createHash('sha256').update(readFileSync(join(reuse, 'sf', pointer.manifest))).digest('hex') === pointer.release
  ? join(reuse, 'bay/wires.bin') : null
// In threads of their own while this one does the rest (sf/build-aside.ts); each is awaited where it is written.
const placesMade = buildPlaces()
const kerbsAside = aside('kerbs', { graphs: GRAPHS, terrain: { release, wasm: coreWasmBytes } })
const asides = { wires: reusedWires ? null : aside('wires', { release, manifest }), map: aside('map', { releaseDir: release, graphDir: GRAPHS, extraPlaces: placesMade.mapPlaces }) }
const bridges = bridgesBin(undefined, GRAPHS, join(release, 'tiles', '0'))
// Each mark under a deck carries that deck's height, so the march does not paint the street on the deck (#712).
const marksMade = underDecks(marksIn(GRAPHS), await coreDecks({ wasm: coreWasmBytes, bridges, heroes: JSON.parse(heroesRaw) })), marks = marksBytes(marksMade)
writeFileSync(join(out, 'bay/marks.bin'), marks)
// The squares they cover alone, embedded in the page record (page/bay.ts) and written beside tiles; marks come later.
const squaresBin = squaresBytes(marksMade)
writeFileSync(join(out, 'bay/marks-squares.bin'), squaresBin)
realm.bay = { heroes: JSON.parse(heroesRaw), marksSquares: Buffer.from(squaresBin).toString('base64') }
console.log(`  road marks: ${said(marks)}`)
const { bytes: kerbs } = await kerbsAside
// The approach at a shop or a garage depends on the fitted sidewalk.
// Validate against the exact geometry the build is about to bind.
const site = { heroes: realm.bay.heroes, landmarks: landmarksPack, tunnels: tunnelsPack, kerbs, bridges, marks }
if (housedRules && placedThings) {
  const { asked, skipped } = await checkPlacedInRelease(release, manifest.levels[0], housedRules, coreWasmBytes, site, placedThings)
  console.log(`  placed things: ${asked} asked, each stands in the release's city${skipped.length ? `; ${skipped.length} have no tile: ${skipped.join(', ')}` : ''}`)
}
writeFileSync(join(out, 'bay/kerbs.bin'), kerbs)
console.log(`  surveyed kerbs: ${kerbsSaid(kerbs)}`)
writeFileSync(join(out, 'bay/bridges.bin'), bridges)
console.log(`  elevated bridges: ${bridgesSaid(bridges)}`)
writeFileSync(join(out, 'bay/landmarks.bin'), landmarksPack)
// The landmarks whose far model ships with the page and not in the release (#2325, page/far-own.ts).
const { ownFar } = await import('./far/own.ts')
const own = ownFar(landmarksPack)
for (const { entry, bytes } of own) writeFileSync(join(out, 'bay', entry.file), bytes)
realm.bay.far = own.map((o) => o.entry)
writeFileSync(join(out, 'bay/tunnels.bin'), tunnelsPack)
writeFileSync(join(out, 'bay/places.json'), placesMade.bytes)
console.log(`  neighborhoods: ${placesMade.summary}`)
// Street life and its vehicles from the release where it has them (page/street.ts reads their indexes).
if (realm.street && manifest.life && manifest.cars && !streetManifest) for (const kind of ['life', 'cars'] as const) realm.street[kind] = `${dirname(pointer.manifest)}/${kind}/`
// Keep the original length for older cores. The new shell and server
// request an immutable pack, even on a previously visited deployment.
writeFileSync(join(out, 'bay', rulesFile(pointer)), placeRules)
writeFileSync(join(out, 'bay/rules.bin'), placeRulesBin())
const cleared = reviewedLots(manifest.levels[0].tiles)
console.log(`  Mission Bay open lots: ${cleared.length} applied, ${3 - cleared.length} withdrawn after tile changes`)
console.log(`  streamed place packs: landmarks ${landmarksPack.length}B, tunnels ${tunnelsPack.length}B, rules ${placeRules.length}B`)
const wiresBytes = reusedWires ? readFileSync(reusedWires) : (await asides.wires)!.bytes
writeFileSync(join(out, 'bay/wires.bin'), wiresBytes)
console.log(`  catenary wires: ${wiresSaid(wiresBytes)}${reusedWires ? ' (reused)' : ''}`)
// The city's junction graph (#704, sf/junctions.ts), folded from this release's own street graphs: races route their
// rivals and police on it, and the page asks for it only when a race starts. A realm with street life and no graph
// would race alone, so a build without one fails.
if (realm.street) {
  let made: { bytes: Buffer; squares: number; folded: boolean }
  try { made = junctionsFor(join(out, 'sf', dirname(pointer.manifest))) } catch (e) { fail(`no junction graph for races: ${(e as Error).message}`) }
  writeFileSync(join(out, 'bay', JUNCTIONS_FILE), made.bytes)
  realm.street.junctions = JUNCTIONS_FILE
  console.log(`  junction graph: ${made.squares} squares, ${made.bytes.length} bytes${made.folded ? ' (folded now)' : ''}`)
}
stage('roads and rules')

/**
 * `--extra-car` (#961): the linked release's `cars` link becomes a folder of links to its files, so nothing is written
 * through to the staged release; each record is copied in beside them and listed in a new `index.json`.
 */
function addExtraCars(relDst: string, linkFrom: string) {
  const carsDst = join(relDst, 'cars'), carsSrc = join(linkFrom, 'cars')
  if (!existsSync(join(carsSrc, 'index.json'))) fail(`--extra-car: the release has no cars/index.json at ${carsSrc}`)
  if (lstatSync(carsDst).isSymbolicLink()) {
    rmSync(carsDst)
    mkdirSync(carsDst)
    for (const entry of readdirSync(carsSrc)) symlinkSync(join(carsSrc, entry), join(carsDst, entry))
  }
  const index: CarIndex = JSON.parse(readFileSync(join(carsSrc, 'index.json'), 'utf8'))
  for (const file of extraCars) {
    const record: CarRecord = JSON.parse(readFileSync(file, 'utf8')), id = basename(file, '.json')
    if (!/^[a-z0-9_-]{1,64}$/i.test(id) || !record.body?.runs || !record.motor) fail(`--extra-car ${file} is not a baked car record`)
    if (record.heroMesh || record.heroSubMeshes || record.heroLod1 || record.heroSurfaceMask) fail(`--extra-car ${file} has sidecars, which this does not copy`)
    if (index.cars.some((c) => c.id === id)) fail(`--extra-car ${id}: the release already has a car of that id`)
    rmSync(join(carsDst, `${id}.json`), { force: true })
    copyFileSync(file, join(carsDst, `${id}.json`))
    index.cars.push({ id, name: record.name ?? id, kind: record.kind ?? 'car', size: record.size, front: record.motor.front ?? 0, path: `${id}.json` })
    console.log(`  --extra-car ${id}: ${file}`)
  }
  rmSync(join(carsDst, 'index.json'))
  writeFileSync(join(carsDst, 'index.json'), JSON.stringify(index))
}

/** Files whose name in the Brotli cache (sha256 of the bytes and `q<quality>`) is known already. */
const brSums = new Map<string, string>()
// ── Release packs (#82): bundle tiny release objects into VXPK packs under releases/<pin>/packs/ without touching manifest.json ──
if (!noPacks) {
  const relDir = join(out, 'sf', dirname(pointer.manifest))
  const packsDir = join(relDir, 'packs')
  const writePack = (name: string, paths: Iterable<string>) => {
    const entries = [...paths].sort().map((p): [string, Buffer] => [p, readFileSync(join(relDir, p))])
    const pack = makePack(entries), at = join(packsDir, name), hash = createHash('sha256').update(pack)
    // The name of its Brotli copy too, while its bytes are here: the Brotli pass need not read it back.
    brSums.set(at, hash.copy().update(`q${quality}`).digest('hex'))
    packsMeta.hashes[name] = hash.digest('hex')
    writeApart(at, pack)
    return entries.length
  }
  const packsMeta: PackConfig & { hashes: Record<string, string> } = { dir: 'packs/', hashes: {} }
  let packedFiles = 0, packCount = 0
  // 1. Landing cut: all landing .far tiles in one pack.
  const landingPaths = Object.values(manifest.far?.landing?.tiles ?? {}).map((r) => r.path)
  if (landingPaths.length) {
    packedFiles += writePack('landing.pack', landingPaths); packCount++
    packsMeta.landing = 'packs/landing.pack'
  }
  const groups = streamPacks(manifest)
  packsMeta.horizon = bundleHorizon(groups, manifest)
  for (const [name, paths] of groups) {
    packedFiles += writePack(name, paths)
    packCount++
    // (A pack's name begins with its kind, page/stream-packs.ts `streamPackName`.)
    const kind = name.startsWith('horizon-') ? 'far0' : name.split('-')[0] as keyof typeof streamGroups
    packsMeta[kind] = streamGroups[kind]
  }
  // 3. Keep large mesh streams out of the index pack. Legacy hero meshes and masks still travel with the records.
  if (manifest.cars?.index && manifest.cars?.objects && !streetManifest) {
    const carPaths = [
      manifest.cars.index.path,
      ...Object.values(manifest.cars.objects).map(r => r.path).filter(p => !/\.(bin|vlod|glb)$/.test(p)),
      ...extraCars.map(f => `cars/${basename(f)}`),
    ]
    packedFiles += writePack('cars.pack', carPaths); packCount++
    packsMeta.cars = 'packs/cars.pack'
  }
  // 4. Street life: index + transit in life-meta.pack, and squares in 4 km UTM packs.
  if (manifest.life?.index && manifest.life?.objects && !streetManifest) {
    const metaPaths = [manifest.life.index.path]
    const lifeSets = new Map<string, string[]>()
    for (const [key, rec] of Object.entries(manifest.life.objects)) {
      if (key === 'transit') { metaPaths.push(rec.path); continue }
      const [e, n] = key.split('_').map(Number)
      if (!Number.isFinite(e) || !Number.isFinite(n)) continue
      const name = `life-${Math.floor(e / 4)}_${Math.floor(n / 4)}.pack`
      if (!lifeSets.has(name)) lifeSets.set(name, [])
      lifeSets.get(name)!.push(rec.path)
    }
    packedFiles += writePack('life-meta.pack', metaPaths); packCount++
    packsMeta.lifeMeta = 'packs/life-meta.pack'
    for (const [name, paths] of lifeSets) { packedFiles += writePack(name, paths); packCount++ }
    if (lifeSets.size) packsMeta.life = 4
  }
  // 5. Street names: 4 km UTM packs.
  const nameSets = new Map<string, string[]>()
  for (const [sq, rec] of Object.entries(manifest.names ?? {})) {
    const [e, n] = sq.split('_').map(Number)
    if (!Number.isFinite(e) || !Number.isFinite(n)) continue
    const name = `names-${Math.floor(e / 4)}_${Math.floor(n / 4)}.pack`
    if (!nameSets.has(name)) nameSets.set(name, [])
    nameSets.get(name)!.push(rec.path)
  }
  if (nameSets.size) {
    for (const [name, paths] of nameSets) { packedFiles += writePack(name, paths); packCount++ }
    packsMeta.names = 4
  }
  if (packCount > 0) {
    realm.packs = packsMeta
    console.log(`  release packs: ${packedFiles} objects into ${packCount} packs`)
  }
}
stage('packs')
const mapMade = await asides.map
writeFileSync(join(out, 'bay/map.bin'), mapMade.bytes)
console.log(`  3D map & GPS: ${mapMade.summary}`)
stage('places and map')
// The loader (page/loading.html, sf/loading-page.ts): the realm's name and its postcards, there from the first byte
// (just after the engine's canvas, which main.ts takes as the page's first), each card written beside the page under a
// name of its bytes. The page's script is asked for from the head (modulepreload), so that the loader's bytes before
// its tag do not hold its request back on a slow link.
const loader = loaderPage({ root, name: realm.name, release: pointer.release, put })
// Inline the pinned release pointer so bay.ts fetches manifest.json immediately (0-RTT instead of waiting on current.json).
// Keep <head> fetch preloads minimal and low-priority so the loader's first picture (fetchPriority="high" in <body>)
// always arrives within 1 s of first paint without being queued behind 25+ chunk/binary preloads.
realm.core = createHash('sha256').update(coreWasmBytes).digest('hex')
realm.pinned = { version: pointer.version, release: pointer.release, manifest: pointer.manifest, rulesSha256: pointer.rulesSha256, buildings: pointer.buildings, trial: pointer.trial }
const preloads = [
  `<link rel="preload" href="${coreAssetHref}" as="fetch" crossorigin fetchpriority="low">`,
  `<link rel="preload" href="${pointer.manifest}.br" as="fetch" crossorigin fetchpriority="low">`,
].join('')
// The pin carries the wheel packs and sculpted packages with their core. Leave the large streams out of cars.pack.
if (manifest.cars?.index && !streetManifest) {
  const { factoryAssets, sculptedAssets } = await import('./factory-car.ts')
  const lib = join(out, 'sf', dirname(pointer.manifest), 'cars')
  for (const { id, path } of (JSON.parse(readFileSync(join(lib, 'index.json'), 'utf8')) as CarIndex).cars) {
    const record = JSON.parse(readFileSync(join(lib, path), 'utf8'))
    for (const asset of factoryAssets(lib, id, record)) {
      if (manifest.cars.objects[asset.sha256 + '.bin']?.sha256 !== asset.sha256) fail(`missing pinned asset ${asset.name}`)
      if (asset.wheel) wheelPacks.push(asset)
    }
    const sc = sculptedAssets(lib, id, record)
    if (sc) {
      for (const part of [sc.base, sc.hi, ...(sc.lods ?? []), sc.understructure].filter(Boolean) as (typeof sc.base)[]) {
        if (manifest.cars.objects[part.url!]?.sha256 !== part.sha256) fail(`missing pinned sculpted asset ${part.name}`) // (`sculptedAssets` gives each its url.)
      }
      pinnedSculptedPackages.push({ ...sc, source: 'pinned' })
    }
  }
}
// ── Reusable WHL1 bespoke wheel asset library (#1094): copied to `sf/wheels/<id>.bin` and recorded in `realm.wheels` ──
if (wheelPacks.length) {
  const { inspectWheelPackFile } = await import('./wheel-pack.ts')
  const seenWheels = new Map<string, WheelPackInfo>()
  mkdirSync(join(out, 'sf', 'wheels'), { recursive: true })
  for (const input of wheelPacks) {
    // (A path from the command line or a folder has no file or name of its own.)
    const file = (input as Partial<WheelAsset>).file ?? input as string
    if (!existsSync(file)) fail(`--wheel ${file} does not exist`)
    const bytes = readFileSync(file)
    let info: WheelPackInfo
    try { info = inspectWheelPackFile((input as Partial<WheelAsset>).name ?? basename(file), bytes) } catch (e) { fail(`--wheel ${file}: ${(e as Error).message}`) }
    if (seenWheels.has(info.id)) continue
    seenWheels.set(info.id, info)
    copyFileSync(file, join(out, 'sf', 'wheels', info.fileName))
  }
  realm.wheels = [...seenWheels.values()].sort((a, b) => a.id.localeCompare(b.id)).map((w) => w.id)
  console.log(`  wheels library: ${realm.wheels.length} WHL1 packs (${realm.wheels.join(', ')})`)
}
// ── Shipped 5-tier sculpted VLOD1 vehicle packages (#2161, #2162): copied to `sf/sculpted/` and listed in `realm.sculpted` ──
// Pinned packages load first; explicit `--sculpted-dir` entries override a pinned car for local `--fast` iteration,
// while conflicting duplicates across multiple `--sculpted-dir` flags fail loudly.
const sculptedPackages = [...pinnedSculptedPackages, ...localSculptedPackages]
if (sculptedPackages.length) {
  const { prepareSculptedAssets } = await import('./factory-car.ts')
  const shippedSculpted = new Map<string, { entry: SculptedEntry; names: string[]; localFile: string | null }>()
  const dir = join(out, 'sf', 'sculpted')
  mkdirSync(dir, { recursive: true })
  for (const pkg of sculptedPackages) {
    const { files, sculpted } = prepareSculptedAssets(pkg as SculptedFiles /* (its `source` is only asked whether it is 'local') */, { realm: true, release: !fast })
    const entry = { id: pkg.id, ...sculpted } as SculptedEntry // (Its format is 'vlod1', the only one there is.)
    const prev = shippedSculpted.get(pkg.id)
    if (prev?.localFile && JSON.stringify(prev.entry) !== JSON.stringify(entry)) {
      fail(`duplicate --sculpted-dir package for ${pkg.id}: ${prev.localFile} and ${pkg.base.file}`)
    }
    // An override can omit the optional L1-L4 or understructure GLBs. Keep stale files out of the offline inventory.
    for (const name of prev?.names ?? []) if (!files.has(name)) rmSync(join(dir, name), { force: true })
    for (const [name, data] of files) writeFileSync(join(dir, name), data)
    shippedSculpted.set(pkg.id, { entry, names: [...files.keys()], localFile: pkg.source === 'local' ? pkg.base.file : null })
    const sizes = [...files].map(([name, data]) => `${name} ${(data.length / 1048576).toFixed(2)} MiB`)
    console.log(`  sculpted ${pkg.id}${prev ? ' (local override)' : ''}: ${sizes.join(' + ')}`)
  }
  realm.sculpted = [...shippedSculpted.values()].map(s => s.entry).sort((a, b) => a.id.localeCompare(b.id))
}
// The engine's page with the PlaceManifest (`games/voxels-world/places/sf/place.json`) and realm record inlined, and its script beside it.
const placeManifestPath = join(dirname(root), 'games', 'voxels-world', 'places', 'sf', 'place.json')
let placeManifest = ''
if (existsSync(placeManifestPath)) {
  const placeManifestRaw = JSON.parse(readFileSync(placeManifestPath, 'utf8'))
  const { parsePlaceManifest } = await import('../runtime/place-manifest.ts')
  const validatedPlace = parsePlaceManifest(placeManifestRaw)
  put('sf/place.json', `${JSON.stringify(validatedPlace, null, 2)}\n`)
  placeManifest = placeManifestTag(validatedPlace)
}
put('sf/index.html', assembleSfPage(page, { title: realm.name, mainScriptHref, preloads, eggMedia: Boolean(eggOverlay), loader, placeManifest, realmJson: scriptJson(realm) }))

// Only the private build installs media and gives its clips lockers.
const MEMES = eggOverlay ? memes() : []
const EGG_VIDEOS = eggOverlay ? [...landingVideos, 'matrix.m4a', ...MEMES.map((m) => `${m.id}.mp4`)] : []
const lockers: Locker[] = JSON.parse(readFileSync(join(root, 'sf/lockers.json'), 'utf8'))
put('sf/eggs/lockers.json', JSON.stringify(eggOverlay ? lockers : lockers.filter((l) => ['matrix', 'roll', 'lives', 'pdoom'].includes(l.egg))))
put('sf/eggs/memes.json', JSON.stringify(MEMES))
for (const file of EGG_VIDEOS) copyFileSync(join(eggOverlay!, file) /* (there are none without it) */, join(out, 'sf/eggs', file))
// The AI billboards' real pictures come with the same private media (#2475); without them the page sets the ads in type.
const billboards = adPictures(eggOverlay)
put('sf/eggs/ads.json', JSON.stringify(billboards.index))
if (billboards.files.length) mkdirSync(join(out, 'sf/eggs/ads'), { recursive: true })
for (const { id, file } of billboards.files) copyFileSync(file, join(out, 'sf/eggs/ads', `${id}.webp`))
if (eggOverlay) console.log(`  AI billboards: ${billboards.files.length} real pictures`)

// ── Kept living things ──
for (const k of realm.kept ?? []) {
  mkdirSync(dirname(join(out, 'sf', k.file)), { recursive: true })
  const releaseCar = !arg('car', null) ? join(out, 'sf', dirname(pointer.manifest), 'cars', basename(k.file)) : ''
  if (releaseCar && existsSync(releaseCar)) {
    const c: CarRecord = JSON.parse(readFileSync(releaseCar, 'utf8'))
    const isHero = Boolean(c.heroMesh)
    const fine = isHero ? [] : wornLooks(c.looks ?? [])
    if (isHero) {
      const sidecar = c.heroMesh!.url
      if (sidecar !== `${c.heroMesh!.sha256}.hms` || !/^[a-f0-9]{64}\.hms$/.test(sidecar)) fail(`Invalid hero sidecar for ${k.file}`)
      copyFileSync(join(dirname(releaseCar), sidecar), join(out, 'sf', dirname(k.file), sidecar))
      if (c.heroLod1) {
        const url = c.heroLod1.url
        if (url !== `${c.heroLod1.sha256}.hms` || !/^[a-f0-9]{64}\.hms$/.test(url)) fail(`Invalid hero lod1 sidecar for ${k.file}`)
        copyFileSync(join(dirname(releaseCar), url), join(out, 'sf', dirname(k.file), url))
      }
      if (c.heroSurfaceMask) {
        const url = c.heroSurfaceMask.url
        if (url !== `${c.heroSurfaceMask.sha256}.png` || !/^[a-f0-9]{64}\.png$/.test(url)) fail(`Invalid hero surface mask sidecar for ${k.file}`)
        copyFileSync(join(dirname(releaseCar), url), join(out, 'sf', dirname(k.file), url))
      }
      for (const sub of c.heroSubMeshes ?? []) {
        const url = sub?.descriptor?.url // (One without a file ends the build at the next line.)
        if (url !== `${sub!.descriptor!.sha256}.hms` || !/^[a-f0-9]{64}\.hms$/.test(url)) fail(`Invalid hero sub-mesh sidecar for ${k.file}`)
        copyFileSync(join(dirname(releaseCar), url), join(out, 'sf', dirname(k.file), url))
      }
    }
    writeFileSync(join(out, 'sf', k.file), JSON.stringify({
      name: c.name,
      size: c.size,
      body: c.body,
      controls: c.controls ?? 'drive',
      motor: c.motor,
      ...(c.seats ? { seats: c.seats } : {}),
      ...(c.eye ? { eye: c.eye } : {}),
      // A full mesh or sculpted car: its assets are in the game already, under its model id.
      ...(c.husk ? { husk: c.husk, modelId: basename(k.file, '.json'), ...(c.powertrain ? { powertrain: c.powertrain } : {}), ...(c.wheelProfile ? { wheelProfile: c.wheelProfile } : {}) } : {}),
      ...(c.sculpted ? { sculpted: c.sculpted, modelId: basename(k.file, '.json'), ...(c.powertrain ? { powertrain: c.powertrain } : {}), ...(c.wheelProfile ? { wheelProfile: c.wheelProfile } : {}) } : {}),
      ...(!isHero && c.detail ? { detail: c.detail } : {}),
      ...(isHero ? {
        heroMesh: c.heroMesh,
        heroCharts: c.heroCharts,
        ...(c.heroRestBox ? { heroRestBox: c.heroRestBox } : {}),
        ...(c.mechanical ? { mechanical: c.mechanical } : {}),
        heroWheels: c.heroWheels,
        ...(c.heroSubMeshes ? { heroSubMeshes: c.heroSubMeshes } : {}),
        ...(c.heroLod1 ? { heroLod1: c.heroLod1, heroLod1Charts: c.heroLod1Charts } : {}),
        ...(c.heroSurfaceMask ? { heroSurfaceMask: c.heroSurfaceMask } : {}),
        ...(c.heroCockpit ? { heroCockpit: c.heroCockpit } : {}),
        ...(c.heroLivery ? { heroLivery: c.heroLivery } : {}),
        ...(c.heroLamps ? { heroLamps: c.heroLamps } : {}),
      } : {}),
      ...(fine.length ? { fine } : {}),
    }))
    console.log(`  kept ${k.file}: from release cars/${basename(k.file)} (${c.name}, ${isHero ? 'coarse-only hero mesh' : `${fine.length} fine looks${c.detail ? ', detail atlas' : ''}`})`)
  } else {
    const kept = spawnSync(process.execPath, [join(root, 'sf/kept.ts'), arg('car', join(SHELF, '1cb43f52cfc96e74e974e0a7.json')), join(out, 'sf', k.file), '--name', 'Marconi 3'], { encoding: 'utf8' })
    if (kept.status !== 0) fail(kept.stderr)
  }
}

// ── The shelf (#526, page/maker.ts): what came with the engine (make/kept), made in the page from its cells with no
// model where the realm's rules let a visitor make things. An index the word rule reads (make/meant.ts), and a file a
// thing, fetched only once the bar is used. Not the asker's own shelf on this machine (~/.village/engine/library):
// what came with the engine only. Each is kept as cells (`made`): a page runs no program, so one without is no use.
// What a thing is called is what it is (a market stall, a saloon car): a make's name is a trademark, and a shelf for
// visitors names none (sf/kept.ts).
if (realm.rules?.making) {
  const { library } = await import('../make/library.ts')
  const entries = await library(join(out, '.no-shelf'), [join(root, 'make', 'kept')]).all()
  const index: { id: string; wish: string; words: string[]; name: string; apart: string; fields: string[] }[] = []
  for (const e of entries.sort((a, b) => a.id.localeCompare(b.id))) {
    if (!e.made) fail(`make/kept/${basename(e.file)} has no cells (made): a page cannot make it`)
    index.push({ id: e.id, wish: e.wish, words: e.words, name: e.name, apart: e.apart ?? '', fields: e.fields ?? [] })
    put(`sf/shelf/${e.id}.json`, JSON.stringify({ wish: e.wish, words: e.words, name: e.name, apart: e.apart ?? '', fields: e.fields ?? [], form: e.form, made: e.made, proved: e.proved }))
  }
  put('sf/shelf/index.json', JSON.stringify(index))
  console.log(`  the shelf: ${index.length} kept things (${index.map((e) => e.name).join(', ')})`)
}

// ── Races (#704, page/features/racing.ts): the courses and the pursuit breakers, which the page (sf/index.html) asks for as races/<file> ──
for (const file of ['sf-courses.json', 'breakers.json']) put(`sf/races/${file}`, readFileSync(join(root, 'sf', 'races', file), 'utf8'))

// ── Street life (#450, page/street.ts) not in the release: each square's graph (sf/life.py) and the kept vehicles (sf/cars.ts) ──
if (realm.street && !(manifest.life && manifest.cars) && !streetManifest) {
  cpSync(join(root, 'sf/pilot-life'), join(out, 'sf', realm.street.life), { recursive: true })
  const cars = spawnSync(process.execPath, [join(root, 'sf/cars.ts'), join(out, 'sf', realm.street.cars)], { encoding: 'utf8' })
  if (cars.status !== 0) fail(cars.stderr)
  console.log(cars.stdout.trimEnd())
}

// ── Whose data it is: shown on the page by bay.ts from the manifest, and written beside it ──
put('sf/CREDITS.txt', [
  ...releaseCredits(pointer.release, manifest.credits),
  ...(manifest.attribution?.path === 'attribution.txt' ? [readFileSync(join(out, 'sf', dirname(pointer.manifest), 'attribution.txt'), 'utf8')] : []),
  ...(farApart ? [`The far model (sf/far.json, far/): ${JSON.parse(readFileSync(join(farFrom, 'far.json'), 'utf8')).credit}.`] : []),
  ...(EGG_VIDEOS.length ? ['', 'The eggs\' videos and music (sf/eggs/), used as parody on the owner\'s ruling, for these eggs only: "Never Gonna Give You Up", Rick Astley (1987), Stock Aitken Waterman, RCA Records / Sony Music, video by Simon West; "Bad Apple!! feat. nomico", Alstroemeria Records (Masayoshi Minoshima, after ZUN), shadow-art PV by Anira; music from the soundtrack of "The Matrix" (1999, the Wachowskis, Warner Bros.), as WMG / The Orchard Music. The meme clips, each as its uploader posted it on YouTube, its rights its makers\': ' + MEMES.filter((m) => EGG_VIDEOS.includes(`${m.id}.mp4`)).map((m) => `"${m.source}" (${m.by}, youtu.be/${m.youtube})`).join('; ') + '.'] : []),
  ...(billboards.files.length ? ['', 'The AI billboards (sf/eggs/ads/): each ad is the artwork of the company it names, whose logos and trademarks are its own, taken from photographs of San Francisco billboards that The Valley of AI (thevalleyofai.com) and 101 Ads (101ads.org) show. None of those companies has any part in this game.'] : []),
  '',
  'Ground, buildings and trees in the baked squares: public domain (DataSF: PDDL). Planet tiles: ODbL 1.0, a derived database under the same licence; terrain: https://mapterhorn.com/attribution. Street colours from Mapillary: CC BY-SA 4.0. Neighborhood places & plazas: Overture Maps Foundation (CDLA-Permissive-2.0), OpenStreetMap contributors (ODbL 1.0), and DataSF Recreation & Parks (PDDL 1.0).',
  '',
].join('\n'))

stage('cars and page record')

// ── The landing (#708, sf/landing.ts): zahynailo.dev's front page, the first view alone, in landing/ ──
// Its own folder, never part of the realm's: deploy/assemble.ts puts it under the site. sf/landing.ts writes its
// releases/ and bay/ files with their stored Brotli copies itself (from the same cache as the realm's below, #2288), so
// the Brotli pass below leaves landing/ alone, and a --fast build's landing has them too.
if (landingScript) {
  const { writeLanding } = await import('./landing.ts')
  const made = writeLanding({ out, realm, scripts: landingScript, pointer, manifest, graphs: GRAPHS, brCache: join(VILLAGE, 'sf', 'br'), quality })
  console.log(`  the landing (landing/): ${made.files} files, ${made.mb} MB; ${made.code} code files, ${made.tiles} tiles (${made.tileMb} MB before Brotli), ${made.names} squares of names`)
} else console.log('  no landing: it needs the bundled page (esbuild)')

stage('landing')

// A release's raw graph/ is build input, omitted by deploy. Players use the folded junction
// graph, GPS map and survey packs. Bind these and loose fleet/resident assets to this build's
// pointer without changing the immutable city manifest. Paths are relative to the deployed root.
function writeOfflinePointer({ manifest, ...pin }: BuildPointer) {
  const objects: { path: string; bytes: number; sha256: string; wire: number }[] = []
  for (const folder of ['bay', 'characters', 'page/valet', 'sf/races', 'sf/kept', 'sf/sculpted', 'sf/wheels']) {
    const dir = join(out, folder)
    if (!existsSync(dir)) continue
    for (const file of files(dir).sort()) {
      if (!/\.(bin|far|json|chr|hms|png|vlod|glb)$/.test(file)) continue
      const path = relative(out, file).split(sep).join('/').replace(/^sf\//, '')
      const data = readFileSync(file)
      const wire = folder === 'bay' && existsSync(file + '.br') ? statSync(file + '.br').size : data.length
      objects.push({ path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), wire })
    }
  }
  const at = join(out, 'sf', manifest)
  const manifestBytes = statSync(at).size
  const wire = existsSync(at + '.br') ? statSync(at + '.br').size : manifestBytes
  const offline = { objects, manifestBytes, wire }
  put('sf/current.json', JSON.stringify({ ...pin, manifest, offline }) + '\n')
}

// ── --fast: no Brotli, and what was linked counted apart ──
if (fast) {
  writeOfflinePointer(pointer)
  let own = 0, ownBytes = 0, linked = 0
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = join(dir, e.name)
      if (e.isSymbolicLink()) { linked++; continue }
      if (e.isDirectory()) walk(at)
      else { own++; ownBytes += lstatSync(at).size }
    }
  }
  walk(out)
  console.log(`${relative(process.cwd(), out)} (--fast, not for release): ${esbuild ? `${bundleCount} bundled chunks (from ${moduleCount} modules)` : `${moduleCount} modules`}, ${own} files written (${(ownBytes / 1048576).toFixed(1)} MB), ${linked} release folders linked, no Brotli`)
  console.log(`  release ${pointer.release.slice(0, 12)}${pointer.release === pinned.release ? ' (the pin)' : ''}: ${tiles} tiles, ${sea} sea keys, ${Object.keys(manifest.names).length} names`)
  console.log(`  open sf/index.html from any host of plain files (node player/serve.ts --dir ${relative(root, out)})`)
  stage('offline list')
  console.log(saidStages())
  process.exit(0)
}

// ── Brotli beside every file a host sends ──
// Tiles are immutable by their hash, so each is compressed once on this machine and kept by it (quality 11 takes
// about 0.4 s a tile; parallel workers keep a full-city cold cache build to a few minutes).
const CACHE = join(VILLAGE, 'sf', 'br')
mkdirSync(CACHE, { recursive: true })
// --br-only releases/,bay/ writes Brotli only for files under those folders (paths as the host serves them, sf/ dropped):
// a deploy keeps no other .br (deploy/assemble.ts drops them), so compressing the rest is wasted work.
const brOnly = arg('br-only', null)?.split(',').filter(Boolean)
const wantsBr = (f: string) => !brOnly || brOnly.some((prefix) => relative(out, f).split(sep).join('/').replace(/^sf\//, '').startsWith(prefix))
const allFiles = files(out).filter((f) => f !== join(out, 'sf/current.json') && !f.endsWith('.br') && wantsBr(f) && !relative(out, f).startsWith(`landing${sep}`))
stage('list')
const uncached = []
const entries = []
// Reading and hashing what is not hashed yet (6 GB of city) is most of a warm build's Brotli pass: in threads.
const unsummed = allFiles.filter((f) => !brSums.has(f))
const sums = await sumFiles(unsummed, `q${quality}`, Math.min(8, availableParallelism()))
unsummed.forEach((f, i) => brSums.set(f, sums[i]))
for (const file of allFiles) {
  const cached = join(CACHE, `${brSums.get(file)}.br`), media = /\.(mp4|m4a)$/.test(file)
  entries.push({ file, size: statSync(file).size, cached, media })
  if (!media && !existsSync(cached)) uncached.push({ file, cached })
}
stage('hash')
// Deduplicate identical bodies across files before compressing in parallel.
const uniqueUncached = [...new Map(uncached.map((u) => [u.cached, u])).values()]
if (uniqueUncached.length >= 4) {
  const nWorkers = Math.min(8, Math.max(1, availableParallelism()), uniqueUncached.length)
  const workerCode = `
    const { parentPort, workerData } = require('node:worker_threads')
    const { readFileSync, renameSync, writeFileSync } = require('node:fs')
    const { brotliCompressSync, constants } = require('node:zlib')
    const { quality } = workerData
    parentPort.on('message', (job) => {
      if (!job) return process.exit(0)
      try {
        const body = readFileSync(job.file)
        const squeezed = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
        const tmp = job.cached + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.part'
        writeFileSync(tmp, squeezed)
        renameSync(tmp, job.cached)
        parentPort.postMessage({ ok: true })
      } catch (err) {
        parentPort.postMessage({ ok: false, error: String(err) })
      }
    })
  `
  let next = 0, doneCount = 0
  await new Promise<void>((resolveDone, rejectDone) => {
    const pool: Worker[] = []
    let failed = false
    const finish = (err: Error) => {
      if (failed) return
      failed = true
      for (const w of pool) void w.terminate()
      rejectDone(err)
    }
    for (let i = 0; i < nWorkers; i++) {
      const w = new Worker(workerCode, { eval: true, workerData: { quality } })
      pool.push(w)
      const sendNext = () => {
        if (failed) return
        if (next < uniqueUncached.length) w.postMessage(uniqueUncached[next++])
        else w.postMessage(null)
      }
      w.on('message', (msg: { ok: true } | { ok: false; error: string }) => {
        if (!msg.ok) return finish(new Error(msg.error))
        doneCount++
        if (doneCount === uniqueUncached.length) {
          for (const wk of pool) void wk.terminate()
          resolveDone()
        } else sendNext()
      })
      w.on('error', finish)
      sendNext()
    }
  })
} else {
  for (const job of uniqueUncached) {
    const body = readFileSync(job.file)
    const squeezed = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
    const tmp = `${job.cached}.${process.pid}.part`
    writeFileSync(tmp, squeezed)
    renameSync(tmp, job.cached)
  }
}
stage('compress')
let raw = 0, br = 0, code = 0, codeBr = 0, compressed = uniqueUncached.length
const sentOf = new Map<string, number>()
for (const { file, size, cached, media } of entries) {
  const brSize = !media && existsSync(cached) ? statSync(cached).size : size
  // Worth it only where it is smaller, and never for video or music (H.264 and AAC are squeezed already; the eggs').
  if (!media && brSize < size) placed.place(cached, `${file}.br`)
  const sent = media ? size : Math.min(brSize, size)
  sentOf.set(file, sent)
  raw += size; br += sent
  if (!relative(out, file).startsWith(join('sf', 'releases'))) { code += size; codeBr += sent }
}
stage('Brotli copies')
writeOfflinePointer(pointer)
// What each release object costs on the wire, by its sha256 (#1623): the page's offline download shows the exact size
// for a device's tier (page/offline.ts). Written after the Brotli copies, beside the manifest, which it leaves alone.
{
  const relDir = join(out, 'sf', dirname(pointer.manifest)), sizes: WireSizes['sizes'] = {}
  const walk = (o: Json): void => {
    if (Array.isArray(o)) { for (const v of o) walk(v); return }
    if (!o || typeof o !== 'object') return
    if (typeof o.path === 'string' && typeof o.sha256 === 'string') {
      const at = join(relDir, o.path)
      const sent = sentOf.get(at) ?? (existsSync(`${at}.br`) ? statSync(`${at}.br`).size : existsSync(at) ? statSync(at).size : undefined)
      if (sent !== undefined) sizes[o.sha256] = sent
    } else for (const v of Object.values(o)) walk(v)
  }
  walk(manifest as unknown as Json) // the file as it is: every record in it that has a path, whatever it is of
  writeApart(join(relDir, 'wire.json'), JSON.stringify({ version: 1, sizes }))
  console.log(`  wire sizes: ${Object.keys(sizes).length} release objects in wire.json`)
}

const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`
console.log(`${relative(process.cwd(), out)}: ${esbuild ? `${bundleCount} bundled chunks (from ${moduleCount} modules)` : `${moduleCount} modules`}, ${mb(raw)} in all, ${mb(br)} as Brotli (${compressed} compressed now)`)
console.log(`  page, code and kept things: ${mb(code)} (${mb(codeBr)} brotli)`)
console.log(`  release ${pointer.release.slice(0, 12)}${pointer.release === pinned.release ? ' (the pin)' : ''}: ${tiles} tiles, ${sea} sea keys, ${Object.keys(manifest.names).length} names, ${Object.keys(manifest.graph ?? {}).length} graphs, ${Object.keys(manifest.far?.tiles ?? {}).length} far keys; ${mb(raw - code)} (${mb(br - codeBr)} brotli)`)
console.log(`  open sf/index.html from any host of plain files (node player/serve.ts --dir ${relative(root, out)})`)
const spoiled = placed.changed()
if (spoiled.length) fail(`${spoiled.length} hard-linked original(s) were written during the build: ${spoiled.slice(0, 5).join(', ')}. Restore them (services/deploy/data.ts fetch --force) and write that output with writeApart (sf/release-files.ts)`)
stage('sizes')
console.log(saidStages())
}

const isMain = () => {
  if (!process.argv[1]) return false
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return resolve(process.argv[1]) === fileURLToPath(import.meta.url) }
}
if (isMain()) await main()
