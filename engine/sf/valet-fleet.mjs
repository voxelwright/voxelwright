// Refresh the portable Valet fleet from the pinned SF cars folder and the courier car sculpts.
// node engine/sf/valet-fleet.mjs <release>/cars
//
// A mesh car (one whose record names a `heroMesh`, #584) is listed in `meshFleet`: the page summons it from the
// release's own cars folder, beside its sidecars, so it is the mesh car. Its copy here is its voxel look only, for the
// garage's portrait and a realm with no release.
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildDeliveryVehicle, defaultUpgrades, DELIVERY_VEHICLES, getPaintDef } from '../page/delivery-vehicles.ts'
import { wasmEncodeRuns } from '../page/fine-core.ts'
import { wornLooks } from '../page/hero-limits.mjs'

const cars = process.argv[2]
if (!cars) throw new Error('Pass the pinned SF release cars directory')
const models = {}
const mesh = []
function keep(id, data) {
  models[id] = data.name
  writeFileSync(new URL(`../page/valet/${id}.json`, import.meta.url), JSON.stringify(data))
}

for (const { id, path } of JSON.parse(readFileSync(join(cars, 'index.json'))).cars) {
  const { name, controls, size, motor, seats, eye, body, looks, detail, heroMesh } = JSON.parse(readFileSync(join(cars, path)))
  // 'rove' is excluded from the game for now while unfinished.
  if (id === 'coupe' || id === 'rove' || controls !== 'drive') continue
  if (heroMesh) {
    mesh.push(id)
    keep(id, { name, controls, size, motor, seats, eye, body })
    continue
  }
  keep(id, { name, controls, size, motor, seats, eye, body, fine: wornLooks(looks), detail })
}

const upgrades = defaultUpgrades()
function pack(cells) {
  const encoded = wasmEncodeRuns(Uint16Array.from(cells))
  if (!encoded) throw new Error('Build engine/page/core.wasm first')
  return { ...encoded, roles: encoded.palette.map(kind => kind === getPaintDef(upgrades.paint).kind ? 'paint' : '') }
}

for (const { id, category } of DELIVERY_VEHICLES) {
  if (category !== 'car') continue
  const { cells, fine, ...data } = buildDeliveryVehicle(id, upgrades)
  keep(id, { ...data, body: pack(cells), fine: fine.map(({ cells, ...part }) => ({ ...part, ...pack(cells) })) })
}
// A car the release no longer has leaves the garage with its portraits.
const valet = new URL('../page/valet/', import.meta.url)
for (const file of readdirSync(valet)) {
  const id = file.match(/^(.+)\.json$/)?.[1]
  if (!id || models[id]) continue
  for (const gone of readdirSync(valet)) if (gone === file || (gone.startsWith(`${id}-`) && gone.endsWith('.webp'))) rmSync(new URL(gone, valet))
}
writeFileSync(new URL('../page/valet-models.ts', import.meta.url),
  '// Generated from the drivable street fleet and courier cars by sf/valet-fleet.mjs.\nexport const fleetModels = ' +
  JSON.stringify(models, null, 2) + ' as const\n' +
  '/** The fleet\'s mesh cars (#584): summoned from the release\'s cars folder, where their mesh files are. */\n' +
  'export const meshFleet: readonly string[] = ' + JSON.stringify(mesh) + '\n')
