// DoorSmash Food Delivery Game Engine for San Francisco:
// - Real SF orders from places.json + map.bin (restaurants, pizzerias, cafes, supermarkets)
// - Multi-order stacking & min-maxing with Apple/Google Maps–style reorderable multi-stop GPS
// - Obnoxious restaurants (order delays + waiting NPC courier lines) & supermarket aisle checklists
// - Obnoxious customers (live chat follow-up asks, ignore option, Eat Food, and send 🖕)
// - Death Stranding–style cargo bay physics (vertical pizza ruins, unsealed soup spills & ruins neighbors,
//   heavy-on-fragile crushing, collision damage by impact force & vehicle location)
// - Double-parking style bonus when an open curb spot is nearby + automatic hazard flashers
// - Flat pay + time/condition/responsiveness/style bonuses + upfront/post tips + Stars & Death Stranding Likes
// - Hangout spots with clusters of NPC delivery guys & parked scooters
// - Integrated with core fleet: free Valet Delivery Scooter + delivery-specific upgrades for any vehicle + unified save.ts money
import { FARE, createNorthBeach, type NorthBeach, type NorthBeachWorld } from './north-beach.ts'
import { FINISH, NICO } from './north-beach-course.ts'
import { CargoBay, type CargoImpactReport, type CargoItem, type FoodItemKind } from '../../../../engine/page/delivery-cargo.ts'
import { actions } from '../../../../engine/page/actions.ts'
import { offerInteraction } from '../../../../engine/page/hud-enter.ts'
import {
  isCoffeeVenueCategory,
  SF_SPECIALIST_SKINS,
  sfRoleForInteriorNpc,
  sfSpecialistForVenueWorker,
  type SfSpecialistSkin,
} from '../../../../engine/page/sf-resident-roster.ts'
import { playDeliverySfx, type DeliverySfx } from '../../../../engine/page/delivery-sound.ts'
import { WORLD } from '../../../../engine/page/sound/kinds.ts'
import { BUS } from '../../../../engine/page/sound/sound.ts'
import {
  buildDeliveryScooter,
  DELIVERY_SCOOTER_ID,
  defaultUpgrades,
  emitDeliveryVehicleLights,
  getLightingDef,
  getVehicleDef,
  inferVehicleIdFromName,
  PRACTICAL_UPGRADES,
  sanitizeUpgrades,
  type LightingId,
  type VehicleUpgrades,
} from '../../../../engine/page/delivery-vehicles.ts'
import { STARTING_MONEY, wallet as sharedWallet, type Wallet } from '../../../../engine/page/money.ts'
import { faces as facesOf } from '../../../../engine/page/fine.ts'
import { snapToRoad, type GpsStop } from '../../../../engine/page/gps.ts'
import type { Hud } from '../../../../engine/page/hud.ts'
import type { Input } from '../../../../engine/page/input.ts'
import {
  isSupermarketCategory,
  type ActiveShoppingTask,
  type InteriorSystem,
  type StorePlaceMeta,
} from '../../../../engine/page/interiors.ts'
import type { WalkInManager } from '../../../../engine/page/walkin-interiors.ts'
import type { Living, Thing } from '../../../../engine/page/living.ts'
import { LIGHT_EXTRA, type LocalLightSink } from '../../../../engine/page/lights.ts'
import type { View } from '../../../../engine/page/march.ts'
import type { MapSystem, MapWaypoint } from '../../../../engine/page/minimap.ts'
import { NAMED } from '../../../../engine/page/moves.ts'
import type { PlacesPayload, RawShop } from '../../src/neighborhood.ts'
import type { Person } from '../../../../engine/page/people.ts'
import type { PhoneNotification, PhoneOS } from '../../../../engine/page/phone.ts'
import type { Piece, Pieces } from '../../../../engine/page/pieces.ts'
import type { Sound } from '../../../../engine/page/sound/sound.ts'
import type { Street } from '../../../../engine/page/street-api.ts'
import { crashOn } from '../../../../engine/page/living/blows.ts'
import { STRUCK_ROAD_LOAD, type Born, type Struck } from '../../../../engine/page/told.ts'
import { save } from '../../../../engine/page/save.ts'
import { hasStoreInterior, rawShopToMeta, storefrontId } from '../../../../engine/page/storefront-layout.ts'
import { getActiveSimClock, type SimClock } from '../../../../engine/runtime/sim-clock.ts'

const M = 10 // 10 world cells per metre
const STORAGE_KEY = 'vw.doorsmash.v1'
const MAX_ACTIVE_ORDERS = 4
const MAX_OFFERS = 4
export { hasStoreInterior, rawShopToMeta } from '../../../../engine/page/storefront-layout.ts'

const SHOP_GRID_CELL = 128
const shopGridKey = (gx: number, gz: number) => (gx + 32768) * 65536 + (gz + 32768)

export interface ShopGridEntry {
  readonly shop: RawShop
  readonly walkable: boolean
  meta: StorePlaceMeta | null
}

export interface ShopSpatialGrid {
  readonly payload: PlacesPayload
  readonly buckets: Map<number, ShopGridEntry[]>
  query(x: number, z: number, radiusM: number, includeNonWalkable: boolean, walkInOut: StorePlaceMeta[], frontageOut: StorePlaceMeta[] | null): void
}

/** Spatial index over PlacesPayload.shops (128 m buckets, lazy cached StorePlaceMeta) to avoid scanning all ~14k shops on every 4 m move. */
export function buildShopSpatialGrid(payload: PlacesPayload): ShopSpatialGrid {
  const buckets = new Map<number, ShopGridEntry[]>()
  for (const shop of payload.shops) {
    const k = shopGridKey(Math.floor(shop.x / SHOP_GRID_CELL), Math.floor(shop.z / SHOP_GRID_CELL))
    let bucket = buckets.get(k)
    if (!bucket) { bucket = []; buckets.set(k, bucket) }
    bucket.push({ shop, walkable: hasStoreInterior(shop.c), meta: null })
  }
  return {
    payload,
    buckets,
    query(x, z, radiusM, includeNonWalkable, walkInOut, frontageOut) {
      walkInOut.length = 0
      if (frontageOut) frontageOut.length = 0
      const minGx = Math.floor((x - radiusM) / SHOP_GRID_CELL)
      const maxGx = Math.floor((x + radiusM) / SHOP_GRID_CELL)
      const minGz = Math.floor((z - radiusM) / SHOP_GRID_CELL)
      const maxGz = Math.floor((z + radiusM) / SHOP_GRID_CELL)
      for (let gx = minGx; gx <= maxGx; gx++) {
        for (let gz = minGz; gz <= maxGz; gz++) {
          const bucket = buckets.get(shopGridKey(gx, gz))
          if (!bucket) continue
          for (let i = 0; i < bucket.length; i++) {
            const entry = bucket[i]
            if (!entry.walkable && !includeNonWalkable) continue
            const shop = entry.shop
            if (Math.abs(shop.x - x) > radiusM || Math.abs(shop.z - z) > radiusM) continue
            const place = entry.meta ?? (entry.meta = rawShopToMeta(shop, payload))
            if (entry.walkable) walkInOut.push(place)
            if (frontageOut) frontageOut.push(place)
          }
        }
      }
    },
  }
}

export type CustomerPersonality = 'chill' | 'generous' | 'obnoxious' | 'picky' | 'hangry' | 'techbro'
export type RestaurantPersonality = 'fast' | 'busy' | 'obnoxious'
export type OrderStatus = 'offered' | 'accepted' | 'shopping' | 'waiting_delay' | 'in_transit' | 'delivered' | 'cancelled'
export type ShiftFocus = 'citywide' | 'restaurants' | 'supermarkets'

export interface ShiftState {
  active: boolean
  focus: ShiftFocus
  startedAt: number
  endedAt: number
  completed: number
  earnings: number
  likes: number
}

export interface ShiftSummary {
  focus: ShiftFocus
  durationS: number
  completed: number
  earnings: number
  likes: number
  endedAt: number
}

export interface ChatMessage {
  id: string
  from: 'customer' | 'driver' | 'system'
  text: string
  atMs: number
}

export interface ShoppingItem {
  id: string
  name: string
  price: number
  aisleNumber: number
  aisleName: string
  category: 'produce' | 'bakery' | 'dairy' | 'pantry' | 'snacks'
  collected: boolean
  heavy?: boolean
  fragile?: boolean
}

export interface DeliveryOrder {
  id: string
  code: string
  status: OrderStatus
  isSupermarket: boolean
  store: StorePlaceMeta
  restaurantTrait: RestaurantPersonality
  /** Delay seconds triggered at obnoxious/busy restaurants upon arrival. */
  delaySeconds: number
  delayRemaining: number
  delayExtensions: number
  delayReason: string
  customerName: string
  customerTrait: CustomerPersonality
  dropoff: {
    x: number
    z: number
    address: string
    seed: number
    roadNx?: number
    roadNz?: number
    curbVerified?: boolean
  }
  /** Template cargo items generated for this order. */
  itemSpecs: {
    name: string
    emoji: string
    kind: FoodItemKind
    baseW: number
    baseH: number
    weight: number
    fragile: boolean
    isLiquid: boolean
    hot: boolean
    cold: boolean
  }[]
  /** Supermarket shopping checklist (populated for supermarket/grocery orders). */
  shoppingList: ShoppingItem[]
  distanceM: number
  basePay: number
  upfrontTip: number
  tipMode: 'upfront' | 'after' | 'both'
  etaSeconds: number
  acceptedAt: number
  pickedUpAt: number
  deadlineAt: number
  offerExpiresAt: number
  /** Customer chat log. */
  chat: ChatMessage[]
  unreadChat: number
  followUpSent: boolean
  followUpText: string
  followUpAskedAt: number
  repliedCount: number
  ignoredFollowUp: boolean
  middleFingerSent: boolean
  ateCustomerFood: boolean
  doubleParkedPickup: boolean
  doubleParkedDropoff: boolean
  stylePoints: number
  styleNotes: string[]
}

export interface DeliveryReceipt {
  orderId: string
  storeName: string
  customerName: string
  basePay: number
  timeBonus: number
  conditionBonus: number
  responsivenessBonus: number
  styleBonus: number
  tip: number
  totalPay: number
  starsEarned: number
  likesEarned: number
  score: number // 0..100
  review: string
  flags: string[]
  atMs: number
}

export interface HangoutSpot {
  id: string
  name: string
  neighborhood: string
  x: number
  z: number
  hotTip: string
  surgeCategory: string
  driverCount: number
  seed: number
}

export interface DriverProfile {
  /** Live mirror of the player's unified in-game money balance (`save.ts` `money` record via `money.ts`). */
  cash: number
  stars: number
  ratingCount: number
  likes: number
  completed: number
  doubleParks: number
  eatenCount: number
  middleFingersSent: number
  /** Active vehicle ID for deliveries (`'scooter'` or any core-fleet/Valet vehicle ID). */
  activeVehicle: string
  /** Delivery-specific upgrades purchased per vehicle ID. */
  upgrades: Record<string, VehicleUpgrades>
  recentReceipts: DeliveryReceipt[]
}

export interface DeliveryLand {
  ground_at(x: number, z: number): number
  feet_at(x: number, z: number): number
  top_at(x: number, z: number): number
  world_kind(x: number, y: number, z: number): number
}

export interface DeliveryEngineOptions {
  land: DeliveryLand
  northBeach?: NorthBeachWorld
  townFront?: (x: number, z: number, shop: number) => Pick<StorePlaceMeta, 'x' | 'z' | 'nx' | 'nz' | 'widthM' | 'lot'> | null
  alive: Living
  hud: Hud
  pieces: Pieces
  phone: PhoneOS
  interiors: InteriorSystem
  walkIn?: WalkInManager
  map: () => MapSystem | null
  street: () => Street | null
  places: () => PlacesPayload | null
  /** The keys: while a cue outside is up, E is a mode over the tools', so pressing it never also opens the wheel. */
  input?: Input
  /** The eye: a store's door takes E only while it is looked at. */
  view?: () => View
  player: () => { x: number; y: number; z: number; yaw: number; driving: boolean; onFoot: boolean }
  engaged: () => boolean
  sound: () => Sound | null
  hour: () => number
  /** Optional hook to bake vehicle smooth faces off-thread. */
  onVehiclePrebake?: (kinds: Uint16Array, size: [number, number, number]) => void
  /** Resolves a mounted `Thing` to its canonical fleet/Valet vehicle ID (e.g. `'scooter'`, `'pious'`, `'suv'`). */
  vehicleModelOf?: (thing: Thing) => string | null
  /** Summons the free Delivery Scooter through Valet (`carSummon`) when integrated into the main game. */
  summonScooter?: () => Promise<Thing | null>
  /** Injectable money wallet for tests (defaults to the page's shared `wallet` over `save.ts`). */
  wallet?: Wallet
  /** Injectable simulation clock (defaults to the page's active `SimClock`, #1493). */
  clock?: Pick<SimClock, 'nowMs'>
}

export interface DeliveryController {
  readonly northBeach?: NorthBeach | null
  readonly profile: DriverProfile
  readonly rank: string
  readonly onShift: boolean
  readonly shift: Readonly<ShiftState>
  readonly lastShiftSummary: ShiftSummary | null
  readonly offers: readonly DeliveryOrder[]
  readonly activeOrders: readonly DeliveryOrder[]
  readonly routeStops: readonly GpsStop[]
  readonly cargo: CargoBay
  readonly hangouts: readonly HangoutSpot[]
  readonly interiors: InteriorSystem
  readonly phone: PhoneOS
  readonly activeVehicleThing: Thing | null
  readonly doubleParked: boolean
  readonly nearbyStore: StorePlaceMeta | null
  readonly lastReceipt: DeliveryReceipt | null
  /** Monotonic play-time clock (ms) accumulated from `frame(dt)`; pauses when the game is paused, in the map, or hidden. */
  readonly playNowMs: number
  /** Remaining play-time seconds before an active order's deadline (0 if unknown or expired). */
  orderRemainingSeconds(orderId: string): number
  subscribe(listener: () => void): () => void
  /** Signs up / clocks into a DoorSmash delivery shift so incoming offers & phone notifications turn on. */
  startShift(opts?: { focus?: ShiftFocus }): boolean
  /** Signs off the active shift, clearing pending offers and silencing DoorSmash notifications. */
  endShift(): ShiftSummary | null
  /** Generates a fresh offer near the player (useful for surge boost & tests). */
  generateOffer(opts?: { supermarket?: boolean; obnoxious?: boolean; pizza?: boolean; soup?: boolean }): DeliveryOrder
  acceptOffer(orderId: string): boolean
  declineOffer(orderId: string): void
  cancelOrder(orderId: string): void
  reorderStop(fromIndex: number, toIndex: number): boolean
  /** Enters the closest food/grocery store (or the specified store) into its modular 3D interior. */
  enterStore(place?: StorePlaceMeta): boolean
  /** Picks up a ready restaurant order (or finishes supermarket checkout) and loads items into CargoBay. */
  collectOrder(orderId: string): boolean
  /** Auto-buys a supermarket checklist item (called when pressing E at the aisle shelf). */
  collectShoppingItem(orderId: string, itemId: string): boolean
  /** Completes delivery at the customer drop-off and computes full payout, tip, stars & Likes! */
  deliverOrder(orderId: string): DeliveryReceipt | null
  replyToOrder(orderId: string, text: string): boolean
  sendMiddleFinger(orderId: string): boolean
  eatCargoItem(itemId: string): boolean
  sealCargoItem(itemId: string): boolean
  rotateCargoItem(itemId: string): boolean
  moveCargoItem(itemId: string, x: number, y: number): boolean
  /** Active vehicle ID being used for deliveries (tracks the mounted vehicle automatically, defaulting to `'scooter'`). */
  readonly activeVehicleId: string
  /** Mounted vehicle ID if currently driving a vehicle, else null. */
  readonly mountedVehicleId: string | null
  /** Delivery-specific upgrades currently installed on `vehicleId`. */
  upgradesFor(vehicleId: string): VehicleUpgrades
  /** Selects a vehicle in the DoorSmash Upgrades tab (and updates cargo bay when on foot). */
  selectVehicle(id: string): { ok: boolean; message: string }
  buyLighting(lighting: LightingId, vehicleId?: string): { ok: boolean; message: string }
  buyUpgrade(kind: keyof typeof PRACTICAL_UPGRADES, vehicleId?: string): { ok: boolean; message: string }
  /** Summons the free Delivery Scooter cleanly to the nearest street curb (delegating to Valet when wired). */
  spawnActiveVehicle(): Promise<Thing | null>
  /** Evaluates parking style near a stop (awards double-park bonus + activates hazard lights!). */
  checkParkingStyle(forceDoublePark?: boolean): { doubleParked: boolean; bonus: number }
  /** Interacts with a nearby delivery driver hangout spot (Death Stranding Likes + surge tip). */
  interactHangout(spotId?: string): { likes: number; tip: string } | null
  frame(dt: number, seconds: number): void
  lights(sink: LocalLightSink, seconds: number): void
  folk(view: View, seconds: number): readonly Person[]
  resetProgress(): void
  destroy(): void
}

// ── Curated Names, Dialogue & Hangout Data ──────────────────────────────────

const CUSTOMER_NAMES = [
  'Maya K.', 'Devon R.', 'Chloe T.', 'Brandon S.', 'Priya N.', 'Kyle M.', 'Sofia G.',
  'Marcus L.', 'Tiffany W.', 'Raj P.', 'Elena V.', 'Trevor B.', 'Hana C.', 'Liam D.',
]

const OBNOXIOUS_FOLLOWUPS = [
  'WAIT!! Ask them for 14 packets of spicy mayo and NO ice in my drink!!',
  'Do NOT ring the bell my dog has a podcast. Knock twice then whisper "DoorSmash".',
  'Actually deliver to the side alley gate code #4921, NOT the front door!!',
  'Why did your dot stop moving for 4 seconds?! Is my food getting cold??',
  'Can you swing by the corner store and grab me oat milk? I\'ll totally tip in the app',
  'Leave it on the third step from the left, NOT the doormat, thankssss',
]

const CHILL_FOLLOWUPS = [
  'No rush at all! Front porch is fine, appreciate you 🙏',
  'Gate is unlocked, thanks so much for delivering in SF traffic!',
  'Heads up parking is tight on my block, feel free to double park 👍',
]

const DELAY_EXCUSES = [
  'Just 2 more minutes, bro.',
  'Kitchen is bagging it right now...',
  'Oh wait, we didn\'t start the fries yet.',
  'Tablet was offline — putting it in now!',
  'Chef is plating it, hang tight 3 mins.',
]

const HANGOUT_TIPS = [
  'North Beach pizzerias are surging right now — huge upfront tips!',
  'Avoid parking near Union Square — double park with hazards on!',
  'Whole Moods Market orders pay big if you know Aisles 1–4 by heart.',
  'Seal every ramen lid before hitting California St hills — learned the hard way.',
  'Never stack a pizza vertically in a scooter basket. Instant 1-star.',
  'Pious Hybrid + Gimbal Liquid Mount prints money on dinner peak stacks!',
]

/** Default SF Hangout Hubs near iconic restaurant corridors (world metres, matching bay/places.json frame). */
const DEFAULT_SF_HANGOUTS: readonly HangoutSpot[] = [
  { id: 'hang-north-beach', name: 'Columbus Ave Courier Corner', neighborhood: 'North Beach', x: 51920, z: 66090, hotTip: HANGOUT_TIPS[0], surgeCategory: 'pizza', driverCount: 4, seed: 4101 },
  { id: 'hang-union-sq', name: 'Powell & Geary Wait Line', neighborhood: 'Union Square', x: 52040, z: 67210, hotTip: HANGOUT_TIPS[1], surgeCategory: 'coffee', driverCount: 5, seed: 4102 },
  { id: 'hang-mission', name: 'Valencia St Moped Row', neighborhood: 'Mission', x: 51260, z: 69480, hotTip: HANGOUT_TIPS[3], surgeCategory: 'restaurant', driverCount: 5, seed: 4103 },
  { id: 'hang-hayes', name: 'Hayes Valley Scooter Hub', neighborhood: 'Hayes Valley', x: 51060, z: 67980, hotTip: HANGOUT_TIPS[2], surgeCategory: 'supermarket', driverCount: 4, seed: 4104 },
  { id: 'hang-marina', name: 'Chestnut St Courier Spot', neighborhood: 'Marina', x: 50020, z: 65640, hotTip: HANGOUT_TIPS[4], surgeCategory: 'burger', driverCount: 3, seed: 4105 },
  { id: 'hang-fidi', name: 'Market & Battery Lunch Stand', neighborhood: 'Financial District', x: 52890, z: 66890, hotTip: HANGOUT_TIPS[5], surgeCategory: 'restaurant', driverCount: 4, seed: 4106 },
]

function hashStr(s: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  return h >>> 0
}

function defaultProfile(balance: number): DriverProfile {
  return {
    cash: balance,
    stars: 4.85,
    ratingCount: 6,
    likes: 18,
    completed: 0,
    doubleParks: 0,
    eatenCount: 0,
    middleFingersSent: 0,
    activeVehicle: DELIVERY_SCOOTER_ID,
    upgrades: {
      [DELIVERY_SCOOTER_ID]: defaultUpgrades(),
    },
    recentReceipts: [],
  }
}

const RETIRED_DELIVERY_VEHICLES = new Set(['moped', 'prius', 'turbo'])

function loadProfile(moneyWallet: Wallet): DriverProfile {
  const base = defaultProfile(moneyWallet.balance)
  try {
    const raw = save.prefs.getItem(STORAGE_KEY)
    if (!raw) return base
    const p = JSON.parse(raw) as Partial<DriverProfile>
    const upgrades: Record<string, VehicleUpgrades> = Object.assign(Object.create(null), {
      [DELIVERY_SCOOTER_ID]: defaultUpgrades(),
    })
    if (p.upgrades && typeof p.upgrades === 'object') {
      // Carry legacy courier hatchback delivery upgrades over to the unified Kensho Pious if present.
      const legacyUpgrades = p.upgrades as Record<string, Partial<VehicleUpgrades>>
      const legacyHybrid = Object.hasOwn(legacyUpgrades, 'prius') ? legacyUpgrades.prius : undefined
      if (legacyHybrid && !Object.hasOwn(legacyUpgrades, 'pious')) {
        upgrades.pious = sanitizeUpgrades(legacyHybrid)
      }
      for (const [vid, up] of Object.entries(legacyUpgrades)) {
        if (!vid || vid === '__proto__' || vid === 'constructor' || vid === 'prototype' || RETIRED_DELIVERY_VEHICLES.has(vid)) continue
        upgrades[vid] = sanitizeUpgrades(up)
      }
    }
    const rawActive = typeof p.activeVehicle === 'string' && p.activeVehicle.length > 0 ? p.activeVehicle : DELIVERY_SCOOTER_ID
    const safeActive = rawActive === '__proto__' || rawActive === 'constructor' || rawActive === 'prototype' ? DELIVERY_SCOOTER_ID : rawActive
    const activeVehicle = safeActive === 'prius' ? 'pious' : RETIRED_DELIVERY_VEHICLES.has(safeActive) ? DELIVERY_SCOOTER_ID : safeActive
    if (!Object.hasOwn(upgrades, activeVehicle)) upgrades[activeVehicle] = defaultUpgrades()
    return {
      ...base,
      ...p,
      cash: moneyWallet.balance,
      activeVehicle,
      upgrades,
      recentReceipts: Array.isArray(p.recentReceipts) ? p.recentReceipts.slice(0, 12) : [],
    }
  } catch {
    return base
  }
}

function saveProfile(p: DriverProfile): void {
  try {
    // Money lives solely in `save.ts`'s `money` record (`money.ts`); store only courier stats & per-vehicle delivery upgrades here.
    const { cash: _omitCash, ...stored } = p
    save.prefs.setItem(STORAGE_KEY, JSON.stringify(stored))
  } catch { /* quota / private mode */ }
}

export function driverRankFor(likes: number, completed: number): string {
  const score = likes + completed * 25
  if (score >= 1200) return 'Great Deliverer (S+)'
  if (score >= 600) return 'Mission Legend (S)'
  if (score >= 280) return 'Bay Area Courier (A)'
  if (score >= 90) return 'Curbside Hustler (B)'
  return 'Rookie Runner (C)'
}

/** Tiny 3D parked delivery scooter prop for hangout spots & restaurant driver lines. */
let cachedPropScooter: Born | null = null
let cachedBeacon: Born | null = null

function parkedScooterBorn(): Born {
  if (cachedPropScooter) return cachedPropScooter
  const W = 16, H = 13, D = 8
  const cells = new Uint16Array(W * H * D)
  const set = (x: number, y: number, z: number, v: number) => {
    if (x >= 0 && x < W && y >= 0 && y < H && z >= 0 && z < D) cells[x + W * (z + D * y)] = v
  }
  const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, v: number) => {
    for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) set(x, y, z, v)
  }
  const body = 12 | ((16 + 0 * 10 + 4) << 8)
  const dark = 14 | (14 << 8)
  const boxRed = 9 | ((16 + 0 * 10 + 4) << 8)
  const lamp = 15 | (1 << 8)
  // Two small wheels + low deck + slanted steering stem + handlebar basket
  box(2, 5, 0, 3, 3, 5, dark)
  box(11, 14, 0, 3, 3, 5, dark)
  box(3, 13, 1, 3, 2, 6, dark)
  box(4, 12, 3, 4, 2, 6, body)
  box(11, 13, 3, 11, 3, 5, body)
  box(11, 13, 10, 12, 1, 7, dark)
  box(13, 14, 9, 11, 3, 5, lamp)
  box(12, 16, 7, 10, 2, 6, boxRed)
  let filled = 0
  for (let i = 0; i < cells.length; i++) if (cells[i]) filled++
  cachedPropScooter = { id: 0, cells: filled, size: [W, H, D], com: [W / 2, 0, D / 2], low: [0, 0, 0], faces: facesOf(cells, [W, H, D]) }
  return cachedPropScooter
}

function dropoffBeaconBorn(): Born {
  if (cachedBeacon) return cachedBeacon
  const W = 6, H = 36, D = 6
  const cells = new Uint16Array(W * H * D)
  const emerald = 15 | ((16 + 9 * 10 + 3) << 8)
  for (let y = 0; y < H; y++) {
    for (let z = 2; z < 4; z++) for (let x = 2; x < 4; x++) cells[x + W * (z + D * y)] = emerald
  }
  for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) cells[x + W * (z + D * 0)] = emerald
  let filled = 0
  for (let i = 0; i < cells.length; i++) if (cells[i]) filled++
  cachedBeacon = { id: 0, cells: filled, size: [W, H, D], com: [W / 2, 0, D / 2], low: [0, 0, 0], faces: facesOf(cells, [W, H, D]) }
  return cachedBeacon
}

// Materials that must NEVER be chosen as a customer drop-off spot: air/unloaded (0), water (5), asphalt road (6), steel rails/bridges (12), building roofs (14).
const NON_SIDEWALK_MATS = new Set([0, 5, 6, 12, 14])

/** True when (xM, zM) sits on walkable non-road ground (sidewalk/plaza/yard) with clear headroom and street-level grade. */
export function isSidewalkGround(land: DeliveryLand, xM: number, zM: number, refY?: number): boolean {
  const cx = Math.round(xM * M)
  const cz = Math.round(zM * M)
  const mat = land.top_at(cx, cz) & 15
  if (NON_SIDEWALK_MATS.has(mat)) return false
  const g = land.ground_at(cx, cz)
  if (!Number.isFinite(g) || g <= -200 || g > 5000) return false
  const f = land.feet_at(cx, cz)
  if (f - g > 20) return false
  if (refY !== undefined && Math.abs(g - refY) > 35) return false
  for (const dy of [4, 10, 16]) {
    const wk = land.world_kind(cx, g + dy, cz) & 15
    if (wk !== 0 && wk !== 13) return false
  }
  return true
}

function hasCurbBuffer(land: DeliveryLand, xM: number, zM: number, bufM = 0.6): boolean {
  for (const [dx, dz] of [[bufM, 0], [-bufM, 0], [0, bufM], [0, -bufM]]) {
    const m = land.top_at(Math.round((xM + dx) * M), Math.round((zM + dz) * M)) & 15
    if (m === 6 || m === 12 || m === 5) return false
  }
  return true
}

/** One on-foot motion sample the doorway check reads: world metres, the feet's height, and the measured velocity (m/s). */
export interface DoorwayApproach {
  x: number
  z: number
  /** Feet height in metres. */
  feetY: number
  /** Velocity from the player's actual positions over the last few tenths of a second (m/s), not from the keys. */
  vx: number
  vz: number
  /** Standable height (m) under the feet: more than a small step below them is in the air. */
  standY: number
  /** Street ground (m) at the storefront: far below the feet is a roof, far above is under it. */
  frontGroundY: number
}

/** What a walk-in through a store's front reads: the outward facade normal it used and how far out of the facade the feet are. */
export interface DoorwayEntry {
  nx: number
  nz: number
  /** Metres in front of the facade plane (signed; along the normal). */
  out: number
  /** Metres along the facade from the door's middle. */
  lateral: number
}

/** Walking speeds that count as going through a door (m/s): slower is standing at it, faster is not on foot. */
const DOOR_MIN_SPEED = 0.6
const DOOR_MAX_SPEED = 9
/** How directly the motion must head into the facade (cosine to the inward normal). */
const DOOR_MIN_INWARD = 0.6
/** Front distance (m) at which a step into a mapped facade enters: the player body stops about 0.35 m short of a wall. */
const DOOR_TRIGGER_OUT_M = 0.8
/** Radius (m) for a store with no mapped front: the beacon point is the door, approached from any side. */
const DOOR_TRIGGER_RADIUS_M = 0.95

/**
 * Whether this approach is a person walking into `store`'s door on foot (#583): grounded on the street at the front, moving
 * at walking speed straight into the facade, inside the doorway's width and within a step of the facade. A store with no
 * mapped front normal takes the normal from where the walker comes from, so its door is the point itself.
 * Returns the entry geometry, or null for walking past, standing, flying, being on the roof or coming at it from behind.
 */
export function doorwayWalkIn(store: Pick<StorePlaceMeta, 'x' | 'z' | 'nx' | 'nz' | 'widthM'>, a: DoorwayApproach): DoorwayEntry | null {
  const vals = [a.x, a.z, a.feetY, a.vx, a.vz, a.standY, a.frontGroundY, store.x, store.z]
  if (!vals.every(Number.isFinite)) return null
  if (a.feetY - a.standY > 0.6) return null // in the air: jumping, flying, falling
  if (Math.abs(a.feetY - a.frontGroundY) > 1.2) return null // a roof above the shop, or a level below it
  const speed = Math.hypot(a.vx, a.vz)
  if (speed < DOOR_MIN_SPEED || speed > DOOR_MAX_SPEED) return null
  const rx = a.x - store.x, rz = a.z - store.z
  const nLen = Math.hypot(store.nx ?? 0, store.nz ?? 0)
  if (Number.isFinite(nLen) && nLen > 0.1) {
    const nx = store.nx! / nLen, nz = store.nz! / nLen
    const out = rx * nx + rz * nz
    const lateral = rx * -nz + rz * nx
    const halfDoor = Math.max(0.9, Math.min(1.8, (store.widthM ?? 4) * 0.3))
    if (out > DOOR_TRIGGER_OUT_M || out < -0.4 || Math.abs(lateral) > halfDoor) return null
    if (-(a.vx * nx + a.vz * nz) / speed < DOOR_MIN_INWARD) return null
    return { nx, nz, out, lateral }
  }
  const d = Math.hypot(rx, rz)
  if (d > DOOR_TRIGGER_RADIUS_M || d < 1e-3) return null
  const nx = rx / d, nz = rz / d
  if (-(a.vx * nx + a.vz * nz) / speed < 0.75) return null
  return { nx, nz, out: d, lateral: 0 }
}

/** Enriches a walk-in interior NPC person with its contextual specialist skin or resident flag. */
export function enrichWalkInPerson(
  wp: Person,
  seedRoles: ReadonlyMap<number, { sfSpecialist?: SfSpecialistSkin; sfResident?: true }>,
  nearbyStores: readonly Pick<StorePlaceMeta, 'x' | 'z' | 'category'>[],
): Person {
  if (wp.sfSpecialist || wp.sfResident) return wp
  const bySeed = seedRoles.get(wp.seed)
  if (bySeed) return { ...wp, ...bySeed }
  const wear = wp.look?.wear
  if (wp.look?.carry === 'phone' || wear?.some((w) => w.startsWith('helmet'))) {
    return { ...wp, sfSpecialist: SF_SPECIALIST_SKINS.courier }
  }
  if (wear?.some((w) => w.startsWith('apron'))) {
    const wxM = wp.at[0] / M, wzM = wp.at[2] / M
    let best: Pick<StorePlaceMeta, 'x' | 'z' | 'category'> | null = null
    let bestD2 = 40 * 40
    for (let i = 0; i < nearbyStores.length; i++) {
      const st = nearbyStores[i]
      const dx = st.x - wxM, dz = st.z - wzM
      const d2 = dx * dx + dz * dz
      if (d2 < bestD2) { bestD2 = d2; best = st }
    }
    return { ...wp, sfSpecialist: sfSpecialistForVenueWorker(best?.category ?? 'restaurant') }
  }
  return { ...wp, sfResident: true }
}

/** Yaw that faces along the outward normal `(nx, nz)` (forward is `(sin yaw, -cos yaw)`). */
export function yawFacingOut(nx: number, nz: number): number {
  return Math.atan2(nx, -nz)
}

/**
 * Resolves a customer drop-off point off the asphalt carriageway onto a verified walkable sidewalk/curb.
 * Returns null if the underlying terrain tile is not loaded yet so the caller can retry once streamed.
 */
export function findSidewalkDropoff(
  land: DeliveryLand,
  xM: number,
  zM: number,
  perpX = 1,
  perpZ = 0,
): { x: number; z: number; snapped: boolean } | null {
  const cx = Math.round(xM * M)
  const cz = Math.round(zM * M)
  const g0 = land.ground_at(cx, cz)
  const m0 = land.top_at(cx, cz) & 15
  if (!Number.isFinite(g0) || g0 <= -200 || (g0 === 0 && m0 === 0)) return null

  const refY = g0
  if (isSidewalkGround(land, xM, zM, refY) && hasCurbBuffer(land, xM, zM, 0.5)) {
    return { x: Math.round(xM * 10) / 10, z: Math.round(zM * 10) / 10, snapped: false }
  }

  const pLen = Math.hypot(perpX, perpZ)
  const nx = pLen > 1e-4 ? perpX / pLen : 1
  const nz = pLen > 1e-4 ? perpZ / pLen : 0
  const tx = -nz, tz = nx

  let fallbackX: number | null = null
  let fallbackZ: number | null = null
  const tryPoint = (px: number, pz: number, stepDirX = 0, stepDirZ = 0): { x: number; z: number; snapped: boolean } | null => {
    if (!isSidewalkGround(land, px, pz, refY)) return null
    if (fallbackX === null) { fallbackX = px; fallbackZ = pz }
    if (hasCurbBuffer(land, px, pz, 0.6)) {
      // Step slightly deeper onto the sidewalk if still clear so customer stands comfortably off the curb lip
      const deeperX = px + stepDirX * 0.6
      const deeperZ = pz + stepDirZ * 0.6
      if ((stepDirX || stepDirZ) && isSidewalkGround(land, deeperX, deeperZ, refY) && hasCurbBuffer(land, deeperX, deeperZ, 0.6)) {
        return { x: Math.round(deeperX * 10) / 10, z: Math.round(deeperZ * 10) / 10, snapped: true }
      }
      return { x: Math.round(px * 10) / 10, z: Math.round(pz * 10) / 10, snapped: true }
    }
    return null
  }

  // 1. Step laterally away from the road centerline along perpendicular (with small along-street offsets if a driveway/pole blocks)
  for (const along of [0, 3.0, -3.0, 6.0, -6.0]) {
    for (let dist = 0.8; dist <= 16.0; dist += 0.6) {
      for (const side of [1, -1]) {
        const hit = tryPoint(xM + tx * along + nx * side * dist, zM + tz * along + nz * side * dist, nx * side, nz * side)
        if (hit) return hit
      }
    }
  }

  // 2. Radial fallback search up to 22 m for wide avenues / plazas / intersections
  for (let rad = 1.2; rad <= 22.0; rad += 1.0) {
    for (let a = 0; a < 16; a++) {
      const ang = (a * Math.PI * 2) / 16
      const dx = Math.cos(ang), dz = Math.sin(ang)
      const hit = tryPoint(xM + dx * rad, zM + dz * rad, dx, dz)
      if (hit) return hit
    }
  }

  if (fallbackX !== null && fallbackZ !== null) {
    return { x: Math.round(fallbackX * 10) / 10, z: Math.round(fallbackZ * 10) / 10, snapped: true }
  }
  return { x: Math.round(xM * 10) / 10, z: Math.round(zM * 10) / 10, snapped: false }
}

const MARKET_CATALOG: Record<ShoppingItem['category'], readonly { name: string; price: number; aisleNumber: number; aisleName: string; heavy?: boolean; fragile?: boolean }[]> = {
  produce: [
    { name: 'Organic Avocados', price: 5, aisleNumber: 1, aisleName: 'PRODUCE' },
    { name: 'Honeycrisp Apples', price: 4, aisleNumber: 1, aisleName: 'PRODUCE' },
    { name: 'Heirloom Tomatoes', price: 5, aisleNumber: 1, aisleName: 'PRODUCE' },
    { name: 'Baby Spinach Box', price: 4, aisleNumber: 1, aisleName: 'PRODUCE' },
  ],
  bakery: [
    { name: 'SF Sourdough Loaf', price: 7, aisleNumber: 2, aisleName: 'BAKERY', fragile: true },
    { name: 'Almond Croissants', price: 6, aisleNumber: 2, aisleName: 'BAKERY', fragile: true },
    { name: 'Everything Bagels', price: 5, aisleNumber: 2, aisleName: 'BAKERY' },
    { name: 'Blueberry Muffins', price: 6, aisleNumber: 2, aisleName: 'BAKERY', fragile: true },
  ],
  pantry: [
    { name: 'Colonel Crunch Cereal', price: 6, aisleNumber: 3, aisleName: 'CEREAL & PANTRY' },
    { name: 'Spicy Ramen 4-Pack', price: 8, aisleNumber: 3, aisleName: 'CEREAL & PANTRY' },
    { name: 'Olive Oil Bottle', price: 11, aisleNumber: 3, aisleName: 'CEREAL & PANTRY', fragile: true },
    { name: 'Espresso Roast Beans', price: 12, aisleNumber: 3, aisleName: 'CEREAL & PANTRY' },
  ],
  snacks: [
    { name: 'Kettle Chips Bag', price: 4, aisleNumber: 4, aisleName: 'SNACKS & DRINKS' },
    { name: 'Sparkling Water 12-Pack', price: 9, aisleNumber: 4, aisleName: 'SNACKS & DRINKS', heavy: true },
    { name: 'Dark Chocolate Bar', price: 5, aisleNumber: 4, aisleName: 'SNACKS & DRINKS' },
    { name: 'Crispy Tortilla Chips', price: 5, aisleNumber: 4, aisleName: 'SNACKS & DRINKS' },
  ],
  dairy: [
    { name: 'Pasture Eggs (Fragile)', price: 7, aisleNumber: 5, aisleName: 'DAIRY & COLD', fragile: true },
    { name: 'Oat Milk Half-Gal', price: 5, aisleNumber: 5, aisleName: 'DAIRY & COLD' },
    { name: 'Greek Yogurt Cup', price: 6, aisleNumber: 5, aisleName: 'DAIRY & COLD' },
    { name: 'Aged Cheddar Block', price: 8, aisleNumber: 5, aisleName: 'DAIRY & COLD' },
  ],
}

function buildMenuSpecs(category: string, rng: () => number, forceOpts?: { pizza?: boolean; soup?: boolean; supermarket?: boolean }): {
  items: DeliveryOrder['itemSpecs']
  shoppingList: ShoppingItem[]
} {
  if (forceOpts?.supermarket || isSupermarketCategory(category)) {
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]
    const chosen: { cat: ShoppingItem['category']; spec: (typeof MARKET_CATALOG)['produce'][number] }[] = [
      { cat: 'produce', spec: pick(MARKET_CATALOG.produce) },
      { cat: 'bakery', spec: pick(MARKET_CATALOG.bakery) },
      { cat: 'pantry', spec: pick(MARKET_CATALOG.pantry) },
      { cat: 'dairy', spec: pick(MARKET_CATALOG.dairy) },
    ]
    if (rng() > 0.45) {
      chosen[2] = { cat: 'snacks', spec: pick(MARKET_CATALOG.snacks) }
    }
    const shoppingList: ShoppingItem[] = chosen.map((c, idx) => ({
      id: `sh-${idx + 1}`,
      name: c.spec.name,
      price: c.spec.price,
      aisleNumber: c.spec.aisleNumber,
      aisleName: c.spec.aisleName,
      category: c.cat,
      collected: false,
      heavy: c.spec.heavy,
      fragile: c.spec.fragile,
    }))
    return {
      shoppingList,
      items: [
        { name: `${shoppingList[2].name} & Pantry Bag`, emoji: '🛒', kind: 'groceries_heavy', baseW: 2, baseH: 1, weight: 5, fragile: false, isLiquid: false, hot: false, cold: false },
        { name: `${shoppingList[3].name}, ${shoppingList[1].name}`, emoji: '🥚', kind: 'groceries_fragile', baseW: 1, baseH: 1, weight: 1, fragile: true, isLiquid: false, hot: false, cold: true },
      ],
    }
  }
  if (forceOpts?.pizza || category === 'pizza') {
    const out: DeliveryOrder['itemSpecs'] = [
      { name: 'XL Pepperoni Pizza', emoji: '🍕', kind: 'pizza', baseW: 2, baseH: 1, weight: 2, fragile: true, isLiquid: false, hot: true, cold: false },
    ]
    if (forceOpts?.soup || rng() > 0.45) {
      out.push({ name: 'Hot Marinara Soup Cup', emoji: '🍲', kind: 'soup', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: true, hot: true, cold: false })
    }
    return { items: out, shoppingList: [] }
  }
  if (forceOpts?.soup) {
    return {
      items: [
        { name: 'Spicy Tonkotsu Ramen', emoji: '🍜', kind: 'soup', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: true, hot: true, cold: false },
        { name: 'Crispy Gyoza Box', emoji: '🥟', kind: 'tacos', baseW: 1, baseH: 1, weight: 1, fragile: true, isLiquid: false, hot: true, cold: false },
      ],
      shoppingList: [],
    }
  }
  if (isCoffeeVenueCategory(category) || category === 'bakery') {
    return {
      items: [
        { name: 'Hot Oat Latte', emoji: '☕', kind: 'drink', baseW: 1, baseH: 1, weight: 1, fragile: false, isLiquid: true, hot: true, cold: false },
        { name: 'Almond Croissant Box', emoji: '🥐', kind: 'pastry', baseW: 1, baseH: 1, weight: 1, fragile: true, isLiquid: false, hot: false, cold: false },
      ],
      shoppingList: [],
    }
  }
  if (category === 'burger') {
    return {
      items: [
        { name: 'Double Smashburger Combo', emoji: '🍔', kind: 'burger', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: false, hot: true, cold: false },
        { name: 'Vanilla Milkshake', emoji: '🥤', kind: 'drink', baseW: 1, baseH: 1, weight: 1, fragile: false, isLiquid: true, hot: false, cold: true },
      ],
      shoppingList: [],
    }
  }
  if (category === 'ice_cream') {
    return {
      items: [
        { name: 'Artisan Gelato Pint', emoji: '🍨', kind: 'ice_cream', baseW: 1, baseH: 1, weight: 1, fragile: true, isLiquid: false, hot: false, cold: true },
      ],
      shoppingList: [],
    }
  }
  // Restaurant / Ramen / Sushi / Tacos mix
  const roll = rng()
  if (roll < 0.35) {
    return {
      items: [
        { name: 'Spicy Tonkotsu Ramen', emoji: '🍜', kind: 'soup', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: true, hot: true, cold: false },
        { name: 'Karaage Chicken Bowl', emoji: '🍗', kind: 'burger', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: false, hot: true, cold: false },
      ],
      shoppingList: [],
    }
  }
  if (roll < 0.68) {
    return {
      items: [
        { name: 'Super Carne Asada Burrito', emoji: '🌯', kind: 'tacos', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: false, hot: true, cold: false },
        { name: 'Horchata Cup', emoji: '🥤', kind: 'drink', baseW: 1, baseH: 1, weight: 1, fragile: false, isLiquid: true, hot: false, cold: true },
      ],
      shoppingList: [],
    }
  }
  return {
    items: [
      { name: 'Omakase Sushi Platter', emoji: '🍣', kind: 'sushi', baseW: 2, baseH: 1, weight: 1, fragile: true, isLiquid: false, hot: false, cold: true },
      { name: 'Miso Soup Cup', emoji: '🍲', kind: 'soup', baseW: 1, baseH: 1, weight: 1, fragile: false, isLiquid: true, hot: true, cold: false },
    ],
    shoppingList: [],
  }
}

export function createDeliveryEngine(opts: DeliveryEngineOptions): DeliveryController {
  const moneyWallet = opts.wallet ?? sharedWallet
  let profile = loadProfile(moneyWallet)
  const upgradesFor = (vehicleId: string): VehicleUpgrades => {
    const id = vehicleId && vehicleId !== '__proto__' && vehicleId !== 'constructor' && vehicleId !== 'prototype'
      ? vehicleId
      : DELIVERY_SCOOTER_ID
    if (!Object.hasOwn(profile.upgrades, id)) profile.upgrades[id] = defaultUpgrades()
    return profile.upgrades[id]
  }
  const vehicleIdOf = (thing: Thing | null): string | null => {
    if (!thing) return null
    if (thing.controls && thing.controls !== 'drive') return null
    return opts.vehicleModelOf?.(thing) || inferVehicleIdFromName(thing.name)
  }
  const cargo = new CargoBay(profile.activeVehicle, upgradesFor(profile.activeVehicle))
  const listeners = new Set<() => void>()
  let shift: ShiftState = { active: false, focus: 'citywide', startedAt: 0, endedAt: 0, completed: 0, earnings: 0, likes: 0 }
  let lastShiftSummary: ShiftSummary | null = null

  const emit = () => {
    profile.cash = moneyWallet.balance
    opts.phone.setStatusChip(shift.active ? `● $${profile.cash.toFixed(0)}` : `$${profile.cash.toFixed(0)}`)
    for (const fn of listeners) fn()
  }
  const unsubWallet = moneyWallet.subscribe((rec) => {
    if (profile.cash !== rec.balance) {
      profile.cash = rec.balance
      emit()
    }
  })

  /** DoorSmash notifications ONLY fire while the driver is signed into an active shift. */
  const notifyDriver = (n: PhoneNotification) => {
    if (!shift.active || !opts.engaged()) return
    opts.phone.notify(n)
  }

  let offers: DeliveryOrder[] = []
  let activeOrders: DeliveryOrder[] = []
  let routeStops: GpsStop[] = []
  const withdrawnPickups = new Map<string, GpsStop>()
  let lastReceipt: DeliveryReceipt | null = null
  let orderSeq = 1
  let offerSpawnTimer = 2.0
  let activeVehicleThing: Thing | null = null
  let doubleParked = false
  let wasRiding = false
  let lastStruck: Struck | null = opts.alive.struck[opts.alive.struck.length - 1] ?? null
  let playMs = (opts.clock ?? getActiveSimClock()).nowMs()
  let lastClockMs = playMs
  let lastFramePlayMs = playMs
  const syncPlayMs = (): number => {
    const clk = opts.clock ?? getActiveSimClock()
    const clkNow = clk.nowMs()
    if (opts.clock) {
      playMs = clkNow
      lastClockMs = clkNow
    } else if (clkNow > lastClockMs) {
      playMs += clkNow - lastClockMs
      lastClockMs = clkNow
    }
    return playMs
  }
  let shiftStartedPlayMs = 0
  let lastImpactAt = -1000
  /** The last crash that came as an event, of which the solver knows nothing: when, and how hard. */
  let lastEvent = { at: -1000, speed: 0 }
  let nearbyStore: StorePlaceMeta | null = null
  const HANGOUT_COOLDOWN_MS = 60_000
  const hangoutPaidThisShift = new Set<string>()
  const hangoutCooldownUntil = new Map<string, number>()
  const orderClocks = new Map<string, {
    offerExpiresPlayMs: number
    acceptedPlayMs: number
    pickedUpPlayMs: number
    deadlinePlayMs: number
    followUpAskedPlayMs: number
  }>()

  const syncWallClocks = (wallNow: number) => {
    if (shift.active) shift.startedAt = wallNow - Math.max(0, playMs - shiftStartedPlayMs)
    for (const o of offers) {
      const clk = orderClocks.get(o.id)
      if (clk) o.offerExpiresAt = wallNow + Math.max(0, clk.offerExpiresPlayMs - playMs)
    }
    for (const o of activeOrders) {
      const clk = orderClocks.get(o.id)
      if (clk && clk.deadlinePlayMs > 0) o.deadlineAt = wallNow + Math.max(0, clk.deadlinePlayMs - playMs)
    }
  }

  const orderRemainingSeconds = (orderId: string): number => {
    const clk = orderClocks.get(orderId)
    if (!clk || clk.deadlinePlayMs <= 0) return 0
    return Math.max(0, (clk.deadlinePlayMs - playMs) / 1000)
  }

  // World cues & 3D beacons/props
  let worldCue: { key: string; remove(): void; act(): void } | null = null
  const beaconPieces = new Map<string, Piece>()
  const hangoutPieces = new Map<string, Piece[]>()
  const folkBuf: Person[] = []
  let walkInRoleKey = ''
  const walkInSeedRoles = new Map<number, { sfSpecialist?: SfSpecialistSkin; sfResident?: true }>()
  const syncWalkInRoles = () => {
    if (!opts.walkIn) return
    const readyPlaces: StorePlaceMeta[] = []
    const seenIds = new Set<string>()
    const consider = (pl: StorePlaceMeta | null | undefined) => {
      if (!pl || seenIds.has(pl.id) || !opts.walkIn!.isWalkInReady(pl.id)) return
      seenIds.add(pl.id)
      readyPlaces.push(pl)
    }
    consider(opts.walkIn.currentPlace)
    for (const c of walkInCandidates) consider(c)
    for (const ord of activeOrders) consider(ord.store)
    readyPlaces.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const nextKey = `${opts.walkIn.builds}:${readyPlaces.map((pl) => pl.id).join('|')}`
    if (nextKey === walkInRoleKey) return
    walkInRoleKey = nextKey
    walkInSeedRoles.clear()
    for (const pl of readyPlaces) {
      const bp = opts.interiors.blueprintFor(pl, 2)
      for (const npc of bp.npcs) {
        walkInSeedRoles.set(npc.seed, sfRoleForInteriorNpc(npc, bp.category, bp.archetype))
      }
    }
  }

  // Local deterministic-friendly RNG
  let rngState = 0x2f6e2b1 ^ (Date.now() & 0xffff)
  const rand = () => {
    let s = rngState
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5
    rngState = s
    return (s >>> 0) / 4294967296
  }

  const sfx = (k: DeliverySfx) => playDeliverySfx(opts.sound(), k)

  // Build hangout list (real SF hubs + guaranteed local hangout when playing in procedural /city!)
  const hangouts: HangoutSpot[] = DEFAULT_SF_HANGOUTS.map((h) => ({ ...h }))
  let cityHangoutEnsured = false
  const ensureLocalHangout = () => {
    if (cityHangoutEnsured) return
    const p = opts.player()
    const nearest = hangouts.reduce((best, h) => Math.min(best, Math.hypot(h.x - p.x, h.z - p.z)), Infinity)
    if (nearest > 2500) {
      hangouts.push({
        id: 'hang-local-hub',
        name: 'Downtown Courier Corner',
        neighborhood: 'City Center',
        x: Math.round(p.x + 28),
        z: Math.round(p.z + 18),
        hotTip: HANGOUT_TIPS[0],
        surgeCategory: 'pizza',
        driverCount: 4,
        seed: 4199,
      })
    }
    cityHangoutEnsured = true
  }


  /** How near a store's front E reaches its door, metres from where the storefront stands. */
  const DOOR_REACH_M = 3.5
  /**
   * Whether E would take this store's door now: within reach, on its street side, and with the middle of the view on the
   * door (inside the storefront's width and a doorway's height of it, as the eye sees them, and looking in, not along).
   */
  const atDoor = (store: StorePlaceMeta, p: { x: number; z: number }): boolean => {
    const dx = store.x - p.x, dz = store.z - p.z
    if (Math.hypot(dx, dz) > DOOR_REACH_M) return false
    const nLen = Math.hypot(store.nx ?? 0, store.nz ?? 0)
    const nx = nLen > 0 ? store.nx! / nLen : 0, nz = nLen > 0 ? store.nz! / nLen : 0
    // Round the back or already in is not at the door.
    if (nLen > 0 && -(dx * nx + dz * nz) < -1) return false
    const v = opts.view?.()
    if (!v) return true
    const f = v.forward, ff = Math.hypot(f[0], f[2])
    if (ff < 0.2) return false // straight up or at the feet
    if (nLen > 0 && -(f[0] * nx + f[2] * nz) / ff < 0.35) return false
    const gy = opts.land.ground_at(Math.round(store.x * M), Math.round(store.z * M))
    const tx = store.x * M - v.eye[0], ty = gy + 11 - v.eye[1], tz = store.z * M - v.eye[2]
    const flat = Math.max(1, Math.hypot(tx, tz))
    const side = Math.acos(Math.max(-1, Math.min(1, (f[0] * tx + f[2] * tz) / (ff * flat))))
    const halfW = Math.max(1, Math.min(2.5, (store.widthM ?? 4) / 2)) * M
    if (side > Math.atan2(halfW, flat) + 0.12) return false
    const up = Math.abs(Math.atan2(f[1], ff) - Math.atan2(ty, flat))
    return up <= Math.atan2(16, flat) + 0.25
  }

  // A synthetic store sits where the player was when it was made, so its id carries its spot: two pickups from "the
  // same" synthetic chain in different places are different doors (#583).
  const fallbackStoresNear = (px: number, pz: number, browsing = false): StorePlaceMeta[] => [
    { id: 'syn-pizza', name: 'Tony\'s North Beach Slice', category: 'pizza', brandId: 'dominos', x: px + 65, z: pz - 55, widthM: 9.5, heightM: 9, address: '1540 Stockton St' },
    { id: 'syn-market', name: 'Whole Moods Market', category: 'supermarket', brandId: 'whole-foods', x: px - 85, z: pz - 40, widthM: 15, heightM: 12, address: '2001 Market St' },
    { id: 'syn-ramen', name: 'Fog City Ramen House', category: 'restaurant', brandId: null, x: px + 45, z: pz + 85, widthM: 8.5, heightM: 10, address: '712 Columbus Ave' },
    { id: 'syn-burger', name: 'In-N-About Burger', category: 'burger', brandId: 'in-n-out', x: px - 60, z: pz + 95, widthM: 10.5, heightM: 8, address: '333 Jefferson St' },
    { id: 'syn-coffee', name: 'Starbuxx Coffee', category: 'coffee', brandId: 'starbucks', x: px + 95, z: pz + 20, widthM: 7.5, heightM: 9, address: '555 California St' },
  ].map((s, shop) => {
    // In open country the nearest downtown branch is still a real address.
    const front = opts.townFront?.(browsing ? px : s.x, browsing ? pz : s.z, shop) ?? (browsing ? null : opts.townFront?.(0, 400, shop))
    const place = { ...s, ...front }
    place.id = `${s.id}:${place.x.toFixed(1)},${place.z.toFixed(1)}`
    return place
  })

  /** The pickup order this store serves: the same door exactly, so a neighbour never takes another store's order (#583). */
  const orderForStore = (place: StorePlaceMeta): DeliveryOrder | undefined => activeOrders.find((o) =>
    (o.status === 'accepted' || o.status === 'shopping' || o.status === 'waiting_delay') && o.store.id === place.id)

  const pickStoreNear = (px: number, pz: number, wantSupermarket?: boolean, wantPizza?: boolean): StorePlaceMeta => {
    const payload = opts.places()
    if (payload?.shops.length) {
      const candidates: { shop: RawShop; d: number }[] = []
      for (const s of payload.shops) {
        if (!hasStoreInterior(s.c)) continue
        if (wantSupermarket === true && !isSupermarketCategory(s.c)) continue
        if (wantSupermarket === false && isSupermarketCategory(s.c)) continue
        if (wantPizza && s.c !== 'pizza') continue
        const d = Math.hypot(s.x - px, s.z - pz)
        if (d >= 45 && d <= 1150) candidates.push({ shop: s, d })
      }
      if (candidates.length) {
        candidates.sort((a, b) => a.d - b.d)
        let filtered = candidates
        if (wantPizza) {
          const foodNamed = candidates.filter(({ shop }) => {
            const label = shop.fn || shop.n
            return Boolean(shop.br) || /\b(pizza|pizzeria|slice|pie|trattoria|napoletana|pizzetta|domino'?s|dominoes|pasta|italian|kitchen|bistro|cafe|deli|grill|house|bar|bakery|market|boys?|brothers|bros|corner|express|oven)\b/i.test(label)
          })
          if (foodNamed.length) filtered = foodNamed
        }
        const pool = filtered.slice(0, Math.min(28, filtered.length))
        const picked = pool[Math.floor(rand() * pool.length)]
        return rawShopToMeta(picked.shop, payload)
      }
    }
    const fb = fallbackStoresNear(px, pz)
    if (wantSupermarket) return fb[1]
    if (wantPizza) return fb[0]
    return fb[Math.floor(rand() * fb.length)]
  }

  const pickDropoffFrom = (sx: number, sz: number): DeliveryOrder['dropoff'] => {
    // 1. Prefer real building storefronts / entrances from SF places.json (stepped 1.4 m onto their front sidewalk!)
    const payload = opts.places()
    if (payload?.shops.length && rand() < 0.62) {
      const candidates: RawShop[] = []
      for (const s of payload.shops) {
        const d = Math.hypot(s.x - sx, s.z - sz)
        if (d >= 190 && d <= 760) candidates.push(s)
      }
      if (candidates.length) {
        const picked = candidates[Math.floor(rand() * candidates.length)]
        const rawNx = picked.nx ?? 0
        const rawNz = picked.nz ?? 0
        const nLen = Math.hypot(rawNx, rawNz)
        const nx = nLen > 1e-6 ? rawNx / nLen : 1
        const nz = nLen > 1e-6 ? rawNz / nLen : 0
        let tx = picked.x + nx * 1.45
        let tz = picked.z + nz * 1.45
        let curbVerified = false
        const verified = findSidewalkDropoff(opts.land, tx, tz, nx, nz)
        if (verified) {
          tx = verified.x
          tz = verified.z
          curbVerified = true
        }
        const formatStreetName = (raw: string): string => {
          const s = raw.trim()
          if (!s || s !== s.toUpperCase() || !/[A-Z]{3}/.test(s)) return s
          return s.split(/\s+/).map((w) => {
            if (/^(?:SF|US|NW|NE|SW|SE)$/.test(w)) return w
            if (/^\d+(?:ST|ND|RD|TH)$/.test(w)) return w.toLowerCase()
            return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
          }).join(' ')
        }
        const streetName = formatStreetName(picked.a || (opts.map()?.data ? snapToRoad(opts.map()!.data!, tx, tz, 80)?.street : '') || 'Columbus Ave')
        const address = /^\d/.test(streetName) ? streetName : `${100 + Math.floor(rand() * 2600)} ${streetName}`
        return {
          x: Math.round(tx * 10) / 10,
          z: Math.round(tz * 10) / 10,
          address,
          seed: Math.floor(rand() * 100_000),
          roadNx: nx,
          roadNz: nz,
          curbVerified,
        }
      }
    }

    // 2. Road-graph dropoff: snap to nearest street, then step OFF the road centerline onto the sidewalk!
    const angle = rand() * Math.PI * 2
    const dist = 210 + rand() * 580
    let tx = sx + Math.cos(angle) * dist
    let tz = sz + Math.sin(angle) * dist
    let address = `${100 + Math.floor(rand() * 2400)} Bay St`
    let roadNx = Math.cos(angle + Math.PI * 0.5)
    let roadNz = Math.sin(angle + Math.PI * 0.5)
    const mapData = opts.map()?.data
    if (mapData) {
      const snap = snapToRoad(mapData, tx, tz, 420)
      if (snap) {
        const ea = mapData.edgeA[snap.edge], eb = mapData.edgeB[snap.edge]
        const dx = mapData.nodes[eb * 2] - mapData.nodes[ea * 2]
        const dz = mapData.nodes[eb * 2 + 1] - mapData.nodes[ea * 2 + 1]
        const elen = Math.hypot(dx, dz) || 1
        const sign = rand() > 0.5 ? 1 : -1
        roadNx = (-dz / elen) * sign
        roadNz = (dx / elen) * sign
        const cls = (mapData.edgeFlags[snap.edge] >> 2) & 3
        // Offset laterally past the asphalt lanes onto the sidewalk (residential ~6 m, collector ~7.2 m, arterial ~8.8 m)
        const curbOffset = cls === 0 ? 6.0 : cls === 1 ? 7.2 : 8.8
        tx = snap.x + roadNx * curbOffset
        tz = snap.z + roadNz * curbOffset
        const streetRaw = snap.street || 'Columbus Ave'
        const prettyStreet = streetRaw === streetRaw.toUpperCase() && /[A-Z]{3}/.test(streetRaw)
          ? streetRaw.trim().split(/\s+/).map((w) => (/^(?:SF|US|NW|NE|SW|SE)$/.test(w) ? w : /^\d+(?:ST|ND|RD|TH)$/.test(w) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join(' ')
          : streetRaw
        address = `${100 + Math.floor(rand() * 2800)} ${prettyStreet}`
      }
    }
    let curbVerified = false
    const verified = findSidewalkDropoff(opts.land, tx, tz, roadNx, roadNz)
    if (verified) {
      tx = verified.x
      tz = verified.z
      curbVerified = true
    }
    return {
      x: Math.round(tx * 10) / 10,
      z: Math.round(tz * 10) / 10,
      address,
      seed: Math.floor(rand() * 100_000),
      roadNx,
      roadNz,
      curbVerified,
    }
  }

  const syncGpsFromStops = () => {
    const m = opts.map()
    if (!m) return
    if (!routeStops.length) {
      m.clearWaypoints()
      return
    }
    m.setWaypoints(routeStops, {
      onReorder: (next) => {
        routeStops = next.map((s) => ({ ...s }))
        emit()
      },
    })
  }

  const rebuildStopsForOrder = (order: DeliveryOrder) => {
    // Append pickup/shop stop then dropoff stop at the tail so user's existing stop order stays intact!
    const door = opts.walkIn?.shopWindows ? opts.walkIn.placementFor(order.store.id) : undefined
    const pickStop: GpsStop = {
      id: `stop:pick:${order.id}`,
      x: door?.doorX ?? order.store.x,
      z: door?.doorZ ?? order.store.z,
      name: `${order.isSupermarket ? 'Shop' : 'Pickup'}: ${order.store.name}`,
      subtitle: order.store.address || (order.isSupermarket ? 'Supermarket Checklist' : 'Restaurant Counter'),
      kind: order.isSupermarket ? 'shop' : 'pickup',
      orderId: order.id,
      accent: order.isSupermarket ? '#38bdf8' : '#ff4d3d',
    }
    const dropStop: GpsStop = {
      id: `stop:drop:${order.id}`,
      x: order.dropoff.x,
      z: order.dropoff.z,
      name: `Deliver: ${order.customerName}`,
      subtitle: order.dropoff.address,
      kind: 'dropoff',
      orderId: order.id,
      accent: '#10b981',
    }
    if (opts.walkIn?.isDoorRejected(order.store.id) || opts.walkIn?.isResurveying(order.store.id)) withdrawnPickups.set(order.id, pickStop)
    else routeStops.push(pickStop)
    routeStops.push(dropStop)
    syncGpsFromStops()
  }

  const removeStopsForOrder = (orderId: string, kind?: 'pickup' | 'dropoff') => {
    if (kind !== 'dropoff') withdrawnPickups.delete(orderId)
    routeStops = routeStops.filter((s) => {
      if (s.orderId !== orderId) return true
      if (!kind) return false
      if (kind === 'pickup') return s.kind !== 'pickup' && s.kind !== 'shop'
      return s.kind !== 'dropoff'
    })
    syncGpsFromStops()
  }

  const generateOffer = (gOpts?: { supermarket?: boolean; obnoxious?: boolean; pizza?: boolean; soup?: boolean },
    run?: { shop: StorePlaceMeta; greeting: string }): DeliveryOrder => {
    const p = opts.player()
    const wantMarket = gOpts?.supermarket ?? (gOpts?.pizza ? false : rand() < 0.24)
    const store = run?.shop ?? pickStoreNear(p.x, p.z, wantMarket, gOpts?.pizza)
    const dropoff = run ? { ...FINISH, curbVerified: true } : pickDropoffFrom(store.x, store.z)
    const distToStore = Math.hypot(store.x - p.x, store.z - p.z)
    const distTrip = Math.hypot(dropoff.x - store.x, dropoff.z - store.z)
    const totalDist = Math.round(distToStore + distTrip)
    const { items, shoppingList } = buildMenuSpecs(store.category, rand, gOpts)

    const traits: CustomerPersonality[] = ['chill', 'generous', 'obnoxious', 'picky', 'hangry', 'techbro']
    const customerTrait: CustomerPersonality = gOpts?.obnoxious ? 'obnoxious' : traits[Math.floor(rand() * traits.length)]
    const rRoll = rand()
    const restaurantTrait: RestaurantPersonality =
      gOpts?.obnoxious ? 'obnoxious' : (isSupermarketCategory(store.category) ? 'fast' : rRoll < 0.34 ? 'obnoxious' : rRoll < 0.65 ? 'busy' : 'fast')

    const tipMode: DeliveryOrder['tipMode'] =
      customerTrait === 'generous' ? 'both'
      : customerTrait === 'obnoxious' ? 'after'
      : rand() < 0.45 ? 'upfront' : 'after'
    const basePay = Math.round((4.5 + (totalDist / 1000) * 5.2 + (shoppingList.length ? 4.5 : 0)) * 100) / 100
    const upfrontTip = tipMode === 'upfront' || tipMode === 'both'
      ? Math.round((2 + rand() * (customerTrait === 'generous' ? 9 : 4.5)) * 100) / 100
      : 0

    const id = `ord-${orderSeq++}`
    const code = `#DS-${100 + ((orderSeq * 37) % 899)}`
    const customerName = CUSTOMER_NAMES[Math.floor(rand() * CUSTOMER_NAMES.length)]
    const delaySeconds = restaurantTrait === 'obnoxious' ? 14 : restaurantTrait === 'busy' ? 6 : 0
    const followUpText = (customerTrait === 'obnoxious' || customerTrait === 'picky' || customerTrait === 'hangry')
      ? OBNOXIOUS_FOLLOWUPS[Math.floor(rand() * OBNOXIOUS_FOLLOWUPS.length)]
      : CHILL_FOLLOWUPS[Math.floor(rand() * CHILL_FOLLOWUPS.length)]

    const simNow = syncPlayMs()
    const etaSeconds = Math.max(75, Math.round(totalDist / 7.2 + (shoppingList.length ? 45 : 22) + delaySeconds))

    const order: DeliveryOrder = {
      id,
      code,
      status: 'offered',
      isSupermarket: shoppingList.length > 0,
      store,
      restaurantTrait,
      delaySeconds,
      delayRemaining: delaySeconds,
      delayExtensions: 0,
      delayReason: DELAY_EXCUSES[Math.floor(rand() * DELAY_EXCUSES.length)],
      customerName,
      customerTrait,
      dropoff,
      itemSpecs: items,
      shoppingList,
      distanceM: totalDist,
      basePay,
      upfrontTip,
      tipMode,
      etaSeconds,
      acceptedAt: 0,
      pickedUpAt: 0,
      deadlineAt: 0,
      offerExpiresAt: simNow + 55_000,
      chat: [],
      unreadChat: 0,
      followUpSent: false,
      followUpText,
      followUpAskedAt: 0,
      repliedCount: 0,
      ignoredFollowUp: false,
      middleFingerSent: false,
      ateCustomerFood: false,
      doubleParkedPickup: false,
      doubleParkedDropoff: false,
      stylePoints: 0,
      styleNotes: [],
    }
    if (run) {
      // A regular with a standing order. No remote offer, random wait, or
      // global shift. The normal pickup and receipt paths own the transaction.
      order.code = '#NB'
      order.basePay = FARE
      order.tipMode = 'after'
      order.upfrontTip = order.delayRemaining = order.delaySeconds = 0
      order.etaSeconds = 90
      order.customerName = 'June'
      order.customerTrait = 'generous'
      order.restaurantTrait = 'fast'
      order.followUpText = run.greeting
      order.followUpSent = true
      order.chat.push({ id: 'june-' + id, from: 'customer', text: run.greeting, atMs: simNow })
      offers.push(order)
      return order
    }
    orderClocks.set(id, {
      offerExpiresPlayMs: playMs + 55_000,
      acceptedPlayMs: 0,
      pickedUpPlayMs: 0,
      deadlinePlayMs: 0,
      followUpAskedPlayMs: 0,
    })
    const prevOffers = [order, ...offers]
    offers = prevOffers.slice(0, MAX_OFFERS)
    for (let i = MAX_OFFERS; i < prevOffers.length; i++) orderClocks.delete(prevOffers[i].id)
    notifyDriver({
      appId: 'doorsmash',
      title: `New ${order.isSupermarket ? 'Shop & Deliver' : 'Order'} · $${(order.basePay + order.upfrontTip).toFixed(2)}${order.upfrontTip > 0 ? ` (+$${order.upfrontTip.toFixed(0)}\u00A0tip)` : ''}`,
      body: `${order.store.name} → ${order.dropoff.address}`,
      accent: order.isSupermarket ? '#38bdf8' : '#ff4d3d',
      sound: 'order',
    })
    emit()
    return order
  }

  const startShift = (sOpts?: { focus?: ShiftFocus }): boolean => {
    if (northBeach?.active) return false
    const focus = sOpts?.focus ?? shift.focus ?? 'citywide'
    if (shift.active) {
      if (shift.focus !== focus) { shift = { ...shift, focus }; emit() }
      return true
    }
    const startNow = syncPlayMs()
    shiftStartedPlayMs = startNow
    hangoutPaidThisShift.clear()
    shift = {
      active: true,
      focus,
      startedAt: startNow,
      endedAt: 0,
      completed: 0,
      earnings: 0,
      likes: 0,
    }
    lastShiftSummary = null
    offerSpawnTimer = 6.0
    sfx('tap')
    opts.hud.notice('DoorSmash shift started — now receiving offers!', 3000)
    // Queue an initial offer right away so the driver has immediate work on clock-in
    const initOpts = focus === 'supermarkets' ? { supermarket: true } : focus === 'restaurants' ? { supermarket: false } : undefined
    generateOffer(initOpts)
    emit()
    return true
  }

  const endShift = (): ShiftSummary | null => {
    if (!shift.active) return null
    const now = syncPlayMs()
    const summary: ShiftSummary = {
      focus: shift.focus,
      durationS: Math.max(1, Math.round((playMs - shiftStartedPlayMs) / 1000)),
      completed: shift.completed,
      earnings: Math.round(shift.earnings * 100) / 100,
      likes: shift.likes,
      endedAt: now,
    }
    shift = { ...shift, active: false, endedAt: now }
    lastShiftSummary = summary
    for (const o of offers) orderClocks.delete(o.id)
    offers = []
    hangoutPaidThisShift.clear()
    opts.phone.dismissNotification?.()
    if (activeOrders.length === 0) {
      routeStops = []
      withdrawnPickups.clear()
      syncGpsFromStops()
    }
    sfx('tap')
    opts.hud.notice('Signed off DoorSmash shift — notifications silenced', 2800)
    emit()
    return summary
  }

  const acceptOffer = (orderId: string): boolean => {
    const idx = offers.findIndex((o) => o.id === orderId)
    if (idx < 0 || activeOrders.length >= MAX_ACTIVE_ORDERS) return false
    const [order] = offers.splice(idx, 1)
    const now = syncPlayMs()
    order.status = order.isSupermarket ? 'shopping' : 'accepted'
    order.acceptedAt = now
    order.deadlineAt = now + order.etaSeconds * 1000
    const clk = orderClocks.get(order.id) ?? {
      offerExpiresPlayMs: playMs,
      acceptedPlayMs: 0,
      pickedUpPlayMs: 0,
      deadlinePlayMs: 0,
      followUpAskedPlayMs: 0,
    }
    clk.acceptedPlayMs = playMs
    clk.deadlinePlayMs = playMs + order.etaSeconds * 1000
    orderClocks.set(order.id, clk)
    order.chat.push({
      id: `msg-${now}-0`,
      from: 'system',
      text: `Accepted ${order.code} at ${order.store.name}. ${order.isSupermarket ? `Shop ${order.shoppingList.length} aisle items.` : 'Head to pickup counter.'}`,
      atMs: now,
    })
    activeOrders.push(order)
    rebuildStopsForOrder(order)
    sfx('tap')
    emit()
    return true
  }

  const declineOffer = (orderId: string) => {
    offers = offers.filter((o) => o.id !== orderId)
    orderClocks.delete(orderId)
    emit()
  }

  const cancelOrder = (orderId: string) => {
    const idx = activeOrders.findIndex((o) => o.id === orderId)
    if (idx < 0) return
    const [ord] = activeOrders.splice(idx, 1)
    if (northBeach?.orderId === orderId) northBeach.stop(false)
    ord.status = 'cancelled'
    orderClocks.delete(orderId)
    cargo.removeOrder(orderId)
    removeStopsForOrder(orderId)
    const b = beaconPieces.get(orderId)
    if (b) { b.destroy(); beaconPieces.delete(orderId) }
    opts.hud.notice(`Cancelled ${ord.store.name} order`, 2600)
    emit()
  }

  const reorderStop = (fromIndex: number, toIndex: number): boolean => {
    if (fromIndex < 0 || fromIndex >= routeStops.length || toIndex < 0 || toIndex >= routeStops.length || fromIndex === toIndex) return false
    const next = [...routeStops]
    const [moved] = next.splice(fromIndex, 1)
    next.splice(toIndex, 0, moved)
    routeStops = next
    syncGpsFromStops()
    sfx('tap')
    emit()
    return true
  }

  const checkParkingStyle = (forceDoublePark = false): { doubleParked: boolean; bonus: number } => {
    const v = activeVehicleThing ?? opts.alive.riding
    if (!v || !v.alive) { doubleParked = false; return { doubleParked: false, bonus: 0 } }
    const w = opts.alive.where(v)
    if (!w) return { doubleParked: false, bonus: 0 }
    const nearOrder = activeOrders.find((o) =>
      Math.hypot(o.store.x - w.at[0] / M, o.store.z - w.at[2] / M) < 55
      || Math.hypot(o.dropoff.x - w.at[0] / M, o.dropoff.z - w.at[2] / M) < 55
    )
    if (!nearOrder && !forceDoublePark) { doubleParked = false; return { doubleParked: false, bonus: 0 } }

    // Check if vehicle sits on asphalt (`mat === 6`) away from curb edge while a clear curb spot exists right next to it!
    const px = Math.round(w.at[0]), pz = Math.round(w.at[2])
    const onAsphalt = (opts.land.top_at(px, pz) & 15) === 6
    const rx = -w.front[2], rz = w.front[0]
    let distCurbR = 0, distCurbL = 0
    for (let d = 5; d <= 75; d += 5) {
      if (!distCurbR && (opts.land.top_at(Math.round(px + rx * d), Math.round(pz + rz * d)) & 15) !== 6) distCurbR = d
      if (!distCurbL && (opts.land.top_at(Math.round(px - rx * d), Math.round(pz - rz * d)) & 15) !== 6) distCurbL = d
    }
    // Parked out in the travel lane (>2.6 m from curb) while open curb exists right beside it = iconic SF double park!
    const curbOpen = (distCurbR >= 26 && distCurbR <= 70) || (distCurbL >= 26 && distCurbL <= 70)
    const isDouble = forceDoublePark || (onAsphalt && curbOpen)
    doubleParked = isDouble
    if (isDouble && nearOrder) {
      const atPickup = Math.hypot(nearOrder.store.x - w.at[0] / M, nearOrder.store.z - w.at[2] / M) < 55
      const already = atPickup ? nearOrder.doubleParkedPickup : nearOrder.doubleParkedDropoff
      if (!already) {
        if (atPickup) nearOrder.doubleParkedPickup = true
        else nearOrder.doubleParkedDropoff = true
        nearOrder.stylePoints += 180
        nearOrder.styleNotes.push('Double-parked beside open spot (+180 style)')
        profile.doubleParks++
        saveProfile(profile)
        opts.hud.notice('🚨 DOUBLE PARKED WITH OPEN SPOT RIGHT THERE! +180 STYLE · Hazards ON', 4200)
        sfx('likes')
        emit()
        return { doubleParked: true, bonus: 180 }
      }
    }
    return { doubleParked: isDouble, bonus: 0 }
  }

  const collectShoppingItem = (orderId: string, itemId: string): boolean => {
    const order = activeOrders.find((o) => o.id === orderId)
    if (!order || !order.isSupermarket) return false
    const item = order.shoppingList.find((i) => i.id === itemId)
    if (!item || item.collected) return false
    item.collected = true
    const done = order.shoppingList.filter((i) => i.collected).length
    const total = order.shoppingList.length
    if (done === total) {
      notifyDriver({
        appId: 'doorsmash',
        title: `Cart Complete (${done}/${total})`,
        body: `Head to Checkout (${actions.glyph('interact', 'keyboard')}) or exit to load your vehicle!`,
        accent: '#10b981',
        durationMs: 3600,
      })
      sfx('cash')
    } else {
      notifyDriver({
        appId: 'doorsmash',
        title: `Auto-Bought (${done}/${total})`,
        body: `${item.name} added to cart`,
        accent: '#38bdf8',
        durationMs: 2200,
      })
      sfx('scan')
    }
    syncInteriorTask(order)
    emit()
    return true
  }

  const collectOrder = (orderId: string): boolean => {
    const order = activeOrders.find((o) => o.id === orderId)
    if (!order || order.status === 'in_transit') return false
    if (order.isSupermarket && order.shoppingList.some((i) => !i.collected)) {
      opts.hud.notice('Finish your aisle checklist first!', 2400)
      return false
    }
    if (order.delayRemaining > 0.2) {
      opts.hud.notice(`${order.store.name}: "${order.delayReason}" (${Math.ceil(order.delayRemaining)}s)`, 2800)
      return false
    }
    order.status = 'in_transit'
    order.pickedUpAt = (opts.clock ?? getActiveSimClock()).nowMs()
    const clk = orderClocks.get(order.id)
    if (clk) clk.pickedUpPlayMs = playMs
    // Load physical CargoItems into the player's CargoBay (liquids start unsealed — player must seal them!)
    let idx = 0
    for (const sp of order.itemSpecs) {
      const ci: CargoItem = {
        id: `${order.id}-it-${idx++}`,
        orderId: order.id,
        orderLabel: order.code,
        name: sp.name,
        emoji: sp.emoji,
        kind: sp.kind,
        baseW: sp.baseW,
        baseH: sp.baseH,
        rotated: false,
        x: null,
        y: null,
        weight: sp.weight,
        fragile: sp.fragile,
        isLiquid: sp.isLiquid,
        sealed: !sp.isLiquid, // Liquids MUST be sealed by player or risk spilling!
        hot: sp.hot,
        cold: sp.cold,
        integrity: 100,
        temp: 100,
        eaten: 0,
        contaminated: false,
        verticalRuined: false,
        crushedBy: null,
        hazard: null,
      }
      cargo.addItem(ci, true)
    }
    removeStopsForOrder(order.id, 'pickup')
    const hasUnsealed = cargo.itemsForOrder(order.id).some((i) => i.isLiquid && !i.sealed)
    const hasLoose = cargo.itemsForOrder(order.id).some((i) => i.x === null)
    const warn = hasUnsealed ? 'Seal soup/drink lids in Cargo!' : hasLoose ? 'Cargo full — pack loose items!' : 'Follow GPS to drop-off'
    notifyDriver({
      appId: 'doorsmash',
      title: `Picked Up · ${order.store.name} (${order.code})`,
      body: warn,
      accent: hasUnsealed ? '#f59e0b' : '#10b981',
      durationMs: 3800,
    })
    sfx('cash')
    if (!opts.interiors.active && !opts.walkIn?.inside && getVehicleDef(profile.activeVehicle).cargoZone === 'trunk') {
      const p = opts.player()
      opts.sound()?.play(WORLD.carTrunk, { at: [p.x, p.y, p.z], force: 0.68, gain: 0.7, bus: BUS.impact })
    }
    if (opts.interiors.active) opts.interiors.updatePickup(undefined)
    opts.walkIn?.setTask(null)
    emit()
    return true
  }

  const syncInteriorTask = (order: DeliveryOrder) => {
    const shoppingTask: ActiveShoppingTask | undefined = order.isSupermarket ? {
      orderId: order.id,
      items: order.shoppingList.map((i) => ({ ...i })),
      onCollect: (itemId) => collectShoppingItem(order.id, itemId),
    } : undefined
    const pickupOrder = {
      orderId: order.id,
      label: `${order.store.name} (${order.code})`,
      ready: order.delayRemaining <= 0 && (!order.isSupermarket || order.shoppingList.every((i) => i.collected)),
      delayReason: order.delayReason,
      delayRemainingS: order.delayRemaining,
      onPickup: () => {
        if (collectOrder(order.id)) {
          if (opts.interiors.active) opts.interiors.exit()
          opts.phone.openPhone('doorsmash')
        }
      },
      onNudge: () => {
        if (order.restaurantTrait === 'obnoxious' && order.delayExtensions === 0) {
          order.delayExtensions = 1
          order.delayRemaining += 5
          order.delayReason = DELAY_EXCUSES[(order.delayExtensions + 2) % DELAY_EXCUSES.length]
          opts.hud.notice(`Staff: "${order.delayReason}" (+5s delay!)`, 3000)
        } else {
          order.delayRemaining = Math.max(0, order.delayRemaining - 2.5)
          opts.hud.notice(`Staff hurried up! ${Math.ceil(order.delayRemaining)}s left`, 2200)
        }
        syncInteriorTask(order)
        emit()
      },
    }
    if (opts.interiors.active) {
      if (shoppingTask) opts.interiors.updateShopping(shoppingTask)
      opts.interiors.updatePickup(pickupOrder)
    }
    if (opts.walkIn) {
      opts.walkIn.setTask({ placeId: order.store.id, pickupOrder, shopping: shoppingTask })
    }
  }

  const enterStore = (place?: StorePlaceMeta, returnPose?: { x: number; y: number; z: number; yaw: number }): boolean => {
    const target = place ?? nearbyStore
    if (!target) return false
    const p = opts.player()
    const matchingOrder = orderForStore(target)
    if (matchingOrder && matchingOrder.delayRemaining > 0) {
      matchingOrder.status = 'waiting_delay'
    }
    const queueCount = matchingOrder?.restaurantTrait === 'obnoxious' ? 4 : matchingOrder?.restaurantTrait === 'busy' ? 3 : 2
    opts.interiors.enter({
      place: target,
      returnPose: returnPose ?? { x: p.x, y: p.y, z: p.z, yaw: p.yaw },
      driverQueueCount: queueCount,
      onExit: () => {
        emit()
      },
    })
    if (matchingOrder) syncInteriorTask(matchingOrder)
    emit()
    return true
  }

  const deliverOrder = (orderId: string): DeliveryReceipt | null => {
    const idx = activeOrders.findIndex((o) => o.id === orderId)
    if (idx < 0) return null
    const order = activeOrders[idx]
    if (order.status !== 'in_transit') return null
    const featured = northBeach?.orderId === order.id ? northBeach : null
    if (featured) {
      if (!featured.atDoor() || cargo.itemsForOrder(order.id).length !== order.itemSpecs.length) return null
      order.stylePoints += featured.tip
    }
    activeOrders.splice(idx, 1)
    removeStopsForOrder(order.id)
    const b = beaconPieces.get(order.id)
    if (b) { b.destroy(); beaconPieces.delete(order.id) }

    const items = cargo.removeOrder(order.id)
    const avgIntegrity = items.length ? items.reduce((s, i) => s + i.integrity, 0) / items.length : 100
    const avgTemp = items.length ? items.reduce((s, i) => s + i.temp, 0) / items.length : 100
    const anyVertical = items.some((i) => i.verticalRuined)
    const anyContam = items.some((i) => i.contaminated)
    const anyEaten = order.ateCustomerFood || items.some((i) => i.eaten > 0)

    const now = syncPlayMs()
    const clk = orderClocks.get(order.id)
    const secEarly = clk && clk.deadlinePlayMs > 0
      ? (clk.deadlinePlayMs - playMs) / 1000
      : (order.deadlineAt - now) / 1000
    orderClocks.delete(order.id)
    const timeBonus = secEarly > 0 ? Math.round(Math.min(5.5, secEarly * 0.08) * 100) / 100 : 0
    const conditionScore = Math.max(0, Math.min(100, avgIntegrity * 0.78 + avgTemp * 0.22 - (anyVertical ? 30 : 0) - (anyContam ? 22 : 0) - (anyEaten ? 65 : 0)))
    const conditionBonus = conditionScore >= 85 ? Math.round(((conditionScore - 70) / 30) * 3.5 * 100) / 100 : 0
    const responsivenessBonus = order.repliedCount > 0 && !order.middleFingerSent ? 1.75 : 0
    const styleBonus = Math.round((order.stylePoints / 60) * 100) / 100

    let score = Math.round(
      conditionScore * 0.55
      + (secEarly >= 0 ? 25 : Math.max(0, 25 + secEarly * 0.4))
      + (order.repliedCount > 0 ? 12 : order.ignoredFollowUp && order.customerTrait === 'obnoxious' ? 2 : 8)
      + Math.min(15, order.stylePoints / 25)
    )
    if (order.middleFingerSent) score = Math.min(score, 8)
    if (anyEaten) score = Math.min(score, 12)
    score = Math.max(0, Math.min(100, score))

    // Tips: upfront tip stays (unless middle finger/eaten triggers chargeback!), post-delivery tip scales with score + driver rating!
    let tip = order.upfrontTip
    if (order.tipMode === 'after' || order.tipMode === 'both') {
      const ratingMult = 0.65 + (profile.stars / 5) * 0.65
      const traitMult = order.customerTrait === 'generous' ? 1.65 : order.customerTrait === 'obnoxious' ? 0.55 : 1.0
      const postTip = score >= 55 ? ((score - 40) / 60) * 7.5 * ratingMult * traitMult : 0
      tip += Math.round(postTip * 100) / 100
    }
    if (order.middleFingerSent || anyEaten) tip = 0
    tip = Math.round(tip * 100) / 100

    const totalPay = Math.round((order.basePay + timeBonus + conditionBonus + responsivenessBonus + styleBonus + tip) * 100) / 100
    const starsEarned = order.middleFingerSent || anyEaten
      ? 1.0
      : Math.max(1.0, Math.min(5.0, Math.round((1.5 + (score / 100) * 3.5) * 10) / 10))
    const likesEarned = order.middleFingerSent || anyEaten
      ? 0
      : Math.max(5, Math.round(score * 0.45 + (order.stylePoints > 0 ? 15 : 0) + (conditionScore >= 92 ? 12 : 0)))

    const flags: string[] = []
    if (anyEaten) flags.push('Driver ate customer food!')
    if (order.middleFingerSent) flags.push('Sent 🖕 in chat')
    if (anyVertical) flags.push('Vertical pizza (-score)')
    if (anyContam) flags.push('Soup spill soaked cargo')
    if (order.doubleParkedPickup || order.doubleParkedDropoff) flags.push('Double-park style bonus')
    if (secEarly > 15) flags.push('Fast delivery bonus')

    const review = order.middleFingerSent
      ? '"Driver flipped me off in the app?! Uninstalling immediately!!"'
      : anyEaten
      ? '"Half my food was MISSING and there were crumbs on the bag!!"'
      : anyVertical
      ? '"Why is my pizza folded into a calzone at the bottom of the box?!"'
      : anyContam
      ? '"Everything is soaked in ramen broth 😭"'
      : score >= 88
      ? `"Lightning fast & piping hot! +${likesEarned} 👍"`
      : score >= 68
      ? '"Solid SF delivery, thanks!"'
      : '"Took a while and a bit banged up."'

    const receipt: DeliveryReceipt = {
      orderId: order.id,
      storeName: order.store.name,
      customerName: order.customerName,
      basePay: order.basePay,
      timeBonus,
      conditionBonus,
      responsivenessBonus,
      styleBonus,
      tip,
      totalPay,
      starsEarned,
      likesEarned,
      score,
      review,
      flags,
      atMs: now,
    }

    order.status = 'delivered'
    if (featured) {
      const soup = items.some(i => i.isLiquid && i.integrity < 85)
      const damaged = items.some(i => !i.isLiquid && i.integrity < 85)
      featured.finish(anyEaten || order.middleFingerSent ? 'missing' : anyContam || soup ? 'soup' :
        anyVertical || damaged ? 'pizza' : secEarly < 0 || avgTemp < 70 ? 'late' : 'perfect', receipt)
    }
    profile.cash = moneyWallet.credit(totalPay)
    profile.stars = Math.round(((profile.stars * profile.ratingCount + starsEarned) / (profile.ratingCount + 1)) * 100) / 100
    profile.ratingCount++
    profile.likes += likesEarned
    profile.completed++
    if (shift.active) {
      shift = {
        ...shift,
        completed: shift.completed + 1,
        earnings: Math.round((shift.earnings + totalPay) * 100) / 100,
        likes: shift.likes + likesEarned,
      }
    }
    profile.recentReceipts = [receipt, ...profile.recentReceipts].slice(0, 12)
    lastReceipt = receipt
    saveProfile(profile)

    sfx(likesEarned > 0 ? 'likes' : 'finger')
    if (totalPay > 0) sfx('cash')
    if (!opts.interiors.active && !opts.walkIn?.inside && getVehicleDef(profile.activeVehicle).cargoZone === 'trunk') {
      const p = opts.player()
      opts.sound()?.play(WORLD.carTrunk, { at: [p.x, p.y, p.z], force: 0.68, gain: 0.7, bus: BUS.impact })
    }
    notifyDriver({
      appId: 'doorsmash',
      title: `Delivered! +$${totalPay.toFixed(2)} · ${starsEarned.toFixed(1)}★`,
      body: likesEarned > 0 ? `+${likesEarned} 👍 Likes from ${order.customerName}! ${review}` : review,
      accent: likesEarned > 0 ? '#10b981' : '#ef4444',
    })
    emit()
    return receipt
  }

  const replyToOrder = (orderId: string, text: string): boolean => {
    const order = activeOrders.find((o) => o.id === orderId)
    const clean = text.trim()
    if (!order || !clean) return false
    const now = syncPlayMs()
    order.chat.push({ id: `d-${now}`, from: 'driver', text: clean, atMs: now })
    order.unreadChat = 0
    order.repliedCount++
    sfx('tap')
    // Trigger quick customer acknowledgement
    const ack = order.customerTrait === 'obnoxious'
      ? 'Okay well HURRY UP pls'
      : order.customerTrait === 'generous'
      ? 'You\'re the best! Adding extra tip after 🙌'
      : 'Awesome, thanks!'
    order.chat.push({ id: `c-${now + 1}`, from: 'customer', text: ack, atMs: now + 500 })
    emit()
    return true
  }

  const sendMiddleFinger = (orderId: string): boolean => {
    const order = activeOrders.find((o) => o.id === orderId)
    if (!order) return false
    const now = syncPlayMs()
    order.middleFingerSent = true
    order.unreadChat = 0
    profile.middleFingersSent++
    saveProfile(profile)
    order.chat.push({ id: `mf-${now}`, from: 'driver', text: '🖕', atMs: now })
    order.chat.push({
      id: `mf-r-${now}`,
      from: 'customer',
      text: order.customerTrait === 'obnoxious'
        ? 'EXCUSE ME?!?! I AM SCREENCAPPING THIS FOR DOORSMASH SUPPORT!! 0 TIP!!'
        : 'Bro seriously?! What did I even do?? 😭',
      atMs: now + 200,
    })
    sfx('finger')
    opts.hud.notice(`Sent 🖕 to ${order.customerName} — tip nuked!`, 3200)
    emit()
    return true
  }

  const eatCargoItem = (itemId: string): boolean => {
    const item = cargo.getItem(itemId)
    if (!item) return false
    if (!cargo.eatItem(itemId)) return false
    const order = activeOrders.find((o) => o.id === item.orderId)
    profile.eatenCount++
    saveProfile(profile)
    sfx('eat')
    if (order) {
      order.ateCustomerFood = true
      const now = syncPlayMs()
      order.chat.push({
        id: `eat-${now}`,
        from: 'customer',
        text: item.eaten >= 1
          ? `WAIT DID YOU JUST EAT MY ENTIRE ${item.name.toUpperCase()}?!`
          : `Uh why does the bag weight alert say you're snacking on my ${item.name}?!`,
        atMs: now,
      })
      order.unreadChat++
      notifyDriver({
        appId: 'doorsmash',
        title: `${order.customerName} is furious!`,
        body: `You ate their ${item.name}! Send 🖕 or deliver the crumbs?`,
        accent: '#f59e0b',
      })
    }
    opts.hud.notice(`Munched ${item.name}! 😋`, 2400)
    emit()
    return true
  }

  const selectVehicle = (id: string): { ok: boolean; message: string } => {
    const cleanId = id.trim() || DELIVERY_SCOOTER_ID
    const def = getVehicleDef(cleanId)
    upgradesFor(cleanId)
    // While mounted in a drivable vehicle, never shrink/reconfigure the live CargoBay underneath the driver
    // (which would spill packed cargo into the loose tray); keep activeVehicle pinned to the ridden vehicle.
    const mountedId = vehicleIdOf(opts.alive.riding)
    if (!mountedId) {
      profile.activeVehicle = cleanId
      cargo.configure(cleanId, upgradesFor(cleanId))
      saveProfile(profile)
    }
    sfx('tap')
    emit()
    return { ok: true, message: `Selected ${def.name} for delivery upgrades` }
  }

  const buyLighting = (lightingId: LightingId, vehicleId?: string): { ok: boolean; message: string } => {
    const targetId = (vehicleId ?? profile.activeVehicle) || DELIVERY_SCOOTER_ID
    const def = getLightingDef(lightingId)
    const up = upgradesFor(targetId)
    if (up.lighting === lightingId) return { ok: true, message: 'Already installed' }
    if (!moneyWallet.debit(def.cost)) return { ok: false, message: `Need $${def.cost} (you have $${moneyWallet.balance.toFixed(0)})` }
    profile.cash = moneyWallet.balance
    up.lighting = lightingId
    saveProfile(profile)
    sfx('cash')
    emit()
    return { ok: true, message: `Installed ${def.name} on ${getVehicleDef(targetId).name}!` }
  }

  const buyUpgrade = (kind: keyof typeof PRACTICAL_UPGRADES, vehicleId?: string): { ok: boolean; message: string } => {
    const targetId = (vehicleId ?? profile.activeVehicle) || DELIVERY_SCOOTER_ID
    const spec = PRACTICAL_UPGRADES[kind]
    const up = upgradesFor(targetId)
    const cur = up[kind]
    if (cur >= spec.max) return { ok: false, message: 'Max level installed' }
    const cost = spec.costs[cur]
    if (!moneyWallet.debit(cost)) return { ok: false, message: `Need $${cost} (you have $${moneyWallet.balance.toFixed(0)})` }
    profile.cash = moneyWallet.balance
    up[kind] = cur + 1
    if (targetId === profile.activeVehicle) cargo.configure(targetId, up)
    saveProfile(profile)
    sfx('cash')
    emit()
    return { ok: true, message: `Upgraded ${spec.name} Lv.${up[kind]} on ${getVehicleDef(targetId).name}!` }
  }

  /** Summons the free Delivery Scooter cleanly to the nearest street curb (delegating to Valet when wired). */
  const spawnActiveVehicle = async (): Promise<Thing | null> => {
    if (opts.interiors.active) opts.interiors.exit()
    if (opts.summonScooter) {
      if (opts.alive.riding) {
        opts.hud.notice('Get out of your vehicle to summon the Delivery Scooter', 2600)
        return null
      }
      const thing = await opts.summonScooter()
      if (!thing || !thing.alive) return null
      activeVehicleThing = thing
      doubleParked = false
      profile.activeVehicle = DELIVERY_SCOOTER_ID
      cargo.configure(DELIVERY_SCOOTER_ID, upgradesFor(DELIVERY_SCOOTER_ID))
      saveProfile(profile)
      emit()
      return thing
    }
    const data = buildDeliveryScooter(upgradesFor(DELIVERY_SCOOTER_ID))
    const f0 = data.fine?.[0]
    if (f0 && f0.cells instanceof Uint16Array) opts.onVehiclePrebake?.(f0.cells, f0.size)

    const p = opts.player()
    const ox = Math.round(p.x * M), oz = Math.round(p.z * M)
    const isAsphalt = (x: number, z: number) => (opts.land.top_at(Math.round(x), Math.round(z)) & 15) === 6
    let spotX = ox + Math.round(Math.sin(p.yaw) * 45)
    let spotZ = oz - Math.round(Math.cos(p.yaw) * 45)
    let spotY = opts.land.ground_at(spotX, spotZ)
    let found = false
    for (let rad = 35; rad <= 320 && !found; rad += 20) {
      for (let i = 0; i < 16; i++) {
        const a = (i * Math.PI * 2) / 16
        const tx = Math.round(ox + Math.cos(a) * rad)
        const tz = Math.round(oz + Math.sin(a) * rad)
        if (!isAsphalt(tx, tz)) continue
        const g = opts.land.ground_at(tx, tz)
        if (opts.land.feet_at(tx, tz) - g > 12) continue
        spotX = tx; spotZ = tz; spotY = g; found = true
        break
      }
    }
    if (activeVehicleThing && activeVehicleThing.alive && opts.alive.riding !== activeVehicleThing) {
      opts.alive.vanish(activeVehicleThing)
    }
    const low: [number, number, number] = [
      Math.round(spotX - data.size[0] / 2),
      spotY + 3,
      Math.round(spotZ - data.size[2] / 2),
    ]
    const thing = await opts.alive.spawn({ ...data, low })
    if (!thing.alive) {
      opts.hud.notice('Could not summon delivery scooter right here', 2800)
      return null
    }
    if (opts.alive.riding && opts.alive.riding !== thing) opts.alive.mount(null)
    activeVehicleThing = thing
    doubleParked = false
    profile.activeVehicle = DELIVERY_SCOOTER_ID
    cargo.configure(DELIVERY_SCOOTER_ID, upgradesFor(DELIVERY_SCOOTER_ID))
    const yawQ = -p.yaw + Math.PI * 0.5
    const q: [number, number, number, number] = [0, Math.sin(yawQ * 0.5), 0, Math.cos(yawQ * 0.5)]
    const at = opts.alive.where(thing)
    const comY = at ? at.at[1] - low[1] : data.size[1] * 0.45
    opts.alive.place(thing, [spotX, spotY + comY + 1, spotZ], q)
    opts.hud.notice(`${data.name} delivered to the curb! Press ${actions.glyph('vehicle', 'keyboard')} to ride`, 3800)
    sfx('cash')
    emit()
    return thing
  }

  const interactHangout = (spotId?: string): { likes: number; tip: string } | null => {
    ensureLocalHangout()
    const p = opts.player()
    const spot = spotId
      ? hangouts.find((h) => h.id === spotId)
      : hangouts.find((h) => Math.hypot(h.x - p.x, h.z - p.z) < 28)
    if (!spot) return null
    if (shift.active && hangoutPaidThisShift.has(spot.id)) {
      opts.hud.notice(`Already caught up with couriers at ${spot.name} this shift.`, 2600)
      return null
    }
    const readyAt = hangoutCooldownUntil.get(spot.id) ?? -Infinity
    if (playMs < readyAt) {
      const waitS = Math.max(1, Math.ceil((readyAt - playMs) / 1000))
      opts.hud.notice(`Couriers at ${spot.name} are between runs — check back in ${waitS}s.`, 2600)
      return null
    }
    if (shift.active) hangoutPaidThisShift.add(spot.id)
    hangoutCooldownUntil.set(spot.id, playMs + HANGOUT_COOLDOWN_MS)
    const bonusLikes = 14 + Math.floor(rand() * 12)
    profile.likes += bonusLikes
    saveProfile(profile)
    const tip = HANGOUT_TIPS[Math.floor(rand() * HANGOUT_TIPS.length)]
    sfx('likes')
    opts.hud.notice(`👍 +${bonusLikes} Likes with fellow couriers! "${tip}"`, 4800)
    emit()
    return { likes: bonusLikes, tip }
  }

  // Listen for street crash events as a secondary impact source (filtered strictly to the ridden vehicle via `ridden`/`thingId`, #411)
  const onCrashEvent = (ev: Event) => {
    const riding = opts.alive.riding
    if (!riding || !cargo.items.length || northBeach?.arriving) return
    const det = (ev as CustomEvent<{ speed?: number; force?: number; at?: readonly [number, number, number]; ridden?: boolean; thingId?: number }>).detail
    if (!det) return
    if (det.ridden === false) return
    if (typeof det.thingId === 'number' && det.thingId !== riding.id) return
    if (det.ridden !== true && det.thingId !== riding.id) return
    const speedCells = typeof det.speed === 'number' && Number.isFinite(det.speed) ? det.speed : 0
    if (speedCells < 14) return
    if (playMs - lastImpactAt < 350) return
    lastImpactAt = playMs
    lastEvent = { at: playMs, speed: speedCells }
    const report = cargo.applyImpact({ localFwd: 0.9, localRight: (rand() - 0.5) * 0.6, localUp: 0, speedCells })
    handleImpactReport(report)
  }
  if (typeof window !== 'undefined') window.addEventListener('voxelwright:crash', onCrashEvent)

  const handleImpactReport = (report: CargoImpactReport | null) => {
    if (!report || report.totalDamage <= 0) return
    sfx(report.spilledIds.length ? 'spill' : 'thud')
    const spillNote = report.contaminatedIds.length
      ? ` · SOUP SPILLED onto ${report.contaminatedIds.length} other item(s)!`
      : report.spilledIds.length
      ? ' · Liquid spilled!'
      : ''
    if (northBeach?.orderId) northBeach.impact(report.totalDamage, report.spilledIds.length > 0)
    else opts.hud.notice(`💥 ${report.zone.toUpperCase()} impact damaged cargo (-${report.totalDamage}%)${spillNote}`, 3800)
    // Alert any customer whose food dropped below 55%
    for (const d of report.damagedItems) {
      if (d.integrity >= 55) continue
      const ci = cargo.getItem(d.id)
      const ord = ci ? activeOrders.find((o) => o.id === ci.orderId) : undefined
      if (ord && ord.chat.length < 6) {
        const impNow = syncPlayMs()
        ord.chat.push({ id: `imp-${impNow}`, from: 'customer', text: 'Did you just crash?! Please tell me my food survived 😭', atMs: impNow })
        ord.unreadChat++
      }
    }
    emit()
  }

  let cueKeys: (() => void) | null = null
  const clearWorldCue = () => {
    worldCue?.remove()
    worldCue = null
    cueKeys?.()
    cueKeys = null
  }

  // Doorway walk-in (#583): the player's own recent on-foot positions, so entry reads real motion and a jump from the
  // map or a teleport (no walked path) never counts as walking through a door.
  const doorTrail: { x: number; z: number; y: number; t: number }[] = []
  const DOOR_TRAIL_S = 1.2
  const DOOR_VEL_WINDOW_S = 0.3
  let doorClock = 0
  /** A store just walked out of stays shut to the walk-in until the player has stepped clear of its door. */
  let doorLeftPlace: StorePlaceMeta | null = null

  // A separate room on a mixed wall still needs a street-side pickup,
  // walk-in trigger and return pose at the same point as the GPS stop.
  const streetDoor = (store: StorePlaceMeta): StorePlaceMeta => {
    const fit = opts.walkIn?.shopWindows && opts.walkIn.placementFor(store.id)
    return fit && fit.sharedFront ? { ...store, x: fit.doorX, z: fit.doorZ, nx: fit.nx, nz: fit.nz, widthM: fit.widthM } : store
  }

  const entranceCueKey = (store: StorePlaceMeta, glyph: string, ground: number) =>
    `enter:${store.id}:${glyph}:${store.x}:${ground}:${store.z}:${store.nx}:${store.nz}:${store.widthM}`

  const doorCandidates = (px: number, pz: number): StorePlaceMeta[] => {
    const out: StorePlaceMeta[] = []
    const seen = new Set<string>()
    for (const o of activeOrders) {
      if (o.status === 'in_transit') continue
      const store = streetDoor(o.store)
      if (Math.abs(store.x - px) > 4 || Math.abs(store.z - pz) > 4) continue
      if (!seen.has(store.id)) { seen.add(store.id); out.push(store) }
    }
    for (const candidate of walkInCandidates) {
      const store = streetDoor(candidate)
      if (Math.abs(store.x - px) <= 4 && Math.abs(store.z - pz) <= 4 && !seen.has(store.id)) out.push(store)
    }
    return out
  }

  /** Where the walker comes back out: the last spot they actually stood on outside the door, facing out of it. */
  const doorReturnPose = (store: StorePlaceMeta, e: DoorwayEntry, feetY: number) => {
    const yaw = yawFacingOut(e.nx, e.nz)
    for (let i = doorTrail.length - 1; i >= 0; i--) {
      const s = doorTrail[i]
      const out = (s.x - store.x) * e.nx + (s.z - store.z) * e.nz
      const lat = (s.x - store.x) * -e.nz + (s.z - store.z) * e.nx
      if (out >= 1.1 && out <= 3.5 && Math.abs(lat) <= 2.5) return { x: s.x, y: s.y, z: s.z, yaw }
    }
    // Too short a path (a slow, close approach): a step out of the door along the normal, on its ground.
    const x = store.x + e.nx * 1.4, z = store.z + e.nz * 1.4
    const g = opts.land.feet_at(Math.round(x * M), Math.round(z * M)) / M
    const y = Number.isFinite(g) && Math.abs(g - feetY) < 1.2 ? g : feetY
    return { x, y, z, yaw }
  }

  const stepDoorway = (p: ReturnType<typeof opts.player>, dt: number, ridingNow: boolean) => {
    doorClock += dt
    const inside = opts.interiors.active || !!opts.walkIn?.inside
    const blocked = inside || ridingNow || p.driving || !p.onFoot || !!opts.map()?.open
      || (typeof document !== 'undefined' && !!document.documentElement?.classList?.contains('drawer'))
    const last = doorTrail[doorTrail.length - 1]
    // A jump of more than a sprint's frame is a teleport, the map's arrival or a respawn: forget the path walked so far.
    if (blocked || !Number.isFinite(p.x) || !Number.isFinite(p.z) || (last && (Math.hypot(p.x - last.x, p.z - last.z) > 2 || Math.abs(p.y - last.y) > 1.5))) {
      doorTrail.length = 0
    }
    if (blocked) return
    doorTrail.push({ x: p.x, z: p.z, y: p.y, t: doorClock })
    while (doorTrail.length && doorClock - doorTrail[0].t > DOOR_TRAIL_S) doorTrail.shift()
    if (doorLeftPlace && Math.hypot(p.x - doorLeftPlace.x, p.z - doorLeftPlace.z) > 2.6) doorLeftPlace = null
    // Velocity from where the feet really were a few tenths of a second ago; a path shorter than that is no walk yet.
    let from = -1
    for (let i = doorTrail.length - 1; i >= 0; i--) {
      if (doorClock - doorTrail[i].t >= DOOR_VEL_WINDOW_S) { from = i; break }
    }
    if (from < 0) return
    const span = doorClock - doorTrail[from].t
    if (span <= 0) return
    const vx = (p.x - doorTrail[from].x) / span, vz = (p.z - doorTrail[from].z) / span
    const standY = opts.land.feet_at(Math.round(p.x * M), Math.round(p.z * M)) / M
    let best: { store: StorePlaceMeta; entry: DoorwayEntry; score: number } | null = null
    for (const store of doorCandidates(p.x, p.z)) {
      if (doorLeftPlace && doorLeftPlace.id === store.id) continue
      const frontGroundY = opts.land.ground_at(Math.round(store.x * M), Math.round(store.z * M)) / M
      const entry = doorwayWalkIn(store, { x: p.x, z: p.z, feetY: p.y, vx, vz, standY, frontGroundY })
      if (!entry) continue
      // The door walked into is the one squarest ahead, never the one with the order on it.
      const score = Math.abs(entry.lateral) + Math.max(0, entry.out)
      if (!best || score < best.score) best = { store, entry, score }
    }
    if (!best) return
    const store = best.store
    const walkIn = opts.walkIn
    if (walkIn && !walkIn.needsSeparateRoom(store)) {
      // Streamer owns the opening. A pending terrain tile or a busy furniture slot must
      // never turn a physical doorway into a teleport.
      return
    }
    const ret = doorReturnPose(store, best.entry, p.y)
    doorTrail.length = 0
    doorLeftPlace = store
    enterStore(store, ret)
  }

  // Frame loop: offer dispatch, restaurant delays, customer texts, cargo physics, impacts, beacons, and world cues!
  let scannedX = Infinity, scannedZ = Infinity
  let scannedPlaces: PlacesPayload | null = null
  let shopGrid: ShopSpatialGrid | null = null
  let walkInCandidates: StorePlaceMeta[] = []
  // Window-only businesses must never become delivery or entry targets.
  let frontages: StorePlaceMeta[] = []
  const activeDropIds = new Set<string>()
  let walkInSyncedOrderId = ''

  const northBeach = opts.northBeach ? createNorthBeach(opts, opts.northBeach, {
    available: () => !shift.active && !activeOrders.length,
    arrived() { lastStruck = opts.alive.struck.at(-1) ?? null },
    pickup(shop, greeting) {
      const model = vehicleIdOf(opts.alive.riding)
      if (model && model !== profile.activeVehicle) {
        profile.activeVehicle = model
        cargo.configure(model, upgradesFor(model))
      }
      const order = generateOffer({ pizza: true, soup: true }, { shop, greeting })
      if (!acceptOffer(order.id)) { declineOffer(order.id); return null }
      if (!collectOrder(order.id)) { cancelOrder(order.id); return null }
      return order
    },
    cancel: cancelOrder,
    deliver: deliverOrder,
    changed: emit,
  }) : null

  const frame = (dt: number, seconds: number) => {
    if (!opts.engaged()) { clearWorldCue(); return }
    ensureLocalHangout()
    const activeClk = getActiveSimClock()
    const clkNow = (opts.clock ?? activeClk).nowMs()
    const stepDt = Math.max(0, Math.min(0.1, Number.isFinite(dt) ? dt : 0))
    if (opts.clock) {
      playMs = clkNow
      lastClockMs = clkNow
    } else if (clkNow > lastClockMs) {
      playMs += clkNow - lastClockMs
      lastClockMs = clkNow
    } else if (!activeClk.paused) {
      playMs += stepDt * activeClk.rate * 1000
    }
    const simDt = Math.max(0, Math.min(0.1, (playMs - lastFramePlayMs) / 1000))
    lastFramePlayMs = playMs
    const now = playMs
    const p = opts.player()

    // Include tenants around every room we may fit (52 m search radius + 52 m lot neighbours).
    // Door interaction and streaming share this list, including when browsing off shift.
    const payload = opts.places()
    if (payload !== scannedPlaces || Math.hypot(p.x - scannedX, p.z - scannedZ) >= 4) {
      scannedX = p.x
      scannedZ = p.z
      if (payload !== scannedPlaces) {
        scannedPlaces = payload
        shopGrid = payload?.shops.length ? buildShopSpatialGrid(payload) : null
      }
      if (shopGrid) {
        const wantWindows = !!opts.walkIn?.shopWindows
        shopGrid.query(p.x, p.z, 110, wantWindows, walkInCandidates, wantWindows ? frontages : null)
        if (!wantWindows) frontages.length = 0
      } else {
        walkInCandidates.length = 0
        frontages.length = 0
        if (opts.townFront) {
          walkInCandidates = fallbackStoresNear(p.x, p.z, true).filter(place => place.lot)
        }
      }
    }

    // 1. Auto-dispatch new offers periodically ONLY while signed into an active shift!
    if (shift.active) {
      const keptOffers: DeliveryOrder[] = []
      for (const o of offers) {
        const clk = orderClocks.get(o.id)
        if ((clk?.offerExpiresPlayMs ?? 0) > playMs) keptOffers.push(o)
        else orderClocks.delete(o.id)
      }
      offers = keptOffers
      offerSpawnTimer -= simDt
      if (offerSpawnTimer <= 0 && offers.length < 3) {
        const focusOpts = shift.focus === 'supermarkets' ? { supermarket: true } : shift.focus === 'restaurants' ? { supermarket: false } : undefined
        generateOffer(focusOpts)
        offerSpawnTimer = 14 + rand() * 12
      }
    } else if (offers.length) {
      for (const o of offers) orderClocks.delete(o.id)
      offers = []
    }

    // 2. Step active orders: live sidewalk curb-verification once terrain tiles stream in, delay countdowns & follow-up texts!
    let changed = false
    let stopsMoved = false
    for (const ord of activeOrders) {
      // Once near the dropoff (tiles loaded), verify the customer stands on a real sidewalk — NEVER in the middle of the road!
      if (!ord.dropoff.curbVerified && Math.hypot(ord.dropoff.x - p.x, ord.dropoff.z - p.z) < 165) {
        const verified = findSidewalkDropoff(opts.land, ord.dropoff.x, ord.dropoff.z, ord.dropoff.roadNx ?? 1, ord.dropoff.roadNz ?? 0)
        if (verified) {
          const movedM = Math.hypot(verified.x - ord.dropoff.x, verified.z - ord.dropoff.z)
          ord.dropoff.x = verified.x
          ord.dropoff.z = verified.z
          ord.dropoff.curbVerified = true
          const existingBeacon = beaconPieces.get(ord.id)
          if (existingBeacon) {
            const gy = opts.land.ground_at(Math.round(verified.x * M), Math.round(verified.z * M))
            existingBeacon.pos = [verified.x * M, gy, verified.z * M]
          }
          if (movedM > 1.5) {
            for (const st of routeStops) {
              if (st.orderId === ord.id && st.kind === 'dropoff') {
                st.x = verified.x
                st.z = verified.z
                stopsMoved = true
              }
            }
          }
        }
      }
      if ((ord.status === 'accepted' || ord.status === 'waiting_delay') && ord.delayRemaining > 0) {
        const nearStore = opts.interiors.active
          ? opts.interiors.currentPlace?.id === ord.store.id
          : Math.hypot(ord.store.x - p.x, ord.store.z - p.z) < 28
        if (nearStore) {
          ord.delayRemaining = Math.max(0, ord.delayRemaining - simDt)
          if (ord.delayRemaining <= 0) {
            ord.status = 'accepted'
            opts.hud.notice(`${ord.store.name}: Order ${ord.code} is finally ready!`, 3200)
            sfx('order')
            changed = true
          }
          if (opts.interiors.active || opts.walkIn?.currentPlace?.id === ord.store.id) syncInteriorTask(ord)
        }
      }
      const clk = orderClocks.get(ord.id)
      if (ord.status === 'in_transit' && !ord.followUpSent && clk && playMs - clk.pickedUpPlayMs > 7500) {
        ord.followUpSent = true
        ord.followUpAskedAt = now
        clk.followUpAskedPlayMs = playMs
        ord.chat.push({ id: `fu-${now}`, from: 'customer', text: ord.followUpText, atMs: now })
        ord.unreadChat++
        notifyDriver({
          appId: 'doorsmash',
          title: `Message from ${ord.customerName}`,
          body: ord.followUpText,
          accent: ord.customerTrait === 'obnoxious' ? '#f59e0b' : '#38bdf8',
          sound: 'chat',
        })
        changed = true
      }
      if (ord.followUpSent && !ord.ignoredFollowUp && ord.repliedCount === 0 && clk && playMs - clk.followUpAskedPlayMs > 22_000) {
        ord.ignoredFollowUp = true
        if (ord.customerTrait === 'obnoxious' || ord.customerTrait === 'hangry') {
          ord.chat.push({ id: `ign-${now}`, from: 'customer', text: 'HELLO??? Are you ignoring me?!', atMs: now })
          ord.unreadChat++
          changed = true
        }
      }
    }
    syncWallClocks(now)
    if (stopsMoved) syncGpsFromStops()

    // 3. Detect vehicle mount/switch -> auto-sync delivery cargo bay & upgrades to the ridden vehicle!
    const ridingNow = !!opts.alive.riding
    const mountedThisFrame = ridingNow && !wasRiding
    if (ridingNow && opts.alive.riding) {
      doubleParked = false
      activeVehicleThing = opts.alive.riding
      const mountedId = vehicleIdOf(opts.alive.riding)
      if (mountedId && mountedId !== profile.activeVehicle) {
        profile.activeVehicle = mountedId
        cargo.configure(mountedId, upgradesFor(mountedId))
        changed = true
      }
    } else if (wasRiding && !ridingNow) {
      checkParkingStyle()
    }
    wasRiding = ridingNow

    // 4. Step CargoBay continuous physics + check real vehicle collision impacts from alive.struck!
    // A run picked up across town must never inherit a skid or a strike
    // from before the food was loaded. Cooling still runs during placement.
    const arriving = northBeach?.arriving
    const tel = arriving ? null : opts.alive.telemetry
    const stepRes = cargo.step(stepDt, {
      moving: ridingNow && (tel?.kmh ?? 0) > 2,
      kmh: tel?.kmh ?? 0,
      slip: tel?.slip ?? 0,
      drifting: tel?.drifting ?? false,
    })
    if (stepRes.spilled.length) {
      sfx('spill')
      opts.hud.notice('💦 Unsealed liquid spilled into adjacent cargo!', 3400)
      changed = true
    }

    const struck = opts.alive.struck
    if (!struck.length) {
      lastStruck = null
    } else if (mountedThisFrame || arriving) {
      lastStruck = struck[struck.length - 1]
    } else {
      const idx = lastStruck ? struck.lastIndexOf(lastStruck) : -1
      if (ridingNow && opts.alive.riding && cargo.items.length && idx + 1 < struck.length) {
        const rThing = opts.alive.riding
        const w = opts.alive.where(rThing)
        for (let i = idx + 1; i < struck.length; i++) {
          const s = struck[i]
          if (s.a !== rThing.id && s.b !== rThing.id) continue
          // Normal suspension travel reaches the box from below, even
          // when it was the front corner that touched down first.
          const road = !!(s.flags & STRUCK_ROAD_LOAD), tune = opts.alive.tune
          // A crash shakes the food by what it took of the car (#2017). The core says which are more of the same one. By how
          // fast two close nobody does, nor does an old server (it tells no `way`), so there, and on the road, what comes
          // soon after is let go. So is what the solver makes of a car that the street already stopped this one with.
          const told = !road && tune.crashFeel >= 0.5 && s.way.some((v) => v !== 0), speedCells = road ? s.speed : crashOn(s, rThing.id, tune)
          if (speedCells < 18 || (!told && playMs - lastImpactAt < 350)) continue
          if (playMs - lastEvent.at < 350 && speedCells <= lastEvent.speed) continue
          lastImpactAt = playMs
          let localFwd = 0.6, localRight = 0, localUp = 0
          if (w) {
            const dx = s.at[0] - w.at[0], dy = s.at[1] - w.at[1], dz = s.at[2] - w.at[2]
            const fx = w.front[0], fz = w.front[2]
            const rx = -fz, rz = fx
            localFwd = (dx * fx + dz * fz) / Math.max(4, rThing.size[0] * 0.5)
            localRight = (dx * rx + dz * rz) / Math.max(4, rThing.size[2] * 0.5)
            localUp = dy / Math.max(4, rThing.size[1] * 0.5)
          }
          handleImpactReport(cargo.applyImpact(road
            ? { localFwd: 0, localRight: 0, localUp: -1, speedCells }
            : { localFwd, localRight, localUp, speedCells }))
          changed = true
        }
      }
      lastStruck = struck[struck.length - 1]
    }

    northBeach?.frame(stepDt)

    // 5. Manage 3D dropoff beacons & hangout parked mopeds outside
    if (activeOrders.length || beaconPieces.size) {
      activeDropIds.clear()
      for (const ord of activeOrders) {
        if (ord.status !== 'in_transit') continue
        activeDropIds.add(ord.id)
        if (!beaconPieces.has(ord.id)) {
          const pc = opts.pieces.add(dropoffBeaconBorn(), true)
          const gy = opts.land.ground_at(Math.round(ord.dropoff.x * M), Math.round(ord.dropoff.z * M))
          pc.pos = [ord.dropoff.x * M, gy, ord.dropoff.z * M]
          pc.rot = [0, 0, 0, 1]
          pc.cell = 1
          beaconPieces.set(ord.id, pc)
        }
      }
      for (const [id, pc] of beaconPieces) {
        if (!activeDropIds.has(id)) { pc.destroy(); beaconPieces.delete(id) }
      }
    }

    // Stream parked courier scooters at nearby hangout spots
    for (const h of hangouts) {
      const dist = Math.hypot(h.x - p.x, h.z - p.z)
      if (dist < 130 && !hangoutPieces.has(h.id)) {
        const list: Piece[] = []
        for (let i = 0; i < 2; i++) {
          const mx = h.x + (i === 0 ? -2.2 : 2.4)
          const mz = h.z + (i === 0 ? 1.8 : -1.5)
          const gy = opts.land.ground_at(Math.round(mx * M), Math.round(mz * M))
          const pc = opts.pieces.add(parkedScooterBorn(), true)
          pc.pos = [mx * M, gy, mz * M]
          const yaw = (h.seed % 6) * 0.5 + i * 0.9
          pc.rot = [0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5)]
          pc.cell = 0.5
          list.push(pc)
        }
        hangoutPieces.set(h.id, list)
      } else if (dist > 175 && hangoutPieces.has(h.id)) {
        for (const pc of hangoutPieces.get(h.id)!) pc.destroy()
        hangoutPieces.delete(h.id)
      }
    }

    // 5b. Seamless walk-in street-level interiors: carve & hydrate nearby storefronts as you approach (zero teleport!)
    if (opts.walkIn && !opts.interiors.active) {
      // The nearest waiting pickup: an earlier order out of the streamer's reach must not hide a closer one.
      let priorityOrd: (typeof activeOrders)[number] | undefined
      let priorityM = 56
      for (const o of activeOrders) {
        const d = Math.hypot(o.store.x - p.x, o.store.z - p.z)
        if (o.status !== 'in_transit' && d <= priorityM) { priorityOrd = o; priorityM = d }
      }
      opts.walkIn.frame(dt, p, opts.walkIn.shopWindows && payload?.shops.length ? frontages : walkInCandidates, priorityOrd?.store ?? null)
      let pickupMoved = false
      // A new Studio survey can restore a previously rejected entrance.
      // Rejoin the order before its own dropoff, respecting other stops.
      for (const [id, stop] of withdrawnPickups) {
        const order = activeOrders.find(o => o.id === id)
        if (!order || order.status === 'in_transit') { withdrawnPickups.delete(id); continue }
        if (opts.walkIn.isDoorRejected(order.store.id)) continue
        if (!opts.walkIn.placementFor(order.store.id) && !opts.walkIn.needsSeparateRoom(order.store)) continue
        const drop = routeStops.findIndex(s => s.orderId === id && s.kind === 'dropoff')
        routeStops.splice(drop < 0 ? routeStops.length : drop, 0, stop)
        withdrawnPickups.delete(id)
        pickupMoved = changed = true
      }
      for (let i = routeStops.length - 1; i >= 0; i--) {
        const stop = routeStops[i]
        if (stop.kind !== 'pickup' && stop.kind !== 'shop') continue
        const order = activeOrders.find(o => o.id === stop.orderId)
        if (!order) continue
        const store = order.store
        // A rejected residential pin is different from an as-yet unmeasured
        // shop. Keep the order card and dropoff, but withdraw this waypoint.
        if (opts.walkIn.isDoorRejected(store.id)) {
          withdrawnPickups.set(order.id, stop)
          routeStops.splice(i, 1)
          pickupMoved = changed = true
          continue
        }
        const door = opts.walkIn.placementFor(store.id)
        // During a Studio reload keep the last waypoint until a new fit
        // arrives or the survey approves a separate room at the original pin.
        if (!door && (!opts.walkIn.shopWindows || !opts.walkIn.needsSeparateRoom(store))) continue
        const x = door?.doorX ?? store.x, z = door?.doorZ ?? store.z
        if (stop.x !== x || stop.z !== z) {
          stop.x = x
          stop.z = z
          pickupMoved = true
        }
      }
      if (pickupMoved) syncGpsFromStops()
      const inPlace = opts.walkIn.currentPlace
      if (inPlace) {
        const match = orderForStore(inPlace)
        if (match && walkInSyncedOrderId !== match.id) {
          walkInSyncedOrderId = match.id
          syncInteriorTask(match)
        } else if (!match && walkInSyncedOrderId) {
          walkInSyncedOrderId = ''
          opts.walkIn.setTask(null)
        }
      } else if (walkInSyncedOrderId) {
        walkInSyncedOrderId = ''
      }
    }

    // 5c. Walking into a store's door on foot enters its modular room when the building could not be opened in place
    // (didn't fit, a synthetic pickup with no mapped front, or a shared realm that takes no client voxel edits) (#583).
    stepDoorway(p, stepDt, ridingNow)

    // 6. Outside street contextual cues (Enter store fallback, Deliver to customer, or Hang out with drivers!)
    nearbyStore = null
    if (!opts.interiors.active && !opts.walkIn?.inside && !ridingNow) {
      let bestKey = ''
      let bestText = ''
      let bestAt: [number, number, number] = [0, 0, 0]
      let bestAct: (() => void) | null = null

      const interactGlyph = actions.glyph('interact', 'keyboard')
      // Priority 1: Active order dropoff within 12 m
      for (const ord of activeOrders) {
        if (ord.status !== 'in_transit') continue
        const d = Math.hypot(ord.dropoff.x - p.x, ord.dropoff.z - p.z)
        if (d < 12) {
          const gy = opts.land.ground_at(Math.round(ord.dropoff.x * M), Math.round(ord.dropoff.z * M))
          bestKey = `drop:${ord.id}:${interactGlyph}`
          bestText = `${interactGlyph}  Deliver to ${ord.customerName} (${ord.code})`
          bestAt = [ord.dropoff.x * M, gy + 22, ord.dropoff.z * M]
          bestAct = () => { deliverOrder(ord.id) }
          break
        }
      }

      // Priority 2: Active order pickup store within 12 m (only show Enter prompt if store isn't already open as walk-in!)
      if (!bestKey) {
        for (const ord of activeOrders) {
          if (ord.status === 'in_transit') continue
          const store = streetDoor(ord.store)
          const d = Math.hypot(store.x - p.x, store.z - p.z)
          if (d < 12) {
            nearbyStore = store
            if ((!opts.walkIn || opts.walkIn.needsSeparateRoom(store)) && atDoor(store, p)) {
              const gy = opts.land.ground_at(Math.round(store.x * M), Math.round(store.z * M))
              bestKey = entranceCueKey(store, interactGlyph, gy)
              bestText = `${interactGlyph}  Enter ${store.name} (${ord.isSupermarket ? 'Shop' : 'Pickup'})`
              bestAt = [store.x * M, gy + 22, store.z * M]
              bestAct = () => { enterStore(store) }
            }
            break
          }
        }
      }

      // Priority 3: Any food/grocery storefront in places.json within 7.5 m (skip prompt when already open as walk-in!)
      if (!bestKey && !nearbyStore) {
        let bestD = 7.5
        let meta: StorePlaceMeta | null = null
        for (const candidate of walkInCandidates) {
          const store = streetDoor(candidate)
          const d = Math.hypot(store.x - p.x, store.z - p.z)
          if (d < bestD) { bestD = d; meta = store }
        }
        if (meta) {
          const store = meta
          nearbyStore = store
          if ((!opts.walkIn || opts.walkIn.needsSeparateRoom(store)) && atDoor(store, p)) {
            const gy = opts.land.ground_at(Math.round(store.x * M), Math.round(store.z * M))
            bestKey = entranceCueKey(store, interactGlyph, gy)
            bestText = `${interactGlyph}  Enter ${store.name}`
            bestAt = [store.x * M, gy + 22, store.z * M]
            bestAct = () => { enterStore(store) }
          }
        }
      }

      // Priority 4: Nearby courier hangout spot within 10 m
      if (!bestKey) {
        for (const h of hangouts) {
          const d = Math.hypot(h.x - p.x, h.z - p.z)
          if (d < 10) {
            const gy = opts.land.ground_at(Math.round(h.x * M), Math.round(h.z * M))
            bestKey = `hang:${h.id}:${interactGlyph}`
            bestText = `${interactGlyph}  Hang out · 👍 Send Likes (${h.name})`
            bestAt = [h.x * M, gy + 20, h.z * M]
            bestAct = () => { interactHangout(h.id) }
            break
          }
        }
      }

      if (bestKey !== (worldCue?.key ?? '')) {
        clearWorldCue()
        if (bestKey && bestAct) {
          const pos = bestAt
          const act = bestAct
          const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
          const remove = touch
            ? offerInteraction(bestText.slice(interactGlyph.length).trim(), act)
            : opts.hud.cue(bestText, () => pos, act).remove
          worldCue = { key: bestKey, remove, act }
          // Pushed now, so it is over the tools' mode: interact key does what the cue says and nothing under it.
          cueKeys = opts.input?.push({
            name: 'door',
            key: (code, e) => {
              if (!actions.matches('interact', code) || e.repeat || !worldCue || opts.interiors.active || opts.alive.riding || opts.alive.near) return false
              worldCue.act()
              return true
            },
          }) ?? null
        }
      }
    } else {
      clearWorldCue()
    }

    if (changed) emit()
    void seconds
  }

  // Listen for interact key when standing by a delivery cue outside (with no input stack to ask: the keys' mode above has it otherwise)
  if (typeof window !== 'undefined' && !opts.input) {
    window.addEventListener('keydown', (e) => {
      if (!actions.matches('interact', e.code) || e.repeat || opts.interiors.active || opts.alive.riding || !worldCue) return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (opts.alive.near) return // Never steal E from getting into a car right beside you
      worldCue.act()
    })
  }

  const lights = (sink: LocalLightSink, seconds: number) => {
    opts.interiors.lights(sink)
    if (!opts.interiors.active) opts.walkIn?.lights(sink)
    const litThing = opts.alive.riding && opts.alive.riding.alive
      ? opts.alive.riding
      : (activeVehicleThing && activeVehicleThing.alive ? activeVehicleThing : null)
    if (litThing) {
      const litId = vehicleIdOf(litThing) ?? profile.activeVehicle
      emitDeliveryVehicleLights(
        sink,
        litThing,
        opts.alive.where(litThing),
        upgradesFor(litId),
        doubleParked && opts.alive.riding !== litThing,
        seconds,
      )
    }
    // Soft emerald light pools at active customer drop-off beacons
    for (const pc of beaconPieces.values()) {
      sink.addPoint(pc.pos[0], pc.pos[1] + 18, pc.pos[2], 0.25, 1.85, 0.95, 55, 22, 0.8, 86, LIGHT_EXTRA)
    }
  }

  const folk = (view: View, seconds: number): readonly Person[] => {
    folkBuf.length = 0
    if (!opts.engaged()) return folkBuf
    if (opts.interiors.active) return opts.interiors.folk(view, seconds)
    if (opts.walkIn) {
      const walkPeople = opts.walkIn.folk(view, seconds)
      if (walkPeople.length) {
        syncWalkInRoles()
        for (const wp of walkPeople) folkBuf.push(enrichWalkInPerson(wp, walkInSeedRoles, walkInCandidates))
      }
    }
    const eyeXM = view.eye[0] / M, eyeZM = view.eye[2] / M

    // Nico waits on the pavement by the breakable line. June stays at
    // the curb for the handoff instead of disappearing at the stop.
    if (northBeach?.bySquare && Math.hypot(NICO.x - eyeXM, NICO.z - eyeZM) < 90) {
      const { x, z } = NICO
      folkBuf.push({
        at: [x * M, opts.land.feet_at(Math.round(x * M), Math.round(z * M)), z * M],
        yaw: Math.atan2(eyeXM - x, z - eyeZM), seed: 14551, time: seconds,
        sfSpecialist: SF_SPECIALIST_SKINS.courier, name: 'Nico',
        says: northBeach.history.jump ? 'Show me that jump again!' : 'Straight through the stripes!',
        move: { move: NAMED.wave, t: seconds * 0.72 }, moveName: 'wave',
      })
    }
    if (northBeach?.atCurb && Math.hypot(FINISH.x - eyeXM, FINISH.z - eyeZM) < 95) {
      const { x, z, seed } = FINISH
      folkBuf.push({
        at: [x * M, opts.land.feet_at(Math.round(x * M), Math.round(z * M)), z * M],
        yaw: Math.atan2(eyeXM - x, z - eyeZM), seed, time: seconds, sfResident: true,
        // Her spoken reaction is already on the receipt. Keep the same
        // single-line plate as on approach throughout the handoff.
        name: 'June',
        move: { move: NAMED.wave, t: seconds * 0.7 }, moveName: 'wave',
      })
    }

    // 1. Clusters of NPC delivery guys at SF Hangout Spots (thermal backpacks + helmets + phones!)
    for (const h of hangouts) {
      if (Math.hypot(h.x - eyeXM, h.z - eyeZM) > 125) continue
      for (let i = 0; i < h.driverCount; i++) {
        const ang = (i / h.driverCount) * Math.PI * 2 + 0.4
        const px = h.x + Math.cos(ang) * 2.1
        const pz = h.z + Math.sin(ang) * 2.1
        const gy = opts.land.ground_at(Math.round(px * M), Math.round(pz * M))
        if (!Number.isFinite(gy) || gy <= -25) continue
        const packCol = i % 3 === 0 ? '#e63946' : i % 3 === 1 ? '#f59e0b' : '#2ec4b6'
        folkBuf.push({
          at: [px * M, gy, pz * M],
          yaw: Math.atan2(h.x - px, -(h.z - pz)),
          seed: h.seed + i * 37,
          sfSpecialist: SF_SPECIALIST_SKINS.courier,
          time: seconds + i * 1.7,
          reading: i % 2 === 0 ? 0.9 : 0,
          glance: Math.sin(seconds * 0.6 + i) * 0.35,
          name: i === 0 ? 'DoorSmash Crew' : undefined,
          says: i === 0 && Math.hypot(h.x - eyeXM, h.z - eyeZM) < 16 ? '👍 Keep on keeping on!' : undefined,
          look: {
            coat: '#1e293b',
            wear: ['jacket', i % 2 === 0 ? 'helmet #111827' : 'cap #e63946', 'vest #eab308'],
            carry: i % 2 === 0 ? 'phone' : undefined,
            extra: [{ on: 'chest', at: [0, 2.7, 2.25], size: [3.6, 4.4, 2.4], colour: packCol, shiny: true }],
          },
        })
      }
    }

    // 2. Lines of waiting NPC delivery guys outside active pickup restaurants + waiting customers at dropoffs!
    for (const ord of activeOrders) {
      if (ord.status !== 'in_transit' && Math.hypot(ord.store.x - eyeXM, ord.store.z - eyeZM) < 110) {
        const lineCount = ord.restaurantTrait === 'obnoxious' ? 4 : 2
        for (let i = 0; i < lineCount; i++) {
          const px = ord.store.x + 1.8 + i * 1.15
          const pz = ord.store.z + 1.4
          const gy = opts.land.ground_at(Math.round(px * M), Math.round(pz * M))
          if (!Number.isFinite(gy) || gy <= -25) continue
          folkBuf.push({
            at: [px * M, gy, pz * M],
            yaw: -Math.PI * 0.5,
            seed: hashStr(ord.id) + i * 29,
            sfSpecialist: SF_SPECIALIST_SKINS.courier,
            time: seconds + i,
            reading: 0.92,
            says: i === 0 && ord.restaurantTrait === 'obnoxious' ? 'Still waiting on this kitchen...' : undefined,
            look: {
              coat: '#262c38',
              wear: ['jacket', 'helmet #1f2937'],
              carry: 'phone',
              extra: [{ on: 'chest', at: [0, 2.7, 2.25], size: [3.6, 4.4, 2.4], colour: i % 2 ? '#f59e0b' : '#e63946', shiny: true }],
            },
          })
        }
      }
      if (ord.status === 'in_transit' && Math.hypot(ord.dropoff.x - eyeXM, ord.dropoff.z - eyeZM) < 110) {
        const cx = Math.round(ord.dropoff.x * M), cz = Math.round(ord.dropoff.z * M)
        const g = opts.land.ground_at(cx, cz)
        if (!Number.isFinite(g) || g <= -25) continue
        const f = opts.land.feet_at(cx, cz)
        const gy = f - g > 20 ? g : Math.max(g, f)
        folkBuf.push({
          at: [ord.dropoff.x * M, gy, ord.dropoff.z * M],
          yaw: Math.atan2(eyeXM - ord.dropoff.x, -(eyeZM - ord.dropoff.z)),
          seed: ord.dropoff.seed,
          sfResident: true,
          time: seconds,
          move: { move: NAMED.wave, t: seconds * 0.7 },
          moveName: 'wave',
          name: ord.customerName,
          says: northBeach?.orderId === ord.id ? undefined : ord.middleFingerSent ? '😡 YOU BETTER NOT!' : ord.ateCustomerFood ? '😡 WHERE IS MY FOOD?!' : 'Over here!',
        })
      }
    }
    return folkBuf
  }

  opts.phone.setStatusChip(`$${profile.cash.toFixed(0)}`)

  return {
    northBeach,
    get profile() { return profile },
    get rank() { return driverRankFor(profile.likes, profile.completed) },
    get onShift() { return shift.active },
    get shift() { return shift },
    get lastShiftSummary() { return lastShiftSummary },
    get offers() { return offers },
    get activeOrders() { return activeOrders },
    get routeStops() { return routeStops },
    cargo,
    get hangouts() { return hangouts },
    interiors: opts.interiors,
    phone: opts.phone,
    get activeVehicleThing() { return activeVehicleThing && activeVehicleThing.alive ? activeVehicleThing : null },
    get activeVehicleId() { return profile.activeVehicle },
    get mountedVehicleId() { return vehicleIdOf(opts.alive.riding) },
    upgradesFor,
    get doubleParked() { return doubleParked },
    get nearbyStore() { return nearbyStore },
    get lastReceipt() { return lastReceipt },
    get playNowMs() { return syncPlayMs() },
    orderRemainingSeconds,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    startShift,
    endShift,
    generateOffer,
    acceptOffer,
    declineOffer,
    cancelOrder,
    reorderStop,
    enterStore,
    collectOrder,
    collectShoppingItem,
    deliverOrder,
    replyToOrder,
    sendMiddleFinger,
    eatCargoItem,
    sealCargoItem(id) {
      const ok = cargo.sealItem(id)
      if (ok) { sfx('seal'); emit() }
      return ok
    },
    rotateCargoItem(id) {
      const ok = cargo.rotateItem(id)
      if (ok) { sfx('tap'); emit() }
      return ok
    },
    moveCargoItem(id, x, y) {
      const ok = cargo.moveItem(id, x, y)
      if (ok) { sfx('tap'); emit() }
      return ok
    },
    selectVehicle,
    buyLighting,
    buyUpgrade,
    spawnActiveVehicle,
    checkParkingStyle,
    interactHangout,
    frame,
    lights,
    folk,
    resetProgress() {
      northBeach?.reset(true)
      moneyWallet.reset(STARTING_MONEY)
      profile = defaultProfile(moneyWallet.balance)
      saveProfile(profile)
      shift = { active: false, focus: 'citywide', startedAt: 0, endedAt: 0, completed: 0, earnings: 0, likes: 0 }
      lastShiftSummary = null
      offers = []
      activeOrders = []
      routeStops = []
      withdrawnPickups.clear()
      cargo.items = []
      cargo.configure(profile.activeVehicle, upgradesFor(profile.activeVehicle))
      orderClocks.clear()
      hangoutPaidThisShift.clear()
      hangoutCooldownUntil.clear()
      lastImpactAt = -1000
      lastEvent = { at: -1000, speed: 0 }
      lastStruck = opts.alive.struck[opts.alive.struck.length - 1] ?? null
      syncGpsFromStops()
      opts.phone.dismissNotification?.()
      emit()
    },
    destroy() {
      northBeach?.destroy()
      unsubWallet()
      clearWorldCue()
      if (typeof window !== 'undefined') window.removeEventListener('voxelwright:crash', onCrashEvent)
    },
  }
}
