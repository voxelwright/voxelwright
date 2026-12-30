// Layer 1 Voxelwright Engine — Reusable Standalone Game Bundler (#1508, #1509).
// Bundles any game built on `engine/` + opt-in `kits/` into a self-contained static web folder
// with esbuild and verifies optional forbidden-prefix boundaries on the resolved bundle metafile.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

/** What to bundle. Paths are absolute or, `outDir` apart, within `repoRoot`. */
export interface StandaloneGameOptions {
  repoRoot: string
  entryPoint: string
  htmlPath?: string
  outDir: string
  /** Folders of the repository that nothing in the bundle may come from. */
  forbiddenPrefixes?: string[]
  /** Without it, the installed one. */
  esbuild?: Pick<typeof import('esbuild'), 'build'>
}

/** What was written: `bundleFile` is within `outDir`, `inputs` within the repository. */
export interface StandaloneGameBundle {
  outDir: string
  bundleFile: string
  bundleBytes: number
  inputs: string[]
}

/**
 * Bundles a standalone game entry point (TypeScript/ESM) using esbuild into `outDir/assets/`
 * and copies/rewrites its HTML entry point.
 */
export async function bundleStandaloneGame({
  repoRoot,
  entryPoint,
  htmlPath,
  outDir,
  forbiddenPrefixes = [],
  esbuild,
}: StandaloneGameOptions): Promise<StandaloneGameBundle> {
  esbuild ??= await import('esbuild')
  const absRepo = resolve(repoRoot)
  const absEntry = resolve(absRepo, entryPoint)
  const absOut = resolve(outDir)

  if (!existsSync(absEntry)) {
    throw new Error(`bundleStandaloneGame: entry point does not exist: ${entryPoint}`)
  }
  const relOutToRepo = relative(absOut, absRepo)
  if (absOut === absRepo || absOut === dirname(absOut) || (!relOutToRepo.startsWith('..') && relOutToRepo !== '')) {
    throw new Error(`bundleStandaloneGame: refusing unsafe outDir "${outDir}" (cannot be repo root or an ancestor of it)`)
  }

  rmSync(absOut, { recursive: true, force: true })
  mkdirSync(join(absOut, 'assets'), { recursive: true })

  const built = await esbuild.build({
    absWorkingDir: absRepo,
    entryPoints: [absEntry],
    outdir: join(absOut, 'assets'),
    bundle: true,
    splitting: false,
    format: 'esm',
    minify: true,
    target: 'es2022',
    platform: 'browser',
    metafile: true,
    write: false,
    entryNames: '[name]-[hash]',
  })

  const inputs = Object.keys(built.metafile?.inputs ?? {})
    .map((p) => p.split(sep).join('/'))
    .sort()

  const violations: string[] = []
  for (const input of inputs) {
    for (const prefix of forbiddenPrefixes) {
      const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`
      if (input === prefix || input.startsWith(normalized)) {
        violations.push(`${input} (forbidden prefix "${prefix}")`)
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `bundleStandaloneGame: bundle pulled forbidden modules:\n  ${violations.join('\n  ')}`,
    )
  }

  const outFile = built.outputFiles.find((f) => f.path.endsWith('.js'))
  if (!outFile) {
    throw new Error('bundleStandaloneGame: esbuild produced no .js output file')
  }
  const jsBytes = Buffer.from(outFile.contents)
  const stem = basename(absEntry).replace(/\.[cm]?[jt]s$/, '')
  const hash = createHash('sha256').update(jsBytes).digest('hex').slice(0, 8)
  const bundleName = `${stem}-${hash}.js`
  const bundleRel = `assets/${bundleName}`
  writeFileSync(join(absOut, bundleRel), jsBytes)

  if (htmlPath) {
    const absHtml = resolve(absRepo, htmlPath)
    if (!existsSync(absHtml)) {
      throw new Error(`bundleStandaloneGame: htmlPath does not exist: ${htmlPath}`)
    }
    const rawHtml = readFileSync(absHtml, 'utf8')
    const entryName = basename(absEntry)
    const rewritten = rawHtml
      .replace(new RegExp(`src=["'][^"']*${entryName.replaceAll('.', '\\.')}["']`), `src="./${bundleRel}"`)
    writeFileSync(join(absOut, 'index.html'), rewritten)
  }

  return {
    outDir: absOut,
    bundleFile: bundleRel,
    bundleBytes: jsBytes.byteLength,
    inputs,
  }
}

/** Copies a static file into an output folder, creating parent directories. */
export function copyBuildAsset(srcPath: string, destPath: string): string {
  mkdirSync(dirname(destPath), { recursive: true })
  copyFileSync(srcPath, destPath)
  return relative(dirname(destPath), destPath)
}
