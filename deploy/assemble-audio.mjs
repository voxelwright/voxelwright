// Builds `deploy/dist-audio/` for the `voxelwright-audio` Cloudflare Worker (`audio.voxelwright.world`, #275).
//
// Cloudflare Static Assets serves the slim Voxelmorphism UI, CSS, fonts, bundled JS, and fallback
// audio + sanitized catalog snapshot directly from the edge. The VPS backend is used strictly for
// live APIs, ffmpeg audio processing, owner edits, and MCP.
//
//   node deploy/assemble-audio.mjs [--out deploy/dist-audio] [--no-waveforms]

import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { audioSecurityHeaders } from './audio-worker.mjs'
import { PackAssignments } from '../engine/sound/workbench/packs.mjs'
import { AudioLibraryService } from '../engine/sound/workbench/library.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(here)
const engineDir = join(repo, 'engine')
const workbenchPublic = join(engineDir, 'sound', 'workbench', 'public')
const audioPackDir = join(engineDir, 'page', 'sound', 'ai')

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`)
  return at > 0 && at + 1 < process.argv.length ? process.argv[at + 1] : fallback
}
const out = resolve(repo, arg('out', 'deploy/dist-audio'))
const includeWaveforms = !process.argv.includes('--no-waveforms')

function loadEsbuild() {
  for (const dir of [engineDir, join(repo, 'site'), here]) {
    const pkg = join(dir, 'node_modules/esbuild/package.json')
    if (existsSync(pkg)) return createRequire(join(dir, 'package.json'))('esbuild')
  }
  throw new Error('esbuild not found; run `npm --prefix engine ci` first')
}

function inlineScriptHashes(html) {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attrs]) => !/\bsrc\s*=/i.test(attrs))
    .map(([, , body]) => `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`)
}

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(join(dir, e.name)) : [join(dir, e.name)],
  )
}

const esbuild = loadEsbuild()
rmSync(out, { recursive: true, force: true })
mkdirSync(join(out, 'assets'), { recursive: true })
mkdirSync(join(out, 'kit'), { recursive: true })
mkdirSync(join(out, '_static'), { recursive: true })

// 1. Bundle app.js + Voxelmorphism kit + WebGPU blocks renderer into one immutable ES module.
const kitResolverPlugin = {
  name: 'vw-audio-kit-resolve',
  setup(build) {
    build.onResolve({ filter: /^\/(kit|blocks|probe)\// }, (args) => ({
      path: join(engineDir, args.path.slice(1)),
    }))
    build.onLoad({ filter: /\.ts$/ }, (args) => ({
      contents: stripTypeScriptTypes(readFileSync(args.path, 'utf8')),
      loader: 'js',
    }))
  },
}

const appBuilt = await esbuild.build({
  absWorkingDir: engineDir,
  entryPoints: [join(workbenchPublic, 'app.js')],
  bundle: true,
  format: 'esm',
  minify: true,
  target: 'es2022',
  platform: 'browser',
  write: false,
  plugins: [kitResolverPlugin],
})
const appBytes = Buffer.from(appBuilt.outputFiles[0].contents)
const appHash = createHash('sha256').update(appBytes).digest('hex').slice(0, 8)
const appAsset = `app-${appHash}.js`
writeFileSync(join(out, 'assets', appAsset), appBytes)

// 2. Copy content-hashed Voxelmorphism CSS, workbench CSS, and kit fonts.
const kitCss = readFileSync(join(engineDir, 'kit', 'voxelmorphism.css'), 'utf8')
const kitCssHash = createHash('sha256').update(kitCss).digest('hex').slice(0, 8)
const kitCssAsset = `voxelmorphism-${kitCssHash}.css`
writeFileSync(join(out, 'kit', kitCssAsset), kitCss)
for (const [, font] of kitCss.matchAll(/url\("?(fonts\/[^")]+)/g)) {
  const dst = join(out, 'kit', font)
  mkdirSync(dirname(dst), { recursive: true })
  copyFileSync(join(engineDir, 'kit', font), dst)
  const ofl = join(engineDir, 'kit', dirname(font), 'OFL.txt')
  if (existsSync(ofl)) copyFileSync(ofl, join(dirname(dst), 'OFL.txt'))
}

const stylesCss = readFileSync(join(workbenchPublic, 'styles.css'), 'utf8')
const stylesHash = createHash('sha256').update(stylesCss).digest('hex').slice(0, 8)
const stylesAsset = `styles-${stylesHash}.css`
writeFileSync(join(out, 'assets', stylesAsset), stylesCss)

// 3. Rewrite index.html to point at the immutable bundled assets and compute inline script CSP hashes.
const rawHtml = readFileSync(join(workbenchPublic, 'index.html'), 'utf8')
const html = rawHtml
  .replace('href="/kit/voxelmorphism.css"', `href="/kit/${kitCssAsset}"`)
  .replace('href="/styles.css"', `href="/assets/${stylesAsset}"`)
  .replace('src="/app.js"', `src="/assets/${appAsset}"`)
writeFileSync(join(out, 'index.html'), html)
writeFileSync(join(out, 'robots.txt'), 'User-agent: *\nAllow: /\nDisallow: /auth/\nDisallow: /staging/\nDisallow: /mcp\n')

// 4. Copy bundled public audio assets (`engine/page/sound/ai/` -> `/audio/`).
if (existsSync(audioPackDir)) {
  cpSync(audioPackDir, join(out, 'audio'), { recursive: true })
}

// 5. Export sanitized static catalog snapshot for edge fallback if the VPS origin is unreachable.
const lib = new AudioLibraryService({ outDir: audioPackDir })
const snapshot = lib.exportPublicSnapshot({ includeWaveforms })
snapshot.gameCues = new PackAssignments({ outDir: audioPackDir }).cues(true)
writeFileSync(join(out, '_static', 'catalog.json'), JSON.stringify(snapshot))

// 6. Write `_headers` with strict CSP + security headers and immutable caching for hashed assets.
const hashes = [...new Set(inlineScriptHashes(html))].sort()
const securityLines = Object.entries(audioSecurityHeaders(hashes)).map(([k, v]) => `  ${k}: ${v}`)
writeFileSync(
  join(out, '_headers'),
  [
    '# Voxelwright Audio Workbench (audio.voxelwright.world)',
    '/*',
    ...securityLines,
    '/assets/*',
    '  Cache-Control: public, max-age=31536000, immutable',
    '/kit/voxelmorphism-*.css',
    '  Cache-Control: public, max-age=31536000, immutable',
    '/kit/fonts/*',
    '  Cache-Control: public, max-age=604800, stale-while-revalidate=2592000',
    '/audio/*',
    '  Cache-Control: public, max-age=300, stale-while-revalidate=3600',
    '/_static/catalog.json',
    '  Cache-Control: public, max-age=60',
    '',
  ].join('\n'),
)

const all = listFiles(out)
const totalBytes = all.reduce((n, f) => n + statSync(f).size, 0)
const biggest = Math.max(...all.map((f) => statSync(f).size))
console.log(
  `deploy/${relative(here, out).split(sep).join('/')}: ${all.length} files, ${(totalBytes / 1048576).toFixed(1)} MB, largest ${(biggest / 1048576).toFixed(2)} MB (${snapshot.items.length} items, ${snapshot.stations.length} stations)`,
)
if (all.length > 20000) throw new Error('more than 20,000 static asset files')
if (biggest > 25 * 1048576) throw new Error('static asset over 25 MiB limit')
