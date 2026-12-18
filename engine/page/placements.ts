// Real-world advertising placements as physical 10 cm cell frames with live-swappable faces (#1867).
//
// Each placement comes from a `placements.json` list (`engine/bay/recon/README.md` "Advertising placements"):
// its frame, cabinet depth, border, posts, brackets and (when `light` is "front") overhead lamp arms are laid as
// ordinary 10 cm cells following any bearing and tilt without stair-step holes; its face hangs at the exact
// position, bearing, tilt and size through `screens.ts` and registers with `signs.ts` (`realm.signs.set`).
//
// City scale: hundreds of placements may be registered at once. Only visible placements that are near and large
// enough on screen hold a GPU texture and draw call, capped at `MAX_RESIDENT_DESKTOP` (32) / `MAX_RESIDENT_PHONE`
// (16). Past the cap, distant or smaller faces stay as their 10 cm cell frames with zero GPU texture cost while
// preserving any artwork set via `realm.signs.set(id, ...)`.
//
// A shop's own name is architecture, not advertising (release/v1-vision.md). It has a list of its own, `names.json`
// (README "Shop names"), and shares only what measures and draws a face. Its board is cells of the building, so none
// are laid for it; its picture is fixed, so it is never in `realm.signs` nor in `records`, which are for advertising.
import { DEVICE } from './bay.ts'
import type { SignsFile } from './boards.ts'
import { rows, type Edit } from './edits.ts'
import { LOCAL } from './local.ts'
import type { View } from './march.ts'
import { screens as screensOf, type Screen, type Screens, type Style } from './screens.ts'
import { signs, type Content, type SignKind } from './signs.ts'
import type { Target } from '../probe/gpu.ts'

export type PlacementKind = 'billboard' | 'wall' | 'poster' | 'shelter' | 'hoarding' | 'digital' | 'kiosk'
export type PlacementMount = 'facade' | 'roof' | 'freestanding' | 'shelter'
export type PlacementLight = 'none' | 'front' | 'back' | 'led'
export type PlacementSource = 'seen' | 'guessed'
export type PlacementState = 'standing' | 'gone'

export interface PlacementFace {
  /** World centre in metres (`world.py`: x east, y up in NAVD88, z south). `onCityDatum` brings it to the city's heights. */
  centre: [number, number, number]
  /** Where the face looks, degrees clockwise from north (-z). */
  turn: number
  /** Tilt of the face normal in degrees up (positive looks skyward, negative looks downward). */
  tilt: number
  /** Width and height of the face in metres. */
  size: [number, number]
}

export interface PlacementFrame {
  /** Frame border width around the face in metres. */
  border: number
  /** Cabinet depth behind the face in metres. */
  deep: number
  /** Vertical steel support posts `[x, y0, y1, z]` in metres. */
  posts: [number, number, number, number][]
}

export interface PlacementEvidence {
  image: string
  taken: number
  corners: [number, number][]
}

export interface PlacementRecord {
  id: string
  kind: PlacementKind
  mount: PlacementMount
  host: string | null
  face: PlacementFace
  frame: PlacementFrame
  light: PlacementLight
  source: PlacementSource
  evidence: PlacementEvidence[]
  error_cm: number | null
  state: PlacementState
  /** Optional accessible name (defaults to `<kind> <id>`). */
  name?: string
}

export interface PlacementsFile {
  version: 1
  placements: PlacementRecord[]
}

/** A shop's name on its building: a face as a placement has it, and the one picture it always shows. */
export interface NameRecord extends Omit<PlacementRecord, 'kind'> {
  kind: 'name'
  /** The picture's file, beside the list. */
  picture: string
  /** Letters straight on glass: nothing is drawn where the picture is clear. */
  cut?: boolean
}

export interface NamesFile {
  version: 1
  names: NameRecord[]
}

const KINDS: readonly string[] = ['billboard', 'wall', 'poster', 'shelter', 'hoarding', 'digital', 'kiosk']
const MOUNTS: readonly PlacementMount[] = ['facade', 'roof', 'freestanding', 'shelter']
const LIGHTS: readonly PlacementLight[] = ['none', 'front', 'back', 'led']
const SOURCES: readonly PlacementSource[] = ['seen', 'guessed']
const STATES: readonly PlacementState[] = ['standing', 'gone']

const M = 10
const PLASTER = 9
const WOOD = 10
const STEEL = 12
const LAMP = 15
const HOUSING = PLASTER | (14 << 8)
const HOARDING_BACK = WOOD | (14 << 8)
const FRAME_STEEL = STEEL | (13 << 8)
const FRAME_WOOD = WOOD | (13 << 8)
const POST_STEEL = STEEL | (11 << 8)
const HOOD_STEEL = STEEL | (14 << 8)
const BULB = LAMP | (46 << 8)

const MAX_SECTORS_PER_EDIT = 128
/** The most one edit of frames spans along an axis, cells: wider than one placement, far inside what a page walks at once. */
const MAX_EDIT_SPAN = 1024
/** Runs are batched by patches of ground this wide, cells. */
const PATCH = 256

// What a list may ask for (metres unless said), so that a bad one is refused before any loop runs.
/** How far from the world's origin a face may stand, and its least and greatest height. */
const MAX_REACH = 500_000, MIN_HEIGHT = -500, MAX_HEIGHT = 3000
const MAX_TURN_DEG = 3600
const MAX_POSTS = 16
/** How far a post stands from the face's middle over the ground, and how far above or below it reaches. */
const MAX_POST_AWAY = 45, MAX_POST_RISE = 100
/** The cells one placement's frame may look through and may lay, and what a whole list may lay. */
const MAX_SCAN_CELLS = 64e6, MAX_LAID_CELLS = 3e6, MAX_LIST_CELLS = 24e6

/** Hard cap on simultaneously resident GPU face textures (desktop / phone). */
export const MAX_RESIDENT_DESKTOP = 32
export const MAX_RESIDENT_PHONE = 16
/** The same for shop names, counted apart so that a street of shops never takes an advertisement's place. */
export const MAX_NAMES_DESKTOP = 48
export const MAX_NAMES_PHONE = 20
/** Minimum apparent pixel span on screen to mount/keep a face texture (with hysteresis). */
export const MIN_SCREEN_PX_ENTER = 6
export const MIN_SCREEN_PX_LEAVE = 4
/** Grace period (ms) before freeing an off-screen face texture when below the resident cap. */
const EVICT_GRACE_MS = 3000

const isFiniteNums = (v: unknown, len: number): v is number[] =>
  Array.isArray(v) && v.length === len && v.every((n) => typeof n === 'number' && Number.isFinite(n))

/** Validates one placement entry and returns its error messages (empty if valid). */
function checkOnePlacement(p: unknown, index: number, ids: Set<string>, what: 'placement' | 'name' = 'placement', reserved: readonly string[] = []): string[] {
  const out: string[] = []
  const rec = p && typeof p === 'object' ? (p as Record<string, unknown>) : null
  const label = `${what} ${index} (${typeof rec?.id === 'string' && rec.id ? rec.id : 'no id'})`
  const say = (why: string) => out.push(`${label}: ${why}`)
  if (!rec) { say('must be an object'); return out }
  if (typeof rec.id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(rec.id)) {
    say('id must be lower-case letters, digits, hyphens or underscores')
  } else if (rec.id === 'banner' || reserved.includes(rec.id) || ids.has(rec.id)) {
    say('id is taken')
  } else {
    ids.add(rec.id)
  }
  const kinds = what === 'name' ? ['name'] : KINDS
  if (!kinds.includes(rec.kind as string)) say(`kind must be one of ${kinds.join(', ')}`)
  if (what === 'name') {
    if (rec.mount !== 'facade') say('a name is on a facade')
    if (typeof rec.picture !== 'string' || !/^[a-z0-9][a-z0-9_-]*\.(jpg|png|webp)$/.test(rec.picture)) say('picture must be the name of a jpg, png or webp beside the list')
    if (rec.cut !== undefined && typeof rec.cut !== 'boolean') say('cut, when present, must be true or false')
  }
  if (!MOUNTS.includes(rec.mount as PlacementMount)) say(`mount must be one of ${MOUNTS.join(', ')}`)
  if (rec.host !== null && (typeof rec.host !== 'string' || !rec.host.trim())) say('host must be a non-empty string or null')
  const face = rec.face && typeof rec.face === 'object' ? (rec.face as Record<string, unknown>) : null
  if (!face) {
    say('face must be an object { centre, turn, tilt, size }')
  } else {
    if (!isFiniteNums(face.centre, 3)) say('face.centre must be [x, y, z] in metres')
    if (typeof face.turn !== 'number' || !Number.isFinite(face.turn)) say('face.turn must be degrees clockwise from north')
    if (typeof face.tilt !== 'number' || !Number.isFinite(face.tilt) || face.tilt < -85 || face.tilt > 85) {
      say('face.tilt must be degrees in [-85, 85]')
    }
    if (!isFiniteNums(face.size, 2) || face.size[0] <= 0.1 || face.size[0] > 60 || face.size[1] <= 0.1 || face.size[1] > 60) {
      say('face.size must be [wide, tall] in metres (> 0.1 and <= 60)')
    }
  }
  const frame = rec.frame && typeof rec.frame === 'object' ? (rec.frame as Record<string, unknown>) : null
  if (!frame) {
    say('frame must be an object { border, deep, posts }')
  } else {
    if (typeof frame.border !== 'number' || !Number.isFinite(frame.border) || frame.border < 0 || frame.border > 3) {
      say('frame.border must be metres in [0, 3]')
    }
    if (typeof frame.deep !== 'number' || !Number.isFinite(frame.deep) || frame.deep < 0 || frame.deep > 5) {
      say('frame.deep must be metres in [0, 5]')
    }
    if (!Array.isArray(frame.posts)) {
      say('frame.posts must be an array of [x, y0, y1, z] in metres')
    } else if (frame.posts.length > MAX_POSTS) {
      say(`frame.posts may hold ${MAX_POSTS} posts`)
    } else {
      for (let k = 0; k < frame.posts.length; k++) {
        if (!isFiniteNums(frame.posts[k], 4)) say(`frame.posts[${k}] must be [x, y0, y1, z] in metres`)
      }
    }
  }
  if (!LIGHTS.includes(rec.light as PlacementLight)) say(`light must be one of ${LIGHTS.join(', ')}`)
  if (!SOURCES.includes(rec.source as PlacementSource)) say(`source must be one of ${SOURCES.join(', ')}`)
  if (!Array.isArray(rec.evidence)) {
    say('evidence must be an array')
  } else {
    for (let k = 0; k < rec.evidence.length; k++) {
      const ev = rec.evidence[k] as Record<string, unknown> | null
      if (!ev || typeof ev !== 'object') { say(`evidence[${k}] must be an object`); continue }
      if (typeof ev.image !== 'string' || !ev.image.trim()) say(`evidence[${k}].image must be a non-empty string`)
      if (typeof ev.taken !== 'number' || !Number.isFinite(ev.taken)) say(`evidence[${k}].taken must be epoch ms`)
      if (!Array.isArray(ev.corners) || ev.corners.length !== 4 || !ev.corners.every((c) => isFiniteNums(c, 2))) {
        say(`evidence[${k}].corners must be four [u, v] pairs`)
      }
    }
  }
  const errCm = rec.error_cm
  if (errCm !== null && errCm !== undefined) {
    if (typeof errCm !== 'number' || !Number.isFinite(errCm) || errCm < 0) say('error_cm must be a non-negative number or null')
  } else if (rec.source === 'seen') {
    say('error_cm is required for seen placements')
  }
  if (!STATES.includes(rec.state as PlacementState)) say(`state must be one of ${STATES.join(', ')}`)
  if (rec.name !== undefined && (typeof rec.name !== 'string' || !rec.name.trim())) say('name, when present, must be a non-empty string')
  // Only a record of the right shape can be measured.
  if (!out.length) {
    const why = beyondBounds(p as PlacementRecord | NameRecord)
    if (why) say(why)
  }
  return out
}

/** The cabinet of a face in cells: its basis, how thick it is laid and how far its border reaches. */
function slabOf(p: PlacementRecord | NameRecord) {
  const basis = placementBasis(p.face)
  const [nx, ny, nz] = basis.normal
  // Half-extent of a 1x1x1 cell along the face's normal.
  const rN = 0.5 * (Math.abs(nx) + Math.abs(ny) + Math.abs(nz))
  // Front of the backing stays strictly behind the face plane (w <= -rN - 0.05) so no quantized voxel can clip
  // or occlude the exact face corners from any front-hemisphere camera angle.
  const wMax = -rN - 0.05
  // Minimum thickness >= 2*rN + 0.35 guarantees a watertight, gap-free slab at every bearing and tilt.
  const deepEff = Math.max(p.frame.deep * M, 2 * rN + 0.35)
  const borderCells = p.frame.border * M
  const outerW = basis.wide * 0.5 + Math.max(borderCells, borderCells > 0 ? 1.0 : 0.4)
  const outerH = basis.tall * 0.5 + Math.max(borderCells, borderCells > 0 ? 1.0 : 0.4)
  return { basis, rN, wMax, wMin: wMax - deepEff, deepEff, outerW, outerH }
}

/** Why a record of the right shape is refused all the same: where it stands, what holds it, or what its frame would cost. */
function beyondBounds(p: PlacementRecord | NameRecord): string | null {
  const [x, y, z] = p.face.centre
  // The same record is measured again when it is shaped, at the city's heights: what a list may hold must pass there too.
  if (Math.abs(x) > MAX_REACH || Math.abs(z) > MAX_REACH || y < MIN_HEIGHT - CITY_SEA || y > MAX_HEIGHT) {
    return `face.centre is outside the world (x and z within ${MAX_REACH} m, y in [${MIN_HEIGHT}, ${MAX_HEIGHT}])`
  }
  if (Math.abs(p.face.turn) > MAX_TURN_DEG) return `face.turn must be within ${MAX_TURN_DEG} degrees`
  for (const [k, [px, y0, y1, pz]] of p.frame.posts.entries()) {
    if (Math.hypot(px - x, pz - z) > MAX_POST_AWAY) return `frame.posts[${k}] stands more than ${MAX_POST_AWAY} m from the face`
    if (Math.abs(y0 - y) > MAX_POST_RISE || Math.abs(y1 - y) > MAX_POST_RISE) return `frame.posts[${k}] reaches more than ${MAX_POST_RISE} m from the face`
  }
  if (p.kind === 'name') return null // a name lays no cells
  const s = slabOf(p)
  const { normal, right, up } = s.basis
  let scan = 1
  for (let a = 0; a < 3; a++) scan *= 2 * (Math.abs(right[a]) * s.outerW + Math.abs(up[a]) * s.outerH) + Math.abs(normal[a]) * s.deepEff + 3
  if (scan > MAX_SCAN_CELLS || cellsOf(s) > MAX_LAID_CELLS) return 'face.size and frame ask for more cells than one placement may have'
  return null
}

/** About how many cells a cabinet lays. */
const cellsOf = (s: ReturnType<typeof slabOf>): number => 4 * s.outerW * s.outerH * s.deepEff

/**
 * The ids the realm's own signs hold (boards.ts): the banner the plane tows, the other planes' (numbered as boards.ts
 * numbers them) and the boards. A placement with one of them would take that sign's place in `realm.signs`.
 */
export function shippedSignIds(file: SignsFile | undefined): string[] {
  if (!file) return []
  return [
    ...(file.banner ? ['banner'] : []),
    ...(file.banners ?? []).map((b, i) => b.id ?? `banner-${i + 2}`),
    ...(file.boards ?? []).map((b) => b.id),
  ]
}

/** Splits a `placements.json` payload into valid records and refused error lines (named by index & id). `reserved` are ids no record may take. */
export function parsePlacements(raw: unknown, reserved: readonly string[] = []): { valid: PlacementRecord[]; refused: string[] } {
  const file = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!file || file.version !== 1 || !Array.isArray(file.placements)) {
    return { valid: [], refused: ['not a placements file: { "version": 1, "placements": [] }'] }
  }
  const valid: PlacementRecord[] = []
  const refused: string[] = []
  const ids = new Set<string>()
  let cells = 0
  for (let i = 0; i < file.placements.length; i++) {
    const errs = checkOnePlacement(file.placements[i], i, ids, 'placement', reserved)
    if (errs.length) { refused.push(...errs); continue }
    const record = file.placements[i] as PlacementRecord
    const total = cells + cellsOf(slabOf(record))
    if (total > MAX_LIST_CELLS) { refused.push(`placement ${i} (${record.id}): the list already asks for as many cells as one list may`); continue }
    cells = total
    valid.push(record)
  }
  return { valid, refused }
}

/**
 * Checks a `placements.json` object, returning one plain-English error line per defect (empty if valid).
 * Used both at build/CLI time (`sf/boards.mjs check-placements`, `sf/build.mjs --placements`) and at runtime.
 */
export function wrongPlacements(raw: unknown, reserved: readonly string[] = []): string[] {
  return parsePlacements(raw, reserved).refused
}

/** Splits a `names.json` payload into valid shop names and refused error lines. An advertisement in it is refused, as a name in `placements.json` is. */
export function parseNames(raw: unknown): { valid: NameRecord[]; refused: string[] } {
  const file = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!file || file.version !== 1 || !Array.isArray(file.names)) {
    return { valid: [], refused: ['not a names file: { "version": 1, "names": [] }'] }
  }
  const valid: NameRecord[] = []
  const refused: string[] = []
  const ids = new Set<string>()
  for (let i = 0; i < file.names.length; i++) {
    const errs = checkOnePlacement(file.names[i], i, ids, 'name')
    if (errs.length) refused.push(...errs)
    else valid.push(file.names[i] as NameRecord)
  }
  return { valid, refused }
}

export interface PlacementBasis {
  /** Exact face centre in 10 cm engine cells. */
  centre: [number, number, number]
  /** Outward face normal (unit vector). */
  normal: [number, number, number]
  /** Face left-to-right unit vector as seen from the front (`cross(right, up) = normal`). */
  right: [number, number, number]
  /** Face bottom-to-top unit vector. */
  up: [number, number, number]
  /** Face width and height in cells. */
  wide: number
  tall: number
  /** Half-width and half-height vectors in cells (`screens.ts` `hu` / `hv`). */
  hu: [number, number, number]
  hv: [number, number, number]
}

/**
 * Exact right-handed orthonormal basis for a placement face (`world.py` convention: x east, y up, z south,
 * `turn` degrees clockwise from north `-z`, `tilt` degrees up). `cross(right, up) = normal`.
 */
export function placementBasis(face: PlacementFace): PlacementBasis {
  const turnRad = (face.turn * Math.PI) / 180
  const tiltRad = (face.tilt * Math.PI) / 180
  const st = Math.sin(turnRad), ct = Math.cos(turnRad)
  const se = Math.sin(tiltRad), ce = Math.cos(tiltRad)
  const normal: [number, number, number] = [st * ce, se, -ct * ce]
  const right: [number, number, number] = [-ct, 0, -st]
  const up: [number, number, number] = [-st * se, ce, ct * se]
  const wide = face.size[0] * M
  const tall = face.size[1] * M
  const hw = wide * 0.5
  const hh = tall * 0.5
  return {
    centre: [face.centre[0] * M, face.centre[1] * M, face.centre[2] * M],
    normal,
    right,
    up,
    wide,
    tall,
    hu: [right[0] * hw, right[1] * hw, right[2] * hw],
    hv: [up[0] * hh, up[1] * hh, up[2] * hh],
  }
}

/** The four exact face corners in world metres `[BL, BR, TR, TL]` (matching `world.py`'s `View.project`). */
export function placementCornersMetres(face: PlacementFace): [number, number, number][] {
  const b = placementBasis(face)
  const hw = face.size[0] * 0.5
  const hh = face.size[1] * 0.5
  const [cx, cy, cz] = face.centre
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([su, sv]) => [
    cx + b.right[0] * su * hw + b.up[0] * sv * hh,
    cy + b.right[1] * su * hw + b.up[1] * sv * hh,
    cz + b.right[2] * su * hw + b.up[2] * sv * hh,
  ])
}

export interface PlacementShape {
  runs: Int32Array<ArrayBuffer>
  box: Edit['box']
  cellCount: number
  basis: PlacementBasis
  /** Local depth coordinate (`dot(p - centre, normal)`, cells) inside the sealed backing slab for tile-mask sampling. */
  wSample: number
  /** Number of overhead front-light fixtures across the width (0 when `light !== 'front'`). */
  lamps: number
}

/** The cells as `(x0, x1, y, z, kind)` runs; where one cell is named twice, the later naming has it. */
export function asRowsFlat(
  xs: Int32Array,
  ys: Int32Array,
  zs: Int32Array,
  ks: Uint16Array,
  count: number,
  box: readonly [number, number, number, number, number, number],
): Int32Array<ArrayBuffer> {
  if (!count) return new Int32Array(0)
  const [x0, y0, z0, x1, y1, z1] = box
  const sx = x1 - x0, sy = y1 - y0, sz = z1 - z0
  const vol = sx * sy * sz
  if (vol > 0 && vol <= 4_000_000) {
    const grid = new Uint16Array(vol)
    const yStride = sx * sz
    for (let i = 0; i < count; i++) {
      grid[(ys[i] - y0) * yStride + (zs[i] - z0) * sx + (xs[i] - x0)] = ks[i]
    }
    const out: number[] = []
    for (let y = 0; y < sy; y++) {
      const yOff = y * yStride, wy = y0 + y
      for (let z = 0; z < sz; z++) {
        const zOff = yOff + z * sx, wz = z0 + z
        let x = 0
        while (x < sx) {
          const k = grid[zOff + x]
          if (!k) { x++; continue }
          const start = x++
          while (x < sx && grid[zOff + x] === k) x++
          out.push(x0 + start, x0 + x, wy, wz, k)
        }
      }
    }
    return Int32Array.from(out)
  }
  const idx = new Uint32Array(count)
  for (let i = 0; i < count; i++) idx[i] = i
  idx.sort((a, b) => ys[a] - ys[b] || zs[a] - zs[b] || xs[a] - xs[b] || a - b)
  const out: number[] = []
  for (let t = 0; t < count; t++) {
    const i = idx[t], x = xs[i], y = ys[i], z = zs[i], k = ks[i]
    // Only the last naming of a cell goes into a run, so that it never recolours the cells before it.
    const j = idx[t + 1]
    if (t + 1 < count && xs[j] === x && ys[j] === y && zs[j] === z) continue
    const n = out.length
    if (n && out[n - 3] === y && out[n - 2] === z && out[n - 1] === k && out[n - 4] === x) out[n - 4] = x + 1
    else out.push(x, x + 1, y, z, k)
  }
  return Int32Array.from(out)
}

/** A shop name's place: no cells, as the board behind it is the building's own, one cell layer right behind the face. */
export function shapeName(p: NameRecord): PlacementShape {
  const basis = placementBasis(p.face)
  const rN = 0.5 * (Math.abs(basis.normal[0]) + Math.abs(basis.normal[1]) + Math.abs(basis.normal[2]))
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  for (const su of [-1, 1]) for (const sv of [-1, 1]) for (const w of [0, -2 * rN - 1]) {
    for (let a = 0; a < 3; a++) {
      const at = basis.centre[a] + basis.hu[a] * su + basis.hv[a] * sv + basis.normal[a] * w
      box[a] = Math.min(box[a], Math.floor(at))
      box[a + 3] = Math.max(box[a + 3], Math.ceil(at))
    }
  }
  return { runs: new Int32Array(0), box: box as unknown as Edit['box'], cellCount: 0, basis, wSample: -(rN + 0.6), lamps: 0 }
}

/**
 * Rasterizes a placement's sealed cabinet backing, border, posts, brackets and (for `light === 'front'`)
 * overhead lamp arms as 10 cm cells at any bearing and tilt without stair-step gaps or face-corner occlusion.
 */
export function shapePlacement(p: PlacementRecord, feetAt?: (x: number, z: number) => number): PlacementShape {
  const why = beyondBounds(p)
  if (why) throw new RangeError(`placement ${p.id}: ${why}`)
  const { basis, rN, wMax, wMin, outerW, outerH } = slabOf(p)
  const [cx, cy, cz] = basis.centre
  const [nx, ny, nz] = basis.normal
  const [rx, ry, rz] = basis.right
  const [ux, uy, uz] = basis.up
  const hw = basis.wide * 0.5
  const hh = basis.tall * 0.5

  // Half-extents of a 1x1x1 cell projected onto the face's own axes (slabOf has the normal's).
  const rU = 0.5 * (Math.abs(rx) + Math.abs(ry) + Math.abs(rz))
  const rV = 0.5 * (Math.abs(ux) + Math.abs(uy) + Math.abs(uz))

  const wSample = wMax - rN - 0.2

  const backKind = p.kind === 'hoarding' ? HOARDING_BACK : HOUSING
  const borderKind = p.kind === 'hoarding' ? FRAME_WOOD : FRAME_STEEL

  let cap = 4096
  let count = 0
  let xs = new Int32Array(cap)
  let ys = new Int32Array(cap)
  let zs = new Int32Array(cap)
  let ks = new Uint16Array(cap)
  let bx0 = Infinity, by0 = Infinity, bz0 = Infinity
  let bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity

  const grow = () => {
    const next = cap * 2
    const nxs = new Int32Array(next); nxs.set(xs); xs = nxs
    const nys = new Int32Array(next); nys.set(ys); ys = nys
    const nzs = new Int32Array(next); nzs.set(zs); zs = nzs
    const nks = new Uint16Array(next); nks.set(ks); ks = nks
    cap = next
  }

  const put = (x: number, y: number, z: number, kind: number) => {
    if (count === cap) grow()
    xs[count] = x; ys[count] = y; zs[count] = z; ks[count] = kind
    count++
    if (x < bx0) bx0 = x; if (x + 1 > bx1) bx1 = x + 1
    if (y < by0) by0 = y; if (y + 1 > by1) by1 = y + 1
    if (z < bz0) bz0 = z; if (z + 1 > bz1) bz1 = z + 1
  }

  // Never allow posts, struts or fixtures to poke in front of the face rectangle.
  const putSafe = (x: number, y: number, z: number, kind: number) => {
    const dx = x + 0.5 - cx, dy = y + 0.5 - cy, dz = z + 0.5 - cz
    const lw = dx * nx + dy * ny + dz * nz
    if (lw > wMax) {
      const lu = dx * rx + dy * ry + dz * rz
      const lv = dx * ux + dy * uy + dz * uz
      if (Math.abs(lu) < hw + rU + 0.1 && Math.abs(lv) < hh + rV + 0.1) return
    }
    put(x, y, z, kind)
  }

  const localToWorld = (u: number, v: number, w: number): [number, number, number] => [
    cx + rx * u + ux * v + nx * w,
    cy + ry * u + uy * v + ny * w,
    cz + rz * u + uz * v + nz * w,
  ]

  const putStrut = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    rad: number,
    kind: number,
  ) => {
    const len = Math.hypot(bx - ax, by - ay, bz - az)
    const steps = Math.max(1, Math.ceil(len * 2))
    const r = Math.max(0, Math.floor(rad))
    for (let i = 0; i <= steps; i++) {
      const t = i / steps
      const px = ax + (bx - ax) * t
      const py = ay + (by - ay) * t
      const pz = az + (bz - az) * t
      const ix = Math.floor(px), iy = Math.floor(py), iz = Math.floor(pz)
      for (let dy = -r; dy <= r; dy++) {
        for (let dz = -r; dz <= r; dz++) {
          for (let dx = -r; dx <= r; dx++) {
            if (dx * dx + dy * dy + dz * dz <= (rad + 0.25) * (rad + 0.25)) {
              putSafe(ix + dx, iy + dy, iz + dz, kind)
            }
          }
        }
      }
    }
  }

  // 1. Sealed cabinet backing + perimeter border (scan rotated box over conservative integer AABB).
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (const su of [-1, 1]) for (const sv of [-1, 1]) for (const sw of [wMin, wMax]) {
    const [wx, wy, wz] = localToWorld(su * outerW, sv * outerH, sw)
    if (wx < minX) minX = wx; if (wx > maxX) maxX = wx
    if (wy < minY) minY = wy; if (wy > maxY) maxY = wy
    if (wz < minZ) minZ = wz; if (wz > maxZ) maxZ = wz
  }
  const xStart = Math.floor(minX) - 1, xEnd = Math.ceil(maxX) + 1
  const yStart = Math.floor(minY) - 1, yEnd = Math.ceil(maxY) + 1
  const zStart = Math.floor(minZ) - 1, zEnd = Math.ceil(maxZ) + 1
  const innerW = Math.max(0, hw - 0.25)
  const innerH = Math.max(0, hh - 0.25)
  for (let y = yStart; y <= yEnd; y++) {
    const dy = y + 0.5 - cy
    const dyR = dy * ry, dyU = dy * uy, dyN = dy * ny
    for (let z = zStart; z <= zEnd; z++) {
      const dz = z + 0.5 - cz
      const dzR = dyR + dz * rz, dzU = dyU + dz * uz, dzN = dyN + dz * nz
      for (let x = xStart; x <= xEnd; x++) {
        const dx = x + 0.5 - cx
        const lw = dx * nx + dzN
        if (lw < wMin || lw > wMax) continue
        const lu = dx * rx + dzR
        if (lu < -outerW || lu > outerW) continue
        const lv = dx * ux + dzU
        if (lv < -outerH || lv > outerH) continue
        const isBorder = Math.abs(lu) > innerW || Math.abs(lv) > innerH
        put(x, y, z, isBorder ? borderKind : backKind)
      }
    }
  }

  // 2. Bottom support beam for large roof / freestanding billboards.
  if ((p.kind === 'billboard' || p.kind === 'digital') && (p.mount === 'roof' || p.mount === 'freestanding') && basis.wide >= 50) {
    const bV0 = -outerH - 2.0, bV1 = -outerH
    let bMinX = Infinity, bMinY = Infinity, bMinZ = Infinity
    let bMaxX = -Infinity, bMaxY = -Infinity, bMaxZ = -Infinity
    for (const su of [-1, 1]) for (const sv of [bV0, bV1]) for (const sw of [wMin, wMax]) {
      const [wx, wy, wz] = localToWorld(su * outerW, sv, sw)
      if (wx < bMinX) bMinX = wx; if (wx > bMaxX) bMaxX = wx
      if (wy < bMinY) bMinY = wy; if (wy > bMaxY) bMaxY = wy
      if (wz < bMinZ) bMinZ = wz; if (wz > bMaxZ) bMaxZ = wz
    }
    for (let y = Math.floor(bMinY) - 1; y <= Math.ceil(bMaxY) + 1; y++) {
      const dy = y + 0.5 - cy
      for (let z = Math.floor(bMinZ) - 1; z <= Math.ceil(bMaxZ) + 1; z++) {
        const dz = z + 0.5 - cz
        for (let x = Math.floor(bMinX) - 1; x <= Math.ceil(bMaxX) + 1; x++) {
          const dx = x + 0.5 - cx
          const lw = dx * nx + dy * ny + dz * nz
          if (lw < wMin || lw > wMax) continue
          const lu = dx * rx + dy * ry + dz * rz
          if (lu < -outerW || lu > outerW) continue
          const lv = dx * ux + dy * uy + dz * uz
          if (lv < bV0 || lv > bV1) continue
          putSafe(x, y, z, POST_STEEL)
        }
      }
    }
  }

  // 3. Explicit support posts `[x, y0, y1, z]` in metres + steel ties to the cabinet back.
  const bigBoard = (p.kind === 'billboard' || p.kind === 'digital') && Math.max(p.face.size[0], p.face.size[1]) >= 4
  const postRad = bigBoard ? 1.2 : 0.75
  const putPost = (px: number, loY: number, hiY: number, pz: number) => {
    const x0 = Math.floor(px - postRad), x1 = Math.ceil(px + postRad)
    const z0 = Math.floor(pz - postRad), z1 = Math.ceil(pz + postRad)
    const y0 = Math.floor(loY) - 2 // Sunk 2 cells into ground/roof for structural grounding.
    const y1 = Math.ceil(hiY)
    for (let y = y0; y <= y1; y++) {
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) {
          if (Math.hypot(x + 0.5 - px, z + 0.5 - pz) <= postRad + 0.35) {
            putSafe(x, y, z, POST_STEEL)
          }
        }
      }
    }
    // Connect post top cleanly to the cabinet back so the frame is structurally joined.
    const topY = Math.min(y1, Math.round(cy + outerH))
    const dx = px - cx, dy = topY - cy, dz = pz - cz
    const lu = Math.max(-outerW + 1, Math.min(outerW - 1, dx * rx + dy * ry + dz * rz))
    const lv = Math.max(-outerH + 1, Math.min(outerH - 1, dx * ux + dy * uy + dz * uz))
    const [tx, ty, tz] = localToWorld(lu, lv, (wMin + wMax) * 0.5)
    putStrut(px, topY, pz, tx, ty, tz, 0.75, POST_STEEL)
  }

  if (p.frame.posts.length > 0) {
    for (const [x, y0, y1, z] of p.frame.posts) {
      putPost(x * M, Math.min(y0, y1) * M, Math.max(y0, y1) * M, z * M)
    }
  } else if (p.mount === 'roof' || p.mount === 'freestanding' || p.mount === 'shelter') {
    // Synthesize grounded steel posts (and diagonal roof braces) when posts were not explicitly listed.
    const postUs = basis.wide >= 100
      ? [-0.38, -0.13, 0.13, 0.38].map((f) => f * basis.wide)
      : basis.wide >= 25
        ? [-0.34, 0.34].map((f) => f * basis.wide)
        : [0]
    for (const uPos of postUs) {
      const [bx, by, bz] = localToWorld(uPos, -outerH, wMin - 0.6)
      const [tx, ty, tz] = localToWorld(uPos, Math.min(0, -outerH + 6), wMin - 0.6)
      let footY = by - 25
      if (feetAt) {
        const g = feetAt(Math.round(bx), Math.round(bz))
        if (Number.isFinite(g) && g <= by + 4 && by - g <= 120) footY = g
      }
      putPost(bx, footY, Math.max(by + 2, ty), bz)
      if (p.mount === 'roof') {
        // Diagonal back-brace from mid-cabinet back down to the roof behind it.
        const [midX, midY, midZ] = localToWorld(uPos, 0, wMin - 0.5)
        const braceRun = Math.max(10, Math.min(60, midY - footY))
        const [endX, , endZ] = localToWorld(uPos, -outerH, wMin - braceRun)
        putStrut(midX, midY, midZ, endX, footY - 1, endZ, 0.65, POST_STEEL)
      }
    }
  } else if (p.mount === 'facade') {
    // Rear steel mounting brackets anchoring the cabinet to its host wall.
    const us = basis.wide >= 20 ? [-0.38 * basis.wide, 0.38 * basis.wide] : [0]
    const vs = basis.tall >= 16 ? [-0.34 * basis.tall, 0.34 * basis.tall] : [0]
    for (const uPos of us) {
      for (const vPos of vs) {
        const [ax, ay, az] = localToWorld(uPos, vPos, wMin)
        const [bx, by, bz] = localToWorld(uPos, vPos, wMin - 3.0)
        putStrut(ax, ay, az, bx, by, bz, 0.65, POST_STEEL)
      }
    }
  }

  // 4. Physical overhead floodlamp arms, hoods and glowing bulbs when `light === 'front'`.
  let lamps = 0
  if (p.light === 'front') {
    lamps = Math.max(1, Math.min(4, Math.round(p.face.size[0] / 3.5)))
    const span = basis.wide * 0.72
    const vArm = outerH + 2.8
    const armOut = Math.min(7.0, Math.max(3.5, basis.tall * 0.16))
    for (let k = 0; k < lamps; k++) {
      const uPos = ((k + 0.5) / lamps - 0.5) * span
      const [r0x, r0y, r0z] = localToWorld(uPos, outerH - 0.5, (wMin + wMax) * 0.5)
      const [r1x, r1y, r1z] = localToWorld(uPos, vArm, (wMin + wMax) * 0.5)
      const [eX, eY, eZ] = localToWorld(uPos, vArm, armOut)
      putStrut(r0x, r0y, r0z, r1x, r1y, r1z, 0.5, POST_STEEL)
      putStrut(r1x, r1y, r1z, eX, eY, eZ, 0.5, POST_STEEL)
      // Hood & warm lamp bulb at the end of the arm, well above the face's top border.
      for (let du = -1; du <= 1; du++) {
        const [hx, hy, hz] = localToWorld(uPos + du, vArm + 0.5, armOut)
        putSafe(Math.floor(hx), Math.floor(hy), Math.floor(hz), HOOD_STEEL)
        const [lx, ly, lz] = localToWorld(uPos + du, vArm - 0.6, armOut)
        putSafe(Math.floor(lx), Math.floor(ly), Math.floor(lz), BULB)
      }
    }
  }

  const box: Edit['box'] = count
    ? [bx0, by0, bz0, bx1, by1, bz1]
    : [Math.floor(cx), Math.floor(cy), Math.floor(cz), Math.floor(cx) + 1, Math.floor(cy) + 1, Math.floor(cz) + 1]
  return {
    runs: asRowsFlat(xs, ys, zs, ks, count, box),
    box,
    cellCount: count,
    basis,
    wSample,
    lamps,
  }
}

/** Spans `[x0, x1, kind]` of one line of cells, apart and in order. */
type Line = [number, number, number][]

/** Writes `[x0, x1)` over a line: what was there under it goes. */
function paintOver(line: Line, x0: number, x1: number, kind: number): void {
  let i = line.length
  while (i > 0 && line[i - 1][1] > x0) i--
  let j = i
  while (j < line.length && line[j][0] < x1) j++
  const put: Line = [[x0, x1, kind]]
  if (j > i && line[i][0] < x0) put.unshift([line[i][0], x0, line[i][2]])
  if (j > i && line[j - 1][1] > x1) put.push([x1, line[j - 1][1], line[j - 1][2]])
  line.splice(i, j - i, ...put)
}

/**
 * Merges and partitions flat cell runs from many placements into edits of disjoint rows, each sorted `(y, z, x0)`,
 * touching at most `maxSectors` 64³ sectors (well under the paged world's 256-sector transaction cap) and spanning at
 * most `maxSpan` cells along each axis, so that placements far apart never share one. Where runs overlap, the one
 * given later has the cells.
 */
export function chunkPlacementRuns(tables: readonly Int32Array[], maxSectors = MAX_SECTORS_PER_EDIT, maxSpan = MAX_EDIT_SPAN): Edit[] {
  const lines = new Map<string, { y: number; z: number; spans: Line }>()
  for (const t of tables) {
    for (let i = 0; i < t.length; i += 5) {
      const y = t[i + 2], z = t[i + 3], key = `${y},${z}`
      let line = lines.get(key)
      if (!line) lines.set(key, line = { y, z, spans: [] })
      paintOver(line.spans, t[i], t[i + 1], t[i + 4])
    }
  }

  type Run = [number, number, number, number, number]
  const runs: Run[] = []
  for (const { y, z, spans } of lines.values()) {
    let last: Run | null = null
    for (const [x0, x1, kind] of spans) {
      if (last && last[1] === x0 && last[4] === kind) last[1] = x1
      else runs.push(last = [x0, x1, y, z, kind])
    }
  }
  const inRows = (a: Run, b: Run) => a[2] - b[2] || a[3] - b[3] || a[0] - b[0]
  const patch = (v: number) => Math.floor(v / PATCH)
  runs.sort((a, b) => patch(a[3]) - patch(b[3]) || patch(a[0]) - patch(b[0]) || inRows(a, b))

  const edits: Edit[] = []
  let cur: Run[] = []
  let sectors = new Set<string>()
  let bx0 = Infinity, by0 = Infinity, bz0 = Infinity
  let bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity

  const flush = () => {
    if (!cur.length) return
    edits.push(rows(Int32Array.from(cur.sort(inRows).flat()), [bx0, by0, bz0, bx1, by1, bz1]))
    cur = []
    sectors = new Set()
    bx0 = by0 = bz0 = Infinity
    bx1 = by1 = bz1 = -Infinity
  }

  for (const run of runs) {
    const [rx0, rx1, ry, rz] = run
    const sx0 = Math.floor(rx0 / 64), sx1 = Math.floor((rx1 - 1) / 64)
    const sy = Math.floor(ry / 64), sz = Math.floor(rz / 64)
    let added = 0
    for (let sx = sx0; sx <= sx1; sx++) {
      if (!sectors.has(`${sx},${sy},${sz}`)) added++
    }
    const wide = Math.max(bx1, rx1) - Math.min(bx0, rx0) > maxSpan
      || Math.max(by1, ry + 1) - Math.min(by0, ry) > maxSpan
      || Math.max(bz1, rz + 1) - Math.min(bz0, rz) > maxSpan
    if (cur.length && (wide || sectors.size + added > maxSectors)) flush()
    for (let sx = sx0; sx <= sx1; sx++) sectors.add(`${sx},${sy},${sz}`)
    cur.push(run)
    if (rx0 < bx0) bx0 = rx0
    if (rx1 > bx1) bx1 = rx1
    if (ry < by0) by0 = ry
    if (ry + 1 > by1) by1 = ry + 1
    if (rz < bz0) bz0 = rz
    if (rz + 1 > bz1) bz1 = rz + 1
  }
  flush()
  return edits
}

export interface PlacementStats {
  /** Total valid records in the file (standing + gone). */
  total: number
  /** Standing placements laid in the world and registered in `realm.signs`. */
  standing: number
  /** Shop names hung on their buildings. Not in `total`, `standing` or `realm.signs`. */
  names: number
  /** Faces in view whose picture has not come yet. */
  waiting: number
  /** Currently resident GPU face textures of placements. */
  active: number
  /** Faces actually drawn in the most recent frame. */
  drawn: number
  /** Hard resident texture cap. */
  cap: number
  /** Allocated GPU texture bytes across resident placement faces (including mips). */
  textureBytes: number
  /** Total 10 cm frame/support cells laid. */
  cellCount: number
  /** World edits emitted for placement frames. */
  editCount: number
  /** Validation errors for refused entries. */
  refused: readonly string[]
}

export interface Placements {
  /** Advertising only. What lists or swaps advertising reads this or `realm.signs`. */
  readonly records: readonly PlacementRecord[]
  /** Shop names: architecture, with the picture they always show. */
  readonly names: readonly NameRecord[]
  readonly refused: readonly string[]
  readonly edits: number
  /** Lays all placement frame cells again after a world reset. */
  relay(): void
  /** How many tiles of a placement's backing still stand (`lit/total`, `whole`). */
  standing(id: string): { tiles: string; whole: boolean }
  /** Projects the four exact face corners to canvas CSS pixels (or null if any corner is behind the eye). */
  corners(id: string): { x: number; y: number; depth: number }[] | null
  /** World bounding box of a placement's cells, or null. */
  box(id: string): readonly number[] | null
  /** Forces an immediate tile-mask re-sample for one or all active placements. */
  refreshMasks(id?: string): void
  /** Whether a placement's resident GPU face texture has finished uploading its current content. */
  ready(id: string): boolean
  /** Live memory, cap, and draw-call telemetry. */
  stats(): PlacementStats
  /** Destroys GPU faces and unregisters all placements from `realm.signs`. */
  destroy(): void
}

export interface PlacementNeeds {
  file: unknown
  /** A `names.json`, and the address its pictures are beside. */
  names?: { file: unknown; at: string }
  device: GPUDevice
  format: GPUTextureFormat
  passes: { add(name: string, draw: (encoder: GPUCommandEncoder, to: Target, view: View, time: number) => void): void }
  lay(edit: Edit): void
  done(): number
  edits?(): readonly { box: readonly number[] }[]
  editsSince?(from: number): readonly { box: readonly number[] }[]
  kind(x: number, y: number, z: number): number
  feet?(x: number, z: number): number
  view(): View
  canvas: HTMLCanvasElement
  day(): number
  lights?(): number
  /** The realm's own signs, whose ids no placement may take: the page's record's where not said. */
  shipped?: SignsFile
  dull(): number
  sun?(): readonly [number, number, number]
  faced?(): GPUTextureView | null
  reach(): number
  cell(x: number, y: number, z: number): number
  /** Optional override for the resident GPU face cap (defaults to 32 desktop / 16 phone). */
  cap?: number
}

function pixelsFor(p: PlacementRecord): [number, number] {
  const [wM, hM] = p.face.size
  const aspect = wM / Math.max(1e-3, hM)
  if (p.light === 'led') {
    const maxSide = DEVICE === 'phone' ? 192 : 320
    const target = Math.min(maxSide, Math.max(48, Math.round(Math.max(wM, hM) * 32)))
    if (aspect >= 1) return [Math.max(32, Math.round(target / 4) * 4), Math.max(24, Math.round(target / aspect / 4) * 4)]
    return [Math.max(24, Math.round((target * aspect) / 4) * 4), Math.max(32, Math.round(target / 4) * 4)]
  }
  const maxSide = DEVICE === 'phone' ? 256 : 512
  if (aspect >= 1) return [maxSide, Math.max(32, Math.round(maxSide / aspect / 4) * 4)]
  return [Math.max(32, Math.round((maxSide * aspect) / 4) * 4), maxSide]
}

/** A name's own pixels: its picture holds 160 a metre. */
function namePixels(p: NameRecord): [number, number] {
  const most = DEVICE === 'phone' ? 512 : 1024
  const scale = Math.min(160, most / Math.max(p.face.size[0], p.face.size[1]))
  return [Math.max(16, Math.round((p.face.size[0] * scale) / 4) * 4), Math.max(16, Math.round((p.face.size[1] * scale) / 4) * 4)]
}

function styleFor(p: PlacementRecord | NameRecord, lamps: number): Style {
  // A shop's name is painted on its own board's cells: until its picture has come, and if it never does, those show.
  if (p.kind === 'name') return { ground: 'rgba(0, 0, 0, 0)', ink: '#1a1d22', glows: false, surface: 'printed' }
  if (p.light === 'led') {
    return { ground: '#1a1e26', ink: '#f2f5fa', glows: true, glow: 0.55, dim: 0.85, day: 1.0 }
  }
  if (p.light === 'back') {
    return { ground: '#e4e2dc', ink: '#181c24', glows: false, surface: 'back' }
  }
  if (p.light === 'front') {
    return { ground: '#d8d4ca', ink: '#1a1d22', glows: false, surface: 'front', lamps }
  }
  return { ground: '#d6d2c8', ink: '#1a1d22', glows: false, surface: 'printed' }
}

const fullMask = (cols: number, rowsCount: number): number => {
  const bits = cols * rowsCount
  return bits >= 32 ? 0xffffffff : ((1 << bits) - 1) >>> 0
}

const boxesOverlap = (a: readonly number[], b: readonly number[], pad = 2) =>
  a[0] <= b[3] + pad && a[3] >= b[0] - pad &&
  a[1] <= b[4] + pad && a[4] >= b[1] - pad &&
  a[2] <= b[5] + pad && a[5] >= b[2] - pad

/** The survey's heights are NAVD88 metres; the city's are one less (`SEA` in `engine/bay/bake.py`). */
const CITY_SEA = 1

/** A surveyed placement at the city's own heights. The file keeps the survey's, as everything beside the photographs does. */
export function onCityDatum<P extends PlacementRecord | NameRecord>(p: P): P {
  const [x, y, z] = p.face.centre
  return {
    ...p,
    face: { ...p.face, centre: [x, y - CITY_SEA, z] },
    frame: { ...p.frame, posts: p.frame.posts.map(([px, y0, y1, pz]) => [px, y0 - CITY_SEA, y1 - CITY_SEA, pz]) },
  }
}

/**
 * Mounts advertising placements into the SF realm: lays their sealed 10 cm cell frames/supports,
 * registers every standing placement with `realm.signs`, and renders visible nearby faces through
 * `screens.ts` within a bounded resident texture budget.
 */
export async function mountPlacements(o: PlacementNeeds): Promise<Placements> {
  // The realm's own signs may come after these (they load on their own), so their record says which ids are theirs.
  const { valid, refused } = parsePlacements(o.file, [...shippedSignIds(o.shipped ?? LOCAL?.signs), ...signs.list().map((s) => s.id)])
  for (const err of refused) console.warn(`placements: refused ${err}`)

  const standingRecords = valid.filter((p) => p.state === 'standing').map(onCityDatum)
  const named = o.names ? parseNames(o.names.file) : { valid: [], refused: [] }
  for (const err of named.refused) console.warn(`names: refused ${err}`)
  refused.push(...named.refused)
  const standingNames = named.valid.filter((p) => p.state === 'standing').map(onCityDatum)
  const cap = Math.max(1, o.cap ?? (DEVICE === 'phone' ? MAX_RESIDENT_PHONE : MAX_RESIDENT_DESKTOP))
  const namesCap = DEVICE === 'phone' ? MAX_NAMES_PHONE : MAX_NAMES_DESKTOP
  const drawn: Screens = await screensOf(o.device, o.format, undefined, true)

  interface Entry {
    record: PlacementRecord | NameRecord
    shape: PlacementShape
    tiles: [number, number]
    aspect: number
    pixels: [number, number]
    style: Style
    /** Max culling distance in cells. */
    maxDist: number
    /** Bounding sphere radius in cells. */
    radius: number
    content: Content | null
    screen: Screen | null
    mask: number
    maskDirty: boolean
    lastSeenMs: number
    gone: () => void
  }

  const entries: Entry[] = []
  const adverts: Entry[] = []
  const nameEntries: Entry[] = []
  const byId = new Map<string, Entry>()
  let totalCells = 0

  for (const record of [...standingRecords, ...standingNames]) {
    if (byId.has(record.id)) { refused.push(`${record.kind} ${record.id}: id is taken`); continue }
    const sh = record.kind === 'name' ? shapeName(record) : shapePlacement(record, o.feet)
    totalCells += sh.cellCount
    const cols = Math.max(1, Math.min(8, Math.round(record.face.size[0] / 1.0)))
    const rws = Math.max(1, Math.min(4, Math.round(record.face.size[1] / 1.0)))
    const maxDimCells = Math.max(sh.basis.wide, sh.basis.tall)
    const entry: Entry = {
      record,
      shape: sh,
      tiles: [cols, rws],
      aspect: record.face.size[0] / Math.max(1e-3, record.face.size[1]),
      pixels: record.kind === 'name' ? namePixels(record) : pixelsFor(record),
      style: styleFor(record, sh.lamps),
      maxDist: Math.max(2500, maxDimCells * 45),
      radius: Math.hypot(sh.basis.wide * 0.5, sh.basis.tall * 0.5) + 2,
      content: record.kind === 'name' && o.names ? { image: new URL(record.picture, o.names.at).href } : null,
      screen: null,
      mask: fullMask(cols, rws),
      maskDirty: false,
      lastSeenMs: -Infinity,
      gone: () => {},
    }
    entries.push(entry)
    ;(record.kind === 'name' ? nameEntries : adverts).push(entry)
    byId.set(record.id, entry)
  }

  const batchedEdits = chunkPlacementRuns(entries.map((e) => e.shape.runs))
  const ownEdits = new Set<object>(batchedEdits)
  let laid = 0
  const layAll = () => {
    for (const edit of batchedEdits) {
      laid++
      o.lay(edit)
    }
  }
  layAll()
  let seenEdits = o.done()

  const sampleMask = (e: Entry): number => {
    const b = e.shape.basis
    const [cols, rws] = e.tiles
    let mask = 0
    for (let j = 0; j < rws; j++) {
      for (let i = 0; i < cols; i++) {
        let there = 0
        for (const u of [0.2, 0.5, 0.8]) {
          for (const v of [0.2, 0.5, 0.8]) {
            const lu = ((i + u) / cols - 0.5) * b.wide
            const lv = ((j + v) / rws - 0.5) * b.tall
            const lw = e.shape.wSample
            const px = b.centre[0] + b.right[0] * lu + b.up[0] * lv + b.normal[0] * lw
            const py = b.centre[1] + b.right[1] * lu + b.up[1] * lv + b.normal[1] * lw
            const pz = b.centre[2] + b.right[2] * lu + b.up[2] * lv + b.normal[2] * lw
            if (o.kind(Math.floor(px), Math.floor(py), Math.floor(pz))) there++
          }
        }
        if (there > 4) mask |= 1 << (j * cols + i)
      }
    }
    return mask >>> 0
  }

  const mountScreen = (e: Entry) => {
    if (e.screen) return
    const sc = drawn.add({
      pixels: e.pixels,
      tiles: e.tiles,
      both: false,
      leds: e.record.light === 'led',
      style: e.style,
    })
    const b = e.shape.basis
    sc.at = [b.centre[0], b.centre[1], b.centre[2]]
    sc.hu = [b.hu[0], b.hu[1], b.hu[2]]
    sc.hv = [b.hv[0], b.hv[1], b.hv[2]]
    sc.aspect = e.aspect
    if (e.maskDirty) {
      e.mask = sampleMask(e)
      e.maskDirty = false
    }
    sc.mask = e.mask
    sc.show(e.content)
    e.screen = sc
  }

  const unmountScreen = (e: Entry) => {
    if (!e.screen) return
    e.screen.destroy()
    e.screen = null
  }

  // Register every standing placement immediately with `realm.signs` (zero GPU memory until visible). Never a shop's name.
  for (const entry of adverts) {
    const r = entry.record as PlacementRecord
    entry.gone = signs.add({
      id: r.id,
      kind: r.kind as SignKind,
      name: r.name ?? `${r.kind} ${r.id}`,
      accepts: ['text', 'image', 'video'],
      own: null,
      show: (content) => {
        entry.content = content
        entry.screen?.show(content)
      },
    })
  }

  // Check for subsequent world edits (blasts/cutter) overlapping any placement frame box.
  const pollEdits = () => {
    const n = o.done()
    if (n <= seenEdits) { seenEdits = n; return }
    const added = o.editsSince ? o.editsSince(seenEdits) : (o.edits ? o.edits().slice(seenEdits, n) : null)
    seenEdits = n
    const external = added ? added.filter((ed) => !ownEdits.has(ed)) : null
    if (external && !external.length) return
    for (const e of entries) {
      if (external) {
        let hit = false
        for (let i = 0; i < external.length; i++) {
          if (boxesOverlap(external[i].box, e.shape.box)) { hit = true; break }
        }
        if (!hit) continue
      }
      if (e.screen) {
        e.mask = sampleMask(e)
        e.screen.mask = e.mask
        e.maskDirty = false
      } else {
        e.maskDirty = true
      }
    }
  }
  const maskTimer = typeof setInterval !== 'undefined' ? setInterval(pollEdits, 350) : null

  // Zero-allocation scratch arrays for per-frame visibility & resident-cap selection.
  const candEntry: Entry[] = []
  const candScore: number[] = []
  const activeSet = new Set<Entry>()
  let destroyed = false

  o.passes.add('placements', (encoder, to, view, time) => {
    if (destroyed || !entries.length) return
    pollEdits()
    const nowMs = performance.now()
    const aspect = to.size[0] / Math.max(1, to.size[1])
    const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
    const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2]
    const vx = view.right[0], vy = view.right[1], vz = view.right[2]
    const ux = view.up[0], uy = view.up[1], uz = view.up[2]
    const tanY = view.tanHalf * 1.1, tanX = tanY * aspect
    const secX = Math.hypot(1, tanX), secY = Math.hypot(1, tanY)
    const focalPx = to.size[1] / (2 * Math.max(1e-4, view.tanHalf))
    const reach = o.reach()

    for (const [list, most] of [[adverts, cap], [nameEntries, namesCap]] as const) {
      candEntry.length = 0
      candScore.length = 0

      for (let i = 0; i < list.length; i++) {
        const e = list[i]
        const b = e.shape.basis
        const dx = b.centre[0] - ex, dy = b.centre[1] - ey, dz = b.centre[2] - ez
        const distSq = dx * dx + dy * dy + dz * dz
        const maxD = reach > 0 ? Math.min(e.maxDist, reach) : e.maxDist
        if (distSq > maxD * maxD) continue

        // Single-sided backface cull (viewer must be on the front side of the face).
        if (dx * b.normal[0] + dy * b.normal[1] + dz * b.normal[2] >= 0) continue

        // Frustum cull.
        const depth = dx * fx + dy * fy + dz * fz
        const rad = e.radius
        if (depth + rad < 1) continue
        const posD = depth > 0 ? depth : 0
        if (Math.abs(dx * vx + dy * vy + dz * vz) > posD * tanX + rad * secX) continue
        if (Math.abs(dx * ux + dy * uy + dz * uz) > posD * tanY + rad * secY) continue

        // Apparent screen-space size cull (with hysteresis for already-resident faces).
        const effDepth = Math.max(1, depth)
        const screenSpan = (Math.max(b.wide, b.tall) * focalPx) / effDepth
        const minPx = e.screen ? MIN_SCREEN_PX_LEAVE : MIN_SCREEN_PX_ENTER
        if (screenSpan < minPx) continue

        // Importance score: projected screen area with slight residency hysteresis to prevent thrash.
        const score = ((b.wide * b.tall * focalPx * focalPx) / (effDepth * effDepth)) * (e.screen ? 1.15 : 1.0)
        candEntry.push(e)
        candScore.push(score)
      }

      // Select the top `most` qualifying placements.
      activeSet.clear()
      if (candEntry.length <= most) {
        for (let i = 0; i < candEntry.length; i++) activeSet.add(candEntry[i])
      } else {
        // Partial selection for the top `most` scores.
        const order = Array.from({ length: candEntry.length }, (_, i) => i)
        order.sort((a, b) => candScore[b] - candScore[a])
        for (let i = 0; i < most; i++) activeSet.add(candEntry[order[i]])
      }

      // Evict stale or over-cap residents before mounting newcomers so live textures never exceed `most`.
      let residentCount = 0
      for (let i = 0; i < list.length; i++) {
        const e = list[i]
        if (!e.screen) continue
        if (activeSet.has(e)) {
          e.lastSeenMs = nowMs
          e.screen.hidden = false
          residentCount++
        } else if (nowMs - e.lastSeenMs > EVICT_GRACE_MS) {
          unmountScreen(e)
        } else {
          e.screen.hidden = true
          residentCount++
        }
      }

      let needSlots = 0
      for (const e of activeSet) if (!e.screen) needSlots++
      if (residentCount + needSlots > most) {
        // Immediately evict off-screen grace-period textures (oldest first) to stay strictly <= `most`.
        const evictable: Entry[] = []
        for (let i = 0; i < list.length; i++) {
          const e = list[i]
          if (e.screen && !activeSet.has(e)) evictable.push(e)
        }
        evictable.sort((a, b) => a.lastSeenMs - b.lastSeenMs)
        for (let i = 0; i < evictable.length && residentCount + needSlots > most; i++) {
          unmountScreen(evictable[i])
          residentCount--
        }
      }

      for (const e of activeSet) {
        if (!e.screen) mountScreen(e)
        e.lastSeenMs = nowMs
        if (e.screen) {
          e.screen.hidden = false
          const cell = o.cell(e.shape.basis.centre[0], e.shape.basis.centre[1], e.shape.basis.centre[2])
          e.screen.push = Math.max(0.25, Number.isFinite(cell) ? cell * 0.55 : 0.25)
        }
      }
    }

    const sun = o.sun?.() ?? [0.55, 0.72, 0.42]
    const nightL = o.lights?.() ?? Math.max(0, Math.min(1, 1 - o.day()))
    drawn.draw(encoder, to, view, time, o.day(), o.dull(), o.faced?.() ?? null, null, undefined, sun, nightL)
  })

  const refreshMasks = (id?: string) => {
    if (id !== undefined) {
      const e = byId.get(id)
      if (!e) return
      e.mask = sampleMask(e)
      e.maskDirty = false
      if (e.screen) e.screen.mask = e.mask
      return
    }
    for (const e of entries) {
      e.mask = sampleMask(e)
      e.maskDirty = false
      if (e.screen) e.screen.mask = e.mask
    }
  }

  return {
    records: valid,
    names: named.valid,
    refused,
    get edits() { return laid },
    relay() {
      laid = 0
      layAll()
      seenEdits = o.done()
      for (const e of entries) {
        e.mask = fullMask(e.tiles[0], e.tiles[1])
        e.maskDirty = false
        if (e.screen) e.screen.mask = e.mask
      }
    },
    standing(id) {
      const e = byId.get(id)
      if (!e) return { tiles: '0/0', whole: false }
      const n = e.tiles[0] * e.tiles[1]
      const mask = e.maskDirty ? (e.mask = sampleMask(e), e.maskDirty = false, e.mask) : e.mask
      let lit = 0
      for (let i = 0; i < n; i++) if ((mask >>> i) & 1) lit++
      return { tiles: `${lit}/${n}`, whole: lit === n }
    },
    corners(id) {
      const e = byId.get(id)
      const rect = o.canvas.getBoundingClientRect()
      if (!e || !rect.width || !rect.height) return null
      const v = o.view()
      const aspect = rect.width / rect.height
      const pts = placementCornersMetres(e.record.face)
      const out: { x: number; y: number; depth: number }[] = []
      for (const p of pts) {
        const dx = p[0] * M - v.eye[0], dy = p[1] * M - v.eye[1], dz = p[2] * M - v.eye[2]
        const depth = dx * v.forward[0] + dy * v.forward[1] + dz * v.forward[2]
        if (depth <= 1) return null
        const nx = (dx * v.right[0] + dy * v.right[1] + dz * v.right[2]) / (v.tanHalf * aspect * depth)
        const ny = (dx * v.up[0] + dy * v.up[1] + dz * v.up[2]) / (v.tanHalf * depth)
        out.push({
          x: rect.left + ((nx + 1) * 0.5) * rect.width,
          y: rect.top + ((1 - ny) * 0.5) * rect.height,
          depth: depth / M,
        })
      }
      return out
    },
    box(id) { return byId.get(id)?.shape.box ?? null },
    refreshMasks,
    ready(id) { return Boolean(byId.get(id)?.screen?.showing.ready) },
    stats() {
      const s = drawn.stats()
      return {
        total: valid.length,
        standing: adverts.length,
        names: nameEntries.length,
        waiting: entries.reduce((n, e) => n + (e.screen && !e.screen.hidden && !e.screen.showing.ready ? 1 : 0), 0),
        active: adverts.reduce((n, e) => n + (e.screen ? 1 : 0), 0),
        drawn: s.drawn,
        cap,
        textureBytes: s.textureBytes,
        cellCount: totalCells,
        editCount: batchedEdits.length,
        refused,
      }
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      if (maskTimer !== null) clearInterval(maskTimer)
      for (const e of entries) {
        unmountScreen(e)
        e.gone()
      }
    },
  }
}
