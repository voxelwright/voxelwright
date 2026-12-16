// Shared live San Francisco overlay server (#935): serves static SF tiles, far model, street life, and
// assets from a built `--dist` folder (`ENGINE_SF_DIST` or `dist-sf`) while overlaying live TypeScript modules
// (stripped on the fly with mtime caching) and `page/core.wasm` from a target checkout's `engine/` directory.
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
const OVERLAY_ROOT = /^(page|runtime|render|make|kit|blocks|probe)\/|^[a-z-]+\.(js|mjs)$/
const STATIC_ASSET_TYPES = {
  '.css': () => 'text/css; charset=utf-8',
  '.wav': () => 'audio/wav',
  '.bin': (rel) => (rel.startsWith('page/wheels/') ? 'application/octet-stream' : null),
  '.json': (rel) => (rel.startsWith('page/valet/') || rel === 'page/sound/ai/manifest.json' ? 'application/json' : null),
  '.mp3': (rel) => (rel.startsWith('page/sound/ai/') ? 'audio/mpeg' : null),
  '.woff2': (rel) => (rel.startsWith('kit/fonts/') ? 'font/woff2' : null),
}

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
 * Serves a built San Francisco folder (`dist`) overlaid with live TypeScript sources and `core.wasm` from
 * `code` (`<checkout>/engine`). Fails fast if `code/page/core.wasm` is absent unless `opts.allowMissingWasm` is true.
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

  const site = await plain(distDir, '127.0.0.1', opts?.port ?? 0, {
    extra: (req, res) => {
      if (opts?.extraHandler?.(req, res)) return true
      const rel = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname).replace(/^\/+/, '')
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
        let html = readFileSync(indexHtml, 'utf8').replace(/\.\.\/(?:assets\/main-[^"]+|page\/main|games\/voxels-world\/(?:src|places\/sf)\/client)\.js/g, `../${entry}.js`)
        const sfPlaceFile = join(repo, 'games', 'voxels-world', 'places', 'sf', 'place.json')
        if (!html.includes('id="place-manifest"') && existsSync(sfPlaceFile)) {
          const manifestJson = JSON.stringify(JSON.parse(readFileSync(sfPlaceFile, 'utf8'))).replace(/</g, '\\u003c')
          const tag = `<script type="application/json" id="place-manifest">${manifestJson}</script>\n`
          html = html.includes('<script type="application/json" id="realm">')
            ? html.replace('<script type="application/json" id="realm">', `${tag}<script type="application/json" id="realm">`)
            : html.replace('</head>', `${tag}</head>`)
        }
        if (opts?.injectStudio) html = injectStudioHtml(html, opts.injectStudio)
        const body = Buffer.from(html)
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length })
        res.end(body)
        return true
      }
      if (rel.includes('..') || (!OVERLAY_ROOT.test(rel) && !GAME_ROOT.test(rel))) return false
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
    },
  })

  return {
    ...site,
    port: Number(new URL(site.url).port),
    dist: distDir,
    code: codeDir,
    commit,
  }
}
