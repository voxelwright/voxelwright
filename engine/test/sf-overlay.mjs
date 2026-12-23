// Shared live San Francisco overlay server (#935): serves static SF tiles, far model, street life, and
// assets from a built `--dist` folder (`ENGINE_SF_DIST` or `dist-sf`) while overlaying live TypeScript modules
// (stripped on the fly with mtime caching), `page/core.wasm` and the page itself (#1924) from a target checkout's
// `engine/` directory. What still comes from the build is in the server's `served.dist`, and `report()` says it.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { extname, join, resolve } from 'node:path'
import { pageImports } from '../build/page-paths.mjs'
import { plain } from '../player/serve.mjs'

const NAMED = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|new URL\(\s*)(['"`])(\.{1,2}\/[^'"`?$]+?)\.(ts|mjs)\b/g
// (The last are the modules at the engine's root the page shares with the servers: test/sf-overlay-modules.mjs walks
// every import and says which is missing.)
const GAME_ROOT = /^(kits\/(vehicles|characters|combat|open-world)|games\/voxels-world\/(?:src|places\/sf|biomes|catalog))\/[\w/-]+\.(js|ts)$/
const OVERLAY_ROOT = /^(page|runtime|render|make|kit|blocks|probe)\/|^[a-z-]+\.(js|mjs)$|^rules\/[a-z-]+\.(js|mjs)$/
const STATIC_ASSET_TYPES = {
  '.css': () => 'text/css; charset=utf-8',
  '.wav': () => 'audio/wav',
  '.bin': (rel) => (rel.startsWith('page/wheels/') ? 'application/octet-stream' : null),
  '.json': (rel) => (rel.startsWith('page/valet/') || rel === 'page/sound/ai/manifest.json' ? 'application/json' : null),
  '.mp3': (rel) => (rel.startsWith('page/sound/ai/') ? 'audio/mpeg' : null),
  '.woff2': (rel) => (rel.startsWith('kit/fonts/') ? 'font/woff2' : null),
}
/** The figures and how they move, which a build copies from `sf/characters/`. */
const PACK = /^characters\/[a-z0-9-]+\.(chr|mot)$/
// What a build makes from the checkout's sources: one of these served from `dist` may be older than the checkout.
const CODE = /\.(m?js|ts|wasm|css|html)$/

function detectCommit(codeDir) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: codeDir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}

function injectStudioHtml(html, injectStudio) {
  if (!injectStudio) return html
  let snippet = ''
  if (typeof injectStudio === 'string') {
    snippet = injectStudio.trimStart().startsWith('<') ? injectStudio : `<script type="module">${injectStudio}</script>`
  } else {
    const prefix = typeof injectStudio === 'object' && injectStudio.prefix ? injectStudio.prefix : '/__vw-studio/'
    const hash = typeof injectStudio === 'object' && injectStudio.hash ? String(injectStudio.hash) : ''
    snippet = `<script type="module">
(async () => {
  while (!globalThis.engine?.recorder) await new Promise((r) => setTimeout(r, 50))
  const hash = ${JSON.stringify(hash)}
  if (hash) history.replaceState(null, '', location.pathname + location.search + '#' + hash)
  const studio = await import(${JSON.stringify(`${prefix}page/studio/index.ts`)})
  await studio.bootStudio({ engine: globalThis.engine, canvas: document.querySelector('body > canvas') ?? document.querySelector('canvas') })
})().catch((e) => console.error('studio inject failed:', e))
</script>`
  }
  return html.includes('</body>') ? html.replace('</body>', `${snippet}\n</body>`) : `${html}\n${snippet}`
}

/**
 * Serves a built San Francisco folder (`dist`) overlaid with live TypeScript sources, `core.wasm` and
 * `page/index.html` from `code` (`<checkout>/engine`). Fails fast if `code/page/core.wasm` is absent unless
 * `opts.allowMissingWasm` is true, or if the checkout's page no longer takes what the build puts in it.
 * A snapshot with no `page/index.html` gets the build's page, with a warning.
 */
export async function overlay(dist, code, opts = {}) {
  const distDir = resolve(dist)
  const codeDir = resolve(code)
  const indexHtml = join(distDir, 'sf', 'index.html')
  if (!existsSync(indexHtml)) {
    throw new Error(`${distDir} is not a built San Francisco (missing sf/index.html): pass distDir or set ENGINE_SF_DIST`)
  }
  const wasmPath = join(codeDir, 'page', 'core.wasm')
  if (!opts?.allowMissingWasm && !existsSync(wasmPath)) {
    throw new Error(`Missing ${wasmPath}. Build core.wasm in ${codeDir} first: npm --prefix engine run core -- --release`)
  }

  const clients = ['games/voxels-world/places/sf/client', 'games/voxels-world/src/client']
  // Frozen comparisons keep the game and kit sources inside the renderer snapshot.
  const repo = clients.some(client => existsSync(join(codeDir, client + '.ts'))) ? codeDir : join(codeDir, '..')
  const entry = clients.find(client => existsSync(join(repo, client + '.ts'))) ?? 'page/main'
  const commit = detectCommit(codeDir)
  const made = new Map()
  const source = (rel) => {
    if (rel === 'page/core.wasm') {
      return existsSync(wasmPath) ? { file: wasmPath, type: 'application/wasm', strip: false, rewrite: false } : null
    }
    if (PACK.test(rel)) {
      const file = join(codeDir, 'sf', rel)
      return existsSync(file) ? { file, type: 'application/octet-stream', strip: false, rewrite: false } : null
    }
    const base = GAME_ROOT.test(rel) ? repo : codeDir
    const ext = extname(rel)
    if (ext === '.js') {
      for (const candidate of ['.ts', '.mjs', '.js']) {
        const file = join(base, rel.replace(/\.js$/, candidate))
        if (existsSync(file) && statSync(file).isFile()) {
          return { file, type: 'text/javascript; charset=utf-8', strip: candidate === '.ts', rewrite: true }
        }
      }
      return null
    }
    if (ext === '.ts' || ext === '.mjs') {
      const file = join(base, rel)
      if (existsSync(file) && statSync(file).isFile()) {
        return { file, type: 'text/javascript; charset=utf-8', strip: ext === '.ts', rewrite: true }
      }
      return null
    }
    const staticType = STATIC_ASSET_TYPES[ext]?.(rel) ?? null
    if (staticType) {
      const file = join(base, rel)
      if (existsSync(file) && statSync(file).isFile()) {
        return { file, type: staticType, strip: false, rewrite: false }
      }
    }
    return null
  }

  const template = join(codeDir, 'page', 'index.html')
  const sfPlaceFile = join(repo, 'games', 'voxels-world', 'places', 'sf', 'place.json')
  const checkoutPlace = () => (existsSync(sfPlaceFile) ? JSON.parse(readFileSync(sfPlaceFile, 'utf8')) : null)
  // Settled once: a template removed during a run is an error, not a return to the build's page. A frozen renderer
  // snapshot (bay/building_judge.py) copies no .html and not the assembly, so the assembly is loaded only with one.
  const assembly = existsSync(template) ? await import('../sf/page-html.mjs') : null
  /** Where the last page served got each of its parts. */
  let index = null
  const sfIndex = () => {
    const built = readFileSync(indexHtml, 'utf8')
    const manifest = checkoutPlace()
    if (!assembly) {
      index = { template: 'dist', realm: 'dist', loader: 'dist', placeManifest: built.includes('id="place-manifest"') || !manifest ? 'dist' : 'code' }
      let html = built.replace(/\.\.\/(?:assets\/main-[^"]+|page\/main|games\/voxels-world\/(?:src|places\/sf)\/client)\.js/g, `../${entry}.js`)
      if (index.placeManifest === 'code') {
        const place = `<script type="application/json" id="place-manifest">${JSON.stringify(manifest).replace(/</g, '\\u003c')}</script>\n`
        const realmTag = '<script type="application/json" id="realm">'
        html = html.includes(realmTag) ? html.replace(realmTag, () => `${place}${realmTag}`) : html.replace('</head>', () => `${place}</head>`)
      }
      return html
    }
    const parts = assembly.sfPageParts(built)
    const place = manifest ? assembly.placeManifestTag(manifest) : ''
    index = { template: 'code', realm: parts.realmJson === null ? 'none' : 'dist', loader: parts.loader ? 'dist' : 'none', placeManifest: place ? 'code' : parts.placeManifest ? 'dist' : 'none' }
    // The build asks early for its own hashed core; the page served here loads the checkout's.
    if (existsSync(wasmPath)) parts.preloads = parts.preloads.replace(/\.\.\/assets\/core-[0-9a-f]+\.wasm/, '../page/core.wasm')
    return assembly.assembleSfPage(readFileSync(template, 'utf8'), { ...parts, placeManifest: place || parts.placeManifest, mainScriptHref: `../${entry}.js` })
  }
  // Once before serving, so a page that cannot be made stops the run here and not in a browser.
  sfIndex()
  if (index.template === 'dist') console.warn(`sf-overlay: no ${template}; sf/index.html is the build's own, with its HTML and inline CSS (${indexHtml})`)
  else if (index.realm === 'dist' && index.loader === 'none') console.warn(`sf-overlay: no loader found in ${indexHtml}: has the build's page changed shape? (sf/page-html.mjs)`)

  const served = { code: new Set(), dist: new Set() }
  const fromDist = (rel) => {
    if (served.dist.has(rel)) return
    const file = join(distDir, rel)
    if (rel.includes('..') || !existsSync(file) || !statSync(file).isFile()) return
    served.dist.add(rel)
    if (CODE.test(rel)) console.warn(`sf-overlay: ${rel} is served from ${distDir}, not ${codeDir}`)
  }
  const report = () => {
    const stale = [...served.dist].filter((rel) => CODE.test(rel)).sort()
    const parts = Object.entries(index).map(([part, from]) => `${part} from ${from}`).join(', ')
    return `sf-overlay: ${served.code.size} paths from ${codeDir}, ${served.dist.size} from ${distDir}; sf/index.html: ${parts}; code from the build: ${stale.join(' ') || 'none'}`
  }

  const site = await plain(distDir, '127.0.0.1', opts?.port ?? 0, {
    extra: (req, res) => {
      if (opts?.extraHandler?.(req, res)) return true
      const rel = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname).replace(/^\/+/, '')
      if (!live(rel, res)) {
        // Counted when the static server answers with it, not before: it refuses types it does not know.
        const writeHead = res.writeHead
        res.writeHead = (status, ...rest) => {
          if (status < 400) fromDist(rel)
          return writeHead.call(res, status, ...rest)
        }
        return false
      }
      // (A snapshot's page is the build's, though it is rewritten here.)
      if (rel === 'sf/index.html' && index.template === 'dist') served.dist.add(rel)
      else served.code.add(rel)
      return true
    },
  })
  /** Answers `rel` from the checkout; false leaves it to the build's folder. */
  function live(rel, res) {
    const placeMatch = /^places\/([a-z0-9][a-z0-9-]{0,63})\/place\.json$/.exec(rel)
    if (placeMatch) {
      const placeFile = join(repo, 'games', 'voxels-world', 'places', placeMatch[1], 'place.json')
      if (!existsSync(placeFile)) return false
      const body = readFileSync(placeFile)
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length })
      res.end(body)
      return true
    }
    if (rel === 'sf/index.html') {
      let status = 200, type = 'text/html; charset=utf-8', html
      try {
        html = sfIndex()
        if (opts?.injectStudio) html = injectStudioHtml(html, opts.injectStudio)
      } catch (error) {
        console.error('sf-overlay:', error)
        status = 500; type = 'text/plain; charset=utf-8'; html = String(error)
      }
      const body = Buffer.from(html)
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': body.length })
      res.end(body)
      return true
    }
    if (rel.includes('..') || (!OVERLAY_ROOT.test(rel) && !GAME_ROOT.test(rel) && !PACK.test(rel))) return false
    const s = source(rel)
    if (!s) return false
    if (s.rewrite) {
      const at = statSync(s.file).mtimeMs
      let body = made.get(s.file)
      if (!body || body.at !== at) {
        const raw = readFileSync(s.file, 'utf8')
        const bytes = Buffer.from(pageImports(s.strip ? stripTypeScriptTypes(raw) : raw).replace(NAMED, '$1$2$3.js'))
        body = { at, bytes }
        made.set(s.file, body)
      }
      res.writeHead(200, { 'Content-Type': s.type, 'Cache-Control': 'no-store', 'Content-Length': body.bytes.length })
      res.end(body.bytes)
      return true
    }
    const bytes = readFileSync(s.file)
    res.writeHead(200, { 'Content-Type': s.type, 'Cache-Control': 'no-store', 'Content-Length': bytes.length })
    res.end(bytes)
    return true
  }

  return {
    ...site,
    port: Number(new URL(site.url).port),
    dist: distDir,
    code: codeDir,
    commit,
    served,
    report,
  }
}
