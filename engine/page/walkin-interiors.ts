// Seamless Walk-In Street-Level Store & Restaurant Interiors (#343).
// Carves ground-floor cavities directly inside real San Francisco & city buildings (zero teleport, zero loading screen),
// fits procedural or 1:1 custom interior blueprints to each building's measured footprint & street angle,
// and streams 5 cm sculpted furniture pieces, 3D interior signs, ceiling lights, and staff/shoppers as you approach!
import type { Target } from '../probe/gpu.ts'
import { actions } from './actions.ts'
import { ShopStream, type ShopTier } from './shop-stream.ts'
import { RUN, RUN_FLOATS } from './shop-joinery.ts'
import type { NeighborhoodLand } from './places-data.ts'
import { DEVICE } from './bay.ts'
import { hudZoom } from './hud-shell.ts'
import { boxes as editBoxes, rows as editRows, ownershipMasks, reachOf, type Edit } from './edits.ts'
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
import { interiorPlan, interiorSeed, isSupermarketCategory } from './interior-blueprint.ts'
import type {
  ActiveShoppingTask,
  IndoorMapState,
  PickupOrder,
  InteriorLand,
  StorePlaceMeta,
} from './interior-blueprint.ts'

import { BAY_DEPTH, stockWindow } from './shop-display.ts'
import { FRONT_DEPTH, FRONT_LOW, FRONT_TOP, frontTrade, frontWidth, planFront, type FrontPlan, type Pane } from './shop-front.ts'
import { DISPLAY_PANE, DOOR_HALF_WIDTH_CELLS, footprintsMeet, hasStoreInterior, sameFront, STREET_FRONTS, type StreetFronts } from './storefront-layout.ts'

const M = 10 // 10 world cells per metre
const CONCRETE = 7, PLASTER = 9, WOOD = 10, GLASS = 11, LAMP = 15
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
  /** Only the commercial gap beside a home entrance is available. */
  sharedFront?: boolean
  /** Opening cut at the actual shop span when the original fit was behind a solid wall. */
  streetFront?: boolean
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

interface WalkInLand extends InteriorLand, Pick<NeighborhoodLand, 'memory' | 'bay_street_faces_local' | 'bay_street_face_count'> {
  /** In the Bay, the unedited height of the roof (or the sidewalk outside), in cells. */
  feet_at?(x: number, z: number): number
}

export interface WalkInManagerOptions {
  /** #1443. Fit shallow displays independently of the walk-in room budget. */
  retire?: (sequences: readonly number[]) => boolean
  flushChanges?: () => void
  changes?: {
    readonly editCount: number
    editsSince(seq: number): readonly Edit[]
    walkInCutSurvives?(bay: Edit, edits: readonly Edit[], isCut: (edit: Edit) => boolean): boolean
  }
  themeFor?: (place: StorePlaceMeta) => InteriorBlueprint['theme']
  shopWindows?: boolean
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
  /** Commits a world voxel edit cleanly across sector workers, physics mover, and main-thread core. */
  lay: (edit: Edit, firstSequence?: number, covers?: number[]) => number | null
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
  isDoorRejected(placeId: string): boolean
  isResurveying(placeId: string): boolean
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
  /** Emits display lights, room lights and target beacons for active stores. */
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
 */
export function fitWalkInFootprint(place: StorePlaceMeta, land: WalkInLand, neighbors: readonly StorePlaceMeta[] = [], displayOnly = false): WalkInPlacement | null {
  if (!land.world_kind) return null
  if (place.nx === undefined || place.nz === undefined) return null
  const nLen = Math.hypot(place.nx, place.nz)
  if (!Number.isFinite(nLen) || nLen < 0.1) return null
  if (place.lot && place.widthM && place.nx === 0 && Math.abs(place.nz) === 1) {
    const width = place.widthM - 0.6
    return { ...placement(place.x, place.z, 0, place.nz, place.lot.floorYCells, width, Math.min(9, place.lot.depthM - 0.5), 2.8, width / 2), townFront: true }
  }
  const actualX = place.nx / nLen, actualZ = place.nz / nLen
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
  for (const recess of [0, 1.2]) {
    for (const shift of [0, 0.6, -0.6, 1.8, -1.8, 3.6, -3.6]) {
      if (Math.abs(shift) > Math.max(0, halfFront)) continue
      const x = place.x - actualZ * shift, z = place.z + actualX * shift
      const square = measureRoom(place, land, inLot, x, z, nx, nz, recess, displayOnly)
      if (square) return square
      if (nx !== actualX || nz !== actualZ) {
        const angled = measureRoom(place, land, inLot, x, z, actualX, actualZ, recess, displayOnly)
        if (angled) return angled
      }
    }
  }
  if (displayOnly) return null
  // Some mapped businesses occupy an open stall or a building too small for the fitted floor
  // plan. Give those a counter-service room on their own parcel, with a walkable approach.
  if (land.feet_at && land.top_at) {
    for (const [width, depth] of [[3.2, 3.4], [2.8, 2.2]]) {
      // A corner kiosk may face the cross street. Try its signed facade first.
      for (const [dx, dz] of [[nx, nz], [-nz, nx], [nz, -nx], [-nx, -nz], [actualX, actualZ], [-actualZ, actualX], [actualZ, -actualX], [-actualX, -actualZ]]) {
        for (const side of [0, -0.6, 0.6, -1.2, 1.2, -1.8, 1.8, -2.4, 2.4, -3.6, 3.6, -5, 5, -7, 7, -9, 9]) {
          for (const out of [0, 0.6, -0.6, 1.2, -1.2, 2.4, -2.4, 4, -4, 6, -6, 8, -8, 10, -10, 12, -12, 14, -14, 16, -16, 18, -18, 20, -20]) {
            const x = place.x + dx * out - dz * side, z = place.z + dz * out + dx * side
            const sx = Math.round((x + dx * 0.9) * M), sz = Math.round((z + dz * 0.9) * M)
            const ground = land.ground_at(sx, sz), floor = land.feet_at(sx, sz) - 1
            if (ground <= -30 || Math.abs(floor - ground) > 5 || isSolidWall(land, sx, floor + 12, sz)) continue
            let safe = true
            for (const u of [-width / 2, 0, width / 2]) {
              for (const v of [0, depth / 2, depth]) {
                const px = x - dz * u - dx * v, pz = z + dx * u - dz * v
                const cx = Math.round(px * M), cz = Math.round(pz * M)
                const mat = land.top_at(cx, cz) & 15
                if (!inLot(px, pz) || mat === 5 || mat === 6 || Math.abs(land.ground_at(cx, cz) - floor) > 9) safe = false
              }
            }
            if (safe && hasApproach(land, x, z, dx, dz, floor)) return { ...placement(x, z, dx, dz, floor, width, depth, 2.8, width / 2), compact: true }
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

function measureRoom(place: StorePlaceMeta, land: WalkInLand, inLot: (x: number, z: number) => boolean, frontX: number, frontZ: number, nx: number, nz: number, recessM: number, displayOnly: boolean): WalkInPlacement | null {
  const tx = -nz
  const tz = nx

  const gBase = sampleLoadedGroundCells(land, frontX, frontZ)
  if (gBase === null) return null

  // feet_at reads the original roof polygon even inside a hollow building or an already carved neighbor.
  // The town supplies only voxel samples because its feet_at describes the ground on a lot.
  const roof = (cx: number, cz: number) => land.feet_at?.(cx, cz) ?? -Infinity
  const covered = (wx: number, wz: number, floorY: number): boolean => {
    const cx = Math.round(wx * M), cz = Math.round(wz * M)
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
    break
  }
  if (wallOut === null) return null
  if (!hasApproach(land, frontX + nx * wallOut, frontZ + nz * wallOut, nx, nz, floorYCells)) return null
  const doorX = frontX + nx * (wallOut - recessM), doorZ = frontZ + nz * (wallOut - recessM)

  const fits = (side: number, depth: number) => {
    const x = doorX + tx * side - nx * depth, z = doorZ + tz * side - nz * depth
    return inLot(x, z) && covered(x, z, floorYCells)
  }

  if (recessM && [-1, 1].some(s => !inLot(doorX + nx * recessM + tx * s, doorZ + nz * recessM + tz * s))) return null

  const market = isSupermarketCategory(place.category)
  const maxHalfWidth = Math.max(3.6, Math.min(6.8, (place.widthM ?? (market ? 11 : 8.5)) / 2 + 0.4))
  // Grow one row at a time. If a taper or courtyard narrows the back, keep the largest rectangle that
  // actually fits instead of rejecting a perfectly usable shallower shop.
  let left = maxHalfWidth, right = maxHalfWidth
  let leftSpan = 0, widthM = 0, depthM = 0
  for (let d = 0.5; d <= (displayOnly ? 1.5 : market ? 12 : 10); d += 0.5) {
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
    if (displayOnly && d === 1.5) {
      leftSpan = left - 0.3
      widthM = width
      depthM = BAY_DEPTH / M
    } else if (depth >= 3 && width * depth > widthM * depthM) {
      leftSpan = left - 0.3
      widthM = width
      depthM = depth
    }
  }
  if (!depthM) return null

  const midX = Math.round((doorX + tx * (widthM / 2 - leftSpan) - nx * depthM / 2) * M)
  const midZ = Math.round((doorZ + tz * (widthM / 2 - leftSpan) - nz * depthM / 2) * M)
  let clearance = roof(midX, midZ) - 1 - floorYCells
  if (!land.feet_at) {
    for (let dy = 76; dy >= 30; dy -= 2) {
      if (isSolidWall(land, midX, floorYCells + dy, midZ)) { clearance = dy; break }
    }
  }
  if (clearance < 30) return null
  const heightM = Math.min(3.8, (clearance - 1) / M)
  const doorLocalX = leftSpan

  return placement(doorX, doorZ, nx, nz, floorYCells, widthM, depthM, heightM, doorLocalX, recessM)
}

/** A shop pin can be on the home door of a mixed wall. Prefer the
 * fitted commercial span. On older tiles, measure the remaining wall
 * next to the portal, leaving its casing and approach untouched. */
function fitStreetFront(place: StorePlaceMeta, fit: WalkInPlacement, land: WalkInLand, neighbors: readonly StorePlaceMeta[]) {
  if (!land.memory || !land.bay_street_faces_local || !land.bay_street_face_count || !land.feet_at) return fit
  const x = Math.round(fit.doorX * M), z = Math.round(fit.doorZ * M)
  const ptr = land.bay_street_faces_local(x, z)
  const faces = new Float32Array(land.memory.buffer, ptr, land.bay_street_face_count() * RUN_FLOATS)
  type Run = { x: number; z: number; nx: number; nz: number; u: number; half: number; floor: number; out: number }
  const portals: Run[] = [], shops: Run[] = []
  const left = -fit.doorLocalX * M, right = left + fit.widthM * M
  for (let i = 0; i < faces.length; i += RUN_FLOATS) {
    const form = faces[i + RUN.form]
    if (form !== 0 && form !== 17 && form !== 25) continue
    const nx = faces[i + RUN.nx], nz = faces[i + RUN.nz]
    const dx = faces[i + RUN.x], dz = faces[i + RUN.z]
    // Compact kiosks can face the cross street. Check the whole lot
    // against portal casings before filtering for parallel street runs.
    if (fit.compact && form !== 0) {
      const depth = fit.depthM * M
      const centre = (depth - ENTRY_CLEAR_CELLS) / 2
      if (footprintsMeet({ x: -fit.nx * centre, z: -fit.nz * centre, cos: fit.nz, sin: fit.nx,
        halfWidth: fit.widthM * M / 2, halfDepth: (depth + ENTRY_CLEAR_CELLS) / 2 },
        { x: dx, z: dz, cos: nz, sin: nx, halfWidth: faces[i + RUN.width] / 2 + 5, halfDepth: 5 })) return null
    }
    if (nx * fit.nx + nz * fit.nz < 0.95) continue
    const u = -dx * fit.nz + dz * fit.nx, half = faces[i + RUN.width] / 2
    const out = dx * fit.nx + dz * fit.nz
    if (Math.abs(out) > 42 || Math.abs(u) > 100 + half) continue
    const run = { x: x + dx, z: z + dz, nx, nz, u, half, out, floor: faces[i + RUN.ground] }
    if (form === 0) shops.push(run)
    else portals.push(run)
  }
  const entries = portals.filter(e => Math.abs(e.out) <= 15)
  const conflict = entries.some(e => e.u - e.half - 5 < right && e.u + e.half + 5 > left)
  // A long recess can stop behind the street wall. A painted sash or
  // a layer of untouched masonry would still hide all the physical stock.
  const sealed = shops.find(s => {
    const dx = place.x * M - s.x, dz = place.z * M - s.z
    return s.out > ENTRY_CLEAR_CELLS + (fit.recessM ?? 0) * M &&
      Math.abs(dx * s.nx + dz * s.nz) < 3 && Math.abs(-dx * s.nz + dz * s.nx) <= s.half + 1
  })
  if (!conflict && !sealed) return fit
  // A relocated shop can sit higher on the kerb and lower under the
  // roof. Reserve the same two roof cells as the original room probe.
  const roof = (cx: number, cz: number, nx: number, nz: number, depth = BAY_DEPTH) => {
    const wx = cx - nx * depth, wz = cz - nz * depth
    const distance = Math.hypot(wx - place.x * M, wz - place.z * M)
    if (neighbors.some(p => p.id !== place.id && Math.hypot(wx - p.x * M, wz - p.z * M) < distance + 2.5)) return -Infinity
    return Math.min(land.feet_at!(Math.floor(cx - nx * 3), Math.floor(cz - nz * 3)),
      land.feet_at!(Math.floor(wx), Math.floor(wz)))
  }
  const heightAt = (x: number, z: number, nx: number, nz: number, width: number, floor: number, depth = BAY_DEPTH) => {
    let height = fit.heightM
    for (const u of [-width / 2 + 0.5, 0, width / 2 - 0.5]) {
      height = Math.min(height, (roof(x - nz * u, z + nx * u, nx, nz, depth) - floor - 2) / M)
    }
    return height
  }
  if (sealed && !conflict) {
    const { x, z, nx, nz, half } = sealed
    if (portals.some(e => Math.abs(e.out - sealed.out) <= 15 && Math.abs(e.u - sealed.u) < e.half + half + 1)) return null
    const width = Math.floor(2 * half)
    const floor = sidewalkFloor(land, x / M + nx * 0.9, z / M + nz * 0.9, sealed.floor)
    const walkIn = hasStoreInterior(place.category)
    if (width < (walkIn ? 29 : 15) || width > 130 || Math.abs(floor - fit.floorYCells) > 6) return fit
    let height = heightAt(x, z, nx, nz, width, floor)
    if (height < 2.9) return fit
    if (!walkIn) return { ...placement(x / M, z / M, nx, nz, floor, width / M,
      BAY_DEPTH / M, height, width / (2 * M)), streetFront: true }
    const side = (place.z * M - z) * nx - (place.x * M - x) * nz
    // Keep a full-width doorway next to a single display on a narrow
    // wall. Probe the new footprint back into the same parcel.
    const door = Math.sign(side || 1) * (width / 2 - DOOR_HALF_WIDTH_CELLS - 2)
    const cx = (x - nz * door) / M, cz = (z + nx * door) / M
    let depth = 0
    for (let d = 5; d <= Math.round(fit.depthM * M); d += 5) {
      const h = heightAt(x, z, nx, nz, width, floor, d)
      if (h < 2.9) break
      height = Math.min(height, h)
      depth = d
    }
    if (depth < 30 || !hasApproach(land, cx, cz, nx, nz, floor)) return fit
    return { ...placement(cx, cz, nx, nz, floor, width / M, depth / M, height, (width / 2 + door) / M),
      streetFront: true }
  }
  const nearest = entries.sort((a, b) => Math.abs(a.u) - Math.abs(b.u))[0]
  const reach = (place.widthM ?? fit.widthM) * M
  const matched = shops.filter(s => Math.abs(s.out) <= 15 && Math.abs(s.u) - s.half < reach / 2 &&
    entries.every(e => Math.abs(e.u - s.u) >= e.half + s.half + 4))
    .sort((a, b) => Math.abs(a.u) - Math.abs(b.u))[0]
  const gap = (x: number, z: number, nx: number, nz: number, width: number, grade: number) => {
    const floor = sidewalkFloor(land, x / M + nx * 0.9, z / M + nz * 0.9, grade)
    const height = heightAt(x, z, nx, nz, width, floor)
    if (height < 2.9) return null
    return { ...placement(x / M, z / M, nx, nz, floor, width / M, BAY_DEPTH / M,
      height, width / (2 * M)), sharedFront: true }
  }
  if (matched) {
    const { x, z, nx, nz, half, floor } = matched
    const width = Math.floor(2 * half) - 2
    if (width < 15) return null
    return gap(x, z, nx, nz, width, floor)
  }
  let best = null
  for (const sign of [-1, 1]) {
    const { nx, nz } = nearest
    let end = nearest.half + DOOR_HALF_WIDTH_CELLS + 1
    const start = end
    while (end - start < reach && end <= reach &&
      entries.every(e => e === nearest || Math.abs(e.u - nearest.u - sign * end) > e.half + DOOR_HALF_WIDTH_CELLS) &&
      roof(nearest.x - nz * sign * end, nearest.z + nx * sign * end, nx, nz) >= nearest.floor + 31) end++
    const width = Math.floor(end - start) - 2
    if (width < 15 || (best && width <= best.width)) continue
    const mid = sign * (start + end) / 2
    const cx = nearest.x - nz * mid, cz = nearest.z + nx * mid
    const floor = land.ground_at(Math.round(cx + nx * 9), Math.round(cz + nz * 9))
    best = { x: cx, z: cz, nx, nz, floor, width }
  }
  if (!best) return null
  return gap(best.x, best.z, best.nx, best.nz, best.width, best.floor)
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
export function fitBlueprintToWalkIn(bp: InteriorBlueprint, fit: WalkInPlacement, display = false): InteriorBlueprint {
  const frontClear = display ? BAY_DEPTH / M + 0.05 : 0.95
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
    !((compactDeli || display) && blocksDoor(cx, cz, 0.28, 0.28)) && !hitsNpc(cx, cz)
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
export function buildWalkInShellEdit(bp: InteriorBlueprint, fit: WalkInPlacement, display?: StorePlaceMeta): Edit {
  const build = startWalkInShell(bp, fit, display)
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

function squareFront(fit: WalkInPlacement) {
  return (Math.abs(fit.nx) > 1 - 1e-6 && Math.abs(fit.nz) < 1e-6)
    || (Math.abs(fit.nz) > 1 - 1e-6 && Math.abs(fit.nx) < 1e-6)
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

/** Where a painted front of the street can be made real, or null: the house has to stand over the whole of it. */
export function fitStreetFrontage(place: StorePlaceMeta, land: WalkInLand): WalkInPlacement | null {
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
  // Steeper than that and there is no front to stand at, only a wall going into the hill.
  if (Math.min(...pave) < FRONT_LOW + 3 || Math.max(...pave) > 5) return null
  for (const u of [-W / 2 + 1, -W / 4, 0, W / 4, W / 2 - 1]) for (const depth of [3, FRONT_DEPTH / 2, FRONT_DEPTH + 1]) {
    if (land.feet_at(...at(u, -depth)) - 1 < f.ground + FRONT_TOP + 1) return null
  }
  const fit = placement(f.x / M, f.z / M, f.nx, f.nz, f.ground, W / M, FRONT_DEPTH / M, FRONT_TOP / M, W / (2 * M), 0, -(FRONT_REACH + 2) / M)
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

/** The stock and its lighting use exactly the same clearance. */
function shopOpenings(fit: WalkInPlacement, display?: StorePlaceMeta) {
  const width = Math.round(fit.widthM * M)
  const windowOnly = display && (fit.sharedFront || !hasStoreInterior(display.category))
  const center = Math.round(fit.doorLocalX * M)
  const doorCX = windowOnly || fit.streetFront ? center : Math.max(12, Math.min(width - 13, center))
  const d0 = windowOnly ? 0 : doorCX - DOOR_HALF_WIDTH_CELLS
  const d1 = windowOnly ? 0 : doorCX + DOOR_HALF_WIDTH_CELLS + 1
  const spans = windowOnly ? [[3, width - 3]] : fit.streetFront
    ? [[1, d0 - 1], [d1 + 1, width - 1]] : [[4, d0 - 2], [d1 + 2, width - 4]]
  return { windowOnly, doorCX, d0, d1, spans: spans.filter(([lo, hi]) => hi - lo >= 4),
    doorH: Math.min(Math.round(fit.heightM * M) - 5, 23) }
}

// A compact shop can have space for a door and a display but no usable
// span on either side of a centred door. Move only the door, keeping the
// same measured lot, wall endpoints and width for both tiers.
function fitDisplayOpening(fit: WalkInPlacement, place: StorePlaceMeta, land: WalkInLand) {
  if (shopOpenings(fit, place).spans.length) return fit
  if (fit.sharedFront || !hasStoreInterior(place.category)) return null
  const edge = (DOOR_HALF_WIDTH_CELLS + 2) / M
  const other = fit.widthM - edge
  if (other <= edge) return null
  const positions = fit.doorLocalX >= fit.widthM / 2 ? [other, edge] : [edge, other]
  for (const doorLocalX of positions) {
    const shift = doorLocalX - fit.doorLocalX
    const doorX = fit.doorX - fit.nz * shift, doorZ = fit.doorZ + fit.nx * shift
    const offset = { ...fit, doorX, doorZ, doorLocalX, streetFront: true }
    if (shopOpenings(offset, place).spans.length && hasApproach(land, doorX, doorZ, fit.nx, fit.nz, fit.floorYCells)) return offset
  }
  return null
}

/**
 * Starts a shell. An axis-aligned room is a few dozen boxes and is done at once; an angled one walks its
 * box's columns once, then its layers, a cell at a time, so the page spreads it over frames (#958: built whole,
 * a 1.7 M-cell shell held the page's thread 11 to 23 ms as a car drove past).
 */
export function startWalkInShell(
  bp: Pick<InteriorBlueprint, 'theme'>, fit: WalkInPlacement, display?: StorePlaceMeta,
  part: 'whole' | 'bay' | 'extension' = 'whole',
): WalkInShellBuild {
  const plan = fit.front
  const W = Math.round(fit.widthM * M)
  const H = Math.round(fit.heightM * M)
  const D = Math.round(fit.depthM * M)
  const { windowOnly, doorCX, d0, d1, spans, doorH } = shopOpenings(fit, display)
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
  const frontOut = plan ? -FRONT_REACH : -ENTRY_CLEAR_CELLS - recess
  const frontIn = plan ? D : display ? BAY_DEPTH : 10
  // Unlit sash glass (248) transmits the real room even at night. On diagonal
  // walls the marcher also joins the steps of this pane into one sheet.
  const glazing = display ? DISPLAY_PANE : GLASS_CLR
  const frontage: Fitting[] = plan ? plan.boxes : []
  if (!plan && part !== 'extension') {
    frontage.push(
      [1, W - 1, 1, 7, 0, 1, wainscotKind],
      [1, W - 1, 7, H - 1, 0, 1, accentKind],
    )
    if (display) {
      // Replace the old projecting sash across the jambs and lintel too.
      const frame = k(WOOD, hue(10, 7)), bead = k(WOOD, hue(10, 5))
      const top = Math.min(H - 1, doorH + 7)
      // Only a doorway needs clearance down to the threshold. Under a
      // display sill keep the pavement, which can rise across the span.
      frontage.push([0, W, windowOnly ? 6 : 1, top, frontOut, 0, 0],
        [0, W, 0, top, -1, 1, frame], [0, W, 0, 2, -2, 0, bead],
        [0, W, 6, 7, -2, 0, bead], [0, W, doorH + 1, doorH + 2, -2, 0, bead])
    }
    const seed = display ? interiorSeed(display) : 0
    for (const [lo, hi] of spans) {
      frontage.push(
        [lo, hi, 7, doorH + 1, frontOut, 0, 0],
        [lo, hi, 7, doorH + 1, 0, 1, glazing],
        [lo, hi, 6, 7, 0, 1, trimKind],
      )
      if (display) stockWindow(frontage, {
        place: display, seed, lo, hi, depth: BAY_DEPTH, height: H - 1, doorLo: d0, doorHi: d1,
      })
    }
    const leaf = 10
    if (!windowOnly) frontage.push(
      [d0, d1, 1, doorH + 1, frontOut, 2, 0],
      [d0 - 1, d1 + 1, 0, 1, -3 - recess, 2, trimKind],
      [d0 - 1, d0, 1, doorH + 2, -1, 1, trimKind],
      [d1, d1 + 1, 1, doorH + 2, -1, 1, trimKind],
      [d0 - 1, d1 + 1, doorH + 1, doorH + 2, -1, 1, trimKind],
      [d1, d1 + 1, 1, doorH, 1, leaf, trimKind],
      [d1, d1 + 1, 3, doorH - 1, 2, leaf - 1, glazing],
      [d1, d1 + 1, 10, 11, 2, leaf - 1, trimKind],
    )
  }

  // Fast path: genuinely axis-aligned placements emit ultra-compact BoxRuns (tag 5, < 3 KB per shop!).
  // Near-axis facades are snapped earlier in `fitWalkInFootprint`, so an unsnapped tilted `fit` stays on
  // the rotated `Edit::Runs` path rather than carving a square shell mismatched to its contents (#397).
  const axisAligned = squareFront(fit)
  // Streamed edits use rows on both axes. The world can retire and
  // merge rows around permanent damage. Boxes are permanent ownership masks.
  if (axisAligned && !display) {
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
  // Clip before allocating column tables. Keep the full depth D in the
  // material rules so the join cannot acquire an extra wall or floor seam.
  const low = part === 'extension' ? BAY_DEPTH : frontOut
  const high = plan ? D : part === 'bay' ? BAY_DEPTH : D
  const bounds = plan || part === 'whole' ? fit.box : placement(fit.doorX, fit.doorZ, fit.nx, fit.nz,
    fit.floorYCells, fit.widthM, high / M, fit.heightM, fit.doorLocalX, fit.recessM, (low - 2) / M).box
  const [x0, y0, z0, x1, y1, z1] = bounds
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
  const frontDepth = part === 'extension' ? 0 : frontIn - frontOut
  // A front's own plan also goes down to a pavement that falls away, and up over its board.
  const frontLow = plan ? FRONT_LOW : 0, frontHigh = plan ? FRONT_TOP : H - 1
  const frontKinds = new Int32Array(W * (frontHigh - frontLow) * frontDepth).fill(-1)
  const frontIndex = (lx: number, ly: number, lz: number) => ((ly - frontLow) * frontDepth + lz - frontOut) * W + lx
  for (const [lx0, lx1, ly0, ly1, lz0, lz1, kind] of frontage) {
    for (let ly = ly0; ly < ly1; ly++) {
      for (let lz = lz0; lz < lz1; lz++) frontKinds.fill(kind, frontIndex(lx0, ly, lz), frontIndex(lx1, ly, lz))
    }
  }
  const lampX1 = Math.floor(W * 0.3), lampX2 = Math.floor(W * 0.7)

  // A light plaster reveal separates the stock from the dark wood
  // below it. Only closed displays have a back here. Never lay a
  // temporary wall across the join with the room.
  const reveal = k(PLASTER, hue(3, 1))
  const base = k(WOOD, hue(2, 6))
  const cellKind = (lx: number, ly: number, lz: number): number => {
    if (plan) return frontKinds[frontIndex(lx, ly, lz)]
    // Sub-floor foundation
    if (ly < 0) return (lx >= 0 && lx < W && lz >= -2 && lz < D) ? k(CONCRETE, grey(5)) : -1
    if (ly >= H) return -1
    if (lx < 0 || lx >= W || lz >= D) return -1
    if (lz < frontIn && ly < H - 1) {
      const frontKind = frontKinds[frontIndex(lx, ly, lz)]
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
      if (display && (lz < BAY_DEPTH || lz === D - 1)) return ly < 7 ? base : reveal
      if (ly === wainH || ly === H - 4) return accentKind
      return ly < wainH ? wainscotKind : wallKind
    }
    // Ceiling beams
    if (ly === H - 2 && (lz % 26 === 0 || lz % 26 === 1)) return trimKind
    // Open interior cavity air
    return 0
  }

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
      edit = editRows(runsArr, bounds)
      releaseBuffer(runsArr.buffer)
      releaseBuffer(frontKinds.buffer)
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

/** Test actual removing strokes, including mixed solver rows. The
 * enclosing edit box alone can span several shops on a diagonal. */
export function breachesBay(fit: WalkInPlacement, edit: Edit) {
  if (edit.walkInShell) return false
  const [x0, y0, z0, x1, y1, z1] = edit.box, b = fit.box
  const floor = fit.floorYCells, top = floor + fit.heightM * M
  if (x0 >= b[3] || x1 <= b[0] || z0 >= b[5] || z1 <= b[2] || y0 >= top || y1 <= floor) return false
  const { nx, nz } = fit, half = fit.widthM * M / 2
  // Match mapRow: square fronts index from the snapped door cell.
  // Test cell centres, so a neighbouring row sharing an edge cannot hit.
  const square = squareFront(fit)
  const along = half - (square ? shopOpenings(fit).doorCX + 0.5 : fit.doorLocalX * M)
  const depth = (BAY_DEPTH - Number(square)) / 2
  const x = square ? Math.round(fit.doorX * M) + 0.5 : fit.doorX * M
  const z = square ? Math.round(fit.doorZ * M) + 0.5 : fit.doorZ * M
  const bay = { x: x - nz * along - nx * depth, z: z + nx * along - nz * depth,
    cos: nz, sin: nx, halfWidth: half, halfDepth: BAY_DEPTH / 2 }
  for (const { words: w } of ownershipMasks(edit, true)) {
    if (w[0] === 0) {
      const [, x, y, z, radius] = w
      const [u, v] = walkInWorldToLocal(fit, (x + 0.5) / M, (z + 0.5) / M)
      if (Math.hypot(Math.max(0, -u, u - fit.widthM) * M, Math.max(0, floor - y, y - top),
        Math.max(0, -v * M, v * M - BAY_DEPTH)) <= reachOf(radius, 0)) return true
      continue
    }
    for (let i = 2; i < w.length; i += 7) {
      if (w[i + 2] >= top || w[i + 3] <= floor || w[i] >= w[i + 1] || w[i + 4] >= w[i + 5]) continue
      if (!footprintsMeet(bay, { x: (w[i] + w[i + 1]) / 2, z: (w[i + 4] + w[i + 5]) / 2,
        cos: 1, sin: 0, halfWidth: (w[i + 1] - w[i] - 1) / 2, halfDepth: (w[i + 5] - w[i + 4] - 1) / 2 })) continue
      if (square) return true
      // Touching a rotated boundary does not imply a shared voxel.
      // Test cell centres using the same half-open intervals as mapRow.
      for (let z = Math.max(w[i + 4], b[2]); z < Math.min(w[i + 5], b[5]); z++) {
        for (let x = Math.max(w[i], b[0]); x < Math.min(w[i + 1], b[3]); x++) {
          const [u, v] = walkInWorldToLocal(fit, (x + 0.5) / M, (z + 0.5) / M)
          if (u >= 0 && u * M < Math.round(fit.widthM * M) && v >= 0 && v * M < BAY_DEPTH) return true
        }
      }
    }
  }
  return false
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
  const breached = new Set<string>()
  const maskNeeded = new Set<string>()
  // Local lighting belongs to the same retained header, before and
  // after the room opens. Cache the mounting cells with the active bay.
  type Downlight = { at: [number, number, number]; mount: [number, number, number]; power?: number }
  const downlights = new Map<string, Downlight[]>()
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
      // A shop of the directory has its own wall, also when its sign found no room.
      if (!old && named.some(p => {
        const dx = p.x * M - f.x, dz = p.z * M - f.z
        return Math.abs(dx * f.nx + dz * f.nz) < 40 && Math.abs(dz * f.nx - dx * f.nz) < f.width / 2 + (p.widthM ?? 6) * M / 2
      })) continue
      frontPlaces.push(old ?? { id: `front:${(f.x / M).toFixed(1)},${(f.z / M).toFixed(1)}`, name: '', category: 'front', front: f,
        x: f.x / M, z: f.z / M, nx: f.nx, nz: f.nz, widthM: f.width / M })
    }
    // One standing stays in hand till it is let go, whether or not the list still reaches it.
    for (const p of known) if (stream.active.has(p.id) && !frontPlaces.includes(p)) frontPlaces.push(p)
  }
  if (fronts) fronts.laid = f => frontPlaces.some(p => stream.active.has(p.id) && sameFront(p.front!, f) && liveTier(p.id, 'bay') !== null)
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
  const mountLights = (place: StorePlaceMeta, fit: WalkInPlacement) => {
    if (fit.front) {
      downlights.set(place.id, fit.front.lamps.map(({ at: [x, y, z], power }) => {
        // Just under the bulb: from inside its own cells it would light nothing.
        const at = walkInLocalToWorld(fit, x / M, (y - 1.5) / M, z / M)
        return { at, mount: walkInLocalToWorld(fit, (x - 0.5) / M, y / M, (z - 0.5) / M), power }
      }))
      return
    }
    const { spans, doorH, doorCX } = shopOpenings(fit, place)
    const lamps: Downlight[] = []
    for (const [lo, hi] of spans) {
      const count = Math.min(3, Math.ceil((hi - lo) / 24))
      for (let i = 0; i < count; i++) {
        const x = (lo + (i + 0.5) * (hi - lo) / count) / M
        const mount = walkInLocalToWorld(fit, x, (doorH + 1) / M, 0)
        if (squareFront(fit)) {
          // mapRow uses the rounded doorway and integral cell offsets.
          const along = Math.floor(x * M) - doorCX
          mount[0] = Math.round(fit.doorX * M) - fit.nz * along
          mount[2] = Math.round(fit.doorZ * M) + fit.nx * along
        }
        lamps.push({ at: walkInLocalToWorld(fit, x, (doorH - 1) / M, 0.11), mount })
      }
    }
    downlights.set(place.id, lamps)
  }
  const moduleKit = getInteriorModuleKit()
  const hydrated = new Map<string, HydratedShop>()
  let builds = 0
  const carvedMeta = new Map<string, { place: StorePlaceMeta; fit: WalkInPlacement; driverQueueCount: number; firstSequence: number; sequences: number[]; covers: number[] }>()
  const carvedFits: WalkInPlacement[] = []
  const unfitIds = new Set<string>()
  const reservedDoors = new Set<string>()
  const resurveying = new Set<string>()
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
    if (!opts.shopWindows) stream.unload(shop.place.id)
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
    if (unfitIds.has(place.id) || (opts.terrainReady && !opts.terrainReady(place))) return null
    let fit = place.front ? fitStreetFrontage(place, opts.land)
      : fitWalkInFootprint(place, opts.land, nearbyPlaces, opts.shopWindows && !hasStoreInterior(place.category))
    if (place.front) {
      if (fit) measured.set(place.id, fit)
      else unfitIds.add(place.id)
      return fit
    }
    if (fit && opts.shopWindows && !fit.townFront) {
      fit = fitStreetFront(place, fit, opts.land, nearbyPlaces)
      // Failure here means the original doorway is a reserved entrance.
      if (!fit) reservedDoors.add(place.id)
    }
    if (fit && opts.shopWindows) fit = fitDisplayOpening(fit, place, opts.land)
    if (fit) {
      resurveying.delete(place.id)
      measured.set(place.id, fit)
      opts.onPlacement?.(fit)
    } else if (sampleLoadedGroundCells(opts.land, place.x, place.z) !== null) {
      resurveying.delete(place.id)
      unfitIds.add(place.id)
    }
    return fit
  }
  // One room at a time: build the shell and stage hidden furniture in separate slices, then open the room (#958).
  // A built shell is kept (`shells`, bounded), so a room whose cells the world let go is laid again, not rebuilt.
  interface ShellJob {
    key: string
    place: StorePlaceMeta
    driverQueueCount: number
    fit: WalkInPlacement
    build: WalkInShellBuild | null
    edit: Edit | null
  }
  interface ShopJob extends ShellJob {
    tier: 'room'
    bayMask: Edit | null
    bp: InteriorBlueprint
    moduleAt: number
    furnitureReady: boolean
    furniture: { piece: Piece; cell: number }[]
    colliders: HydratedShop['colliders']
  }
  type Job = ShopJob | ShellJob & { tier: 'bay'; theme: InteriorBlueprint['theme'] }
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
  const hasBreach = (id: string, fit: WalkInPlacement, edits: readonly Edit[], bay: Edit | null) => {
    const isCut = (edit: Edit) => breachesBay(fit, edit)
    if (!edits.some(isCut)) return false
    // A covering row may outlive the bounded shell cache. Schedule
    // the same sliced bay builder before treating this as a breach.
    if (!bay?.words.length) {
      maskNeeded.add(id)
      scanAcc = SCAN_INTERVAL_S
      return false
    }
    return opts.changes?.walkInCutSurvives?.(bay, edits, isCut) ?? true
  }
  let shellBytes = 0
  const keepShell = (id: string, edit: Edit) => {
    const had = shells.get(id)
    if (had) { shellBytes -= had.bytes; shells.delete(id) }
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
  const liveTier = (id: string, tier: ShopTier): ShopTier | null => {
    if (!opts.shopWindows) return tier
    if (surveyMemory !== opts.land.memory || needsShell('bay:' + id)) return null
    return tier === 'room' && !needsShell(id) ? 'room' : 'bay'
  }
  const retainedRoom = (id: string) => liveTier(id, 'room') === 'room'
  const insideShop = () => currentInside && retainedRoom(currentInside.place.id) ? currentInside : null
  // Close inspection exposes the back of the doorway. Open the cavity
  // before an impact changes that view, keeping furniture off the drive.
  const approaching = (distance: number, priority: boolean) =>
    distance <= (lastPlayer.onFoot || priority ? 12 : lastPlayer.driving ? 0 : 6)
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
  const startJob = (place: StorePlaceMeta, driverQueueCount: number, keep?: ReadonlySet<string>, tier: ShopTier = 'room', checkShellReady = true): Job | null => {
    const fit = measure(place)
    if (!fit || (tier === 'room' && fit.sharedFront)) return null
    const key = tier === 'bay' ? 'bay:' + place.id : place.id
    const needsLay = needsShell(key)
    if (checkShellReady && needsLay && opts.shellReady && !opts.shellReady(fit.box)) return null
    const build = needsLay || (tier === 'bay' && maskNeeded.has(place.id))
    const edit = build ? cachedShell(key) : null
    const common = { place, key, driverQueueCount, fit, edit, build: null }
    let j: Job
    if (tier === 'bay') {
      j = { ...common, tier, theme: (place.front ? null : opts.themeFor?.(place)) ?? interiorPlan(place).theme }
    } else {
      if (!hydrated.has(place.id) && !evictFor(keep, true)) return null
      const bp = fitBlueprintToWalkIn(opts.blueprintFor(place, driverQueueCount), fit, opts.shopWindows)
      j = { ...common, tier, bp, bayMask: opts.shopWindows ? cachedShell('bay:' + place.id) : null, moduleAt: 0, furnitureReady: false, furniture: [], colliders: [] }
    }
    if (build && !edit) j.build = buildPart(j)
    return j
  }
  const buildPart = (j: Job) => j.tier === 'bay'
    ? startWalkInShell(j, j.fit, j.place, 'bay')
    : opts.shopWindows ? startWalkInShell(j.bp, j.fit, j.place, 'extension') : startWalkInShell(j.bp, j.fit)
  const layShell = (j: Job) => {
    if (!j.edit || !needsShell(j.key)) return
    const cached = carvedMeta.get(j.key)
    const covers: number[] = []
    const editIndex = opts.lay(j.edit, cached?.firstSequence, covers)
    if (editIndex === null && !cached && !opts.shopWindows) throw new Error('Initial shell must have a sequence')
    let bytes = 0
    const sequences = cached?.sequences.filter(seq => opts.shellRetained(seq)) ?? []
    if (editIndex !== null) {
      sequences.push(editIndex)
      lastWork.laid++
      const published = opts.changes?.editsSince(editIndex - 1)[0]
      bytes = published?.walkInShell ? published.words.byteLength : j.edit.words.byteLength
    }
    carvedMeta.set(j.key, { place: j.place, fit: j.fit, driverQueueCount: j.driverQueueCount,
      firstSequence: opts.shopWindows ? 0 : cached?.firstSequence ?? editIndex ?? 0, sequences, covers })
    // This very commit can evict an older front. Keep the new sequence
    // for recovery and charge its bytes without announcing an upgrade.
    if (liveTier(j.place.id, j.tier) === j.tier) stream.publish(j.place, j.tier, bytes)
    else stream.recordEdit(bytes)
    if (!cached && !opts.shopWindows) carvedFits.push(j.fit)
  }
  /** One shell or furniture slice, or publication of the complete room. */
  const pump = (cellBudget: number, keep?: ReadonlySet<string>): HydratedShop | null => {
    const j = job
    if (!j) return null
    const paced = Number.isFinite(cellBudget)
    // A retained edit may be pruned even while its replacement furniture is staged.
    if (needsShell(j.key) && !j.edit?.words.length) {
      j.edit = cachedShell(j.key)
      if (!j.edit) j.build ??= buildPart(j)
    }
    if (j.build) {
      const before = j.build.cellsWalked
      const edit = j.build.step(cellBudget)
      lastWork.cells += j.build.cellsWalked - before
      if (!edit) return null
      j.build = null
      j.edit = edit
      keepShell(j.key, edit)
      if (paced) return null
    }
    if (j.tier === 'bay') {
      if (needsShell(j.key)) {
        if (paced && opts.shellReady && !opts.shellReady(j.edit?.box ?? j.fit.box)) {
          cancelJob()
          return null
        }
        layShell(j)
      }
      else if (!stream.active.has(j.place.id)) stream.publish(j.place, j.tier, 0)
      maskNeeded.delete(j.place.id)
      breached.delete(j.place.id)
      // A cut can predate this bay. Read after layShell has flushed any
      // buffered repairs, even if later edits own every original row.
      if (!j.fit.sharedFront && hasStoreInterior(j.place.category) && opts.changes &&
        hasBreach(j.place.id, j.fit, opts.changes.editsSince(0), j.edit ?? cachedShell(j.key))) breached.add(j.place.id)
      mountLights(j.place, j.fit)
      // Glass can have been hit before this visit, or the wall behind the paint before there was a pane.
      if (j.fit.front) {
        for (const pane of j.fit.front.panes) paneCut.delete(pane)
        paneWatch.set(j.place.id, PANE_FRAMES)
      }
      job = null
      scanAcc = SCAN_INTERVAL_S
      return null
    }
    if (opts.shopWindows) {
      // A late eviction of the front takes precedence over an upgrade.
      if (needsShell('bay:' + j.place.id)) {
        cancelJob()
        scanAcc = SCAN_INTERVAL_S
        return null
      }
      const laid = needsShell(j.key)
      // A breach can be repaired during rasterization. Flush pending
      // fills and recheck just the upgrade about to publish, once.
      const id = j.place.id
      if (paced && laid && breached.has(id) && opts.changes &&
        !approaching(distanceTo(j.place), id === lastPriorityId)) {
        opts.flushChanges?.()
        if (!hasBreach(id, j.fit, opts.changes.editsSince(0), j.bayMask)) {
          breached.delete(id)
          cancelJob()
          scanAcc = SCAN_INTERVAL_S
          return null
        }
      }
      if (laid) {
        if (paced && opts.shellReady && !opts.shellReady(j.edit?.box ?? j.fit.box)) {
          cancelJob()
          return null
        }
        layShell(j)
      }
      else if (stream.active.get(j.place.id)?.tier !== 'room') stream.publish(j.place, j.tier, 0)
      if (!retainedRoom(id) || hydrated.has(j.place.id) || (paced && !lastPlayer.onFoot && j.place.id !== lastPriorityId)) {
        cancelJob()
        scanAcc = SCAN_INTERVAL_S
        return null
      }
      if (laid && paced) return null
    }
    if (!j.furnitureReady) {
      j.furnitureReady = stageFurniture(j, paced)
      if (paced) return null
    }
    if (!opts.shopWindows && paced && needsShell(j.key) && opts.shellReady && !opts.shellReady(j.edit?.box ?? j.fit.box)) {
      cancelJob()
      return null
    }
    if (!evictFor(keep, false)) {
      cancelJob()
      return null
    }
    if (!opts.shopWindows) layShell(j)
    job = null
    lastWork.furnished++
    return furnish(j)
  }
  const hydrateShop = (place: StorePlaceMeta, driverQueueCount = 2): HydratedShop | null => {
    if (opts.shopWindows && !hasStoreInterior(place.category)) return null
    if (job && job.place.id !== place.id) cancelJob()
    if (opts.shopWindows && (!stream.active.has(place.id) || needsShell('bay:' + place.id) || job?.tier === 'bay')) {
      if (job?.tier === 'room') cancelJob()
      job ??= startJob(place, driverQueueCount, undefined, 'bay', false)
      if (!job) return null
      pump(Infinity)
    }
    const existing = hydrated.get(place.id)
    if (existing && retainedRoom(place.id)) return existing
    job ??= startJob(place, driverQueueCount, undefined, 'room', false)
    const shop = pump(Infinity) ?? existing
    return shop && retainedRoom(place.id) ? shop : null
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
    breached.clear()
    maskNeeded.clear()
    downlights.clear()
    paneWatch.clear()
    frontPlaces = []
    frontsSeen = -1
    lastChange = opts.changes?.editCount ?? 0
    measured.clear()
    carvedFits.length = 0
    unfitIds.clear()
    reservedDoors.clear()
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

  // A successful Studio replacement changes memory identity, even when
  // it reports the same street revision. Growing a memory does not.
  const syncSurvey = () => {
    if (!opts.shopWindows || surveyMemory === opts.land.memory) return
    surveyMemory = opts.land.memory
    // A commit can lose a covering edit before publication. It still
    // owns rows in the world even if the shop never became active.
    for (const part of carvedMeta.values()) retiring.push(...part.sequences)
    for (const id of stream.active.keys()) stream.unload(id)
    for (const id of measured.keys()) resurveying.add(id)
    for (const id of unfitIds) resurveying.add(id)
    for (const id of reservedDoors) resurveying.add(id)
    stream.scan()
    clearShops()
    scanAcc = SCAN_INTERVAL_S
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

    // A phone can retire either part between scans. Withdraw loose
    // fixtures and interactions before they can outlive their floor.
    if (opts.shopWindows) {
      let removed = false
      for (const [id, shop] of hydrated) {
        if (retainedRoom(id)) continue
        hydrated.delete(id)
        destroyShop(shop)
        removed = true
      }
      if (removed) {
        syncAllSigns()
        scanAcc = SCAN_INTERVAL_S
      }
    }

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

    // Consume actual world changes, not an input gesture. A neighbouring
    // or upper-storey hit must not open every tenant in a rotated AABB.
    const changes = opts.changes
    if (opts.shopWindows && changes && changes.editCount !== lastChange) {
      const since = changes.editsSince(lastChange)
      lastChange = changes.editCount
      for (const [id, { place }] of stream.active) {
        if (place.front) {
          const b = measured.get(id)!.box
          if (since.some(e => !e.walkInShell && e.box[0] < b[3] && e.box[3] > b[0] && e.box[1] < b[4] && e.box[4] > b[1] &&
            e.box[2] < b[5] && e.box[5] > b[2])) paneWatch.set(id, PANE_FRAMES)
          continue
        }
        if (!hasStoreInterior(place.category) || breached.has(id)) continue
        const fit = measured.get(id)!
        if (!fit.sharedFront && hasBreach(id, fit, since, cachedShell('bay:' + id))) {
          breached.add(id)
          scanAcc = SCAN_INTERVAL_S
        }
      }
    }
    if (paneWatch.size) mendPanes()
    // Off foot, stop as soon as the shell is present, even between scans.
    lastPriorityId = priorityStore?.id ?? null
    if (job?.tier === 'room' && !player.onFoot && job.place.id !== priorityStore?.id &&
      (!opts.shopWindows || (!breached.has(job.place.id) && !approaching(distanceTo(job.place), false)) ||
        !needsShell(job.place.id))) cancelJob()

    // 2. Throttled proximity streaming: choose the highest-priority visible street-level storefronts, evict distant ones.
    scanAcc += dt
    if (scanAcc >= SCAN_INTERVAL_S) {
      scanAcc = 0
      stream.scan()
      // Keep the 5 cm furniture, sign atlas and staff off the driving path (#958).
      // A visible Style C window can use just the shell and its 10 cm stock.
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
      for (const [id, { place }] of stream.active) {
        if (!hydrated.has(id) && distanceTo(place) > EVICT_RADIUS_M && !playerInsideFit(measured.get(id), player)) {
          if (opts.shopWindows && opts.retire) {
            const front = carvedMeta.get('bay:' + id), room = carvedMeta.get(id)
            if (!opts.retire([...(front?.sequences ?? []), ...(room?.sequences ?? [])])) continue
          }
          stream.unload(id)
          downlights.delete(id)
          maskNeeded.delete(id)
          breached.delete(id)
        }
      }
      if (evictedAny) syncAllSigns()

      const picks = new Map<string, { place: StorePlaceMeta; score: number; tier: ShopTier; q?: number }>()
      if (!flyingHigh) {
        // Discover shifted doors even when nearer tenants already occupy the furniture
        // budget. Survey one additional frontage per scan, giving an active pickup first turn.
        if (!opts.shopWindows && priorityStore && !measured.has(priorityStore.id) && !unfitIds.has(priorityStore.id)) measure(priorityStore)
        else if (!offFoot && !opts.shopWindows) {
          const unknown = candidates.filter(p => !measured.has(p.id) && !unfitIds.has(p.id) &&
            Math.hypot(p.x - player.x, p.z - player.z) < STREAM_RADIUS_M + 24)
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
          if (unfitIds.has(place.id)) return
          const priority = place.id === priorityStore?.id
          let tier: ShopTier = 'room'
          if (opts.shopWindows) {
            const approach = approaching(distance, priority)
            const open = !f?.sharedFront && hasStoreInterior(place.category) && (approach || breached.has(place.id) || hydrated.has(place.id))
            if (!visible && !open && !maskNeeded.has(place.id)) return
            if (!stream.active.has(place.id) || needsShell('bay:' + place.id) || (!approach && maskNeeded.has(place.id))) tier = 'bay'
            else if (!open || (offFoot && !priority && stream.active.get(place.id)?.tier === 'room' && !needsShell(place.id))) return
          } else if (offFoot && !priority) return
          const score = shopPriority(
            doorX, doorZ, nx, nz, player.x, player.z, fwdX, fwdZ,
            hydrated.has(place.id) || job?.place.id === place.id, priority,
          )
          const prev = picks.get(place.id)
          if (!prev || score < prev.score) picks.set(place.id, { place, score, q, tier })
        }
        for (const p of candidates) consider(p, STREAM_RADIUS_M)
        readFronts(candidates)
        let standing = 0
        for (const p of frontPlaces) if (stream.active.has(p.id)) standing++
        for (const p of frontPlaces) if (stream.active.has(p.id) || standing < MAX_FRONTS) consider(p, STREAM_RADIUS_M)
        if (priorityStore) consider(priorityStore, ORDER_STREAM_RADIUS_M)
        if (!opts.shopWindows) {
          for (const entry of carvedMeta.values()) consider(entry.place, STREAM_RADIUS_M, entry.driverQueueCount)
        }
        const nearest = [...picks.values()].sort((a, b) => a.score - b.score)
        const selected = new Set<string>()
        if (currentInside) selected.add(currentInside.place.id)
        for (const [id, shop] of hydrated) if (playerInsideFit(shop.fit, player)) selected.add(id)
        for (const { place, tier } of nearest) {
          if (tier === 'room' && selected.size >= MAX_HYDRATED && !selected.has(place.id)) continue
          // A shop awaiting terrain or resident L0 sectors cannot pre-empt one ready to build (#2120).
          if (!measured.has(place.id) && opts.terrainReady && !opts.terrainReady(place)) continue
          const fit = measured.get(place.id)
          const key = tier === 'bay' ? 'bay:' + place.id : place.id
          if (fit && needsShell(key) && opts.shellReady && !opts.shellReady(fit.box)) continue
          if (tier === 'room') selected.add(place.id)
          if (tier === 'bay' || !hydrated.has(place.id) || (opts.shopWindows && needsShell(place.id)))
            stream.queued.set(place.id, { place, tier })
        }
        if (job && stream.queued.get(job.place.id)?.tier !== job.tier) cancelJob()
        if (!job) {
          const keep = new Set<string>()
          if (currentInside) keep.add(currentInside.place.id)
          for (const [id, shop] of hydrated) if (playerInsideFit(shop.fit, player)) keep.add(id)
          for (const { place, q, tier } of nearest) {
            if (tier === 'room' && keep.size >= MAX_HYDRATED && !keep.has(place.id)) continue
            if (!stream.queued.has(place.id)) {
              if (hydrated.has(place.id)) keep.add(place.id)
              continue
            }
            if (!job) {
              const started = startJob(place, q ?? 2, keep, tier)
              if (started) {
                job = started
                if (tier === 'room') keep.add(place.id)
              } else if (opts.shopWindows && unfitIds.has(place.id)) {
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
    const shop = insideShop()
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
    for (const [id, lamps] of downlights) {
      if (!liveTier(id, 'bay')) continue
      const { nx, nz } = measured.get(id)!
      for (const { at, mount, power } of lamps) {
        // The fixture faces into the shelf from just behind the pane.
        // A broken pane leaves it on. Removing its header takes it out.
        if (opts.land.world_kind && !opts.land.world_kind(Math.floor(mount[0]), Math.floor(mount[1]), Math.floor(mount[2]))) continue
        if (power) {
          sink.addPoint(at[0], at[1], at[2], 3.0 * power, 1.75 * power, 0.72 * power, 34, 11, 0.4, 84, LIGHT_EXTRA)
          continue
        }
        sink.addSpot(at[0], at[1], at[2], -nx * 0.35, -0.937, -nz * 0.35,
          3.2, 2.25, 1.28, 26, 15, 0.34, 0.81, 0, 0, 0.18, 78, LIGHT_EXTRA)
      }
    }
    for (const shop of hydrated.values()) {
      if (!retainedRoom(shop.place.id)) continue
      const { widthM, depthM, heightM } = shop.bp.room
      const [r, g, b] = shop.bp.theme.lightColor
      const green = opts.shopWindows ? Math.min(g, r * 0.85) : g
      const blue = opts.shopWindows ? Math.min(b, r * 0.65) : b
      const str = shop.bp.theme.lightIntensity
      const pts: [number, number][] = [
        [widthM * 0.30, depthM * 0.34],
        [widthM * 0.70, depthM * 0.34],
        [widthM * 0.50, depthM * 0.72],
      ]
      for (const [lx, lz] of pts) {
        const [wx, wy, wz] = walkInLocalToWorld(shop.fit, lx, heightM - 0.75, lz)
        sink.addPoint(wx, wy, wz, r * str * 1.4, green * str * 1.4, blue * str * 1.4, 90, 36, 0.85, 92, LIGHT_EXTRA)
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
      if (!retainedRoom(shop.place.id)) continue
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
    if (!shop || !retainedRoom(shop.place.id)) return null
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
    get currentPlace() { return insideShop()?.place ?? null },
    get currentPlacement() { return insideShop()?.fit ?? null },
    get currentBlueprint() { return insideShop()?.bp ?? null },
    get inside() { return insideShop() !== null },
    isWalkInReady(placeId) { return hydrated.has(placeId) && retainedRoom(placeId) },
    isDoorRejected(placeId) { syncSurvey(); return reservedDoors.has(placeId) },
    isResurveying(placeId) { syncSurvey(); return resurveying.has(placeId) },
    placementFor(placeId) { syncSurvey(); return measured.get(placeId) },
    blueprintFor(placeId) { return hydrated.get(placeId)?.bp },
    containsCellXZ(cx, cz) {
      if (opts.shopWindows) {
        for (const [id, store] of stream.active) {
          // The box first: this is asked for every texel of grass, and whether a shell still stands is the dearer question.
          const fit = measured.get(id)
          if (!fit || cx < fit.box[0] || cx >= fit.box[3] || cz < fit.box[2] || cz >= fit.box[5]) continue
          const tier = liveTier(id, store.tier)
          if (!tier) continue
          const [x, z] = walkInWorldToLocal(fit, cx / M, cz / M)
          if (x >= -0.3 && x <= fit.widthM + 0.3 && z >= -0.6 && z <= (tier === 'bay' ? BAY_DEPTH / M : fit.depthM) + 0.3) return true
        }
        return false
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
    shopStats: () => stream.snapshot(!!opts.shopWindows, distanceTo, liveTier),
    reset() {
      clearShops()
      resurveying.clear()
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
