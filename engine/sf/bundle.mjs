// The engine's page as content-hashed bundles (#82), shared by the realm's static folder (sf/build.mjs) and the hosted
// Car Podium (podium/build.mjs): page/main.ts and the modules it starts by address (its workers, the AudioWorklet, the
// kit's fonts), each `new URL('<relative>', import.meta.url)` rewritten to its bundled file, under `<out>/assets/`.
// `extra` adds entries of the caller's own (the podium's page, which the realm never ships), split against the same
// chunks as main. `landing` adds zahynailo.dev's landing (#708, page/landing.ts): the same page bundled apart with
// `globalThis.VW_LANDING` true, so the game's modules fold out of it; every other bundle has it false.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

/**
 * @param {{ root: string, out: string, esbuild: any, extra?: Record<string, string>, landing?: boolean, fail: (why: string) => never }} o
 * @returns {Promise<{ mainScriptHref: string, coreAsset: string, mainChunks: string[], bundleCount: number, entryFiles: Record<string, string>, landingScript: string | null }>} hrefs relative to `<out>/<any one folder>/`; `landingScript` is the landing's entry under assets/
 */
export async function bundlePage({ root, out, esbuild, extra = {}, landing = false, fail }) {
  const put = (path, body) => { mkdirSync(dirname(join(out, path)), { recursive: true }); writeFileSync(join(out, path), body) }
  const sheet = readFileSync(join(root, 'kit/voxelmorphism.css'), 'utf8')
  const coreBytes = readFileSync(join(root, 'page/core.wasm'))
  const coreHash = createHash('sha256').update(coreBytes).digest('hex').slice(0, 8)
  const coreAsset = `core-${coreHash}.wasm`
  put(`assets/${coreAsset}`, coreBytes)
  // The kit resolves the two switch strokes relative to its bundled module.
  for (const file of ['press.wav', 'release.wav', 'LICENSE']) put(`assets/audio/${file}`, readFileSync(join(root, 'kit/src/core/audio', file)))
  // The Brotli decoder (#1113, page/brotli.ts): fetched only where the browser has no DecompressionStream('brotli').
  const brotliBytes = readFileSync(join(root, 'page/brotli.wasm'))
  const brotliAsset = `brotli-${createHash('sha256').update(brotliBytes).digest('hex').slice(0, 8)}.wasm`
  put(`assets/${brotliAsset}`, brotliBytes)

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
    'sign-words': 'page/sign-words.ts',
    'bay-cook': 'page/bay-cook.ts',
    'brotli-worker': 'page/brotli-worker.ts',
    'husk-decode': 'page/husk-decode.ts',
    'music-worker': 'page/sound/music/worker.ts',
    kit: 'kit/src/index.js',
    'fonts-index': 'kit/src/core/fonts/index.js',
    'fonts-zakon': 'kit/src/core/fonts/zakon.js',
    'fonts-zakon-text': 'kit/src/core/fonts/zakon-text.js',
    'fonts-block': 'kit/src/core/fonts/block.js',
    'fonts-sign': 'kit/src/core/fonts/sign.js',
    ...extra,
  }
  const tokenForPath = {
    'page/core.wasm': `./${coreAsset}`,
    'page/brotli.wasm': `./${brotliAsset}`,
    'kit/voxelmorphism.css': `../kit/${sheetAsset}`,
    'page/sound/dsp.ts': `./${dspAsset}`,
    'page/sound/ai/manifest.json': '../page/sound/ai/manifest.json',
    ...Object.fromEntries(Object.entries(entries).map(([key, src]) => [src, `__VW_ASSET_${key}__`])),
  }
  const unmapped = new Set()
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
          // A module started by address that is not an entry would ship as a 404 (a worker that never starts).
          if (!mapped && /\.(?:ts|mjs)$/.test(relPath)) unmapped.add(`${relSelf} -> ${resolved}`)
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
    // The realm's page (main.ts) is the game: every branch on the landing (sf/landing.mjs, page/landing.ts) folds away.
    define: { 'globalThis.VW_LANDING': 'false' },
    plugins: [rewritePlugin],
  })
  if (unmapped.size) fail(`modules started by \`new URL(..., import.meta.url)\` that are not bundle entries (add them to sf/bundle.mjs's entries): ${[...unmapped].join(', ')}`)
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
  const entryFiles = {}
  for (const [token, target] of Object.entries(resolvedTargets)) {
    const file = target.replace(/^\.\//, '')
    entryFiles[token.slice('__VW_ASSET_'.length, -2)] = renames.get(file) ?? file
  }
  // Collect static ES module chunks imported synchronously by `main` so sf/build.mjs can emit
  // <link rel="modulepreload"> in <head> and eliminate the serial main.js -> chunk waterfall.
  const mainChunks = []
  const byFile = new Map(Object.entries(built.metafile.outputs).map(([outPath, info]) => [basename(outPath), info]))
  const mainOld = resolvedTargets.__VW_ASSET_main__?.replace(/^\.\//, '')
  if (mainOld) {
    const seen = new Set([mainOld]), todo = [mainOld]
    while (todo.length) {
      const cur = todo.pop()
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
  const landingScript = landing ? await bundleLanding({ root, out, esbuild, rewritePlugin, entryFiles, fail }) : null
  if (unmapped.size) fail(`modules started by \`new URL(..., import.meta.url)\` that are not bundle entries (add them to sf/bundle.mjs's entries): ${[...unmapped].join(', ')}`)
  return { mainScriptHref: `../assets/${entryFiles.main}`, coreAsset, mainChunks, bundleCount: jsFiles().length, entryFiles, landingScript }
}

/**
 * The landing's bundle (#708, page/landing.ts, sf/landing.mjs): the same page with `globalThis.VW_LANDING` true, so the
 * game's modules fold out of it. Built apart (its own chunks, hashed as the realm's are) into assets/; the workers, the
 * kit and the fonts it names by address are the realm's own files (`entryFiles`). Returns its entry's file name.
 */
async function bundleLanding({ root, out, esbuild, rewritePlugin, entryFiles, fail }) {
  const assetDir = join(out, 'assets'), apart = join(out, '.landing-build')
  const landingBuilt = await esbuild.build({
    absWorkingDir: root,
    entryPoints: { landing: 'page/landing.ts' },
    outdir: apart,
    bundle: true,
    splitting: true,
    format: 'esm',
    minify: true,
    target: 'es2022',
    platform: 'browser',
    external: ['node:*'],
    metafile: true,
    entryNames: '[name]-[hash]',
    // Named apart from the realm's chunks (`c-`): a chunk's name is hashed before the names it holds are, so the two
    // builds' chunks of one name can differ.
    chunkNames: 'l-[name]-[hash]',
    define: { 'globalThis.VW_LANDING': 'true' },
    plugins: [rewritePlugin],
  })
  const realmNamed = Object.fromEntries(Object.entries(entryFiles).map(([key, file]) => [`__VW_ASSET_${key}__`, `./${file}`]))
  const apartFiles = () => readdirSync(apart).filter((f) => f.endsWith('.js'))
  for (const file of apartFiles()) {
    let text = readFileSync(join(apart, file), 'utf8')
    for (const [token, target] of Object.entries(realmNamed)) text = text.replaceAll(token, target)
    if (text.includes('__VW_ASSET_')) fail(`unresolved asset token in the landing's ${file}`)
    writeFileSync(join(apart, file), text)
  }
  const landingRenames = new Map()
  for (const file of apartFiles()) {
    const m = /^(.+)-([A-Z0-9]{8})\.js$/.exec(file)
    if (m) landingRenames.set(file, `${m[1]}-${createHash('sha256').update(readFileSync(join(apart, file))).digest('hex').slice(0, 8)}.js`)
  }
  let landingFile = basename(Object.keys(landingBuilt.metafile.outputs).find((o) => landingBuilt.metafile.outputs[o].entryPoint === 'page/landing.ts'))
  landingFile = landingRenames.get(landingFile) ?? landingFile
  for (const file of apartFiles()) {
    let text = readFileSync(join(apart, file), 'utf8')
    for (const [oldName, newName] of landingRenames) text = text.replaceAll(oldName, newName)
    const to = join(assetDir, landingRenames.get(file) ?? file)
    if (existsSync(to)) fail(`the landing's ${basename(to)} is named as a file of the realm's`)
    writeFileSync(to, text)
  }
  rmSync(apart, { recursive: true, force: true })
  return landingFile
}
