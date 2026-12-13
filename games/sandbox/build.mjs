// Builds the standalone `games/sandbox/` canary using `engine/build/` (#1509).
// Verifies the bundled metafile pulls zero modules from `games/voxels-world/` or `kits/open-world/`.
//
//   node games/sandbox/build.mjs [--out games/sandbox/dist]
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { bundleStandaloneGame } from '../../engine/build/index.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = dirname(dirname(here))

function loadEsbuild() {
  for (const dir of ['engine', join('services', 'site'), join('services', 'deploy'), 'home']) {
    const pkg = join(repoRoot, dir, 'node_modules', 'esbuild', 'package.json')
    if (existsSync(pkg)) {
      return createRequire(join(repoRoot, dir, 'package.json'))('esbuild')
    }
  }
  throw new Error(
    'games/sandbox/build.mjs: could not find "esbuild" in engine/, services/site/, services/deploy/, or home/ node_modules. Run `npm ci --prefix engine --ignore-scripts`.',
  )
}

export async function buildSandbox({ outDir = join(here, 'dist') } = {}) {
  const esbuild = loadEsbuild()
  return bundleStandaloneGame({
    repoRoot,
    entryPoint: 'games/sandbox/main.ts',
    htmlPath: 'games/sandbox/index.html',
    outDir,
    forbiddenPrefixes: ['games/voxels-world', 'kits/open-world'],
    esbuild,
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outIdx = process.argv.indexOf('--out')
  const outDir = outIdx > 0 && process.argv[outIdx + 1] ? resolve(process.argv[outIdx + 1]) : join(here, 'dist')
  const result = await buildSandbox({ outDir })
  console.log(
    `sandbox built: ${result.bundleFile} (${(result.bundleBytes / 1024).toFixed(1)} KiB, ${result.inputs.length} input modules, 0 forbidden imports)`,
  )
}
