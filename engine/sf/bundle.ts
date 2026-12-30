// The engine's page as content-hashed bundles (#82), shared by the realm's static folder (sf/build.ts) and the hosted
// Car Podium (podium/build.mjs): page/main.ts and the modules it starts by address (its workers, the AudioWorklet, the
// kit's fonts), each `new URL('<relative>', import.meta.url)` rewritten to its bundled file, under `<out>/assets/`.
// `extra` adds entries of the caller's own (the podium's page, which the realm never ships), split against the same
// chunks as main. `landing` adds zahynailo.dev's live view (#2288, places/sf/landing/view.ts), bundled apart from the
// realm's page: nothing of the game is in it.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { assembleGameCss } from '../kit/tools/css.mjs'
import { LENGTHS } from './lengths.ts'
import type { BuildOptions, Metafile, OutputFile, Plugin, TransformOptions } from 'esbuild'

/** What a build gives back: its files where it did not write them itself, and what is in them where that was asked for. */
interface Built { outputFiles?: OutputFile[] | undefined; metafile?: Metafile | undefined }
/** What of esbuild the bundles use. A test gives one of its own, which may have no `transform`. */
export interface Esbuild {
  build(options: BuildOptions): Promise<Built>
  transform?(css: string, options: TransformOptions): Promise<{ code: string }>
}
/** Ends the build, saying why. */
export type Fail = (why: string) => never

/** What createAssetPlugin reads and fills: `tokenForPath` is what stands for each file named by address; the sets are told of addresses that are no entry and of Node's own modules. */
export interface AssetPluginOptions { root: string; tokenForPath: Record<string, string>; unmapped: Set<string>; nodeImports: Set<string> }

/** What bundlePage is told. `extra` is the caller's own entries by name; without `esbuild` the installed one is used. */
export interface PageBundleOptions {
  root: string
  out: string
  esbuild?: Esbuild
  extra?: Record<string, string>
  landing?: boolean
  fail: Fail
}
/** The landing's two modules, by their file names under assets/: the view, and what may be found in it. */
export interface LandingScripts { view: string; extras: string }
/** The page's bundle. The href is relative to `<out>/<any one folder>/`, the rest are names under assets/. */
export interface PageBundle {
  mainScriptHref: string
  coreAsset: string
  /** The chunks `main` imports at once. */
  mainChunks: string[]
  bundleCount: number
  moduleCount: number
  /** Each entry's file, by the entry's name. */
  entryFiles: Record<string, string>
  landingScript: LandingScripts | null
}
/** What the landing's bundle takes from the page's. */
interface LandingBundleOptions {
  root: string
  out: string
  esbuild: Esbuild
  assetPlugin: Plugin
  entries: Record<string, string>
  entryFiles: Record<string, string>
  fail: Fail
}

/**
 * Rehashes a map of `filename -> jsText` chunks to a fixed point over the chunk import graph.
 * Tarjan's SCC emits components in reverse topological order (leaves first, importers after), so:
 * - Acyclic chunks have every dependency rewritten to its final filename BEFORE hashing, making their
 *   filename hash equal `sha256(finalBytes).slice(0, 8)`.
 * - Cyclic SCCs rewrite all external dependencies first, compute a combined SCC digest over canonicalized
 *   intra-SCC members, derive deterministic member hashes from `(canonicalText, sccDigest)`, and then
 *   rewrite intra-SCC references to those final names.
 */
export function rehashChunks(files: Map<string, string>): { renames: Map<string, string>; contents: Map<string, string> } {
  const names = [...files.keys()].sort()
  // (Below, every name has its text and its edges here, and an index and a low from its visit on.)
  const texts = new Map(names.map((n): [string, string] => [n, files.get(n)!]))
  const deps = new Map<string, string[]>()
  for (const u of names) {
    const body = texts.get(u)!
    const edges: string[] = []
    for (const v of names) {
      if (body.includes(v)) edges.push(v)
    }
    deps.set(u, edges)
  }

  // Tarjan's strongly connected components (emitted in reverse topological order: dependencies before dependents).
  let nextIndex = 0
  const index = new Map<string, number>(), low = new Map<string, number>(), onStack = new Set<string>(), stack: string[] = [], sccs: string[][] = []
  const strongConnect = (v: string) => {
    index.set(v, nextIndex)
    low.set(v, nextIndex++)
    stack.push(v)
    onStack.add(v)
    for (const w of deps.get(v)!) {
      if (!index.has(w)) {
        strongConnect(w)
        low.set(v, Math.min(low.get(v)!, low.get(w)!))
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, index.get(w)!))
      }
    }
    if (low.get(v) === index.get(v)) {
      const comp: string[] = []
      let w: string
      do {
        w = stack.pop()! // (`v` is on it still.)
        onStack.delete(w)
        comp.push(w)
      } while (w !== v)
      sccs.push(comp)
    }
  }
  for (const u of names) if (!index.has(u)) strongConnect(u)

  const renames = new Map<string, string>()
  const stemOf = (file: string) => /^(.+)-([A-Za-z0-9]{8})\.js$/.exec(file)?.[1] ?? null

  for (const comp of sccs) {
    comp.sort()
    const inComp = new Set(comp)
    // 1. Rewrite all external dependencies (already finalized in earlier SCCs).
    for (const u of comp) {
      let text = texts.get(u)!
      for (const v of deps.get(u)!) {
        if (inComp.has(v)) continue
        const nextV = renames.get(v)
        if (nextV && nextV !== v) text = text.replaceAll(v, nextV)
      }
      texts.set(u, text)
    }

    const isCyclic = comp.length > 1 || deps.get(comp[0])!.includes(comp[0])
    if (!isCyclic) {
      const u = comp[0]
      const stem = stemOf(u)
      if (stem) {
        const nextHash = createHash('sha256').update(texts.get(u)!).digest('hex').slice(0, 8)
        renames.set(u, `${stem}-${nextHash}.js`)
      } else {
        renames.set(u, u)
      }
      continue
    }

    // 2. Cyclic SCC: canonicalize intra-SCC references so hashes depend only on code + finalized external deps.
    const canonical = new Map<string, string>()
    const sccHasher = createHash('sha256')
    for (const u of comp) {
      let canon = texts.get(u)!
      for (let i = 0; i < comp.length; i++) canon = canon.replaceAll(comp[i], `__VW_SCC_${i}__`)
      canonical.set(u, canon)
      sccHasher.update(stemOf(u) ?? u).update('\0').update(canon).update('\0')
    }
    const sccDigest = sccHasher.digest('hex')
    for (const u of comp) {
      const stem = stemOf(u)
      if (stem) {
        const nextHash = createHash('sha256').update(canonical.get(u)!).update('\0').update(sccDigest).digest('hex').slice(0, 8)
        renames.set(u, `${stem}-${nextHash}.js`)
      } else {
        renames.set(u, u)
      }
    }
    // 3. Rewrite intra-SCC references to their final names.
    for (const u of comp) {
      let text = texts.get(u)!
      for (const v of comp) {
        const nextV = renames.get(v)
        if (nextV && nextV !== v) text = text.replaceAll(v, nextV)
      }
      texts.set(u, text)
    }
  }

  const contents = new Map<string, string>()
  for (const u of names) contents.set(renames.get(u) ?? u, texts.get(u)!)
  return { renames, contents }
}

/**
 * Unified esbuild asset/worker plugin:
 * - Guards against static top-level `node:*` imports in `.mjs` and `.ts` files reachable by the browser.
 * - Rewrites `new URL('<relative>', import.meta.url)` asset/worker/kit references and `typeface.ts` font paths
 *   to deterministic tokens resolved against esbuild's metafile before fixed-point chunk rehashing.
 * - Uses esbuild's native TypeScript loader directly (no redundant Node `stripTypeScriptTypes` pass).
 */
export function createAssetPlugin({ root, tokenForPath, unmapped, nodeImports }: AssetPluginOptions): Plugin {
  return {
    name: 'vw-assets',
    setup(build) {
      build.onResolve({ filter: /^node:/ }, (a) => {
        if (a.kind === 'import-statement' && /\.(mjs|ts)$/.test(a.importer)) {
          const relImporter = relative(root, a.importer).split(sep).join('/')
          nodeImports.add(`${relImporter} -> ${a.path}`)
        }
        return { path: a.path, external: true }
      })
      build.onLoad({ filter: /\.(ts|js|mjs)$/ }, (a) => {
        let text = readFileSync(a.path, 'utf8')
        const fromDir = dirname(a.path)
        const relSelf = relative(root, a.path).split(sep).join('/')
        // Rewrite explicit `new URL('<relative>', import.meta.url)` asset/worker/kit references.
        text = text.replace(/(new URL\(\s*['"`])(\.{1,2}\/[^'"`?$]+?\.(?:ts|js|mjs|wasm|css|json))(?=['"`$])/g, (match: string, lead: string, relPath: string) => {
          const resolved = relative(root, resolve(fromDir, relPath)).split(sep).join('/')
          const mapped = tokenForPath[resolved] ?? tokenForPath[resolved.replace(/m?js$/, 'ts')]
          // A module started by address that is not an entry would ship as a 404 (a worker that never starts).
          if (!mapped && /\.(?:ts|mjs)$/.test(relPath)) unmapped.add(`${relSelf} -> ${resolved}`)
          return mapped ? `${lead}${mapped}` : match
        })
        // Rewrite typeface.ts dynamic font glyph table addresses.
        if (relSelf === 'page/typeface.ts') {
          text = text.replace(/(at:\s*['"])(\.\.\/kit\/src\/core\/fonts\/[^'"]+\.(?:js|ts))(['"])/g, (match: string, lead: string, relPath: string, tail: string) => {
            const resolved = relative(root, resolve(fromDir, relPath)).split(sep).join('/')
            const mapped = tokenForPath[resolved] ?? tokenForPath[resolved.replace(/js$/, 'ts')]
            return mapped ? `${lead}${mapped}${tail}` : match
          })
        }
        return { contents: text, loader: a.path.endsWith('.ts') ? 'ts' : 'js' }
      })
    },
  }
}

/**
 * Collects built `.js` chunk text from esbuild's in-memory `outputFiles` (when `write: false`),
 * falling back to reading from `fallbackDir` for test stubs that write directly to disk.
 */
function readBuiltJs(built: Built, fallbackDir: string): { files: Map<string, string>; fromDisk: boolean } {
  const files = new Map<string, string>()
  if (Array.isArray(built.outputFiles)) {
    for (const f of built.outputFiles) {
      const name = basename(f.path)
      if (!name.endsWith('.js')) continue
      files.set(name, f.text ?? Buffer.from(f.contents).toString('utf8'))
    }
    return { files, fromDisk: false }
  }
  const names = built.metafile?.outputs
    ? Object.keys(built.metafile.outputs).map((p) => basename(p)).filter((f) => f.endsWith('.js'))
    : readdirSync(fallbackDir).filter((f) => f.endsWith('.js'))
  for (const name of names) files.set(name, readFileSync(join(fallbackDir, name), 'utf8'))
  return { files, fromDisk: true }
}

/** Bundles the page in `root` (the engine's folder) into `<out>/assets/`, with the files it asks for by address. */
export async function bundlePage({ root, out, esbuild, extra = {}, landing = false, fail }: PageBundleOptions): Promise<PageBundle> {
  esbuild ??= await import('esbuild')
  const put = (path: string, body: string | Uint8Array) => { mkdirSync(dirname(join(out, path)), { recursive: true }); writeFileSync(join(out, path), body) }
  const rawSheet = assembleGameCss(join(root, 'kit'))
  const sheet = typeof esbuild.transform === 'function'
    ? (await esbuild.transform(rawSheet, { loader: 'css', minify: true })).code
    : rawSheet
  const coreBytes = readFileSync(join(root, 'page/core.wasm'))
  const coreHash = createHash('sha256').update(coreBytes).digest('hex').slice(0, 8)
  const coreAsset = `core-${coreHash}.wasm`
  put(`assets/${coreAsset}`, coreBytes)
  // The kit resolves the two switch strokes relative to its bundled module.
  for (const file of ['press.wav', 'release.wav', 'LICENSE']) put(`assets/audio/${file}`, readFileSync(join(root, 'kit/src/core/audio', file)))
  // The Brotli decoder (#1113) also reconstructs FAR1 delta tiles (#1626) on browsers with native Brotli.
  const brotliBytes = readFileSync(join(root, 'page/brotli.wasm'))
  const brotliAsset = `brotli-${createHash('sha256').update(brotliBytes).digest('hex').slice(0, 8)}.wasm`
  put(`assets/${brotliAsset}`, brotliBytes)
  // The driven car's engine, simulated in the audio thread (#2503): downloaded when a car that has one is driven.
  const engineSoundBytes = readFileSync(join(root, 'page/engine-sound.wasm'))
  const engineSoundAsset = `engine-sound-${createHash('sha256').update(engineSoundBytes).digest('hex').slice(0, 8)}.wasm`
  put(`assets/${engineSoundAsset}`, engineSoundBytes)

  const sheetHash = createHash('sha256').update(sheet).digest('hex').slice(0, 8)
  const sheetAsset = `voxelmorphism-${sheetHash}.css`
  put(`kit/${sheetAsset}`, sheet)
  for (const [, font] of sheet.matchAll(/url\(["']?(fonts\/[^"')]+)/g)) {
    mkdirSync(dirname(join(out, 'kit', font)), { recursive: true })
    copyFileSync(join(root, 'kit', font), join(out, 'kit', font))
    const ofl = join('kit', dirname(font), 'OFL.txt')
    if (existsSync(join(root, ofl))) copyFileSync(join(root, ofl), join(out, ofl))
  }

  // Extracted page stylesheets (#1500): minified and content-hashed under assets/, wired into `tokenForPath`
  // so `new URL('./<name>.css', import.meta.url)` resolves to the hashed immutable asset in bundled builds.
  const pageCssTokens: Record<string, string> = {}
  const pageCssFiles = [
    ['page/minimap/minimap.css', 'minimap'],
    ['page/play-hud/play-hud.css', 'play-hud'],
    ['page/realm-ui/realm-ui.css', 'realm-ui'],
  ]
  for (const [relCss, stem] of pageCssFiles) {
    const absCss = join(root, relCss)
    if (!existsSync(absCss)) continue
    const rawCss = readFileSync(absCss, 'utf8')
    const minCss = typeof esbuild.transform === 'function'
      ? (await esbuild.transform(rawCss, { loader: 'css', minify: true })).code
      : rawCss
    const cssHash = createHash('sha256').update(minCss).digest('hex').slice(0, 8)
    const cssAsset = `${stem}-${cssHash}.css`
    put(`assets/${cssAsset}`, minCss)
    pageCssTokens[relCss] = `./${cssAsset}`
  }

  // AudioWorklet (sound/dsp.ts) is built as a single self-contained ES module for cross-browser addModule compatibility.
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
  })
  const dspBytes = Buffer.from(dspBuilt.outputFiles![0].contents) // (Not written, so given back: one entry, one file.)
  const dspAsset = `dsp-${createHash('sha256').update(dspBytes).digest('hex').slice(0, 8)}.js`
  put(`assets/${dspAsset}`, dspBytes)

  const entries: Record<string, string> = {
    main: '../games/voxels-world/places/sf/client.ts',
    worker: 'page/worker.ts',
    'paged-worker': 'page/paged-worker.ts',
    mover: 'page/mover.ts',
    streetfaces: 'page/streetfaces.ts',
    'junction-maker': 'page/junction-maker.ts',
    'far-unpack': 'page/far-unpack.ts',
    'sign-words': 'page/sign-words.ts',
    'bay-cook': 'page/bay-cook.ts',
    'brotli-worker': 'page/brotli-worker.ts',
    'sculpted-car-worker': 'page/sculpted-car-worker.ts',
    'mip-pictures-worker': 'page/mip-pictures-worker.ts',
    'stored-bytes-worker': 'page/stored-bytes-worker.ts',
    'music-worker': 'page/sound/music/worker.ts',
    kit: 'kit/src/index.js',
    'fonts-index': 'kit/src/core/fonts/index.js',
    'fonts-zakon': 'kit/src/core/fonts/zakon.js',
    'fonts-zakon-text': 'kit/src/core/fonts/zakon-text.js',
    'fonts-block': 'kit/src/core/fonts/block.js',
    'fonts-sign': 'kit/src/core/fonts/sign.js',
    ...extra,
  }
  // An entry renamed to TypeScript (#2877) is bundled from its new name.
  for (const [name, path] of Object.entries(entries)) if (!existsSync(join(root, path)) && existsSync(join(root, path.replace(/m?js$/, 'ts')))) entries[name] = path.replace(/m?js$/, 'ts')
  const tokenForPath = {
    'page/core.wasm': `./${coreAsset}`,
    'page/brotli.wasm': `./${brotliAsset}`,
    'page/engine-sound.wasm': `./${engineSoundAsset}`,
    'kit/voxelmorphism.css': `../kit/${sheetAsset}`,
    'page/sound/dsp.ts': `./${dspAsset}`,
    'page/sound/ai/manifest.json': '../page/sound/ai/manifest.json',
    ...pageCssTokens,
    ...Object.fromEntries(Object.entries(entries).map(([key, src]) => [src, `__VW_ASSET_${key}__`])),
  }
  const unmapped = new Set<string>()
  const nodeImports = new Set<string>()
  const assetPlugin = createAssetPlugin({ root, tokenForPath, unmapped, nodeImports })
  const assetDir = join(out, 'assets')
  const built = await esbuild.build({
    absWorkingDir: root,
    entryPoints: entries,
    outdir: assetDir,
    bundle: true,
    splitting: true,
    format: 'esm',
    // (`--names`: functions keep their names, for reading a CPU profile. Some 15% more bytes.)
    ...(process.argv.includes('--names') ? { minifyWhitespace: true, minifySyntax: true } : { minify: true }),
    target: 'es2022',
    platform: 'browser',
    metafile: true,
    write: false,
    entryNames: '[name]-[hash]',
    chunkNames: 'c-[name]-[hash]',
    ...LENGTHS,
    plugins: [assetPlugin],
  })
  if (nodeImports.size) fail(`browser-reachable .mjs modules import Node at their top: ${[...nodeImports].join(', ')}`)
  if (unmapped.size) fail(`modules started by \`new URL(..., import.meta.url)\` that are not bundle entries (add them to sf/bundle.ts's entries): ${[...unmapped].join(', ')}`)
  const resolvedTargets: Record<string, string> = {}
  // (The metafile was asked for, here and in bundleLanding.)
  for (const [outPath, info] of Object.entries(built.metafile!.outputs)) {
    if (!info.entryPoint) continue
    const entrySrc = info.entryPoint.split(sep).join('/')
    const key = Object.entries(entries).find(([, src]) => src === entrySrc)?.[0]
    if (key) resolvedTargets[`__VW_ASSET_${key}__`] = `./${basename(outPath)}`
  }
  const { files: rawChunks, fromDisk } = readBuiltJs(built, assetDir)
  const chunkTexts = new Map<string, string>()
  for (const [file, rawText] of rawChunks) {
    let text = rawText
    for (const [token, target] of Object.entries(resolvedTargets)) {
      if (text.includes(token)) text = text.replaceAll(token, target)
    }
    if (text.includes('__VW_ASSET_')) fail(`unresolved asset token in assets/${file}`)
    chunkTexts.set(file, text)
  }
  // SF alone has an offline entry. Select the installed city before local.ts reads the
  // inline realm. Keep the junction worker synchronous so it never loses its first message.
  const offline = resolvedTargets.__VW_ASSET_offline__
  if (offline) {
    const router = resolvedTargets['__VW_ASSET_junction-maker__'].slice(2)
    chunkTexts.set(router, `import{installJunctionReader}from"${offline}";installJunctionReader();\n` + chunkTexts.get(router))
    // A friend's link (#2386, page/local.ts `JOIN`) has its card first: a tenth of the game's bytes, ahead of the rest.
    // Not where the realm's rules join nothing (local.ts `Rules.lobbies`): such an address is any other there.
    const join = resolvedTargets.__VW_ASSET_join__
    const first = join ? `let l;try{l=JSON.parse(document.getElementById("realm").textContent).rules.lobbies}catch{}if(l&&(/^\\/[a-z]+-[a-z]+-[a-z]+\\/?$/i.test(location.pathname)||/[?&]join=/.test(location.search)))await import("${join}").catch(()=>{});` : ''
    chunkTexts.set('main-00000000.js', `import{openInstalledCity}from"${offline}";await openInstalledCity();${first}await import("${resolvedTargets.__VW_ASSET_main__}");`)
  }
  // Rehash chunks in reverse topological order (with SCC cycle handling) so rewritten importers always get fresh immutable hashes.
  const { renames, contents } = rehashChunks(chunkTexts)
  mkdirSync(assetDir, { recursive: true })
  if (fromDisk) {
    for (const oldName of chunkTexts.keys()) rmSync(join(assetDir, oldName), { force: true })
  }
  for (const [newName, text] of contents) writeFileSync(join(assetDir, newName), text)
  const entryFiles: Record<string, string> = {}
  for (const [token, target] of Object.entries(resolvedTargets)) {
    const file = target.replace(/^\.\//, '')
    entryFiles[token.slice('__VW_ASSET_'.length, -2)] = renames.get(file) ?? file
  }
  // Collect static ES module chunks imported synchronously by `main` so sf/build.ts can emit
  // <link rel="modulepreload"> in <head> and eliminate the serial main.js -> chunk waterfall.
  const mainChunks: string[] = []
  const byFile = new Map(Object.entries(built.metafile!.outputs).map(([outPath, info]) => [basename(outPath), info]))
  const mainOld = resolvedTargets.__VW_ASSET_main__?.replace(/^\.\//, '')
  if (mainOld) {
    const seen = new Set([mainOld]), todo = [mainOld]
    while (todo.length) {
      const cur = todo.pop()!
      const info = byFile.get(cur)
      for (const imp of info?.imports ?? []) {
        if (imp.kind !== 'import-statement' || imp.external) continue
        const dep = basename(imp.path)
        if (seen.has(dep) || !dep.endsWith('.js')) continue
        seen.add(dep)
        todo.push(dep)
        mainChunks.push(renames.get(dep) ?? dep)
      }
    }
    mainChunks.sort()
  }
  const landingScript = landing ? await bundleLanding({ root, out, esbuild, assetPlugin, entries, entryFiles, fail }) : null
  if (nodeImports.size) fail(`browser-reachable .mjs modules import Node at their top: ${[...nodeImports].join(', ')}`)
  if (unmapped.size) fail(`modules started by \`new URL(..., import.meta.url)\` that are not bundle entries (add them to sf/bundle.ts's entries): ${[...unmapped].join(', ')}`)
  const jsFiles = readdirSync(assetDir).filter((f) => f.endsWith('.js'))
  const moduleCount = Object.keys(built.metafile?.inputs ?? {}).length
  const start = offline ? renames.get('main-00000000.js') : entryFiles.main
  return { mainScriptHref: `../assets/${start}`, coreAsset, mainChunks, bundleCount: jsFiles.length, moduleCount, entryFiles, landingScript }
}

/**
 * The landing's bundle (#2288, sf/landing.ts): zahynailo.dev's live view (places/sf/landing/view.ts), a module that
 * imports what the picture needs and nothing of the game. Built apart (its own chunks, hashed as the realm's are) into
 * assets/, with workers of its own (below); anything else it names by address is the realm's file (`entryFiles`). Returns the file names of the two modules the page asks for: the view, and what may be found in it (extras.ts).
 */
async function bundleLanding({ root, out, esbuild, assetPlugin, entries, entryFiles, fail }: LandingBundleOptions): Promise<LandingScripts> {
  const assetDir = join(out, 'assets'), apart = join(out, '.landing-build')
  const landingBuilt = await esbuild.build({
    absWorkingDir: root,
    entryPoints: { view: '../games/voxels-world/places/sf/landing/view.ts', extras: '../games/voxels-world/places/sf/landing/extras.ts' },
    outdir: apart,
    bundle: true,
    splitting: true,
    format: 'esm',
    minify: true,
    target: 'es2022',
    platform: 'browser',
    metafile: true,
    write: false,
    entryNames: '[name]-[hash]',
    // Named apart from the realm's chunks (`c-`): a chunk's name is hashed before the names it holds are, so the two
    // builds' chunks of one name can differ.
    chunkNames: 'l-[name]-[hash]',
    ...LENGTHS,
    plugins: [assetPlugin],
  })
  const workers = await landingWorkers({ root, assetDir, esbuild, assetPlugin, entries, fail })
  const realmNamed = Object.fromEntries(Object.entries({ ...entryFiles, ...workers }).map(([key, file]) => [`__VW_ASSET_${key}__`, `./${file}`]))
  const { files: rawLanding, fromDisk } = readBuiltJs(landingBuilt, apart)
  const landingTexts = new Map<string, string>()
  for (const [file, rawText] of rawLanding) {
    let text = rawText
    for (const [token, target] of Object.entries(realmNamed)) text = text.replaceAll(token, target)
    if (text.includes('__VW_ASSET_')) fail(`unresolved asset token in the landing's ${file}`)
    landingTexts.set(file, text)
  }
  const { renames: landingRenames, contents: landingContents } = rehashChunks(landingTexts)
  const entry = (name: string) => {
    // (Both names are entries above, and every entry has its file.)
    const file = basename(Object.keys(landingBuilt.metafile!.outputs).find((o) => landingBuilt.metafile!.outputs[o].entryPoint === `../games/voxels-world/places/sf/landing/${name}.ts`)!)
    return landingRenames.get(file) ?? file
  }
  for (const [newName, text] of landingContents) {
    const to = join(assetDir, newName)
    if (existsSync(to)) fail(`the landing's ${basename(to)} is named as a file of the realm's`)
    writeFileSync(to, text)
  }
  if (fromDisk) rmSync(apart, { recursive: true, force: true })
  return { view: entry('view'), extras: entry('extras') }
}

/** The workers the landing's view starts. */
const LANDING_WORKERS = ['brotli-worker', 'stored-bytes-worker', 'far-unpack', 'bay-cook', 'paged-worker', 'worker']

/**
 * The landing's workers, each one file. The realm's are split so that a dozen of them share their code; the view starts
 * six makers at once, and every one of them asked for the same seventeen files, two and three deep (#2288).
 * Returns their file names by entry.
 */
async function landingWorkers({ root, assetDir, esbuild, assetPlugin, entries, fail }: Omit<LandingBundleOptions, 'out' | 'entryFiles'> & { assetDir: string }): Promise<Record<string, string>> {
  const made: Record<string, string> = {}
  // (In this order: a worker names only those before it.)
  for (const key of LANDING_WORKERS) {
    const built = await esbuild.build({
      absWorkingDir: root, entryPoints: [entries[key]], bundle: true, splitting: false, format: 'esm', minify: true, target: 'es2022', platform: 'browser',
      write: false, outdir: join(assetDir, '.w'), ...LENGTHS, plugins: [assetPlugin],
    })
    let text = built.outputFiles![0].text // (Not written, so given back: one entry, one file.)
    for (const [k, file] of Object.entries(made)) text = text.replaceAll(`__VW_ASSET_${k}__`, `./${file}`)
    if (text.includes('__VW_ASSET_')) fail(`the landing's ${key} starts a worker sf/bundle.ts LANDING_WORKERS does not list before it`)
    const file = `w-${key}-${createHash('sha256').update(text).digest('hex').slice(0, 8)}.js`
    writeFileSync(join(assetDir, file), text)
    made[key] = file
  }
  return made
}
