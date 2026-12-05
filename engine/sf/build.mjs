// The San Francisco realm as a static folder (#450, stage 1): the engine's own page (page/main.ts) run alone, with
// the realm's record (sf/realm.json) in the page, a pinned release of the city's tiles beside it (sf/release.md), and
// its kept living things. Any host of plain files serves it: no page server, no world's process, no helper.
//
//   node sf/build.mjs [--out dist-sf] [--from <full_run.py output>] [--far <far.json>] [--staged <a staged sf folder>] [--street-manifest <a release manifest>] [--car <shelf record>] [--quality 11] [--br-only releases/,bay/] [--fast [--reuse <an earlier build>]]
//
// `--fast` is for local QA and Studio sessions, never a release: the release's objects (tiles, far, names, graphs,
// street life) are linked from the staged release rather than cloned (the city's 12k files and 6.6 GB), or with
// `--reuse <dist>` from an earlier build of the same release (its manifest the same bytes), and nothing is
// Brotli-compressed (a host sends the plain files). Only `packs/` is written, since it is the build's own. It needs
// an `--out` of its own: never dist-sf, which deploy/assemble.mjs ships.
//
// By default the page takes the combined release the data lane staged (`450-city-paint/sf`: tiles, names, graphs,
// street life, cars and the far model), copying its pointer and the one release it names; that release must be the one
// pinned in sf/pilot/current.json. `--staged` takes another staged folder, so the page follows whichever release its
// pointer names. `--from` (with `--far`) makes one with sf/release.py, the data lane's one owner of its layout, from
// the verified output of bay/full_run.py, and points this build at it even before a panel has promoted it. Every file a host sends is also written Brotli-compressed beside itself
// (`<file>.br`), for a host to send with `Content-Encoding: br` (player/serve.mjs does, as R2 objects stored with that
// encoding would). A host that does not send the plain file, which is the same release: nothing is lost but bytes.
//
// Modules are written as player/build.mjs writes them: Node's own stripper over each module the page reaches, with
// `.ts` addresses written `.js`, nothing bundled. The tiles, the car and this folder never go in git.
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { constants as fsConstants, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { availableParallelism, homedir } from 'node:os'
import { Worker } from 'node:worker_threads'
import { eggOverlay, landingVideos } from '../../site/lib/egg-overlay.mjs'
import { memes } from './add-egg.mjs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { brotliCompressSync, constants } from 'node:zlib'
import { marksBytes, marksIn, said, squaresBytes } from './marks.mjs'
import { kerbsBytes, kerbsIn, said as kerbsSaid } from './kerbs.mjs'
import { bridgesBin, said as bridgesSaid } from './bridges.mjs'
import { buildMap } from './map.mjs'
import { buildPlaces } from './places.mjs'
import { releaseCredits } from '../page/release-credits.ts'
import { seated } from './boards.mjs'
import { JUNCTIONS_FILE, junctionsFor } from './junctions.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const out = resolve(root, arg('out', 'dist-sf'))
const VILLAGE = join(homedir(), '.village', 'engine')
const PUBLICATION = join(VILLAGE, 'bay', '450-accuracy', 'publication')
// The combined pilot release (far, street life, cars, graphs, names) as the data lane staged it: the pin.
const STAGED = join(VILLAGE, 'bay', '450-city-paint', 'sf')
const from = resolve(arg('from', PUBLICATION)), far = arg('far', null), staged = arg('staged', arg('from', null) || far ? null : STAGED)
const SHELF = join(VILLAGE, 'kept-cars', 'shelf')
const PYTHON = join(VILLAGE, 'bay', 'venv', 'bin', 'python')
const quality = Number(arg('quality', '11'))
const fast = process.argv.includes('--fast')
const reuse = arg('reuse', null) ? resolve(arg('reuse', null)) : null
if (reuse && !fast) { console.error('--reuse goes with --fast'); process.exit(1) }
// deploy/assemble.mjs ships engine/dist-sf as it finds it: a linked, uncompressed build must never land there.
if (fast && (!arg('out', null) || out === resolve(root, 'dist-sf'))) { console.error('--fast needs an --out of its own (not dist-sf, which deploy/assemble.mjs ships)'); process.exit(1) }
if (reuse && (reuse === out || reuse.startsWith(out + sep))) { console.error(`--reuse ${reuse} is inside --out ${out}, which the build clears first`); process.exit(1) }
const realm = JSON.parse(readFileSync(join(root, 'sf', 'realm.json'), 'utf8'))
// Its billboards and banner (sf/boards.json, edited with sf/boards.mjs): in the page's own record, so nothing more is asked for.
realm.signs = seated(JSON.parse(readFileSync(join(root, 'sf', 'boards.json'), 'utf8')))

// A module the page reaches is TypeScript (stripped) or the engine's own JavaScript shared with Node (make/*.mjs: the
// maker, page/maker.ts): both are written `.js`, which every host sends as a script.
const NAMED = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|new URL\(\s*)(['"`])(\.{1,2}\/[^'"`?$]+?)\.(ts|mjs)\b/g
const js = (text) => text.replace(NAMED, '$1$2$3.js')
const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))
const put = (path, body) => { mkdirSync(dirname(join(out, path)), { recursive: true }); writeFileSync(join(out, path), body) }
const fail = (why) => { console.error(why); process.exit(1) }
rmSync(out, { recursive: true, force: true })

// The release pins both the producer indexes and every file they name. Keep their relative URLs.
const streetManifest = arg('street-manifest', '')
if (streetManifest) {
  const source = resolve(streetManifest), bytes = readFileSync(source)
  const hash = (b) => createHash('sha256').update(b).digest('hex')
  const pin = hash(bytes), manifest = JSON.parse(bytes)
  if (basename(dirname(source)) !== pin) throw new Error('street manifest differs from its pin')
  for (const kind of ['life', 'cars']) {
    const lib = manifest[kind]
    if (!lib || lib.index.path !== kind + '/index.json') throw new Error('missing ' + kind + ' index')
    for (const obj of [lib.index, ...Object.values(lib.objects)]) {
      if (!new RegExp('^' + kind + '/[a-zA-Z0-9_.-]+\\.json$').test(obj.path)) throw new Error('invalid library path')
      const body = readFileSync(join(dirname(source), obj.path))
      if (body.length !== obj.bytes || hash(body) !== obj.sha256) throw new Error('changed object ' + obj.path)
      put('sf/releases/' + pin + '/' + obj.path, body)
    }
    realm.street[kind] = 'releases/' + pin + '/' + kind + '/'
  }
}

// ── The page and every module it reaches ──
const noBundle = process.argv.includes('--no-bundle')
const noPacks = process.argv.includes('--no-packs')
const repoRoot = dirname(root)
function loadEsbuild() {
  for (const dir of [root, join(repoRoot, 'site'), join(repoRoot, 'deploy')]) {
    const pkg = join(dir, 'node_modules/esbuild/package.json')
    if (existsSync(pkg)) return createRequire(join(dir, 'package.json'))('esbuild')
  }
  return null
}
const esbuild = noBundle ? null : loadEsbuild()
const modules = new Set(), todo = []
const reachOf = (from, text) => { for (const [, , , path, ext] of text.matchAll(NAMED)) { const to = relative(root, resolve(root, dirname(from), `${path}.${ext}`)); if (!modules.has(to)) { modules.add(to); todo.push(to) } } }
modules.add('page/main.ts'); todo.push('page/main.ts')
while (todo.length) {
  const path = todo.pop(), source = readFileSync(join(root, path), 'utf8'), text = path.endsWith('.ts') ? stripTypeScriptTypes(source) : source
  reachOf(path, text)
  if (!esbuild) put(path.replace(/\.(ts|mjs)$/, '.js'), js(text))
}
// The maker in the page (page/maker.ts) must reach nothing of Node: a module that imports it would not load there.
for (const path of modules) if (path.endsWith('.mjs') && /\bfrom\s*['"]node:|\bimport\s*['"]node:/.test(readFileSync(join(root, path), 'utf8'))) fail(`${path} imports Node at its top, and the page reaches it`)
cpSync(join(root, 'page/valet'), join(out, 'page/valet'), { recursive: true })
if (!existsSync(join(root, 'page/core.wasm'))) fail('page/core.wasm is not built: npm run core')

const sheet = readFileSync(join(root, 'kit/voxelmorphism.css'), 'utf8')
let mainScriptHref = '../page/main.js'
let bundleCount = 0

if (esbuild) {
  // Content-hashed immutable bundles under assets/ (#82): cuts ~240 module fetches and repeat-visit revalidations
  // to ~20 immutable ES module chunks while keeping page/serve.mjs unbundled for local development.
  const coreBytes = readFileSync(join(root, 'page/core.wasm'))
  const coreHash = createHash('sha256').update(coreBytes).digest('hex').slice(0, 8)
  const coreAsset = `core-${coreHash}.wasm`
  put(`assets/${coreAsset}`, coreBytes)

  const sheetHash = createHash('sha256').update(sheet).digest('hex').slice(0, 8)
  const sheetAsset = `voxelmorphism-${sheetHash}.css`
  put(`kit/${sheetAsset}`, sheet)
  for (const [, font] of sheet.matchAll(/url\("?(fonts\/[^")]+)/g)) {
    mkdirSync(dirname(join(out, 'kit', font)), { recursive: true })
    copyFileSync(join(root, 'kit', font), join(out, 'kit', font))
    const ofl = join('kit', dirname(font), 'OFL.txt')
    if (existsSync(join(root, ofl))) copyFileSync(join(root, ofl), join(out, ofl))
  }

  // AudioWorklet (sound/dsp.ts) is built as a single self-contained ES module for cross-browser addModule compatibility.
  const stripOnly = {
    name: 'vw-strip',
    setup(build) {
      build.onLoad({ filter: /\.ts$/ }, (a) => ({ contents: stripTypeScriptTypes(readFileSync(a.path, 'utf8')), loader: 'js' }))
    },
  }
  const dspBuilt = await esbuild.build({
    absWorkingDir: root,
    entryPoints: ['page/sound/dsp.ts'],
    bundle: true,
    splitting: false,
    format: 'esm',
    minify: true,
    target: 'es2022',
    platform: 'browser',
    write: false,
    plugins: [stripOnly],
  })
  const dspBytes = Buffer.from(dspBuilt.outputFiles[0].contents)
  const dspAsset = `dsp-${createHash('sha256').update(dspBytes).digest('hex').slice(0, 8)}.js`
  put(`assets/${dspAsset}`, dspBytes)

  const entries = {
    main: 'page/main.ts',
    worker: 'page/worker.ts',
    mover: 'page/mover.ts',
    streetfaces: 'page/streetfaces.ts',
    'robotaxi-maker': 'page/robotaxi-maker.ts',
    'junction-maker': 'page/junction-maker.ts',
    'far-unpack': 'page/far-unpack.ts',
    'music-worker': 'page/sound/music/worker.ts',
    kit: 'kit/src/index.js',
    'fonts-index': 'kit/src/core/fonts/index.js',
    'fonts-zakon': 'kit/src/core/fonts/zakon.js',
    'fonts-zakon-text': 'kit/src/core/fonts/zakon-text.js',
    'fonts-block': 'kit/src/core/fonts/block.js',
    'fonts-sign': 'kit/src/core/fonts/sign.js',
  }
  const tokenForPath = {
    'page/core.wasm': `./${coreAsset}`,
    'kit/voxelmorphism.css': `../kit/${sheetAsset}`,
    'page/sound/dsp.ts': `./${dspAsset}`,
    'page/sound/ai/manifest.json': '../page/sound/ai/manifest.json',
    ...Object.fromEntries(Object.entries(entries).map(([key, src]) => [src, `__VW_ASSET_${key}__`])),
  }
  const rewritePlugin = {
    name: 'vw-strip-and-urls',
    setup(build) {
      build.onLoad({ filter: /\.(ts|js|mjs)$/ }, (a) => {
        const raw = readFileSync(a.path, 'utf8')
        let text = a.path.endsWith('.ts') ? stripTypeScriptTypes(raw) : raw
        const fromDir = dirname(a.path)
        const relSelf = relative(root, a.path).split(sep).join('/')
        // Rewrite explicit `new URL('<relative>', import.meta.url)` asset/worker/kit references.
        text = text.replace(/(new URL\(\s*['"`])(\.{1,2}\/[^'"`?$]+?\.(?:ts|js|mjs|wasm|css|json))(?=['"`$])/g, (match, lead, relPath) => {
          const resolved = relative(root, resolve(fromDir, relPath)).split(sep).join('/')
          const mapped = tokenForPath[resolved]
          return mapped ? `${lead}${mapped}` : match
        })
        // Rewrite typeface.ts dynamic font glyph table addresses.
        if (relSelf === 'page/typeface.ts') {
          text = text.replace(/(at:\s*['"])(\.\.\/kit\/src\/core\/fonts\/[^'"]+\.js)(['"])/g, (match, lead, relPath, tail) => {
            const resolved = relative(root, resolve(fromDir, relPath)).split(sep).join('/')
            const mapped = tokenForPath[resolved]
            return mapped ? `${lead}${mapped}${tail}` : match
          })
        }
        return { contents: text, loader: 'js' }
      })
    },
  }
  const built = await esbuild.build({
    absWorkingDir: root,
    entryPoints: entries,
    outdir: join(out, 'assets'),
    bundle: true,
    splitting: true,
    format: 'esm',
    minify: true,
    target: 'es2022',
    platform: 'browser',
    external: ['node:*'],
    metafile: true,
    entryNames: '[name]-[hash]',
    chunkNames: 'c-[name]-[hash]',
    plugins: [rewritePlugin],
  })
  const resolvedTargets = {}
  for (const [outPath, info] of Object.entries(built.metafile.outputs)) {
    if (!info.entryPoint) continue
    const entrySrc = info.entryPoint.split(sep).join('/')
    const key = Object.entries(entries).find(([, src]) => src === entrySrc)?.[0]
    if (key) resolvedTargets[`__VW_ASSET_${key}__`] = `./${basename(outPath)}`
  }
  const assetDir = join(out, 'assets')
  const jsFiles = () => readdirSync(assetDir).filter((f) => f.endsWith('.js'))
  for (const file of jsFiles()) {
    let text = readFileSync(join(assetDir, file), 'utf8')
    let changed = false
    for (const [token, target] of Object.entries(resolvedTargets)) {
      if (text.includes(token)) { text = text.replaceAll(token, target); changed = true }
    }
    if (changed) writeFileSync(join(assetDir, file), text)
  }
  // Compute deterministic content hashes once across the resolved chunk graph (handles cyclic ESM chunk imports cleanly).
  const renames = new Map()
  for (const file of jsFiles()) {
    const m = /^(.+)-([A-Z0-9]{8})\.js$/.exec(file)
    if (!m) continue
    const nextHash = createHash('sha256').update(readFileSync(join(assetDir, file))).digest('hex').slice(0, 8)
    const nextFile = `${m[1]}-${nextHash}.js`
    if (nextFile !== file) renames.set(file, nextFile)
  }
  for (const [oldName, newName] of renames) renameSync(join(assetDir, oldName), join(assetDir, newName))
  let mainFile = resolvedTargets.__VW_ASSET_main__.replace(/^\.\//, '')
  if (renames.has(mainFile)) mainFile = renames.get(mainFile)
  for (const file of jsFiles()) {
    let text = readFileSync(join(assetDir, file), 'utf8')
    let changed = false
    for (const [oldName, newName] of renames) {
      if (text.includes(oldName)) { text = text.replaceAll(oldName, newName); changed = true }
    }
    if (changed) writeFileSync(join(assetDir, file), text)
  }
  for (const file of jsFiles()) {
    if (readFileSync(join(assetDir, file), 'utf8').includes('__VW_ASSET_')) fail(`unresolved asset token in assets/${file}`)
  }
  mainScriptHref = `../assets/${mainFile}`
  bundleCount = jsFiles().length
} else {
  cpSync(join(root, 'page/core.wasm'), join(out, 'page/core.wasm'))
  // ── The realm's controls (page/realm-ui.ts): the Voxelmorphism kit beside the page ──
  // The page asks for the kit by address, not by import, so the walk above does not reach it: its modules (the .js as
  // they are, with .ts addresses written .js), the engine's renderer they draw with (blocks/renderer.ts and what it
  // reaches), its stylesheet, and every font it names: IBM Plex for text, and the kit's own faces (page/typeface.ts picks
  // which of them sets the legends on the keys and the lettering on the boards).
  const kitTodo = []
  for (const file of files(join(root, 'kit/src')).map((f) => relative(root, f))) {
    const text = readFileSync(join(root, file), 'utf8')
    if (!file.endsWith('.js')) continue
    for (const [, , , path, ext] of text.matchAll(NAMED)) { const to = relative(root, resolve(root, dirname(file), `${path}.${ext}`)); if (!modules.has(to)) { modules.add(to); kitTodo.push(to) } }
    put(file, js(text))
  }
  while (kitTodo.length) {
    const path = kitTodo.pop(), text = stripTypeScriptTypes(readFileSync(join(root, path), 'utf8'))
    for (const [, , , to, ext] of text.matchAll(NAMED)) { const next = relative(root, resolve(root, dirname(path), `${to}.${ext}`)); if (!modules.has(next)) { modules.add(next); kitTodo.push(next) } }
    put(path.replace(/\.ts$/, '.js'), js(text))
  }
  put('kit/voxelmorphism.css', sheet)
  for (const [, font] of sheet.matchAll(/url\("?(fonts\/[^")]+)/g)) {
    mkdirSync(dirname(join(out, 'kit', font)), { recursive: true })
    copyFileSync(join(root, 'kit', font), join(out, 'kit', font))
    const ofl = join('kit', dirname(font), 'OFL.txt')
    if (existsSync(join(root, ofl))) copyFileSync(join(root, ofl), join(out, ofl))
  }
  // What the controls and the faces need is there.
  for (const need of ['page/realm-ui.js', 'page/weather.js', 'page/typeface.js', 'kit/src/index.js', 'kit/src/engine.js', 'kit/src/core/fonts/block.js', 'kit/src/core/fonts/zakon.js', 'blocks/renderer.js', 'blocks/stage.js', 'kit/voxelmorphism.css', 'kit/fonts/ibm-plex-sans/ibm-plex-sans-latin-wght-normal.woff2', 'kit/fonts/vox-text/vox-text-400-normal.woff2', 'kit/fonts/vox-zakon/vox-zakon-text-400-normal.woff2']) {
    if (!existsSync(join(out, need))) { console.error(`${need} is not in ${relative(root, out)}: the realm's controls would not work`); process.exit(1) }
  }
}
// The engine's page with the realm's record in it, and its script beside it.
const page = readFileSync(join(root, 'page/index.html'), 'utf8')
if (!page.includes('src="/page/main.ts"')) fail('page/index.html no longer loads /page/main.ts: change the build')

// Copy pre-generated Google AI audio pack (page/sound/ai/) when present so static builds serve it at /page/sound/ai/.
const aiSoundDir = join(root, 'page/sound/ai')
if (existsSync(join(aiSoundDir, 'manifest.json'))) {
  cpSync(aiSoundDir, join(out, 'page/sound/ai'), { recursive: true })
}

// ── The city: a release, written by its owner, or as a run staged it ──
if (realm.release !== 'current.json') fail('sf/realm.json must name its release pointer: "release": "current.json"')
const cloneFile = (from, to) => {
  mkdirSync(dirname(to), { recursive: true })
  try { copyFileSync(from, to, fsConstants.COPYFILE_FICLONE) } catch { copyFileSync(from, to) }
}
const cloneTree = (from, to) => {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const src = join(from, entry.name), dst = join(to, entry.name)
    if (entry.isDirectory() || (entry.isSymbolicLink() && statSync(src).isDirectory())) cloneTree(src, dst)
    else cloneFile(src, dst)
  }
}

if (staged) {
  // As a run staged it: a pointer and the one release it names. The data lane's folder keeps releases side by side, so
  // from it the page takes the one this checkout pins (sf/pilot/current.json), and moving one checkout's pin leaves
  // every other checkout's build as it was. Another staged folder: the release its own pointer names.
  const pointerAt = staged === STAGED ? join(root, 'sf', 'pilot', 'current.json') : join(staged, 'current.json')
  if (!existsSync(pointerAt)) fail(`${pointerAt} is missing`)
  const named = JSON.parse(readFileSync(pointerAt, 'utf8'))
  const relManifest = join(staged, named.manifest)
  if (!existsSync(relManifest)) fail(`${staged} holds no release ${named.release}: stage it (sf/release.md)`)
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
  } else {
    // Not what a run keeps beside it for itself (`.bay-store`, a link to its store of objects): only the release's files.
    cloneTree(relSrc, relDst)
  }
} else {
  if (!existsSync(PYTHON)) fail(`${PYTHON} is missing: the Bay's Python environment (bay/README.md)`)
  const made = spawnSync(PYTHON, [join(root, 'sf', 'release.py'), from, join(out, 'sf'), ...(far ? ['--far', far] : [])], { encoding: 'utf8' })
  if (made.status !== 0) fail(`sf/release.py failed:\n${made.stdout}${made.stderr}`)
  // A candidate no panel has promoted has no pointer yet: this build's own copy points at it as staged.
  const candidate = /^([0-9a-f]{64}) .*staged/m.exec(made.stdout)?.[1]
  if (!existsSync(join(out, 'sf', 'current.json')) && candidate) writeFileSync(join(out, 'sf', 'current.json'), JSON.stringify({ version: 1, release: candidate, manifest: `releases/${candidate}/manifest.json` }, null, 2) + '\n')
}
const pointer = JSON.parse(readFileSync(join(out, 'sf', 'current.json'), 'utf8'))
const pinned = JSON.parse(readFileSync(join(root, 'sf', 'pilot', 'current.json'), 'utf8'))
if (staged === STAGED && pointer.release !== pinned.release) fail(`${STAGED} names release ${pointer.release}, not the pinned ${pinned.release} (sf/pilot/current.json)`)
const manifest = JSON.parse(readFileSync(join(out, 'sf', pointer.manifest), 'utf8'))
const tiles = manifest.levels.reduce((n, l) => n + Object.keys(l.tiles).length, 0), sea = manifest.levels.reduce((n, l) => n + l.sea.length, 0)
// Street life and its vehicles from the release where it has them (page/street.ts reads their indexes).
if (realm.street && manifest.life && manifest.cars && !streetManifest) for (const kind of ['life', 'cars']) realm.street[kind] = `${dirname(pointer.manifest)}/${kind}/`
// The far model: in the release where it has one (main.ts gives far.ts the pinned manifest), else beside the page as
// sf/far/pack.mjs wrote it.
const farFrom = arg('far-folder', join(VILLAGE, 'sf', 'far', 'release'))
const farApart = realm.far && !manifest.far && existsSync(join(farFrom, 'far.json'))
if (farApart) { cpSync(join(farFrom, 'far.json'), join(out, 'sf', 'far.json')); cpSync(join(farFrom, 'far'), join(out, 'sf', 'far'), { recursive: true }) }
else if (realm.far && !manifest.far) console.log(`  no far model in the release or at ${farFrom}: the realm draws cells all the way`)
// Landmarks by rule (#450, core/src/heroes.rs): where each stands, embedded in the page record and copied beside tiles.
mkdirSync(join(out, 'bay'), { recursive: true })
const heroesRaw = readFileSync(join(root, 'sf/heroes.json'), 'utf8')
writeFileSync(join(out, 'bay/heroes.json'), heroesRaw)
// The road's paint and rails for the whole city (#450, sf/marks.mjs), from the city run's street graphs (the release
// holds the pilot's six), drawn by the march (page/marks.ts). Without them every street but the pilot's kept the bake's
// 50 cm blocks of paint, so a build without them fails.
const GRAPHS = arg('graphs', join(VILLAGE, 'bay', 'sf-450-city', 'packs', 'graph'))
if (!existsSync(GRAPHS)) fail(`no street graphs for the road's marks at ${GRAPHS} (--graphs <the city run's packs/graph>)`)
const marksMade = marksIn(GRAPHS), marks = marksBytes(marksMade)
writeFileSync(join(out, 'bay/marks.bin'), marks)
// The squares they cover alone, embedded in the page record (page/bay.ts) and written beside tiles; marks come later.
const squaresBin = squaresBytes(marksMade)
writeFileSync(join(out, 'bay/marks-squares.bin'), squaresBin)
realm.bay = { heroes: JSON.parse(heroesRaw), marksSquares: Buffer.from(squaresBin).toString('base64') }
console.log(`  road marks: ${said(marks)}`)
const kerbs = kerbsBytes(kerbsIn(GRAPHS))
writeFileSync(join(out, 'bay/kerbs.bin'), kerbs)
console.log(`  surveyed kerbs: ${kerbsSaid(kerbs)}`)
const bridges = bridgesBin()
writeFileSync(join(out, 'bay/bridges.bin'), bridges)
console.log(`  elevated bridges: ${bridgesSaid(bridges)}`)
// The city's junction graph (#704, sf/junctions.mjs), folded from this release's own street graphs: races route their
// rivals and police on it, and the page asks for it only when a race starts. A realm with street life and no graph
// would race alone, so a build without one fails.
if (realm.street) {
  let made
  try { made = junctionsFor(join(out, 'sf', dirname(pointer.manifest))) } catch (e) { fail(`no junction graph for races: ${e.message}`) }
  writeFileSync(join(out, 'bay', JUNCTIONS_FILE), made.bytes)
  realm.street.junctions = JUNCTIONS_FILE
  console.log(`  junction graph: ${made.squares} squares, ${made.bytes.length} bytes${made.folded ? ' (folded now)' : ''}`)
}

// ── Release packs (#82): bundle tiny release objects into VXPK packs under releases/<pin>/packs/ without touching manifest.json ──
if (!noPacks) {
  const relDir = join(out, 'sf', dirname(pointer.manifest))
  const packsDir = join(relDir, 'packs')
  const makePack = (entries) => {
    const dir = {}
    let at = 0
    for (const [name, bytes] of entries) { dir[name] = [at, bytes.length]; at += bytes.length }
    const head = Buffer.from(JSON.stringify(dir)), lead = Buffer.alloc(8)
    lead.write('VXPK', 0, 'latin1'); lead.writeUInt32LE(head.length, 4)
    return Buffer.concat([lead, head, ...entries.map(([, b]) => b)])
  }
  const writePack = (name, paths) => {
    const entries = [...paths].sort().map((p) => [p, readFileSync(join(relDir, p))])
    mkdirSync(packsDir, { recursive: true })
    writeFileSync(join(packsDir, name), makePack(entries))
    return entries.length
  }
  const packsMeta = { dir: 'packs/' }
  let packedFiles = 0, packCount = 0
  // 1. Landing cut: all landing .far tiles in one pack.
  const landingPaths = Object.values(manifest.far?.landing?.tiles ?? {}).map((r) => r.path)
  if (landingPaths.length) {
    packedFiles += writePack('landing.pack', landingPaths); packCount++
    packsMeta.landing = 'packs/landing.pack'
  }
  // 2. Band-0 far tiles: 2 km squares (4x4 tiles of 500 m).
  const far0Sets = new Map()
  for (const [key, recs] of Object.entries(manifest.far?.tiles ?? {})) {
    if (!recs?.[0]) continue
    const [x, z] = key.split('_').map(Number)
    const name = `far0-${Math.floor(x / 4)}_${Math.floor(z / 4)}.pack`
    if (!far0Sets.has(name)) far0Sets.set(name, [])
    far0Sets.get(name).push(recs[0].path)
  }
  if (far0Sets.size) {
    for (const [name, paths] of far0Sets) { packedFiles += writePack(name, paths); packCount++ }
    packsMeta.far0 = 4
  }
  // 3. Cars: index + all vehicle JSONs in one pack.
  if (manifest.cars?.index && manifest.cars?.objects && !streetManifest) {
    const carPaths = [manifest.cars.index.path, ...Object.values(manifest.cars.objects).map((r) => r.path)]
    packedFiles += writePack('cars.pack', carPaths); packCount++
    packsMeta.cars = 'packs/cars.pack'
  }
  // 4. Street life: index + transit in life-meta.pack, and squares in 4 km UTM packs.
  if (manifest.life?.index && manifest.life?.objects && !streetManifest) {
    const metaPaths = [manifest.life.index.path]
    const lifeSets = new Map()
    for (const [key, rec] of Object.entries(manifest.life.objects)) {
      if (key === 'transit') { metaPaths.push(rec.path); continue }
      const [e, n] = key.split('_').map(Number)
      if (!Number.isFinite(e) || !Number.isFinite(n)) continue
      const name = `life-${Math.floor(e / 4)}_${Math.floor(n / 4)}.pack`
      if (!lifeSets.has(name)) lifeSets.set(name, [])
      lifeSets.get(name).push(rec.path)
    }
    packedFiles += writePack('life-meta.pack', metaPaths); packCount++
    packsMeta.lifeMeta = 'packs/life-meta.pack'
    for (const [name, paths] of lifeSets) { packedFiles += writePack(name, paths); packCount++ }
    if (lifeSets.size) packsMeta.life = 4
  }
  // 5. Street names: 4 km UTM packs.
  const nameSets = new Map()
  for (const [sq, rec] of Object.entries(manifest.names ?? {})) {
    const [e, n] = sq.split('_').map(Number)
    if (!Number.isFinite(e) || !Number.isFinite(n)) continue
    const name = `names-${Math.floor(e / 4)}_${Math.floor(n / 4)}.pack`
    if (!nameSets.has(name)) nameSets.set(name, [])
    nameSets.get(name).push(rec.path)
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
const placesMade = buildPlaces()
writeFileSync(join(out, 'bay/places.json'), placesMade.bytes)
console.log(`  neighborhoods: ${placesMade.summary}`)
const mapMade = buildMap({ releaseDir: join(out, 'sf', dirname(pointer.manifest)), graphDir: GRAPHS, extraPlaces: placesMade.mapPlaces })
writeFileSync(join(out, 'bay/map.bin'), mapMade.bytes)
console.log(`  3D map & GPS: ${mapMade.summary}`)
// The loader (page/loading.html): the realm's name and its first view under fog, there from the first byte (just after
// the engine's canvas, which main.ts takes as the page's first). Its pictures are sf/loading.json (sf/loading.mjs),
// each written beside the page under a name of its bytes; the loader asks for the one its window frames, and lays its
// fog from what the page carries of them (their size, sky and skyline) before it comes. Without them its fog lies over
// the sky's colours alone. The page's script is asked for from the head (modulepreload), so that the loader's bytes
// before its tag do not hold its request back on a slow link.
const loadingAt = join(root, 'sf/loading.json'), shots = existsSync(loadingAt) ? JSON.parse(readFileSync(loadingAt, 'utf8')) : null
if (!shots) console.log('  no sf/loading.json: the loader shows no picture (node sf/loading.mjs)')
else if (shots.release !== pointer.release) console.log(`  sf/loading.json was taken from release ${shots.release.slice(0, 12)}, not this build's ${pointer.release.slice(0, 12)}: take it again if the first view changed (node sf/loading.mjs)`)
const escaped = realm.name.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
const pictures = shots && Object.fromEntries(['wide', 'upright'].map((k) => {
  const bytes = Buffer.from(shots[k].picture.slice(shots[k].picture.indexOf(',') + 1), 'base64'), file = `loading-${k}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}.webp`
  put(`sf/${file}`, bytes)
  return [k, { file, size: shots[k].size, sky: shots[k].sky, skyline: shots[k].skyline }]
}))
const loader = readFileSync(join(root, 'page/loading.html'), 'utf8').replaceAll('{{name}}', () => escaped).replace('/*pictures*/null', () => JSON.stringify(pictures))
// The engine's page with the realm's record in it (as the release made it), and its script beside it.
if (!page.includes('<body>\n<canvas></canvas>\n')) fail('page/index.html no longer opens its body with its canvas: change where the loader goes')
put('sf/index.html', page.replace('<title>Village engine</title>', `<title>${realm.name}</title><link rel="icon" href="data:,"><link rel="modulepreload" href="${mainScriptHref}">`).replace('<body>\n<canvas></canvas>\n', () => `<body${eggOverlay ? ' data-egg-media' : ''}>\n<canvas></canvas>\n${loader}\n`).replace('<script type="module" src="/page/main.ts">', `<script type="application/json" id="realm">${JSON.stringify(realm).replace(/</g, '\\u003c')}</script>\n<script type="module" src="${mainScriptHref}">`))

// Only the private build installs media and gives its clips lockers.
const MEMES = eggOverlay ? memes() : []
const EGG_VIDEOS = eggOverlay ? [...landingVideos, 'matrix.m4a', ...MEMES.map((m) => `${m.id}.mp4`)] : []
const lockers = JSON.parse(readFileSync(join(root, 'sf/lockers.json'), 'utf8'))
put('sf/eggs/lockers.json', JSON.stringify(eggOverlay ? lockers : lockers.filter((l) => ['matrix', 'roll', 'lives', 'pdoom'].includes(l.egg))))
put('sf/eggs/memes.json', JSON.stringify(MEMES))
for (const file of EGG_VIDEOS) copyFileSync(join(eggOverlay, file), join(out, 'sf/eggs', file))

// ── Kept living things ──
for (const k of realm.kept ?? []) {
  mkdirSync(dirname(join(out, 'sf', k.file)), { recursive: true })
  const releaseCar = !arg('car', null) ? join(out, 'sf', dirname(pointer.manifest), 'cars', basename(k.file)) : ''
  if (releaseCar && existsSync(releaseCar)) {
    const c = JSON.parse(readFileSync(releaseCar, 'utf8'))
    const fine = (c.looks ?? []).filter((l) => l.per >= 4)
    if (c.heroMesh) {
      const sidecar = c.heroMesh.url
      if (sidecar !== `${c.heroMesh.sha256}.hms` || !/^[a-f0-9]{64}\.hms$/.test(sidecar)) fail(`Invalid hero sidecar for ${k.file}`)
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
        const url = sub?.descriptor?.url
        if (url !== `${sub.descriptor.sha256}.hms` || !/^[a-f0-9]{64}\.hms$/.test(url)) fail(`Invalid hero sub-mesh sidecar for ${k.file}`)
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
      ...(c.detail ? { detail: c.detail } : {}),
      ...(c.heroMesh ? { heroMesh: c.heroMesh, heroCharts: c.heroCharts, mechanical: c.mechanical, heroWheels: c.heroWheels, ...(c.heroSubMeshes ? { heroSubMeshes: c.heroSubMeshes } : {}), ...(c.heroLod1 ? { heroLod1: c.heroLod1, heroLod1Charts: c.heroLod1Charts } : {}), ...(c.heroSurfaceMask ? { heroSurfaceMask: c.heroSurfaceMask } : {}), ...(c.heroCockpit ? { heroCockpit: c.heroCockpit } : {}) } : {}),
      fine,
    }))
    console.log(`  kept ${k.file}: from release cars/${basename(k.file)} (${c.name}, ${fine.length} fine looks${c.detail ? ', detail atlas' : ''})`)
  } else {
    const kept = spawnSync(process.execPath, [join(root, 'sf/kept.mjs'), arg('car', join(SHELF, '1cb43f52cfc96e74e974e0a7.json')), join(out, 'sf', k.file), '--name', 'Marconi 3'], { encoding: 'utf8' })
    if (kept.status !== 0) fail(kept.stderr)
  }
}

// ── The shelf (#526, page/maker.ts): what came with the engine (make/kept), made in the page from its cells with no
// model where the realm's rules let a visitor make things. An index the word rule reads (make/meant.mjs), and a file a
// thing, fetched only once the bar is used. Not the asker's own shelf on this machine (~/.village/engine/library):
// what came with the engine only. Each is kept as cells (`made`): a page runs no program, so one without is no use.
// What a thing is called is what it is (a market stall, a saloon car): a make's name is a trademark, and a shelf for
// visitors names none (sf/kept.mjs).
if (realm.rules?.making) {
  const { library } = await import('../make/library.mjs')
  const entries = await library(join(out, '.no-shelf'), [join(root, 'make', 'kept')]).all()
  const index = []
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

// ── Street life (#450, page/street.ts) not in the release: each square's graph (sf/life.py) and the kept vehicles (sf/cars.mjs) ──
if (realm.street && !(manifest.life && manifest.cars) && !streetManifest) {
  cpSync(join(root, 'sf/pilot-life'), join(out, 'sf', realm.street.life), { recursive: true })
  const cars = spawnSync(process.execPath, [join(root, 'sf/cars.mjs'), join(out, 'sf', realm.street.cars)], { encoding: 'utf8' })
  if (cars.status !== 0) fail(cars.stderr)
  console.log(cars.stdout.trimEnd())
}

// ── Whose data it is: shown on the page by bay.ts from the manifest, and written beside it ──
put('sf/CREDITS.txt', [
  ...releaseCredits(pointer.release, manifest.credits),
  ...(manifest.attribution?.path === 'attribution.txt' ? [readFileSync(join(out, 'sf', dirname(pointer.manifest), 'attribution.txt'), 'utf8')] : []),
  ...(farApart ? [`The far model (sf/far.json, far/): ${JSON.parse(readFileSync(join(farFrom, 'far.json'), 'utf8')).credit}.`] : []),
  ...(EGG_VIDEOS.length ? ['', 'The eggs\' videos and music (sf/eggs/), used as parody on the owner\'s ruling, for these eggs only: "Never Gonna Give You Up", Rick Astley (1987), Stock Aitken Waterman, RCA Records / Sony Music, video by Simon West; "Bad Apple!! feat. nomico", Alstroemeria Records (Masayoshi Minoshima, after ZUN), shadow-art PV by Anira; music from the soundtrack of "The Matrix" (1999, the Wachowskis, Warner Bros.), as WMG / The Orchard Music. The meme clips, each as its uploader posted it on YouTube, its rights its makers\': ' + MEMES.filter((m) => EGG_VIDEOS.includes(`${m.id}.mp4`)).map((m) => `"${m.source}" (${m.by}, youtu.be/${m.youtube})`).join('; ') + '.'] : []),
  '',
  'Ground, buildings and trees in the baked squares: public domain (DataSF: PDDL). Planet tiles: ODbL 1.0, a derived database under the same licence; terrain: https://mapterhorn.com/attribution. Street colours from Mapillary: CC BY-SA 4.0. Neighborhood places & plazas: Overture Maps Foundation (CDLA-Permissive-2.0), OpenStreetMap contributors (ODbL 1.0), and DataSF Recreation & Parks (PDDL 1.0).',
  '',
].join('\n'))

// ── --fast: no Brotli, and what was linked counted apart ──
if (fast) {
  let own = 0, ownBytes = 0, linked = 0
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = join(dir, e.name)
      if (e.isSymbolicLink()) { linked++; continue }
      if (e.isDirectory()) walk(at)
      else { own++; ownBytes += lstatSync(at).size }
    }
  }
  walk(out)
  console.log(`${relative(process.cwd(), out)} (--fast, not for release): ${esbuild ? `${bundleCount} bundled chunks (from ${modules.size} modules)` : `${modules.size} modules`}, ${own} files written (${(ownBytes / 1048576).toFixed(1)} MB), ${linked} release folders linked, no Brotli`)
  console.log(`  release ${pointer.release.slice(0, 12)}${pointer.release === pinned.release ? ' (the pin)' : ''}: ${tiles} tiles, ${sea} sea keys, ${Object.keys(manifest.names).length} names`)
  console.log(`  open sf/index.html from any host of plain files (node player/serve.mjs --dir ${relative(root, out)})`)
  process.exit(0)
}

// ── Brotli beside every file a host sends ──
// Tiles are immutable by their hash, so each is compressed once on this machine and kept by it (quality 11 takes
// about 0.4 s a tile; parallel workers keep a full-city cold cache build to a few minutes).
const CACHE = join(VILLAGE, 'sf', 'br')
mkdirSync(CACHE, { recursive: true })
// --br-only releases/,bay/ writes Brotli only for files under those folders (paths as the host serves them, sf/ dropped):
// a deploy keeps no other .br (deploy/assemble.mjs drops them), so compressing the rest is wasted work.
const brOnly = arg('br-only', null)?.split(',').filter(Boolean)
const wantsBr = (f) => !brOnly || brOnly.some((prefix) => relative(out, f).split(sep).join('/').replace(/^sf\//, '').startsWith(prefix))
const allFiles = files(out).filter((f) => !f.endsWith('.br') && wantsBr(f))
const uncached = []
const entries = []
for (const file of allFiles) {
  const body = readFileSync(file), sum = createHash('sha256').update(body).update(`q${quality}`).digest('hex'), cached = join(CACHE, `${sum}.br`)
  const media = /\.(mp4|m4a)$/.test(file)
  entries.push({ file, size: body.length, cached, media })
  if (!media && !existsSync(cached)) uncached.push({ file, cached })
}
// Deduplicate identical bodies across files before compressing in parallel.
const uniqueUncached = [...new Map(uncached.map((u) => [u.cached, u])).values()]
if (uniqueUncached.length >= 4) {
  const nWorkers = Math.min(8, Math.max(1, availableParallelism() - 1), uniqueUncached.length)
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
  await new Promise((resolveDone, rejectDone) => {
    const pool = []
    let failed = false
    const finish = (err) => {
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
      w.on('message', (msg) => {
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
let raw = 0, br = 0, code = 0, codeBr = 0, compressed = uniqueUncached.length
for (const { file, size, cached, media } of entries) {
  const brSize = !media && existsSync(cached) ? statSync(cached).size : size
  // Worth it only where it is smaller, and never for video or music (H.264 and AAC are squeezed already; the eggs').
  if (!media && brSize < size) cloneFile(cached, `${file}.br`)
  const sent = media ? size : Math.min(brSize, size)
  raw += size; br += sent
  if (!relative(out, file).startsWith(join('sf', 'releases'))) { code += size; codeBr += sent }
}

const mb = (n) => `${(n / 1048576).toFixed(1)} MB`
console.log(`${relative(process.cwd(), out)}: ${esbuild ? `${bundleCount} bundled chunks (from ${modules.size} modules)` : `${modules.size} modules`}, ${mb(raw)} in all, ${mb(br)} as Brotli (${compressed} compressed now)`)
console.log(`  page, code and kept things: ${mb(code)} (${mb(codeBr)} brotli)`)
console.log(`  release ${pointer.release.slice(0, 12)}${pointer.release === pinned.release ? ' (the pin)' : ''}: ${tiles} tiles, ${sea} sea keys, ${Object.keys(manifest.names).length} names, ${Object.keys(manifest.graph ?? {}).length} graphs, ${Object.keys(manifest.far?.tiles ?? {}).length} far keys; ${mb(raw - code)} (${mb(br - codeBr)} brotli)`)
console.log(`  open sf/index.html from any host of plain files (node player/serve.mjs --dir ${relative(root, out)})`)
