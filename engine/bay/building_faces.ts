// Read the same cooked building styles and fitted details as the page. All
// coordinates in this file are in decimetres except the places catalogue.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hasStoreInterior, rawShopToMeta } from '../page/storefront-layout.ts'
import { synthesizeInteriorBlueprint } from '../page/interior-blueprint.ts'
import { RUN, RUN_FLOATS } from '../page/shop-joinery.ts'
import { palette } from '../page/palette.ts'
import { buildingCameras } from '../test/style-c-anchors.mjs'
import type { CoreSubset } from '../page/core-abi.d.ts'
import type { PlacesPayload } from '../page/places-data.ts'
import type { ReleaseLevel, ReleaseManifest } from '../sf/place-rules.ts'

/** The exports that read what `bay_room` was filled with. */
type SurveyLoader = 'bay_load' | 'bay_marks' | 'bay_kerbs' | 'bay_bridges'
/** What the judge calls in the core. */
type JudgeCore = CoreSubset<
  | SurveyLoader | 'bay_begin' | 'bay_room' | 'bay_cook' | 'bay_cooked' | 'bay_street_probe' | 'bay_street_faces_local' | 'bay_street_face_count' | 'world_kind'
>
/** A survey file of the built city, and what takes it in. */
type Overlay = [method: SurveyLoader, bytes: Uint8Array]

/** A wall that windows are looked for in: one end, how long it is, and its foot and eave. */
interface Wall { x: number; z: number; length: number; base: number; top: number }
/** A piece of glass: how far along the wall, and its foot and top. */
type GlassStrip = [along: number, bottom: number, top: number]
/** A surveyed wall of a building, whatever its length, with the unit way along it. */
interface WallEdge { id: string; x: number; z: number; length: number; dx: number; dz: number }
/** A building's longest wall on a street: its two ends, and how far its middle is from the camera. */
interface StreetWall { x: number; z: number; u: number; w: number; length: number; distance: number; top: number }
/** A building near a camera, as the tile was cooked. */
interface CookedHouse extends StreetWall { id: string; colours: number; storey: number; module: number; seed: number; base: number; residential: boolean }
/** Something fitted to a house's front. `grade`, `left` and `right` are the ground before its middle and its two sides. */
interface Fitting { form: number; along: number; width: number; y: number; height: number; landing: number; grade: number; left: number; right: number }
/** A house with what its front has, from the camera that sees it best. `a` and `b` are the ground at the two ends of the wall. */
interface JudgedHouse extends CookedHouse {
  nx: number
  nz: number
  a: number
  b: number
  cornice: number
  raised: boolean
  hasOpening: boolean
  stone: number
  features: Fitting[]
  glass: GlassStrip[]
  camera: string
}
/** A window a camera can see, and the building it is in, if one was found. */
interface Aperture { x: number; y: number; z: number; width: number; height: number; nx: number; nz: number; form: number; lot: string | null }

/** A camera of the building suite (`buildingCameras`), in metres. A `diagnostic` one adds no houses. */
interface BuildingCamera { name: string; at: number[]; diagnostic?: boolean }
/** The poses file (building_judge.py `cameras`). `road`: the eye has to stand on the carriageway. */
type JudgePoses = Record<string, { street: [x: number, y: number, z: number, yaw: number, pitch: number]; road?: boolean }>

const wasm = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))

// Painted party walls (20) are blank even when decorated.
const opening = (form: number) => [0, 10, 11, 17, 25].includes(form)
if (process.argv[2] === '--self-check') {
  assert.deepEqual([0, 10, 11, 13, 17, 19, 20, 24, 25].filter(opening), [0, 10, 11, 17, 25])
  checkGround()
  const wall = { x: 0, z: 0, length: 100, base: 0, top: 300 }
  assert.deepEqual(glassStrips({ world_kind: (x, y, z) => z > 0 ? 11 : 9 }, wall, 1, 0, 1), [])
  const strips = glassStrips({ world_kind: (x, y, z) => z < 2 ? 0 : y > 270 && x > 80 ? 27 : 9 }, wall, 1, 0, 1)
  assert.ok(strips.length > 1 && strips.every(([x, y]) => x > 80 && y > 270))
  console.log('building_faces --self-check: ok (9 forms, surveyed ground, tall and solid walls)')
  process.exit(0)
}

const [dist, poses, manifest] = process.argv.slice(2)
// (JSON.parse reads a file's bytes as their text.)
const json = (file: string) => JSON.parse(readFileSync(file) as Buffer & string)
const level: ReleaseLevel = (json(manifest) as ReleaseManifest).levels.find((l) => l.level === 0)! // every release has its finest level
const surveys = ([
  ['bay_marks', 'marks-squares.bin'], ['bay_kerbs', 'kerbs.bin'], ['bay_bridges', 'bridges.bin'],
] as const).map(([method, file]): Overlay => [method, readFileSync(join(dist, 'bay', file))])
const lots = new Map<string, JudgedHouse>()
/** By the camera's name. */
const apertures: Record<string, Aperture[]> = {}

function load(core: JudgeCore, bytes: Uint8Array, method: SurveyLoader = 'bay_load') {
  const ptr = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
  if (core[method]() < 0) throw Error('Cannot load ' + method)
}

function analysisCore(overlays: readonly Overlay[]) {
  const core = new WebAssembly.Instance(wasm, {}).exports as JudgeCore // by the generated core-abi.d.ts
  core.bay_begin()
  for (const [method, bytes] of overlays) load(core, bytes, method)
  return core
}

function checkGround() {
  // Same 1.4 m road mound as level_street_mounds_cook_and_raw_respect_bridge_guard.
  const gw = 65, tw = 128, raw = Buffer.alloc(64 + 2*gw*gw + 4*tw*tw)
  new Int32Array(raw.buffer, 0, 16).set([0x31594142, 0, 0, 640, 10, gw, 0, 0, 5, tw])
  const ground = new Int16Array(raw.buffer, 64, gw*gw).fill(200)
  for (let j = -3; j <= 3; j++) for (let i = -3; i <= 3; i++) {
    ground[(50+j)*gw+50+i] += Math.round(14*Math.exp(-(i*i+j*j)/4))
  }
  new Int16Array(raw.buffer, 64 + 2*gw*gw, tw*tw).fill(-32768)
  raw.fill(8, raw.length - tw*tw)
  const grade = (overlays: readonly Overlay[]) => {
    const core = analysisCore(overlays)
    load(core, raw)
    const ptr = core.bay_street_probe(500, 500)
    return new Int32Array(core.memory.buffer, ptr, 8)[2]
  }
  const emptySurvey = new Uint8Array(new Int32Array([0x47445242, 1, 0, 0, 0]).buffer)
  assert.ok(grade([]) >= 211)
  assert.ok(grade([['bay_bridges', emptySurvey]]) <= 202)
}

// Tall buildings can have voxel windows without fitted joinery. Sample
// across the wall thickness using the game's material query (glass = 11).
function glassStrips(core: Pick<JudgeCore, 'world_kind'>, row: Wall, dx: number, dz: number, sign: number) {
  const strips: GlassStrip[] = []
  for (let along = 1; along < row.length; along += 3) {
    let strip: GlassStrip | undefined
    for (let y = row.base+2; y < row.top; y += 3) {
      for (let depth = 8; depth >= -8; depth--) {
        const x = Math.floor(row.x + along*dx + depth*dz*sign)
        const z = Math.floor(row.z + along*dz - depth*dx*sign)
        const material = core.world_kind(x, y, z) & 15
        if (material === 11) {
          if (strip && strip[2] === y) strip[2] += 3
          else strips.push(strip = [along, y, y+3])
        }
        if (material) break // Ignore glass hidden by an opaque wall.
      }
    }
  }
  return strips
}

function buildings(core: JudgeCore, raw: Uint8Array, ox: number, oz: number, edges: WallEdge[]) {
  const ptr = core.bay_room(raw.length)
  new Uint8Array(core.memory.buffer, ptr, raw.length).set(raw)
  const size = core.bay_cook(0)
  if (size < 128) throw Error('Cannot cook street tile')
  // BAYC v2, bay.rs write_bayc. Read the post-paint, post-neighbour colours.
  const words = new Int32Array(core.memory.buffer, core.bay_cooked(), Math.floor(size / 4))
  if (words[1] !== 2) throw Error('Update building judge for new BAYC layout')
  const start = 32 + words[27] * 2, vertices = start + words[16] * 14 + words[26] * 11
  const rows: CookedHouse[] = []
  for (let i = start; i < start + words[16] * 14; i += 14) {
    const [first, n, colours, , storey, module, flags, seed, base, eave] = words.subarray(i, i + 10)
    if (flags & 12) continue
    const v = vertices + 3 * first
    const id = words.subarray(i+10, i+14).join(',') + ',' + n
    let ring = v, front: StreetWall | undefined
    for (let j = v; j < v + 3 * n; j += 3) {
      const x = words[j], z = words[j+1], f = words[j+2], k = f & 4 || j+3 === v+3*n ? ring : j + 3
      if (f & 4) ring = j + 3
      if (!(f & 2)) continue
      const u = words[k], w = words[k+1], length = Math.hypot(u-x, w-z)
      const distance = Math.hypot((x+u)/2 - ox, (z+w)/2 - oz)
      if (distance > 600 + length/2 || length < 5) continue
      edges.push({ id, x, z, length, dx: (u-x)/length, dz: (w-z)/length })
      if (!(flags & 1 || (flags >> 4 & 7) === 1) || length < 36 || distance > 600 || length <= (front?.length ?? 0)) continue
      front = { x, z, u, w, length, distance, top: f & 128 ? f << 8 >> 16 : eave }
    }
    if (front && front.top > base + 38) rows.push({ id, ...front, colours, storey, module, seed, base,
      residential: Boolean(flags & 1) && (flags >> 4 & 7) === 0 })
  }
  return rows
}

// Attribute a run to a surveyed front, including windows projecting beyond
// its plane. A sash seed varies within the same house. Never use it as an ID.
function parent(edges: readonly WallEdge[], x: number, z: number, nx: number, nz: number) {
  let best = 18, lot: string | null = null
  for (const e of edges) {
    if (Math.abs(nx*e.dz - nz*e.dx) < .94) continue
    const along = (x-e.x)*e.dx + (z-e.z)*e.dz
    if (along < -1 || along > e.length+1) continue
    const distance = Math.abs((x-e.x)*e.dz - (z-e.z)*e.dx)
    if (distance < best) { lot = e.id; best = distance }
  }
  return lot
}

function sample({ at: [x, , z], name, diagnostic }: BuildingCamera, road: boolean | undefined) {
  const ox = Math.round(x*10), oz = Math.round(z*10)
  const core = analysisCore(surveys)
  const rows: CookedHouse[] = [], edges: WallEdge[] = []
  for (let i = Math.floor((ox-720)/level.size); i <= Math.floor((ox+720)/level.size); i++) {
    for (let j = Math.floor((oz-720)/level.size); j <= Math.floor((oz+720)/level.size); j++) {
      const tile = level.tiles[i + '_' + j]
      if (!tile) continue
      const bytes = readFileSync(join(dirname(manifest), tile.path))
      load(core, bytes)
      rows.push(...buildings(core, bytes, ox, oz, edges))
    }
  }
  const probe = (x: number, z: number) => {
    const addr = core.bay_street_probe(x, z)
    return new Int32Array(core.memory.buffer, addr, 8)
  }
  if (road) {
    // A displaced survey point can be under a shop awning or on a plaza.
    // Require clear carriageway under the eye and a metre either side.
    for (const [dx, dz] of [[0, 0], [-10, 0], [10, 0], [0, -10], [0, 10]]) {
      const p = probe(ox+dx, oz+dz)
      if ((p[1] & 7) !== 0 || p[3] !== 0) throw Error(name + ': camera is off the road or obstructed')
    }
  }
  // Camera-local runs identify candidate planes only. The page can cull,
  // cover or replace the glass, so the judge also checks the rendered pixels.
  const ptr = core.bay_street_faces_local(ox, oz)
  const faces = new Float32Array(core.memory.buffer, ptr, core.bay_street_face_count() * RUN_FLOATS)
  const visible: Aperture[] = apertures[name] = []
  for (let i = 0; i < faces.length; i += RUN_FLOATS) {
    const [dx, y, dz, width, nx, nz, , , edited, form, height] = faces.subarray(i, i+RUN_FLOATS)
    if (![0, 10, 11].includes(form) || edited & 1 || dx*nx + dz*nz >= 0 || Math.hypot(dx,dz) > 500) continue
    visible.push({ x: ox+dx, y, z: oz+dz, width, height, nx, nz, form,
      lot: parent(edges, ox+dx, oz+dz, nx, nz) })
  }
  if (diagnostic) return
  for (const row of rows) {
    const { x, z, u, w, length, id } = row
    const previous = lots.get(id)
    if (previous && (previous.length > length || previous.length === length && previous.distance <= row.distance)) continue
    const dx = (u-x)/length, dz = (w-z)/length
    const a = probe(x,z)[2], b = probe(u,w)[2]
    // Query from the wall itself so even lots facing away from the camera
    // have their fitted details. A culled wall must never count as blank.
    const mx = Math.round((x+u)/2), mz = Math.round((z+w)/2)
    const sign = probe(Math.floor(mx+3*dz), Math.floor(mz-3*dx))[3] === 1 ? -1 : 1
    const ptr = core.bay_street_faces_local(mx, mz)
    const runs = new Float32Array(core.memory.buffer, ptr, core.bay_street_face_count() * RUN_FLOATS).slice()
    const features: Fitting[] = []
    let cornice = 0, raised = false, hasOpening = false, stone = 0
    for (let i = 0; i < runs.length; i += RUN_FLOATS) {
      const rx = runs[i] + mx - x, rz = runs[i+RUN.z] + mz - z
      const along = rx*dx + rz*dz
      if (Math.abs(runs[i+RUN.nx]*dz - runs[i+RUN.nz]*dx) < 0.95) continue
      if (along < 0 || along > length || Math.abs(rx*dz - rz*dx) > 13) continue
      const form = runs[i+RUN.form]
      if (opening(form)) hasOpening = true
      if (opening(form) || [13, 19, 24].includes(form)) {
        const width = runs[i+RUN.width]
        const grade = (offset: number) => probe(Math.floor(x+(along+offset)*dx+5*sign*dz),
          Math.floor(z+(along+offset)*dz-5*sign*dx))[2]
        features.push({ form, along, width, y: runs[i+RUN.ground], height: runs[i+RUN.height],
          landing: form === 17 ? runs[i+RUN.canopy] : 0,
          grade: grade(0), left: grade(-width/2), right: grade(width/2) })
      }
      if (runs[i+RUN.seed] !== row.seed) continue
      if (form === 13) cornice = runs[i+RUN.height]
      if (form === 17 && runs[i+RUN.canopy] > 0) raised = true
      if (form === 24) stone = Math.max(stone, runs[i+RUN.ground] + runs[i+RUN.height] - Math.min(a,b))
    }
    const glass = glassStrips(core, row, dx, dz, sign)
    hasOpening ||= glass.some(([d, y, end]) => d >= 9 && d < length-8 && end > row.base+5 && y < row.top-2)
    lots.set(id, { ...row, nx: sign*dz, nz: -sign*dx, a, b, cornice, raised, hasOpening, stone,
      features, glass, camera: name })
  }
}

const panel: JudgePoses = json(poses)
// (style-c-anchors.mjs is JavaScript: it spreads a camera it finds by name, which is inferred as one that may be missing.)
const cams = buildingCameras(panel) as BuildingCamera[]
for (const cam of cams) {
  const same = cams.find(c => c.at.join() === cam.at.join())! // itself, where no other stands there
  if (same !== cam) apertures[cam.name] = apertures[same.name]
  else sample(cam, panel[cam.name]?.road)
}
const catalogue: PlacesPayload = json(join(dist, 'bay/places.json'))
const shops = catalogue.shops.map((s) => ({
  x: s.x, z: s.z, nx: s.nx, nz: s.nz, width: s.w, category: s.c,
  room: hasStoreInterior(s.c) ? synthesizeInteriorBlueprint(rawShopToMeta(s, catalogue)).archetype : null,
}))
console.log(JSON.stringify({ lots: [...lots.values()], shops, apertures, palette: [...palette()] }))
