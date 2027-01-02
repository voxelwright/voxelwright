// Systemic San Francisco neighborhood character & life engine (#93):
// Streams compiled open-data storefronts (with configurable GTA-style parody branding from sf/brands.json)
// and neighborhood town squares / civic plazas (from sf/plazas.json + OSM + DataSF) around the eye:
//   - Crisp fascia signboards, double-sided projecting blade signs & plaza entrance plaques (`storefront-signs.ts`)
//   - Instanced 3D voxel street furniture & plaza kits (`neighborhood-props.ts` -> `pieces.ts`)
//   - Living gathering crowds sitting on benches/patios, chatting in squares, and browsing shops (`folk.from`)
import type { Target } from '../../../engine/probe/gpu.ts'
import { DEVICE } from '../../../engine/page/bay.ts'
import { roomOf, shopJoinerySteps } from '../../../engine/page/shop-joinery.ts'
import { goOnFor } from '../../../engine/page/slices.ts'
import { frameTurns } from '../../../engine/page/turns.ts'
import type { Marcher, OverlayTemporal, View } from '../../../engine/page/march.ts'
import { NAMED } from '../../../engine/page/moves.ts'
import { neighborhoodPropKit, SITTER_OUT, type PropAsset, type PropKit, type PropSolid } from '../../../engine/page/neighborhood-props.ts'
import { STRIDE, type Person } from '../../../engine/page/people.ts'
import { wayOut } from '../../../kits/open-world/street/geometry.ts'
import type { Me } from '../../../engine/page/person.ts'
import type { Piece, Pieces } from '../../../engine/page/pieces.ts'
import { chance, type Shock } from '../../../engine/page/residents.ts'
import { SF_SPECIALIST_SKINS, type SfSpecialistSkin } from '../../../engine/page/sf-resident-roster.ts'
import { entranceCorridor, footprintsMeet, storefrontId, type Footprint } from '../../../engine/page/storefront-layout.ts'
import type { WalkInPlacement } from '../../../engine/page/walkin-interiors.ts'
import { createStorefrontSigns, type SignSpec, type SignStyle, type StorefrontSigns } from '../../../engine/page/storefront-signs.ts'
import { ColliderGrid, type Collider } from './collider-grid.ts'
import { createPropBreakage, patioParts, patioStands, wholePart, type PropBreakageOptions, type PropPart } from './prop-breakage.ts'
import { doorway, goodsParts, keyOf, lettered, setOutSteps, shopFronts, steelPlanter, type GoodsKind, type ShopFront } from './street-goods.ts'
import { tradeOf } from '../../../engine/page/cabinet-signs.ts'
import { BLADE_H, bladeAlong, bladePlace, bladeSpec, fasciaSize, fasciaSpec, hash01, hashStr, shopSeed, signConflicts, type WallMeasure } from '../../../engine/page/sign-slots.ts'

const M = 10 // 10 world cells per metre
const GRID_CELL = 100 // 100 m spatial index bucket
/** Somebody steps out of what was knocked over to them at this pace (cells/s), until they have this much room (cells). */
const ASIDE_SPEED = 13, ASIDE_ROOM = 3
const SHOP_RADIUS = 115 // m: storefront signs & sidewalk props
const SHOP_KEEP_RADIUS = 133 // m: hysteresis exit radius so signs/props don't flicker at the boundary
const PLAZA_RADIUS = 195 // m: town squares, pavilions, benches, market stalls & gathering crowds
const PLAZA_KEEP_RADIUS = 215 // m: hysteresis exit radius for active plazas

import { tenantBoards } from '../../../engine/page/fitting-wire.ts'
import { type HouseCore, houseIdsNear, houseLotKey, isCornerWrap, type LetFront, letFrontsOf, onHouseLot, TENANT_REACH, tenancies } from '../../../engine/page/whole-houses.ts'
import { type NeighborhoodLand, pavementAt, type PlacesPayload, type RawPlaza, type RawShop } from '../../../engine/page/places-data.ts'
export type { RawShop, RawPlaza, PlazaConfig, PlacesPayload, NeighborhoodLand } from '../../../engine/page/places-data.ts'

export interface NeighborhoodOptions {
  march?: Marcher
  world?: { readonly coreReverted: boolean; readonly corePending: boolean }
  device: GPUDevice
  format: GPUTextureFormat
  pieces: Pieces
  land: NeighborhoodLand
  hour: () => number
  rain: () => number
  clock: () => number
  /**
   * How much of a frame (ms) putting up shops, their joinery and their goods may take: what is left goes on in the next
   * one (#2590). Unset, each frame does all there is to do.
   */
  sliceMs?: number
  shocks: readonly Shock[]
  load: () => Promise<ArrayBuffer | null>
  /** Optional shared parsed payload loader (avoids double JSON.parse when map search also consumes places.json). */
  loadPayload?: () => Promise<PlacesPayload | null>
  /** Where nothing is set down (metres): the pavement before a garage's door (garages.ts `beforeDoor`). */
  keepClear?: (xM: number, zM: number) => boolean
  /** Latest measured walk-in doorway, available before the shell is laid. */
  placementFor?: (placeId: string) => WalkInPlacement | undefined
  /** Actual player feet in world cells, so a seat stays reserved until the player has stood and moved clear. */
  playerFeet?: () => readonly [number, number, number] | null
  /** The solver's cars near the eye, which a café table comes apart under (prop-breakage.ts, #2504). None: tables only stand. */
  cars?: PropBreakageOptions['cars']
  /** What striking a table did to a car, for the solver, and where and how hard it was struck, for sound and chips. */
  carStruck?: PropBreakageOptions['struck']
  propBroke?: PropBreakageOptions['broke']
}

export interface Neighborhood {
  enabled: boolean
  readonly ready: boolean
  readonly stats: {
    totalShops: number
    totalPlazas: number
    parodyShops: number
    activeShops: number
    activePlazas: number
    activeSigns: number
    activeProps: number
    activePeople: number
  }
  /** Call once per frame from main loop to stream nearby storefronts & plazas around the eye. */
  frame(view: View): void
  /** Prepares storefront & plaza signage uniforms before a shared render pass; returns true when at least one sign will draw. */
  prepareSigns(
    to: Target,
    view: View,
    sun: readonly [number, number, number],
    day: number,
    dull: number,
    faced?: GPUTextureView | null,
    temporal?: OverlayTemporal,
  ): boolean
  /** Letters boards that others draw, such as the architectural fittings', with the street's own signs (`StorefrontSigns.lend`). */
  lendSigns(specs: readonly SignSpec[]): void
  /** Records the prepared storefront & plaza signage into an active `(to.color, to.depth)` render pass. */
  recordSigns(pass: GPURenderPassEncoder): void
  /** Single-draw-call instanced storefront & plaza signage pass. */
  drawSigns(
    encoder: GPUCommandEncoder,
    to: Target,
    view: View,
    sun: readonly [number, number, number],
    day: number,
    dull: number,
    faced?: GPUTextureView | null,
    sharedPass?: GPURenderPassEncoder,
  ): void
  /** Provider function to push into `folk.from` for seated & gathering neighborhood crowds. */
  folk(view: View, seconds: number): readonly Person[]
  /** Releases storefront/plaza pieces and GPU sign pass resources for device teardown/recovery (#1495). */
  destroy?(): void
  /** The people the last `folk` call gave, who stay where they are: street.ts walkers keep clear of them (#255). */
  settled(): readonly Person[]
  /** Horizontal separation from streamed storefront furniture, in world cells. */
  pushOutFoot: NonNullable<Me['footPushOut']>
  pushOutPlayer: NonNullable<Me['footPushOut']>
  /** How many pieces of furniture those two have looked at so far (for tests: it must not grow with the city). */
  readonly pushOutLooked: number
  /** Query loaded storefronts & plazas near (xM, zM) in world metres (for inspection & tests). */
  near(xM: number, zM: number, radiusM?: number): {
    shops: { name: string; category: string; brandId: string | null; parody: boolean; distM: number; x: number; z: number }[]
    plazas: { name: string; id: string; archetype: string; distM: number; benches: number; x: number; z: number }[]
  }
  /**
   * Where the player may be found when they arrive (#711, homecoming.ts `pick`), within `radiusM` of (xM, zM), among
   * the squares and shops round there (built now if they were not): a bench's seat, a café table's seat, a shop's
   * front facing in. Cells; yaw 0 north.
   */
  spots(xM: number, zM: number, radiusM: number): { x: number; y: number; z: number; yaw: number; kind: 'bench' | 'patio' | 'shop'; name?: string }[]
  /** Keeps away the neighbour who would sit or stand at a place (cells) while the player is there; null lets them back. */
  claim(at: { x: number; z: number; kind?: string } | null): void
  /** Clear props in a newly fitted approach immediately, before the shell is laid. */
  entranceFitted(fit: WalkInPlacement): void
  /** Builds round this place (metres) rather than round the eye, until null (#711: while the camera comes down onto it). */
  hold(at: { x: number; z: number } | null): void
  /** Whether everything round where it builds is built (no builds left over for later frames). */
  readonly built: boolean
  visibleSigns(): { id: string; title: string; kind: SignSpec['kind']; category: string }[]
  /** The parts of café tables that cars have knocked over and where they are, for checks (#2504). */
  looseProps(): ReturnType<ReturnType<typeof createPropBreakage>['loose']>
  /** What drawn shopfronts have set out near the eye (street-goods.ts), for checks: how many fronts, how many still wait, and each one's things. */
  goods(): { fronts: number; due: number; out: { key: string; x: number; z: number; kinds: GoodsKind[]; pieces: number[][] }[] }
  /** Every pair of the placed signs that share a slot on a wall (sign-slots.ts `signConflicts`): none, when all is well. */
  signConflicts(): string[]
  inspect(): {
    plazas: { id: string; name: string; groundM: number; propMinYM: number; propMaxYM: number; signCount: number; roadPropHits: number }[]
    shops: { name: string; brandId: string | null; groundM: number; signYM: number; outOffsetM: number; clearedAwning: boolean; roadPropHits: number }[]
  }
  /** Reconcile the storefront directory after the page accepts new building lots. */
  refreshHouseLots(core: HouseCore): void
  reset(): void
}

const yawOf = ({ rot }: { readonly rot: readonly number[] }) => 2 * Math.atan2(rot[1], rot[3])
function yawQuat(yaw: number): [number, number, number, number] {
  return [0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5)]
}

function pointInPoly(x: number, z: number, ring: readonly [number, number][]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], zi = ring[i][1]
    const xj = ring[j][0], zj = ring[j][1]
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi || 1e-9) + xi) inside = !inside
  }
  return inside
}

function distToPolyEdge(x: number, z: number, ring: readonly [number, number][]): number {
  let best = Infinity
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i], [bx, bz] = ring[(i + 1) % ring.length]
    const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz
    const t = l2 < 1e-6 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2))
    const d = Math.hypot(x - (ax + dx * t), z - (az + dz * t))
    if (d < best) best = d
  }
  return best
}

/**
 * Residents whose bag or bulky coat reaches further back than a chair's back (#2364), by their number on the roster:
 * the engineer, the messenger, the sneakerhead, the student and the commuter. The gear is part of their one mesh, so
 * they stand and walk but do not sit.
 */
const NO_SEAT: ReadonlySet<number> = new Set([2, 9, 12, 14, 15])
const RESIDENTS = 15

/** A number for someone seated: the one given, or the next whose outfit (drawn by the same `chance` as characters.ts) fits a chair. */
function seatedSeed(seed: number): number {
  let n = seed >>> 0
  while (NO_SEAT.has(1 + Math.floor(chance(n, 1037) * RESIDENTS))) n = (n + 7919) >>> 0
  return n
}

interface CrowdSpot {
  x: number // world cells
  y: number // world cells
  z: number // world cells
  yaw: number
  seed: number
  role: 'sit' | 'chat' | 'browse' | 'perform' | 'listen' | 'vendor'
  sfSpecialist?: SfSpecialistSkin
  vacant?: boolean
  /** Minimum crowd activity level [0..1] needed for this spot to be occupied. */
  threshold: number
  /** Only active during daytime/market hours when true. */
  dayOnly?: boolean
  /** When the chair went from under them (`clock`): they are on their feet and startled. */
  stoodAt?: number
  /** Where they stand while something that was knocked over lies in their place, where they go to, for which `fallenAt`, and how far they have walked. */
  aside?: { x: number; z: number; to: readonly [number, number]; since: number; seconds: number; gone: number }
}

interface BuiltPlaza {
  plaza: RawPlaza
  pieces: Piece[]
  signs: SignSpec[]
  crowd: CrowdSpot[]
  marketPieces: Piece[]
  sig: number
  groundM: number
}

interface BuiltShop {
  ownFit?: WalkInPlacement
  fittedDoors: readonly WalkInPlacement[]
  propFootprints: readonly Footprint[]
  shop: RawShop
  /** Effective placement (lodger front if assigned, else listed shop) used when built. */
  placed: RawShop
  pieces: Piece[]
  signs: SignSpec[]
  crowd: CrowdSpot[]
  sig: number
  groundM: number
  signYM: number
  outOffsetM: number
  clearedAwning: boolean
}

export async function createNeighborhood(o: NeighborhoodOptions): Promise<Neighborhood> {
  const signsPass: StorefrontSigns = await createStorefrontSigns(o.device, o.format, { march: o.march, rows: DEVICE === 'phone' ? 8 : undefined })
  let kit: PropKit | null = null
  const getKit = () => (kit ??= neighborhoodPropKit())

  let enabled = true
  let ready = false
  let loading = false
  let payload: PlacesPayload | null = null
  let styles: SignStyle[] = []
  let parodyTotal = 0
  let directory = new Set<RawShop>()

  const shopGrid = new Map<string, RawShop[]>()
  const plazaGrid = new Map<string, RawPlaza[]>()
  const activeShops = new Map<string, BuiltShop>()
  const activePlazas = new Map<string, BuiltPlaza>()
  const propColliders = new ColliderGrid()
  /** Those of them that a car knocked over and that have come to lie, and how often that has changed. */
  const fallen = new ColliderGrid()
  let fallenAt = 0
  /** What the drawn shopfronts have set out (street-goods.ts, #2504), by the front; those near, and those still to look at, nearest last. */
  const goodsOut = new Map<string, { x: number; z: number; ground: number; pieces: Piece[]; kinds: GoodsKind[]; areas: Footprint[] }>()
  let fronts: ShopFront[] = [], frontsDue: ShopFront[] = []
  /** The key in `breakage` of each thing that stands whole and a car knocks over. */
  const propKeys = new Map<Piece, string>()
  let steppedAt: number | undefined
  /** For what is taken away whole. */
  const noLongerStands = (piece: Piece) => {
    const key = propKeys.get(piece)
    if (key !== undefined) { breakage?.clear(key); propKeys.delete(piece) }
  }
  /** Hands something in one place to `breakage`, which takes it away when a car comes. False if one did already. */
  const standsUntilStruck = (piece: Piece, parts: readonly PropPart[], yaw: number, among: Piece[], then?: () => void): boolean => {
    if (!breakage) return true
    const key = `${Math.round(piece.pos[0])},${Math.round(piece.pos[2])}`
    const away = () => {
      propKeys.delete(piece)
      propColliders.delete(piece)
      among.splice(among.indexOf(piece), 1)
      piece.destroy()
    }
    if (breakage.isBroken(key)) { away(); return false }
    propKeys.set(piece, key)
    breakage.stand({ key, parts, at: [piece.pos[0], piece.pos[1], piece.pos[2]], yaw, broke: () => { away(); then?.() } })
    return true
  }
  /** Hands something built into the pavement to `breakage`, which has it drawn anew as cars take cells out of it. */
  const standsRooted = (piece: Piece, asset: PropAsset, among: Piece[]) => {
    if (!breakage) return
    const key = `${Math.round(piece.pos[0])},${Math.round(piece.pos[2])}`, yaw = yawOf(piece)
    let now = piece
    propKeys.set(piece, key)
    breakage.stand({ key, parts: [], at: [piece.pos[0], piece.pos[1], piece.pos[2]], yaw, broke: () => {}, rooted: { asset, left: born => {
      const next = o.pieces.add(born) // (Not shared: no other is broken just so.)
      next.cell = now.cell
      next.pos = now.pos
      next.rot = now.rot
      propKeys.delete(now)
      propKeys.set(next, key)
      among[among.indexOf(now)] = next
      now.destroy()
      now = next
    } } })
  }
  const canPlaceProps = (shop: RawShop) => !!shop.p && shop.p !== 'none' && shop.sw >= 1.6
  const propDoors = (shop: RawShop) => {
    if (!canPlaceProps(shop)) return []
    const doors: RawShop[] = []
    // Compact walk-in rooms can move up to 20 m along the outward axis and 9 m across it (22 m), and the corridor
    // then runs the sidewalk and recess back to props along this frontage: `entranceFitted` tests every active shop,
    // so a rebuild has to see every door that could have taken one of its props away.
    const reach = 50
    for (let gx = Math.floor((shop.x - reach) / GRID_CELL); gx <= Math.floor((shop.x + reach) / GRID_CELL); gx++) {
      for (let gz = Math.floor((shop.z - reach) / GRID_CELL); gz <= Math.floor((shop.z + reach) / GRID_CELL); gz++) {
        for (const candidate of shopGrid.get(bucketKey(gx, gz)) ?? []) {
          if (Math.hypot(candidate.x - shop.x, candidate.z - shop.z) <= reach) doors.push(candidate)
        }
      }
    }
    return doors
  }
  const fittedDoors = (doors: readonly RawShop[]) => {
    const fits: WalkInPlacement[] = []
    if (o.placementFor) for (const door of doors) {
      const fit = o.placementFor(storefrontId(door))
      if (fit) fits.push(fit)
    }
    return fits
  }
  const fittedCorridor = (fit: WalkInPlacement, sidewalk: number) =>
    entranceCorridor(fit.doorX, fit.doorZ, fit.nx, fit.nz, sidewalk, fit.recessM)
  let activeSignSpecs: SignSpec[] = []
  let activePeopleCount = 0

  let lastSyncX = -1e9, lastSyncZ = -1e9
  let lastStreetMemory: WebAssembly.Memory | undefined
  let lastStreetRevision: bigint | undefined
  let lastMarketOn = false
  let lastRefreshMs = 0
  let lastCenter: { x: number; z: number } | null = null
  /** Builds left over at the last refresh, and the place it builds round instead of the eye (`hold`), metres. */
  let pending = true, heldAt: { x: number; z: number } | null = null
  let shopRevalidateCursor = 0
  const REVALIDATE_SHOPS_PER_REFRESH = 8
  /** What a frame puts up while the world arrives and is not shown yet (ms), where a frame of play has less (`sliceMs`). */
  const ARRIVING_MS = 3
  let lastShockCount = 0

  const bucketKey = (gx: number, gz: number) => `${gx},${gz}`
  const shopKey = (s: RawShop) => `${s.x},${s.z},${s.n}`

  // Compare just the footprint used by onHouseLot, so changing a shop's
  // furnishings or tuning on the same site leaves the street alone.
  let lotKey: string | undefined
  /** Those in a building made from rules that brings no shop of its own, each behind a front of it. */
  let lodgers = new Map<RawShop, RawShop>()
  let lettingShops = new Set<RawShop>()
  /** Letting shops whose full connected tenancy component has been solved for the current `houseCore`. */
  const solvedLetting = new Set<RawShop>()
  const houseFrontsCache = new Map<number, LetFront[]>()
  const nearIdsScratch: number[] = []
  let houseCore: HouseCore | undefined
  let lastLodgerX = -1e9, lastLodgerZ = -1e9
  let pendingCore: HouseCore | undefined
  const samePlacement = (a: RawShop, b: RawShop) =>
    a.x === b.x && a.z === b.z && a.nx === b.nx && a.nz === b.nz && a.w === b.w && a.fw === b.fw
  const indexShops = (shops: readonly RawShop[], core: Partial<HouseCore>) => {
    const preferLegacy = lotKey !== undefined && lotKey.startsWith('[')
    const key = houseLotKey(core, preferLegacy)
    const hc = core.whole_house ? (core as HouseCore) : undefined
    if (key === lotKey) {
      // Rebind before the early return so a rules swap with the same lot signature never retains the previous core.
      houseCore = lettingShops.size ? hc : undefined
      if (lettingShops.size) {
        solvedLetting.clear()
        houseFrontsCache.clear()
        lastLodgerX = -1e9
        lastLodgerZ = -1e9
        lastSyncX = -1e9
      }
      return null
    }
    // The predicate closes over the core. Keep it local so a swap can release the old Wasm instance.
    const owns = hc ? onHouseLot(hc) : () => false
    const lets = hc ? onHouseLot(hc, true) : () => false
    const next = new Set<RawShop>(), changed: RawShop[] = []
    parodyTotal = 0
    shopGrid.clear()
    const letting = new Set<RawShop>()
    for (const s of shops) {
      const eligible = !owns(s.x * M, s.z * M)
      if (ready && eligible !== directory.has(s)) changed.push(s)
      if (!eligible) continue
      next.add(s)
      if (lets(s.x * M, s.z * M)) letting.add(s)
      if (s.po) parodyTotal++
      const k = bucketKey(Math.floor(s.x / GRID_CELL), Math.floor(s.z / GRID_CELL))
      let arr = shopGrid.get(k)
      if (!arr) shopGrid.set(k, (arr = []))
      arr.push(s)
    }
    directory = next
    lettingShops = letting
    houseCore = letting.size ? hc : undefined
    lodgers = new Map()
    tenantBoards.clear()
    solvedLetting.clear()
    houseFrontsCache.clear()
    lastLodgerX = -1e9
    lastLodgerZ = -1e9
    lotKey = key
    return changed
  }

  /**
   * Streams shop-front tenancies for let-out buildings near `(eyeXM, eyeZM)` so boot builds zero houses,
   * expanding each touched bipartite `(shop, front)` component completely so assignments are independent of eye position.
   */
  function* refreshLodgersAround(eyeXM: number, eyeZM: number): Generator<void, void, void> {
    if (!houseCore || !lettingShops.size) {
      if (lodgers.size) lodgers.clear()
      tenantBoards.clear()
      if (solvedLetting.size) solvedLetting.clear()
      if (houseFrontsCache.size) houseFrontsCache.clear()
      return
    }
    if (Math.hypot(eyeXM - lastLodgerX, eyeZM - lastLodgerZ) < 35) return
    lastLodgerX = eyeXM
    lastLodgerZ = eyeZM
    const shopSpan = SHOP_KEEP_RADIUS + 35
    const compShops = new Set<RawShop>()
    let queueShops: RawShop[] = []
    const gx0 = Math.floor((eyeXM - shopSpan) / GRID_CELL), gx1 = Math.floor((eyeXM + shopSpan) / GRID_CELL)
    const gz0 = Math.floor((eyeZM - shopSpan) / GRID_CELL), gz1 = Math.floor((eyeZM + shopSpan) / GRID_CELL)
    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        for (const s of shopGrid.get(bucketKey(gx, gz)) ?? []) {
          if (lettingShops.has(s) && !solvedLetting.has(s) && Math.hypot(s.x - eyeXM, s.z - eyeZM) <= shopSpan) {
            compShops.add(s)
            queueShops.push(s)
          }
        }
      }
    }
    if (!queueShops.length) return
    const compFronts = new Set<LetFront>()
    while (queueShops.length) {
      const batch = queueShops
      queueShops = []
      for (let bi = 0; bi < batch.length; bi++) {
        const s = batch[bi]
        const ids = houseIdsNear(houseCore, s.x * M, s.z * M, TENANT_REACH * M, nearIdsScratch)
        for (let k = 0; k < ids.length; k++) {
          const id = ids[k]
          let fronts = houseFrontsCache.get(id)
          if (!fronts) {
            yield
            fronts = letFrontsOf(houseCore, id)
            houseFrontsCache.set(id, fronts)
          }
          const addFront = (f: LetFront) => {
            if (compFronts.has(f)) return
            compFronts.add(f)
            const fgx0 = Math.floor((f.x - TENANT_REACH) / GRID_CELL), fgx1 = Math.floor((f.x + TENANT_REACH) / GRID_CELL)
            const fgz0 = Math.floor((f.z - TENANT_REACH) / GRID_CELL), fgz1 = Math.floor((f.z + TENANT_REACH) / GRID_CELL)
            for (let gz = fgz0; gz <= fgz1; gz++) {
              for (let gx = fgx0; gx <= fgx1; gx++) {
                for (const s2 of shopGrid.get(bucketKey(gx, gz)) ?? []) {
                  if (!lettingShops.has(s2) || compShops.has(s2)) continue
                  if (Math.hypot(f.x - s2.x, f.z - s2.z) < TENANT_REACH && f.nx * s2.nx + f.nz * s2.nz > 0.7) {
                    compShops.add(s2)
                    queueShops.push(s2)
                  }
                }
              }
            }
            // Pull orthogonal wraparound fronts of the same corner unit into the component symmetrically so an
            // untenanted side-street board carries the corner tenant's name regardless of which face is reached first.
            for (let m = 0; m < fronts.length; m++) {
              if (fronts[m] !== f && isCornerWrap(f, fronts[m])) addFront(fronts[m])
            }
          }
          for (let j = 0; j < fronts.length; j++) {
            const f = fronts[j]
            if (compFronts.has(f)) continue
            if (Math.hypot(f.x - s.x, f.z - s.z) >= TENANT_REACH || f.nx * s.nx + f.nz * s.nz <= 0.7) continue
            addFront(f)
          }
        }
      }
    }
    const solved = compFronts.size ? tenancies([...compShops], [...compFronts]) : new Map<RawShop, RawShop>()
    for (const s of compShops) {
      solvedLetting.add(s)
      const placed = solved.get(s)
      if (placed) lodgers.set(s, placed)
      else lodgers.delete(s)
      if (placed?.board || placed?.wrapBoards?.length) {
        const chain = s.br ? styles[s.s] : undefined
        const tenant = { name: s.n, ...(chain ? { bg: chain.bg, ink: chain.ink } : {}) }
        if (placed.board) tenantBoards.let(...placed.board, tenant)
        if (placed.wrapBoards) for (const b of placed.wrapBoards) tenantBoards.let(...b, tenant)
      }
    }
  }

  const loadOnce = () => {
    if (loading || ready) return
    loading = true
    const req: Promise<PlacesPayload | null> = o.loadPayload
      ? o.loadPayload()
      : o.load().then((buf) => (buf ? (JSON.parse(new TextDecoder().decode(buf)) as PlacesPayload) : null))
    void req.then((parsed) => {
      loading = false
      if (!parsed || !Array.isArray(parsed.shops) || !Array.isArray(parsed.plazas)) return
      payload = parsed
      styles = (parsed.styles ?? []).map(([bg, ink, accent, trim, font, glow]) => ({
        bg, ink, accent, trim, font: font || 'clean', glow: glow === 1,
      }))
      // A live reload may have arrived while the shared places request was in flight.
      indexShops(parsed.shops, pendingCore ?? o.land)
      pendingCore = undefined
      plazaGrid.clear()
      for (const p of parsed.plazas) {
        const k = bucketKey(Math.floor(p.x / GRID_CELL), Math.floor(p.z / GRID_CELL))
        let arr = plazaGrid.get(k)
        if (!arr) plazaGrid.set(k, (arr = []))
        arr.push(p)
      }
      ready = true
      lastSyncX = -1e9
    }).catch((e) => {
      loading = false
      console.warn('neighborhood places parse failed:', e)
    })
  }

  /** Safe ground elevation in world cells (returns null if chunk terrain isn't loaded yet, including BED = -30). */
  const groundCells = (xM: number, zM: number): number | null => {
    const cx = Math.round(xM * M), cz = Math.round(zM * M)
    const g = o.land.ground_at(cx, cz)
    if (!Number.isFinite(g) || g <= -25 || g > 5000) return null
    // Unloaded tiles return ground=0 with top_at=0 (air): wait for terrain tiles to arrive instead of burying props at y=0!
    if (g === 0 && (o.land.top_at(cx, cz) & 15) === 0) return null
    return g
  }

  /** The height a thing or a person stands at in cells: the ground people see (`pavementAt`), or null before it is here. */
  const standAt = (xM: number, zM: number): number | null =>
    groundCells(xM, zM) === null ? null : pavementAt(o.land, Math.round(xM * M), Math.round(zM * M))
  /** The lowest ground under something level this far each way (metres), so that no corner of it hangs in the air. What
   *  lies further down than `LEDGE` is over a wall or a flight of steps, and nothing is let down to it. */
  const LEDGE = 3
  const standLevel = (xM: number, zM: number, halfWidth: number, halfDepth: number, yaw: number): number | null => {
    const cos = Math.cos(yaw), sin = Math.sin(yaw)
    const middle = standAt(xM, zM)
    if (middle === null) return null
    let low = middle
    for (const u of [-halfWidth, halfWidth]) for (const v of [-halfDepth, halfDepth]) {
      const corner = standAt(xM + u * cos + v * sin, zM - u * sin + v * cos)
      if (corner !== null && corner >= middle - LEDGE) low = Math.min(low, corner)
    }
    return low
  }

  const breakage = o.cars ? createPropBreakage({
    pieces: o.pieces,
    ground: (x, z) => standAt(x / M, z / M),
    wall: (x, y, z) => { const kind = o.land.world_kind(x, y, z) & 15; return kind !== 0 && kind !== 13 },
    cars: o.cars, struck: o.carStruck, broke: o.propBroke, most: DEVICE === 'phone' ? 18 : 90,
    lies: (key, solid) => {
      fallenAt++
      for (const among of [propColliders, fallen]) if (solid) among.set(key, { cos: 1, sin: 0, solids: [solid] }); else among.delete(key)
    },
  }) : null

  /** True if solid building facade (non-air, non-foliage, non-water) exists behind `(xM, yM, zM)` along `-normal`. */
  const hasWallBacking = (xM: number, yM: number, zM: number, nx: number, nz: number, maxOut = 0.45): boolean => {
    const py = Math.round(yM * M)
    // Every cell the line goes through, for a shop front is a pane one cell deep and at a slant a step goes over it.
    const from = -0.75, dx = nx * M, dz = nz * M
    let x = (xM + nx * from) * M + 0.5, z = (zM + nz * from) * M + 0.5
    let px = Math.floor(x), pz = Math.floor(z)
    for (let at = from; at <= maxOut;) {
      const kind = o.land.world_kind(px, py, pz) & 15
      if (kind !== 0 && kind !== 13 && kind !== 5) return true
      const toX = dx > 0 ? (px + 1 - x) / dx : dx < 0 ? (px - x) / dx : Infinity
      const toZ = dz > 0 ? (pz + 1 - z) / dz : dz < 0 ? (pz - z) / dz : Infinity
      const to = Math.min(toX, toZ)
      if (toX <= toZ) px += Math.sign(dx); else pz += Math.sign(dz)
      x += dx * to
      z += dz * to
      at += to
    }
    return false
  }

  /** Lightweight terrain/L0 + backing-wall signature so shops immediately re-seat on L0 arrival or drop orphaned signs when blasted. */
  const shopSig = (listed: RawShop): number | null => {
    const s = lodgers.get(listed) ?? listed
    const gWall = groundCells(s.x, s.z)
    if (gWall === null) return null
    const fx = Math.round((s.x + s.nx * 0.9) * M), fz = Math.round((s.z + s.nz * 0.9) * M)
    const gFront = groundCells(s.x + s.nx * 0.9, s.z + s.nz * 0.9) ?? gWall
    const topF = o.land.top_at(fx, fz) & 15
    const gRef = Math.max(gWall, gFront)
    // Sample facade/awning presence at 0.5m and 0.9m out at 3.2m height to detect when L0 building detail arrives.
    const k1 = o.land.world_kind(Math.round((s.x + s.nx * 0.5) * M), gRef + 32, Math.round((s.z + s.nz * 0.5) * M)) & 15
    const k2 = o.land.world_kind(Math.round((s.x + s.nx * 0.9) * M), gRef + 32, Math.round((s.z + s.nz * 0.9) * M)) & 15
    // Sample backing wall integrity across the storefront width so blasts/cuts immediately remove floating signs.
    const rx = s.nz, rz = -s.nx
    const span = Math.max(0.8, Math.min(2.2, s.w * 0.30))
    const wallY = gRef / M + 3.3
    let wallBits = 0
    if (hasWallBacking(s.x - rx * span, wallY, s.z - rz * span, s.nx, s.nz)) wallBits |= 1
    if (hasWallBacking(s.x, wallY, s.z, s.nx, s.nz)) wallBits |= 2
    if (hasWallBacking(s.x + rx * span, wallY, s.z + rz * span, s.nx, s.nz)) wallBits |= 4
    // A tall cabinet (`bl` 2) hangs by arms 4 to 7.5 m up, near one end of its shop: the wall there counts too.
    if (s.bl === 2) for (let i = 0, u = bladeAlong(s); i < 8; i++) {
      if (hasWallBacking(s.x + rx * u, gRef / M + 4 + i * 0.5, s.z + rz * u, s.nx, s.nz)) wallBits |= 8 << i
    }
    const qx = Math.round(s.x * 20), qz = Math.round(s.z * 20)
    const qw = Math.round(s.w * 20), qfw = Math.round((s.fw ?? 0) * 20)
    const qnx = Math.round(s.nx * 1000), qnz = Math.round(s.nz * 1000)
    let h = ((gWall >> 1) * 73856093) ^ ((gFront >> 1) * 19349663) ^ (topF << 4) ^ (k1 << 8) ^ (k2 << 12) ^ (wallBits << 16)
    h = (Math.imul(h ^ qx, 2654435761) ^ Math.imul(qz, 2246822519)) | 0
    h = (Math.imul(h ^ qw, 3266489917) ^ Math.imul(qfw, 668265263)) | 0
    return (Math.imul(h ^ qnx, 374761393) ^ Math.imul(qnz, 1274126177)) | 0
  }

  const plazaSig = (p: RawPlaza): number | null => {
    const gC = groundCells(p.x, p.z)
    if (gC === null) return null
    const gE = groundCells(p.ex, p.ez) ?? gC
    const topC = o.land.top_at(Math.round(p.x * M), Math.round(p.z * M)) & 15
    const topE = o.land.top_at(Math.round(p.ex * M), Math.round(p.ez * M)) & 15
    return ((gC >> 1) * 73856093) ^ ((gE >> 1) * 19349663) ^ (topC << 4) ^ (topE << 8)
  }

  /** True if (xM, zM) sits on asphalt carriageway (material 6) or water (material 5) or has a solid wall/shrub overhead. */
  const isRoadOrBlocked = (xM: number, zM: number, checkWall = true, blockFoliage = false): boolean => {
    if (o.keepClear?.(xM, zM)) return true
    const cx = Math.round(xM * M), cz = Math.round(zM * M)
    const topMat = o.land.top_at(cx, cz) & 15
    if (topMat === 6 || topMat === 5) return true
    if (blockFoliage && topMat === 13) return true
    if (!checkWall) return false
    const g = o.land.ground_at(cx, cz)
    // Check ankle-to-head clearance (0.3 m .. 2.2 m above ground) for existing solid structures (and optionally foliage 13)
    const heights = blockFoliage ? [3, 8, 14, 22] : [6, 14, 22]
    for (const dy of heights) {
      const k = o.land.world_kind(cx, g + dy, cz) & 15
      if (k !== 0 && (blockFoliage || k !== 13)) return true
    }
    return false
  }

  /** Place a shared voxel PropAsset at world metres (xM, zM) resting on ground (or deckOffsetM above ground) turned by yaw
   *  radians. What is wider than 3 m (a deck, a stage) lies at the height of its middle. */
  const spawnProp = (asset: PropAsset, xM: number, zM: number, yaw: number, deckOffsetM = 0): Piece | null => {
    const [width, , depth] = asset.born.size.map(v => v * asset.cell / M)
    const g = Math.max(width, depth) > 3 ? standAt(xM, zM) : standLevel(xM, zM, width * 0.45, depth * 0.45, yaw)
    if (g === null) return null
    const piece = o.pieces.add(asset.born, true)
    piece.cell = asset.cell
    piece.pos = [xM * M, g + deckOffsetM * M, zM * M]
    piece.rot = yawQuat(yaw)
    return piece
  }

  /** Build signs, sidewalk props, and patrons for one storefront. */
  function* buildShop(s: RawShop, doors: readonly RawShop[], fitted: readonly WalkInPlacement[], instead?: BuiltShop): Generator<void, BuiltShop | null, void> {
    const pieces: Piece[] = []
    let whole = false
    try {
      const built = yield* measureAndBuild(s, doors, fitted, pieces, instead)
      whole = built !== null
      return built
    } finally {
      // Given up half way (the street is cleared): what it had put up goes.
      if (!whole) for (const p of pieces) { noLongerStands(p); propColliders.delete(p); p.destroy() }
    }
  }
  /** `buildShop`'s own: it stops where the wall has been read at one height, and between things set out. `instead` goes as the first of its own comes. */
  function* measureAndBuild(listed: RawShop, doors: readonly RawShop[], fitted: readonly WalkInPlacement[], pieces: Piece[], instead?: BuiltShop): Generator<void, BuiltShop | null, void> {
    const ownFit = o.placementFor?.(storefrontId(listed))
    const sig = shopSig(listed), s = lodgers.get(listed) ?? listed
    if (sig === null) return null
    const gWall = groundCells(s.x, s.z)
    if (gWall === null) return null
    const kkit = getKit()
    const st: SignStyle = styles[s.s] ?? { bg: '#24303c', ink: '#f8f2e4', accent: '#e09c48', trim: '#141b22', font: 'clean', glow: false }
    const seed = shopSeed(s)
    const signs: SignSpec[] = []
    const crowd: CrowdSpot[] = []

    // Standing on sidewalk looking at wall (viewDir = -normal): viewer's right = cross(-normal, up) = (nz, 0, -nx).
    const rx = s.nz
    const rz = -s.nx
    const faceYaw = Math.atan2(s.nx, s.nz)

    // Probe sidewalk ground just 0.9 m in front of the wall so fascia height aligns cleanly with ground-floor shopfront!
    const gFront = groundCells(s.x + s.nx * 0.9, s.z + s.nz * 0.9) ?? gWall
    const groundM = Math.max(gWall, gFront) / M

    // Only real flagship supermarkets (branded chains or wide buildings >= 14m) get oversized anchor fascias.
    const isAnchor = s.c === 'supermarket' && (!!s.br || s.w >= 14)
    const bldgH = Math.max(4.0, s.h || 8.0)
    const { w: signW, h: signH } = fasciaSize(s)

    // Probe voxel wall protrusion at (uOff, yM) along outward normal up to 1.5 m (skipping leaves 13).
    const wallExtentAt = (uOff: number, yM: number): number => {
      let maxOut = 0
      const py = Math.round(yM * M)
      for (let step = 0.2; step <= 1.5; step += 0.15) {
        const px = Math.round((s.x + rx * uOff + s.nx * step) * M)
        const pz = Math.round((s.z + rz * uOff + s.nz * step) * M)
        const kind = o.land.world_kind(px, py, pz) & 15
        if (kind !== 0 && kind !== 13) maxOut = step
      }
      return maxOut
    }

    const uSamples = [-signW * 0.34, 0, signW * 0.34]
    const extentAcross = (yM: number): number => {
      let best = 0
      for (const u of uSamples) best = Math.max(best, wallExtentAt(u, yM))
      return best
    }

    // Measure base wall surface above awning band (4.5..5.1 m) and scan ground-floor retail awning band (2.3..4.2 m).
    let upperWallOut = 0.15
    for (let dy = 4.4; dy <= Math.min(bldgH - 0.5, 5.2); dy += 0.3) {
      yield
      upperWallOut = Math.max(upperWallOut, extentAcross(groundM + dy))
    }
    let awningTopM = 0
    let awningOutM = 0
    for (let dy = 2.3; dy <= Math.min(bldgH - 0.5, 4.2); dy += 0.2) {
      yield
      const ext = extentAcross(groundM + dy)
      if (ext > upperWallOut + 0.22) {
        awningTopM = groundM + dy
        awningOutM = Math.max(awningOutM, ext)
      }
    }

    let signCenterY = Math.min(groundM + bldgH - signH * 0.65 - 0.3, groundM + (isAnchor ? 3.95 : 3.35))
    // Stand clear of the full stepped belt, including the diagonal return
    // between the three wall samples. Its 25 cm lip can cross a 24 cm sign.
    let outOffsetM = 0.42
    let clearedAwning = false
    if (awningTopM > 0) {
      clearedAwning = true
      const aboveY = awningTopM + signH * 0.5 + 0.24
      if (aboveY + signH * 0.5 + 0.15 <= groundM + bldgH) {
        // Mount fascia cleanly ABOVE the projecting retail awning so it's never sliced in half!
        signCenterY = aboveY
      } else {
        // Low 1-story storefront: mount fascia cleanly proud of the awning valance front face!
        signCenterY = Math.min(groundM + bldgH - signH * 0.55 - 0.1, Math.max(groundM + 2.65, awningTopM - 0.10))
        outOffsetM = Math.max(outOffsetM, awningOutM + 0.18)
      }
    }
    // Guarantee zero voxel clipping across the entire width and top/mid/bottom of the sign panel!
    for (const dy of [-signH * 0.42, 0, signH * 0.42]) {
      yield
      const ext = extentAcross(signCenterY + dy)
      if (ext > 0) outOffsetM = Math.max(outOffsetM, ext + 0.18)
    }
    outOffsetM = Math.min(outOffsetM, 1.55)

    // Only mount fascia signboard when its backing wall still stands (prevents neon signs hovering over blast holes).
    let wallAnchors = 0
    for (const u of uSamples) {
      const wx = s.x + rx * u, wz = s.z + rz * u
      if (
        hasWallBacking(wx, signCenterY, wz, s.nx, s.nz, outOffsetM)
        || hasWallBacking(wx, signCenterY + signH * 0.32, wz, s.nx, s.nz, outOffsetM)
        || hasWallBacking(wx, signCenterY - signH * 0.32, wz, s.nx, s.nz, outOffsetM)
      ) {
        wallAnchors++
      }
    }
    const measure: WallMeasure = { groundM, centerY: signCenterY, outOffsetM, awningTopM, bldgH }
    if (wallAnchors >= 2 && signW > 0) signs.push(fasciaSpec(s, { ...st, glow: true }, measure))

    // Projecting perpendicular double-sided blade sign (for eateries, cafés, bookshops, florists, bars, corner stores)
    const solid = (x: number, y: number, z: number) => {
      const kind = o.land.world_kind(Math.round(x * M), Math.round(y * M), Math.round(z * M)) & 15
      return kind !== 0 && kind !== 13 && kind !== 5
    }
    yield
    const blade = bladePlace(s, measure, solid)
    yield
    // (The old one's things and the new one's never stand at once, and nothing is missing for a frame: from here a shop that is built again is built in one go.)
    if (instead && activeShops.get(shopKey(listed)) === instead) destroyShop(instead)
    if (blade) {
      const bxWall = s.x + rx * blade.along
      const bzWall = s.z + rz * blade.along
      const bladeY = blade.y
      if (hasWallBacking(bxWall, bladeY, bzWall, s.nx, s.nz, outOffsetM) || hasWallBacking(bxWall, bladeY + 0.3, bzWall, s.nx, s.nz, outOffsetM)) {
        // A cabinet brings arms of its own.
        if (!blade.tall) {
          // Bracket mounted flush at wall, projecting outward along (nx, nz)
          const bracket = o.pieces.add(kkit.bladeBracket.born, true)
          bracket.cell = kkit.bladeBracket.cell
          bracket.pos = [(bxWall + s.nx * (outOffsetM - 0.10)) * M, (bladeY + BLADE_H * 0.5 + 0.08) * M, (bzWall + s.nz * (outOffsetM - 0.10)) * M]
          // bladeBracket extends along +X; rotate +X to (nx, nz) via yaw = atan2(-nz, nx)
          bracket.rot = yawQuat(Math.atan2(-s.nz, s.nx))
          pieces.push(bracket)
        }
        signs.push(bladeSpec(s, { ...st, glow: true }, measure, blade))
      }
    }

    const sw = s.sw, propType = s.p
    const propBaseOut = Math.min(0.65, outOffsetM)
    const occupied: Footprint[] = []
    // Catalogued fronts of neighbours run into each other, so what they have set out already keeps its place (#2364).
    const theirs: Footprint[] = []
    for (const b of activeShops.values()) {
      if (b.shop === listed) continue
      for (const p of b.propFootprints) if (Math.hypot(p.x - s.x, p.z - s.z) < s.w + 12) theirs.push(p)
    }
    const taken = (area: Footprint) => occupied.some(p => footprintsMeet(area, p)) || theirs.some(p => footprintsMeet(area, p))
    if (doors.length) {
      const corridors = [
        ...doors.map(d => entranceCorridor(d.x, d.z, d.nx, d.nz, d.sw)),
        ...fitted.map(f => fittedCorridor(f, sw)),
      ]
      const place = (asset: PropAsset, across: number, out: number, turn = 0, solids?: readonly (PropSolid & { across?: number })[]) => {
        const x = s.x + s.nx * out + rx * across, z = s.z + s.nz * out + rz * across
        const yaw = faceYaw + turn, cos = Math.cos(yaw), sin = Math.sin(yaw)
        const halfWidth = asset.born.size[0] * asset.cell / (2 * M), halfDepth = asset.born.size[2] * asset.cell / (2 * M)
        const area = { x, z, cos, sin, halfWidth, halfDepth }
        if (corridors.some(c => footprintsMeet(area, c)) || taken(area)) return null
        for (const u of [-halfWidth, 0, halfWidth]) {
          for (const v of [-halfDepth, 0, halfDepth]) {
            if (isRoadOrBlocked(x + u * cos + v * sin, z - u * sin + v * cos, true)) return null
          }
        }
        const piece = spawnProp(asset, x, z, yaw)
        if (!piece) return null
        occupied.push(area)
        pieces.push(piece)
        if (solids) propColliders.set(piece, { cos, sin, solids })
        return piece
      }
      let left = s.w / 2, right = left
      if (ownFit && !ownFit.compact && ownFit.nx * s.nx + ownFit.nz * s.nz > 0.95) {
        const shift = (ownFit.doorX - s.x) * rx + (ownFit.doorZ - s.z) * rz
        left = Math.max(left, ownFit.widthM - ownFit.doorLocalX - shift)
        right = Math.max(right, ownFit.doorLocalX + shift)
      }
      const sides = (at: number, halfWidth: number, first = 1) => {
        const offsets: number[] = []
        for (let u = at; u + halfWidth <= Math.max(left, right) + 1e-6; u += 0.35) {
          for (const dir of [first, -first]) {
            if (u + halfWidth <= (dir < 0 ? left : right) + 1e-6) offsets.push(dir * u)
          }
        }
        return offsets
      }
      if ((propType === 'cafe' || propType === 'patio') && sw >= 2.2) {
        const color = s.c === 'coffee' ? 0 : Math.floor(hash01(seed, 11) * kkit.cafePatios.length)
        const patio = kkit.cafePatios[color], stands = patioStands(patio)
        const halfWidth = patio.born.size[0] * patio.cell / (2 * M)
        const out = Math.min(sw - 0.95, Math.max(1.30, propBaseOut + 1.05))
        const solids = [patio.table, patio.pole]
        const maxTables = sw >= 2.8 && s.w >= 5.2 ? 2 : 1
        let tables = 0
        for (const u of sides(1.27 + halfWidth, halfWidth)) {
          if (!instead) yield
          // The table stands on the ground under its foot, and each chair on its own: on a hill they differ by 10 cm.
          const atX = s.x + s.nx * out + rx * u, atZ = s.z + s.nz * out + rz * u
          const foot = standLevel(atX, atZ, 0.2, 0.2, faceYaw)
          const seatsAt = patio.seats.map(across => standLevel(atX + rx * across / M, atZ + rz * across / M, 0.2, 0.19, faceYaw))
          if (foot === null || seatsAt.some(y => y === null || Math.abs(y - foot) > LEDGE)) continue
          const piece = place(stands.middle, u, out, 0, solids)
          if (!piece) continue
          piece.pos[1] = foot
          const chairs = patio.seats.map((across, i) => {
            const chair = o.pieces.add(stands.chairs[i].born, true)
            chair.cell = piece.cell
            chair.pos = [piece.pos[0], seatsAt[i]!, piece.pos[2]]
            chair.rot = [...piece.rot]
            pieces.push(chair)
            propColliders.set(chair, { cos: Math.cos(faceYaw), sin: Math.sin(faceYaw), solids: [{ ...patio.chair, across }] })
            return chair
          })
          const key = `${Math.round(piece.pos[0])},${Math.round(piece.pos[2])}`
          const seated: CrowdSpot[] = []
          for (const [i, across] of patio.seats.entries()) {
            const dir = Math.sign(across)
            seated.push({
              x: piece.pos[0] + rx * dir * SITTER_OUT.cafe,
              y: chairs[i].pos[1],
              z: piece.pos[2] + rz * dir * SITTER_OUT.cafe,
              yaw: Math.atan2(-rx * dir, rz * dir),
              seed: seatedSeed(seed + tables * 97 + (dir > 0 ? 13 : 41)),
              role: 'sit',
              threshold: 0.25 + tables * 0.2,
              vacant: hash01(seed, 20 + tables * 3 + (dir > 0 ? 1 : 0)) > 0.78,
            })
          }
          crowd.push(...seated)
          const clearTable = () => {
            propKeys.delete(piece)
            for (const stood of [piece, ...chairs]) {
              propColliders.delete(stood)
              pieces.splice(pieces.indexOf(stood), 1)
              stood.destroy()
            }
            for (const sitter of seated) sitter.role = 'chat'
          }
          // Knocked over before the shop was built again: its place stays taken, and its parts lie where they fell.
          if (breakage?.isBroken(key)) clearTable()
          else if (breakage) {
            propKeys.set(piece, key)
            breakage.stand({
              key, parts: patioParts(patio), at: [piece.pos[0], piece.pos[1], piece.pos[2]], yaw: faceYaw,
              rise: chairs.map(c => c.pos[1] - piece.pos[1]),
              broke: () => { clearTable(); for (const sitter of seated) sitter.stoodAt = o.clock() },
            })
          }
          if (++tables >= maxTables) break
        }
      }
      const board = roomOf(tradeOf(s.n, s.c), 0) === 3 ? kkit.aframe : lettered(kkit.aframe)
      const asset = propType === 'florist' ? kkit.floristStand : propType === 'books' ? kkit.bookCart
        : propType === 'grocery' ? kkit.groceryCrates : propType === 'planter' ? kkit.planter : board
      const browsing = propType === 'florist' || propType === 'books' || propType === 'grocery'
      const out = Math.min(sw - (browsing ? 0.65 : 0.55), propBaseOut + 0.55)
      const solids = asset === kkit.groceryCrates ? [kkit.groceryCrates.solid] : undefined
      const turn = asset === board ? 0.18 : 0
      const first = hash01(seed, 7) < 0.5 && !browsing ? -1 : 1
      const putDisplay = function* (): Generator<void, Piece | null, void> {
        // A tight frontage can fit a produce stand turned end-on beside the door.
        for (const yaw of solids ? [0, Math.PI / 2] : [turn]) {
          const cos = Math.cos(yaw), sin = Math.sin(yaw)
          const [width, , depth] = asset.born.size
          const halfWidth = (width * cos + depth * sin) * asset.cell / (2 * M)
          const halfDepth = (width * sin + depth * cos) * asset.cell / (2 * M)
          for (const u of sides(1.27 + halfWidth, halfWidth, first)) {
            for (const distance of solids ? [out, Math.min(sw - halfDepth - 0.35, out + 0.35)] : [out]) {
              if (distance < halfDepth + 0.1) continue
              if (!instead) yield
              const piece = place(asset, u, distance, yaw, solids)
              if (piece) return piece
            }
          }
        }
        return null
      }
      let display = yield* putDisplay()
      const patrons: CrowdSpot[] = []
      // A board or a stand of produce goes over as one piece (#2504), a brick planter stands fast; the other displays only stand.
      if (display && asset === kkit.planter) standsRooted(display, asset, pieces)
      const kind = asset === board ? 'board' : asset === kkit.groceryCrates ? 'stand' : null
      if (display && kind && !standsUntilStruck(display, [wholePart(asset, kind)], yawOf(display), pieces,
        () => { for (const p of patrons) p.stoodAt = o.clock() })) display = null
      // The catalogue width can include a setback or the far side of a
      // bend. Find the actual asphalt edge and leave the inner 1.6 m free.
      if (!instead) yield
      const fixture = hash01(seed, 33)
      if (sw >= 3 && s.w >= 5 && fixture < 0.42) {
        const garden = propType === 'cafe' || propType === 'patio' || propType === 'florist'
        const item = garden ? steelPlanter(kkit.planter) : fixture < 0.12 ? kkit.postBox : kkit.basket
        const [w, h, d] = item.born.size
        const solid = { halfWidth: w * item.cell / 2, halfDepth: d * item.cell / 2, height: h * item.cell }
        const firstSide = hash01(seed, 34) < 0.5 ? -1 : 1
        for (const u of [firstSide, -firstSide]) {
          const side = u * Math.min(4.25, s.w * 0.38)
          const px = s.x + rx * side, pz = s.z + rz * side
          const surface = (v: number, offset = 0) => o.land.top_at(
            Math.round((px + s.nx * v + rx * offset) * M), Math.round((pz + s.nz * v + rz * offset) * M))
          let edge = propBaseOut + 2.6
          while (edge <= Math.min(sw + 0.5, 6) && (surface(edge) & 15) === 7) edge += 0.2
          if (edge > Math.min(sw + 0.5, 6) || (surface(edge) & 15) !== 6) continue
          const offset = edge - 0.70
          if (offset - solid.halfDepth / M < propBaseOut + 1.6) continue
          const y = groundCells(px + s.nx * offset, pz + s.nz * offset)
          if (y === null) continue
          // Keep off rounded corners and off changes of level. Reserve a
          // walking lane behind the box even where a menu is already out.
          const path = offset - solid.halfDepth / M - 0.8
          const span = solid.halfWidth / M
          const lane = { x: px + s.nx * path, z: pz + s.nz * path,
            cos: s.nz, sin: s.nx, halfWidth: span + 0.25, halfDepth: 0.8 }
          if (taken(lane)) continue
          if ([-0.65, 0, 0.65].some(v => isRoadOrBlocked(lane.x + s.nx * v, lane.z + s.nz * v, true, true))) continue
          if ([-1.5, 0, 1.5].some(a => (surface(offset, a) & 0xff1f) !== 0x0607 || (surface(edge + 0.4, a) & 15) !== 6)) continue
          if ([-span, span].some(a => Math.abs((groundCells(px + s.nx * offset + rx * a, pz + s.nz * offset + rz * a) ?? -100) - y) > 1)) continue
          const put = place(item, side, offset, Math.PI, [solid])
          if (put && garden) standsUntilStruck(put, [wholePart(item, 'planter')], yawOf(put), pieces)
          if (put) break
        }
      }
      if (browsing && display) {
        const bx = display.pos[0] / M + s.nx * 0.85, bz = display.pos[2] / M + s.nz * 0.85
        const g = standAt(bx, bz)
        const patron = { x: bx, z: bz, cos: 1, sin: 0, halfWidth: 0.30, halfDepth: 0.30 }
        if (g !== null && !corridors.some(c => footprintsMeet(patron, c)) && !isRoadOrBlocked(bx, bz)) {
          patrons.push({ x: bx * M, y: g, z: bz * M, yaw: Math.atan2(-s.nx, s.nz), seed: (seed + 313) >>> 0, role: 'browse', threshold: 0.35 })
          crowd.push(...patrons)
        }
      }

    }

    return { shop: listed, placed: s, ownFit, pieces, signs, crowd, sig, groundM, signYM: signCenterY, outOffsetM, clearedAwning, fittedDoors: fitted, propFootprints: occupied }
  }

  /** Build civic architecture, real OSM benches/bookcases/fountains, market stalls & gathering crowd for one plaza/square. */
  function* buildPlaza(p: RawPlaza, marketOpen: boolean): Generator<void, BuiltPlaza | null, void> {
    const sig = plazaSig(p)
    if (sig === null) return null
    const gCenter = groundCells(p.x, p.z)
    if (gCenter === null) return null
    const kkit = getKit()
    const seed = hashStr(`plaza:${p.id}:${p.x},${p.z}`)
    const pieces: Piece[] = []
    const marketPieces: Piece[] = []
    const signs: SignSpec[] = []
    const crowd: CrowdSpot[] = []
    const cfg = p.cfg

    // Local plaza frame:
    //   outward (nx, nz) points from plaza toward main fronting street
    //   inward  (vx, vz) = (-nx, -nz) points into the square from the entrance
    //   right   (ux, uz) = (nz, -nx) runs along the street frontage
    const nx = p.nx, nz = p.nz
    const vx = -nx, vz = -nz
    const ux = nz, uz = -nx
    const faceStreetYaw = Math.atan2(nx, nz)
    const faceInwardYaw = Math.atan2(vx, vz)
    void faceInwardYaw
    const keepouts = p.k ?? []
    const placed: [number, number, number][] = [] // [xM, zM, radiusM] to prevent any prop overlap!

    const clearFor = (xM: number, zM: number, radM: number, requireInside = true, checkWorld = true, blockFoliage = false): boolean => {
      if (requireInside && !pointInPoly(xM, zM, p.p)) return false
      for (const [kx, kz, kr] of keepouts) {
        if (Math.hypot(xM - kx, zM - kz) < kr + radM) return false
      }
      for (const [ox, oz, orad] of placed) {
        if (Math.hypot(xM - ox, zM - oz) < orad + radM) return false
      }
      if (isRoadOrBlocked(xM, zM, checkWorld, blockFoliage)) return false
      if (blockFoliage && radM >= 0.9) {
        // Dense 0.6 m footprint scan so archways, pavilions & stalls never straddle narrow bushes or street curbs!
        const r = Math.min(radM, 1.8)
        for (let du = -r; du <= r + 0.01; du += 0.6) {
          for (let dv = -Math.min(r, 1.0); dv <= Math.min(r, 1.0) + 0.01; dv += 0.6) {
            if (isRoadOrBlocked(xM + ux * du + vx * dv, zM + uz * du + vz * dv, true, true)) return false
          }
        }
      }
      return true
    }

    const toWorld = (uOff: number, vOff: number): [number, number] => [
      p.ex + ux * uOff + vx * vOff,
      p.ez + uz * uOff + vz * vOff,
    ]

    // Measure safe interior span along u and v from entrance
    const spanU = Math.min(p.lu, 48)
    const spanV = Math.min(p.lv, 42)
    const deckElev = cfg.deck ? 0.12 : 0

    // 1. Warm Pale Granite Courtyard Paving Pads (replaces blank dark grey concrete YARD inside town_square / civic_plaza!)
    if (cfg.deck) {
      const step = 3.65
      for (let v = 2.6; v <= Math.min(spanV - 2.2, 26); v += step) {
        for (let u = -spanU * 0.42; u <= spanU * 0.42; u += step) {
          const [dx, dz] = toWorld(u, v)
          if (!pointInPoly(dx, dz, p.p) || distToPolyEdge(dx, dz, p.p) < 1.5) continue
          if (keepouts.some(([kx, kz, kr]) => Math.hypot(dx - kx, dz - kz) < kr + 1.8)) continue
          const g0 = groundCells(dx, dz)
          if (g0 === null) continue
          // Only lay flat paving slabs where ground isn't steep & isn't a building/road
          if (isRoadOrBlocked(dx, dz, true)) continue
          const g1 = groundCells(dx + ux * 1.6, dz + uz * 1.6) ?? g0
          const g2 = groundCells(dx + vx * 1.6, dz + vz * 1.6) ?? g0
          if (Math.abs(g1 - g0) > 6 || Math.abs(g2 - g0) > 6) continue
          const slab = spawnProp(kkit.deckPad, dx, dz, faceStreetYaw, 0)
          if (slab) pieces.push(slab)
        }
      }
    }

    // 2. Plaza Entrance Archway Portal + Crisp Front & Back Title Plaques (`NOE VALLEY TOWN SQUARE`, etc.)
    yield
    if (cfg.arch) {
      const archCandidates: [number, number][] = [
        [0, 1.8], [-2.8, 2.0], [2.8, 2.0], [0, 3.8], [-3.8, 3.6], [3.8, 3.6],
        [-4.5, 5.8], [4.5, 5.8], [0, 6.2], [-2.4, 2.0], [2.4, 2.0], [0, 1.4],
      ]
      let placedArch: [number, number] | null = null
      for (const strictFoliage of [true, false]) {
        for (const [uTry, vTry] of archCandidates) {
          const [ax, az] = toWorld(uTry, vTry)
          if (!clearFor(ax, az, 1.75, true, true, strictFoliage)) continue
          placedArch = [ax, az]
          break
        }
        if (placedArch) break
      }
      if (placedArch) {
        const [ax, az] = placedArch
        const gArch = standAt(ax, az)
        if (gArch !== null) {
          const archPiece = spawnProp(kkit.archway, ax, az, faceStreetYaw, 0)
          if (archPiece) {
            pieces.push(archPiece)
            placed.push([ax, az, 1.7])
            // Mount TWO outward-facing title plaques cleanly proud of the slim ±0.12 m archway header (±0.20 m along ±normal!)
            const plaqueW = 3.38, plaqueH = 0.70, plaqueOut = 0.20
            const plaqueStyle: SignStyle = {
              bg: cfg.bg,
              ink: cfg.ink,
              accent: cfg.acc,
              trim: '#171310',
              font: 'serif',
              glow: true,
            }
            // Street-facing front plaque
            signs.push({
              id: `plaza:${p.id}:f`,
              title: p.n,
              subtitle: p.sub,
              category: 'plaza',
              kind: 'plaza',
              at: [(ax + nx * plaqueOut) * M, gArch + 2.98 * M, (az + nz * plaqueOut) * M],
              hu: [ux * plaqueW * 0.5 * M, 0, uz * plaqueW * 0.5 * M],
              hv: [0, plaqueH * 0.5 * M, 0],
              normal: [nx, 0, nz],
              both: false,
              style: plaqueStyle,
            })
            // Courtyard-facing back plaque (reads left-to-right from inside the plaza!)
            signs.push({
              id: `plaza:${p.id}:b`,
              title: p.n,
              subtitle: p.sub,
              category: 'plaza',
              kind: 'plaza',
              at: [(ax - nx * plaqueOut) * M, gArch + 2.98 * M, (az - nz * plaqueOut) * M],
              hu: [-ux * plaqueW * 0.5 * M, 0, -uz * plaqueW * 0.5 * M],
              hv: [0, plaqueH * 0.5 * M, 0],
              normal: [-nx, 0, -nz],
              both: false,
              style: plaqueStyle,
            })
          }
        }
      }
    }

    // 3. Perimeter Sidewalk Bollards along street frontage (classic Noe Valley Town Square look!)
    if (cfg.bollards) {
      for (let u = -spanU * 0.42; u <= spanU * 0.42; u += 2.2) {
        if (Math.abs(u) < 2.2) continue // leave wide open entrance portal
        const [bx, bz] = toWorld(u, 0.9)
        if (!clearFor(bx, bz, 0.45, true, true, true)) continue
        const bol = spawnProp(kkit.bollard, bx, bz, faceStreetYaw, 0)
        if (bol) {
          pieces.push(bol)
          placed.push([bx, bz, 0.45])
        }
      }
    }

    // 4. Timber Stage & Pergola Pavilion (hero community focal point!)
    let stagePos: [number, number] | null = null
    if (cfg.pav && p.a >= 350) {
      const candidates: [number, number][] = [
        [0, Math.min(spanV * 0.62, 16.5)],
        [spanU * 0.16, Math.min(spanV * 0.58, 15.0)],
        [-spanU * 0.16, Math.min(spanV * 0.58, 15.0)],
        [0, Math.min(spanV * 0.48, 11.5)],
      ]
      for (const strictFoliage of [true, false]) {
        for (const [uTry, vTry] of candidates) {
          const [px, pz] = toWorld(uTry, vTry)
          if (!clearFor(px, pz, 2.8, true, true, strictFoliage)) continue
          const pav = spawnProp(kkit.pavilion, px, pz, faceStreetYaw, 0)
          if (!pav) continue
          pieces.push(pav)
          placed.push([px, pz, 3.0])
          stagePos = [px, pz]
          // Performer standing on the raised timber stage during daytime/evening
          if (cfg.perf) {
            const gSt = standAt(px, pz)
            if (gSt !== null) {
              crowd.push({
                x: px * M,
                y: gSt + 4.2, // stands atop the 0.42 m stage deck!
                z: pz * M,
                yaw: Math.atan2(nx, -nz),
                seed: (seed + 777) >>> 0,
                role: 'perform',
                threshold: 0.35,
                dayOnly: true,
              })
            }
          }
          break
        }
        if (stagePos) break
      }
    }

    // 5. Overhead Festoon Bistro String-Light Spans across the open courtyard (strictly clear of asphalt roads!)
    if (cfg.lit && p.a >= 250) {
      const spanRows = spanV > 16 ? [5.8, 11.8] : [6.2]
      for (const vRow of spanRows) {
        for (const uTry of [0, -4.5, 4.5]) {
          const [fx, fz] = toWorld(uTry, vRow)
          if (!pointInPoly(fx, fz, p.p)) continue
          if (keepouts.some(([kx, kz, kr]) => Math.hypot(fx - kx, fz - kz) < kr + 1.2)) continue
          // Ensure center AND both steel pole bases (±2.7 m along u) stay completely off asphalt carriageways & walls!
          const poleA = toWorld(uTry - 2.7, vRow)
          const poleB = toWorld(uTry + 2.7, vRow)
          if (isRoadOrBlocked(fx, fz, false) || isRoadOrBlocked(poleA[0], poleA[1], true) || isRoadOrBlocked(poleB[0], poleB[1], true)) continue
          if (!pointInPoly(poleA[0], poleA[1], p.p) || !pointInPoly(poleB[0], poleB[1], p.p)) continue
          const f = spawnProp(kkit.festoon, fx, fz, faceStreetYaw, 0)
          if (f) {
            pieces.push(f)
            break
          }
        }
      }
    }

    // 6. Real OSM Benches (exact real-world coordinates from OpenStreetMap!) + fallback courtyard benches
    yield
    const benchCoords: [number, number][] = [...(p.bn ?? [])]
    if (benchCoords.length < 4) {
      // Arrange welcoming courtyard benches facing inward along plaza sides
      const want = Math.min(8, Math.max(4, Math.round(Math.sqrt(p.a) / 5)))
      for (let i = 0; i < want; i++) {
        const side = i % 2 === 0 ? -1 : 1
        const row = Math.floor(i / 2)
        const uOff = side * Math.min(spanU * 0.34, 6.2 + (row % 2) * 1.4)
        const vOff = 4.0 + row * 3.8
        if (vOff > spanV - 2.5) continue
        benchCoords.push(toWorld(uOff, vOff))
      }
    }
    let benchIdx = 0
    for (const [bx, bz] of benchCoords.slice(0, 14)) {
      if (!clearFor(bx, bz, 1.0, false, true)) continue
      // Orient bench to face the center of the plaza (or stage!)
      const targetX = stagePos ? stagePos[0] : p.x
      const targetZ = stagePos ? stagePos[1] : p.z
      const toCx = targetX - bx, toCz = targetZ - bz
      const bYaw = Math.hypot(toCx, toCz) > 1.5 ? Math.atan2(toCx, toCz) : faceStreetYaw
      const bPiece = spawnProp(kkit.bench, bx, bz, bYaw, deckElev * 0.4)
      if (!bPiece) continue
      pieces.push(bPiece)
      placed.push([bx, bz, 1.05])
      {
        // Place 1–2 seated neighbors on this bench!
        const benchRightX = Math.cos(bYaw), benchRightZ = -Math.sin(bYaw)
        const benchFwdX = Math.sin(bYaw), benchFwdZ = Math.cos(bYaw)
        const seats = hash01(seed, 100 + benchIdx) < 0.65 ? [-0.42, 0.42] : [0]
        seats.forEach((so, si) => {
          const sx = bx + benchRightX * so - benchFwdX * SITTER_OUT.bench / M
          const sz = bz + benchRightZ * so - benchFwdZ * SITTER_OUT.bench / M
          crowd.push({
            x: sx * M,
            y: bPiece.pos[1],
            z: sz * M,
            yaw: Math.atan2(benchFwdX, -benchFwdZ),
            seed: seatedSeed(seed + benchIdx * 131 + si * 37),
            role: 'sit',
            threshold: 0.12 + (benchIdx % 5) * 0.15,
          })
        })
      }
      benchIdx++
    }

    // 7. Real OSM Little Free Libraries (or 1 by the entrance for town squares / pocket parks)
    const libCoords: [number, number][] = [...(p.bk ?? [])]
    if (!libCoords.length && cfg.lib) libCoords.push(toWorld(-Math.min(spanU * 0.34, 4.2), 2.5))
    for (const [lx, lz] of libCoords.slice(0, 2)) {
      if (!clearFor(lx, lz, 0.6, false, true)) continue
      const lib = spawnProp(kkit.littleLibrary, lx, lz, faceStreetYaw, 0)
      if (lib) {
        pieces.push(lib)
        placed.push([lx, lz, 0.65])
      }
    }

    // 8. Real OSM Fountains & Drinking Water Fountains
    for (const [fx, fz] of (p.fn ?? []).slice(0, 2)) {
      if (!clearFor(fx, fz, 1.2, false, true)) continue
      const f = spawnProp(kkit.fountain, fx, fz, 0, 0)
      if (f) { pieces.push(f); placed.push([fx, fz, 1.3]) }
    }
    if (!(p.fn?.length) && cfg.fnt && p.a >= 500) {
      const [fx, fz] = toWorld(0, Math.min(spanV * 0.38, 9.5))
      if (clearFor(fx, fz, 1.3, true, true)) {
        const f = spawnProp(kkit.fountain, fx, fz, 0, 0)
        if (f) { pieces.push(f); placed.push([fx, fz, 1.4]) }
      }
    }
    for (const [wx, wz] of (p.wt ?? []).slice(0, 3)) {
      if (!clearFor(wx, wz, 0.5, false, true)) continue
      const wf = spawnProp(kkit.waterFountain, wx, wz, 0, 0)
      if (wf) { pieces.push(wf); placed.push([wx, wz, 0.55]) }
    }

    // 9. Farmers Market Canopy Stalls (active daytime 07:00–18:30!)
    yield
    if (marketOpen && cfg.stalls > 0 && p.a >= 350) {
      let placedStalls = 0
      const side = hash01(seed, 55) < 0.5 ? -1 : 1
      for (let i = 0; i < cfg.stalls && placedStalls < cfg.stalls; i++) {
        const uOff = side * Math.min(spanU * 0.30, 4.8 + (i % 2) * 0.6)
        const vOff = 4.6 + i * 4.0
        if (vOff > spanV - 2.6) break
        const [mx, mz] = toWorld(uOff, vOff)
        if (!clearFor(mx, mz, 1.75, true, true, true)) continue
        const stallYaw = side > 0 ? faceStreetYaw - Math.PI * 0.5 : faceStreetYaw + Math.PI * 0.5
        const stallAsset = kkit.marketStalls[(seed + i) % kkit.marketStalls.length]
        const stPiece = spawnProp(stallAsset, mx, mz, stallYaw, deckElev * 0.3)
        if (!stPiece) continue
        marketPieces.push(stPiece)
        placed.push([mx, mz, 1.85])
        placedStalls++
        // Browser in front of the stall + retail clerk vendor stationed inside the stall canopy
        const gM = standAt(mx, mz)
        if (gM !== null) {
          const sx = mx - ux * side * 1.45
          const sz = mz - uz * side * 1.45
          crowd.push({
            x: sx * M,
            y: gM + deckElev * M,
            z: sz * M,
            yaw: Math.atan2(ux * side, -(uz * side)),
            seed: (seed + 501 + i * 43) >>> 0,
            role: 'browse',
            threshold: 0.2,
            dayOnly: true,
          })
          const vendX = mx - ux * side * 0.58 + vx * 0.85
          const vendZ = mz - uz * side * 0.58 + vz * 0.85
          const gVend = standAt(vendX, vendZ) ?? gM
          crowd.push({
            x: vendX * M,
            y: gVend + deckElev * M,
            z: vendZ * M,
            yaw: Math.atan2(-ux * side, uz * side),
            seed: (seed + 601 + i * 43) >>> 0,
            role: 'vendor',
            sfSpecialist: SF_SPECIALIST_SKINS.clerk,
            threshold: 0.15,
            dayOnly: true,
          })
        }
      }
    }

    // 10. Redwood Picnic Tables + Seated Friends
    for (let i = 0; i < cfg.tables; i++) {
      const side = i % 2 === 0 ? 1 : -1
      const uOff = side * Math.min(spanU * 0.22, 3.0 + (i % 2) * 1.8)
      const vOff = 5.4 + Math.floor(i / 2) * 4.4
      if (vOff > spanV - 2.8) break
      const [tx, tz] = toWorld(uOff, vOff)
      if (!clearFor(tx, tz, 1.35, true, true, true)) continue
      const tPiece = spawnProp(kkit.picnicTable, tx, tz, faceStreetYaw, deckElev * 0.4)
      if (!tPiece) continue
      pieces.push(tPiece)
      placed.push([tx, tz, 1.45])
      {
        // Seated diners on both sides of the picnic table facing each other!
        for (const rowSide of [-1, 1]) {
          const out = rowSide * SITTER_OUT.picnic / M
          const px = tx + vx * out + ux * (rowSide * 0.3)
          const pz = tz + vz * out + uz * (rowSide * 0.3)
          crowd.push({
            x: px * M,
            y: tPiece.pos[1],
            z: pz * M,
            yaw: Math.atan2(-vx * rowSide, -(-vz * rowSide)),
            seed: seatedSeed(seed + 820 + i * 59 + (rowSide > 0 ? 7 : 19)),
            role: 'sit',
            threshold: 0.22 + i * 0.14,
          })
        }
      }
    }

    // 11. Corten-Steel Planter Boxes framing courtyard edges & corners
    const nPlanters = Math.min(12, cfg.planters)
    for (let i = 0; i < nPlanters; i++) {
      const t = (i + 0.5) / nPlanters
      const side = i % 2 === 0 ? -1 : 1
      const uOff = side * Math.min(spanU * 0.42, 4.5 + (i % 3) * 2.2)
      const vOff = 2.4 + t * Math.min(spanV - 4.0, 20.0)
      const [px, pz] = toWorld(uOff, vOff)
      if (!clearFor(px, pz, 0.85, true, true)) continue
      const loose = steelPlanter(kkit.planter), pl = spawnProp(loose, px, pz, faceStreetYaw + (i % 2 === 0 ? Math.PI * 0.5 : -Math.PI * 0.5), 0)
      if (pl) {
        pieces.push(pl)
        placed.push([px, pz, 0.90])
        standsUntilStruck(pl, [wholePart(loose, 'planter')], yawOf(pl), pieces)
      }
    }

    // 12. Gathering Neighborhood Chatting Circles (standing friends, coffee chats, listeners in front of the stage!)
    const wantStanding = Math.max(4, cfg.crowd - crowd.length)
    let made = 0
    for (let group = 0; group < 8 && made < wantStanding; group++) {
      const uOff = (hash01(seed, 900 + group * 2) - 0.5) * Math.min(spanU * 0.55, 16)
      const vOff = 3.2 + hash01(seed, 901 + group * 2) * Math.min(spanV * 0.52, 13)
      const [gx, gz] = toWorld(uOff, vOff)
      if (!clearFor(gx, gz, 0.85, true, true)) continue
      const gSpot = standAt(gx, gz)
      if (gSpot === null) continue
      const groupSize = Math.min(wantStanding - made, 2 + Math.floor(hash01(seed, 950 + group) * 2))
      const baseAng = hash01(seed, 980 + group) * Math.PI * 2
      for (let m = 0; m < groupSize; m++) {
        const ang = baseAng + (m * Math.PI * 2) / groupSize
        const r = 0.58
        const px = gx + Math.cos(ang) * r
        const pz = gz + Math.sin(ang) * r
        const gp = standAt(px, pz) ?? gSpot
        // Face center of circle (or toward stage for listeners)
        const isListener = !!stagePos && group === 0
        const fx = isListener ? stagePos![0] - px : gx - px
        const fz = isListener ? stagePos![1] - pz : gz - pz
        crowd.push({
          x: px * M,
          y: gp + deckElev * M,
          z: pz * M,
          yaw: Math.atan2(fx, -fz),
          seed: (seed + 1400 + group * 71 + m * 23) >>> 0,
          role: isListener ? 'listen' : 'chat',
          threshold: 0.10 + (made / Math.max(1, wantStanding)) * 0.72,
        })
        made++
      }
      placed.push([gx, gz, 1.1])
    }

    return { plaza: p, pieces, marketPieces, signs, crowd, sig, groundM: gCenter / M }
  }

  const destroyShop = (b: BuiltShop) => {
    for (const p of b.pieces) {
      noLongerStands(p)
      propColliders.delete(p)
      p.destroy()
    }
  }
  /** Whether the doors round a shop are the ones it was built for. */
  const sameFits = (b: BuiltShop, doors: readonly RawShop[]) => {
    const now = fittedDoors(doors)
    return now.length === b.fittedDoors.length && now.every((fit, i) => fit === b.fittedDoors[i])
  }
  /** The directory's shop behind a drawn front, if it has one. */
  const tenantOf = (f: ShopFront): RawShop | undefined => {
    const gx = Math.floor(f.x / M / GRID_CELL), gz = Math.floor(f.z / M / GRID_CELL)
    let best: RawShop | undefined, least = Infinity
    for (let x = gx - 1; x <= gx + 1; x++) for (let z = gz - 1; z <= gz + 1; z++) for (const s of shopGrid.get(bucketKey(x, z)) ?? []) {
      if (s.nx * f.nx + s.nz * f.nz < 0.95) continue
      const dx = f.x - s.x * M, dz = f.z - s.z * M, along = Math.abs(dx * f.nz - dz * f.nx), out = Math.abs(dx * f.nx + dz * f.nz)
      if (out < 25 && along < s.w * M / 2 && along + out < least) { least = along + out; best = s }
    }
    return best
  }
  const takeIn = (key: string) => {
    for (const p of goodsOut.get(key)?.pieces ?? []) {
      noLongerStands(p)
      propColliders.delete(p)
      p.destroy()
    }
    goodsOut.delete(key)
  }
  /** Ways to keep free round a place (metres): the doors the directory, the rooms and the drawn fronts have there. */
  const waysNear = (x: number, z: number): Footprint[] => {
    const doors: RawShop[] = [], ways: Footprint[] = []
    for (let gx = Math.floor((x - 50) / GRID_CELL); gx <= Math.floor((x + 50) / GRID_CELL); gx++) for (let gz = Math.floor((z - 50) / GRID_CELL); gz <= Math.floor((z + 50) / GRID_CELL); gz++) {
      for (const s of shopGrid.get(bucketKey(gx, gz)) ?? []) if (Math.hypot(s.x - x, s.z - z) <= 50) doors.push(s)
    }
    for (const d of doors) ways.push(entranceCorridor(d.x, d.z, d.nx, d.nz, d.sw))
    for (const fit of fittedDoors(doors)) ways.push(fittedCorridor(fit, 3.3))
    for (const f of fronts) {
      const way = Math.hypot(f.x / M - x, f.z / M - z) < 15 ? doorway(f) : null
      if (way) ways.push({ ...way, x: way.x / M, z: way.z / M, halfWidth: way.halfWidth / M, halfDepth: way.halfDepth / M })
    }
    return ways
  }
  /** After the street's faces were listed again: which fronts are new, and what no longer has its place. */
  const relist = (list: ShopFront[], eyeX: number, eyeZ: number) => {
    fronts = list
    for (const [key, g] of goodsOut) {
      if (Math.hypot(g.x - eyeX, g.z - eyeZ) > 95 || groundCells(g.x, g.z) !== g.ground) { takeIn(key); continue }
      // A named shop's own things go first: it may have been built later.
      for (const b of activeShops.values()) if (b.propFootprints.some(p => g.areas.some(a => footprintsMeet(a, p)))) { takeIn(key); break }
    }
    frontsDue = fronts.filter(f => !goodsOut.has(keyOf(f, goodsOut))).sort((a, b) => Math.hypot(b.x / M - eyeX, b.z / M - eyeZ) - Math.hypot(a.x / M - eyeX, a.z / M - eyeZ))
  }
  /** What the front now setting out keeps clear of: a door fitted while it looks for its places is added to it. */
  let waysTaken: Footprint[] | null = null
  /** Sets out the goods of the nearest fronts that wait. */
  function* setOutDue(): Generator<void, void, void> {
    while (frontsDue.length) {
      yield
      const f = frontsDue.pop()!, x = f.x / M, z = f.z / M, ground = groundCells(x + f.nx * 0.5, z + f.nz * 0.5)
      if (ground !== null) {
        const tenant = tenantOf(f), own = tenant && activeShops.get(shopKey(tenant))
        const pieces: Piece[] = [], areas: Footprint[] = []
        let kinds: GoodsKind[] = []
        // One that has set out its own, or has nothing to sell, is left as it is.
        if (tenant?.p !== 'none' && !own?.propFootprints.length) {
          const ways = waysNear(x, z)
          for (const b of activeShops.values()) if (Math.hypot(b.shop.x - x, b.shop.z - z) < 30) ways.push(...b.propFootprints)
          for (const g of goodsOut.values()) if (Math.hypot(g.x - x, g.z - z) < 20) ways.push(...g.areas)
          waysTaken = ways
          const metres = (a: Footprint): Footprint => ({ ...a, x: a.x / M, z: a.z / M, halfWidth: a.halfWidth / M, halfDepth: a.halfDepth / M })
          const goods = yield* setOutSteps(f, roomOf(tenant && tradeOf(tenant.n, tenant.c), f.seed), {
            land: o.land, keepClear: o.keepClear, board: getKit().aframe,
            taken: a => { const area = metres(a); return ways.some(w => footprintsMeet(w, area)) },
          })
          waysTaken = null
          for (const g of goods) {
            const piece = o.pieces.add(g.asset.born, true), cos = Math.cos(g.yaw), sin = Math.sin(g.yaw)
            piece.cell = g.asset.cell
            piece.pos = [...g.pos]
            piece.rot = yawQuat(g.yaw)
            pieces.push(piece)
            propColliders.set(piece, { cos, sin, solids: [g.solid] })
            // (Knocked over, its place stays taken.)
            standsUntilStruck(piece, goodsParts(g), g.yaw, pieces)
            areas.push(metres({ x: g.pos[0], z: g.pos[2], cos, sin, halfWidth: g.solid.halfWidth, halfDepth: g.solid.halfDepth }))
          }
          kinds = goods.filter((g, i) => goods.findIndex(q => q.group === g.group) === i).map(g => g.kind)
        }
        goodsOut.set(f.key, { x: x + f.nx * 0.5, z: z + f.nz * 0.5, ground, pieces, kinds, areas })
      }
    }
  }
  const destroyPlaza = (b: BuiltPlaza) => {
    for (const p of b.pieces) { noLongerStands(p); p.destroy() }
    for (const p of b.marketPieces) p.destroy()
  }

  const clearAll = () => {
    building?.return()
    building = null
    for (const b of activeShops.values()) destroyShop(b)
    for (const b of activePlazas.values()) destroyPlaza(b)
    for (const key of [...goodsOut.keys()]) takeIn(key)
    fronts = frontsDue = []
    activeShops.clear()
    activePlazas.clear()
    breakage?.reset()
    steppedAt = undefined
    activeSignSpecs = []
    folkList.length = activePeopleCount = 0
    signsPass.clear()
    lastCenter = null
    lastSyncX = -1e9
    shopRevalidateCursor = 0
  }

  const wantedPlazasScratch = new Set<string>()
  const wantedShopsScratch = new Set<string>()
  const nearShopsScratch: { s: RawShop; d: number }[] = []
  const signCandidatesScratch: { spec: SignSpec; prio: number }[] = []
  /** What is being put up, a slice a frame (`sliceMs`): the shops round the eye with their joinery, or the goods before them. */
  let building: Generator<void, void, void> | null = null
  /** Goes on with it for so long. `true` once there is nothing left of it. */
  const goOn = (forMs: number): boolean => {
    if (!building) return true
    if (!goOnFor(building, forMs)) return false
    building = null
    return true
  }

  /** What has to be put up or taken down now that the eye is here, or null where nothing has. */
  const refreshAround = (eyeXM: number, eyeZM: number): Generator<void, void, void> | null => {
    if (!enabled || !ready) return null
    const hr = o.hour()
    const marketOpen = hr >= 7.0 && hr <= 18.5
    const now = performance.now()
    const moved = Math.hypot(eyeXM - lastSyncX, eyeZM - lastSyncZ)
    const shocked = o.shocks.length !== lastShockCount
    // Revision counters restart in a fresh core, even when it replays the
    // exact same packs and edits. Memory identity survives memory.grow.
    // Sector workers can revert to their original build after repeated
    // failures. Drop fitted geometry until they share the page's build again.
    const streetMemory = !o.world?.coreReverted && !o.world?.corePending ? o.land.memory : undefined
    const replaced = streetMemory !== lastStreetMemory
    if (!replaced && !shocked && moved < 8.0 && marketOpen === lastMarketOn && now - lastRefreshMs < 450) return null
    const newShocks = shocked
      ? (o.shocks.length > lastShockCount ? o.shocks.slice(lastShockCount) : o.shocks.slice(-4))
      : null
    lastShockCount = o.shocks.length
    lastRefreshMs = now
    lastCenter = { x: eyeXM, z: eyeZM }
    if (moved >= 8.0) {
      lastSyncX = eyeXM
      lastSyncZ = eyeZM
    }
    return refresh(eyeXM, eyeZM, marketOpen, newShocks, streetMemory, replaced || moved >= 8.0)
  }
  function* refresh(eyeXM: number, eyeZM: number, marketOpen: boolean, newShocks: readonly Shock[] | null, streetMemory: WebAssembly.Memory | undefined, dirty: boolean): Generator<void, void, void> {
    yield* refreshLodgersAround(eyeXM, eyeZM)

    // If market stalls toggled open/closed, rebuild active plazas once.
    if (marketOpen !== lastMarketOn) {
      lastMarketOn = marketOpen
      for (const b of activePlazas.values()) destroyPlaza(b)
      activePlazas.clear()
      dirty = true
    }

    // 1. Stream nearby Plazas & automatically re-seat if L0 tiles refine ground elevation!
    // A few at a time, then the signs and joinery of those: the nearest have theirs before the furthest are built (#255, #1599).
    let buildBudget = 4
    let morePending = false
    wantedPlazasScratch.clear()
    const pgx0 = Math.floor((eyeXM - PLAZA_KEEP_RADIUS) / GRID_CELL), pgx1 = Math.floor((eyeXM + PLAZA_KEEP_RADIUS) / GRID_CELL)
    const pgz0 = Math.floor((eyeZM - PLAZA_KEEP_RADIUS) / GRID_CELL), pgz1 = Math.floor((eyeZM + PLAZA_KEEP_RADIUS) / GRID_CELL)
    for (let gz = pgz0; gz <= pgz1; gz++) {
      for (let gx = pgx0; gx <= pgx1; gx++) {
        for (const p of plazaGrid.get(bucketKey(gx, gz)) ?? []) {
          const existing = activePlazas.get(p.id)
          const d = Math.hypot(p.x - eyeXM, p.z - eyeZM)
          if (d > (existing ? PLAZA_KEEP_RADIUS : PLAZA_RADIUS)) continue
          wantedPlazasScratch.add(p.id)
          const curSig = plazaSig(p)
          if (curSig === null) continue
          if (!existing || existing.sig !== curSig) {
            if (buildBudget <= 0) { morePending = true; continue }
            yield
            if (existing) destroyPlaza(existing)
            const built = yield* buildPlaza(p, marketOpen)
            buildBudget -= 2
            if (built) {
              activePlazas.set(p.id, built)
              dirty = true
            }
          }
        }
      }
    }
    for (const [id, b] of activePlazas) {
      if (!wantedPlazasScratch.has(id)) {
        destroyPlaza(b)
        activePlazas.delete(id)
        dirty = true
      }
    }

    // 2. Stream nearby Storefronts (sorted closest first) & automatically re-mount if L0 facades/awnings stream in!
    nearShopsScratch.length = 0
    const sgx0 = Math.floor((eyeXM - SHOP_KEEP_RADIUS) / GRID_CELL), sgx1 = Math.floor((eyeXM + SHOP_KEEP_RADIUS) / GRID_CELL)
    const sgz0 = Math.floor((eyeZM - SHOP_KEEP_RADIUS) / GRID_CELL), sgz1 = Math.floor((eyeZM + SHOP_KEEP_RADIUS) / GRID_CELL)
    for (let gz = sgz0; gz <= sgz1; gz++) {
      for (let gx = sgx0; gx <= sgx1; gx++) {
        for (const s of shopGrid.get(bucketKey(gx, gz)) ?? []) {
          const d = Math.hypot(s.x - eyeXM, s.z - eyeZM)
          if (d <= (activeShops.has(shopKey(s)) ? SHOP_KEEP_RADIUS : SHOP_RADIUS)) nearShopsScratch.push({ s, d })
        }
      }
    }
    nearShopsScratch.sort((a, b) => a.d - b.d)
    wantedShopsScratch.clear()
    const topLen = Math.min(56, nearShopsScratch.length)
    const revalidateStart = topLen > 0 ? shopRevalidateCursor % topLen : 0
    let revalidated = 0
    for (let i = 0; i < topLen; i++) {
      const { s } = nearShopsScratch[i]
      const k = shopKey(s)
      wantedShopsScratch.add(k)
      const existing = activeShops.get(k)
      if (!existing) {
        if (buildBudget <= 0) { morePending = true; continue }
        yield
        const curSig = shopSig(s)
        if (curSig === null) continue
        const doors = propDoors(s)
        const built = yield* buildShop(s, doors, fittedDoors(doors))
        buildBudget--
        // (A door fitted meanwhile may open on what it has set out: it is built again.)
        if (built && !sameFits(built, doors)) { destroyShop(built); morePending = true; continue }
        if (built) {
          activeShops.set(k, built)
          dirty = true
        }
        continue
      }
      const placed = lodgers.get(s) ?? s
      const lodgerChanged = !samePlacement(existing.placed, placed)
      // Re-check already-built shops near new shocks, on lodger assignment changes, or in a small rotating batch so
      // distant storefronts never all run `shopSig` synchronously on every rocket blast (#2855).
      const offset = (i - revalidateStart + topLen) % topLen
      let nearShock = false
      if (newShocks) {
        for (let si = 0; si < newShocks.length; si++) {
          const sh = newShocks[si]
          if (!sh?.at) { nearShock = true; break }
          const reachM = (sh.radius ?? 0) / M + 18
          if (Math.hypot(placed.x - sh.at[0] / M, placed.z - sh.at[2] / M) <= reachM) { nearShock = true; break }
        }
      }
      if (!nearShock && !lodgerChanged && offset >= REVALIDATE_SHOPS_PER_REFRESH) continue
      revalidated++
      yield
      const curSig = shopSig(s)
      if (curSig === null) continue
      const doors = propDoors(s), fitted = fittedDoors(doors)
      if (!lodgerChanged && existing.sig === curSig && existing.ownFit === o.placementFor?.(storefrontId(s)) && sameFits(existing, doors)) continue
      if (buildBudget <= 0) { morePending = true; continue }
      const built = yield* buildShop(s, doors, fitted, existing)
      buildBudget--
      if (built) {
        activeShops.set(k, built)
        dirty = true
      }
    }
    if (topLen > 0 && !newShocks) {
      shopRevalidateCursor = (revalidateStart + Math.max(revalidated, REVALIDATE_SHOPS_PER_REFRESH)) % topLen
    }
    for (const [k, b] of activeShops) {
      if (!wantedShopsScratch.has(k)) {
        destroyShop(b)
        activeShops.delete(k)
        dirty = true
      }
    }

    const revision = streetMemory ? o.land.bay_street_revision?.() : undefined
    const needSync = dirty || revision !== lastStreetRevision
    if (morePending) lastRefreshMs = performance.now() - 390
    pending = morePending
    if (!needSync) return

    // 3. Fit only the prioritized signs the atlas can actually draw.
    signCandidatesScratch.length = 0
    for (const b of activePlazas.values()) {
      const d = Math.hypot(b.plaza.x - eyeXM, b.plaza.z - eyeZM)
      for (const spec of b.signs) signCandidatesScratch.push({ spec: { ...spec, maxDistCells: PLAZA_KEEP_RADIUS * M }, prio: d * 0.4 - 40 })
    }
    for (const b of activeShops.values()) {
      const d = Math.hypot(b.shop.x - eyeXM, b.shop.z - eyeZM)
      for (const spec of b.signs) {
        // Prioritize fascia signs slightly over blade signs when near the atlas limit
        signCandidatesScratch.push({ spec: { ...spec, maxDistCells: SHOP_KEEP_RADIUS * M }, prio: d + (spec.kind === 'blade' ? 16 : 0) })
      }
    }
    signCandidatesScratch.sort((a, b) => a.prio - b.prio)
    const specs = signCandidatesScratch.slice(0, signsPass.capacity).map((c) => c.spec)
    yield
    // Retained signs still need the eye's local origin while the walls reload.
    const panels = yield* shopJoinerySteps(streetMemory ? o.land : undefined, eyeXM * M, eyeZM * M, specs,
      streetMemory ? fittedDoors(nearShopsScratch.map(({ s }) => s)) : [], o.keepClear)
    yield
    activeSignSpecs = specs
    signsPass.sync(activeSignSpecs, panels)
    yield
    if (panels?.runs) relist(shopFronts(panels.runs, panels.originX, panels.originZ), eyeXM, eyeZM)
    lastStreetRevision = revision
    lastStreetMemory = streetMemory
  }

  /** Time-of-day & rain activity scalar [0..1] for neighborhood plaza & patio crowds. */
  const crowdActivity = (hour: number, rain: number): number => {
    let base: number
    if (hour >= 10 && hour <= 18.5) base = 1.0
    else if (hour >= 7.5 && hour < 10) base = 0.55 + ((hour - 7.5) / 2.5) * 0.45
    else if (hour > 18.5 && hour <= 21.5) base = 1.0 - ((hour - 18.5) / 3.0) * 0.55
    else if (hour > 21.5 && hour <= 23.0) base = 0.45 - ((hour - 21.5) / 1.5) * 0.35
    else base = 0.08
    return base * (1 - Math.min(0.65, rain * 0.65))
  }

  const folkList: Person[] = []
  let claimed: { x: number; z: number; kind?: string; standing: boolean } | null = null
  const reserved = (x: number, z: number) => claimed !== null
    && Math.hypot(x - claimed.x, z - claimed.z) < (claimed.kind === 'patio' ? 6 : 25)
  const folk = (view: View, seconds: number): readonly Person[] => {
    folkList.length = 0
    if (!enabled || !ready) { activePeopleCount = 0; return folkList }
    if (claimed?.standing) {
      const feet = o.playerFeet?.()
      if (!feet || Math.hypot(feet[0] - claimed.x, feet[2] - claimed.z) >= 9) claimed = null
    }
    const hr = o.hour()
    const rain = o.rain()
    const activity = crowdActivity(hr, rain)
    const isDay = hr >= 8.0 && hr <= 19.5
    const nowClk = o.clock()
    const eyeX = view.eye[0], eyeZ = view.eye[2]

    const push: [number, number, number] = [0, 0, 0]
    /** Whoever stands where something was knocked over to steps out of it, and back to their place once it is gone. */
    const stepAside = (sp: CrowdSpot, y: number) => {
      const a = (sp.aside ??= { x: sp.x, z: sp.z, to: [sp.x, sp.z], since: -1, seconds, gone: 0 })
      const most = ASIDE_SPEED * Math.max(0, Math.min(0.1, seconds - a.seconds))
      a.seconds = seconds
      if (a.since !== fallenAt) {
        a.since = fallenAt
        const inFallen = (x: number, z: number) => pushOut(x, y, z, ASIDE_ROOM, push, false, fallen) !== null
        if (!inFallen(sp.x, sp.z)) a.to = [sp.x, sp.z]
        else if (inFallen(a.to[0], a.to[1])) {
          const way = pushOut(a.x, y, a.z, ASIDE_ROOM, push, false, fallen) ?? [1, 0, 0]
          a.to = wayOut(a.x, a.z, way[0], way[2], 45, (x, z) => {
            const g = standAt(x / M, z / M)
            if (g === null || Math.abs(g - y) > 6 || isRoadOrBlocked(x / M, z / M, true, true)) return 'shut'
            return pushOut(x, y, z, ASIDE_ROOM, push) ? 'in' : 'clear'
          }) ?? [a.x, a.z]
        }
      }
      const dx = a.to[0] - a.x, dz = a.to[1] - a.z, far = Math.hypot(dx, dz), part = far > most ? most / far : 1
      a.x += dx * part; a.z += dz * part; a.gone += far * part
      return { x: a.x, z: a.z, walks: far > 0.01 && most > 0, gone: a.gone }
    }
    const emitSpot = (sp: CrowdSpot) => {
      if (sp.vacant || reserved(sp.x, sp.z)) return
      if (sp.dayOnly && !isDay) return
      if (sp.threshold > activity) return
      const dx = sp.x - eyeX, dz = sp.z - eyeZ
      if (dx * dx + dz * dz > 1400 * 1400) return // 140 m crowd draw radius
      const gNow = o.land.ground_at(Math.round(sp.x), Math.round(sp.z))
      if (!Number.isFinite(gNow) || gNow <= -25) return
      const yNow = sp.y < gNow - 2 ? gNow + 1 : sp.y
      const ease = (u: number) => {
        const c = Math.max(0, Math.min(1, u))
        return c * c * (3 - 2 * c)
      }
      // React to recent nearby blasts/shocks
      let flinch = sp.stoodAt === undefined ? 0 : Math.max(0, 1 - Math.max(0, nowClk - sp.stoodAt) / 3.5)
      let down = 0
      for (let i = o.shocks.length - 1; i >= 0; i--) {
        const sh = o.shocks[i]
        const age = nowClk - sh.t
        if (age > 6.5) break
        if (age < 0) continue
        const d = Math.hypot(sp.x - sh.at[0], sp.z - sh.at[2])
        const d3 = Math.hypot(sp.x - sh.at[0], sp.z - sh.at[2], (yNow + 9) - sh.at[1])
        const close = sh.radius * 2.5 + 10
        if (d3 < close) {
          const held = 4.4 + 1.4 * hash01(sp.seed, 31)
          if (age < held) {
            down = Math.max(down, ease(age / 0.3) * (1 - ease((age - held + 1.2) / 1.2)))
          }
        } else if (d < sh.radius * 3 + 120 && age <= 4) {
          flinch = Math.max(flinch, Math.max(0, 1 - age / 3.5))
        }
      }
      const phase = hash01(sp.seed, 1) * 12
      const glance = Math.sin(seconds * 0.55 + phase) * 0.32
      const aside = sp.role !== 'sit' && (fallen.size || sp.aside) ? stepAside(sp, yNow) : null
      if (aside && !fallen.size && aside.x === sp.x && aside.z === sp.z) sp.aside = undefined
      const person: Person = {
        at: aside ? [aside.x, standAt(aside.x / M, aside.z / M) ?? yNow, aside.z] : [sp.x, yNow, sp.z],
        yaw: sp.yaw,
        seed: sp.seed,
        ...(aside?.walks ? { stride: aside.gone / STRIDE, walking: 1, pace: ASIDE_SPEED } : {}),
        ...(sp.sfSpecialist ? { sfSpecialist: sp.sfSpecialist } : { sfResident: true }),
        time: seconds + phase,
        glance,
        ...(rain > 0.25 ? { umbrella: true } : {}),
        ...(flinch > 0.05 ? { flinch } : {}),
        ...(down > 0.05 ? { down } : {}),
      }
      if (down <= 0.25) {
        if (sp.role === 'sit') {
          person.move = { move: NAMED.sit, t: 5 }
          if (hash01(sp.seed, 9) < 0.28) person.reading = 0.85
        } else if (sp.role === 'perform' && Math.sin(seconds * 0.4 + phase) > 0.55) {
          // Occasional warm wave while performing on the town square stage
          person.move = { move: NAMED.wave, t: (seconds + phase) * 0.5 }
          person.moveName = 'wave'
        }
      }
      folkList.push(person)
    }

    for (const b of activePlazas.values()) for (const sp of b.crowd) emitSpot(sp)
    for (const b of activeShops.values()) for (const sp of b.crowd) emitSpot(sp)
    activePeopleCount = folkList.length
    return folkList
  }

  const nearColliders: Collider[] = []
  const pushOut = (x: number, y: number, z: number, radius: number, out: [number, number, number], player = false, among = propColliders) => {
    let px = x, pz = z, count = among.near(px, pz, radius, -1, nearColliders)
    for (let at = 0; at < count; at++) {
      const { piece, cos, sin, solids, turn } = nearColliders[at]!
      const x0 = piece.pos[0]!, cy = piece.pos[1]!, z0 = piece.pos[2]!
      const startX = px, startZ = pz
      let hitPiece = false
      for (const { halfWidth, halfDepth, height, across } of solids) {
        const cx = x0 + cos * (across ?? 0), cz = z0 - sin * (across ?? 0)
        if (player && across !== undefined && claimed?.kind === 'patio' && !claimed.standing && reserved(cx, cz)) continue
        if (y >= cy + height || y + 17 <= cy) continue
        const dx = px - cx, dz = pz - cz
        if (Math.max(Math.abs(dx), Math.abs(dz)) >= halfWidth + halfDepth + radius) continue

        // In the render piece's local frame, find the nearest point of its footprint.
        const lx = dx * cos - dz * sin, lz = dx * sin + dz * cos
        const ex = lx - Math.max(-halfWidth, Math.min(halfWidth, lx))
        const ez = lz - Math.max(-halfDepth, Math.min(halfDepth, lz))
        const distance = Math.hypot(ex, ez)
        if (distance >= radius) continue
        hitPiece = true
        let sx: number, sz: number
        if (distance > 0) {
          const push = radius / distance - 1
          sx = ex * push
          sz = ez * push
        } else {
          const toSide = halfWidth - Math.abs(lx), toEnd = halfDepth - Math.abs(lz)
          sx = toSide < toEnd ? (toSide + radius) * (lx < 0 ? -1 : 1) : 0
          sz = toSide < toEnd ? 0 : (toEnd + radius) * (lz < 0 ? -1 : 1)
        }
        px += sx * cos + sz * sin
        pz += sz * cos - sx * sin
      }
      // If a multi-solid prop set (e.g. patio table + chairs) had a later solid push the walker back into an earlier
      // solid of the same set, resolve once against the set's combined active footprint so the result clears all of them.
      if (hitPiece && solids.length > 1) {
        let stillBlocked = false
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity
        for (const { halfWidth, halfDepth, height, across } of solids) {
          const a = across ?? 0
          const cx = x0 + cos * a, cz = z0 - sin * a
          if (player && across !== undefined && claimed?.kind === 'patio' && !claimed.standing && reserved(cx, cz)) continue
          if (y >= cy + height || y + 17 <= cy) continue
          if (a - halfWidth < minX) minX = a - halfWidth
          if (a + halfWidth > maxX) maxX = a + halfWidth
          if (-halfDepth < minZ) minZ = -halfDepth
          if (halfDepth > maxZ) maxZ = halfDepth
          const dx = px - cx, dz = pz - cz
          const lx = dx * cos - dz * sin, lz = dx * sin + dz * cos
          const ex = lx - Math.max(-halfWidth, Math.min(halfWidth, lx))
          const ez = lz - Math.max(-halfDepth, Math.min(halfDepth, lz))
          if (Math.hypot(ex, ez) < radius - 1e-4) stillBlocked = true
        }
        if (stillBlocked && minX < maxX && minZ < maxZ) {
          const hw = (maxX - minX) * 0.5, hd = (maxZ - minZ) * 0.5
          const midA = (minX + maxX) * 0.5
          const cx = x0 + cos * midA, cz = z0 - sin * midA
          const dx = startX - cx, dz = startZ - cz
          const lx = dx * cos - dz * sin, lz = dx * sin + dz * cos
          const ex = lx - Math.max(-hw, Math.min(hw, lx))
          const ez = lz - Math.max(-hd, Math.min(hd, lz))
          const distance = Math.hypot(ex, ez)
          let sx = 0, sz = 0
          if (distance > 0) {
            const push = Math.max(0, radius / distance - 1)
            sx = ex * push
            sz = ez * push
          } else {
            const toSide = hw - Math.abs(lx), toEnd = hd - Math.abs(lz)
            sx = toSide < toEnd ? (toSide + radius) * (lx < 0 ? -1 : 1) : 0
            sz = toSide < toEnd ? 0 : (toEnd + radius) * (lz < 0 ? -1 : 1)
          }
          px = startX + sx * cos + sz * sin
          pz = startZ + sz * cos - sx * sin
        }
      }
      // Pushed, it is somewhere else: the things that come after this one are looked for from there.
      if (px !== startX || pz !== startZ) { count = among.near(px, pz, radius, turn, nearColliders); at = -1 }
    }
    if (px === x && pz === z) return null
    out[0] = px - x
    out[1] = 0
    out[2] = pz - z
    return out
  }

  return {
    settled: () => folkList,
    pushOutFoot: pushOut,
    pushOutPlayer: (x, y, z, radius, out) => pushOut(x, y, z, radius, out, true),
    get pushOutLooked() { return propColliders.looked },
    get enabled() { return enabled },
    set enabled(on: boolean) {
      if (enabled === on) return
      enabled = on
      if (!on) clearAll()
      else { lastSyncX = -1e9; loadOnce() }
    },
    get ready() { return ready },
    get stats() {
      let props = 0
      for (const b of activeShops.values()) props += b.pieces.length
      for (const b of activePlazas.values()) props += b.pieces.length + b.marketPieces.length
      for (const g of goodsOut.values()) props += g.pieces.length
      return {
        totalShops: directory.size,
        totalPlazas: payload?.plazas.length ?? 0,
        parodyShops: parodyTotal,
        activeShops: activeShops.size,
        activePlazas: activePlazas.size,
        activeSigns: signsPass.count,
        activeProps: props,
        activePeople: activePeopleCount,
      }
    },
    frame(view) {
      if (!enabled) return
      if (!ready) { loadOnce(); return }
      const x = heldAt?.x ?? view.eye[0] / M, z = heldAt?.z ?? view.eye[2] / M
      const until = performance.now() + (o.sliceMs ?? Infinity)
      // (While the world arrives nobody plays: what has to stand before it is shown is put up sooner.)
      const left = () => heldAt ? Math.max(ARRIVING_MS, until - performance.now()) : until - performance.now()
      building ??= refreshAround(x, z)
      if ((heldAt || !frameTurns.full) && goOn(left()) && frontsDue.length) { building = setOutDue(); goOn(Math.max(0, left())) }
      if (breakage) {
        // By the world's clock, which stands still in a menu and runs slow in slow motion.
        const now = o.clock(), dt = Math.max(0, Math.min(0.1, now - (steppedAt ?? now)))
        steppedAt = now
        breakage.step(dt, x * M, z * M)
      }
    },
    prepareSigns(to, view, sun, day, dull, faced = null, temporal) {
      if (!enabled || !ready) return false
      return signsPass.prepare(to, view, sun, day, dull, faced, temporal)
    },
    lendSigns(specs) { signsPass.lend(specs) },
    recordSigns(pass) {
      if (!enabled || !ready) return
      signsPass.record(pass)
    },
    drawSigns(encoder, to, view, sun, day, dull, faced = null, sharedPass) {
      if (!enabled || !ready) return
      signsPass.draw(encoder, to, view, sun, day, dull, faced, sharedPass)
    },
    folk,
    near(xM, zM, radiusM = 180) {
      const shops: { name: string; category: string; brandId: string | null; parody: boolean; distM: number; x: number; z: number }[] = []
      const plazas: { name: string; id: string; archetype: string; distM: number; benches: number; x: number; z: number }[] = []
      if (!payload) return { shops, plazas }
      for (const s of directory) {
        const d = Math.hypot(s.x - xM, s.z - zM)
        if (d <= radiusM) shops.push({ name: s.n, category: s.c, brandId: s.br ?? null, parody: !!s.po, distM: Math.round(d * 10) / 10, x: s.x, z: s.z })
      }
      for (const p of payload.plazas) {
        const d = Math.hypot(p.x - xM, p.z - zM)
        if (d <= radiusM) plazas.push({ name: p.label, id: p.id, archetype: p.t, distM: Math.round(d * 10) / 10, benches: p.bn?.length ?? 0, x: p.x, z: p.z })
      }
      shops.sort((a, b) => a.distM - b.distM)
      plazas.sort((a, b) => a.distM - b.distM)
      return { shops, plazas }
    },
    spots(xM, zM, radiusM) {
      // The squares and shops round there are built now, not when the eye next moves.
      goOn(Infinity)
      lastSyncX = -1e9
      building = refreshAround(xM, zM)
      goOn(Infinity)
      const out: { x: number; y: number; z: number; yaw: number; kind: 'bench' | 'patio' | 'shop'; name?: string }[] = []
      const within = (x: number, z: number) => Math.hypot(x / M - xM, z / M - zM) <= radiusM
      for (const b of activePlazas.values()) for (const sp of b.crowd) if (sp.role === 'sit' && within(sp.x, sp.z)) out.push({ x: sp.x, y: sp.y, z: sp.z, yaw: sp.yaw, kind: 'bench', name: b.plaza.label })
      for (const b of activeShops.values()) {
        for (const sp of b.crowd) if (sp.role === 'sit' && within(sp.x, sp.z)) out.push({ x: sp.x, y: sp.y, z: sp.z, yaw: sp.yaw, kind: 'patio', name: b.shop.n })
        // At its door, a step out on the pavement, looking in.
        const s = b.shop, out1 = Math.min(Math.max(0.8, s.sw - 0.6), b.outOffsetM + 1.2), x = (s.x + s.nx * out1) * M, z = (s.z + s.nz * out1) * M
        if (within(x, z)) out.push({ x, y: b.groundM * M, z, yaw: Math.atan2(-s.nx, s.nz), kind: 'shop', name: s.n })
      }
      return out
    },
    claim(at) {
      if (at) {
        claimed = { ...at, standing: false }
        for (let i = folkList.length - 1; i >= 0; i--) {
          if (reserved(folkList[i].at[0], folkList[i].at[2])) folkList.splice(i, 1)
        }
      } else if (claimed) claimed.standing = true
    },
    entranceFitted(fit) {
      // Trigger before the shell is published, even when no sidewalk prop moved.
      lastSyncX = -1e9
      const way = fittedCorridor(fit, 3.3)
      waysTaken?.push(way)
      for (const [key, g] of goodsOut) if (g.areas.some(a => footprintsMeet(a, way))) takeIn(key)
      for (const [key, shop] of activeShops) {
        if (!shop.propFootprints.length) continue
        const clear = fittedCorridor(fit, shop.shop.sw)
        if (!shop.propFootprints.some(prop => footprintsMeet(prop, clear))) continue
        destroyShop(shop)
        activeShops.delete(key)
        lastSyncX = -1e9
        pending = true
      }
    },
    hold(at) { heldAt = at ? { x: at.x, z: at.z } : null; if (at) pending = true },
    get built() { return ready && !pending && !building && !frontsDue.length },
    visibleSigns() {
      return activeSignSpecs.map((s) => ({ id: s.id, title: s.title, kind: s.kind, category: s.category }))
    },
    looseProps: () => breakage?.loose() ?? [],
    goods: () => ({ fronts: fronts.length, due: frontsDue.length, out: [...goodsOut.entries()].filter(([, g]) => g.pieces.length).map(([key, g]) => ({ key, x: g.x, z: g.z, kinds: g.kinds, pieces: g.pieces.map(p => [...p.pos]) })) }),
    signConflicts() {
      return signConflicts(activeSignSpecs)
    },
    inspect() {
      const onRoad = (pc: Piece) => (o.land.top_at(Math.round(pc.pos[0]), Math.round(pc.pos[2])) & 15) === 6
      const plazas = [...activePlazas.values()].map((b) => {
        const allP = [...b.pieces, ...b.marketPieces]
        let minY = Infinity, maxY = -Infinity, roadPropHits = 0
        for (const pc of allP) {
          const ym = pc.pos[1] / M
          if (ym < minY) minY = ym
          if (ym > maxY) maxY = ym
          if (onRoad(pc)) roadPropHits++
        }
        return {
          id: b.plaza.id,
          name: b.plaza.label,
          groundM: b.groundM,
          propMinYM: Number.isFinite(minY) ? minY : b.groundM,
          propMaxYM: Number.isFinite(maxY) ? maxY : b.groundM,
          signCount: b.signs.length,
          roadPropHits,
        }
      })
      const shops = [...activeShops.values()].map((b) => {
        let roadPropHits = 0
        for (const pc of b.pieces) if (onRoad(pc)) roadPropHits++
        return {
          name: b.shop.n,
          brandId: b.shop.br ?? null,
          groundM: b.groundM,
          signYM: b.signYM,
          outOffsetM: b.outOffsetM,
          clearedAwning: b.clearedAwning,
          roadPropHits,
        }
      })
      return { plazas, shops }
    },
    refreshHouseLots(core) {
      if (!ready || !payload) { pendingCore = core; return }
      const changed = indexShops(payload.shops, core)
      if (!changed || !lastCenter) return
      // A suspended build holds the old candidates, doors and wall samples.
      building?.return()
      building = null
      waysTaken = null
      const ways = changed.map(d => entranceCorridor(d.x, d.z, d.nx, d.nz, d.sw))
      for (const [key, b] of activeShops) {
        const s = b.shop
        if (directory.has(s)) {
          // A returning door needs a clear pavement, and a departing one
          // may have kept a table off the neighboring frontage.
          if (!canPlaceProps(s)) continue
          const front = { x: s.x, z: s.z, cos: s.nz, sin: s.nx, halfWidth: s.w / 2, halfDepth: s.sw }
          if (!ways.some(w => footprintsMeet(w, front) || b.propFootprints.some(p => footprintsMeet(w, p)))
            && sameFits(b, propDoors(s))) continue
        }
        destroyShop(b)
        activeShops.delete(key)
      }
      const people = new Set<number>()
      for (const b of [...activeShops.values(), ...activePlazas.values()]) for (const spot of b.crowd) people.add(spot.seed)
      for (let i = folkList.length - 1; i >= 0; i--) if (!people.has(folkList[i].seed)) folkList.splice(i, 1)
      activePeopleCount = folkList.length

      // Publish signs and joinery together, as spots() does. No empty
      // street between slices. Keep the player's claim, hold and plazas.
      for (const key of goodsOut.keys()) takeIn(key)
      fronts = frontsDue = []
      lastSyncX = -1e9
      const { x, z } = heldAt ?? lastCenter
      building = refreshAround(x, z)
      goOn(Infinity)
      if (frontsDue.length) { building = setOutDue(); goOn(Infinity) }
    },
    reset() {
      claimed = null
      clearAll()
    },
    destroy() {
      pendingCore = undefined
      houseCore = undefined
      lettingShops.clear()
      lodgers.clear()
      tenantBoards.clear()
      solvedLetting.clear()
      houseFrontsCache.clear()
      claimed = null
      clearAll()
      signsPass.destroy()
      enabled = false
    },
  }
}
