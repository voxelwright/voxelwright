// Car assembler `core` stage (#1213): derives the playable 10 cm coarse physics/damage core
// (`car-core.json`, `Body.cells`) directly from the assembled mesh (`car.glb` + `car.json`),
// with zero 2.5 cm fine voxel skin.
//
// Usage: node engine/sf/assemble/core.mjs <car.glb> <car.json> <car-core.json>
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCoarseCoreRecordFromFiles } from '../coarse-core.mjs'

export function runCoreStage(glbPath, manifestPath, outPath, opts = {}) {
  const dir = dirname(resolve(outPath))
  const dirName = basename(dir)
  const name = opts.name ?? (dirName === 'out' ? basename(dirname(dir)) : dirName)
  const built = buildCoarseCoreRecordFromFiles({ glbPath, manifestPath, name })
  mkdirSync(dirname(resolve(outPath)), { recursive: true })
  writeFileSync(outPath, JSON.stringify(built.record))
  return built
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const [glbPath, manifestPath, outPath] = process.argv.slice(2)
  if (!glbPath || !manifestPath || !outPath) {
    console.error('usage: node engine/sf/assemble/core.mjs <car.glb> <car.json> <car-core.json>')
    process.exit(1)
  }
  const built = runCoreStage(glbPath, manifestPath, outPath)
  const s = built.stats
  console.log(`coarse core: size=${s.size.join('x')} cells=${s.filled} components=${s.componentsAfter} (${s.ms} ms) -> ${outPath}`)
}
