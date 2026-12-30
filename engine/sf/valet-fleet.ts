// Refresh the portable Valet fleet from the pinned SF cars folder and the free Delivery Scooter (#1087, #1260, #2161).
// node engine/sf/valet-fleet.ts <release>/cars [--sculpted-dir <dir>] [--assets <dir>] [--portraits[=missing|all]] [--strict]
//
// A mesh car (one whose record names a 5-tier sculpted VLOD1 `sculpted` package, #2161, or still a retired HMS1 `heroMesh`
// or HSK1 `husk` pack) is listed in `meshFleet`: the page summons it from the release's own cars folder (or shipped
// pack), while its copy here holds its coarse body and handling for solo/offline fallback. Only the sculpted ones draw
// since #2239; the rest stay listed because the opening and the Auto Stores name them until they are sculpted.
// With `--portraits` (or `--portraits=all`), missing (or all) mesh/sculpted cars are photographed on the podium
// (`sf/valet-podium.ts`) and any non-mesh vehicles are drawn by `sf/valet-portraits.ts`. `--strict` fails if any
// Valet portrait or mesh role fixture is still missing.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildDeliveryScooter, defaultUpgrades, DELIVERY_SCOOTER_ID, DELIVERY_SCOOTER_PAINT } from '../page/delivery-vehicles.ts'
import { wasmEncodeRuns } from '../page/fine-core.ts'
import { wornLooks } from '../page/hero-limits.mjs'
import { carColors } from '../page/summon.ts'
import { ROBOTAXI_SERVICES } from '../page/robotaxi-services.ts'
import { onlyPolice } from '../page/traffic-ai.ts'
import { resolveSculptedPackage } from './factory-car.ts'
import { findMissingValetPortraits } from './valet-podium.ts'
import type { Motor } from '../page/living.ts'
import type { KeptRecord, LibraryIndex } from './cars.ts'
import type { ShippedRecord } from './factory-car.ts'
import type { CoarseRuns } from './shapes.ts'

/** A vehicle's file in `engine/page/valet/`, as this module writes it. A mesh car has no `fine`. */
export interface ValetRecord {
  name: string
  controls?: string
  powertrain?: string
  size: readonly number[]
  motor?: Motor
  seats?: readonly (readonly number[])[]
  eye?: readonly number[]
  body: CoarseRuns
  fine?: (CoarseRuns & { size: readonly number[]; per: number })[]
  detail?: KeptRecord['detail']
}

export function parseValetFleetArgs(argv = process.argv.slice(2)) {
  const sculptedDirs: string[] = []
  let cars: string | null = null, assets: string | null = null, portraits: string | null = null, strict = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--sculpted-dir' && argv[i + 1]) sculptedDirs.push(resolve(argv[++i]))
    else if (a === '--assets' && argv[i + 1]) assets = resolve(argv[++i])
    else if (a === '--portraits') portraits = 'missing'
    else if (a.startsWith('--portraits=')) portraits = a.slice('--portraits='.length) || 'missing'
    else if (a === '--strict') strict = true
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`)
    else if (!cars) cars = resolve(a)
    else throw new Error(`unexpected argument ${a}`)
  }
  if (!cars) throw new Error('Pass the pinned SF release cars directory')
  if (portraits && portraits !== 'missing' && portraits !== 'all') throw new Error(`--portraits must be missing or all (got ${portraits})`)
  return { cars, sculptedDirs, assets, portraits, strict }
}

const here = fileURLToPath(new URL('.', import.meta.url))
const valetPath = fileURLToPath(new URL('../page/valet/', import.meta.url))
const rolesPath = fileURLToPath(new URL('../test/fixtures/valet-roles/', import.meta.url))

function hasSculptedPack(id: string, sculptedDirs: string[]) {
  return sculptedDirs.some((dir) => Boolean(resolveSculptedPackage(dir, id)))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const opts = parseValetFleetArgs(process.argv.slice(2))
  const models: Record<string, string> = {}
  const mesh: string[] = []
  const free = [DELIVERY_SCOOTER_ID]

  function keep(id: string, data: ValetRecord) {
    models[id] = data.name
    writeFileSync(join(valetPath, `${id}.json`), JSON.stringify(data))
  }

  // Both files are the release's own (cars.ts and factory-car.ts write them). `as unknown as string`: JSON.parse turns
  // whatever it is given into text, and a Buffer's text is its UTF-8.
  for (const { id, path } of (JSON.parse(readFileSync(join(opts.cars, 'index.json')) as unknown as string) as LibraryIndex).cars) {
    // `as unknown as string`: as above, JSON.parse reads the Buffer as its text.
    const rec: ShippedRecord & Pick<ValetRecord, 'powertrain' | 'detail'> = JSON.parse(readFileSync(join(opts.cars, path)) as unknown as string)
    // A bus or tram keeps what a player drives in `drive` (factory-car.ts).
    const { controls, size, motor, seats, eye, body, looks, detail, powertrain } = { ...rec, ...rec.drive }
    const { heroMesh, husk, sculpted } = rec
    // Older city pins named the car after its operator.
    const service = ROBOTAXI_SERVICES.find(s => s.id === id && s.name === rec.name)
    const name = service?.vehicleName ?? rec.drive?.name ?? rec.name
    if (controls !== 'drive' || onlyPolice({ ...rec, id })) continue
    if (heroMesh || husk || sculpted || hasSculptedPack(id, opts.sculptedDirs)) {
      mesh.push(id)
      keep(id, { name, controls, ...(powertrain ? { powertrain } : {}), size, motor, seats, eye, body })
      continue
    }
    // A car drawn in cells has its looks: `wornLooks` would throw without them.
    keep(id, { name, controls, ...(powertrain ? { powertrain } : {}), size, motor, seats, eye, body, fine: wornLooks(looks!), detail })
  }

  function pack(cells: ArrayLike<number>) {
    const encoded = wasmEncodeRuns(Uint16Array.from(cells))
    if (!encoded) throw new Error('Build engine/page/core.wasm first')
    return { ...encoded, roles: encoded.palette.map(kind => kind === DELIVERY_SCOOTER_PAINT ? 'paint' : '') }
  }

  // Always include the Delivery Scooter as a free Valet vehicle (#1087). If the pinned release
  // already provides a sculpted scooter, keep that entry; otherwise check --sculpted-dir, else the cell-drawn scooter.
  if (!models[DELIVERY_SCOOTER_ID]) {
    // Only mark the fallback scooter as mesh when <cars>/scooter.json exists too (local-ui fetches meshFleet from cars/).
    const scooterHasMesh = existsSync(join(opts.cars, `${DELIVERY_SCOOTER_ID}.json`)) && hasSculptedPack(DELIVERY_SCOOTER_ID, opts.sculptedDirs)
    const { cells, fine, ...data } = buildDeliveryScooter(defaultUpgrades())
    if (scooterHasMesh) {
      mesh.push(DELIVERY_SCOOTER_ID)
      keep(DELIVERY_SCOOTER_ID, { ...data, body: pack(cells) })
    } else {
      // `buildDeliveryScooter` always gives it fine parts, with their cells as a list and not as runs.
      keep(DELIVERY_SCOOTER_ID, { ...data, body: pack(cells), fine: fine!.map(({ cells, ...part }) => ({ ...part, ...pack(cells as Uint16Array) })) })
    }
  }

  // A car the release no longer has leaves the garage with its portraits and role fixture.
  for (const file of readdirSync(valetPath)) {
    const id = file.match(/^(.+)\.json$/)?.[1]
    if (!id || models[id]) continue
    for (const gone of readdirSync(valetPath)) if (gone === file || (gone.startsWith(`${id}-`) && gone.endsWith('.webp'))) rmSync(join(valetPath, gone))
    rmSync(join(rolesPath, `${id}.png`), { force: true })
  }
  writeFileSync(new URL('../page/valet-models.ts', import.meta.url),
    '// Generated from the drivable street fleet and free Delivery Scooter by sf/valet-fleet.ts.\nexport const fleetModels = ' +
    JSON.stringify(models, null, 2) + ' as const\n' +
    '/** The fleet\'s mesh cars (#584): summoned from the release\'s cars folder, where their mesh files are. */\n' +
    'export const meshFleet: readonly string[] = ' + JSON.stringify(mesh) + '\n' +
    '/** Vehicles always available for free in the player\'s Valet (#1087). */\n' +
    'export const freeValetModels: readonly string[] = ' + JSON.stringify(free) + '\n')

  const allModels = Object.keys(models)
  const colors = Object.keys(carColors)
  let missing = findMissingValetPortraits({ models: allModels, mesh, colors, outDir: valetPath, rolesOutDir: rolesPath })

  if (opts.portraits) {
    const meshTodo = opts.portraits === 'all' ? mesh : missing.missingMeshIds
    const cellTodo = opts.portraits === 'all' ? allModels.filter((m) => !mesh.includes(m)) : missing.missingCellIds
    if (meshTodo.length) {
      const podiumArgs = [
        join(here, 'valet-podium.ts'),
        '--assets', opts.assets ?? opts.cars,
        ...opts.sculptedDirs.flatMap((d) => ['--sculpted-dir', d]),
        ...meshTodo,
      ]
      execFileSync(process.execPath, podiumArgs, { stdio: 'inherit' })
    }
    if (cellTodo.length) {
      execFileSync(process.execPath, [join(here, 'valet-portraits.ts'), ...cellTodo], { stdio: 'inherit' })
    }
    missing = findMissingValetPortraits({ models: allModels, mesh, colors, outDir: valetPath, rolesOutDir: rolesPath })
  }

  if (missing.missingMeshIds.length || missing.missingCellIds.length) {
    const hints = [
      ...(missing.missingMeshIds.length ? [`node engine/sf/valet-podium.ts ${missing.missingMeshIds.join(' ')}`] : []),
      ...(missing.missingCellIds.length ? [`node engine/sf/valet-portraits.ts ${missing.missingCellIds.join(' ')}`] : []),
    ].join('; ')
    const msg = `valet-fleet: missing portraits/role fixtures (${missing.missingFiles.length} file(s)): run ${hints}`
    if (opts.strict || opts.portraits) throw new Error(msg)
    console.warn(`warn: ${msg}`)
  }
}
