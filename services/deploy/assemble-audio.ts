// Builds the Audio Studio subtree used by deploy/studio.ts.
// Run directly to inspect just those files: node deploy/assemble-audio.ts [--out deploy/dist-audio] [--no-waveforms].

import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { audioCsp } from './audio-worker.ts'
import { AUDIO_PREFIX } from './public-routes.ts'
import { AudioLibraryService } from '../../engine/sound/workbench/library.ts'
import { copyAudioBank } from '../../engine/sound/bank-write.ts'
import { rewriteAudioIndex } from './audio-index.ts'
import type { Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(dirname(here))
const engineDir = join(repo, 'engine')
const workbenchPublic = join(engineDir, 'sound', 'workbench', 'public')
const audioPackDir = join(engineDir, 'page', 'sound', 'ai')

const arg = (name: string, fallback: string) => {
  const at = process.argv.indexOf(`--${name}`)
  return at > 0 && at + 1 < process.argv.length ? process.argv[at + 1] : fallback
}

function loadEsbuild(): typeof import('esbuild') {
  for (const dir of [engineDir, join(repo, 'services', 'site'), here]) {
    const pkg = join(dir, 'node_modules/esbuild/package.json')
    if (existsSync(pkg)) return createRequire(join(dir, 'package.json'))('esbuild')
  }
  throw new Error('esbuild not found; run `npm --prefix engine ci` first')
}

function inlineScriptHashes(html: string) {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attrs]) => !/\bsrc\s*=/i.test(attrs))
    .map(([, , body]) => `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`)
}

export async function assembleAudio(out: string, { includeWaveforms = true }: { includeWaveforms?: boolean } = {}): Promise<{ headers: string; cues: number }> {
  const esbuild = loadEsbuild()
  rmSync(out, { recursive: true, force: true })
  mkdirSync(join(out, 'assets'), { recursive: true })
  mkdirSync(join(out, 'kit'), { recursive: true })
  mkdirSync(join(out, '_static'), { recursive: true })

  // 1. Bundle app.ts + Voxelmorphism kit + WebGPU blocks renderer into one immutable ES module.
  const kitResolverPlugin: Plugin = {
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
    stdin: { resolveDir: here, sourcefile: 'audio-instrument.mjs', contents: `
      import '../../engine/sound/workbench/public/app.ts'
      import { lightInstrument } from './ui-kit-gpu.ts'
      const plate = document.querySelector('.console-plate')
      let lite = false
      try { lite = localStorage.getItem('vw.studioLite') === '1' } catch {}
      if (plate && !lite && navigator.gpu) {
        const session = new AbortController()
        addEventListener('pagehide', e => { if (!e.persisted) session.abort() }, { once: true })
        void lightInstrument(plate, document.documentElement, session.signal)
      }
    ` },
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
  // The bundled kit resolves its switch samples from the module URL.
  cpSync(join(engineDir, 'kit/src/core/audio'), join(out, 'assets/audio'), { recursive: true })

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
  const html = rewriteAudioIndex(rawHtml, { kitCss: kitCssAsset, styles: stylesAsset, app: appAsset })
  writeFileSync(join(out, 'index.html'), html)
  writeFileSync(join(out, 'robots.txt'), 'User-agent: *\nAllow: /\nDisallow: /studio/audio/auth/\nDisallow: /studio/audio/staging/\nDisallow: /studio/audio/mcp\n')

  // Public previews retain the workbench's audio/ directory, under the Studio mount.
  const copiedAudio = join(out, 'audio')
  // Read the catalog for the same bank state while station writes are excluded.
  const exportSnapshot = () => new AudioLibraryService({
    outDir: copiedAudio,
    stagingDir: join(out, 'staging'),
  }).exportPublicSnapshot({ includeWaveforms })
  // copyAudioBank gives back what its reader gives, or false where there is no bank.
  const snapshot = (copyAudioBank as <Read>(source: string, destination: string, readSnapshot: () => Read) => Read | false)(audioPackDir, copiedAudio, exportSnapshot) || exportSnapshot()
  writeFileSync(join(out, '_static', 'catalog.json'), JSON.stringify(snapshot))

  const hashes = [...new Set(inlineScriptHashes(html))].sort()
  const headers = [
    `${AUDIO_PREFIX}/*`,
    '  ! Content-Security-Policy',
    `  Content-Security-Policy: ${(audioCsp as (hashes: string[], studioPage: boolean) => string)(hashes, true)}`,
    `${AUDIO_PREFIX}/assets/*.js`,
    '  Cache-Control: public, max-age=31536000, immutable',
    `${AUDIO_PREFIX}/assets/*.css`,
    '  Cache-Control: public, max-age=31536000, immutable',
    `${AUDIO_PREFIX}/kit/voxelmorphism-*.css`,
    '  Cache-Control: public, max-age=31536000, immutable',
    `${AUDIO_PREFIX}/kit/fonts/*`,
    '  Cache-Control: public, max-age=604800, stale-while-revalidate=2592000',
    `${AUDIO_PREFIX}/audio/*`,
    '  Cache-Control: public, max-age=300, stale-while-revalidate=3600',
    `${AUDIO_PREFIX}/_static/catalog.json`,
    '  Cache-Control: public, max-age=60',
    '',
  ].join('\n')
  return { headers, cues: (['sfx', 'beds', 'music'] as const).reduce((total, kind) => total + snapshot.status.counts[kind], 0) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // The dev server terminates its child on shutdown. Let the synchronous bank
  // snapshot unwind its lock before honouring that signal.
  process.once('SIGTERM', () => { process.exitCode = 143 })
  const out = resolve(repo, arg('out', 'services/deploy/dist-audio'))
  const { cues } = await assembleAudio(out, { includeWaveforms: !process.argv.includes('--no-waveforms') })
  console.log(`${relative(repo, out).split(sep).join('/')}: assembled Audio Studio subtree (${cues} cues)`)
}
