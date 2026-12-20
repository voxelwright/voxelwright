// Every car street traffic can spawn ships its own detailed exterior (#1679). A car without one draws the shared
// fleet fallback at every distance and in every graphics tier, so no draw-path or tier fix can make it look detailed
// close up. Reads the release this checkout pins (engine/sf/pilot/current.json) from the staged SF folder.
//
// models-render.ts takes such a car out of the spawn pool once its record loads. This check fails when that rule is
// gone, or when pruning leaves traffic with fewer than MIN_SPAWNABLE detailed models; cars it prunes are listed as
// needing a detailed model (sculpted HSK1 packs provide one).
//
//   node kits/test/street-car-detail.mjs            fails if the pruning rule is gone or too few detailed cars remain
//   node kits/test/street-car-detail.mjs --strict   also fails on any pruned car
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isStreetSpawned, ownsDetailedExterior } from '../open-world/street/car-detail.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const MIN_SPAWNABLE = 5
const render = readFileSync(join(ROOT, 'kits/open-world/street/models-render.ts'), 'utf8')
if (!/!serviceById\.has\(id\) && !ownsDetailedExterior\(raw\)\) library = library\.filter/.test(render)) {
  console.log('street-car-detail: FAIL models-render.ts no longer prunes cars without a detailed exterior from the spawn pool')
  process.exit(1)
}
const pin = JSON.parse(readFileSync(join(ROOT, 'engine/sf/pilot/current.json'), 'utf8')).release
const cars = join(process.env.VILLAGE ?? join(homedir(), '.village', 'engine'), 'bay', '450-city-paint', 'sf', 'releases', pin, 'cars')
if (!existsSync(join(cars, 'index.json'))) {
  console.log(`street-car-detail: skipped, no staged SF release ${pin.slice(0, 12)} at ${cars}`)
  process.exit(0)
}
const index = JSON.parse(readFileSync(join(cars, 'index.json'), 'utf8')).cars
const missing = []
const kept = index.filter(isStreetSpawned).filter((entry) => {
  // Robotaxi services build their own model in the page (engine/page/robotaxi.ts), so their record is not their look.
  if (entry.kind !== 'robotaxi') return true
  console.log(`  built  ${entry.id} (${entry.name ?? entry.id}, robotaxi): procedural model, not checked here`)
  return false
})
for (const entry of kept) {
  const record = JSON.parse(readFileSync(join(cars, entry.path), 'utf8'))
  const ok = ownsDetailedExterior(record)
  console.log(`  ${ok ? 'ok    ' : 'pruned'} ${entry.id} (${record.name ?? entry.name}, ${entry.kind}): ${ok ? 'detailed exterior' : 'fleet fallback only, kept out of traffic'}`)
  if (!ok) missing.push(entry.id)
}
const spawnable = kept.length - missing.length
if (missing.length) console.log(`street-car-detail: ${missing.length} car(s) in release ${pin.slice(0, 12)} need a detailed model and stay out of traffic: ${missing.join(', ')}`)
if (spawnable < MIN_SPAWNABLE) {
  console.log(`street-car-detail: FAIL only ${spawnable} detailed street car(s) left, need ${MIN_SPAWNABLE}`)
  process.exit(1)
}
if (missing.length && process.argv.includes('--strict')) process.exit(1)
console.log(`street-car-detail: ok, ${spawnable} detailed street car(s) spawn`)
