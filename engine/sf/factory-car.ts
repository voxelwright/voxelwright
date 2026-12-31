// A Factory car travels as one playable record and its content-addressed assets.
// Role, spawn source and ownership never enter the recipe or select a mesh.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { inspectHuskPackFile } from './husk-read.ts'
import { inspectWheelPackFile } from './wheel-pack.ts'
import { inspectSculptedGlbFile, inspectVlodFile, isHashedGlbName, isHashedVlodName, isValidSculptedId } from './vlod-read.ts'
import { clearRoad } from './coarse-core.ts'
import { HUSK_ANIM_ID } from '../page/husk-car.ts'
import { withCurb } from '../page/living/motor.ts'
import { isValidWheelId } from '../page/wheel-pack.ts'
import type { HuskHeader } from '../page/husk-view.ts'
import type { Motor } from '../page/living.ts'
import type { KeptLook, LibraryIndex } from './cars.ts'
import type { CoarseRuns, Vec3 } from './shapes.ts'

/** A file of a release's `cars/` directory, by the name its content gives it. */
export interface PackRef { url: string; sha256: string; bytes?: number }
export interface HuskRefs { desktop: PackRef; phone: PackRef; wheel?: PackRef }
/** What one level of a sculpted car costs to draw. */
export interface TierCost { level: number; triangles: number; draws: number; shadowTriangles: number }
/** A sculpted car's files, as its record names them. `lods` are L1 to L4. */
export interface SculptedRefs { format?: string; base: PackRef; hi: PackRef; lods?: PackRef[]; understructure?: PackRef; fit?: number; tiers?: TierCost[] }
/**
 * A vehicle's file in a release, and the record that Factory assembly writes for one. The checks below look at what a
 * car is driven with before it is taken in. `drive` is the driving core of a vehicle that the street keeps on a route.
 */
export interface ShippedRecord {
  name: string
  kind: string
  size: Vec3
  body: CoarseRuns
  motor?: Motor
  controls?: string
  seats?: number[][]
  eye?: number[]
  looks?: KeptLook[]
  variants?: { name: string }[]
  coreFrom?: string
  husk?: HuskRefs
  sculpted?: SculptedRefs
  drive?: Partial<ShippedRecord>
  /** The files of a retired hero mesh, which older releases still name. */
  heroMesh?: PackRef
  heroLod1?: PackRef
  heroSurfaceMask?: PackRef
  heroSubMeshes?: ({ descriptor?: PackRef } | null)[]
}
/** `car-meta.json`, which stands beside a car's record. */
interface CarMeta { id?: string; title?: string }
type PartLabel = 'base' | 'hi' | 'understructure' | (typeof LOD_GLBS)[number]
interface PartDigest { sha256?: string; bytes?: number }
/** The manifest a sculpted package may carry: a digest for each file, by its label or as `<label>Sha`. */
type SculptedManifest = { fit?: number; lods?: PartDigest[] } & Partial<Record<PartLabel, PartDigest> & Record<`${PartLabel}Sha`, string>>
/** Where a sculpted package's files are. */
export interface SculptedPackage {
  dir: string
  basePath: string
  hiPath: string
  lodPaths?: string[]
  corePath: string | null
  metaPath: string | null
  manifestPath: string | null
  understructurePath: string | null
}
/** A file to take in, the name it goes by, and what it must be where somebody wrote that down. */
export interface SculptedFile { file: string; name: string; url?: string; sha256?: string; bytes?: number }
/** A sculpted car's files with their digests: a local package (`localSculptedAssets`) or a release's (`sculptedAssets`). */
export interface SculptedFiles {
  id: string
  source?: 'local'
  format?: string
  fit?: number
  tiers?: TierCost[]
  base: SculptedFile
  hi: SculptedFile
  lods?: SculptedFile[]
  understructure?: SculptedFile
}
/** What the readers of vlod-read.ts say of a file. Only a base has `tiers` and a name. */
interface SculptedFileInfo { sha256: string; bytes: number; name?: string | null; tiers?: TierCost[] }

const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
/** Unchecked: each caller says what the file holds and who wrote it. */
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
/** Kinds with a closed cabin, whose front doors must open. A bus, tram, kart or scooter is boarded without them. */
const DOORED = new Set(['car', 'robotaxi'])
const LOD_GLBS = ['traffic', 'L2', 'L3', 'L4'] as const
const sculptedName = (id: string, label: string) => `${id}_${label}.${label === 'base' ? 'vlod' : 'glb'}`

export function checkEntry(header: Pick<HuskHeader, 'doors' | 'levels'>) {
  for (const [key, group, name, side] of [['fl', HUSK_ANIM_ID.DOOR_FL, 'driver', -1], ['fr', HUSK_ANIM_ID.DOOR_FR, 'passenger', 1]] as const) {
    const hinge = header.doors?.[key]?.hinge
    if (!Array.isArray(hinge) || hinge.length !== 3 || !hinge.every(Number.isFinite) || side * hinge[2] <= 0) {
      throw new Error(`Missing ${name} door hinge. Rerun Factory assembly and packing.`)
    }
    // Every pack since version 2 lists its levels.
    for (const level of header.levels!.filter((l) => l.level <= 3)) {
      const moves = (part: string, glass: boolean) => level.parts.find((p) => p.name === part)?.animRanges?.some(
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
export function checkLamps(header: Pick<HuskHeader, 'lamps'>, long: number) {
  for (const [name, end] of [['head', 1], ['tail', -1]] as const) for (const at of header.lamps?.[name] ?? []) {
    if (at && end * at[0] < long) throw new Error(`The ${name} lamps' centre is ${(end * at[0] / 40).toFixed(2)} m from the middle of a car ${long / 10} m long. Check the mask map and pack the car again.`)
  }
}

/** A car that nobody has weighed weighs its solid cells, some fifty tonnes, and throws everything it touches. */
export function checkWeight(id: string, motor: Motor) {
  // Nothing at all is not above 0 either.
  if (!(withCurb(motor, id).mass?.mass! > 0)) throw new Error(`${id} has no weight: add its kerb weight to CURB in engine/page/living/motor.ts`)
}

export function addFactoryCar(lib: string, garage: string, id: string) {
  if (!isValidSculptedId(id)) throw new Error('Invalid Factory car id')
  if (resolveSculptedPackage(garage, id)) return addSculptedCar(lib, garage, id)
  const dir = join(garage, id)
  // Factory assembly wrote both. The checks after this look at what a car is driven with.
  const meta: CarMeta = json(join(dir, 'car-meta.json'))
  const record: ShippedRecord = json(join(dir, id + '.json'))
  if (meta.id !== id || record.coreFrom !== 'mesh' || !record.body?.runs || !record.motor || !record.eye || !record.seats?.length) {
    throw new Error(`${id} needs its own reviewed Factory core`)
  }
  checkWeight(id, record.motor)
  const wheel = record.motor.wheels?.wheelId
  const assets = new Map<string, Uint8Array>()
  function keep(bytes: Uint8Array): PackRef {
    const sha256 = hash(bytes), url = sha256 + '.bin'
    assets.set(url, bytes)
    return { url, sha256 }
  }
  const pack = (suffix: string) => {
    const name = id + suffix
    const bytes = readFileSync(join(dir, name))
    const { header, variant } = inspectHuskPackFile(name, bytes, { release: true })
    if (header.variant !== variant || header.wheelId !== wheel) throw new Error(`Mismatched Factory pack ${name}`)
    if (DOORED.has(record.kind)) checkEntry(header)
    checkLamps(header, record.size[0])
    return keep(bytes)
  }
  // A core built before this rule still has cells on the road.
  clearRoad(record as ShippedRecord & { motor: Motor }) // refused above without a motor
  record.name = meta.title || id
  record.husk = { desktop: pack('.bin'), phone: pack('.phone.bin') }
  if (wheel) {
    if (!isValidWheelId(wheel)) throw new Error('Invalid Factory wheel id')
    const bytes = readFileSync(join(dir, wheel + '.wheel.bin'))
    inspectWheelPackFile(wheel + '.bin', bytes)
    record.husk.wheel = keep(bytes)
  }
  const indexPath = join(lib, 'index.json'), index: LibraryIndex = json(indexPath)
  const path = id + '.json'
  // A vehicle on a route (bus, tram) has no motor, and the street keeps it on its route by that. Its record takes the
  // mesh, and the driving core stands beside it in `drive`, for a player who takes one from the Valet.
  const live: ShippedRecord | null = index.cars.some((c) => c.id === id) ? json(join(lib, path)) : null
  let out: ShippedRecord = record
  if (live && !live.motor) {
    if (live.kind !== record.kind) throw new Error(`${id} is a ${live.kind} in the release, not a ${record.kind}`)
    const { husk, kind, looks, variants, coreFrom, ...drive } = record
    out = { ...live, husk, drive }
  }
  const body = JSON.stringify(out)
  const row = { id, name: out.name, kind: out.kind, size: out.size, front: out.motor?.front ?? 0,
    variants: (out.variants ?? []).map((v) => v.name), path, bytes: Buffer.byteLength(body), sha256: hash(body) }
  const i = index.cars.findIndex((c) => c.id === id)
  if (i < 0) index.cars.push(row)
  else index.cars[i] = row
  for (const [url, bytes] of assets) writeFileSync(join(lib, url), bytes)
  writeFileSync(join(lib, path), body)
  writeFileSync(indexPath, JSON.stringify(index, null, 1))
}

// Resolve the pinned assets into the same named inputs as the local --husk and --wheel options.
export function factoryAssets(lib: string, id: string, record: Pick<ShippedRecord, 'husk' | 'motor' | 'drive'>) {
  if (!record.husk?.desktop) return []
  const file = (ref: PackRef, name: string, wheel = false) => {
    if (!/^[a-f0-9]{64}$/.test(ref?.sha256) || ref.url !== ref.sha256 + '.bin') throw new Error(`Invalid pack for ${id}`)
    return { file: join(lib, ref.url), name, wheel, sha256: ref.sha256 }
  }
  const result = [file(record.husk.desktop, id + '.bin'), file(record.husk.phone, id + '.phone.bin')]
  const wheel = (record.motor ?? record.drive?.motor)?.wheels?.wheelId
  if (wheel || record.husk.wheel) {
    // Either may be missing where only the other is there: both checks refuse that.
    if (!isValidWheelId(wheel!)) throw new Error(`Invalid wheel for ${id}`)
    result.push(file(record.husk.wheel!, wheel + '.bin', true))
  }
  return result
}

/**
 * Locates a checked 5-tier sculpted vehicle package (`<id>_base.vlod` + `<id>_hi.glb`, optional L1-L4 GLBs, under-structure
 * and core/manifest files) inside `sourceDir/<id>` (where generic names `base.vlod` / `hi.glb` are also accepted) or
 * id-prefixed directly under `sourceDir`. Returns `null` when no VLOD1 package is present.
 */
export function resolveSculptedPackage(sourceDir: string, id: string): SculptedPackage | null {
  if (!sourceDir || !isValidSculptedId(id)) return null
  const candidates = [
    { dir: join(resolve(sourceDir), id), allowGeneric: true },
    { dir: resolve(sourceDir), allowGeneric: false },
  ]
  for (const { dir, allowGeneric } of candidates) {
    const baseNames = allowGeneric ? [`${id}_base.vlod`, 'base.vlod'] : [`${id}_base.vlod`]
    const hiNames = allowGeneric ? [`${id}_hi.glb`, 'hi.glb'] : [`${id}_hi.glb`]
    const basePath = baseNames.map((f) => join(dir, f)).find((p) => existsSync(p))
    const hiPath = hiNames.map((f) => join(dir, f)).find((p) => existsSync(p))
    const lodPaths = LOD_GLBS.map(label => join(dir, sculptedName(id, label)))
    const hasLods = lodPaths.some(existsSync)
    if (!basePath && !hiPath && !hasLods) continue
    if (!basePath || !hiPath) {
      throw new Error(`${id}: incomplete sculpted package in ${dir} (needs both ${id}_base.vlod and ${id}_hi.glb)`)
    }
    if (hasLods) {
      const missing = lodPaths.filter(path => !existsSync(path))
      if (missing.length) throw new Error(`${id}: incomplete sculpted L1-L4 GLBs, missing ${missing.join(', ')}`)
    }
    const coreNames = allowGeneric ? [`${id}.json`, 'car-core.json'] : [`${id}.json`]
    const corePath = coreNames.map((f) => join(dir, f)).find((p) => existsSync(p)) ?? null
    const metaPath = allowGeneric ? join(dir, 'car-meta.json') : null
    const manifestNames = allowGeneric
      ? ['vlod-manifest.json', 'sculpted-manifest.json', `${id}-manifest.json`]
      : [`${id}-manifest.json`]
    const manifestPath = manifestNames.map((f) => join(dir, f)).find((p) => existsSync(p)) ?? null
    const underNames = allowGeneric ? [`${id}_understructure.glb`, 'understructure.glb'] : [`${id}_understructure.glb`]
    const understructurePath = underNames.map((f) => join(dir, f)).find((p) => existsSync(p)) ?? null
    return {
      dir,
      basePath,
      hiPath,
      ...(hasLods ? { lodPaths } : {}),
      corePath,
      metaPath: metaPath && existsSync(metaPath) ? metaPath : null,
      manifestPath,
      understructurePath,
    }
  }
  return null
}

/** Give loose imports and --sculpted-dir builds the same file names and expected digests. */
export function localSculptedAssets(id: string, pkg: SculptedPackage, core?: Pick<ShippedRecord, 'sculpted'>): SculptedFiles {
  const manifest: SculptedManifest | null = pkg.manifestPath ? json(pkg.manifestPath) : null
  let fit = manifest?.fit
  if (fit == null && pkg.corePath) fit = (core ?? json(pkg.corePath))?.sculpted?.fit
  const lods = manifest?.lods
  if (lods !== undefined && (!pkg.lodPaths || !Array.isArray(lods) ||
      lods.length !== LOD_GLBS.length || lods.some(lod => typeof lod?.sha256 !== 'string'))) {
    throw new Error(`${id}: sculpted manifest must list SHA-256 for all four L1-L4 GLBs`)
  }
  const part = (file: string, label: PartLabel, expected: PartDigest | undefined = manifest?.[label]) => ({
    file, name: sculptedName(id, label), sha256: expected?.sha256 ?? manifest?.[label + 'Sha' as `${PartLabel}Sha`], bytes: expected?.bytes,
  })
  return {
    id, source: 'local', fit,
    base: part(pkg.basePath, 'base'),
    hi: part(pkg.hiPath, 'hi'),
    ...(pkg.lodPaths ? { lods: pkg.lodPaths.map((file, i) => part(file, LOD_GLBS[i], lods?.[i])) } : {}),
    ...(pkg.understructurePath ? { understructure: part(pkg.understructurePath, 'understructure') } : {}),
  }
}

/** Check every binary before publishing any. The library uses content names, the realm uses versioned model URLs. */
export function prepareSculptedAssets(pkg: SculptedFiles, { realm = false, release = true }: { realm?: boolean; release?: boolean } = {}) {
  const files = new Map<string, Uint8Array<ArrayBuffer>>()
  const keep = ({ file, name, sha256: expected, bytes: expectedBytes }: SculptedFile, inspect: (name: string, data: NonSharedBuffer, options: { release?: boolean }) => SculptedFileInfo = inspectSculptedGlbFile) => {
    const data = readFileSync(file)
    const info = inspect(name, data, { release })
    const { sha256, bytes } = info
    if (expected !== undefined && sha256 !== expected) {
      const why = pkg.source === 'local' ? `differs from manifest (${expected})` : 'mismatch'
      throw new Error(`${pkg.id}: ${name} SHA-256 (${sha256}) ${why}`)
    }
    if (expectedBytes !== undefined && bytes !== expectedBytes) throw new Error(`${pkg.id}: ${name} byte count mismatch`)
    const key = realm ? name : sha256 + extname(name)
    files.set(key, data)
    const url = realm ? `sculpted/${name}?v=${sha256.slice(0, 12)}` : key
    return { ref: { url, sha256, bytes }, info }
  }
  const base = keep(pkg.base, inspectVlodFile)
  const sculpted: SculptedRefs = {
    format: 'vlod1',
    base: base.ref,
    hi: keep(pkg.hi).ref,
    ...(pkg.lods ? { lods: pkg.lods.map((part) => keep(part).ref) } : {}),
    ...(pkg.understructure ? { understructure: keep(pkg.understructure).ref } : {}),
    ...(Number.isFinite(Number(pkg.fit)) && Number(pkg.fit) > 0 ? { fit: Number(pkg.fit) } : {}),
  }
  return { files, sculpted, baseInfo: base.info }
}

/** True when a car record carries sculpted VLOD1 sidecars with no fallback HSK1/HMS1 exterior mesh. */
export const isPureSculptedOnly = (record: Partial<ShippedRecord> | null | undefined) => Boolean(record?.sculpted && !record?.husk && !record?.heroMesh)

/**
 * Imports a checked 5-tier sculpted vehicle package (`<id>_base.vlod` + `<id>_hi.glb` + fitted core JSON, plus optional
 * L1-L4 and understructure GLBs) into an SF release `cars/` library directory, content-addressing each binary by SHA-256.
 * By default (`dropHusk: false`), preserves an existing live record's `husk` pack alongside `sculpted` so traffic,
 * Valet, and Car Podium stay playable until the VLOD1 runtime consumer (#2163) takes over; pass `{ dropHusk: true }`
 * once that cutover is active.
 */
export function addSculptedCar(lib: string, sourceDir: string, id: string, { dropHusk = false }: { dropHusk?: boolean } = {}) {
  if (!isValidSculptedId(id)) throw new Error('Invalid sculpted car id')
  const pkg = resolveSculptedPackage(sourceDir, id)
  if (!pkg) throw new Error(`${id}: no sculpted package (${id}_base.vlod + ${id}_hi.glb) found in ${sourceDir}`)
  if (!pkg.corePath) throw new Error(`${id}: missing fitted core record (${id}.json or car-core.json) in ${pkg.dir}`)

  // The car's own core, which the check below looks through.
  const record: ShippedRecord = json(pkg.corePath)
  const meta: CarMeta | null = pkg.metaPath ? json(pkg.metaPath) : null
  if (meta?.id && meta.id !== id) throw new Error(`${id}: car-meta.json id (${meta.id}) does not match ${id}`)
  if (
    !record?.body?.runs ||
    !Array.isArray(record.size) || record.size.length !== 3 || !record.size.every((n) => Number.isFinite(n) && n > 0) ||
    !record.motor ||
    !record.eye ||
    !record.seats?.length
  ) {
    throw new Error(`${id}: sculpted car core must include body.runs, size[3], motor, eye, and seats`)
  }
  checkWeight(id, record.motor)

  const { files, sculpted, baseInfo } = prepareSculptedAssets(localSculptedAssets(id, pkg, record))
  // `inspectVlodFile` refuses a base without its tiers.
  sculpted.tiers = baseInfo.tiers!.map(({ level, triangles, draws, shadowTriangles }) => ({ level, triangles, draws, shadowTriangles }))
  clearRoad(record as ShippedRecord & { motor: Motor }) // refused above without a motor
  const { husk: recordHusk, heroMesh: _dropHero, heroLod1: _dropLod1, heroSurfaceMask: _dropMask, heroSubMeshes: _dropSubs, ...cleanRecord } = record
  cleanRecord.name = meta?.title || record.name || baseInfo.name || id
  cleanRecord.kind = cleanRecord.kind || 'car'
  cleanRecord.controls = cleanRecord.controls || 'drive'
  cleanRecord.coreFrom = 'sculpted'
  cleanRecord.sculpted = sculpted

  const indexPath = join(lib, 'index.json'), index: LibraryIndex = json(indexPath)
  const path = `${id}.json`
  const live: ShippedRecord | null = index.cars.some((c) => c.id === id) ? json(join(lib, path)) : null
  const preservedHusk = !dropHusk ? (live?.husk ?? recordHusk) : undefined
  if (preservedHusk) (cleanRecord as ShippedRecord).husk = preservedHusk
  let out: ShippedRecord = cleanRecord
  if (live && !live.motor) {
    if (live.kind !== cleanRecord.kind) throw new Error(`${id} is a ${live.kind} in the release, not a ${cleanRecord.kind}`)
    const { sculpted: sc, husk: _h, kind, looks, variants, coreFrom, ...drive } = cleanRecord as ShippedRecord
    const { husk: liveHusk, ...liveBase } = live
    out = { ...liveBase, ...(dropHusk ? {} : liveHusk ? { husk: liveHusk } : {}), sculpted: sc, drive }
  }
  const body = JSON.stringify(out)
  const row = {
    id,
    name: out.name,
    kind: out.kind,
    size: out.size,
    front: out.motor?.front ?? 0,
    variants: (out.variants ?? []).map((v) => v.name),
    path,
    bytes: Buffer.byteLength(body),
    sha256: hash(body),
  }
  const i = index.cars.findIndex((c) => c.id === id)
  if (i < 0) index.cars.push(row)
  else index.cars[i] = row
  for (const [url, bytes] of files) writeFileSync(join(lib, url), bytes)
  writeFileSync(join(lib, path), body)
  writeFileSync(indexPath, JSON.stringify(index, null, 1))
  return { id, sculpted, record: out }
}

/** Resolves pinned sculpted-car sidecars (`<sha256>.vlod` + `<sha256>.glb` + optional L1-L4 and understructure) from a release `cars/` dir. */
export function sculptedAssets(lib: string, id: string, record: Partial<ShippedRecord> | null | undefined): SculptedFiles | null {
  const sc = record?.sculpted
  if (!sc) return null
  if (sc.format && sc.format !== 'vlod1') throw new Error(`Unsupported sculpted format for ${id}: ${sc.format}`)
  if (!isValidSculptedId(id)) throw new Error('Invalid sculpted car id')
  if (sc.lods !== undefined && (!Array.isArray(sc.lods) || sc.lods.length !== LOD_GLBS.length)) {
    throw new Error(`Invalid sculpted lods for ${id}: expected L1-L4`)
  }
  // The record is not checked before this: an entry that is missing has no name, and the check of the name refuses it.
  const ref = (entry: PackRef, label: string) => {
    const name = sculptedName(id, label), ext = extname(name)
    const okName = ext === '.vlod' ? isHashedVlodName(entry?.url) : isHashedGlbName(entry?.url)
    if (!okName || entry.url !== `${entry.sha256}${ext}`) {
      throw new Error(`Invalid sculpted ${label} ref for ${id}`)
    }
    return { file: join(lib, entry.url), url: entry.url, name, sha256: entry.sha256, bytes: entry.bytes }
  }
  return {
    id,
    format: 'vlod1',
    ...(Number.isFinite(Number(sc.fit)) && Number(sc.fit) > 0 ? { fit: Number(sc.fit) } : {}),
    ...(Array.isArray(sc.tiers) ? { tiers: sc.tiers } : {}),
    base: ref(sc.base, 'base'),
    hi: ref(sc.hi, 'hi'),
    ...(sc.lods ? { lods: LOD_GLBS.map((label, i) => ref(sc.lods![i], label)) } : {}),
    ...(sc.understructure ? { understructure: ref(sc.understructure, 'understructure') } : {}),
  }
}
