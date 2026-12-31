// Compare two private L0 bakes made with the same core, with and without the
// added tenant intervals. Positions and dimensions here are 10 cm cells.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { RUN, RUN_FLOATS } from '../page/shop-joinery.ts'
import { BODY } from '../page/person.ts'
import { MAT } from '../page/ray-hit.ts'
import type { CoreSubset } from '../page/core-abi.d.ts'
import type { ReleaseManifest, ReleasePointer } from '../sf/place-rules.ts'

/** A square of the city in cells. North is the lesser z. */
export type Bounds = [west: number, north: number, east: number, south: number]
/** A place in a wall: where it is, the way the wall looks (a unit vector) and the height of its threshold. */
export interface WallPlace { x: number; z: number; nx: number; nz: number; grade: number }
/** A shop front, stoop or garage as the core fits it to a wall. */
export interface StreetFace extends WallPlace { form: number; /** How far its landing is over the threshold. */ rise: number; width: number; height: number }
/** What the comparison asks of a bake's cells. */
export type WorldCells = Pick<CoreSubset<'world_kind' | 'world_stops'>, 'world_kind' | 'world_stops'>
/** What was read of one bake. */
export interface EntranceSurvey { release: string; /** Digests of the street's marks, kerbs and bridges. */ overlays: string[]; faces: Map<string, StreetFace>; core: WorldCells }

/** A use of part of a building's street wall (frontage_segments.py `inventory`). `lo`, `hi` and `entrance` are cells along the wall from `start`. */
export interface FrontageSegment {
  edge: number
  start: [x: number, z: number]
  end: [x: number, z: number]
  lo: number
  hi: number
  entrance: number
  grade: number
  /** 0 unknown, 1 a shop, 2 a garage, 3 loading, 4 a lobby, 5 the way into a home (frontage_trial.py). */
  use: number
  /** What told of it: `entryFlag`, `possibleLastBay`, `places` and so on. */
  source: string
}
export interface FrontageBuilding { parent: number; segments: FrontageSegment[] }
/** An entrance that has to stay as it was. */
export interface ReservedEntry extends WallPlace { form: number; source: string }
/** A shop that has to appear, from `lo` to `hi` cells along the wall from its door. */
export interface ShopSpan extends WallPlace { lo: number; hi: number }
export interface EntranceTargets { entries: ReservedEntry[]; shops: ShopSpan[] }

/** A study's comparison.json (north_beach_stage.py): the releases before and after, and how they were made. */
export interface StudyPins {
  before: string
  after: string
  study: {
    square: string
    experiment: string
    manualPhotoNotes: boolean
    placesSha256: string
    /** Only a study that staged a core of its own. */
    coreSha256?: string
    before: { sha256: string }
    after: { sha256: string }
  }
}

/** What a survey calls in the core. */
type EntranceLoader = 'bay_marks' | 'bay_kerbs' | 'bay_bridges' | 'bay_load'
type EntranceCore = CoreSubset<EntranceLoader | 'bay_begin' | 'bay_room' | 'bay_marks_room' | 'bay_street_faces_local' | 'bay_street_face_count' | 'world_kind' | 'world_stops'>

const SHOP = 0, STOOP = 17, GARAGE = 25
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
// (JSON.parse reads a file's bytes as their text, here and below.)
const json = (path: string) => JSON.parse(readFileSync(path) as Buffer & string)

function inside({ x, z }: { x: number; z: number }, [west, north, east, south]: Bounds) {
  return x >= west && x < east && z >= north && z < south
}

// The same camera-relative float may straddle a rounding boundary. Keep
// one observation per 10 cm cell and check that it really is the same face.
export function record(faces: Map<string, StreetFace>, f: StreetFace) {
  assert.ok(Object.values(f).every(Number.isFinite), 'Invalid street face')
  const cell = (v: number) => Math.round(Math.round(v * 100) / 100)
  const key = [f.form, cell(f.x), cell(f.z)].join(',')
  const prior = faces.get(key)
  if (!prior) faces.set(key, f)
  else assert.ok(Math.hypot(prior.x - f.x, prior.z - f.z) < 0.01 &&
    prior.nx === f.nx && prior.nz === f.nz && prior.grade === f.grade &&
    prior.width === f.width && prior.height === f.height && prior.rise === f.rise, 'Conflicting faces at ' + key)
}

function survey(dist: string, module: WebAssembly.Module, bounds: Bounds, pin: string): EntranceSurvey {
  const [west, north, east, south] = bounds
  const root = join(dist, 'sf')
  const { manifest, release }: ReleasePointer = json(join(root, 'current.json'))
  assert.match(release, /^[0-9a-f]{64}$/)
  assert.equal(release, pin, 'Staged release changed')
  assert.equal(manifest, `releases/${release}/manifest.json`)
  const path = join(root, manifest), bytes = readFileSync(path)
  assert.equal(digest(bytes), release, 'Manifest does not match the release pin')
  const { size, tiles } = (JSON.parse(bytes as Buffer & string) as ReleaseManifest).levels.find((l) => l.level === 0)! // every release has its finest level
  assert.ok(Number.isSafeInteger(size) && size > 0, 'Invalid tile size')
  const core = new WebAssembly.Instance(module, {}).exports as EntranceCore // by the generated core-abi.d.ts
  core.bay_begin()
  function load(method: EntranceLoader, data: Uint8Array) {
    const ptr = (method === 'bay_marks' ? core.bay_marks_room : core.bay_room)(data.length)
    assert.ok(ptr, 'Failed to allocate ' + method)
    new Uint8Array(core.memory.buffer, ptr, data.length).set(data)
    assert.ok(core[method]() >= 0, `Failed to load ${method}`)
  }
  const overlays: string[] = []
  for (const [method, file] of [['bay_marks', 'marks-squares.bin'], ['bay_kerbs', 'kerbs.bin'], ['bay_bridges', 'bridges.bin']] as const) {
    const data = readFileSync(join(dist, 'bay', file))
    overlays.push(digest(data))
    load(method, data)
  }
  // Include the pavement outside the study boundary. Missing tiles or a
  // mismatched digest must not make the baseline population smaller.
  for (let i = Math.floor((west-20)/size); i <= Math.floor((east+20)/size); i++) {
    for (let j = Math.floor((north-20)/size); j <= Math.floor((south+20)/size); j++) {
      const key = i + '_' + j, tile = tiles[key]
      assert.equal(tile?.path, 'tiles/0/' + key + '.bay', 'Missing L0 tile ' + key)
      const raw = readFileSync(join(dirname(path), tile.path))
      assert.equal(raw.length, tile.bytes, 'Short L0 tile ' + key)
      assert.equal(digest(raw), tile.sha256, 'Corrupt L0 tile ' + key)
      load('bay_load', raw)
    }
  }

  // The renderer culls back faces. Sample from a grid surrounding the
  // square, so even doors on a tile seam have a view from the street side.
  const faces = new Map<string, StreetFace>()
  const step = 400
  for (let x = west-step; x <= east+step; x += step) {
    for (let z = north-step; z <= south+step; z += step) {
      const ptr = core.bay_street_faces_local(x, z)
      const rows = new Float32Array(core.memory.buffer, ptr, core.bay_street_face_count() * RUN_FLOATS)
      for (let i = 0; i < rows.length; i += RUN_FLOATS) {
        const form = rows[i+RUN.form]
        if (form !== SHOP && form !== STOOP && form !== GARAGE) continue
        const face = { form, x: x + rows[i+RUN.x], z: z + rows[i+RUN.z], nx: rows[i+RUN.nx], nz: rows[i+RUN.nz],
          grade: rows[i+RUN.ground], rise: rows[i+RUN.canopy], width: rows[i+RUN.width], height: rows[i+RUN.height] }
        if (inside(face, bounds)) record(faces, face)
      }
    }
  }
  return { release, overlays, faces, core }
}

// Some entries are cut directly into the wall without emitting a trim
// face. Use the control bake to locate those cells, never the candidate.
function location({ start: [x, z], end: [ex, ez], entrance, grade }: FrontageSegment): WallPlace {
  const len = Math.hypot(ex - x, ez - z)
  assert.ok([x, z, ex, ez, entrance, grade].every(Number.isSafeInteger) &&
    len > 0 && entrance >= 0 && entrance <= len, 'Invalid entrance')
  const nx = (ez - z) / len, nz = (x - ex) / len
  return { x: x - entrance*nz, z: z + entrance*nx, nx, nz, grade }
}

export function targets(control: readonly FrontageBuilding[], candidate: readonly FrontageBuilding[], bounds: Bounds): EntranceTargets {
  const entries: ReservedEntry[] = [], shops: ShopSpan[] = []
  const protectedEdges = new Map<string, [start: FrontageSegment['start'], end: FrontageSegment['end']]>()
  for (const { parent, segments } of control) for (const s of segments) {
    if (!['entryFlag', 'possibleLastBay'].includes(s.source)) continue
    assert.ok(s.use === 2 || s.use === 5, 'Unknown entrance type')
    const f = location(s)
    if (!inside(f, bounds)) continue
    entries.push({ ...f, form: s.use === 2 ? GARAGE : STOOP, source: s.source })
    if (s.source === 'entryFlag') protectedEdges.set([parent, s.edge].join(), [s.start, s.end])
  }
  for (const { parent, segments } of candidate) for (const s of segments) {
    if (s.use !== 1) continue
    const edge = protectedEdges.get([parent, s.edge].join())
    if (!edge) continue
    assert.deepEqual([s.start, s.end], edge, 'Protected wall moved')
    assert.ok(s.lo <= s.entrance && s.entrance < s.hi, 'Shop entrance outside its interval')
    const f = location(s)
    if (inside(f, bounds)) shops.push({ ...f, lo: s.lo - s.entrance, hi: s.hi - s.entrance })
  }
  assert.ok(protectedEdges.size, 'No flagged entrances in the study')
  assert.ok(shops.length, 'No shops beside reserved entries in the study')
  return { entries, shops }
}

// Require a new run covering the claimed span to within one 10 cm cell.
// A small shift of an existing shop does not count as adding a tenant.
function onSegment(f: StreetFace, s: ShopSpan, exact: boolean) {
  const dx = f.x - s.x, dz = f.z - s.z
  const u = dz*s.nx - dx*s.nz
  if (u < s.lo || u >= s.hi || Math.abs(dx*s.nx + dz*s.nz) > 1 ||
      Math.abs(f.nx*s.nx + f.nz*s.nz) < 0.99) return false
  return !exact || (Math.abs(u - f.width/2 - s.lo) <= 1 && Math.abs(u + f.width/2 - s.hi) <= 1 &&
    f.grade === s.grade && f.height >= BODY[1] + 4)
}

// A fascia alone can cover a solid wall. Look for at least a body width
// of newly glazed columns in the wall itself, at pedestrian eye level.
function newGlass(before: WorldCells, after: WorldCells, f: StreetFace) {
  let columns = 0
  for (let side = 0.5 - f.width/2; side < f.width/2; side++) {
    const x = f.x + side*f.nz, z = f.z - side*f.nx
    let wasGlass = false, isGlass = false
    for (let depth = 0; depth <= 5; depth += 0.5) {
      const u = Math.floor(x - f.nx*depth), v = Math.floor(z - f.nz*depth)
      wasGlass ||= (before.world_kind(u, f.grade + 14, v) & 15) === MAT.GLASS
      isGlass ||= (after.world_kind(u, f.grade + 14, v) & 15) === MAT.GLASS
    }
    if (isGlass && !wasGlass && ++columns >= BODY[0]) return true
  }
  return false
}

// Compare cells across the player's width through the treads and door
// backing. Test cell centres so a diagonal cannot hide a blocked voxel.
function changedAccess(before: WorldCells, after: WorldCells, f: WallPlace & { rise?: number }): string | undefined {
  const half = BODY[0] / 2, height = BODY[1] + (f.rise ?? 0)
  // Flagged doors can be on either winding. Check both sides of the wall.
  const depth = f.rise === undefined ? 15 : 7
  for (let x = Math.floor(f.x) - 16; x <= Math.floor(f.x) + 16; x++) {
    for (let z = Math.floor(f.z) - 16; z <= Math.floor(f.z) + 16; z++) {
      const dx = x + 0.5 - f.x, dz = z + 0.5 - f.z
      const out = dx*f.nx + dz*f.nz, side = dx*f.nz - dz*f.nx
      if (out < -depth || out > 15 || Math.abs(side) > half) continue
      for (let y = f.grade; y <= f.grade + height; y++) {
        const a = before.world_kind(x, y, z) & 15, b = after.world_kind(x, y, z) & 15
        if (a === b) continue
        const cell = [x, y, z].join(',')
        if (a === MAT.WOOD) return 'lost door timber at ' + cell
        const solid = before.world_stops(x, y, z)
        if (solid !== after.world_stops(x, y, z)) return (solid ? 'lost support at ' : 'new obstacle at ') + cell
      }
    }
  }
}

export function compare(before: EntranceSurvey, after: EntranceSurvey, { entries, shops }: EntranceTargets) {
  assert.deepEqual(before.overlays, after.overlays, 'Street overlays differ between bakes')
  const failures: { type: string; x: number; z: number; source: string; reason: string }[] = []
  let stoops = 0, garages = 0
  // A shop can replace several smaller panels. Count actual additions on
  // mixed walls so an unrelated change or a reader-only build cannot pass.
  const prior = [...before.faces.values()].filter(f => f.form === SHOP)
  const added = [...after.faces].filter(([id, f]) => f.form === SHOP && !before.faces.has(id)).map(([, f]) => f)
  const missed = shops.filter((s) => prior.some(f => onSegment(f, s, false)) ||
    !added.some(f => onSegment(f, s, true) && newGlass(before.core, after.core, f)))
  const report = (f: StreetFace | ReservedEntry, reason: string, source: string) => failures.push({ type: f.form === STOOP ? 'stoop' : 'garage',
    x: Math.round(f.x*100)/100, z: Math.round(f.z*100)/100, source, reason })
  for (const [id, f] of before.faces) {
    if (f.form === SHOP) continue
    if (f.form === STOOP) stoops++
    else garages++
    const g = after.faces.get(id)
    let reason: string | undefined
    if (!g || Math.hypot(g.x - f.x, g.z - f.z) > 0.01) reason = 'missing or displaced'
    else if (f.grade !== g.grade || f.rise !== g.rise) reason = 'threshold or landing changed'
    else if (g.width < f.width || g.height < f.height || f.nx !== g.nx || f.nz !== g.nz) reason = 'narrowed or turned'
    else reason = changedAccess(before.core, after.core, f)
    if (reason) report(f, reason, 'face')
  }
  for (const f of entries) {
    const reason = changedAccess(before.core, after.core, f)
    if (reason) report(f, reason, f.source)
  }
  assert.ok(stoops, 'No baseline stoops in the study')
  const flagged = entries.filter((f) => f.source === 'entryFlag').length
  return { before: before.release, after: after.release, stoops, garages, flagged, possibleGarages: entries.length - flagged,
    newShopFaces: added.length, mixedTargets: shops.length, adjacent: shops.length - missed.length,
    missed, failures, ok: !missed.length && !failures.length }
}

export function readStudy(study: string, frontages: string = study) {
  const pins: StudyPins = json(join(study, 'comparison.json'))
  const reference: StudyPins = json(join(frontages, 'comparison.json'))
  const meta = reference.study
  assert.equal(meta.experiment, 'segments')
  assert.ok(['segments', 'whole'].includes(pins.study.experiment))
  if (pins.study.experiment === 'segments') assert.deepEqual(reference, pins, 'Mismatched study')
  assert.equal(meta.manualPhotoNotes, false)
  assert.equal(pins.study.manualPhotoNotes, false)
  assert.equal(meta.square, pins.study.square)
  assert.match(meta.placesSha256, /^[0-9a-f]{64}$/)
  assert.equal(meta.placesSha256, pins.study.placesSha256)
  // Same southwest corner (km, EPSG:26910) as coverage.py. Z runs south.
  const [e, n] = meta.square.split('_').map(Number)
  const west = Math.round((e - 500) * 10000), south = Math.round((4250 - n) * 10000)
  const bounds: Bounds = [west, south - 10000, west + 10000, south]
  function records(phase: 'before' | 'after'): FrontageBuilding[] {
    const bytes = readFileSync(join(frontages, phase + '-frontages.json'))
    assert.equal(digest(bytes), meta[phase].sha256, 'Stale ' + phase + ' frontage data')
    return JSON.parse(bytes as Buffer & string)
  }
  return { pins, bounds, expected: targets(records('before'), records('after'), bounds) }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    study: { type: 'string' }, wasm: { type: 'string' }, frontages: { type: 'string' },
  } })
  assert.ok(values.study, 'Supply --study DIR [--frontages SEGMENT_STUDY] [--wasm FILE]')
  const { study, frontages, wasm = join(study, 'renderer/page/core.wasm') } = values
  const { pins, bounds, expected } = readStudy(study, frontages)
  const bytes = readFileSync(wasm), module = new WebAssembly.Module(bytes)
  const before = survey(join(study, 'baseline'), module, bounds, pins.before)
  const after = survey(join(study, 'dist'), module, bounds, pins.after)
  const report = { wasm: digest(bytes), ...compare(before, after, expected) }
  console.log(JSON.stringify(report, null, 2))
  if (!report.ok) process.exitCode = 1
}
