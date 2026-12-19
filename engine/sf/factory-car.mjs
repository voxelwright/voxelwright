// A Factory car travels as one playable record and its content-addressed assets.
// Role, spawn source and ownership never enter the recipe or select a mesh.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inspectHuskPackFile } from './husk-read.mjs'
import { inspectWheelPackFile } from './wheel-pack.mjs'
import { clearRoad } from './coarse-core.mjs'
import { HUSK_ANIM_ID } from '../page/husk-car.ts'
import { withCurb } from '../page/living/motor.ts'
import { isValidWheelId } from '../page/wheel-pack.ts'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
/** Kinds with a closed cabin, whose front doors must open. A bus, tram, kart or scooter is boarded without them. */
const DOORED = new Set(['car', 'robotaxi'])

export function checkEntry(header) {
  for (const [key, group, name, side] of [['fl', HUSK_ANIM_ID.DOOR_FL, 'driver', -1], ['fr', HUSK_ANIM_ID.DOOR_FR, 'passenger', 1]]) {
    const hinge = header.doors?.[key]?.hinge
    if (!Array.isArray(hinge) || hinge.length !== 3 || !hinge.every(Number.isFinite) || side * hinge[2] <= 0) {
      throw new Error(`Missing ${name} door hinge. Rerun Factory assembly and packing.`)
    }
    for (const level of header.levels.filter(l => l.level <= 3)) {
      const moves = (part, glass) => level.parts.find(p => p.name === part)?.animRanges?.some(
        ([, pane, anim, , count]) => anim === group && count > 0 && (pane >= 0) === glass)
      if (level.level >= 2) {
        if (!moves('outside', false)) throw new Error(`L${level.level} shadow mesh needs a moving ${name} door`)
      } else if (!moves('cabin', false) || !moves('outside', false) || !moves('outside', true)) {
        throw new Error(`L${level.level} ${name} door needs attached trim, skin and glass`)
      }
    }
  }
}

/** A car's beams start at these centres, so they lie in the half of each end that is nearer the bumper. `long` is the body's length in 10 cm cells. */
export function checkLamps(header, long) {
  for (const [name, end] of [['head', 1], ['tail', -1]]) for (const at of header.lamps?.[name] ?? []) {
    if (at && end * at[0] < long) throw new Error(`The ${name} lamps' centre is ${(end * at[0] / 40).toFixed(2)} m from the middle of a car ${long / 10} m long. Check the mask map and pack the car again.`)
  }
}

/** A car that nobody has weighed weighs its solid cells, some fifty tonnes, and throws everything it touches. */
export function checkWeight(id, motor) {
  if (!(withCurb(motor, id).mass?.mass > 0)) throw new Error(`${id} has no weight: add its kerb weight to CURB in engine/page/living/motor.ts`)
}

export function addFactoryCar(lib, garage, id) {
  if (!/^[a-z0-9_-]{1,64}$/.test(id)) throw new Error('Invalid Factory car id')
  const dir = join(garage, id)
  const meta = json(join(dir, 'car-meta.json'))
  const record = json(join(dir, id + '.json'))
  if (meta.id !== id || record.coreFrom !== 'mesh' || !record.body?.runs || !record.motor || !record.eye || !record.seats?.length) {
    throw new Error(`${id} needs its own reviewed Factory core`)
  }
  checkWeight(id, record.motor)
  const wheel = record.motor.wheels?.wheelId
  const assets = new Map()
  function keep(bytes) {
    const sha256 = hash(bytes), url = sha256 + '.bin'
    assets.set(url, bytes)
    return { url, sha256 }
  }
  const pack = suffix => {
    const name = id + suffix
    const bytes = readFileSync(join(dir, name))
    const { header, variant } = inspectHuskPackFile(name, bytes, { release: true })
    if (header.variant !== variant || header.wheelId !== wheel) throw new Error(`Mismatched Factory pack ${name}`)
    if (DOORED.has(record.kind)) checkEntry(header)
    checkLamps(header, record.size[0])
    return keep(bytes)
  }
  // A core built before this rule still has cells on the road.
  clearRoad(record)
  record.name = meta.title || id
  record.husk = { desktop: pack('.bin'), phone: pack('.phone.bin') }
  if (wheel) {
    if (!isValidWheelId(wheel)) throw new Error('Invalid Factory wheel id')
    const bytes = readFileSync(join(dir, wheel + '.wheel.bin'))
    inspectWheelPackFile(wheel + '.bin', bytes)
    record.husk.wheel = keep(bytes)
  }
  const indexPath = join(lib, 'index.json'), index = json(indexPath)
  const path = id + '.json'
  // A vehicle on a route (bus, tram) has no motor, and the street keeps it on its route by that. Its record takes the
  // mesh, and the driving core stands beside it in `drive`, for a player who takes one from the Valet.
  const live = index.cars.some(c => c.id === id) ? json(join(lib, path)) : null
  let out = record
  if (live && !live.motor) {
    if (live.kind !== record.kind) throw new Error(`${id} is a ${live.kind} in the release, not a ${record.kind}`)
    const { husk, kind, looks, variants, coreFrom, ...drive } = record
    out = { ...live, husk, drive }
  }
  const body = JSON.stringify(out)
  const row = { id, name: out.name, kind: out.kind, size: out.size, front: out.motor?.front ?? 0,
    variants: (out.variants ?? []).map(v => v.name), path, bytes: Buffer.byteLength(body), sha256: hash(body) }
  const i = index.cars.findIndex(c => c.id === id)
  if (i < 0) index.cars.push(row)
  else index.cars[i] = row
  for (const [url, bytes] of assets) writeFileSync(join(lib, url), bytes)
  writeFileSync(join(lib, path), body)
  writeFileSync(indexPath, JSON.stringify(index, null, 1))
}

// Resolve the pinned assets into the same named inputs as the local --husk and --wheel options.
export function factoryAssets(lib, id, record) {
  if (!record.husk?.desktop) return []
  const file = (ref, name, wheel = false) => {
    if (!/^[a-f0-9]{64}$/.test(ref?.sha256) || ref.url !== ref.sha256 + '.bin') throw new Error(`Invalid pack for ${id}`)
    return { file: join(lib, ref.url), name, wheel, sha256: ref.sha256 }
  }
  const result = [file(record.husk.desktop, id + '.bin'), file(record.husk.phone, id + '.phone.bin')]
  const wheel = (record.motor ?? record.drive?.motor)?.wheels?.wheelId
  if (wheel || record.husk.wheel) {
    if (!isValidWheelId(wheel)) throw new Error(`Invalid wheel for ${id}`)
    result.push(file(record.husk.wheel, wheel + '.bin', true))
  }
  return result
}
