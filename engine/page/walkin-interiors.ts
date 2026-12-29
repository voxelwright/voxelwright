// Seamless Walk-In Street-Level Store & Restaurant Interiors (#343).
// Carves ground-floor cavities directly inside real San Francisco & city buildings (zero teleport, zero loading screen),
// fits procedural or 1:1 custom interior blueprints to each building's measured footprint & street angle,
// and streams 5 cm sculpted furniture pieces, 3D interior signs, ceiling lights, and staff/shoppers as you approach!
import type { Target } from '../probe/gpu.ts'
import { actions } from './actions.ts'
import { ShopStream } from './shop-stream.ts'
import type { NeighborhoodLand } from './places-data.ts'
import { DEVICE } from './bay.ts'
import { hudZoom } from './hud-shell.ts'
import { boxes as editBoxes, rows as editRows, type Edit } from './edits.ts'
import type { Hud, Project } from './hud.ts'
import type { Input } from './input.ts'
import { LIGHT_EXTRA, type LocalLightSink } from './lights.ts'
import type { OverlayTemporal, View } from './march.ts'
import { NAMED } from './moves.ts'
import type { Person } from './people.ts'
import type { Piece, Pieces } from './pieces.ts'
import { createStorefrontSigns, type SignSpec, type StorefrontSigns } from './storefront-signs.ts'
import { releaseBuffer } from './wasm.ts'
import {
  type Fitting,
  getInteriorModuleKit,
  getItemBeaconAsset,
  grey,
  hue,
  k,
  type InteriorBlueprint,
  type InteriorModulePlacement,
  type InteriorNpcPlacement,
  type InteriorSignPlacement,
  type ShoppingAisleZone,
} from './interior-modules.ts'
import { isSupermarketCategory } from './interior-blueprint.ts'
import { fitGuard, GROUND_TAKEN, groundState, shellGround, squareFront, stillRefused, type FitGuard, type GuardedLand, type Refusal } from './room-guard.ts'
import { houseLotsNear, type HouseLots, type LotAt } from './whole-houses.ts'
import type {
  ActiveShoppingTask,
  IndoorMapState,
  PickupOrder,
  InteriorLand,
  StorePlaceMeta,
} from './interior-blueprint.ts'

import { FRONT_DEPTH, FRONT_LOW, FRONT_TOP, frontTrade, frontWidth, planFront, type FrontPlan, type Pane } from './shop-front.ts'
import { DISPLAY_PANE, DOOR_HALF_WIDTH_CELLS, hasStoreInterior, sameFront, STREET_FRONTS, type StreetFronts } from './storefront-layout.ts'

const M = 10 // 10 world cells per metre
const CONCRETE = 7, PLASTER = 9, GLASS = 11, LAMP = 15
const GLASS_CLR = k(GLASS, grey(10))
const WARM_LAMP = k(LAMP, hue(3, 1))

// Clear projecting trim across the full doorway, including the player’s collision radius.
const ENTRY_CLEAR_CELLS = 12
// Stream storefronts inside the active L0 voxel grid radius so laying a shell mutates resident L0
// sectors instead of triggering cold L0 sector fills inside the paged worker (#1298, #2120):
// 46 m on desktop matches the 16×16 L0 box (~51.2 m); 24 m on phone matches the compact 8×8 L0 box (~25.6 m).
export const STREAM_RADIUS_M = DEVICE === 'phone' ? 24 : 46
export const ORDER_STREAM_RADIUS_M = DEVICE === 'phone' ? 28 : 52
export const EVICT_RADIUS_M = DEVICE === 'phone' ? 38 : 56
export const MAX_HYDRATED = DEVICE === 'phone' ? 4 : 8
export const SCAN_INTERVAL_S = 0.2
/** Fronts with no name in the directory (#1443, shop-front.ts) made of cells at one time. */
export const MAX_FRONTS = DEVICE === 'phone' ? 3 : 12
/** How far out from its wall a front's cells reach, its awning over the pavement. */
const FRONT_REACH = 13
/** Frames a front's panes are looked at after an edit reaches them: the cells follow the edit, not always in its frame. */
const PANE_FRAMES = 30
const MAX_INTERIOR_SIGNS = 64
// Cells of an angled shell walked a frame (#958): about 0.8 ms on an M1 Pro, inside the 1.5 ms a frame a room may take.
export const SHELL_CELLS_PER_FRAME = 120_000
// Each stock module is at most 80 KB of packed faces. Count shared modules too so a cold shop fits the same budget.
const FURNITURE_BYTES_PER_FRAME = 96 * 1024
const FURNITURE_MODULES_PER_FRAME = 8
// Built shells kept to lay again without building (an angled shell is about 0.6 MB of runs).
const SHELL_CACHE_BYTES = (DEVICE === 'phone' ? 2 : 24) * 1024 * 1024

export interface WalkInPlacement {
  /** World-metre center of the storefront doorway on the outer facade plane. */
  doorX: number
  doorZ: number
  /** Floor surface elevation in world cells (floor occupies `floorYCells`; air begins at `floorYCells + 1`). */
  floorYCells: number
  /** Unit outward facade normal pointing onto the front sidewalk/street. */
  nx: number
  nz: number
  /** Fitted interior room dimensions in metres (strictly contained inside the real building). */
  widthM: number
  depthM: number
  heightM: number
  /** Local x coordinate of the doorway center inside `[0..widthM]`. */
  doorLocalX: number
  /** Metres of open entry passage through a projecting bay in front of the room. */
  recessM?: number
  /** A generated-town lot can already carry a voxel sign above its awning. */
  townFront?: boolean
  compact?: boolean
  /** A front with no name in the directory: every cell of it, its panes and its lamps (shop-front.ts). There is no room behind. */
  front?: FrontPlan
  /** World-cell AABB `[x0, y0, z0, x1, y1, z1]` (high corner exclusive) of the carved shell. */
  box: readonly [number, number, number, number, number, number]
}

export interface WalkInTaskBinding {
  placeId: string
  pickupOrder?: PickupOrder
  shopping?: ActiveShoppingTask
}

interface WalkInLand extends InteriorLand, GuardedLand, Omit<HouseLots, 'memory'>, Pick<NeighborhoodLand, 'memory' | 'bay_street_faces_local' | 'bay_street_face_count'> {
  /** In the Bay, the unedited height of the roof (or the sidewalk outside), in cells. */
  feet_at?(x: number, z: number): number
}

export interface WalkInManagerOptions {
  /** #1443. Make real shopfronts of the painted ones that have a recipe (shop-front.ts). A shop with a name keeps its paint. */
  shopWindows?: boolean
  /** Lets go of fronts laid. False while the world still needs one of them. */
  retire?: (sequences: readonly number[]) => boolean
  changes?: {
    readonly editCount: number
    editsSince(seq: number): readonly Edit[]
  }
  device: GPUDevice
  format: GPUTextureFormat
  pieces: Pieces
  hud: Hud
  input: Input
  land: WalkInLand
  /** The finest terrain tiles covering the whole prospective room have arrived. */
  terrainReady?: (place: StorePlaceMeta) => boolean
  /** The resident L0 voxel sectors covering `[x0, y0, z0, x1, y1, z1]` (exclusive max) are seeded before laying a streamed shell (#2120). */
  shellReady?: (box: readonly [number, number, number, number, number, number]) => boolean
  /**
   * Commits a world voxel edit cleanly across sector workers, physics mover, and main-thread core. A `front` can be let
   * go again (`retire`), and is laid round every hole ever made in it.
   */
  lay: (edit: Edit, firstSequence?: number, covers?: number[], front?: boolean) => number | null
  shellRetained: (editIndex: number) => boolean
  /** Lays an ordinary, lasting edit: what is left of a broken pane. */
  cut?: (edit: Edit) => void
  /** The street's painted fronts, to make real ones of. */
  fronts?: StreetFronts
  /** Synthesizes or retrieves the blueprint for a store. */
  blueprintFor: (place: StorePlaceMeta, driverQueueCount?: number) => InteriorBlueprint
  /** Optional legacy horizontal push-out callback; prefer wiring `pushOutFoot` into `me.footPushOut` (#1132). */
  pushPlayer?: (vxCells: number, vzCells: number) => void
  onPlacement?: (fit: WalkInPlacement) => void
  onInsideChanged?: (place: StorePlaceMeta | null) => void
  onSfx?: (kind: 'door' | 'scan' | 'tap') => void
}

export interface WalkInManager {
  readonly shopWindows: boolean
  /** Prewarms the storefront signs GPU pipeline behind the boot loader on desktop (#1611). */
  warm?(): Promise<void>
  /** Store the player is currently standing inside on foot, or null outdoors. */
  readonly currentPlace: StorePlaceMeta | null
  readonly currentPlacement: WalkInPlacement | null
  readonly currentBlueprint: InteriorBlueprint | null
  /** True when the player is physically standing inside a hydrated walk-in store. */
  readonly inside: boolean
  isWalkInReady(placeId: string): boolean
  /** The fitted layout, including any custom staff, of a live shop. */
  blueprintFor(placeId: string): InteriorBlueprint | undefined
  placementFor(placeId: string): WalkInPlacement | undefined
  /** True when world cell `(cx, cz)` lies inside any carved walk-in shop footprint (suppresses outdoor grass blades indoors). */
  containsCellXZ(cx: number, cz: number): boolean
  /** Immediately probes, carves, and hydrates a real-building store; returns its placement or null if no building fits. */
  ensureShop(place: StorePlaceMeta, driverQueueCount?: number): WalkInPlacement | null
  /** Binds active DoorSmash pickup / shopping task state to a walk-in store. */
  setTask(binding: WalkInTaskBinding | null): void
  /** Per-frame streaming, inside detection, fixture pushback, and shelf/counter cues. */
  frame(
    dt: number,
    player: { x: number; y: number; z: number; yaw: number; onFoot: boolean; driving: boolean },
    candidates: readonly StorePlaceMeta[],
    priorityStore?: StorePlaceMeta | null,
  ): void
  /** Zero-alloc horizontal separation vector `[sx, 0, sz]` (cells) from solid indoor fixtures & standing shop NPCs (#1132). */
  pushOutFoot(x: number, y: number, z: number, radius?: number, out?: [number, number, number]): [number, number, number] | null
  /** Projects floating hot-pink shelf markers when standing inside a walk-in store with an active order. */
  projectOverlay(project: Project): void
  /** Returns indoor store radar floorplan while standing inside a walk-in shop. */
  indoorMapState(): IndoorMapState | null
  /** Emits the fronts' lamps, room lights and target beacons for active stores. */
  lights(sink: LocalLightSink): void
  prepareSigns(to: Target, view: View, sun: readonly [number, number, number], day: number, dull: number, temporal?: OverlayTemporal): boolean
  recordSigns(pass: GPURenderPassEncoder): void
  folk(view: View, seconds: number): readonly Person[]
  /** Rooms made so far. It moves when a store is made again, so a caller knows to re-read what it took from the old one. */
  readonly builds: number
  /** The room-making work of the last `frame` (#958): cells of a shell walked, shells laid, rooms furnished. */
  work(): { readonly cells: number; readonly laid: number; readonly furnished: number }
  shopStats(): ReturnType<ShopStream['snapshot']>
  /** Clears carved caches and destroys all hydrated pieces/signs (call on world reset). */
  reset(): void
  /** Rebinds GPU device/format/pieces/world after `device.lost` recovery so walk-in shops remain usable (#1495). */
  rebindGpu(next: { readonly device: GPUDevice; readonly format: GPUTextureFormat; readonly pieces: Pieces; readonly changes?: WalkInManagerOptions['changes'] }): void
}

function yawQuat(yaw: number): [number, number, number, number] {
  return [0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5)]
}

function hash01(seed: number, salt: number): number {
  let x = (seed ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0
  x ^= x >>> 16
  x = Math.imul(x, 0x85ebca6b) >>> 0
  x ^= x >>> 13
  x = Math.imul(x, 0xc2b2ae35) >>> 0
  x ^= x >>> 16
  return (x >>> 0) / 4294967296
}

function sampleLoadedGroundCells(land: InteriorLand, xM: number, zM: number): number | null {
  const cx = Math.round(xM * M)
  const cz = Math.round(zM * M)
  const g = land.ground_at(cx, cz)
  if (!Number.isFinite(g) || g <= -200 || g > 5000) return null
  if (g === 0 && land.top_at && (land.top_at(cx, cz) & 15) === 0) return null
  return Math.round(g)
}

function isSolidWall(land: InteriorLand, cx: number, cy: number, cz: number): boolean {
  if (!land.world_kind) return false
  const mat = land.world_kind(cx, cy, cz) & 15
  return mat !== 0 && mat !== 13 // 13 = LEAVES
}

/**
 * Converts a local room point `(lx, ly, lz)` in metres (`lz = 0` at front storefront glass, `+lz` inward,
 * `lx = fit.doorLocalX` at doorway center) into world cell coordinates.
 */
export function walkInLocalToWorld(fit: WalkInPlacement, lx: number, ly: number, lz: number): [number, number, number] {
  const dlx = lx - fit.doorLocalX
  const wxM = fit.doorX + dlx * (-fit.nz) + lz * (-fit.nx)
  const wzM = fit.doorZ + dlx * fit.nx + lz * (-fit.nz)
  return [wxM * M, fit.floorYCells + ly * M, wzM * M]
}

/**
 * Inverse of `walkInLocalToWorld`: maps world metres `(wxM, wzM)` into local room metres `[lx, lz]`.
 */
export function walkInWorldToLocal(fit: WalkInPlacement, wxM: number, wzM: number): [number, number] {
  const dx = wxM - fit.doorX
  const dz = wzM - fit.doorZ
  return [
    fit.doorLocalX + dx * (-fit.nz) + dz * fit.nx,
    dx * (-fit.nx) + dz * (-fit.nz),
  ]
}

// The signed facade can face another building across a narrow gap. Reserve enough open
// sidewalk to approach the threshold on foot. Inside the first 1.2 m the shell clears trim.
function hasApproach(land: WalkInLand, x: number, z: number, nx: number, nz: number, floor: number): boolean {
  if (!land.feet_at) return true
  for (let step = 13; step <= 33; step++) {
    for (const side of [-0.3, 0, 0.3]) {
      const cx = Math.round((x - nz * side) * M + nx * step)
      const cz = Math.round((z + nx * side) * M + nz * step)
      if (Math.abs(land.feet_at(cx, cz) - 1 - floor) <= 8) continue
      // Covered arcades have a roof in feet_at even when the street beneath is open.
      if (Math.abs(land.ground_at(cx, cz) - floor) > 8 ||
        [3, 10, 18].some(h => isSolidWall(land, cx, floor + h, cz))) return false
    }
  }
  return true
}

/**
 * Probes the real voxel building behind a storefront (`place.x, place.z, place.nx, place.nz`) and returns the
 * maximal safe interior placement contained strictly inside the building's footprint, or `null` if no suitable
 * building exists (e.g. unloaded tile, tiny kiosk, or synthetic store with no building).
 *
 * A building with rooms of its own is never cut (#2580). A shop beside one gets what is left on its side of the wall, and
 * a shop whose own front is such a building's gets nothing, here or next door. `refused` hears why, for asking again.
 */
export function fitWalkInFootprint(place: StorePlaceMeta, land: WalkInLand, neighbors: readonly StorePlaceMeta[] = [], refused?: (why: Refusal) => void): WalkInPlacement | null {
  if (!land.world_kind) return null
  if (place.nx === undefined || place.nz === undefined) return null
  const nLen = Math.hypot(place.nx, place.nz)
  if (!Number.isFinite(nLen) || nLen < 0.1) return null
  if (place.lot && place.widthM && place.nx === 0 && Math.abs(place.nz) === 1) {
    const width = place.widthM - 0.6
    return { ...placement(place.x, place.z, 0, place.nz, place.lot.floorYCells, width, Math.min(9, place.lot.depthM - 0.5), 2.8, width / 2), townFront: true }
  }
  const guard = fitGuard(land, place.x, place.z)
  const fit = fitFrontage(place, land, neighbors, place.nx / nLen, place.nz / nLen, guard)
  if (!fit && guard?.refusal) refused?.(guard.refusal)
  return fit
}

function fitFrontage(place: StorePlaceMeta, land: WalkInLand, neighbors: readonly StorePlaceMeta[], actualX: number, actualZ: number, guard: FitGuard | null): WalkInPlacement | null {
  let nx = actualX, nz = actualZ
  if (Math.abs(nx) > 0.99) { nx = Math.sign(nx); nz = 0 }
  else if (Math.abs(nz) > 0.99) { nx = 0; nz = Math.sign(nz) }
  // Try the sign center first. On a corner or beside an alley the door can sit slightly to one
  // side of the sign. Bound the shift by the measured frontage and keep its original lot.
  const halfFront = Math.min(3.6, (place.widthM ?? 6) / 2 - 0.9)
  // Split a shared frontage at the perpendicular bisector of each pair of mapped doors. This also
  // works round street corners and gives both tenants the same dividing line whichever opens first.
  const boundaries = neighbors.filter(p => p.id !== place.id && Math.hypot(p.x - place.x, p.z - place.z) < 52)
    .map(p => {
      const dx = p.x - place.x, dz = p.z - place.z
      return { dx, dz, limit: (dx * dx + dz * dz) / 2 - 0.25 * Math.hypot(dx, dz) }
    })
  const inLot = (x: number, z: number) => boundaries.every(b => (x - place.x) * b.dx + (z - place.z) * b.dz <= b.limit)
  const lotAt = houseLotsNear(land, place.x * M, place.z * M, HOUSE_REACH), ceilingOver = ceilings(land)
  // The house the pin is on, or both where it is within a step of their party wall. No room moves from it into the one next
  // door. (A pin stands up to a few metres before its front. The first house behind it is its own. One out in the street has none.)
  const pinnedTo = new Set<number>(), housesBehind = (inward: number) => {
    for (const side of [-0.6, 0, 0.6]) {
      const lot = lotAt(Math.round((place.x - actualX * inward - actualZ * side) * M), Math.round((place.z - actualZ * inward + actualX * side) * M))
      if (lot >= 0) pinnedTo.add(lot)
    }
  }
  for (const inward of [0, 0.6, 1.5, 3, 6]) {
    housesBehind(inward)
    if (!pinnedTo.size) continue
    housesBehind(inward + 0.6)
    break
  }
  const along = (recess: number, shift: number): WalkInPlacement | 'none' | null => {
    const x = place.x - actualZ * shift, z = place.z + actualX * shift
    const square = measureRoom(place, land, inLot, lotAt, pinnedTo, ceilingOver, x, z, nx, nz, recess, guard)
    if (square === 'taken' && !shift || guard?.unknown) return 'none'
    if (square && square !== 'taken') return square
    if (nx === actualX && nz === actualZ) return null
    const angled = measureRoom(place, land, inLot, lotAt, pinnedTo, ceilingOver, x, z, actualX, actualZ, recess, guard)
    if (guard?.unknown) return 'none'
    return angled === 'taken' ? null : angled
  }
  for (const recess of [0, 1.2]) {
    for (const shift of [0, 0.6, -0.6, 1.8, -1.8, 3.6, -3.6]) {
      if (Math.abs(shift) > Math.max(0, halfFront)) continue
      const fit = along(recess, shift)
      if (fit) return fit === 'none' ? null : fit
    }
  }
  // A house made from rules takes no stall below, and stands to its party walls. A pin at such a wall or at a lot's corner
  // gets a room further along the front, on its own side of the line it shares with the next shop.
  if (pinnedTo.size) {
    for (const shift of [1.2, -1.2, 2.4, -2.4, 3, -3, 4.2, -4.2, 5, -5, 6, -6, 7.5, -7.5, 9, -9]) {
      const fit = along(0, shift)
      if (fit) return fit === 'none' ? null : fit
    }
  }
  // Some mapped businesses occupy an open stall or a building too small for the fitted floor
  // plan. Give those a counter-service room on their own parcel, with a walkable approach.
  if (land.feet_at && land.top_at) {
    for (const [width, depth] of [[3.2, 3.4], [2.8, 2.2]]) {
      // A corner kiosk may face the cross street. Try its signed facade first.
      for (const [dx, dz] of [[nx, nz], [-nz, nx], [nz, -nx], [-nx, -nz], [actualX, actualZ], [-actualZ, actualX], [actualZ, -actualX], [-actualX, -actualZ]]) {
        for (const side of [0, -0.6, 0.6, -1.2, 1.2, -1.8, 1.8, -2.4, 2.4, -3.6, 3.6, -5, 5, -7, 7, -9, 9]) {
          for (const out of [0, 0.6, -0.6, 1.2, -1.2, 2.4, -2.4, 4, -4, 6, -6, 8, -8, 10, -10, 12, -12, 14, -14, 16, -16, 18, -18, 20, -20]) {
            const x = place.x + dx * out - dz * side, z = place.z + dz * out + dx * side
            // (No stall in a house made from rules: its floor is hollow and reads as open ground.)
            if (lotAt(Math.round((x - dx * depth / 2) * M), Math.round((z - dz * depth / 2) * M)) >= 0) continue
            const sx = Math.round((x + dx * 0.9) * M), sz = Math.round((z + dz * 0.9) * M)
            const ground = land.ground_at(sx, sz), floor = land.feet_at(sx, sz) - 1
            if (ground <= -30 || Math.abs(floor - ground) > 5 || isSolidWall(land, sx, floor + 12, sz)) continue
            let safe = true
            for (const u of [-width / 2, 0, width / 2]) {
              for (const v of [0, depth / 2, depth]) {
                const px = x - dz * u - dx * v, pz = z + dx * u - dz * v
                const cx = Math.round(px * M), cz = Math.round(pz * M)
                const mat = land.top_at(cx, cz) & 15
                if (!inLot(px, pz) || mat === 5 || mat === 6 || Math.abs(land.ground_at(cx, cz) - floor) > 9 || lotAt(cx, cz) >= 0) safe = false
              }
            }
            if (!safe || !hasApproach(land, x, z, dx, dz, floor)) continue
            const stall = { ...placement(x, z, dx, dz, floor, width, depth, 2.8, width / 2), compact: true }
            if (!guard || guard.free(walkInGround(stall))) return stall
            if (guard.unknown) return null
          }
        }
      }
    }
  }
  return null
}

// The ground in a street-face record excludes the raised pavement.
// A tall reading is the roof of an arcade, not the walking surface.
function sidewalkFloor(land: WalkInLand, x: number, z: number, ground: number) {
  const floor = (land.feet_at?.(Math.round(x * M), Math.round(z * M)) ?? -Infinity) - 1
  return floor >= ground && floor <= ground + 5 ? floor : ground
}

/**
 * The lowest cell of the first ceiling over a column of a house, room high at least, or null. One fit asks of the same
 * columns from many places along a front, so what was found is kept: from which height up, and where the solid begins.
 */
function ceilings(land: WalkInLand): (cx: number, floorY: number, cz: number) => number | null {
  const known = new Map<number, readonly [from: number, solid: number]>()
  return (cx, floorY, cz) => {
    const from = floorY + 29, most = floorY + HOUSE_CEILING, key = (cx + 1_000_000) * 2_097_152 + (cz + 1_000_000), was = known.get(key)
    // (Nothing solid is between the two. The second may be only as high as the last look went.)
    const kept = was && was[0] <= from && from <= was[1]
    let y = kept ? was[1] : from
    while (y <= most && land.world_kind!(cx, y, cz) === 0) y++
    if (!kept || y > was[1]) known.set(key, [kept ? was[0] : from, y])
    return y <= most ? y : null
  }
}
/**
 * How far over a shop's floor the storey above it begins in one column of a house (cells): the underside of its slab.
 * A column in a wall between two rooms is solid up to that slab's top, or on past it where the wall goes on.
 */
function storeyOver(land: WalkInLand, cx: number, floorY: number, cz: number): number {
  const solid = (dy: number) => { const kind = land.world_kind!(cx, floorY + dy, cz); return kind !== 0 && !HUNG.has(kind & 15) }
  let dy = 20
  if (!solid(dy)) { while (dy < HOUSE_CEILING && !solid(dy)) dy++; return dy }
  while (dy < HOUSE_CEILING && solid(dy)) dy++
  return dy - SLAB
}
/**
 * Whether a floor of the house hangs over a column lower than a room is high, with any air at all under it: a
 * slab, or boards on a plaster ceiling. (Steps of a slab's thickness miss none.) Ground raised over a street that falls away
 * is solid to its top and is no such thing. Neither are a stair, which is wood to its underside, and the top of a desk or a
 * shelf, which is thinner. A wall goes through all of that, and it is its slab that is asked for.
 */
function lowOver(land: WalkInLand, cx: number, cz: number, floorY: number): boolean {
  const at = (dy: number) => { const kind = land.world_kind!(cx, floorY + dy, cz) & 15; return kind === 12 || kind === 15 ? 0 : kind }
  let air = !at(1)
  for (let dy = 2; dy < LEAST_UNDER; dy += SLAB) {
    if (!at(dy)) { air = true; continue }
    if (!air) continue
    let from = dy, to = dy
    while (at(from - 1)) from--
    while (to < from + SLAB && at(to)) to++
    if (to - from >= SLAB && at(from) !== 10) return true
  }
  return !air && storeyOver(land, cx, floorY, cz) < LEAST_UNDER
}
/** What a house hangs under a ceiling or stands beneath it: treads, steel and lamps (kinds.rs). */
const HUNG: ReadonlySet<number> = new Set([10, 12, 15])
/** A room as measured from its door (metres). */
type Room = readonly [leftSpan: number, widthM: number, depthM: number]
/** Under a house's own slab a room is as high as the low shops of the city are (cells from its floor to the slab). */
const LEAST_UNDER = 27
/** How much of such a floor gives way to a room, in columns half a metre apart: a stair's landing, a beam, a wall with a door in it. */
const MOST_LOW = 10
/** How far before a front its old trim is cleared at the most (cells): a garage's and the showroom's (garages.ts, showroom.ts). */
const FRONT_CLEARED = 14
/** A house's floors are this thick (cells). */
const SLAB = 3
/** As high over the pavement as a street floor's ceiling is looked for (cells): the tallest shed's. */
const HOUSE_CEILING = 120
/** All of the ground a fit looks at round its pin (cells): 20 m out, 9 m along and the room itself. */
const HOUSE_REACH = 280

/** The columns a shop's room and its way in from the street take. */
const walkInGround = (fit: WalkInPlacement) => shellGround(fit, ENTRY_CLEAR_CELLS + Math.round((fit.recessM ?? 0) * M))
/** The same for a shopfront made of cells. */
const frontGround = (fit: WalkInPlacement) => shellGround(fit, FRONT_REACH)
const groundOf = (fit: WalkInPlacement) => fit.front ? frontGround(fit) : walkInGround(fit)

/** The largest room behind a front, null where there is none, or 'taken' where the front is a building's with its own rooms. */
function measureRoom(place: StorePlaceMeta, land: WalkInLand, inLot: (x: number, z: number) => boolean, lotAt: LotAt, pinnedTo: ReadonlySet<number>, ceilingOver: ReturnType<typeof ceilings>, frontX: number, frontZ: number, nx: number, nz: number, recessM: number, guard: FitGuard | null): WalkInPlacement | 'taken' | null {
  const tx = -nz
  const tz = nx

  const gBase = sampleLoadedGroundCells(land, frontX, frontZ)
  if (gBase === null) return null

  // feet_at reads the original roof polygon even inside a hollow building or an already carved neighbor.
  // The town supplies only voxel samples because its feet_at describes the ground on a lot.
  const roof = (cx: number, cz: number) => land.feet_at?.(cx, cz) ?? -Infinity
  // A house made whole from rules is hollow and `feet_at` answers its lot's ground: it covers what is under its own first
  // ceiling. The room keeps to the house its front is on, and under that ceiling, so the rooms over it and next door stay.
  let own = -1
  const covered = (wx: number, wz: number, floorY: number): boolean => {
    const cx = Math.round(wx * M), cz = Math.round(wz * M), house = lotAt(cx, cz)
    if (house >= 0) return (own < 0 || house === own) && ceilingOver(cx, floorY, cz) !== null
    if (own >= 0) return false
    if (land.feet_at) return roof(cx, cz) - 1 >= floorY + 29
    return [14, 24, 34, 42].some(dy => isSolidWall(land, cx, floorY + dy, cz))
  }

  // Find the outer edge of the frontage, including a recessed entrance with air behind it.
  let wallOut: number | null = null
  let floorYCells = gBase
  for (let step = 20; step >= -40; step--) {
    const out = step * 0.2
    const sx = frontX + nx * (out + 0.8), sz = frontZ + nz * (out + 0.8)
    const g = sampleLoadedGroundCells(land, sx, sz)
    if (g === null || !covered(frontX + nx * out, frontZ + nz * out, g)) continue
    if (covered(sx, sz, g)) continue
    wallOut = out
    floorYCells = sidewalkFloor(land, sx, sz, g)
    own = lotAt(Math.round((frontX + nx * out) * M), Math.round((frontZ + nz * out) * M))
    if (pinnedTo.size && !pinnedTo.has(own)) return null
    break
  }
  if (wallOut === null) return null
  if (guard && !guard.freeAt(frontX + nx * (wallOut - 0.5), frontZ + nz * (wallOut - 0.5))) return 'taken'
  if (!hasApproach(land, frontX + nx * wallOut, frontZ + nz * wallOut, nx, nz, floorYCells)) return null
  const doorX = frontX + nx * (wallOut - recessM), doorZ = frontZ + nz * (wallOut - recessM)

  const fits = (side: number, depth: number) => {
    const x = doorX + tx * side - nx * depth, z = doorZ + tz * side - nz * depth
    return inLot(x, z) && covered(x, z, floorYCells) && (!guard || guard.freeAt(x, z))
  }
  // The points above are half a metre apart. Where another lot reaches into the room, or into the air cleared before its
  // front, every column there is looked at, and the room is as much narrower as it takes. An open part of the lot over the
  // way (a yard, a setback) may be before a front, but not in a room.
  const standing = (cx: number, cz: number) => {
    if (ceilingOver(cx, floorYCells, cz) !== null) return true
    for (let dy = 2; dy < 29; dy += 3) if (land.world_kind!(cx, floorYCells + dy, cz) !== 0) return true
    return false
  }
  // (A cell more on every side: the writers round the door to whole cells.)
  const onOwnLot = ([leftSpan, widthM, depthM]: Room): Room | null => {
    let left = leftSpan * M, right = widthM * M - left
    const from = -left - 1, to = right + 1, front = -recessM * M - FRONT_CLEARED - 1, back = depthM * M + 1
    if (!lotAt.others(own, [doorX * M, doorZ * M, tx, tz, from, to, front, back])) return [leftSpan, widthM, depthM]
    // (Steps of 0.7 leave out no cell, however the front is turned.)
    for (let s = from; s <= to; s += 0.7) for (let d = front; d <= back; d += 0.7) {
      if (s < 0 ? -s >= left + 1 : s >= right + 1) break
      const cx = Math.floor(doorX * M + tx * s - nx * d), cz = Math.floor(doorZ * M + tz * s - nz * d), house = lotAt(cx, cz)
      if (house < 0 || house === own || (d <= 2 && !standing(cx, cz))) continue
      if (s < 0) left = -s - 2
      else right = s - 2
    }
    left = Math.floor(left) / M
    right = Math.floor(right) / M
    return left < 1.2 || right < 1.2 || left + right < 3.2 ? null : [left, left + right, depthM]
  }

  if (recessM && [-1, 1].some(s => !inLot(doorX + nx * recessM + tx * s, doorZ + nz * recessM + tz * s))) return null

  const market = isSupermarketCategory(place.category)
  const maxHalfWidth = Math.max(3.6, Math.min(6.8, (place.widthM ?? (market ? 11 : 8.5)) / 2 + 0.4))
  // Grow one row at a time. If a taper or courtyard narrows the back, keep the largest rectangle that
  // actually fits instead of rejecting a perfectly usable shallower shop.
  let left = maxHalfWidth, right = maxHalfWidth
  const rooms: Room[] = []
  for (let d = 0.5; d <= (market ? 12 : 10); d += 0.5) {
    if (!fits(0, d)) break
    const span = (sign: number, max: number) => {
      let s = 0
      while (s + 0.5 <= max && fits(sign * (s + 0.5), d)) s += 0.5
      return s
    }
    left = span(-1, left)
    right = span(1, right)
    const width = left + right - 0.6, depth = d - 0.4
    if (left < 1.5 || right < 1.5 || width < 3.2) break
    if (depth >= 3) rooms.push([left - 0.3, width, depth])
  }

  const cellAt = (side: number, back: number) => [Math.floor((doorX + tx * side - nx * back) * M), Math.floor((doorZ + tz * side - nz * back) * M)] as const
  /** The depth at which a room comes to a floor of the house that is too low to be over it: a house on a slope can have a half floor at its back. */
  const lowFloor = ([leftSpan, widthM, depthM]: Room): number => {
    const right = widthM - leftSpan, low = (back: number) => {
      let n = 0
      for (let side = 0.25 - leftSpan; side < right; side += 0.5) if (lowOver(land, ...cellAt(side, back), floorYCells)) n++
      return n
    }
    // (From the front itself: before a door set back, the room's writer clears what is over the way in.)
    const front = -Math.round(recessM * M)
    for (let c = front + 5, total = 0; c < depthM * M + 5; c += 5) {
      const back = Math.min(c / M, depthM), n = low(back)
      total += n
      if (n > widthM) { for (c = Math.round(back * M); c > front + 1 && low((c - 1) / M) > widthM;) c--; return c / M }
      if (total > MOST_LOW) return back
    }
    return Infinity
  }
  // The largest room that keeps to its own lot and ends before such a floor.
  let room: Room | null = null, under = 0
  for (let most = Infinity; !room;) {
    let best: Room | null = null
    for (const r of rooms) if (r[2] <= most && (!best || r[1] * r[2] > best[1] * best[2])) best = r
    if (!best) return null
    const kept = onOwnLot(best)
    if (!kept) { most = best[2] - 0.5; continue }
    if (own < 0) { room = kept; break }
    const low = place.pinned ? Infinity : lowFloor(kept)
    if (low < Infinity) { most = Math.min(low, best[2] - 0.1); continue }
    // The storey over most of the room.
    const heights: number[] = []
    for (let u = 0.5; u < 6; u++) for (let v = 0.5; v < 5; v++) {
      const [cx, cz] = cellAt(kept[1] * u / 6 - kept[0], kept[2] * v / 5)
      heights.push(storeyOver(land, cx, floorYCells, cz))
    }
    // (To a pinned room a half floor gives way, however much there is of it.)
    const over = (place.pinned ? heights.filter((y) => y >= LEAST_UNDER) : heights).sort((x, y) => x - y)
    under = over[Math.floor(over.length / (place.pinned ? 2 : 5))] ?? 0
    if (under < LEAST_UNDER && !place.pinned) most = best[2] - 1
    else room = kept
  }
  const [leftSpan, widthM, depthM] = room

  const midX = Math.round((doorX + tx * (widthM / 2 - leftSpan) - nx * depthM / 2) * M)
  const midZ = Math.round((doorZ + tz * (widthM / 2 - leftSpan) - nz * depthM / 2) * M)
  let clearance = roof(midX, midZ) - 1 - floorYCells
  if (own >= 0) clearance = under
  else if (!land.feet_at) {
    for (let dy = 76; dy >= 30; dy -= 2) {
      if (isSolidWall(land, midX, floorYCells + dy, midZ)) { clearance = dy; break }
    }
  }
  if (clearance < (own >= 0 ? LEAST_UNDER : 30)) return null
  const heightM = Math.min(3.8, (clearance - 1) / M)
  const doorLocalX = leftSpan

  const fit = placement(doorX, doorZ, nx, nz, floorYCells, widthM, depthM, heightM, doorLocalX, recessM)
  // The room was measured at points half a metre apart. This is every column it would write.
  return !guard || guard.free(walkInGround(fit)) ? fit : null
}

function placement(doorX: number, doorZ: number, nx: number, nz: number, floorYCells: number, widthM: number, depthM: number, heightM: number, doorLocalX: number, recessM = 0, fromM = -recessM - (ENTRY_CLEAR_CELLS + 2) / M): WalkInPlacement {
  // Compute tight world-cell AABB covering the carved room + facade punch-through + foundation.
  const corners: [number, number][] = [
    [-0.1, fromM],
    [widthM + 0.1, fromM],
    [-0.1, depthM + 0.2],
    [widthM + 0.1, depthM + 0.2],
  ]
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
  for (const [lx, lz] of corners) {
    const [wx, , wz] = walkInLocalToWorld(
      { doorX, doorZ, floorYCells, nx, nz, widthM, depthM, heightM, doorLocalX, box: [0, 0, 0, 0, 0, 0] },
      lx, 0, lz,
    )
    x0 = Math.min(x0, Math.floor(wx))
    x1 = Math.max(x1, Math.ceil(wx) + 1)
    z0 = Math.min(z0, Math.floor(wz))
    z1 = Math.max(z1, Math.ceil(wz) + 1)
  }
  const y0 = floorYCells - 3
  const y1 = floorYCells + Math.round(heightM * M) + 1

  return {
    doorX,
    doorZ,
    floorYCells,
    nx,
    nz,
    widthM,
    depthM,
    heightM,
    doorLocalX,
    recessM,
    box: [x0, y0, z0, x1, y1, z1],
  }
}

/**
 * Adapts a synthesized interior blueprint to fit cleanly inside a real building's measured walk-in room dimensions
 * without any furniture, sign, or NPC clipping walls or obstructing the open storefront doorway.
 */
export function fitBlueprintToWalkIn(bp: InteriorBlueprint, fit: WalkInPlacement): InteriorBlueprint {
  const frontClear = 0.95
  const sx = fit.widthM / Math.max(1, bp.room.widthM)
  const sz = fit.depthM / Math.max(1, bp.room.depthM)
  const kit = getInteriorModuleKit()

  const mapX = (x: number) => Math.max(0.45, Math.min(fit.widthM - 0.45, x * sx))
  const mapZ = (z: number) => Math.max(0.55, Math.min(fit.depthM - 0.45, z * sz))
  const mapY = (y: number) => Math.min(fit.heightM - 0.35, y)

  const placedBoxes: { x0: number; x1: number; z0: number; z1: number }[] = []
  const modules: InteriorModulePlacement[] = []
  const isOptional = (kind: InteriorModulePlacement['kind']) =>
    kind === 'booth_red' || kind === 'booth_teal' || kind === 'booth_tan' || kind === 'table_bistro' || kind === 'stool_bar' || kind === 'planter_indoor'

  const compact = fit.widthM < 6.2 || fit.depthM < 6.4
  const compactDeli = compact && bp.source === 'procedural' && bp.category === 'grocery'
  const blocksDoor = (x: number, z: number, hx: number, hz: number) =>
    Math.abs(x - fit.doorLocalX) < hx + 0.95 && z - hz < 2.05
  // Place essential fixtures first (counters, ovens, aisles, pickup shelf, checkout), then decor/seating if room permits.
  const ordered = [...bp.modules].sort((a, b) => (isOptional(a.kind) ? 1 : 0) - (isOptional(b.kind) ? 1 : 0))
  for (const m of ordered) {
    const asset = kit[m.kind]
    if (!asset) continue
    const rot = Math.abs(Math.sin(m.yaw ?? 0)) > 0.5
    const hx = m.collider ? m.collider[0] : (rot ? asset.halfZ : asset.halfX)
    const hz = m.collider ? m.collider[1] : (rot ? asset.halfX : asset.halfZ)
    // Tuck the bread rack along the side wall, clear of the view through the stock.
    const wallRack = compactDeli && rot && m.kind === 'aisle_bakery'
    const targetX = wallRack ? (m.x * sx > fit.doorLocalX ? fit.widthM : 0) : m.x * sx
    const x = Math.max(hx + 0.25, Math.min(fit.widthM - hx - 0.25, targetX))
    const z = Math.max(hz + frontClear, Math.min(fit.depthM - hz - 0.25, m.z * sz))
    // Keep front doorway entry corridor clear so the player walks smoothly through the door!
    if (asset.solid && (blocksDoor(x, z, hx, hz) || 2 * hx + 0.5 > fit.widthM || 2 * hz + frontClear + 0.25 > fit.depthM)) continue
    if (asset.solid) {
      const overlaps = placedBoxes.some((b) => x + hx > b.x0 && x - hx < b.x1 && z + hz > b.z0 && z - hz < b.z1)
      if (overlaps && (isOptional(m.kind) || compact)) continue
      placedBoxes.push({ x0: x - hx, x1: x + hx, z0: z - hz, z1: z + hz })
    }
    const y = m.y !== undefined ? Math.min(fit.heightM - 0.45, m.y) : 0.1
    modules.push({ ...m, x, y, z })
  }

  // In a compact deli the fitting pass drops entire aisles and cooler banks.
  // Their full-sized department headers would overlap each other in the window.
  const signsToFit = compactDeli
    ? bp.signs.filter(s => s.id === 'market-banner' || s.id === 'exit-sign')
    : bp.signs
  const signs: InteriorSignPlacement[] = signsToFit.map((s) => {
    if (s.id === 'exit-sign') {
      return {
        ...s,
        title: 'EXIT',
        subtitle: 'WALK OUT TO STREET',
        x: fit.doorLocalX,
        y: Math.min(fit.heightM - 0.35, 2.55),
        z: 0.28,
      }
    }
    if (compactDeli && s.id === 'market-banner') {
      const x = fit.doorLocalX < fit.widthM / 2 ? 1.2 : fit.widthM - 1.2
      return { ...s, x, y: mapY(2.85), z: mapZ(s.z), widthM: 2.2, heightM: 0.45, subtitle: undefined }
    }
    const maxW = Math.max(0.9, fit.widthM - 1.0)
    return {
      ...s,
      x: mapX(s.x),
      y: mapY(s.y),
      z: mapZ(s.z),
      widthM: Math.min(s.widthM, maxW),
    }
  })

  const MIN_NPC_SEP = 0.75
  const hitsBox = (cx: number, cz: number) =>
    placedBoxes.some((b) => cx + 0.28 > b.x0 && cx - 0.28 < b.x1 && cz + 0.28 > b.z0 && cz - 0.28 < b.z1)
  const hitsNpc = (cx: number, cz: number) =>
    npcs.some((o) => Math.hypot(cx - o.x, cz - o.z) < MIN_NPC_SEP)
  // The standing queue can seal the same corridor that was cleared for fixtures.
  const canStand = (cx: number, cz: number) =>
    !(compactDeli && blocksDoor(cx, cz, 0.28, 0.28)) && !hitsNpc(cx, cz)
  const clampNpcX = (cx: number) => Math.max(0.55, Math.min(fit.widthM - 0.55, cx))
  const clampNpcZ = (cz: number) => Math.max(1.6, Math.min(fit.depthM - 0.55, cz))

  const npcs: InteriorNpcPlacement[] = []
  let hasWorker = false
  for (const n of bp.npcs) {
    let x = mapX(n.x)
    let z = Math.max(1.6, mapZ(n.z))
    if (n.role === 'patron_sit') {
      if (fit.widthM < 6.4 || fit.depthM < 6.8) continue
      if (hitsNpc(x, z)) continue
      npcs.push({ ...n, x, z })
      continue
    }
    if (hitsBox(x, z) || !canStand(x, z)) {
      const nudgedZ = Math.max(1.8, Math.min(fit.depthM - 1.2, z - 0.6))
      const candidates: [number, number][] = [
        [clampNpcX(x + 0.85), clampNpcZ(z)],
        [clampNpcX(x - 0.85), clampNpcZ(z)],
        [clampNpcX(x + 1.40), clampNpcZ(z)],
        [clampNpcX(x - 1.40), clampNpcZ(z)],
        [clampNpcX(fit.doorLocalX), nudgedZ],
        [clampNpcX(fit.doorLocalX + 0.90), nudgedZ],
        [clampNpcX(fit.doorLocalX - 0.90), nudgedZ],
        [clampNpcX(fit.doorLocalX), clampNpcZ(nudgedZ - 0.65)],
        [clampNpcX(fit.doorLocalX), clampNpcZ(nudgedZ + 0.65)],
        [clampNpcX(fit.doorLocalX + 1.45), nudgedZ],
        [clampNpcX(fit.doorLocalX - 1.45), nudgedZ],
      ]
      let chosen: [number, number] | null = null
      for (const [cx, cz] of candidates) {
        if (!hitsBox(cx, cz) && canStand(cx, cz)) { chosen = [cx, cz]; break }
      }
      // Never stack two NPCs on the same spot; keep at most one fallback worker in cramped rooms, drop extras (#304).
      if (!chosen && n.role === 'worker' && !hasWorker) {
        for (const [cx, cz] of candidates) {
          if (canStand(cx, cz)) { chosen = [cx, cz]; break }
        }
      }
      if (!chosen) continue
      x = chosen[0]
      z = chosen[1]
    }
    if (n.role === 'worker') hasWorker = true
    npcs.push({ ...n, x, z })
  }

  const shoppingZones: ShoppingAisleZone[] = bp.shoppingZones.map((z) => ({
    ...z,
    x: mapX(z.x),
    z: mapZ(z.z),
    shelfAt: z.shelfAt ? [mapX(z.shelfAt[0]), Math.min(fit.heightM - 0.8, z.shelfAt[1]), mapZ(z.shelfAt[2])] : undefined,
  }))

  return {
    ...bp,
    theme: compactDeli ? { ...bp.theme, wallKind: k(PLASTER, hue(3, 1)), lightIntensity: 0.7 } : bp.theme,
    room: { widthM: fit.widthM, depthM: fit.depthM, heightM: fit.heightM },
    modules,
    signs,
    npcs,
    shoppingZones,
    pickupPoint: [mapX(bp.pickupPoint[0]), mapZ(bp.pickupPoint[1])],
    exitPoint: [fit.doorLocalX, 1.1],
  }
}

/**
 * Generates a single world voxel `Edit` carving the real building's ground-floor cavity, patterned floor,
 * solid sub-floor foundation, wainscoted walls, ceiling with warm recessed lamps, open walk-in doorway punched
 * through the storefront facade, and clear storefront display windows.
 * Uses compact `Edit::Boxes` for axis-aligned facades and sorted horizontal `Edit::Runs` for angled streets.
 * All at once: the page builds a shell a slice a frame with `startWalkInShell` (#958).
 */
export function buildWalkInShellEdit(bp: InteriorBlueprint, fit: WalkInPlacement): Edit {
  const build = startWalkInShell(bp, fit)
  return build.step(Infinity)!
}

/** A shell built a slice at a time: `step(cells)` walks about that many cells (whole layers) and gives the edit once done. */
export interface WalkInShellBuild {
  /** Cells looked at so far (columns while mapping the footprint, then cells layer by layer). */
  readonly cellsWalked: number
  /** Cells the whole build looks at. */
  readonly cellsTotal: number
  step(cellBudget: number): Edit | null
}

/** A world column to the shell's own whole cells `[lx, lz]`, packed as `lz * 4096 + lx` with both 1024 up. One rule for all that writes or reads a shell. */
function shellColumns(fit: WalkInPlacement, doorCX: number): (wx: number, wz: number) => number {
  const { doorX, doorZ, doorLocalX, nx, nz } = fit
  const square = squareFront(fit), cx = Math.round(doorX * M), cz = Math.round(doorZ * M)
  return (wx, wz) => {
    let lx: number, lz: number
    if (square) {
      lx = doorCX - (wx - cx) * nz + (wz - cz) * nx
      lz = -(wx - cx) * nx - (wz - cz) * nz
    } else {
      // `walkInWorldToLocal`, inline (the same sums in the same order, so the same cells).
      const dx = (wx + 0.5) / M - doorX, dz = (wz + 0.5) / M - doorZ
      lx = Math.floor((doorLocalX + dx * (-nz) + dz * nx) * M)
      lz = Math.floor((dx * (-nx) + dz * (-nz)) * M)
    }
    return (lz + 1024) * 4096 + lx + 1024
  }
}

/**
 * Where a painted front of the street can be made real, or null: the house has to stand over the whole of it, and no
 * building with rooms of its own under any of it (#2580). The paint stays where it is refused.
 */
export function fitStreetFrontage(place: StorePlaceMeta, land: WalkInLand, refused?: (why: Refusal) => void): WalkInPlacement | null {
  const f = place.front
  if (!f || !frontTrade(f) || !land.feet_at) return null
  const W = frontWidth(f)
  const at = (u: number, out: number): [number, number] => [Math.floor(f.x - f.nz * u + f.nx * out), Math.floor(f.z + f.nx * u + f.nz * out)]
  const pave: number[] = []
  for (let x = 0; x < W; x++) {
    const [cx, cz] = at(x + 0.5 - W / 2, 5)
    if (sampleLoadedGroundCells(land, cx / M, cz / M) === null) return null
    pave.push(sidewalkFloor(land, cx / M, cz / M, land.ground_at(cx, cz)) - f.ground)
  }
  // Steeper than that and there is no front to stand at, only a wall going into the hill (allow up to 14% SF grades).
  if (Math.min(...pave) < FRONT_LOW + 1 || Math.max(...pave) > 8) return null
  for (const u of [-W / 2 + 1, -W / 4, 0, W / 4, W / 2 - 1]) for (const depth of [3, FRONT_DEPTH / 2, FRONT_DEPTH + 1]) {
    if (land.feet_at(...at(u, -depth)) - 1 < f.ground + FRONT_TOP + 1) return null
  }
  const fit = placement(f.x / M, f.z / M, f.nx, f.nz, f.ground, W / M, FRONT_DEPTH / M, FRONT_TOP / M, W / (2 * M), 0, -(FRONT_REACH + 2) / M)
  const ground = frontGround(fit), state = groundState(land, ground)
  if (state) { refused?.({ ground, state }); return null }
  const [x0, , z0, x1, , z1] = fit.box
  return { ...fit, front: planFront(f, pave), box: [x0, f.ground + FRONT_LOW, z0, x1, f.ground + FRONT_TOP, z1] }
}

/** The world's cells of one pane: `[x0, x1, z]` for each run of columns, and its heights. */
function paneCells(fit: WalkInPlacement, pane: Pane): PaneCells {
  let cells = paneCellsOf.get(pane)
  if (!cells) paneCellsOf.set(pane, cells = findPaneCells(fit, pane))
  return cells
}
type PaneCells = { rows: number[]; y0: number; y1: number; box: Edit['box'] }
/** A pane stays where it is, and is looked at for many frames after a hit near it. */
const paneCellsOf = new WeakMap<Pane, PaneCells>()

function findPaneCells(fit: WalkInPlacement, pane: Pane): PaneCells {
  const [px0, px1, py0, py1, pz0, pz1] = pane
  const column = shellColumns(fit, Math.round(fit.doorLocalX * M))
  const rows: number[] = []
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
  for (let wz = fit.box[2]; wz < fit.box[5]; wz++) {
    let start = -1
    for (let wx = fit.box[0]; wx <= fit.box[3]; wx++) {
      const at = column(wx, wz), lx = at % 4096 - 1024, lz = Math.floor(at / 4096) - 1024
      const mine = wx < fit.box[3] && lx >= px0 && lx < px1 && lz >= pz0 && lz < pz1
      if (mine && start < 0) start = wx
      if (mine || start < 0) continue
      rows.push(start, wx, wz)
      x0 = Math.min(x0, start); x1 = Math.max(x1, wx); z0 = Math.min(z0, wz); z1 = Math.max(z1, wz + 1)
      start = -1
    }
  }
  const y = fit.floorYCells
  return { rows, y0: y + py0, y1: y + py1, box: [x0, y + py0, z0, x1, y + py1, z1] }
}

/** What clears the rest of a pane that has a hole in it, or null for one that is whole or gone (#1443: glass breaks a pane at a time). */
export function brokenPane(fit: WalkInPlacement, pane: Pane, land: Pick<WalkInLand, 'world_kind'>): Edit | null {
  const { rows, y0, y1, box } = paneCells(fit, pane)
  let glass = 0, air = 0
  const left: number[] = []
  for (let y = y0; y < y1; y++) for (let i = 0; i < rows.length; i += 3) for (let x = rows[i]; x < rows[i + 1]; x++) {
    // Only the front's own glass counts. The page's world takes a shell some frames after it is given, and the house's
    // own shop window, glass and gaps, is in the same place until then.
    const kind = land.world_kind!(x, y, rows[i + 2])
    if (!kind) air++
    if (kind !== DISPLAY_PANE) continue
    glass++
    const last = left.length - 5
    if (last >= 0 && left[last + 1] === x && left[last + 2] === y && left[last + 3] === rows[i + 2]) left[last + 1]++
    else left.push(x, x + 1, y, rows[i + 2], 0)
  }
  return glass && air ? editRows(new Int32Array(left), box) : null
}

/**
 * Starts a shell. An axis-aligned room is a few dozen boxes and is done at once; an angled one walks its
 * box's columns once, then its layers, a cell at a time, so the page spreads it over frames (#958: built whole,
 * a 1.7 M-cell shell held the page's thread 11 to 23 ms as a car drove past).
 */
export function startWalkInShell(bp: Pick<InteriorBlueprint, 'theme'>, fit: WalkInPlacement): WalkInShellBuild {
  const W = Math.round(fit.widthM * M)
  const H = Math.round(fit.heightM * M)
  const D = Math.round(fit.depthM * M)
  const doorCX = Math.max(12, Math.min(W - 13, Math.round(fit.doorLocalX * M)))
  const d0 = doorCX - DOOR_HALF_WIDTH_CELLS, d1 = doorCX + DOOR_HALF_WIDTH_CELLS + 1
  const spans = [[4, d0 - 2], [d1 + 2, W - 4]].filter(([lo, hi]) => hi - lo >= 4)
  const doorH = Math.min(H - 5, 23)
  const recess = Math.round((fit.recessM ?? 0) * M)
  const wainH = Math.min(11, Math.floor(H * 0.30))
  const { floor, wallKind, wainscotKind, floorKindA, floorKindB, ceilingKind, accentKind, trimKind } = bp.theme

  const floorKindAt = (lx: number, lz: number): number => {
    if (floor === 'checker') return (((lx >> 2) + (lz >> 2)) & 1) === 0 ? floorKindA : floorKindB
    if (floor === 'wood') return ((lx >> 1) & 1) === 0 && ((lz + lx * 3) % 14) !== 0 ? floorKindA : floorKindB
    if (floor === 'terrazzo') return ((lx * 7 + lz * 13) % 11 === 0) ? floorKindB : floorKindA
    if (floor === 'tile') return (lx % 6 === 0 || lz % 6 === 0) ? floorKindB : floorKindA
    return floorKindA
  }

  // One frontage for both voxel writers. Clear the old Bay sash and reveals before laying the new glass.
  // The door is held fully open along the right jamb, with a flush sill and a clear 1.8 m central approach.
  const frontOut = -ENTRY_CLEAR_CELLS - recess, frontIn = 10
  const frontage: Fitting[] = [
    [1, W - 1, 1, 7, 0, 1, wainscotKind],
    [1, W - 1, 7, H - 1, 0, 1, accentKind],
  ]
  for (const [lo, hi] of spans) {
    frontage.push(
      [lo, hi, 7, doorH + 1, frontOut, 0, 0],
      [lo, hi, 7, doorH + 1, 0, 1, GLASS_CLR],
      [lo, hi, 6, 7, 0, 1, trimKind],
    )
  }
  const leaf = 10
  frontage.push(
    [d0, d1, 1, doorH + 1, frontOut, 2, 0],
    [d0 - 1, d1 + 1, 0, 1, -3 - recess, 2, trimKind],
    [d0 - 1, d0, 1, doorH + 2, -1, 1, trimKind],
    [d1, d1 + 1, 1, doorH + 2, -1, 1, trimKind],
    [d0 - 1, d1 + 1, doorH + 1, doorH + 2, -1, 1, trimKind],
    [d1, d1 + 1, 1, doorH, 1, leaf, trimKind],
    [d1, d1 + 1, 3, doorH - 1, 2, leaf - 1, GLASS_CLR],
    [d1, d1 + 1, 10, 11, 2, leaf - 1, trimKind],
  )

  // Fast path: genuinely axis-aligned placements emit ultra-compact BoxRuns (tag 5, < 3 KB per shop!).
  // Near-axis facades are snapped earlier in `fitWalkInFootprint`, so an unsnapped tilted `fit` stays on
  // the rotated `Edit::Runs` path rather than carving a square shell mismatched to its contents (#397).
  if (squareFront(fit)) {
    const sx = Math.abs(fit.nx) > 0.5 ? Math.sign(fit.nx) : 0
    const sz = Math.abs(fit.nz) > 0.5 ? Math.sign(fit.nz) : 0
    const baseDoorX = Math.round(fit.doorX * M)
    const baseDoorZ = Math.round(fit.doorZ * M)
    const yBase = fit.floorYCells
    const rawBoxes: number[] = []
    let bx0 = Infinity, by0 = Infinity, bz0 = Infinity, bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity

    const pushLocalBox = (lx0: number, lx1: number, ly0: number, ly1: number, lz0: number, lz1: number, kind: number) => {
      if (lx0 >= lx1 || ly0 >= ly1 || lz0 >= lz1) return
      // Map local box corners [lx0..lx1-1] x [lz0..lz1-1] into axis-aligned world cell bounds [wx0..wx1) x [wz0..wz1).
      const dl0 = lx0 - doorCX, dl1 = (lx1 - 1) - doorCX
      const zA = lz0, zB = lz1 - 1
      const c1x = baseDoorX + dl0 * (-sz) + zA * (-sx)
      const c2x = baseDoorX + dl1 * (-sz) + zB * (-sx)
      const c1z = baseDoorZ + dl0 * sx + zA * (-sz)
      const c2z = baseDoorZ + dl1 * sx + zB * (-sz)
      const wx0 = Math.min(c1x, c2x), wx1 = Math.max(c1x, c2x) + 1
      const wz0 = Math.min(c1z, c2z), wz1 = Math.max(c1z, c2z) + 1
      const wy0 = yBase + ly0, wy1 = yBase + ly1
      rawBoxes.push(wx0, wx1, wy0, wy1, wz0, wz1, kind)
      if (wx0 < bx0) bx0 = wx0
      if (wy0 < by0) by0 = wy0
      if (wz0 < bz0) bz0 = wz0
      if (wx1 > bx1) bx1 = wx1
      if (wy1 > by1) by1 = wy1
      if (wz1 > bz1) bz1 = wz1
    }

    // 1. Solid sub-floor foundation under the shop (prevents underside holes on sloped SF hills).
    pushLocalBox(0, W, -3, 0, -2, D, k(CONCRETE, grey(5)))
    // 2. Clear interior cavity air.
    pushLocalBox(1, W - 1, 1, H - 1, 1, D - 1, 0)
    // 3. Patterned floor slab (ly = 0).
    pushLocalBox(0, W, 0, 1, 0, D, floorKindA)
    if (floor === 'checker') {
      for (let z = 0; z < D; z += 4) {
        for (let x = 0; x < W; x += 4) {
          if ((((x >> 2) + (z >> 2)) & 1) === 1) {
            pushLocalBox(x, Math.min(W, x + 4), 0, 1, z, Math.min(D, z + 4), floorKindB)
          }
        }
      }
    } else if (floor === 'wood') {
      for (let x = 2; x < W; x += 4) pushLocalBox(x, Math.min(W, x + 2), 0, 1, 0, D, floorKindB)
    } else if (floor === 'tile') {
      for (let x = 0; x < W; x += 6) pushLocalBox(x, x + 1, 0, 1, 0, D, floorKindB)
      for (let z = 0; z < D; z += 6) pushLocalBox(0, W, 0, 1, z, z + 1, floorKindB)
    }
    // 4. Ceiling + warm recessed lighting coves + architectural beams.
    pushLocalBox(0, W, H - 1, H, 0, D, ceilingKind)
    const lampX1 = Math.floor(W * 0.3), lampX2 = Math.floor(W * 0.7)
    for (let z = 9; z < D - 9; z += 18) {
      pushLocalBox(lampX1, Math.min(W - 1, lampX1 + 2), H - 1, H, z, Math.min(D - 8, z + 6), WARM_LAMP)
      pushLocalBox(lampX2, Math.min(W - 1, lampX2 + 2), H - 1, H, z, Math.min(D - 8, z + 6), WARM_LAMP)
    }
    for (let z = 26; z < D - 4; z += 26) {
      pushLocalBox(1, W - 1, H - 2, H - 1, z, Math.min(D - 1, z + 2), trimKind)
    }
    // 5. Left, right & back interior walls with wainscoting + accent stripes.
    const paintWalls = (ly0: number, ly1: number, mat: number) => {
      pushLocalBox(0, 1, ly0, ly1, 0, D, mat)
      pushLocalBox(W - 1, W, ly0, ly1, 0, D, mat)
      pushLocalBox(0, W, ly0, ly1, D - 1, D, mat)
    }
    paintWalls(1, wainH, wainscotKind)
    paintWalls(wainH, wainH + 1, accentKind)
    paintWalls(wainH + 1, H - 4, wallKind)
    paintWalls(H - 4, H - 3, accentKind)
    paintWalls(H - 3, H - 1, wallKind)

    for (const box of frontage) pushLocalBox(...box)

    // Replace the generated lot's old shop lettering above its awning. The store's own
    // fascia sits on the street face of this board, at the same height as the old sign.
    if (fit.townFront) pushLocalBox(2, W - 2, 26, 37, -11, 0, trimKind)

    const edit = editBoxes(new Int32Array(rawBoxes), [bx0, by0, bz0, bx1, by1, bz1])
    return { cellsWalked: 0, cellsTotal: 0, step: () => edit }
  }

  // General path: angled street facades (e.g. Market St, Columbus Ave) rasterized into sorted horizontal X-runs (`Edit::Runs`).
  const frontKinds = frontCells(frontage, W, 0, H - 1, frontOut, frontIn)
  const lampX1 = Math.floor(W * 0.3), lampX2 = Math.floor(W * 0.7)
  return sliceShell(fit, doorCX, W, frontOut, D, (lx, ly, lz) => {
    // Sub-floor foundation
    if (ly < 0) return lz >= -2 ? k(CONCRETE, grey(5)) : -1
    if (ly >= H) return -1
    if (lz < frontIn && ly < H - 1) {
      const frontKind = frontKinds.at(lx, ly, lz)
      if (frontKind >= 0) return frontKind
    }
    if (lz < 0) return -1
    // Floor
    if (ly === 0) return floorKindAt(lx, lz)
    // Ceiling
    if (ly === H - 1) {
      const isLamp = (lx === lampX1 || lx === lampX1 + 1 || lx === lampX2 || lx === lampX2 + 1) && lz > 8 && lz < D - 8 && (lz % 18) < 6
      return isLamp ? WARM_LAMP : ceilingKind
    }
    // Side & back interior walls
    if (lx === 0 || lx === W - 1 || lz === D - 1) {
      if (ly === wainH || ly === H - 4) return accentKind
      return ly < wainH ? wainscotKind : wallKind
    }
    // Ceiling beams
    if (ly === H - 2 && (lz % 26 === 0 || lz % 26 === 1)) return trimKind
    // Open interior cavity air
    return 0
  }, frontKinds.release)
}

/** Starts a real shopfront (shop-front.ts), which goes down to a pavement that falls away and up over its board. */
export function startFrontShell(fit: WalkInPlacement, plan: FrontPlan): WalkInShellBuild {
  const W = Math.round(fit.widthM * M), D = Math.round(fit.depthM * M)
  const kinds = frontCells(plan.boxes, W, FRONT_LOW, FRONT_TOP, -FRONT_REACH, D)
  return sliceShell(fit, Math.round(fit.doorLocalX * M), W, -FRONT_REACH, D, kinds.at, kinds.release)
}

/** Boxes laid over each other in order, as a table of kinds; -1 where none of them reaches. */
function frontCells(boxes: readonly Fitting[], W: number, low: number, high: number, near: number, far: number) {
  const kinds = new Int32Array(W * (high - low) * (far - near)).fill(-1)
  const index = (lx: number, ly: number, lz: number) => ((ly - low) * (far - near) + lz - near) * W + lx
  for (const [lx0, lx1, ly0, ly1, lz0, lz1, kind] of boxes) {
    for (let ly = ly0; ly < ly1; ly++) {
      for (let lz = lz0; lz < lz1; lz++) kinds.fill(kind, index(lx0, ly, lz), index(lx1, ly, lz))
    }
  }
  return { at: (lx: number, ly: number, lz: number) => kinds[index(lx, ly, lz)], release: () => releaseBuffer(kinds.buffer) }
}

/** Walks the world columns of `fit.box` that fall in `[0, W)` by `[low, high)` of the shell, and asks `cellKind` for each cell (-1: leave it). */
function sliceShell(
  fit: WalkInPlacement, doorCX: number, W: number, low: number, high: number,
  cellKind: (lx: number, ly: number, lz: number) => number, done: () => void,
): WalkInShellBuild {
  const [x0, y0, z0, x1, y1, z1] = fit.box
  const spanX = x1 - x0
  const spanZ = z1 - z0
  // Local `(lxCell, lzCell)` once per XZ column so the Y loop is pure table lookup (filled a row of columns at a time by `step`).
  const colLx = new Int16Array(spanX * spanZ)
  const colLz = new Int16Array(spanX * spanZ)
  colLx.fill(-32000)
  const column = shellColumns(fit, doorCX)
  const mapRow = (wz: number) => {
    const rowOff = (wz - z0) * spanX
    for (let wx = x0; wx < x1; wx++) {
      const at = column(wx, wz), lx = at % 4096 - 1024, lz = Math.floor(at / 4096) - 1024
      if (lx >= 0 && lx < W && lz >= low && lz < high) {
        colLx[rowOff + (wx - x0)] = lx
        colLz[rowOff + (wx - x0)] = lz
      }
    }
  }

  const runs: number[] = []
  const layer = (wy: number) => {
    const ly = wy - fit.floorYCells
    for (let wz = z0; wz < z1; wz++) {
      const rowOff = (wz - z0) * spanX
      let runStart = -1
      let runKind = -1
      for (let wx = x0; wx < x1; wx++) {
        const idx = rowOff + (wx - x0)
        const lx = colLx[idx]
        const kind = lx === -32000 ? -1 : cellKind(lx, ly, colLz[idx])
        if (kind !== runKind) {
          if (runKind >= 0) runs.push(runStart, wx, wy, wz, runKind)
          runStart = wx
          runKind = kind
        }
      }
      if (runKind >= 0) runs.push(runStart, x1, wy, wz, runKind)
    }
  }

  // Columns first (a row of them a turn), then layers bottom up (a whole layer a turn): every `step` walks at
  // least one row or layer and stops once it has walked `cellBudget` cells.
  let mapZ = z0
  let wy = y0
  let walked = 0
  let edit: Edit | null = null
  const total = spanX * spanZ + spanX * spanZ * Math.max(0, y1 - y0)
  return {
    get cellsWalked() { return walked },
    cellsTotal: total,
    step(cellBudget) {
      if (edit) return edit
      let spent = 0
      while (mapZ < z1 && (spent === 0 || spent + spanX <= cellBudget)) { mapRow(mapZ++); spent += spanX }
      const plane = spanX * spanZ
      while (mapZ >= z1 && wy < y1 && (spent === 0 || spent + plane <= cellBudget)) { layer(wy++); spent += plane }
      walked += spent
      if (mapZ < z1 || wy < y1) return null
      const runsArr = new Int32Array(runs)
      runs.length = 0
      edit = editRows(runsArr, fit.box)
      releaseBuffer(runsArr.buffer)
      done()
      releaseBuffer(colLx.buffer)
      releaseBuffer(colLz.buffer)
      return edit
    },
  }
}

interface HydratedShop {
  place: StorePlaceMeta
  fit: WalkInPlacement
  bp: InteriorBlueprint
  outYaw: number
  roomQuatYaw: number
  pieces: Piece[]
  beacons: Map<string, { piece: Piece; baseAt: [number, number, number]; tone: 'pink' | 'emerald' }>
  colliders: { x0: number; x1: number; z0: number; z1: number }[]
  signSpecs: SignSpec[]
}

/**
 * Lower score = higher priority (#1298): prioritizes storefronts facing the player's street and lying
 * ahead of the player's heading so dense blocks prepare visible entrances before shops behind the player
 * or facing away onto a parallel street, while keeping immediate neighbors (<= 12 m) always top priority.
 */
export const shopPriority = (
  doorX: number,
  doorZ: number,
  rawNx: number,
  rawNz: number,
  px: number,
  pz: number,
  fwdX: number,
  fwdZ: number,
  sticky: boolean,
  isPriority: boolean,
): number => {
  const dx = doorX - px
  const dz = doorZ - pz
  const dist = Math.hypot(dx, dz)
  const inv = dist > 1e-3 ? 1 / dist : 0
  const nLen = Math.hypot(rawNx, rawNz)
  const nx = nLen > 1e-3 ? rawNx / nLen : 0
  const nz = nLen > 1e-3 ? rawNz / nLen : 0
  const frontDot = (-dx * nx - dz * nz) * inv
  const aheadDot = (dx * fwdX + dz * fwdZ) * inv
  let score = dist
  // No bonus a farther shop can earn outranks a neighbor, and only the active pickup outranks both.
  if (dist <= 12) score -= 100
  if (frontDot < -0.15 && dist > 14) score += 18
  if (aheadDot < -0.15 && dist > 12) score += 16 * Math.min(1, (dist - 12) / 10)
  else if (aheadDot > 0.25 && frontDot > -0.15) score -= Math.min(6, aheadDot * 6)
  if (sticky) score -= 3
  if (isPriority) score -= 200
  return score
}

const MARKER_STYLE = /* css */ `
[data-panel="walkin-markers"] {
  position: fixed;
  inset: 0;
  z-index: 10;
  pointer-events: none;
  overflow: hidden;
}
[data-panel="walkin-markers"][hidden],
html.first [data-panel="walkin-markers"],
html.map-open [data-panel="walkin-markers"],
html.drawer [data-panel="walkin-markers"],
html.choosing [data-panel="walkin-markers"] { display: none !important; }
.sm-pin {
  position: absolute;
  left: 0;
  top: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px 4px 7px;
  border-radius: 999px;
  background: rgba(10, 14, 22, 0.80);
  border: 1.5px solid rgba(255, 79, 160, 0.72);
  color: #f8fafc;
  font: 700 11px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  letter-spacing: 0.02em;
  white-space: nowrap;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.55);
  pointer-events: none;
  will-change: transform;
}
.sm-pin.checkout { border-color: rgba(52, 211, 153, 0.85); }
.sm-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #ff2a85;
  border: 1.5px solid #ffffff;
  box-shadow: 0 0 10px rgba(255, 42, 133, 0.95);
  flex: none;
}
.sm-pin.checkout .sm-dot {
  background: #10b981;
  box-shadow: 0 0 10px rgba(16, 185, 129, 0.95);
}
.sm-dist {
  font: 600 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: rgba(255, 182, 217, 0.9);
}
.sm-pin.checkout .sm-dist { color: #a7f3d0; }
`

export function createWalkInManager(opts: WalkInManagerOptions): WalkInManager {
  if (typeof document !== 'undefined' && !document.getElementById?.('vw-walkin-markers')) {
    const style = document.createElement('style')
    style.id = 'vw-walkin-markers'
    style.textContent = MARKER_STYLE
    document.head.append(style)
  }
  let stream = new ShopStream()
  let surveyMemory = opts.land.memory
  let retiring: number[] = []
  let lastChange = opts.changes?.editCount ?? 0
  /** The lamps of the fronts standing: where each lights from, and the cell of its bulb. */
  const frontLamps = new Map<string, { at: [number, number, number]; bulb: [number, number, number]; power: number }[]>()
  const fronts = opts.shopWindows ? opts.fronts ?? STREET_FRONTS : null
  /** The fronts of the street that may be made real, as places: known by where they stand, so a list made from another spot finds the same ones. */
  let frontPlaces: StorePlaceMeta[] = []
  let frontsSeen = -1
  /** Fronts whose panes an edit reached, and for how many frames more they are looked at. */
  const paneWatch = new Map<string, number>()
  const paneCut = new WeakSet<Pane>()
  const readFronts = (named: readonly StorePlaceMeta[]) => {
    if (!fronts || fronts.revision === frontsSeen) return
    frontsSeen = fronts.revision
    const known = frontPlaces
    frontPlaces = []
    for (const f of fronts.list) {
      if (!frontTrade(f)) continue
      const old = known.find(p => sameFront(p.front!, f))
      // Only defer to directory shops that actually build a walk-in room (`hasStoreInterior`); non-food named shops
      // (salons, offices, boutiques, bookstores) still get real carved 3D voxel storefronts instead of flat stickers.
      if (!old && named.some(p => {
        if (!hasStoreInterior(p.category)) return false
        const dx = p.x * M - f.x, dz = p.z * M - f.z
        return Math.abs(dx * f.nx + dz * f.nz) < 40 && Math.abs(dz * f.nx - dx * f.nz) < f.width / 2 + (p.widthM ?? 6) * M / 2
      })) continue
      frontPlaces.push(old ?? { id: `front:${(f.x / M).toFixed(1)},${(f.z / M).toFixed(1)}`, name: '', category: 'front', front: f,
        x: f.x / M, z: f.z / M, nx: f.nx, nz: f.nz, widthM: f.width / M })
    }
    // One standing stays in hand till it is let go, whether or not the list still reaches it.
    for (const p of known) if (stream.active.has(p.id) && !frontPlaces.includes(p)) frontPlaces.push(p)
  }
  if (fronts) fronts.laid = f => frontPlaces.some(p => stream.active.has(p.id) && sameFront(p.front!, f) && standing(p.id))
  const mendPanes = () => {
    for (const [id, frames] of paneWatch) {
      const fit = measured.get(id)
      if (!fit?.front || frames <= 0 || !stream.active.has(id)) { paneWatch.delete(id); continue }
      paneWatch.set(id, frames - 1)
      for (const pane of fit.front.panes) {
        // The world is as late to take the rest of the pane as it is the shell, and one edit is enough.
        if (paneCut.has(pane)) continue
        const rest = brokenPane(fit, pane, opts.land)
        if (rest) { paneCut.add(pane); opts.cut?.(rest) }
      }
    }
  }
  const hangLamps = (id: string, fit: WalkInPlacement, plan: FrontPlan) => {
    frontLamps.set(id, plan.lamps.map(({ at: [x, y, z], power }) => ({
      // Just under the bulb: from inside its own cells it would light nothing.
      at: walkInLocalToWorld(fit, x / M, (y - 1.5) / M, z / M), bulb: walkInLocalToWorld(fit, (x - 0.5) / M, y / M, (z - 0.5) / M), power,
    })))
  }
  const moduleKit = getInteriorModuleKit()
  const hydrated = new Map<string, HydratedShop>()
  let builds = 0
  const carvedMeta = new Map<string, { place: StorePlaceMeta; fit: WalkInPlacement; driverQueueCount: number; firstSequence: number; sequences: number[]; covers: number[] }>()
  const carvedFits: WalkInPlacement[] = []
  const unfitIds = new Set<string>()
  /** Places kept out of a building with its own rooms, or waiting for a tile to say. Not unfit: rules and tiles change. */
  const refusals = new Map<string, Refusal>()
  const refused = (id: string) => {
    const why = refusals.get(id)
    if (!why || stillRefused(opts.land, why)) return !!why
    refusals.delete(id)
    return false
  }
  let nearbyPlaces: readonly StorePlaceMeta[] = []

  let signsPass: StorefrontSigns | null = null
  let signsOpening: Promise<void> | null = null
  let signsDirty = false
  let currentInside: HydratedShop | null = null
  let taskBinding: WalkInTaskBinding | null = null
  let scanAcc = 0
  let lastPriorityId: string | null = null
  let scanKeep: ReadonlySet<string> = new Set()
  let animTime = 0
  let activeCue: { remove(): void; text: string } | null = null
  let cueKey = ''
  let lastAction: (() => void) | null = null
  let lastPlayer = { x: 0, y: 0, z: 0, yaw: 0, onFoot: false, driving: false }
  const folkBuf: Person[] = []
  const markerEls = new Map<string, HTMLButtonElement>()
  const markersPanel = opts.hud.panel('walkin-markers')
  markersPanel.hidden = true

  const isTouch = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches

  // While a cue is up, E is a mode over the tools' (pushed with the cue, so it is above them): it never also opens the wheel.
  let cueKeys: (() => void) | null = null
  const clearCue = () => {
    activeCue?.remove()
    activeCue = null
    cueKey = ''
    lastAction = null
    cueKeys?.()
    cueKeys = null
  }

  const clearMarkers = () => {
    for (const el of markerEls.values()) el.remove()
    markerEls.clear()
    markersPanel.hidden = true
  }

  let signsGen = 0
  const ensureSignsPass = () => {
    if (signsPass || signsOpening) return
    const gen = signsGen
    signsOpening = createStorefrontSigns(opts.device, opts.format, DEVICE === 'phone' ? { rows: 4 } : undefined).then((sp) => {
      if (gen !== signsGen) {
        sp.destroy()
        return
      }
      signsOpening = null
      if (DEVICE === 'phone' && hydrated.size === 0) {
        sp.destroy()
        return
      }
      signsPass = sp
      signsDirty = true
    }).catch(() => { if (gen === signsGen) signsOpening = null })
  }

  // The signs shown, and those of a room just made, added to them one a frame: each new sign is painted once, on
  // a frame of its own, and the signs of rooms already shown are not handed over again (#958: a room's signs
  // painted together, with its shell, held one of a chase's frames 4 ms more).
  let shownSigns: SignSpec[] = []
  let queuedSigns: SignSpec[] = []
  /** The set of rooms changed: drop the signs of rooms let go, queue those of rooms made (nearest first, capped at atlas capacity). */
  const syncAllSigns = () => {
    const maxSigns = DEVICE === 'phone' ? 16 : MAX_INTERIOR_SIGNS
    const shops = [...hydrated.values()].sort((a, b) => {
      if (a === currentInside) return -1
      if (b === currentInside) return 1
      return Math.hypot(a.fit.doorX - lastPlayer.x, a.fit.doorZ - lastPlayer.z)
        - Math.hypot(b.fit.doorX - lastPlayer.x, b.fit.doorZ - lastPlayer.z)
    })
    const ordered: SignSpec[] = []
    const wanted = new Set<string>()
    for (const shop of shops) {
      for (const sp of shop.signSpecs) {
        if (ordered.length >= maxSigns) break
        ordered.push(sp)
        wanted.add(sp.id)
      }
      if (ordered.length >= maxSigns) break
    }
    const kept = shownSigns.filter((sp) => wanted.has(sp.id))
    const known = new Set(kept.map((sp) => sp.id))
    const queued: SignSpec[] = []
    for (const sp of ordered) if (!known.has(sp.id)) queued.push(sp)
    if (kept.length !== shownSigns.length) signsDirty = true
    shownSigns = kept
    queuedSigns = queued
    if (wanted.size === 0) {
      if (DEVICE === 'phone' && signsPass) {
        signsPass.destroy()
        signsPass = null
      } else {
        signsPass?.clear()
      }
      signsDirty = false
    } else if (!signsPass) ensureSignsPass()
  }
  /** Once a frame: show one more queued sign, and hand the signs pass the list if it changed. */
  const feedSigns = () => {
    if (!signsPass) return
    const next = queuedSigns.shift()
    if (next) { shownSigns.push(next); signsDirty = true }
    if (!signsDirty) return
    signsDirty = false
    if (shownSigns.length) signsPass.sync(shownSigns)
    else signsPass.clear()
  }

  const zoneForItem = (bp: InteriorBlueprint, item: ActiveShoppingTask['items'][number]): ShoppingAisleZone | null => {
    return bp.shoppingZones.find((z) => z.category === item.category)
      ?? bp.shoppingZones.find((z) => z.aisleNumber === item.aisleNumber)
      ?? bp.shoppingZones[0]
      ?? null
  }

  const shelfCoordsFor = (zone: ShoppingAisleZone, itemIndex: number): [number, number, number] => {
    if (zone.shelfAt) {
      const spread = ((itemIndex % 3) - 1) * 0.45
      const isBackWall = zone.category === 'dairy' || (zone.category === 'produce' && Math.abs(zone.shelfYaw ?? 0) < 0.2)
      return [
        zone.shelfAt[0] + (isBackWall ? spread : 0),
        zone.shelfAt[1],
        zone.shelfAt[2] + (isBackWall ? 0 : spread),
      ]
    }
    return [zone.x, 1.48, zone.z]
  }

  const syncShopBeacons = (shop: HydratedShop) => {
    const wanted = new Map<string, { at: [number, number, number]; tone: 'pink' | 'emerald' }>()
    if (taskBinding && taskBinding.placeId === shop.place.id) {
      const sh = taskBinding.shopping
      const pk = taskBinding.pickupOrder
      if (sh) {
        const remaining = sh.items.filter((i) => !i.collected)
        remaining.forEach((it, idx) => {
          const z = zoneForItem(shop.bp, it)
          if (!z) return
          const sAt = shelfCoordsFor(z, idx)
          wanted.set(`item:${it.id}`, { at: [sAt[0], sAt[1] + 0.56, sAt[2]], tone: 'pink' })
        })
        if (remaining.length === 0) {
          wanted.set('checkout', { at: [shop.bp.pickupPoint[0], 1.75, shop.bp.pickupPoint[1]], tone: 'emerald' })
        }
      } else if (pk?.ready) {
        wanted.set('pickup', { at: [shop.bp.pickupPoint[0], 1.05, shop.bp.pickupPoint[1] + 0.45], tone: 'emerald' })
      }
    }
    for (const [id, b] of shop.beacons) {
      if (!wanted.has(id)) { b.piece.destroy(); shop.beacons.delete(id) }
    }
    for (const [id, spec] of wanted) {
      if (!shop.beacons.has(id)) {
        const asset = getItemBeaconAsset(spec.tone)
        const pc = opts.pieces.add(asset.born, true)
        const baseAt = walkInLocalToWorld(shop.fit, spec.at[0], spec.at[1], spec.at[2])
        pc.pos = [...baseAt]
        pc.rot = [0, 0, 0, 1]
        pc.cell = asset.cell
        shop.beacons.set(id, { piece: pc, baseAt, tone: spec.tone })
      }
    }
  }

  const destroyShop = (shop: HydratedShop) => {
    stream.unload(shop.place.id)
    for (const pc of shop.pieces) pc.destroy()
    shop.pieces.length = 0
    for (const b of shop.beacons.values()) b.piece.destroy()
    shop.beacons.clear()
    if (currentInside === shop) {
      currentInside = null
      clearCue()
      clearMarkers()
      opts.onInsideChanged?.(null)
    }
  }

  const measured = new Map<string, WalkInPlacement>()
  const distanceTo = (place: StorePlaceMeta) => {
    const f = measured.get(place.id)
    return Math.hypot((f?.doorX ?? place.x) - lastPlayer.x, (f?.doorZ ?? place.z) - lastPlayer.z)
  }
  const measure = (place: StorePlaceMeta) => {
    const known = measured.get(place.id)
    if (known) return known
    if (unfitIds.has(place.id) || refused(place.id) || (opts.terrainReady && !opts.terrainReady(place))) return null
    const refuse = (why: Refusal) => { refusals.set(place.id, why) }
    // The list also names shops nobody can enter. They have no room to share a wall with.
    const fit = place.front ? fitStreetFrontage(place, opts.land, refuse) : fitWalkInFootprint(place, opts.land, nearbyPlaces.filter(p => hasStoreInterior(p.category)), refuse)
    if (fit) {
      measured.set(place.id, fit)
      if (!place.front) opts.onPlacement?.(fit)
    } else if (!refusals.has(place.id) && (place.front || sampleLoadedGroundCells(opts.land, place.x, place.z) !== null)) unfitIds.add(place.id)
    return fit
  }
  /** Whether a room measured earlier may still go down. Its rules or its tile can have changed since. */
  const mayLay = (id: string, fit: WalkInPlacement) => {
    const ground = groundOf(fit), state = groundState(opts.land, ground)
    if (!state) return true
    refusals.set(id, { ground, state })
    measured.delete(id)
    return false
  }
  // One room at a time: build the shell and stage hidden furniture in separate slices, then open the room (#958).
  // A built shell is kept (`shells`, bounded), so a room whose cells the world let go is laid again, not rebuilt.
  interface ShellJob {
    place: StorePlaceMeta
    driverQueueCount: number
    fit: WalkInPlacement
    build: WalkInShellBuild | null
    edit: Edit | null
  }
  interface ShopJob extends ShellJob {
    tier: 'room'
    bp: InteriorBlueprint
    moduleAt: number
    furnitureReady: boolean
    furniture: { piece: Piece; cell: number }[]
    colliders: HydratedShop['colliders']
  }
  type Job = ShopJob | ShellJob & { tier: 'front'; plan: FrontPlan }
  let job: Job | null = null
  const cancelJob = () => {
    if (!job) return
    if (job.tier === 'room') for (const { piece } of job.furniture) piece.destroy()
    job = null
  }
  const lastWork = { cells: 0, laid: 0, furnished: 0 }
  // Pruning can detach a shared buffer. Remember its original cache charge
  // and treat detached construction as a miss, never a successful rebuild.
  const shells = new Map<string, { edit: Edit; bytes: number }>()
  const cachedShell = (id: string) => {
    const entry = shells.get(id)
    return entry?.edit.words.length ? entry.edit : null
  }
  let shellBytes = 0
  const dropShell = (id: string) => {
    shellBytes -= shells.get(id)?.bytes ?? 0
    shells.delete(id)
  }
  const keepShell = (id: string, edit: Edit) => {
    dropShell(id)
    shells.set(id, { edit, bytes: edit.words.byteLength })
    shellBytes += edit.words.byteLength
    for (const [old, e] of shells) {
      if (shellBytes <= SHELL_CACHE_BYTES || old === id) break
      shells.delete(old)
      shellBytes -= e.bytes
    }
  }
  const needsShell = (id: string) => {
    const cached = carvedMeta.get(id)
    // A permanent fill can replace the entire room. If a row covering
    // some or all of it retires, recover those cells on the next visit.
    return !cached || cached.sequences.some(seq => !opts.shellRetained(seq)) ||
      cached.covers.some(seq => !opts.shellRetained(seq))
  }
  /** Whether every cell of a front is in the world still, and it was measured in this one. */
  const standing = (id: string) => surveyMemory === opts.land.memory && !needsShell(id)
  const playerForward = (yaw: number): [number, number] => {
    const y = Number.isFinite(yaw) ? yaw : 0
    return [Math.sin(y), -Math.cos(y)]
  }
  const playerInsideFit = (fit: WalkInPlacement | undefined, p = lastPlayer): boolean => {
    if (!fit) return false
    const [lx, lz] = walkInWorldToLocal(fit, p.x, p.z)
    const dy = p.y - fit.floorYCells / M
    return lx >= -0.2 && lx <= fit.widthM + 0.2 && lz >= 0 && lz <= fit.depthM + 0.2 && dy >= -0.8 && dy <= fit.heightM + 0.2
  }
  /** Whether a slot can be found for another room, the lowest-priority other room giving up its own. */
  const evictFor = (keep: ReadonlySet<string> | undefined, dryRun: boolean): boolean => {
    let size = hydrated.size
    const gone = new Set<string>()
    const [fwdX, fwdZ] = playerForward(lastPlayer.yaw)
    while (size >= MAX_HYDRATED) {
      let farKey = ''
      let farScore = -Infinity
      for (const [id, s] of hydrated) {
        if (s === currentInside || playerInsideFit(s.fit) || keep?.has(id) || gone.has(id)) continue
        const sc = shopPriority(
          s.fit.doorX, s.fit.doorZ, s.fit.nx, s.fit.nz,
          lastPlayer.x, lastPlayer.z, fwdX, fwdZ, false, id === lastPriorityId,
        )
        if (sc > farScore) { farScore = sc; farKey = id }
      }
      if (!farKey) return false
      gone.add(farKey)
      size--
    }
    if (!dryRun) {
      for (const id of gone) {
        const shop = hydrated.get(id)!
        hydrated.delete(id)
        destroyShop(shop)
      }
    }
    return true
  }
  const startJob = (place: StorePlaceMeta, driverQueueCount: number, keep?: ReadonlySet<string>, checkShellReady = true): Job | null => {
    const fit = measure(place)
    if (!fit || !mayLay(place.id, fit)) return null
    const build = needsShell(place.id)
    if (checkShellReady && build && opts.shellReady && !opts.shellReady(fit.box)) return null
    const edit = build ? cachedShell(place.id) : null
    const common = { place, driverQueueCount, fit, edit, build: null }
    let j: Job
    if (fit.front) j = { ...common, tier: 'front', plan: fit.front }
    else {
      if (!hydrated.has(place.id) && !evictFor(keep, true)) return null
      const bp = fitBlueprintToWalkIn(opts.blueprintFor(place, driverQueueCount), fit)
      j = { ...common, tier: 'room', bp, moduleAt: 0, furnitureReady: false, furniture: [], colliders: [] }
    }
    if (build && !edit) j.build = buildShell(j)
    return j
  }
  const buildShell = (j: Job) => j.tier === 'front' ? startFrontShell(j.fit, j.plan) : startWalkInShell(j.bp, j.fit)
  const layShell = (j: Job) => {
    const id = j.place.id, front = j.tier === 'front'
    if (!j.edit || !needsShell(id)) return
    const cached = carvedMeta.get(id)
    const covers: number[] = []
    const editIndex = opts.lay(j.edit, cached?.firstSequence, covers, front)
    if (editIndex === null && !cached && !front) throw new Error('Initial shell must have a sequence')
    let bytes = 0
    const sequences = cached?.sequences.filter(seq => opts.shellRetained(seq)) ?? []
    if (editIndex !== null) {
      sequences.push(editIndex)
      lastWork.laid++
      const published = opts.changes?.editsSince(editIndex - 1)[0]
      bytes = published?.walkInShell ? published.words.byteLength : j.edit.words.byteLength
    }
    carvedMeta.set(id, { place: j.place, fit: j.fit, driverQueueCount: j.driverQueueCount,
      firstSequence: front ? 0 : cached?.firstSequence ?? editIndex ?? 0, sequences, covers })
    // This very commit can push an older edit out of the world, and a front with it.
    if (!front || standing(id)) stream.publish(j.place, j.tier, bytes)
    else stream.recordEdit(bytes)
    if (!cached && !front) carvedFits.push(j.fit)
  }
  /** One shell or furniture slice, or publication of the complete room. */
  const pump = (cellBudget: number, keep?: ReadonlySet<string>): HydratedShop | null => {
    const j = job
    if (!j) return null
    const id = j.place.id
    const paced = Number.isFinite(cellBudget)
    // A retained edit may be pruned even while its replacement furniture is staged.
    if (needsShell(id) && !j.edit?.words.length) {
      j.edit = cachedShell(id)
      if (!j.edit) j.build ??= buildShell(j)
    }
    if (j.build) {
      const before = j.build.cellsWalked
      const edit = j.build.step(cellBudget)
      lastWork.cells += j.build.cellsWalked - before
      if (!edit) return null
      j.build = null
      j.edit = edit
      keepShell(id, edit)
      if (paced) return null
    }
    if (j.tier === 'room' && !j.furnitureReady) {
      j.furnitureReady = stageFurniture(j, paced)
      if (paced) return null
    }
    if (paced && needsShell(id) && opts.shellReady && !opts.shellReady(j.edit?.box ?? j.fit.box)) {
      cancelJob()
      return null
    }
    if (!mayLay(id, j.fit)) { cancelJob(); return null }
    if (j.tier === 'front') {
      if (needsShell(id)) layShell(j)
      else if (!stream.active.has(id)) stream.publish(j.place, 'front', 0)
      hangLamps(id, j.fit, j.plan)
      // Glass can have been hit before this visit, or the wall behind the paint before there was a pane.
      for (const pane of j.plan.panes) paneCut.delete(pane)
      paneWatch.set(id, PANE_FRAMES)
      job = null
      scanAcc = SCAN_INTERVAL_S
      return null
    }
    if (!evictFor(keep, false)) {
      cancelJob()
      return null
    }
    layShell(j)
    job = null
    lastWork.furnished++
    return furnish(j)
  }
  const hydrateShop = (place: StorePlaceMeta, driverQueueCount = 2): HydratedShop | null => {
    if (!hasStoreInterior(place.category)) return null
    const existing = hydrated.get(place.id)
    if (existing) return existing
    if (job && job.place.id !== place.id) cancelJob()
    job ??= startJob(place, driverQueueCount, undefined, false)
    return pump(Infinity)
  }
  const stageFurniture = (j: ShopJob, paced: boolean): boolean => {
    const { fit, bp, furniture, colliders } = j
    const roomQuatYaw = -Math.atan2(fit.nx, -fit.nz)
    const end = paced ? Math.min(bp.modules.length, j.moduleAt + FURNITURE_MODULES_PER_FRAME) : bp.modules.length
    let bytes = 0
    for (; j.moduleAt < end; j.moduleAt++) {
      const m = bp.modules[j.moduleAt]
      const asset = moduleKit[m.kind]
      if (!asset) continue
      const size = asset.born.faces.length * 12
      if (paced && bytes > 0 && bytes + size > FURNITURE_BYTES_PER_FRAME) break
      bytes += size
      const pc = opts.pieces.add(asset.born, true)
      const localYaw = m.yaw ?? 0
      pc.pos = walkInLocalToWorld(fit, m.x, m.y ?? 0.1, m.z)
      pc.rot = yawQuat(roomQuatYaw + localYaw)
      pc.cell = 0
      furniture.push({ piece: pc, cell: asset.cell })
      if (asset.solid) {
        const rotated = Math.abs(Math.sin(localYaw)) > 0.5
        const hx = m.collider ? m.collider[0] : (rotated ? asset.halfZ : asset.halfX)
        const hz = m.collider ? m.collider[1] : (rotated ? asset.halfX : asset.halfZ)
        colliders.push({ x0: m.x - hx - 0.10, x1: m.x + hx + 0.10, z0: m.z - hz - 0.10, z1: m.z + hz + 0.10 })
      }
    }
    return j.moduleAt === bp.modules.length
  }
  const furnish = (j: ShopJob): HydratedShop => {
    const { place, fit, bp, colliders } = j
    const outYaw = Math.atan2(fit.nx, -fit.nz)
    const roomQuatYaw = -outYaw
    const pieces = j.furniture.map(({ piece, cell }) => {
      piece.cell = cell
      return piece
    })

    if ((place.lot || fit.compact) && bp.signs[0]) {
      bp.signs.push({ ...bp.signs[0], id: 'front-name', title: place.name.toUpperCase(), subtitle: undefined,
        x: fit.widthM / 2, y: fit.townFront ? 3.15 : fit.heightM - 0.3, z: fit.townFront ? -1.23 : -0.12, widthM: fit.widthM - 0.55, heightM: fit.townFront ? 0.95 : 0.4, yaw: 0 })
    }
    const signSpecs: SignSpec[] = bp.signs.map((s) => {
      const wy = s.yaw + outYaw
      const snx = Math.sin(wy), snz = -Math.cos(wy)
      const rx = snz, rz = -snx
      return {
        id: `walkin:${place.id}:${s.id}`,
        title: s.title,
        subtitle: s.subtitle,
        category: s.category,
        kind: 'fascia',
        at: walkInLocalToWorld(fit, s.x, s.y, s.z),
        hu: [rx * s.widthM * 0.5 * M, 0, rz * s.widthM * 0.5 * M],
        hv: [0, s.heightM * 0.5 * M, 0],
        normal: [snx, 0, snz],
        both: s.both ?? false,
        style: s.style,
      }
    })

    const shop: HydratedShop = {
      place,
      fit,
      bp,
      outYaw,
      roomQuatYaw,
      pieces,
      beacons: new Map(),
      colliders,
      signSpecs,
    }
    syncShopBeacons(shop)
    if (!stream.active.has(place.id)) stream.publish(place, 'room', 0)
    stream.queued.delete(place.id)
    hydrated.set(place.id, shop)
    builds++
    syncAllSigns()
    return shop
  }

  const clearShops = () => {
    for (const shop of hydrated.values()) destroyShop(shop)
    hydrated.clear()
    carvedMeta.clear()
    frontLamps.clear()
    paneWatch.clear()
    frontPlaces = []
    frontsSeen = -1
    lastChange = opts.changes?.editCount ?? 0
    measured.clear()
    carvedFits.length = 0
    unfitIds.clear()
    refusals.clear()
    nearbyPlaces = []
    scanAcc = 0
    lastPlayer.onFoot = false
    lastPriorityId = null
    scanKeep = new Set()
    cancelJob()
    shells.clear()
    shellBytes = 0
    currentInside = null
    clearCue()
    clearMarkers()
    if (DEVICE === 'phone' && signsPass) {
      signsPass.destroy()
      signsPass = null
    } else {
      signsPass?.clear()
    }
    signsDirty = false
    shownSigns = []
    queuedSigns = []
  }

  // A core that Studio puts in place of this one has a memory of its own, even at the same street revision. The fronts
  // were measured in the old one. Growing a memory does not make another.
  const syncSurvey = () => {
    if (surveyMemory === opts.land.memory) return
    surveyMemory = opts.land.memory
    if (job?.tier === 'front') cancelJob()
    for (const p of frontPlaces) {
      // A front can lose a covering edit before it is published. It still owns rows in the world.
      retiring.push(...carvedMeta.get(p.id)?.sequences ?? [])
      forgetFront(p.id)
      carvedMeta.delete(p.id)
      dropShell(p.id)
      measured.delete(p.id)
      unfitIds.delete(p.id)
    }
    frontPlaces = []
    frontsSeen = -1
    scanAcc = SCAN_INTERVAL_S
  }
  const forgetFront = (id: string) => {
    stream.unload(id)
    stream.queued.delete(id)
    frontLamps.delete(id)
    paneWatch.delete(id)
  }
  const surveyReady = () => {
    syncSurvey()
    // Outstanding support work can pin a shell. Do not build a new
    // owner on top of it. The damage itself stays in the world log.
    if (retiring.length) {
      if (opts.retire && !opts.retire(retiring)) return false
      retiring = []
    }
    return true
  }

  const frame = (
    dt: number,
    player: { x: number; y: number; z: number; yaw: number; onFoot: boolean; driving: boolean },
    candidates: readonly StorePlaceMeta[],
    priorityStore?: StorePlaceMeta | null,
  ) => {
    stream.begin()
    lastWork.cells = 0; lastWork.laid = 0; lastWork.furnished = 0
    if (!surveyReady()) return
    nearbyPlaces = candidates
    animTime += dt
    if (player.onFoot && !lastPlayer.onFoot) scanAcc = SCAN_INTERVAL_S
    lastPlayer = { x: player.x, y: player.y, z: player.z, yaw: player.yaw, onFoot: player.onFoot, driving: player.driving }

    // 1. Bob & spin active target beacons across hydrated walk-in stores
    for (const shop of hydrated.values()) {
      if (shop.beacons.size === 0) continue
      const bob = Math.sin(animTime * 3.4) * 1.1
      const rotQ = yawQuat(animTime * 1.8)
      for (const b of shop.beacons.values()) {
        b.piece.pos = [b.baseAt[0], b.baseAt[1] + bob, b.baseAt[2]]
        b.piece.rot = rotQ
      }
    }

    const changes = opts.changes
    if (changes && changes.editCount !== lastChange) {
      const since = changes.editsSince(lastChange)
      lastChange = changes.editCount
      for (const p of frontPlaces) {
        const b = stream.active.has(p.id) && measured.get(p.id)?.box
        if (b && since.some(e => !e.walkInShell && e.box[0] < b[3] && e.box[3] > b[0] && e.box[1] < b[4] && e.box[4] > b[1] &&
          e.box[2] < b[5] && e.box[5] > b[2])) paneWatch.set(p.id, PANE_FRAMES)
      }
    }
    if (paneWatch.size) mendPanes()
    // Off foot, stop as soon as the shell is present, even between scans.
    lastPriorityId = priorityStore?.id ?? null
    if (job?.tier === 'room' && !player.onFoot && job.place.id !== priorityStore?.id) cancelJob()

    // 2. Throttled proximity streaming: choose the highest-priority visible street-level storefronts, evict distant ones.
    scanAcc += dt
    if (scanAcc >= SCAN_INTERVAL_S) {
      scanAcc = 0
      stream.scan()
      // Keep rooms, their 5 cm furniture, sign atlas and staff off the driving path (#958). A front is one shell and no more.
      const offFoot = !player.onFoot
      const [fwdX, fwdZ] = playerForward(player.yaw)
      const groundHere = sampleLoadedGroundCells(opts.land, player.x, player.z)
      const flyingHigh = groundHere !== null && (player.y - groundHere / M) > 18

      // Evict distant hydrated shops (never evict or retire a room physically containing the player, #1705)
      let evictedAny = false
      for (const [id, shop] of hydrated) {
        const d = Math.hypot(shop.fit.doorX - player.x, shop.fit.doorZ - player.z)
        if (d > EVICT_RADIUS_M && shop !== currentInside && !playerInsideFit(shop.fit, player)) {
          hydrated.delete(id)
          destroyShop(shop)
          evictedAny = true
        }
      }
      // Rules loaded into a running world can give a building its own rooms under a shop already open. What stands in the
      // shop and hangs on it goes. The cells of a room are lasting edits and stay, as any cut made before the rules did.
      const overtaken = (fit: WalkInPlacement) => !playerInsideFit(fit, player) &&
        groundState(opts.land, groundOf(fit)) === GROUND_TAKEN
      for (const [id, shop] of hydrated) {
        if (shop === currentInside || !overtaken(shop.fit)) continue
        mayLay(id, shop.fit)
        hydrated.delete(id)
        destroyShop(shop)
        evictedAny = true
      }
      for (const p of frontPlaces) {
        const fit = stream.active.has(p.id) ? measured.get(p.id) : undefined
        if (!fit || !overtaken(fit) || (opts.retire && !opts.retire(carvedMeta.get(p.id)?.sequences ?? []))) continue
        mayLay(p.id, fit)
        forgetFront(p.id)
      }
      for (const p of frontPlaces) {
        if (!stream.active.has(p.id) || distanceTo(p) <= EVICT_RADIUS_M || playerInsideFit(measured.get(p.id), player)) continue
        if (opts.retire && !opts.retire(carvedMeta.get(p.id)?.sequences ?? [])) continue
        forgetFront(p.id)
      }
      if (evictedAny) syncAllSigns()

      const picks = new Map<string, { place: StorePlaceMeta; score: number; q?: number }>()
      if (!flyingHigh) {
        // Discover shifted doors even when nearer tenants already occupy the furniture
        // budget. Survey one additional frontage per scan, giving an active pickup first turn.
        if (priorityStore && !measured.has(priorityStore.id) && !unfitIds.has(priorityStore.id)) measure(priorityStore)
        else if (!offFoot) {
          const unknown = candidates.filter(p => hasStoreInterior(p.category) && !measured.has(p.id) && !unfitIds.has(p.id) &&
            Math.hypot(p.x - player.x, p.z - player.z) < STREAM_RADIUS_M + 24 && !refused(p.id))
          unknown.sort((a, b) =>
            shopPriority(a.x, a.z, a.nx ?? 0, a.nz ?? 0, player.x, player.z, fwdX, fwdZ, false, false)
            - shopPriority(b.x, b.z, b.nx ?? 0, b.nz ?? 0, player.x, player.z, fwdX, fwdZ, false, false))
          if (unknown[0]) measure(unknown[0])
        }
        const consider = (place: StorePlaceMeta, radius: number, q?: number) => {
          if (place.nx === undefined || place.nz === undefined) return
          const f = measured.get(place.id)
          const doorX = f?.doorX ?? place.x, doorZ = f?.doorZ ?? place.z
          const dx = doorX - player.x, dz = doorZ - player.z
          const distance = Math.hypot(dx, dz)
          if (distance > radius) return
          const nx = f?.nx ?? place.nx, nz = f?.nz ?? place.nz
          const visible = dx * nx + dz * nz <= 0 && dx * fwdX + dz * fwdZ >= 0
          if (visible) stream.visible.add(place.id)
          if (unfitIds.has(place.id) || refused(place.id)) return
          const priority = place.id === priorityStore?.id
          if (place.front ? stream.active.has(place.id) && standing(place.id) || !visible : offFoot && !priority) return
          const score = shopPriority(
            doorX, doorZ, nx, nz, player.x, player.z, fwdX, fwdZ,
            hydrated.has(place.id) || job?.place.id === place.id, priority,
          )
          const prev = picks.get(place.id)
          if (!prev || score < prev.score) picks.set(place.id, { place, score, q })
        }
        for (const p of candidates) if (hasStoreInterior(p.category)) consider(p, STREAM_RADIUS_M)
        readFronts(candidates)
        let made = 0
        for (const p of frontPlaces) if (stream.active.has(p.id)) made++
        for (const p of frontPlaces) if (stream.active.has(p.id) || made < MAX_FRONTS) consider(p, STREAM_RADIUS_M)
        if (priorityStore) consider(priorityStore, ORDER_STREAM_RADIUS_M)
        for (const { place, driverQueueCount } of carvedMeta.values()) if (!place.front) consider(place, STREAM_RADIUS_M, driverQueueCount)
        const nearest = [...picks.values()].sort((a, b) => a.score - b.score)
        const selected = new Set<string>()
        if (currentInside) selected.add(currentInside.place.id)
        for (const [id, shop] of hydrated) if (playerInsideFit(shop.fit, player)) selected.add(id)
        for (const { place } of nearest) {
          const { id, front } = place
          if (!front && selected.size >= MAX_HYDRATED && !selected.has(id)) continue
          // A shop awaiting terrain or resident L0 sectors cannot pre-empt one ready to build (#2120).
          if (!measured.has(id) && opts.terrainReady && !opts.terrainReady(place)) continue
          const fit = measured.get(id)
          if (fit && needsShell(id) && opts.shellReady && !opts.shellReady(fit.box)) continue
          if (!front) selected.add(id)
          if (!hydrated.has(id)) stream.queued.set(id, { place, tier: front ? 'front' : 'room' })
        }
        if (job && !stream.queued.has(job.place.id)) cancelJob()
        if (!job) {
          const keep = new Set<string>()
          if (currentInside) keep.add(currentInside.place.id)
          for (const [id, shop] of hydrated) if (playerInsideFit(shop.fit, player)) keep.add(id)
          for (const { place, q } of nearest) {
            if (!place.front && keep.size >= MAX_HYDRATED && !keep.has(place.id)) continue
            if (!stream.queued.has(place.id)) {
              if (hydrated.has(place.id)) keep.add(place.id)
              continue
            }
            if (!job) {
              const started = startJob(place, q ?? 2, keep)
              if (started) {
                job = started
                if (!place.front) keep.add(place.id)
              } else if (place.front && (unfitIds.has(place.id) || refusals.has(place.id))) {
                // One failed frontage probe is enough work for this frame.
                scanAcc = SCAN_INTERVAL_S
                break
              }
            }
          }
          scanKeep = keep
        } else {
          scanKeep = selected
        }
      }
      // A room no longer wanted (walked away, flying high, or got in a car) is not finished.
      if (job && !picks.has(job.place.id)) cancelJob()
    }
    // One turn of the room being made, on every frame.
    if (job) {
      const finished = pump(SHELL_CELLS_PER_FRAME, scanKeep)
      // Chain the next waiting storefront on the very next frame rather than sitting idle for SCAN_INTERVAL_S (#1298).
      if (finished && player.onFoot) scanAcc = SCAN_INTERVAL_S
    }

    // 3. Detect if the player walked inside a hydrated shop (no teleport / no loading!)
    let nowInside: HydratedShop | null = null
    if (player.onFoot && !player.driving) {
      for (const shop of hydrated.values()) {
        const [lx, lz] = walkInWorldToLocal(shop.fit, player.x, player.z)
        const dy = player.y - shop.fit.floorYCells / M
        if (lx >= 0.05 && lx <= shop.fit.widthM - 0.05 && lz >= 0.25 && lz <= shop.fit.depthM - 0.05 && dy >= -0.6 && dy <= shop.fit.heightM) {
          nowInside = shop
          break
        }
      }
    }
    if (nowInside !== currentInside) {
      currentInside = nowInside
      // The occupied shop's signs come first, also when the atlas was full without them.
      syncAllSigns()
      clearCue()
      if (!currentInside) clearMarkers()
      opts.onInsideChanged?.(currentInside?.place ?? null)
      if (currentInside) {
        opts.onSfx?.('door')
        opts.hud.notice(`Entered ${currentInside.bp.name}`, 2000)
      }
    }

    if (!currentInside) return

    // 4. Solid-fixture collision is resolved smoothly through `pushOutFoot` wired into `me.footPushOut`
    // (canceling inward walk input + gently settling overlap without arcade bounce chain reactions, #1132).
    const [lx, lz] = walkInWorldToLocal(currentInside.fit, player.x, player.z)

    // 5. Contextual shelf / checkout / pickup interaction cues while inside!
    let wantKey = ''
    let wantText = ''
    let wantAt: [number, number, number] = walkInLocalToWorld(currentInside.fit, lx, 1.5, lz)
    let wantAct: (() => void) | null = null

    if (taskBinding && taskBinding.placeId === currentInside.place.id) {
      const interactPrefix = isTouch() ? '' : `${actions.glyph('interact', 'keyboard')}  `
      const shopTask = taskBinding.shopping
      if (shopTask) {
        let bestDist = 2.95
        const remaining = shopTask.items.filter((i) => !i.collected)
        remaining.forEach((pending, idx) => {
          const z = zoneForItem(currentInside!.bp, pending)
          if (!z) return
          const sAt = shelfCoordsFor(z, idx)
          const d = Math.min(Math.hypot(lx - z.x, lz - z.z), Math.hypot(lx - sAt[0], lz - sAt[2]))
          if (d < bestDist) {
            bestDist = d
            wantKey = `shop:${pending.id}:${interactPrefix}`
            wantText = `${interactPrefix}${pending.name}${pending.price ? ` ($${pending.price})` : ''}`
            wantAt = walkInLocalToWorld(currentInside!.fit, sAt[0], sAt[1], sAt[2])
            wantAct = () => { opts.onSfx?.('scan'); shopTask.onCollect(pending.id) }
          }
        })
      }
      const pk = taskBinding.pickupOrder
      if (pk && !wantKey) {
        const dPk = Math.hypot(lx - currentInside.bp.pickupPoint[0], lz - currentInside.bp.pickupPoint[1])
        const shopDone = !shopTask || shopTask.items.every((i) => i.collected)
        if (dPk < 2.8 && shopDone) {
          if (pk.ready) {
            wantKey = `pickup:${pk.orderId}:ready:${interactPrefix}`
            wantText = `${interactPrefix}${shopTask ? `Checkout & Load (${pk.label})` : `Pick up ${pk.label}`}`
            wantAt = walkInLocalToWorld(currentInside.fit, currentInside.bp.pickupPoint[0], 1.55, currentInside.bp.pickupPoint[1] + 0.4)
            wantAct = pk.onPickup
          } else {
            const secs = Math.max(1, Math.ceil(pk.delayRemainingS ?? 5))
            wantKey = `pickup:${pk.orderId}:wait:${secs}:${interactPrefix}`
            wantText = `${interactPrefix}Ask staff (${pk.delayReason ?? 'Prepping'} · ${secs}s)`
            wantAt = walkInLocalToWorld(currentInside.fit, currentInside.bp.pickupPoint[0], 1.55, currentInside.bp.pickupPoint[1] + 0.4)
            wantAct = () => pk.onNudge?.()
          }
        }
      }
    }

    if (wantKey !== cueKey) {
      clearCue()
      if (wantKey && wantAct) {
        cueKey = wantKey
        lastAction = wantAct
        const pos = wantAt, act = wantAct
        activeCue = opts.hud.cue(wantText, () => pos, act)
        cueKeys = opts.input.push({
          name: 'walk-in',
          key: (code, e) => {
            if (!actions.matches('interact', code) || e.repeat || !currentInside || !lastAction) return false
            lastAction()
            return true
          },
        })
      }
    }
  }

  const projectOverlay = (project: Project) => {
    if (!currentInside || !taskBinding || taskBinding.placeId !== currentInside.place.id) {
      if (!markersPanel.hidden) clearMarkers()
      return
    }
    const shop = currentInside
    const sh = taskBinding.shopping
    const pk = taskBinding.pickupOrder
    if (!sh && !(pk && pk.ready)) {
      if (!markersPanel.hidden) clearMarkers()
      return
    }
    markersPanel.hidden = false
    const [lx, lz] = walkInWorldToLocal(shop.fit, lastPlayer.x, lastPlayer.z)
    const targets: { id: string; worldAt: [number, number, number]; distM: number; label: string; isCheckout: boolean }[] = []
    if (sh) {
      const remaining = sh.items.filter((i) => !i.collected)
      remaining.forEach((it, idx) => {
        const z = zoneForItem(shop.bp, it)
        if (!z) return
        const sAt = shelfCoordsFor(z, idx)
        targets.push({
          id: `item:${it.id}`,
          worldAt: walkInLocalToWorld(shop.fit, sAt[0], sAt[1] + 0.25, sAt[2]),
          distM: Math.hypot(lx - sAt[0], lz - sAt[2]),
          label: it.name,
          isCheckout: false,
        })
      })
      if (remaining.length === 0 && pk?.ready) {
        targets.push({
          id: 'checkout',
          worldAt: walkInLocalToWorld(shop.fit, shop.bp.pickupPoint[0], 1.55, shop.bp.pickupPoint[1]),
          distM: Math.hypot(lx - shop.bp.pickupPoint[0], lz - shop.bp.pickupPoint[1]),
          label: 'Checkout',
          isCheckout: true,
        })
      }
    } else if (pk?.ready) {
      targets.push({
        id: 'pickup',
        worldAt: walkInLocalToWorld(shop.fit, shop.bp.pickupPoint[0], 1.45, shop.bp.pickupPoint[1] + 0.45),
        distM: Math.hypot(lx - shop.bp.pickupPoint[0], lz - shop.bp.pickupPoint[1]),
        label: 'Pickup Rack',
        isCheckout: true,
      })
    }

    const wantedIds = new Set(targets.map((t) => t.id))
    for (const [id, el] of markerEls) {
      if (!wantedIds.has(id)) { el.remove(); markerEls.delete(id) }
    }
    const vw = typeof innerWidth === 'number' ? innerWidth : 1280
    const vh = typeof innerHeight === 'number' ? innerHeight : 720
    for (const t of targets) {
      let el = markerEls.get(t.id)
      if (!el) {
        el = document.createElement('button')
        el.type = 'button'
        el.className = 'sm-pin'
        markersPanel.append(el)
        markerEls.set(t.id, el)
      }
      const proj = project(t.worldAt)
      if (!proj || proj[0] < -40 || proj[0] > vw + 40 || proj[1] < 24 || proj[1] > vh - 24) {
        el.hidden = true
        continue
      }
      el.hidden = false
      el.className = `sm-pin${t.isCheckout ? ' checkout' : ''}`
      const distStr = `${Math.max(1, Math.round(t.distM))}\u00A0m`
      const modeKey = `${t.label}:${distStr}`
      if (el.dataset.mode !== modeKey) {
        el.dataset.mode = modeKey
        el.replaceChildren()
        const dot = document.createElement('span')
        dot.className = 'sm-dot'
        const name = document.createElement('span')
        name.textContent = t.label
        const dist = document.createElement('span')
        dist.className = 'sm-dist'
        dist.textContent = distStr
        el.append(dot, name, dist)
      }
      const zoom = hudZoom(el)
      el.style.transform = `translate(${(proj[0] / zoom).toFixed(1)}px, ${(proj[1] / zoom).toFixed(1)}px) translate(-50%, -50%)`
    }
  }

  const indoorMapState = (): IndoorMapState | null => {
    const shop = currentInside
    if (!shop) return null
    const bp = shop.bp
    const fixtures: IndoorMapState['fixtures'] = []
    for (const m of bp.modules) {
      const asset = moduleKit[m.kind]
      if (!asset?.solid) continue
      const rotated = Math.abs(Math.sin(m.yaw ?? 0)) > 0.5
      const hw = rotated ? asset.halfZ : asset.halfX
      const hd = rotated ? asset.halfX : asset.halfZ
      const kind: IndoorMapState['fixtures'][number]['kind'] =
        m.kind === 'fridge_wall' || m.kind === 'aisle_dairy' ? 'cooler'
        : m.kind === 'produce_island' || m.kind === 'aisle_produce' ? 'produce'
        : m.kind === 'checkout_lane' ? 'checkout'
        : m.kind.startsWith('aisle_') ? 'aisle'
        : 'counter'
      fixtures.push({ x: m.x, z: m.z, hw, hd, kind })
    }
    const targets: IndoorMapState['targets'] = []
    if (taskBinding && taskBinding.placeId === shop.place.id) {
      const sh = taskBinding.shopping
      const pk = taskBinding.pickupOrder
      if (sh) {
        const remaining = sh.items.filter((i) => !i.collected)
        remaining.forEach((it, idx) => {
          const z = zoneForItem(bp, it)
          if (!z) return
          const sAt = shelfCoordsFor(z, idx)
          targets.push({ id: it.id, x: sAt[0], z: sAt[2], label: it.name, color: '#ff3e9d' })
        })
        if (remaining.length === 0) {
          targets.push({ id: 'checkout', x: bp.pickupPoint[0], z: bp.pickupPoint[1], label: 'Checkout', color: '#10b981', isCheckout: true })
        }
      } else if (pk) {
        targets.push({ id: 'pickup', x: bp.pickupPoint[0], z: bp.pickupPoint[1], label: 'Pickup', color: pk.ready ? '#10b981' : '#f59e0b', isCheckout: true })
      }
    }
    const [lx, lz] = walkInWorldToLocal(shop.fit, lastPlayer.x, lastPlayer.z)
    return {
      widthM: bp.room.widthM,
      depthM: bp.room.depthM,
      playerX: lx,
      playerZ: lz,
      playerYaw: lastPlayer.yaw - shop.outYaw,
      storeName: bp.name,
      fixtures,
      targets,
      exitX: bp.exitPoint[0],
      exitZ: bp.exitPoint[1],
    }
  }

  const lights = (sink: LocalLightSink) => {
    for (const [id, lamps] of frontLamps) {
      if (!standing(id)) continue
      for (const { at, bulb, power } of lamps) {
        // A broken pane leaves it on. Taking out its bulb does not.
        if (opts.land.world_kind && !opts.land.world_kind(Math.floor(bulb[0]), Math.floor(bulb[1]), Math.floor(bulb[2]))) continue
        sink.addPoint(at[0], at[1], at[2], 3.0 * power, 1.75 * power, 0.72 * power, 34, 11, 0.4, 84, LIGHT_EXTRA)
      }
    }
    for (const shop of hydrated.values()) {
      const { widthM, depthM, heightM } = shop.bp.room
      const [r, g, b] = shop.bp.theme.lightColor
      const str = shop.bp.theme.lightIntensity
      const pts: [number, number][] = [
        [widthM * 0.30, depthM * 0.34],
        [widthM * 0.70, depthM * 0.34],
        [widthM * 0.50, depthM * 0.72],
      ]
      for (const [lx, lz] of pts) {
        const [wx, wy, wz] = walkInLocalToWorld(shop.fit, lx, heightM - 0.75, lz)
        sink.addPoint(wx, wy, wz, r * str * 1.4, g * str * 1.4, b * str * 1.4, 90, 36, 0.85, 92, LIGHT_EXTRA)
      }
      for (const m of shop.bp.modules) {
        if (m.kind === 'pizza_oven') {
          const [wx, wy, wz] = walkInLocalToWorld(shop.fit, m.x, 1.3, m.z - 0.4)
          sink.addPoint(wx, wy, wz, 2.3, 0.9, 0.25, 52, 20, 0.65, 92, LIGHT_EXTRA)
        }
      }
      for (const b of shop.beacons.values()) {
        const [wx, wy, wz] = b.baseAt
        if (b.tone === 'pink') sink.addPoint(wx, wy, wz, 1.8, 0.3, 0.95, 34, 14, 0.75, 88, LIGHT_EXTRA)
        else sink.addPoint(wx, wy, wz, 0.25, 1.8, 0.85, 38, 16, 0.8, 88, LIGHT_EXTRA)
      }
    }
  }

  const folk = (_view: View, seconds: number): readonly Person[] => {
    folkBuf.length = 0
    for (const shop of hydrated.values()) {
      for (const npc of shop.bp.npcs) {
        const phase = hash01(npc.seed, 1) * 10
        const p: Person = {
          at: walkInLocalToWorld(shop.fit, npc.x, 0.1, npc.z),
          yaw: npc.yaw + shop.outYaw,
          seed: npc.seed,
          time: seconds + phase,
          glance: Math.sin(seconds * 0.7 + phase) * 0.35,
        }
        if (npc.role === 'worker') {
          p.look = { wear: ['shirt #f4f4f0', `apron ${npc.apronColor ?? '#1f2937'}`, 'cap #111827'] }
        } else if (npc.role === 'delivery_driver') {
          p.reading = 0.92
          p.look = {
            coat: '#1e293b',
            wear: ['jacket', 'helmet #111827', 'vest #eab308'],
            carry: 'phone',
            extra: [{ on: 'chest', at: [0, 2.7, 2.25], size: [3.6, 4.4, 2.4], colour: npc.packColor ?? '#e63946', shiny: true }],
          }
        } else if (npc.role === 'patron_sit') {
          p.move = { move: NAMED.sit, t: 5 }
        } else if (npc.role === 'shopper') {
          p.reading = hash01(npc.seed, 3) > 0.5 ? 0.75 : 0
        }
        folkBuf.push(p)
      }
    }
    return folkBuf
  }

  const pushOutFoot = (
    x: number,
    y: number,
    z: number,
    radius = 3.0,
    out?: [number, number, number],
  ): [number, number, number] | null => {
    if (radius <= 0 || hydrated.size === 0) return null
    const wxM = x / M, wyM = y / M, wzM = z / M, rM = radius / M
    let shop: HydratedShop | null = currentInside
    if (!shop) {
      for (const s of hydrated.values()) {
        const [slx, slz] = walkInWorldToLocal(s.fit, wxM, wzM)
        const sdy = wyM - s.fit.floorYCells / M
        if (slx >= -0.4 && slx <= s.fit.widthM + 0.4 && slz >= -0.4 && slz <= s.fit.depthM + 0.4 && sdy >= -0.8 && sdy <= s.fit.heightM) {
          shop = s
          break
        }
      }
    }
    if (!shop) return null
    const dy = wyM - shop.fit.floorYCells / M
    if (dy < -0.8 || dy > shop.fit.heightM) return null
    let [lx, lz] = walkInWorldToLocal(shop.fit, wxM, wzM)
    const startLx = lx, startLz = lz
    // Resolve overlap against solid indoor counters, shelves, aisles, and fridges.
    for (let i = 0; i < shop.colliders.length; i++) {
      const c = shop.colliders[i]
      if (lx + rM <= c.x0 || lx - rM >= c.x1 || lz + rM <= c.z0 || lz - rM >= c.z1) continue
      const cx = lx < c.x0 ? c.x0 : lx > c.x1 ? c.x1 : lx
      const cz = lz < c.z0 ? c.z0 : lz > c.z1 ? c.z1 : lz
      const ex = lx - cx, ez = lz - cz
      const d2 = ex * ex + ez * ez
      if (d2 >= rM * rM) continue
      if (d2 > 1e-8) {
        const d = Math.sqrt(d2)
        const pen = rM - d
        lx += (ex / d) * pen
        lz += (ez / d) * pen
      } else {
        const penL = (lx + rM) - c.x0
        const penR = c.x1 - (lx - rM)
        const penF = (lz + rM) - c.z0
        const penB = c.z1 - (lz - rM)
        const minP = Math.min(penL, penR, penF, penB)
        if (minP === penL) lx -= penL
        else if (minP === penR) lx += penR
        else if (minP === penF) lz -= penF
        else lz += penB
      }
    }
    // Gentle non-penetration against standing shop NPCs (0.28 m capsule radius) without bouncing.
    const npcR = rM + 0.28
    const npcR2 = npcR * npcR
    for (let i = 0; i < shop.bp.npcs.length; i++) {
      const npc = shop.bp.npcs[i]
      const dx = lx - npc.x, dz = lz - npc.z
      const d2 = dx * dx + dz * dz
      if (d2 >= npcR2) continue
      const d = Math.sqrt(d2)
      const pen = npcR - d
      if (d > 1e-4) {
        lx += (dx / d) * pen
        lz += (dz / d) * pen
      } else {
        lz -= pen
      }
    }
    const dlx = lx - startLx, dlz = lz - startLz
    if (dlx === 0 && dlz === 0) return null
    const sepX = (dlx * (-shop.fit.nz) + dlz * (-shop.fit.nx)) * M
    const sepZ = (dlx * shop.fit.nx + dlz * (-shop.fit.nz)) * M
    if (out) { out[0] = sepX; out[1] = 0; out[2] = sepZ; return out }
    return [sepX, 0, sepZ]
  }

  return {
    shopWindows: !!opts.shopWindows,
    get currentPlace() { return currentInside?.place ?? null },
    get currentPlacement() { return currentInside?.fit ?? null },
    get currentBlueprint() { return currentInside?.bp ?? null },
    get inside() { return currentInside !== null },
    isWalkInReady(placeId) { return hydrated.has(placeId) },
    placementFor(placeId) { syncSurvey(); return measured.get(placeId) },
    blueprintFor(placeId) { return hydrated.get(placeId)?.bp },
    containsCellXZ(cx, cz) {
      for (const { id } of frontPlaces) {
        // The box first: this is asked for every texel of grass, and whether a shell still stands is the dearer question.
        const fit = stream.active.has(id) && measured.get(id)
        if (!fit || cx < fit.box[0] || cx >= fit.box[3] || cz < fit.box[2] || cz >= fit.box[5] || !standing(id)) continue
        const [x, z] = walkInWorldToLocal(fit, cx / M, cz / M)
        if (x >= -0.3 && x <= fit.widthM + 0.3 && z >= -0.6 && z <= fit.depthM + 0.3) return true
      }
      if (carvedFits.length === 0) return false
      const wxM = cx / M, wzM = cz / M
      for (let i = 0; i < carvedFits.length; i++) {
        const f = carvedFits[i]
        if (cx < f.box[0] - 2 || cx > f.box[3] + 2 || cz < f.box[2] - 2 || cz > f.box[5] + 2) continue
        const [lx, lz] = walkInWorldToLocal(f, wxM, wzM)
        if (lx >= -0.3 && lx <= f.widthM + 0.3 && lz >= -0.6 && lz <= f.depthM + 0.3) return true
      }
      return false
    },
    ensureShop(place, driverQueueCount = 2) {
      if (!surveyReady()) return null
      const s = hydrateShop(place, driverQueueCount)
      return s?.fit ?? null
    },
    setTask(binding) {
      taskBinding = binding
      for (const shop of hydrated.values()) syncShopBeacons(shop)
    },
    frame,
    pushOutFoot,
    projectOverlay,
    indoorMapState,
    lights,
    prepareSigns(to, view, sun, day, dull, temporal) {
      if (hydrated.size === 0) return false
      if (!signsPass) { ensureSignsPass(); return false }
      feedSigns()
      return signsPass.prepare(to, view, sun, day, dull, null, temporal)
    },
    warm() {
      if (DEVICE === 'phone' || signsPass) return Promise.resolve()
      ensureSignsPass()
      return signsOpening ?? Promise.resolve()
    },
    recordSigns(pass) {
      if (hydrated.size === 0 || !signsPass) return
      signsPass.record(pass)
    },
    folk,
    get builds() { return builds },
    work: () => lastWork,
    shopStats: () => stream.snapshot(!!opts.shopWindows, distanceTo, (id, tier) => tier === 'room' || standing(id)),
    reset() {
      clearShops()
      surveyMemory = opts.land.memory
      retiring = []
      stream = new ShopStream()
      taskBinding = null
    },
    rebindGpu(next) {
      signsGen++
      try { signsPass?.destroy() } catch { /* old device already lost */ }
      signsPass = null
      signsOpening = null
      signsDirty = true
      opts.device = next.device
      opts.format = next.format
      opts.pieces = next.pieces
      if (next.changes) opts.changes = next.changes
    },
  }
}
