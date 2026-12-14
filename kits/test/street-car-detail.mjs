// Every car street traffic can spawn ships its own detailed exterior (#1679). A car without one draws the shared
// fleet fallback at every distance and in every graphics tier, so no draw-path or tier fix can make it look detailed
// close up. Reads the release this checkout pins (engine/sf/pilot/current.json) from the staged SF folder.
//
//   node kits/test/street-car-detail.mjs            fails on any street-spawned car without a detailed exterior
//   node kits/test/street-car-detail.mjs --report   lists them and exits 0
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isStreetSpawned, ownsDetailedExterior } from '../open-world/street/car-detail.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const pin = JSON.parse(readFileSync(join(ROOT, 'engine/sf/pilot/current.json'), 'utf8')).release
const cars = join(process.env.VILLAGE ?? join(homedir(), '.village', 'engine'), 'bay', '450-city-paint', 'sf', 'releases', pin, 'cars')
if (!existsSync(join(cars, 'index.json'))) {
  console.log(`street-car-detail: skipped, no staged SF release ${pin.slice(0, 12)} at ${cars}`)
  process.exit(0)
}
const index = JSON.parse(readFileSync(join(cars, 'index.json'), 'utf8')).cars
const missing = []
for (const entry of index.filter(isStreetSpawned)) {
  const record = JSON.parse(readFileSync(join(cars, entry.path), 'utf8'))
  const ok = ownsDetailedExterior(record)
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${entry.id} (${record.name ?? entry.name}, ${entry.kind}): ${ok ? 'detailed exterior' : 'fleet fallback only'}`)
  if (!ok) missing.push(entry.id)
}
if (missing.length) {
  console.log(`street-car-detail: ${missing.length} street car(s) in release ${pin.slice(0, 12)} have no detailed exterior: ${missing.join(', ')}`)
  if (!process.argv.includes('--report')) process.exit(1)
} else console.log(`street-car-detail: every street car in release ${pin.slice(0, 12)} has a detailed exterior`)
