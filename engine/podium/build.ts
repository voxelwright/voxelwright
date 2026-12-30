// The hosted Car Podium as a static folder (voxels.world/studio): the engine's page bundled from this checkout
// (sf/bundle.ts) with page/podium.ts in front of it, and the published cars beside it. Any host of plain files serves it.
//
//   node podium/build.ts --cars <release>/cars [--out dist-podium] [--commit <sha>] [--branch <name>]
//   node podium/build.ts --car <baked car json> [--car <another bake>] [...]
//
// `--cars` takes the whole launch fleet: every record in the folder with a sculpted package. `--car` picks single records.
// `--link` symlinks the big sidecars in place of copying them: for this machine only (the dev server), never to publish.
// The car is a record from an SF release's `cars/` folder: its JSON and every content-named sidecar it names
// (`<sha256>.hms`, `.png`, `.vlod`, `.glb`), each checked against its name, copied to `car/`. A car's
// own wheel goes to `assets/wheels/<id>.bin`, where the page looks for it. deploy/studio.ts publishes the folder for one commit.
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { bundlePage } from '../sf/bundle.ts'
import { factoryAssets, sculptedAssets, type ShippedRecord } from '../sf/factory-car.ts'
import { inspectSculptedGlbFile, inspectVlodFile } from '../sf/vlod-read.ts'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const arg = <F extends string | null>(name: string, fallback: F): string | F => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const fail = (why: string) => { console.error(`podium/build: ${why}`); process.exit(1) }
const git = (...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim()

/** Reads every value of a required, repeatable CLI option in the supplied order. */
export function all(option: string, argv = process.argv.slice(2)) {
  const values: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== option) continue
    const file = argv[++i]
    if (!file || file.startsWith('--')) throw new Error(`${option} needs a value`)
    values.push(file)
  }
  if (!values.length) throw new Error(`pass ${option} with at least one value`)
  return values
}

/** The models at the head of the Model list, the first of them on the stage at opening. The rest follow by name. */
const LEAD = ['valor_duelist', 'hoshi_wrt', 'saloon', 'caliber_hawk', 'jager_t_pose']

/** Every sculpted vehicle in a release's `cars/` folder, in display order. Records without a sculpted package are left out. */
export function fleetCars(dir: string) {
  const rank = (id: string) => (LEAD.includes(id) ? LEAD.indexOf(id) : LEAD.length)
  const found = readdirSync(dir).filter((file) => file.endsWith('.json') && file !== 'index.json').flatMap((file) => {
    // (A release's own record: taken for one. All that is read of it here is these two.)
    const doc: Partial<Pick<ShippedRecord, 'name' | 'sculpted'>> = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    return doc.sculpted ? [{ id: basename(file, '.json'), name: doc.name ?? file, file: join(dir, file) }] : []
  })
  if (!found.length) throw new Error(`${dir} has no sculpted cars`)
  return found.sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name, 'en')).map((car) => car.file)
}

/** The car records a command line asks for: the fleet in `--cars <folder>`, or each `--car <file>`. */
export function carsFrom(argv = process.argv.slice(2)) {
  if (!argv.includes('--cars')) return all('--car', argv)
  if (argv.includes('--car')) throw new Error('pass --cars or --car, not both')
  const dirs = all('--cars', argv)
  if (dirs.length > 1) throw new Error('pass one --cars folder')
  return fleetCars(dirs[0])
}

/** The radio uses these site-root URLs for its lock-screen artwork (page/pwa.ts). */
export function copyRadioIcons(out: string) {
  const dir = join(out, 'icons')
  mkdirSync(dir, { recursive: true })
  for (const icon of ['icon-192.png', 'icon-512.png']) {
    copyFileSync(join(root, '..', 'services', 'deploy', 'icons', icon), join(dir, icon))
  }
}

/** Every content-named sidecar a car's JSON names, wherever in it (sculpted VLOD1/GLB, heroMesh, heroLod1, subMeshes, the mask). */
export function carSidecars(doc: unknown): string[] {
  const found = new Set<string>()
  const walk = (v: unknown): void => {
    if (typeof v === 'string') { if (/^[0-9a-f]{64}\.(bin|hms|png|vlod|glb)$/.test(v)) found.add(v) }
    else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(doc)
  return [...found].sort()
}

/**
 * Copies a car's JSON and its sidecars into `dir`, each sidecar checked against the hash it is named by, and its wheel
 * into `wheels`. With `link` the sidecars are symlinks, for a local build. A bus or tram keeps the body a player drives
 * in `drive` (factory-car.ts): the stage shows that one.
 */
export function copyCar(carJson: string, dir: string, wheels = join(dir, 'wheels'), { link = false }: { link?: boolean } = {}) {
  // (Taken for a car's record; what a stage needs of one is checked below, and the sidecars each against its name.)
  const source: ShippedRecord = JSON.parse(readFileSync(carJson, 'utf8'))
  const { drive, ...record } = source
  const doc = drive ? { ...record, ...drive, looks: [] } : source
  if (!doc.body || !doc.size || !doc.motor) throw new Error(`${carJson} is not a baked car (no body, size or motor)`)
  mkdirSync(dir, { recursive: true })
  const name = basename(carJson)
  const id = basename(name, '.json')
  writeFileSync(join(dir, name), JSON.stringify(doc))
  const wheel = factoryAssets(dirname(carJson), id, source).find((a) => a.wheel)
  const sculpted = sculptedAssets(dirname(carJson), id, source)
  // HSK1 packs (`husk`) were retired (#2239): nothing on the page draws them, so they are not copied; the wheel comes from factoryAssets.
  const files = carSidecars({ ...doc, husk: undefined })
  for (const file of files) {
    const from = join(dirname(carJson), file)
    if (!existsSync(from)) throw new Error(`${name} names ${file}, which is not beside it`)
    const bytes = readFileSync(from)
    if (createHash('sha256').update(bytes).digest('hex') !== file.slice(0, 64)) throw new Error(`${file} does not hash to its name`)
    if (file.endsWith('.vlod')) inspectVlodFile(file, bytes, { release: true })
    else if (file.endsWith('.glb')) inspectSculptedGlbFile(file, bytes, { release: true })
    if (link) symlinkSync(resolve(from), join(dir, file))
    else writeFileSync(join(dir, file), bytes)
  }
  if (wheel) {
    const bytes = readFileSync(wheel.file)
    if (createHash('sha256').update(bytes).digest('hex') !== wheel.sha256) throw new Error(`${wheel.name} does not hash to its name`)
    mkdirSync(wheels, { recursive: true })
    writeFileSync(join(wheels, wheel.name), bytes)
  }
  const title = doc.name ?? name.replace(/\.json$/, '')
  return {
    file: name,
    name: title[0].toUpperCase() + title.slice(1),
    sidecars: files.length,
    ...(sculpted ? {
      sculpted: {
        format: sculpted.format,
        base: sculpted.base.url,
        baseSha256: sculpted.base.sha256,
        hi: sculpted.hi.url,
        hiSha256: sculpted.hi.sha256,
        ...(sculpted.understructure ? { understructure: sculpted.understructure.url, understructureSha256: sculpted.understructure.sha256 } : {}),
        ...(sculpted.fit !== undefined ? { fit: sculpted.fit } : {}),
      },
    } : {}),
  }
}

async function main() {
  const out = resolve(root, arg('out', 'dist-podium'))
  const carFiles = carsFrom()
  if (!existsSync(join(root, 'page/core.wasm'))) fail('page/core.wasm is not built: npm run core -- --release')
  if (!existsSync(join(root, 'page/brotli.wasm'))) fail('page/brotli.wasm is not built: npm run core -- --release')
  if (!existsSync(join(root, 'page/engine-sound.wasm'))) fail('page/engine-sound.wasm is not built: npm run core -- --release')
  const esbuild = await import('esbuild')
  const commit = arg('commit', null) ?? git('rev-parse', 'HEAD')
  const branch = arg('branch', null) ?? git('rev-parse', '--abbrev-ref', 'HEAD')
  const subject = git('log', '-1', '--format=%s', commit)
  const date = git('log', '-1', '--format=%cI', commit)

  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  copyRadioIcons(out)
  const { bundleCount, entryFiles } = await bundlePage({ root, out, esbuild, extra: { podium: 'page/podium.ts' }, fail })
  cpSync(join(root, 'page/wheels'), join(out, 'assets/wheels'), { recursive: true })
  const cars = carFiles.map((source, i) => {
    const dir = i === 0 ? 'car' : `car/${i + 1}`
    const made = copyCar(source, join(out, dir), join(out, 'assets/wheels'), { link: process.argv.includes('--link') })
    return {
      car: `${dir}/${encodeURIComponent(made.file)}`,
      carName: made.name,
      ...(made.sculpted ? {
        sculpted: {
          ...made.sculpted,
          base: `${dir}/${made.sculpted.base}`,
          hi: `${dir}/${made.sculpted.hi}`,
          ...(made.sculpted.understructure ? { understructure: `${dir}/${made.sculpted.understructure}` } : {}),
        },
      } : {}),
    }
  })

  const page = readFileSync(join(root, 'page/index.html'), 'utf8')
  const script = '<script type="module" src="/games/voxels-world/places/sf/client.ts"></script>'
  if (!page.includes(script)) fail('page/index.html no longer loads /games/voxels-world/places/sf/client.ts as its one script: change the build')
  const record = { commit, branch, subject, date, ...cars[0], cars }
  cpSync(join(root, 'page/sound/ai'), join(out, 'page/sound/ai'), { recursive: true })
  cpSync(join(root, 'page/brands'), join(out, 'page/brands'), { recursive: true })
  const loader = readFileSync(join(root, 'podium/loading.html'), 'utf8')
  const html = page
    .replace('<body>', () => `<body>
${loader}`)
    .replace('<title>Village engine</title>', `<title>Car Podium · ${cars[0].carName.replace(/[&<>"]/g, '')}</title><link rel="icon" href="data:,"><meta name="robots" content="noindex"><link rel="modulepreload" href="./assets/${entryFiles.main}">`)
    .replace(script, () => `<script type="application/json" id="podium">${JSON.stringify(record).replace(/</g, '\\u003c')}</script>\n<script type="module" src="./assets/${entryFiles.podium}"></script>\n<script type="module" src="./assets/${entryFiles.main}"></script>`)
  writeFileSync(join(out, 'index.html'), html)
  writeFileSync(join(out, 'build.json'), `${JSON.stringify({ ...record, builtAt: new Date().toISOString() }, null, 1)}\n`)

  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))
  const outputFiles = files(out), bytes = outputFiles.reduce((n, f) => n + statSync(f).size, 0)
  console.log(`${relative(process.cwd(), out).split(sep).join('/') || '.'}: ${commit.slice(0, 12)} (${branch}), ${bundleCount} chunks, ${cars.map((c) => c.carName).join(', ')}, ${outputFiles.length} files, ${(bytes / 1048576).toFixed(1)} MB`)
}

if (import.meta.url === `file://${process.argv[1]}`) await main()
